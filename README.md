# 📸 Screenshotter

A CLI tool that crawls a website, discovers all its pages, and takes full-page screenshots of each one — smartly handling lazy-loaded content, cookie banners, duplicate pages, and empty states.

## Quick Start

```bash
# Install dependencies
npm install

# Screenshot an entire site
node index.js https://example.com

# Or use a custom output directory
node index.js https://example.com -o ./shots
```

## How It Works

1. **Crawl** — Discovers pages by following `<a>` links on the site (same domain by default)
2. **Screenshot** — Opens each page in a headless Chromium browser via Playwright and captures a full-page PNG

## Smart Features

### 🔄 Scroll-through for lazy content

Scrolls from top to bottom of each page to trigger lazy-loaded images, infinite scroll, and JS-rendered content. Scrolls back to top before capturing. Enabled by default.

### 📏 Content-length validation & retry

Measures how much visible text is on the page (excluding scripts, styles, nav, footer). If content is shorter than the minimum threshold, the tool re-navigates and retries — catching pages that failed to render on the first attempt.

### 🖼️ Wait for images

Waits for all `<img>` elements in and near the viewport to finish loading before capturing, so you don't get broken-image screenshots.

### 🧘 DOM stability wait

Uses a `MutationObserver` to wait until the DOM stops changing for a configurable duration — handles SPAs and JS-heavy pages still rendering after `networkidle`.

### 🍪 Cookie banner dismissal

Automatically finds and dismisses cookie consent banners by clicking **"Decline"**, **"Reject"**, **"Necessary Only"**, or the close button. Explicitly avoids clicking "Accept" to protect privacy. Supports OneTrust, Cookie Law Info, Osano, and many other common platforms.

### 👯 Duplicate detection

Computes both a **text fingerprint** (normalized content + structural element counts) and a **visual fingerprint** (sampling 64 layout points) for each page. If a page matches one already captured, it's skipped — saving time and avoiding duplicate screenshots.

### 📏 Safe filenames

Filenames are derived from URL paths and capped at 200 characters (plus `.png` extension) to prevent `ENAMETOOLONG` filesystem errors. Long slugs are truncated with a hash suffix for uniqueness.

---

## CLI Options

### Crawling

| Flag | Default | Description |
|------|---------|-------------|
| `-m, --max-pages <n>` | `50` | Maximum pages to crawl |
| `--no-same-domain` | same-domain only | Allow crawling external domains |

### Output

| Flag | Default | Description |
|------|---------|-------------|
| `-o, --output <dir>` | `./screenshots` | Output directory for screenshots |
| `--no-full-page` | full page | Capture only the viewport, not the full page |

### Viewport

| Flag | Default | Description |
|------|---------|-------------|
| `-w, --width <px>` | `1280` | Browser viewport width |
| `-H, --height <px>` | `800` | Browser viewport height |
| `--no-headless` | headless | Show the browser window while screenshotting |

### Page Loading

| Flag | Default | Description |
|------|---------|-------------|
| `-d, --delay <ms>` | `500` | Extra delay after page load |
| `--no-scroll` | scroll enabled | Disable scroll-through (for static pages) |
| `--dom-stable-time <ms>` | `1000` | Time the DOM must be mutation-free before capture |
| `--wait-for <selector>` | (none) | CSS selector to wait for before capturing |

### Content Validation

| Flag | Default | Description |
|------|---------|-------------|
| `--min-text-length <n>` | `200` | Minimum chars of visible text; retry if shorter |
| `--no-retry` | retry enabled | Disable retry when content is too short |
| `--retry-count <n>` | `2` | Max retry attempts |
| `--retry-delay <ms>` | `3000` | Delay between retries |

### Deduplication & Cookies

| Flag | Default | Description |
|------|---------|-------------|
| `--no-skip-duplicates` | skip enabled | Don't skip pages with duplicate content |
| `--no-dismiss-cookies` | dismiss enabled | Don't dismiss cookie consent banners |

---

## Examples

```bash
# Basic usage — crawl and screenshot up to 50 pages
node index.js https://example.com

# Custom output directory, more pages
node index.js https://example.com -o ./site-shots -m 100

# Higher quality: larger viewport, longer delay, wait for main content
node index.js https://example.com -w 1920 -H 1080 -d 1000 --wait-for ".main-content"

# Aggressive content check: require 500+ chars, retry up to 3 times
node index.js https://example.com --min-text-length 500 --retry-count 3

# Static site: disable scroll, no cookie handling, no retry
node index.js https://example.com --no-scroll --no-dismiss-cookies --min-text-length 0

# Show browser window for debugging
node index.js https://example.com --no-headless

# Crawl external links too
node index.js https://example.com --no-same-domain -m 20
```

## Requirements

- **Node.js** 18+
- **Playwright** with Chromium (installed automatically via `npm install`)

## Output Structure

```
./screenshots/
├── index.png
├── about.png
├── contact.png
├── blog-post-1.png
└── ...
```

Filenames are derived from the URL path. Query strings are appended when present. Long names are truncated with a content hash for uniqueness.

## How Duplicate Detection Works

When two pages share the same template with different URLs (e.g., `/page?id=1` vs `/page?id=2` with the same empty content), the tool:

1. Computes a **text fingerprint** — normalized text from the main content area (stripping nav/footer/header/sidebar) plus counts of headings, paragraphs, images, tables, and links
2. Computes a **visual fingerprint** — samples 64 points across the page layout, recording background colors, element tags, and text snippets
3. Hashes both and compares against previously captured pages

If a match is found, the duplicate is skipped with a log message:

```
⏭ skipped — duplicate of https://example.com/page (same content fingerprint)
```

## License

MIT
