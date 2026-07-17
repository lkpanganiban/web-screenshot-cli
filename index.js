#!/usr/bin/env node

import { program } from 'commander';
import { chromium } from 'playwright';
import slugify from 'slugify';
import path from 'path';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';

// ─── Crawler ─────────────────────────────────────────────────────────────────

async function crawl(baseUrl, { maxPages = 50, sameDomain = true }) {
  const base = new URL(baseUrl);
  const visited = new Set();
  const queue = [baseUrl];
  const pages = [];

  while (queue.length > 0 && visited.size < maxPages) {
    const url = queue.shift();
    const parsed = new URL(url);

    // Normalize: strip trailing hash/fragment
    const key = parsed.origin + parsed.pathname + parsed.search;
    if (visited.has(key)) continue;
    visited.add(key);

    pages.push(url);

    // Try to discover links from HTML pages
    try {
      const response = await fetch(url, { redirect: 'follow' });
      const contentType = response.headers.get('content-type') || '';
      if (!contentType.includes('text/html')) continue;

      const html = await response.text();
      const linkRegex = /<a\s[^>]*href=["']([^"']+)["']/gi;
      let match;
      while ((match = linkRegex.exec(html)) !== null) {
        try {
          const href = new URL(match[1], url).toString();
          const hrefParsed = new URL(href);
          const hrefKey = hrefParsed.origin + hrefParsed.pathname + hrefParsed.search;

          if (sameDomain && hrefParsed.origin !== base.origin) continue;
          if (visited.has(hrefKey)) continue;
          if (queue.includes(href)) continue;

          // Skip non-HTTP(S), files, anchors, mailto, etc.
          if (!href.startsWith('http')) continue;
          // Skip common binary/asset extensions
          if (/\.(png|jpg|jpeg|gif|svg|webp|ico|css|js|pdf|zip|mp4|mp3|woff2?|ttf|eot)$/i.test(hrefParsed.pathname)) continue;

          queue.push(href);
        } catch {}
      }
    } catch {
      // Silently skip pages that fail to load
    }
  }

  return pages;
}

// ─── Screenshotter ───────────────────────────────────────────────────────────

/**
 * Simple djb2 hash for fingerprinting content.
 */
function hashString(str) {
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0;
  }
  // Convert to unsigned hex
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Get the visible text content length of a page (stripped of whitespace).
 * Used to detect pages that are mostly empty (just header/footer).
 */
async function getPageTextLength(page) {
  return page.evaluate(() => {
    // Get text from body, excluding scripts, styles, and hidden elements
    const body = document.body;
    if (!body) return 0;
    const clone = body.cloneNode(true);
    // Remove script, style, noscript, nav, footer, header (optional: we still count them
    // but we want to see if there's main content)
    const removals = clone.querySelectorAll('script, style, noscript, [aria-hidden="true"]');
    removals.forEach((el) => el.remove());
    const text = clone.textContent || '';
    return text.replace(/\s+/g, ' ').trim().length;
  });
}

/**
 * Compute a content fingerprint for the page to detect near-duplicate pages.
 * Combines text content + structural element counts so pages that differ only
 * in a minor data point still get caught as similar.
 */
async function getPageFingerprint(page) {
  return page.evaluate(() => {
    // Find the likely main content container
    const main =
      document.querySelector('main, [role="main"], .main-content, #content, .content, article, .page-content, #main-content');
    const contentEl = main || document.body;

    if (!contentEl) return '';

    const clone = contentEl.cloneNode(true);
    // Strip ephemeral / non-content elements
    const removals = clone.querySelectorAll(
      'script, style, noscript, [aria-hidden="true"], nav, footer, header, .nav, .navbar, .footer, .header, .sidebar, .menu'
    );
    removals.forEach((el) => el.remove());

    // Normalize text: collapse whitespace, lowercase
    const text = (clone.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();

    // Structural fingerprint (tag/element counts)
    const h1 = clone.querySelectorAll('h1').length;
    const h2 = clone.querySelectorAll('h2').length;
    const h3 = clone.querySelectorAll('h3').length;
    const p = clone.querySelectorAll('p').length;
    const li = clone.querySelectorAll('li').length;
    const img = clone.querySelectorAll('img[src]').length;
    const table = clone.querySelectorAll('table').length;
    const a = clone.querySelectorAll('a').length;

    return `t:${text.length}|h1:${h1}|h2:${h2}|h3:${h3}|p:${p}|li:${li}|img:${img}|tbl:${table}|a:${a}|${text.slice(0, 500)}`;
  });
}

/**
 * Compute a quick perceptual hash of the screenshot by sampling pixels
 * from a tiny rendered canvas. Used to catch visually identical pages that
 * might differ slightly in DOM text (e.g., CSRF tokens, timestamps).
 */
async function getVisualFingerprint(page) {
  return page.evaluate(() => {
    // Create a tiny 16x16 canvas
    const canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 16;
    const ctx = canvas.getContext('2d');

    // Draw a scaled-down version of the body by walking the DOM
    // Instead we sample from key layout positions
    const body = document.body;
    if (!body) return '0'.repeat(32);

    const rect = body.getBoundingClientRect();
    const w = rect.width || 1280;
    const h = Math.min(rect.height || 4000, 8000);

    // Sample grid: 8x8 points across the page
    const samples = [];
    const stepX = w / 8;
    const stepY = h / 8;

    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const el = document.elementFromPoint(
          stepX * x + stepX / 2,
          stepY * y + stepY / 2
        );
        if (el) {
          const style = window.getComputedStyle(el);
          samples.push(
            style.backgroundColor || 'rgba(0,0,0,0)',
            el.tagName,
            (el.textContent || '').slice(0, 30)
          );
        }
      }
    }

    return samples.join('|');
  });
}

/**
 * Dismiss cookie consent banners by clicking "decline"/"reject"/"necessary only"
 * or the close button. Does NOT click "accept" to avoid opting into tracking.
 */
async function dismissCookieBanners(page, { timeout = 3000 } = {}) {
  try {
    // Try multiple strategies in sequence
    const result = await page.evaluate(async (timeout) => {
      const startTime = Date.now();

      // Common selectors for cookie consent dialogs
      const containerSelectors = [
        '#onetrust-banner-sdk',           // OneTrust
        '#cookie-law-info-bar',           // Cookie Law Info
        '#cookie-notice',
        '#cookie-consent',
        '#cookie-banner',
        '#cookieBar',
        '#ccc-notify',                    // Cookie Consent by Osano
        '.cookie-consent',
        '.cookie-banner',
        '.cookie-notice',
        '.gdpr-cookie-banner',
        '.consent-banner',
        '[data-cookie-banner]',
        '[aria-label*="cookie" i]',
        '[aria-label*="consent" i]',
        '[class*="cookie" i][class*="banner" i]',
        '[id*="cookie" i][id*="banner" i]',
        'div[class*="CookieConsent"]',
        '.cc-banner',                     // Cookie Consent (Osano v2)
        '.cc-window',                     // Cookie Consent
        '.eu-cookie-compliance',
      ];

      // Find visible cookie container
      let container = null;
      for (const sel of containerSelectors) {
        const el = document.querySelector(sel);
        if (el && el.offsetParent !== null) {
          const rect = el.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            container = el;
            break;
          }
        }
      }

      // If no specific container found, look for common text in any visible overlay
      if (!container) {
        const allDivs = document.querySelectorAll('div, aside, section');
        for (const div of allDivs) {
          if (div.offsetParent === null) continue;
          const rect = div.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const text = (div.textContent || '').toLowerCase();
          if (
            (text.includes('cookie') || text.includes('cookies')) &&
            (text.includes('accept') || text.includes('consent') || text.includes('privacy') || text.includes('gdpr'))
          ) {
            container = div;
            break;
          }
        }
      }

      if (!container) return 'no banner found';

      // ---- Strategy 1: Click "decline"/"reject"/"necessary only" button ----
      const declinePatterns = [
        'decline', 'reject', 'deny', 'disagree', 'necessary', 'essential',
        'settings', 'manage', 'customize', 'preferences', 'options',
        'don\'t accept', 'do not accept', 'no thanks', 'no, thanks',
        'continue without accepting', 'use necessary cookies only',
        'only necessary', 'only essential', 'refuse',
      ];

      const buttons = container.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]');

      for (const pattern of declinePatterns) {
        for (const btn of buttons) {
          const btnText = (btn.textContent || '').toLowerCase().trim();
          const value = ((btn.value || '')).toLowerCase().trim();
          const aria = ((btn.getAttribute('aria-label') || '')).toLowerCase().trim();
          if (
            btnText.includes(pattern) ||
            value.includes(pattern) ||
            aria.includes(pattern)
          ) {
            btn.click();
            return `clicked decline: "${btnText.slice(0, 40)}"`;
          }
        }
      }

      // ---- Strategy 2: Click close/dismiss/X button ----
      const closeSelectors = [
        '.close', '.dismiss', '[aria-label*="close" i]', '[aria-label*="dismiss" i]',
        '[title*="close" i]', '[title*="dismiss" i]', '.cc-close', '.cookie-close',
        '[data-dismiss]', '.btn-close', '.modal-close',
      ];

      for (const sel of closeSelectors) {
        const el = container.querySelector(sel);
        if (el && el.offsetParent !== null) {
          el.click();
          return `clicked close: "${(el.textContent || el.getAttribute('aria-label') || sel).slice(0, 40)}"`;
        }
      }

      // ---- Strategy 3: Find any small button that looks like an X ----
      for (const btn of buttons) {
        const text = (btn.textContent || '').trim();
        if (text === '×' || text === '✕' || text === 'X' || text === 'x') {
          btn.click();
          return 'clicked X button';
        }
      }

      return 'no decline/close button found';
    }, timeout);

    if (result && result !== 'no banner found' && result !== 'no decline/close button found') {
      // Wait a bit for the banner to animate away
      await new Promise((r) => setTimeout(r, 500));
    }

    return result;
  } catch {
    return 'error dismissing cookies';
  }
}
async function scrollThroughPage(page, { scrollDelay = 300, maxScrolls = 20 } = {}) {
  await page.evaluate(async ({ scrollDelay, maxScrolls }) => {
    const totalHeight = document.body.scrollHeight;
    const viewportHeight = window.innerHeight;
    let currentPosition = 0;
    let scrolls = 0;
    let lastHeight = 0;

    while (currentPosition < totalHeight && scrolls < maxScrolls) {
      currentPosition += Math.floor(viewportHeight * 0.7);
      window.scrollTo({ top: currentPosition, behavior: 'instant' });
      await new Promise((r) => setTimeout(r, scrollDelay));

      // Check if new content loaded (page height increased)
      const newHeight = document.body.scrollHeight;
      if (newHeight > lastHeight) {
        // Reset to capture newly loaded content
        lastHeight = newHeight;
      }
      scrolls++;
    }

    // Scroll back to top
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, { scrollDelay, maxScrolls });
}

/**
 * Wait for all images in the viewport (and just below) to finish loading.
 */
async function waitForImagesLoaded(page, { timeout = 8000 } = {}) {
  try {
    await page.evaluate(async (timeout) => {
      const images = Array.from(document.querySelectorAll('img[src]'));
      const visibleImages = images.filter((img) => {
        const rect = img.getBoundingClientRect();
        return rect.top < window.innerHeight * 2; // images in viewport + one screen below
      });

      const loadPromises = visibleImages
        .filter((img) => !img.complete)
        .map(
          (img) =>
            new Promise((resolve) => {
              img.addEventListener('load', resolve, { once: true });
              img.addEventListener('error', resolve, { once: true }); // resolve on error too
              setTimeout(resolve, timeout);
            })
        );

      await Promise.all(loadPromises);
    }, timeout);
  } catch {
    // Silently continue if image wait fails
  }
}

/**
 * Wait for the DOM to become stable (no mutations for a given duration).
 */
async function waitForDomStable(page, { stableTime = 1000, maxWait = 10000 } = {}) {
  try {
    await page.evaluate(
      ({ stableTime, maxWait }) => {
        return new Promise((resolve) => {
          let timer;
          let finished = false;
          const startTime = Date.now();

          const resetTimer = () => {
            if (finished) return;
            clearTimeout(timer);
            timer = setTimeout(() => {
              finished = true;
              observer.disconnect();
              resolve();
            }, stableTime);
          };

          const observer = new MutationObserver(resetTimer);
          observer.observe(document.body || document.documentElement, {
            childList: true,
            subtree: true,
            attributes: false,
            characterData: true,
          });

          // Initial timer
          resetTimer();

          // Safety timeout
          setTimeout(() => {
            if (!finished) {
              finished = true;
              observer.disconnect();
              resolve();
            }
          }, maxWait);
        });
      },
      { stableTime, maxWait }
    );
  } catch {
    // Silently continue if DOM stability check fails
  }
}

async function screenshotPages(pages, outputDir, {
  viewport = { width: 1280, height: 800 },
  fullPage = true,
  delay = 500,
  headless = true,
  scroll = true,
  minTextLength = 0,
  waitForSelector = null,
  retryOnEmpty = true,
  retryCount = 2,
  retryDelay = 3000,
  skipDuplicates = true,
  dupSimilarity = 0.9,
  dismissCookies = true,
}) {
  const browser = await chromium.launch({ headless });
  const context = await browser.newContext({ viewport });

  const results = [];
  const seenFingerprints = new Map(); // fingerprint hash -> { url, filepath }
  let count = 0;
  let skipped = 0;

  for (const url of pages) {
    const page = await context.newPage();
    try {
      console.log(`[${++count}/${pages.length}] Screenshotting: ${url}`);

      let textLength = 0;
      let attempts = 0;
      const maxAttempts = retryOnEmpty ? 1 + retryCount : 1;

      while (attempts < maxAttempts) {
        attempts++;

        // Navigate to page
        await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
        await page.waitForTimeout(delay);

        // Dismiss cookie consent banners (clicks "decline"/"reject", NOT "accept")
        if (dismissCookies) {
          const cookieResult = await dismissCookieBanners(page);
          if (cookieResult && cookieResult !== 'no banner found') {
            console.log(`  🍪 cookie banner: ${cookieResult}`);
          }
        }

        // Wait for specific selector if provided
        if (waitForSelector) {
          try {
            await page.waitForSelector(waitForSelector, { timeout: 10000 });
          } catch {
            console.log(`  ⚠ selector "${waitForSelector}" not found, continuing...`);
          }
        }

        // Wait for images to load
        await waitForImagesLoaded(page);

        // Wait for DOM to stabilize
        await waitForDomStable(page);

        // Scroll through page to trigger lazy loading
        if (scroll) {
          await scrollThroughPage(page);
          // After scrolling, wait for any newly triggered content
          await waitForDomStable(page);
          await waitForImagesLoaded(page);
          await page.waitForTimeout(delay);
        }

        // Check content length
        textLength = await getPageTextLength(page);

        if (minTextLength > 0 && textLength < minTextLength && attempts < maxAttempts) {
          console.log(`  ⚠ content too short (${textLength} chars < ${minTextLength}), retrying (attempt ${attempts}/${maxAttempts})...`);
          await page.waitForTimeout(retryDelay);
          continue;
        }

        // Content is good or no minimum set
        break;
      }

      // ── Duplicate detection ──────────────────────────────────────────
      if (skipDuplicates) {
        const textFp = await getPageFingerprint(page);
        const textHash = hashString(textFp);

        // Also get a visual sample fingerprint
        const visualFp = await getVisualFingerprint(page);
        const visualHash = hashString(visualFp);

        // Combined fingerprint
        const combinedFp = `${textHash}:${visualHash}`;

        // Check for exact match first
        if (seenFingerprints.has(combinedFp)) {
          const prev = seenFingerprints.get(combinedFp);
          console.log(`  ⏭ skipped — duplicate of ${prev.url} (same content fingerprint)`);
          skipped++;
          results.push({ url, success: true, skipped: true, duplicateOf: prev.url });
          continue;
        }

        // Check for near-match (same text hash, different visual — unlikely but possible)
        let isDuplicate = false;
        for (const [existingFp, prev] of seenFingerprints) {
          const [existingTextHash] = existingFp.split(':');
          if (existingTextHash === textHash) {
            console.log(`  ⏭ skipped — duplicate content of ${prev.url} (same text fingerprint)`);
            skipped++;
            results.push({ url, success: true, skipped: true, duplicateOf: prev.url });
            isDuplicate = true;
            break;
          }
        }

        if (isDuplicate) continue;

        // Record this fingerprint
        seenFingerprints.set(combinedFp, { url, textHash, visualHash });
        // Also store text-only for partial matching
        seenFingerprints.set(textHash, { url, textHash, visualHash });
      }

      // Build filename from URL path (with length limit to avoid ENAMETOOLONG)
      const parsed = new URL(url);
      let slug = parsed.pathname === '/' ? 'index' : parsed.pathname.replace(/\/$/, '');
      slug = slugify(slug, { lower: true, strict: true }) || 'page';

      // Add query string hash for uniqueness if needed
      if (parsed.search) {
        const qs = slugify(parsed.search.replace(/^\?/, ''), { lower: true, strict: true });
        // Reserve space for query part: max 80 chars for it
        const maxQsLen = Math.min(qs.length, 80);
        slug += `-${qs.slice(0, maxQsLen)}`;
      }

      // Truncate to safe filesystem limit (255 bytes for most, but keep well under)
      // Use 200 chars max to leave room for extension and potential suffix
      const MAX_SLUG = 200;
      if (slug.length > MAX_SLUG) {
        // Keep first 160 + hash of remainder for uniqueness
        const remainder = slug.slice(160);
        const remainderHash = hashString(remainder);
        slug = slug.slice(0, 160) + '-' + remainderHash;
      }

      const filename = `${slug}.png`;
      const filepath = path.join(outputDir, filename);

      await page.screenshot({ path: filepath, fullPage });
      results.push({ url, filepath, success: true });
      console.log(`  ✔ saved to ${filename} (${textLength} chars of text)`);
    } catch (err) {
      console.error(`  ✖ failed: ${err.message}`);
      results.push({ url, success: false, error: err.message });
    } finally {
      await page.close();
    }
  }

  await browser.close();

  if (skipped > 0) {
    console.log(`\n📎 ${skipped} duplicate page(s) skipped`);
  }

  return results;
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

program
  .name('screenshotter')
  .description('Take screenshots of all pages on a website')
  .argument('<url>', 'Website URL to screenshot')
  .option('-o, --output <dir>', 'Output directory', './screenshots')
  .option('-m, --max-pages <n>', 'Maximum pages to crawl', '50')
  .option('--no-same-domain', 'Allow crawling external domains')
  .option('--no-full-page', 'Capture only viewport, not full page')
  .option('-w, --width <px>', 'Viewport width', '1280')
  .option('-H, --height <px>', 'Viewport height', '800')
  .option('-d, --delay <ms>', 'Delay after page load (ms)', '500')
  .option('--no-headless', 'Show browser window while screenshotting')
  .option('--no-scroll', 'Disable scrolling through page before screenshot')
  .option('--min-text-length <n>', 'Minimum text length for valid content; retry if shorter', '200')
  .option('--wait-for <selector>', 'CSS selector to wait for before screenshotting')
  .option('--no-retry', 'Disable retry when page content is too short')
  .option('--retry-count <n>', 'Number of retries for empty pages', '2')
  .option('--retry-delay <ms>', 'Delay before retrying (ms)', '3000')
  .option('--dom-stable-time <ms>', 'Time DOM must be mutation-free before screenshot (ms)', '1000')
  .option('--no-skip-duplicates', 'Don\'t skip pages with duplicate content')
  .option('--no-dismiss-cookies', 'Don\'t dismiss cookie consent banners')
  .action(async (url, options) => {
    const startTime = Date.now();

    // Ensure output directory exists
    const outputDir = path.resolve(options.output);
    await fs.mkdir(outputDir, { recursive: true });

    console.log(`\n🔍 Crawling: ${url}`);
    console.log(`📁 Output:   ${outputDir}\n`);

    // Step 1: Crawl
    const pages = await crawl(url, {
      maxPages: parseInt(options.maxPages),
      sameDomain: options.sameDomain,
    });

    console.log(`\n📄 Found ${pages.length} page(s)\n`);

    // Step 2: Screenshot
    const results = await screenshotPages(pages, outputDir, {
      viewport: { width: parseInt(options.width), height: parseInt(options.height) },
      fullPage: options.fullPage,
      delay: parseInt(options.delay),
      headless: options.headless,
      scroll: options.scroll,
      minTextLength: parseInt(options.minTextLength),
      waitForSelector: options.waitFor || null,
      retryOnEmpty: options.retry,
      retryCount: parseInt(options.retryCount),
      retryDelay: parseInt(options.retryDelay),
      skipDuplicates: options.skipDuplicates,
      dismissCookies: options.dismissCookies,
    });

    // Summary
    const succeeded = results.filter((r) => r.success).length;
    const failed = results.filter((r) => !r.success).length;
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

    console.log(`\n✅ Done in ${elapsed}s — ${succeeded} succeeded, ${failed} failed`);
    console.log(`📁 Screenshots saved in: ${outputDir}\n`);
  });

program.parse();
