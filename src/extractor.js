/**
 * Scribdly Worker — Core Extractor
 *
 * Stateless extraction logic kept in parity with the main backend's local
 * extractorService.js (+ pdfCompileWorker.js) so worker and local runs produce
 * identical PDF output and performance characteristics.
 *
 * Worker-specific contract:
 *   - Supports inclusive page slicing via startPage / endPage
 *   - Returns { pdfBuffer, totalPages, startPage, endPage, partPages, thumbnailUrl }
 *   - No MongoDB, no persistent PDF storage, no SSE
 *   - Falls back to the main /document/<id> URL with stealth headers when embed HTML
 *     is unavailable or rejected on datacenter IPs (e.g. Railway / Codespaces)
 */

const axios = require('axios');
const cheerio = require('cheerio');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const puppeteer = require('puppeteer-core');
const { PDFDocument } = require('pdf-lib');

// ─── Extraction Configuration (matches local backend defaults) ───────────────
const CPU_CORES = Math.max(1, os.cpus()?.length || 2);
const LOCAL_HYBRID_WORKERS = Math.max(
  1,
  Math.min(parseInt(process.env.LOCAL_HYBRID_WORKERS, 10) || CPU_CORES, 2)
);
const LOCAL_IMAGE_CONCURRENCY = Math.max(
  4,
  Math.min(parseInt(process.env.LOCAL_IMAGE_CONCURRENCY, 10) || 14, 24)
);
const HYBRID_SCALE = Math.max(
  1,
  Math.min(Number(process.env.HYBRID_SCALE) || 1.5, 2)
);
const HYBRID_CHUNK_PAGES = Math.max(
  10,
  Math.min(parseInt(process.env.HYBRID_CHUNK_PAGES, 10) || 30, 100)
);
const HYBRID_RECYCLE_PAGES = Math.max(
  HYBRID_CHUNK_PAGES,
  parseInt(process.env.HYBRID_RECYCLE_PAGES, 10) || 90
);
const HYBRID_SCREENSHOT_TIMEOUT_MS = Math.max(
  5000,
  parseInt(process.env.HYBRID_SCREENSHOT_TIMEOUT_MS, 10) || 15000
);
const HYBRID_LOOKAHEAD_PAGES = 4;

/**
 * Common headers to mimic a genuine browser request and avoid bot challenges
 */
const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Referer: 'https://www.google.com/',
  Accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Sec-Ch-Ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
  'Sec-Ch-Ua-Mobile': '?0',
  'Sec-Ch-Ua-Platform': '"Windows"',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'cross-site',
};

/**
 * Locate Chrome or Edge browser executable on the system
 */
function getBrowserExecutablePath() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Detect whether a document has HTML text layers, web fonts, or clipped vectors (hybrid/vector format)
 * vs a pure scanned image document.
 */
function isHybridDocument(html) {
  if (!html) return false;
  const $ = cheerio.load(html);
  let totalTextLength = 0;
  let hasMultipleImages = false;

  $('.newpage').each((i, el) => {
    const text = $(el)
      .find('.text_layer')
      .text()
      .replace(/scanned\s+by\s+camscanner/gi, '')
      .trim();
    totalTextLength += text.length;
    if ($(el).find('img').length > 1) {
      hasMultipleImages = true;
    }
  });

  const fontMatches = html.match(/docManager\.addFont\(/g);
  const fontCount = fontMatches ? fontMatches.length : 0;

  return (
    (fontCount > 2 && totalTextLength > 80) ||
    totalTextLength > 200 ||
    hasMultipleImages
  );
}

// ─── Document Failure Detection ──────────────────────────────────────────────
function isDocumentConversionFailed(html) {
  if (!html || typeof html !== 'string') return false;
  return (
    html.includes('Document failed to convert') ||
    html.includes("Sorry, we can't display this document") ||
    html.includes('auto__embeds_unavailable') ||
    html.includes('embeds_error')
  );
}

/**
 * Fetch HTML content from Scribd embed with warmup fallback
 */
async function fetchEmbedHtml(documentId) {
  const embedUrl = `https://www.scribd.com/embeds/${documentId}/content`;

  // First attempt: direct embed request
  try {
    const res = await axios.get(embedUrl, {
      headers: BROWSER_HEADERS,
      timeout: 15000,
      validateStatus: false,
    });

    if (
      res.status === 200 &&
      res.data &&
      res.data.length > 5000 &&
      !res.data.includes('Client Challenge') &&
      !isDocumentConversionFailed(res.data)
    ) {
      return res.data;
    }
    if (res.data && isDocumentConversionFailed(res.data)) {
      console.warn(`[Extractor] Embed failed conversion for ${documentId}, returning null so worker navigates to main document page`);
      return null;
    }
  } catch (err) {
    console.warn(`[Extractor] Direct embed fetch error: ${err.message}`);
  }

  // Second attempt: Execute warming sequence
  const warmupUrls = [
    `https://www.scribd.com/doc-page/v2/${documentId}`,
    `https://www.scribd.com/api/v2/documents/${documentId}`,
    `https://www.scribd.com/document/${documentId}`,
    embedUrl,
  ];

  let lastHtml = '';
  for (const url of warmupUrls) {
    try {
      const res = await axios.get(url, {
        headers: BROWSER_HEADERS,
        timeout: 15000,
        validateStatus: false,
      });

      if (
        url === embedUrl &&
        res.status === 200 &&
        res.data &&
        res.data.length > 5000 &&
        !res.data.includes('Client Challenge') &&
        !isDocumentConversionFailed(res.data)
      ) {
        return res.data;
      }
      lastHtml = res.data;
    } catch {
      // Continue through warmup sequence
    }
  }

  // Final attempt at embedUrl
  const finalRes = await axios.get(embedUrl, {
    headers: BROWSER_HEADERS,
    timeout: 20000,
    validateStatus: false,
  });

  const finalHtml = finalRes.data || lastHtml;
  if (finalHtml && isDocumentConversionFailed(finalHtml)) {
    return null;
  }
  return finalHtml;
}

/**
 * Normalize an image URL (use https and html.scribd.com)
 */
function normalizeImageUrl(rawUrl) {
  if (!rawUrl) return null;
  let url = rawUrl.trim();
  if (url.startsWith('http://html.scribd.com/')) {
    url = url.replace('http://html.scribd.com/', 'https://html.scribd.com/');
  } else if (url.startsWith('http://html.scribdassets.com/')) {
    url = url.replace('http://html.scribdassets.com/', 'https://html.scribd.com/');
  } else if (url.startsWith('https://html.scribdassets.com/')) {
    url = url.replace('https://html.scribdassets.com/', 'https://html.scribd.com/');
  }
  if (url.includes('?')) {
    url = url.split('?')[0];
  }
  return url;
}

/**
 * High-speed parsing of all document pages:
 * Uses instant regex hash resolution without making redundant HTTP JSONP requests.
 */
async function parseDocumentPages(html) {
  const $ = cheerio.load(html);
  const pages = new Map(); // pageNum -> { pageNum, imageUrl, contentUrl, width, height }

  // 1. Extract initial embedded pages from HTML (<div class="newpage" id="page1">)
  $('.newpage').each((i, el) => {
    const pageId = $(el).attr('id') || '';
    const pageNum = parseInt(pageId.replace(/\D/g, ''), 10) || i + 1;
    const imgEl = $(el).find('img.absimg, img');
    const orig = imgEl.attr('orig');
    const src = imgEl.attr('src');
    const normalized = normalizeImageUrl(orig || src);

    const style = $(el).attr('style') || '';
    const wMatch = style.match(/width:\s*(\d+)px/i);
    const hMatch = style.match(/height:\s*(\d+)px/i);
    const width = wMatch ? parseInt(wMatch[1], 10) : 900;
    const height = hMatch ? parseInt(hMatch[1], 10) : 1200;

    if (normalized) {
      pages.set(pageNum, {
        pageNum,
        imageUrl: normalized,
        width,
        height,
      });
    }
  });

  // 2. Extract asset prefix (format UUID)
  let assetPrefix = null;
  const assetPrefixMatch =
    html.match(/docManager\.assetPrefix\s*=\s*["']([^"']+)["']/i) ||
    html.match(/https?:\/\/(?:html\.scribd(?:assets)?\.com)\/([a-z0-9]{16})/i) ||
    html.match(/["']format_uuid["']\s*:\s*["']([^"']+)["']/i);

  if (assetPrefixMatch) {
    assetPrefix = assetPrefixMatch[1];
  }

  // 3. Extract discrete docManager.addPage(...) definitions from scripts
  const jsonpEntries = [];
  const addPageBlocks = html.match(/docManager\.addPage\(\s*\{[\s\S]*?\}\s*\);/g) || [];

  for (const block of addPageBlocks) {
    const pageNumMatch = block.match(/pageNum:\s*(\d+)/);
    const contentUrlMatch = block.match(/contentUrl:\s*["']([^"']+\.jsonp)["']/);
    const origWidthMatch = block.match(/origWidth:\s*(\d+)/);
    const origHeightMatch = block.match(/origHeight:\s*(\d+)/);
    const width = origWidthMatch ? parseInt(origWidthMatch[1], 10) : 900;
    const height = origHeightMatch ? parseInt(origHeightMatch[1], 10) : 1200;

    if (pageNumMatch) {
      const pageNum = parseInt(pageNumMatch[1], 10);
      if (contentUrlMatch) {
        let contentUrl = contentUrlMatch[1];
        if (contentUrl.startsWith('http://')) {
          contentUrl = contentUrl.replace('http://', 'https://');
        }
        if (contentUrl.includes('html.scribdassets.com')) {
          contentUrl = contentUrl.replace('html.scribdassets.com', 'html.scribd.com');
        }

        // Instant hash resolution: on Scribd CDN, pages/{hash}.jsonp directly maps to images/{hash}.jpg
        const hashMatch = contentUrl.match(/pages\/(.+)\.jsonp/);
        if (hashMatch && assetPrefix) {
          pages.set(pageNum, {
            pageNum,
            imageUrl: `https://html.scribd.com/${assetPrefix}/images/${hashMatch[1]}.jpg`,
            contentUrl,
            width,
            height,
          });
        } else {
          jsonpEntries.push({ pageNum, contentUrl, width, height });
        }
      } else if (pages.has(pageNum)) {
        const existing = pages.get(pageNum);
        existing.width = width;
        existing.height = height;
      }
    }
  }

  // 4. If any pages couldn't be resolved via direct hash mapping, batch fetch their JSONP in parallel
  if (jsonpEntries.length > 0) {
    const batchSize = 30;
    for (let i = 0; i < jsonpEntries.length; i += batchSize) {
      const batch = jsonpEntries.slice(i, i + batchSize);
      await Promise.all(
        batch.map(async ({ pageNum, contentUrl, width, height }) => {
          try {
            const res = await axios.get(contentUrl, { timeout: 8000, validateStatus: (s) => s === 200 });
            const text = (res.data || '').replace(/\\"/g, '"');
            const imgMatch =
              text.match(/<img[^>]+orig=["']([^"']+)["']/i) ||
              text.match(/<img[^>]+src=["']([^"']+)["']/i) ||
              text.match(/orig=["'](https?:\/\/[^"']+\.(?:jpg|png|jpeg))["']/i);

            let imgUrl = imgMatch ? normalizeImageUrl(imgMatch[1]) : null;
            if (!imgUrl && assetPrefix) {
              const hashMatch = contentUrl.match(/pages\/(.+)\.jsonp/);
              if (hashMatch) {
                imgUrl = `https://html.scribd.com/${assetPrefix}/images/${hashMatch[1]}.jpg`;
              }
            }

            const wMatch = text.match(/width:\s*(\d+)px/i);
            const hMatch = text.match(/height:\s*(\d+)px/i);
            const finalW = wMatch ? parseInt(wMatch[1], 10) : width;
            const finalH = hMatch ? parseInt(hMatch[1], 10) : height;

            pages.set(pageNum, {
              pageNum,
              imageUrl: imgUrl,
              contentUrl,
              width: finalW,
              height: finalH,
            });
          } catch {}
        })
      );
    }
  }

  const sortedPages = Array.from(pages.values()).sort((a, b) => a.pageNum - b.pageNum);
  return {
    assetPrefix,
    pages: sortedPages,
    totalPages: sortedPages.length,
  };
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

const activePageByBrowser = new WeakMap();
const activeBrowsers = new Map(); // browser -> { sessionDir }

/**
 * Return real available system RAM in bytes (uses MemAvailable on Linux so page cache isn't miscounted).
 */
function getAvailableMemoryBytes() {
  try {
    if (process.platform === 'linux' && fs.existsSync('/proc/meminfo')) {
      const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
      const match = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m);
      if (match) {
        return parseInt(match[1], 10) * 1024;
      }
    }
  } catch {}
  return os.freemem();
}

/**
 * Close a Puppeteer browser safely, force-killing its process if graceful close stalls,
 * and remove its isolated temporary profile directory.
 */
async function closeBrowserSafely(browser) {
  if (!browser) return;
  const meta = activeBrowsers.get(browser);
  activeBrowsers.delete(browser);
  activePageByBrowser.delete(browser);

  let proc = null;
  try {
    proc = browser.process();
  } catch {}

  try {
    await Promise.race([
      browser.close().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
  } catch {}

  if (proc && !proc.killed) {
    try {
      proc.kill('SIGKILL');
    } catch {}
  }

  if (meta?.sessionDir) {
    await fs.promises.rm(meta.sessionDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Force-clean all tracked Puppeteer browsers on server shutdown/restart so no Chrome orphans leak.
 */
async function cleanupAllBrowsers() {
  const browsers = Array.from(activeBrowsers.keys());
  if (browsers.length === 0) return;
  console.log(`[Extractor] Cleaning up ${browsers.length} active browser(s)...`);
  await Promise.all(browsers.map((b) => closeBrowserSafely(b)));
}

/**
 * Launch headless Chrome/Chromium configured for fast low-memory rendering
 */
async function launchHybridBrowser(browserPath) {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), `scribdly-chrome-${Date.now()}-`));
  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath: browserPath,
      headless: 'new',
      protocolTimeout: 90000,
      userDataDir: sessionDir,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-web-security',
        '--disable-extensions',
        '--disable-sync',
        '--disable-background-networking',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-client-side-phishing-detection',
        '--disable-default-apps',
        '--disable-gpu',
        '--hide-scrollbars',
        '--renderer-process-limit=1',
        '--disable-crash-reporter',
        '--crash-dumps-dir=/tmp',
        '--no-first-run',
        '--mute-audio',
        '--disk-cache-size=33554432',
        '--media-cache-size=1',
      ],
    });
  } catch (err) {
    await fs.promises.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  activeBrowsers.set(browser, { sessionDir });

  // Prevent popup/target="_blank" tabs from stealing focus and freezing headless screenshots
  browser.on('targetcreated', async (target) => {
    try {
      if (target.type() === 'page') {
        const popup = await target.page();
        const activePage = activePageByBrowser.get(browser);
        if (popup && activePage && popup !== activePage && !activePage.isClosed()) {
          await popup.close().catch(() => {});
          await activePage.bringToFront().catch(() => {});
        }
      }
    } catch {}
  });

  return browser;
}

/**
 * Open and prepare a Scribd embed/document page in an isolated browser instance
 */
async function prepareHybridPage(browser, documentId, html = null, cookies = null) {
  const page = await browser.newPage();
  activePageByBrowser.set(browser, page);

  // Dismiss any JS alert/confirm/beforeunload dialog that would stall CDP screenshots
  page.on('dialog', async (dialog) => {
    await dialog.dismiss().catch(() => {});
  });

  await page.setViewport({ width: 1200, height: 1800, deviceScaleFactor: HYBRID_SCALE });

  // Stealth headers/evasion so Scribd does not block headless Chrome on datacenter IPs
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'webdriver', {
      get: () => undefined,
    });
    window.chrome = {
      runtime: {},
      loadTimes: function () {},
      csi: function () {},
      app: {},
    };
    Object.defineProperty(navigator, 'plugins', {
      get: () => [1, 2, 3, 4, 5],
    });
    Object.defineProperty(navigator, 'languages', {
      get: () => ['en-US', 'en'],
    });
  });
  await page.setUserAgent(BROWSER_HEADERS['User-Agent']);
  await page.setExtraHTTPHeaders({
    'Accept-Language': 'en-US,en;q=0.9',
  });

  if (Array.isArray(cookies) && cookies.length > 0) {
    await page.setCookie(...cookies).catch(() => {});
  }

  // Use native CDP blocking + scoped Fetch rewrite only for html.scribdassets.com
  // so normal Scribd assets load at full C++ speed without Node IPC round-trips.
  const netCdp = await page.createCDPSession();
  await netCdp.send('Network.enable');
  await netCdp.send('Network.setBlockedURLs', {
    urls: [
      '*google-analytics.com*',
      '*googletagmanager.com*',
      '*stripe.com*',
      '*branch.io*',
      '*facebook.com*',
      '*facebook.net*',
      '*doubleclick.net*',
      '*googlesyndication.com*',
      '*amplitude.com*',
      '*segment.io*',
      '*segment.com*',
      '*hotjar.com*',
      '*sentry.io*',
      '*newrelic.com*',
      '*datadoghq.com*',
      '*snowplow*',
      '*fullstory.com*',
      '*mixpanel.com*',
      '*intercom.io*',
      '*scribd.com/events*',
      '*scribd.com/beacon*',
      '*.mp4*',
      '*.webm*',
      '*.mp3*',
    ],
  });
  await netCdp.send('Fetch.enable', {
    patterns: [{ urlPattern: '*html.scribdassets.com*' }],
  });
  netCdp.on('Fetch.requestPaused', async ({ requestId, request }) => {
    try {
      const nextUrl = request.url.includes('html.scribdassets.com')
        ? request.url.replace(/html\.scribdassets\.com/g, 'html.scribd.com')
        : undefined;
      await netCdp.send('Fetch.continueRequest', nextUrl ? { requestId, url: nextUrl } : { requestId });
    } catch {
      await netCdp.send('Fetch.continueRequest', { requestId }).catch(() => {});
    }
  });

  const hasValidHtml =
    html &&
    typeof html === 'string' &&
    html.length > 1000 &&
    !html.includes('Client Challenge') &&
    !isDocumentConversionFailed(html);

  if (hasValidHtml) {
    let pageHtml = html.replace(/https?:\/\/html\.scribdassets\.com/g, 'https://html.scribd.com');
    if (!pageHtml.includes('<base')) {
      pageHtml = pageHtml.replace(/<head[^>]*>/i, '$&<base href="https://www.scribd.com/">');
    }
    await page.setContent(pageHtml, { waitUntil: 'domcontentloaded' });
  } else {
    // Navigate to the main document page when embed HTML is unavailable/failed
    const docUrl = `https://www.scribd.com/document/${documentId}`;
    console.log(`[Extractor] Navigating to main document URL: ${docUrl}`);
    await page.goto(docUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 35000,
    });
  }

  try {
    await page.waitForFunction(
      () => !!window.docManager || !!document.querySelector('.outer_page, .newpage'),
      { timeout: 25000 }
    );
  } catch (waitErr) {
    const currentUrl = page.url();
    if (!currentUrl.includes(`/document/${documentId}`)) {
      console.warn(`[Extractor] Embed view failed for ${documentId}. Retrying via main document page...`);
      const docUrl = `https://www.scribd.com/document/${documentId}`;
      await page.goto(docUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
      await page.waitForFunction(
        () => !!window.docManager || !!document.querySelector('.outer_page, .newpage'),
        { timeout: 30000 }
      );
    } else {
      const pageTitle = await page.title().catch(() => '');
      const bodySnippet = await page
        .evaluate(() => (document.body ? document.body.innerText.slice(0, 300) : ''))
        .catch(() => '');
      console.error(
        `[Extractor] Reader wait failed on ${currentUrl}. Title: "${pageTitle}", Preview: "${bodySnippet.replace(/\s+/g, ' ')}"`
      );
      throw new Error(`Scribd reader did not initialize (Title: "${pageTitle}"). ${waitErr.message}`);
    }
  }

  try {
    const clickedFs = await page.evaluate(() => {
      const isMainDocPage =
        window.location.href.startsWith('http') && !window.location.pathname.includes('/embeds/');
      if (!isMainDocPage) return false;

      const candidates = [
        document.querySelector('button[aria-label="Fullscreen" i]'),
        document.querySelector('button[aria-label*="fullscreen" i]'),
        document.querySelector('button.fullscreen_btn'),
        document.querySelector('button[title*="fullscreen" i]'),
      ];
      const fsBtn = candidates.find(
        (el) => el && el.tagName === 'BUTTON' && !el.closest('a') && !el.hasAttribute('href')
      );
      if (fsBtn) {
        fsBtn.click();
        return true;
      }
      return false;
    });
    if (clickedFs) {
      await page.bringToFront().catch(() => {});
      await new Promise((r) => setTimeout(r, 400));
    }
  } catch (fsErr) {
    console.warn(`[Extractor] Fullscreen trigger note: ${fsErr.message}`);
  }

  await page.evaluate(() => {
    document.querySelectorAll('*').forEach((el) => {
      try {
        const s = window.getComputedStyle(el);
        if (s.position === 'fixed' || s.position === 'sticky') {
          if (
            !el.closest(
              '.outer_page, .newpage, #document_container, .outer_page_container, [id^="page"], [id^="outer_page_"]'
            )
          ) {
            el.remove();
          }
        }
      } catch {}
    });

    document
      .querySelectorAll(
        'aside, [class*="sidebar"], #global_header, [class*="_2MHqNa"], [class*="osano"], ins.adsbygoogle, iframe[id*="google"], [id*="aswift"], [id*="google_vignette"], [class*="toolbar"], [class*="between_page"], [class*="promo"]'
      )
      .forEach((e) => e.remove());

    const style = document.createElement('style');
    style.innerHTML = `
      #global_header, ._2MHqNa, .osano-cm-window, .osano-cm-dialog, [class*="osano"],
      aside, [class*="sidebar"], [class*="toolbar"], [class*="between_page"], [class*="promo"],
      ins.adsbygoogle, iframe[id*="google"], [id*="aswift"], [id*="google_vignette"] {
        display: none !important;
        visibility: hidden !important;
      }
      .outer_page {
        overflow: hidden !important;
      }
      .ff0, .ff1, .ff2, .ff3, .ff4, .ff5, .ff6, .ff7, .ff8, .ff9, span[class*="ff"], div[class*="ff"], .text_layer, .text_layer * {
        display: inline-block !important;
        visibility: visible !important;
        opacity: 1 !important;
        color: #000 !important;
        text-shadow: none !important;
        filter: none !important;
        -webkit-text-fill-color: initial !important;
      }
      .outer_page.blurred_page, .blurred_page, [class*="blurred"] {
        filter: none !important;
        -webkit-filter: none !important;
        opacity: 1 !important;
      }
      .outer_page.blurred_page .text_layer,
      .blurred_page .text_layer {
        filter: none !important;
        -webkit-filter: none !important;
        text-shadow: none !important;
        color: #000 !important;
      }
      .outer_page.blurred_page .image_layer img,
      .blurred_page .image_layer img {
        filter: none !important;
        -webkit-filter: none !important;
        opacity: 1 !important;
      }
    `;
    document.head.appendChild(style);
  });

  const docInfo = await page.evaluate(() => {
    if (window.docManager && window.docManager.pages && Object.keys(window.docManager.pages).length > 0) {
      return {
        totalPages: Object.keys(window.docManager.pages).length,
        assetPrefix: window.docManager.assetPrefix || '',
      };
    }
    const outerCount = document.querySelectorAll('.outer_page').length;
    if (outerCount > 0) {
      return { totalPages: outerCount, assetPrefix: '' };
    }
    return {
      totalPages: document.querySelectorAll('.newpage').length,
      assetPrefix: '',
    };
  });

  return {
    page,
    totalPages: docInfo.totalPages || 1,
  };
}

/**
 * Compute clamped document-space screenshot clip for a Scribd page element.
 * Adds visualViewport page offsets so CDP Page.captureScreenshot aligns after scroll.
 */
async function getPageScreenshotClip(page, pageNum) {
  return page.evaluate((pNum, clipScale) => {
    const outer = document.getElementById('outer_page_' + pNum);
    const el = document.getElementById('page' + pNum);
    const outerRect = outer ? outer.getBoundingClientRect() : null;
    const target =
      outerRect && outerRect.width > 10 && outerRect.height > 10 ? outer : el || outer;
    if (!target) return null;

    target.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
    const r = target.getBoundingClientRect();
    const vv = window.visualViewport;
    const vpLeft = vv ? vv.pageLeft : window.scrollX;
    const vpTop = vv ? vv.pageTop : window.scrollY;
    const vw = vv ? vv.width : window.innerWidth;
    const vh = vv ? vv.height : window.innerHeight;

    const visLeft = Math.max(0, r.left);
    const visTop = Math.max(0, r.top);
    const visRight = Math.min(vw, r.right);
    const visBottom = Math.min(vh, r.bottom);
    const width = Math.round(visRight - visLeft);
    const height = Math.round(visBottom - visTop);
    if (width <= 0 || height <= 0) return null;

    return {
      x: Math.round(vpLeft + visLeft),
      y: Math.round(vpTop + visTop),
      width,
      height,
      scale: clipScale,
    };
  }, pageNum, HYBRID_SCALE);
}

/**
 * Capture a page screenshot directly over a dedicated CDP session so a stalled
 * Page.captureScreenshot never locks Puppeteer's BrowserContext screenshot mutex.
 * On timeout, detaches the stalled CDP session and retries once on a fresh session.
 */
async function captureHybridPageScreenshot(page, cdpState, pageNum, precomputedClip = null) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      if (!cdpState.client || cdpState.client.detached) {
        cdpState.client = await page.createCDPSession();
      }
      const clip =
        attempt === 1 && precomputedClip
          ? precomputedClip
          : await withTimeout(
              getPageScreenshotClip(page, pageNum),
              8000,
              `Clip rect on page ${pageNum}`
            );
      if (!clip) return { buffer: null, stalled: false };

      const quality = attempt === 1 ? 88 : 82;
      const res = await withTimeout(
        cdpState.client.send('Page.captureScreenshot', {
          format: 'jpeg',
          quality,
          optimizeForSpeed: true,
          fromSurface: true,
          captureBeyondViewport: false,
          clip,
        }),
        HYBRID_SCREENSHOT_TIMEOUT_MS,
        `${attempt === 1 ? 'CDP' : 'CDP retry'} screenshot on page ${pageNum}`
      );

      if (res && res.data) {
        return { buffer: Buffer.from(res.data, 'base64'), stalled: false };
      }
      return { buffer: null, stalled: false };
    } catch (err) {
      const label = attempt === 1 ? 'Primary screenshot' : 'Retry screenshot';
      console.warn(`[Extractor] ${label} on page ${pageNum} failed: ${err.message}`);
      if (cdpState.client) {
        await cdpState.client.detach().catch(() => {});
        cdpState.client = null;
      }
      if (attempt === 1) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  }

  return { buffer: null, stalled: true };
}

/**
 * Capture an inclusive page batch on a single prepared Puppeteer page and pipeline JPEG embedding.
 * Uses multi-page lookahead prefetch and a merged DOM/clip fast path to minimize CDP round-trips.
 * Stops early with { nextPage, needsRecycle: true } if Chromium stalls on a page that hasn't
 * been retried in a fresh browser yet.
 */
async function captureHybridPageBatch({
  page,
  startPage,
  endPage,
  purgeFloor,
  pdfDoc,
  retriedAfterRecycle,
  onThumbnail,
  onPageDone,
}) {
  let embedChain = Promise.resolve();
  const cdpState = { client: null };
  let nextPage = endPage + 1;
  let needsRecycle = false;
  let fontsTimedOut = false;

  try {
    for (let p = startPage; p <= endPage; p++) {
      const lookaheadEnd = Math.min(endPage, p + HYBRID_LOOKAHEAD_PAGES);

      try {
        // Combined step: activate p, prefetch p+1..p+4, purge old pages in O(1), and return clip immediately if already loaded
        const prepResult = await withTimeout(
          page.evaluate(
            (pNum, floor, laEnd, clipScale, skipFontCheck) => {
              // Check font status BEFORE lookahead triggers new @font-face loads for p+4
              const fontsReadyBeforeLookahead =
                skipFontCheck || !document.fonts || document.fonts.status === 'loaded';

              if (window.docManager) {
                try { window.docManager.gotoPage(pNum); } catch {}
                try {
                  if (window.docManager.pages && window.docManager.pages[pNum]) {
                    window.docManager.pages[pNum].load();
                    window.docManager.pages[pNum].display();
                  }
                } catch {}
              }

              const outerEl = document.getElementById('outer_page_' + pNum);
              const el = document.getElementById('page' + pNum);
              const outerRect = outerEl ? outerEl.getBoundingClientRect() : null;
              const scrollTarget =
                outerRect && outerRect.width > 10 && outerRect.height > 10 ? outerEl : el || outerEl;
              if (scrollTarget) {
                scrollTarget.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
              }
              if (el) {
                el.querySelectorAll('img').forEach((img) => {
                  const orig = img.getAttribute('orig');
                  if (orig && !img.src) {
                    img.src = orig.replace(/html\.scribdassets\.com/g, 'html.scribd.com');
                  }
                });
              }

              // Lookahead prefetch next pages in parallel so assets are cached before we reach them
              for (let k = pNum + 1; k <= laEnd; k++) {
                if (window.docManager?.pages?.[k]) {
                  try { window.docManager.pages[k].load(); } catch {}
                }
                const laEl = document.getElementById('page' + k);
                if (laEl) {
                  laEl.querySelectorAll('img').forEach((img) => {
                    const orig = img.getAttribute('orig');
                    if (orig && !img.src) {
                      img.src = orig.replace(/html\.scribdassets\.com/g, 'html.scribd.com');
                    }
                  });
                }
              }

              // O(1) memory & layout guard: purge pages exiting [pNum-2..pNum] window and isolate from Blink layout/paint
              const purgeStart = Math.max(floor, pNum - 6);
              for (let oldP = purgeStart; oldP < pNum - 2; oldP++) {
                const oldEl = document.getElementById('page' + oldP);
                const oldOuter = document.getElementById('outer_page_' + oldP);
                if (oldEl && !oldEl.dataset.purged) {
                  const h = oldEl.offsetHeight;
                  const w = oldEl.offsetWidth;
                  if (oldOuter && oldOuter.offsetHeight) {
                    oldOuter.style.minHeight = oldOuter.offsetHeight + 'px';
                    oldOuter.style.height = oldOuter.offsetHeight + 'px';
                    if (oldOuter.offsetWidth) {
                      oldOuter.style.width = oldOuter.offsetWidth + 'px';
                    }
                    oldOuter.style.contain = 'strict';
                    oldOuter.style.contentVisibility = 'hidden';
                  }
                  if (h > 0) {
                    oldEl.style.minHeight = h + 'px';
                    oldEl.style.height = h + 'px';
                  }
                  if (w > 0) {
                    oldEl.style.width = w + 'px';
                  }
                  oldEl.querySelectorAll('img').forEach((img) => {
                    img.removeAttribute('src');
                    img.removeAttribute('srcset');
                  });
                  oldEl.textContent = '';
                  oldEl.dataset.purged = 'true';
                }
              }

              return new Promise((resolve) => {
                requestAnimationFrame(() => {
                  const curOuter = document.getElementById('outer_page_' + pNum);
                  const curEl = document.getElementById('page' + pNum);
                  const checkTarget = curEl || curOuter;
                  if (!checkTarget || checkTarget.offsetHeight <= 50) {
                    return resolve({ ready: false, clip: null });
                  }
                  const imgs = checkTarget.querySelectorAll('img');
                  for (let i = 0; i < imgs.length; i++) {
                    const img = imgs[i];
                    if (img.getAttribute('orig') && !img.src) return resolve({ ready: false, clip: null });
                    if (img.src && (!img.complete || img.naturalWidth === 0)) return resolve({ ready: false, clip: null });
                  }
                  if (!fontsReadyBeforeLookahead) {
                    return resolve({ ready: false, clip: null });
                  }

                  const curOuterRect = curOuter ? curOuter.getBoundingClientRect() : null;
                  const clipTarget =
                    curOuterRect && curOuterRect.width > 10 && curOuterRect.height > 10
                      ? curOuter
                      : curEl || curOuter;
                  if (!clipTarget) return resolve({ ready: false, clip: null });

                  const r = clipTarget.getBoundingClientRect();
                  const vv = window.visualViewport;
                  const vpLeft = vv ? vv.pageLeft : window.scrollX;
                  const vpTop = vv ? vv.pageTop : window.scrollY;
                  const vw = vv ? vv.width : window.innerWidth;
                  const vh = vv ? vv.height : window.innerHeight;
                  const visLeft = Math.max(0, r.left);
                  const visTop = Math.max(0, r.top);
                  const visRight = Math.min(vw, r.right);
                  const visBottom = Math.min(vh, r.bottom);
                  const width = Math.round(visRight - visLeft);
                  const height = Math.round(visBottom - visTop);
                  if (width <= 0 || height <= 0) {
                    return resolve({ ready: false, clip: null });
                  }

                  resolve({
                    ready: true,
                    clip: {
                      x: Math.round(vpLeft + visLeft),
                      y: Math.round(vpTop + visTop),
                      width,
                      height,
                      scale: clipScale,
                    },
                  });
                });
              });
            },
            p,
            purgeFloor,
            lookaheadEnd,
            HYBRID_SCALE,
            fontsTimedOut
          ),
          15000,
          `Activate page ${p}`
        );

        let precomputedClip = prepResult?.ready ? prepResult.clip : null;

        if (!precomputedClip) {
          try {
            await page.waitForFunction(
              (pNum) => {
                const outer = document.getElementById('outer_page_' + pNum);
                const el = document.getElementById('page' + pNum);
                const target = el || outer;
                if (!target) return false;
                const imgs = Array.from(target.querySelectorAll('img'));
                for (const img of imgs) {
                  if (img.getAttribute('orig') && !img.src) return false;
                  if (img.src && (!img.complete || img.naturalWidth === 0)) return false;
                }
                return target.offsetHeight > 50;
              },
              { timeout: 9000 },
              p
            );

            if (!fontsTimedOut) {
              const fontStatus = await page
                .evaluate(() => {
                  if (!document.fonts || document.fonts.status === 'loaded') {
                    return new Promise((r) => requestAnimationFrame(() => r('loaded')));
                  }
                  return Promise.race([
                    document.fonts.ready.then(() => 'loaded'),
                    new Promise((r) => setTimeout(() => r('timeout'), 400)),
                  ]).then((status) => new Promise((r) => requestAnimationFrame(() => r(status))));
                })
                .catch(() => 'loaded');
              if (fontStatus === 'timeout') {
                fontsTimedOut = true;
              }
            } else {
              await page.evaluate(() => new Promise((r) => requestAnimationFrame(r))).catch(() => {});
            }
          } catch (waitErr) {
            const elExists = await page.evaluate(
              (pNum) =>
                !!(
                  document.getElementById('page' + pNum) ||
                  document.getElementById('outer_page_' + pNum)
                ),
              p
            );
            if (!elExists) throw waitErr;
          }
        }

        const { buffer: shotBuf, stalled } = await captureHybridPageScreenshot(
          page,
          cdpState,
          p,
          precomputedClip
        );
        let imgBuf = shotBuf;

        if (!imgBuf && stalled && !retriedAfterRecycle.has(p)) {
          retriedAfterRecycle.add(p);
          console.warn(
            `[Extractor] Screenshot stalled on page ${p}; recycling browser to recover cleanly.`
          );
          nextPage = p;
          needsRecycle = true;
          break;
        }

        if (!imgBuf) {
          try {
            const fallbackUrl = await page.evaluate((pNum) => {
              const el = document.getElementById('page' + pNum);
              if (!el) return null;
              const img = el.querySelector('img.absimg, img');
              return img ? img.getAttribute('orig') || img.src : null;
            }, p);
            if (fallbackUrl) {
              const directUrl = fallbackUrl.replace(/html\.scribdassets\.com/g, 'html.scribd.com');
              const res = await axios.get(directUrl, {
                responseType: 'arraybuffer',
                timeout: 10000,
                headers: { Referer: 'https://www.scribd.com/' },
              });
              imgBuf = Buffer.from(res.data);
              console.log(`[Extractor] Recovered page ${p} via direct image download fallback`);
            }
          } catch (fetchErr) {
            console.warn(
              `[Extractor] Direct image download fallback for page ${p} failed: ${fetchErr.message}`
            );
          }
        }

        if (imgBuf) {
          const bufToEmbed = imgBuf;
          embedChain = embedChain.then(async () => {
            try {
              const embeddedImg = await pdfDoc.embedJpg(bufToEmbed);
              const { width, height } = embeddedImg;
              const pdfPage = pdfDoc.addPage([width / HYBRID_SCALE, height / HYBRID_SCALE]);
              pdfPage.drawImage(embeddedImg, {
                x: 0,
                y: 0,
                width: width / HYBRID_SCALE,
                height: height / HYBRID_SCALE,
              });
            } catch (embErr) {
              console.warn(`[Extractor] Could not embed hybrid page ${p}: ${embErr.message}`);
            }
          });

          if (p === 1 && onThumbnail) {
            const firstImg = await page
              .evaluate(() => {
                const el = document.getElementById('page1');
                const img = el ? el.querySelector('img') : null;
                return img ? img.getAttribute('orig') || img.src : null;
              })
              .catch(() => null);
            if (firstImg) {
              onThumbnail(normalizeImageUrl(firstImg) || '');
            }
          }
        }
      } catch (pageErr) {
        const msg = pageErr?.message || '';
        const isBrowserHang =
          page.isClosed() ||
          msg.includes('timed out') ||
          msg.includes('Target closed') ||
          msg.includes('Session closed') ||
          msg.includes('Protocol error') ||
          msg.includes('detached Frame');

        if (isBrowserHang && !retriedAfterRecycle.has(p)) {
          retriedAfterRecycle.add(p);
          console.warn(
            `[Extractor] Browser stalled/crashed on page ${p} (${msg}); recycling browser.`
          );
          nextPage = p;
          needsRecycle = true;
          break;
        }
        console.warn(`[Extractor] Warning on page ${p}: ${msg}`);
      }

      if (onPageDone) onPageDone(p);
    }
  } finally {
    await embedChain;
    if (cdpState.client) {
      await cdpState.client.detach().catch(() => {});
    }
  }

  return { nextPage, needsRecycle };
}

/**
 * Merge ordered chunk PDF files from disk into a single PDF buffer and unlink each chunk as it is merged.
 */
async function mergePdfChunkFiles(chunkFiles) {
  const sorted = [...chunkFiles].sort((a, b) => a.startPage - b.startPage);
  const mergedPdf = await PDFDocument.create();

  for (const chunk of sorted) {
    try {
      const chunkBytes = await fs.promises.readFile(chunk.filePath);
      const chunkDoc = await PDFDocument.load(chunkBytes);
      const copiedPages = await mergedPdf.copyPages(chunkDoc, chunkDoc.getPageIndices());
      for (const cp of copiedPages) {
        mergedPdf.addPage(cp);
      }
    } finally {
      await fs.promises.unlink(chunk.filePath).catch(() => {});
    }
  }

  const pageCount = mergedPdf.getPageCount();
  if (pageCount === 0) {
    throw new Error('No pages could be compiled from extracted chunks.');
  }

  return { pdfBytes: await mergedPdf.save(), pageCount };
}

/**
 * Extract an inclusive page range in 30-page disk chunks with tab recycling between chunks,
 * periodic browser recycling, and automatic stall recovery.
 * Saves and flushes each chunk PDF to disk immediately so Node heap stays flat.
 */
async function extractHybridRange({
  initialBrowser = null,
  initialPage = null,
  browserPath,
  documentId,
  html,
  cookies = null,
  chunkDir,
  startPage,
  endPage,
  onThumbnail,
  onPageDone,
}) {
  const chunkFiles = [];
  const retriedAfterRecycle = new Set();
  const hasCachedHtml = Boolean(
    html &&
      typeof html === 'string' &&
      html.length > 1000 &&
      !html.includes('Client Challenge') &&
      !isDocumentConversionFailed(html)
  );

  let currentPage = startPage;
  let browser = initialBrowser;
  let page = initialPage;
  let currentCookies = cookies;
  let pagesInCurrentBrowser = 0;
  let pagesInCurrentTab = 0;
  let tabFloor = startPage;

  try {
    while (currentPage <= endPage) {
      if (!browser) {
        for (let launchAttempt = 1; launchAttempt <= 2; launchAttempt++) {
          try {
            browser = await launchHybridBrowser(browserPath);
            const prep = await prepareHybridPage(browser, documentId, html, currentCookies);
            page = prep.page;
            if (!currentCookies) {
              currentCookies = await page.cookies().catch(() => null);
            }
            pagesInCurrentBrowser = 0;
            pagesInCurrentTab = 0;
            tabFloor = currentPage;
            break;
          } catch (prepErr) {
            if (browser) {
              await closeBrowserSafely(browser);
              browser = null;
              page = null;
            }
            if (launchAttempt === 2) throw prepErr;
            await new Promise((r) => setTimeout(r, 1000));
          }
        }
      } else if (!page) {
        try {
          const prep = await prepareHybridPage(browser, documentId, html, currentCookies);
          page = prep.page;
          pagesInCurrentTab = 0;
          tabFloor = currentPage;
        } catch {
          await closeBrowserSafely(browser);
          browser = null;
          page = null;
          continue;
        }
      }

      const chunkStart = currentPage;
      const chunkEnd = Math.min(endPage, chunkStart + HYBRID_CHUNK_PAGES - 1);
      let chunkPdf = await PDFDocument.create();

      const { nextPage, needsRecycle } = await captureHybridPageBatch({
        page,
        startPage: chunkStart,
        endPage: chunkEnd,
        purgeFloor: tabFloor,
        pdfDoc: chunkPdf,
        retriedAfterRecycle,
        onThumbnail,
        onPageDone,
      });

      const capturedInChunk = Math.max(0, nextPage - chunkStart);
      pagesInCurrentBrowser += capturedInChunk;
      pagesInCurrentTab += capturedInChunk;

      // Flush chunk PDF immediately to disk and drop V8 memory references
      if (chunkPdf.getPageCount() > 0) {
        const chunkBytes = await chunkPdf.save();
        const fileName = `chunk_${String(chunkStart).padStart(5, '0')}_${String(nextPage - 1).padStart(5, '0')}.pdf`;
        const filePath = path.join(chunkDir, fileName);
        await fs.promises.writeFile(filePath, chunkBytes);
        chunkFiles.push({ startPage: chunkStart, endPage: nextPage - 1, filePath });
      }
      chunkPdf = null;

      currentPage = nextPage;

      if (currentPage <= endPage) {
        if (page && !currentCookies) {
          currentCookies = await page.cookies().catch(() => null);
        }

        if (needsRecycle || pagesInCurrentBrowser >= HYBRID_RECYCLE_PAGES) {
          await closeBrowserSafely(browser);
          browser = null;
          page = null;
        } else {
          // Recycle tab after every 30-page chunk when HTML is cached locally (~200ms),
          // or every 2 chunks (60 pages) when reloading via network.
          const tabLimit = hasCachedHtml ? HYBRID_CHUNK_PAGES : HYBRID_CHUNK_PAGES * 2;
          if (pagesInCurrentTab >= tabLimit) {
            activePageByBrowser.delete(browser);
            await page.close().catch(() => {});
            page = null;
          }
        }
      }
    }
  } finally {
    if (browser) {
      await closeBrowserSafely(browser);
    }
  }

  return chunkFiles;
}

/**
 * High-speed hybrid document extraction using headless Chromium:
 * Extracts in 30-page chunks flushed directly to disk, recycles tabs/browsers to keep
 * Chromium & V8 memory flat, and merges all chunk PDFs at the end before deleting temp files.
 */
async function extractHybridDocumentToBuffer(
  documentId,
  browserPath,
  startPage = null,
  endPage = null,
  html = null
) {
  let browser1 = await launchHybridBrowser(browserPath);
  const chunkDir = fs.mkdtempSync(path.join(os.tmpdir(), `scribdly-chunks-${documentId}-`));

  try {
    const { page: page1, totalPages } = await prepareHybridPage(browser1, documentId, html);

    // If initial embed HTML was missing/challenged, re-check rendered DOM after Chrome bypassed challenge:
    // pure scanned-image documents can immediately switch to fast parallel HTTP image extraction.
    const initialWasChallenged = !html || html.includes('Client Challenge') || html.length < 5000;
    if (initialWasChallenged) {
      const renderedHtml = await page1.content().catch(() => '');
      if (renderedHtml && renderedHtml.length > 5000 && !isHybridDocument(renderedHtml)) {
        console.log(
          `[Extractor] Post-challenge document ${documentId} is image-only; switching to fast parallel image download.`
        );
        await closeBrowserSafely(browser1);
        browser1 = null;
        return await extractImageDocumentToBuffer(documentId, renderedHtml, startPage, endPage);
      }
    }

    const from = Math.max(1, parseInt(startPage, 10) || 1);
    const to = Math.min(totalPages, parseInt(endPage, 10) || totalPages);
    if (from > to) {
      throw new Error(`Invalid page range ${from}..${to} for document with ${totalPages} pages.`);
    }

    const rangeCount = to - from + 1;
    let thumbnailUrl = '';
    const onThumbnail = (url) => {
      if (url && !thumbnailUrl) thumbnailUrl = url;
    };

    let completedCount = 0;
    const recordPageProgress = () => {
      completedCount++;
      if (completedCount % 5 === 0 || completedCount === rangeCount) {
        console.log(`[Extractor] Progress: ${completedCount}/${rangeCount} (range: ${from}..${to})`);
      }
    };

    const cookies = await page1.cookies().catch(() => null);
    const availRamBytes = getAvailableMemoryBytes();
    const minSecondWorkerBytes = 1200 * 1024 * 1024;
    const hasRamForSplit = availRamBytes >= minSecondWorkerBytes;
    if (LOCAL_HYBRID_WORKERS >= 2 && rangeCount >= 8 && !hasRamForSplit) {
      console.warn(
        `[Extractor] Available RAM ${(availRamBytes / 1024 / 1024).toFixed(0)}MB < 1200MB; keeping 1 Chromium worker to avoid swap thrashing.`
      );
    }
    const shouldSplit = LOCAL_HYBRID_WORKERS >= 2 && rangeCount >= 8 && hasRamForSplit;
    let chunkFiles1 = [];
    let chunkFiles2 = [];

    if (shouldSplit) {
      const mid = from + Math.ceil(rangeCount / 2) - 1;
      let browser2 = null;
      let page2 = null;

      try {
        browser2 = await launchHybridBrowser(browserPath);
        const prep2 = await prepareHybridPage(browser2, documentId, html, cookies);
        page2 = prep2.page;
      } catch (w2Err) {
        console.warn(
          `[Extractor] Secondary hybrid worker failed to initialize (${w2Err.message}), continuing with single worker.`
        );
        if (browser2) {
          await closeBrowserSafely(browser2);
          browser2 = null;
        }
      }

      if (page2 && browser2) {
        console.log(
          `[Extractor] Hybrid 2-core split (${HYBRID_CHUNK_PAGES}-page disk chunks) for ${documentId}: Worker 1 [${from}..${mid}], Worker 2 [${mid + 1}..${to}]`
        );
        const b1 = browser1;
        browser1 = null;
        [chunkFiles1, chunkFiles2] = await Promise.all([
          extractHybridRange({
            initialBrowser: b1,
            initialPage: page1,
            browserPath,
            documentId,
            html,
            cookies,
            chunkDir,
            startPage: from,
            endPage: mid,
            onThumbnail,
            onPageDone: recordPageProgress,
          }),
          extractHybridRange({
            initialBrowser: browser2,
            initialPage: page2,
            browserPath,
            documentId,
            html,
            cookies,
            chunkDir,
            startPage: mid + 1,
            endPage: to,
            onThumbnail,
            onPageDone: recordPageProgress,
          }),
        ]);
      } else {
        const b1 = browser1;
        browser1 = null;
        chunkFiles1 = await extractHybridRange({
          initialBrowser: b1,
          initialPage: page1,
          browserPath,
          documentId,
          html,
          cookies,
          chunkDir,
          startPage: from,
          endPage: to,
          onThumbnail,
          onPageDone: recordPageProgress,
        });
      }
    } else {
      const b1 = browser1;
      browser1 = null;
      chunkFiles1 = await extractHybridRange({
        initialBrowser: b1,
        initialPage: page1,
        browserPath,
        documentId,
        html,
        cookies,
        chunkDir,
        startPage: from,
        endPage: to,
        onThumbnail,
        onPageDone: recordPageProgress,
      });
    }

    const allChunkFiles = [...chunkFiles1, ...chunkFiles2];
    if (allChunkFiles.length === 0) {
      throw new Error(`Failed to capture any hybrid pages for document ${documentId} in range ${from}..${to}`);
    }

    const { pdfBytes, pageCount } = await mergePdfChunkFiles(allChunkFiles);
    return {
      pdfBuffer: Buffer.from(pdfBytes),
      totalPages,
      startPage: from,
      endPage: to,
      partPages: pageCount,
      thumbnailUrl,
    };
  } finally {
    if (browser1) {
      await closeBrowserSafely(browser1);
    }
    await fs.promises.rm(chunkDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Download a single image page with dual-origin CDN fallback and .jsonp blank-page handling
 */
async function fetchSingleImagePage(page) {
  const urlsToTry = [];
  if (page.imageUrl) {
    const primaryUrl = page.imageUrl.replace('html.scribdassets.com', 'html.scribd.com');
    urlsToTry.push(primaryUrl);
    const fallbackUrl = primaryUrl.replace('html.scribd.com', 'html.scribdassets.com');
    if (fallbackUrl !== primaryUrl) {
      urlsToTry.push(fallbackUrl);
    }
  }

  for (const url of urlsToTry) {
    try {
      const imgRes = await axios.get(url, {
        responseType: 'arraybuffer',
        timeout: 15000,
        headers: {
          'User-Agent': BROWSER_HEADERS['User-Agent'],
          Referer: 'https://www.scribd.com/',
          Accept: 'image/jpeg,image/png,*/*',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        validateStatus: (status) => status === 200,
      });
      if (imgRes.data && imgRes.data.length > 0) {
        return { page, buffer: Buffer.from(imgRes.data), isBlank: false };
      }
    } catch {
      // First origin failed, try fallback
    }
  }

  if (page.contentUrl) {
    const jsonpUrls = [
      page.contentUrl.replace('html.scribdassets.com', 'html.scribd.com'),
      page.contentUrl.replace('html.scribd.com', 'html.scribdassets.com'),
    ];

    for (const jUrl of jsonpUrls) {
      try {
        const jRes = await axios.get(jUrl, {
          timeout: 10000,
          headers: {
            'User-Agent': BROWSER_HEADERS['User-Agent'],
            Referer: 'https://www.scribd.com/',
          },
          validateStatus: (status) => status === 200,
        });

        if (jRes.data && typeof jRes.data === 'string') {
          const text = jRes.data.replace(/\\"/g, '"');
          const imgMatch =
            text.match(/<img[^>]+orig=["']([^"']+)["']/i) ||
            text.match(/<img[^>]+src=["']([^"']+)["']/i);

          if (imgMatch) {
            const altUrl = normalizeImageUrl(imgMatch[1]);
            if (altUrl && !urlsToTry.includes(altUrl)) {
              try {
                const altRes = await axios.get(altUrl, {
                  responseType: 'arraybuffer',
                  timeout: 15000,
                  headers: { Referer: 'https://www.scribd.com/' },
                  validateStatus: (status) => status === 200,
                });
                if (altRes.data && altRes.data.length > 0) {
                  return { page, buffer: Buffer.from(altRes.data), isBlank: false };
                }
              } catch {}
            }
          }

          const wMatch = text.match(/width:\s*(\d+)px/i);
          const hMatch = text.match(/height:\s*(\d+)px/i);
          const width = wMatch ? parseInt(wMatch[1], 10) : page.width || 900;
          const height = hMatch ? parseInt(hMatch[1], 10) : page.height || 1200;

          console.log(`[Extractor] 📄 Preserved blank page ${page.pageNum} (${width}x${height})`);
          return { page, buffer: null, isBlank: true, width, height };
        }
      } catch {}
    }
  }

  if (page.width && page.height) {
    console.warn(
      `[Extractor] ⚠️ Image failed for page ${page.pageNum}; inserting blank page (${page.width}x${page.height})`
    );
    return { page, buffer: null, isBlank: true, width: page.width, height: page.height };
  }

  console.warn(`[Extractor] Warning: Failed to fetch image for page ${page.pageNum} from all origins.`);
  return { page, buffer: null, isBlank: false };
}

/**
 * Execute an async task over items using a sliding-window worker pool (no batch tail latency)
 */
async function runSlidingPool(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) break;
      results[idx] = await workerFn(items[idx], idx);
    }
  }

  const slots = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: slots }, () => worker()));
  return results;
}

/**
 * Compile normalized page items in a dedicated Node worker_thread
 */
function runPdfCompileWorker(items) {
  const workerPath = path.join(__dirname, 'pdfCompileWorker.js');
  const transferList = [];
  const preparedItems = items.map((item) => {
    if (item.isBlank || !item.buffer) {
      return {
        pageNum: item.pageNum,
        isBlank: Boolean(item.isBlank),
        width: item.width,
        height: item.height,
      };
    }
    // Create an unpooled Uint8Array copy so its ArrayBuffer is safe for zero-copy transfer
    const copy = Uint8Array.from(item.buffer);
    transferList.push(copy.buffer);
    return {
      pageNum: item.pageNum,
      isBlank: false,
      isPng: Boolean(item.isPng),
      buffer: copy,
    };
  });

  return new Promise((resolve, reject) => {
    const worker = new Worker(workerPath, {
      workerData: { items: preparedItems },
      transferList,
    });
    let settled = false;

    worker.on('message', (msg) => {
      if (settled) return;
      settled = true;
      if (msg && msg.ok && msg.pdfBytes) {
        resolve(msg.pdfBytes);
      } else {
        reject(new Error((msg && msg.error) || 'Worker PDF compilation failed'));
      }
    });

    worker.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    worker.on('exit', (code) => {
      if (!settled && code !== 0) {
        settled = true;
        reject(new Error(`PDF compile worker exited with code ${code}`));
      }
    });
  });
}

/**
 * Inline fallback compilation when document is tiny or worker_threads fail
 */
async function compileItemsInline(items) {
  const pdfDoc = await PDFDocument.create();
  for (const item of items) {
    if (!item) continue;
    if (item.isBlank) {
      pdfDoc.addPage([item.width || 900, item.height || 1200]);
      continue;
    }
    if (!item.buffer) continue;
    try {
      const embeddedImg = item.isPng
        ? await pdfDoc.embedPng(item.buffer)
        : await pdfDoc.embedJpg(item.buffer);
      const { width, height } = embeddedImg;
      const pdfPage = pdfDoc.addPage([width, height]);
      pdfPage.drawImage(embeddedImg, { x: 0, y: 0, width, height });
    } catch (embErr) {
      console.warn(`[Extractor] Warning: Could not embed image ${item.pageNum}: ${embErr.message}`);
    }
  }
  return await pdfDoc.save();
}

/**
 * Compile downloaded image items across up to 2 worker_threads on a 2-core CPU
 */
async function compileItemsMultiCore(items) {
  if (items.length < 8) {
    return { pdfBytes: await compileItemsInline(items), partsUsed: 1 };
  }

  try {
    if (items.length >= 20 && CPU_CORES >= 2) {
      const mid = Math.ceil(items.length / 2);
      const [part1Bytes, part2Bytes] = await Promise.all([
        runPdfCompileWorker(items.slice(0, mid)),
        runPdfCompileWorker(items.slice(mid)),
      ]);

      const mergedDoc = await PDFDocument.load(part1Bytes);
      const doc2 = await PDFDocument.load(part2Bytes);
      const copied = await mergedDoc.copyPages(doc2, doc2.getPageIndices());
      copied.forEach((p) => mergedDoc.addPage(p));
      return { pdfBytes: await mergedDoc.save(), partsUsed: 2 };
    }

    const pdfBytes = await runPdfCompileWorker(items);
    return { pdfBytes, partsUsed: 1 };
  } catch (workerErr) {
    console.warn(`[Extractor] Worker thread compilation fallback to inline: ${workerErr.message}`);
    return { pdfBytes: await compileItemsInline(items), partsUsed: 1 };
  }
}

/**
 * Ultra-fast direct CDN image extraction for pure image-based / scanned documents:
 * Uses a sliding-window download pool and multi-core worker_threads PDF assembly.
 */
async function extractImageDocumentToBuffer(documentId, html, startPage = null, endPage = null) {
  const { pages, totalPages } = await parseDocumentPages(html);

  if (totalPages === 0) {
    throw new Error('No printable image pages found in this document.');
  }

  const from = Math.max(1, parseInt(startPage, 10) || 1);
  const to = Math.min(totalPages, parseInt(endPage, 10) || totalPages);
  const targetPages = pages.filter((p) => p.pageNum >= from && p.pageNum <= to);
  if (targetPages.length === 0) {
    throw new Error(`No printable image pages found in range ${from}..${to}.`);
  }

  const thumbnailUrl = from === 1 ? (pages[0]?.imageUrl || '') : '';
  let downloadedCount = 0;

  const downloadedResults = await runSlidingPool(
    targetPages,
    LOCAL_IMAGE_CONCURRENCY,
    async (page) => {
      const res = await fetchSingleImagePage(page);
      downloadedCount++;
      if (downloadedCount % 20 === 0 || downloadedCount === targetPages.length) {
        console.log(`[Extractor] Image download progress: ${downloadedCount}/${targetPages.length} (range: ${from}..${to})`);
      }
      return res;
    }
  );

  const compileItems = downloadedResults
    .map((item) => {
      if (!item) return null;
      if (item.isBlank) {
        return {
          pageNum: item.page.pageNum,
          isBlank: true,
          width: item.width || 900,
          height: item.height || 1200,
        };
      }
      if (!item.buffer) return null;
      const isPng =
        item.page.imageUrl?.endsWith('.png') ||
        (item.buffer[0] === 0x89 && item.buffer[1] === 0x50);
      return {
        pageNum: item.page.pageNum,
        isBlank: false,
        isPng,
        buffer: item.buffer,
      };
    })
    .filter(Boolean);

  if (compileItems.length === 0) {
    throw new Error(
      `Failed to embed any image pages into PDF (${targetPages.length} pages attempted in range ${from}..${to}).`
    );
  }

  const { pdfBytes } = await compileItemsMultiCore(compileItems);
  let partPages = compileItems.length;
  if (pdfBytes.byteLength < 1000) {
    const checkDoc = await PDFDocument.load(pdfBytes);
    partPages = checkDoc.getPageCount();
    if (partPages === 0) {
      throw new Error(
        `Failed to embed any image pages into PDF (${targetPages.length} pages attempted in range ${from}..${to}).`
      );
    }
  }

  return {
    pdfBuffer: Buffer.from(pdfBytes),
    totalPages,
    startPage: from,
    endPage: to,
    partPages,
    thumbnailUrl,
  };
}

// ─── Main Entry Point ─────────────────────────────────
/**
 * Extract a Scribd document to PDF and return raw bytes.
 * @param {string} documentId - Numeric Scribd document ID
 * @param {string|null} [initialHtml] - Optional pre-fetched embed HTML from the base VPS
 * @param {number|null} [startPage] - Starting page number (inclusive)
 * @param {number|null} [endPage] - Ending page number (inclusive)
 * @returns {{ pdfBuffer: Buffer, totalPages: number, startPage: number, endPage: number, partPages: number, thumbnailUrl: string }}
 */
async function extractToPdfBuffer(documentId, initialHtml = null, startPage = null, endPage = null) {
  let html = initialHtml;

  // If HTML is an embed failure page, discard it so we navigate to the main document page
  if (html && isDocumentConversionFailed(html)) {
    html = null;
  }

  if (!html || typeof html !== 'string' || html.length < 1000) {
    const fetched = await fetchEmbedHtml(documentId).catch(() => null);
    if (fetched && !isDocumentConversionFailed(fetched) && !fetched.includes('Client Challenge')) {
      html = fetched;
    } else {
      html = null;
    }
  }

  const browserPath = getBrowserExecutablePath();
  const isHybrid = html ? isHybridDocument(html) : false;
  const isChallenge = !html || html.includes('Client Challenge') || html.length < 5000;

  if ((isHybrid || isChallenge) && browserPath) {
    return await extractHybridDocumentToBuffer(documentId, browserPath, startPage, endPage, html);
  }

  if (!html || isChallenge) {
    throw new Error(
      'Scribd served a bot challenge or content was unavailable. Headless Chrome is required to bypass it, but Chrome/Chromium is not installed on this server.'
    );
  }

  // Fast path: direct image extraction with browser fallback on failure
  try {
    return await extractImageDocumentToBuffer(documentId, html, startPage, endPage);
  } catch (imgErr) {
    if (browserPath) {
      console.warn(`[Extractor] Image extraction failed (${imgErr.message}). Falling back to browser...`);
      return await extractHybridDocumentToBuffer(documentId, browserPath, startPage, endPage, html);
    }
    throw imgErr;
  }
}

// ─── Document Inspection (Fast Page Count Discovery) ─
/**
 * Quickly inspects total page count for a document without capturing screenshots.
 */
async function inspectDocumentInfo(documentId, initialHtml = null) {
  let html = initialHtml;

  if (html && isDocumentConversionFailed(html)) {
    html = null;
  }

  const matchPageCount = (src) =>
    src.match(new RegExp(`${documentId}[\\s\\S]{1,500}?"page_count"\\s*:\\s*(\\d+)`, 'i')) ||
    src.match(new RegExp(`"page_count"\\s*:\\s*(\\d+)[\\s\\S]{1,500}?${documentId}`, 'i')) ||
    src.match(/"page_count"\s*:\s*(\d+)/i) ||
    src.match(/totalPages["']?\s*:\s*(\d+)/i) ||
    src.match(/docManager\.pageCount\s*=\s*(\d+)/i);

  // 1. Fast regex lookup if HTML was provided
  if (html && typeof html === 'string') {
    const docPageMatch = matchPageCount(html);
    if (docPageMatch && docPageMatch[1]) {
      const totalPages = parseInt(docPageMatch[1], 10);
      if (totalPages > 0) return { totalPages };
    }
  }

  // 2. Fetch embed HTML if not provided
  if (!html || html.length < 1000) {
    const fetched = await fetchEmbedHtml(documentId).catch(() => null);
    if (fetched && !isDocumentConversionFailed(fetched)) {
      html = fetched;
    }
  }

  if (html && typeof html === 'string' && !html.includes('Client Challenge')) {
    const m = matchPageCount(html);
    if (m && m[1]) {
      const totalPages = parseInt(m[1], 10);
      if (totalPages > 0) return { totalPages };
    }
  }

  // 3. Fast headless browser inspect (only waits for metadata to load, doesn't capture screenshots)
  const browserPath = getBrowserExecutablePath();
  if (!browserPath) {
    return { totalPages: 1 };
  }

  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), `chrome-peek-${documentId}-${Date.now()}-`));
  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath: browserPath,
      headless: 'new',
      protocolTimeout: 30000,
      userDataDir: sessionDir,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-crash-reporter',
        '--crash-dumps-dir=/tmp',
      ],
    });
    activeBrowsers.set(browser, { sessionDir });

    const page = await browser.newPage();
    if (
      html &&
      typeof html === 'string' &&
      html.length > 1000 &&
      !html.includes('Client Challenge') &&
      !isDocumentConversionFailed(html)
    ) {
      let pageHtml = html.replace(/https?:\/\/html\.scribdassets\.com/g, 'https://html.scribd.com');
      if (!pageHtml.includes('<base')) {
        pageHtml = pageHtml.replace(/<head[^>]*>/i, '$&<base href="https://www.scribd.com/">');
      }
      await page.setContent(pageHtml, { waitUntil: 'domcontentloaded' });
    } else {
      await page.goto(`https://www.scribd.com/document/${documentId}`, {
        waitUntil: 'domcontentloaded',
        timeout: 20000,
      });
    }

    await page.waitForFunction(
      () => !!window.docManager || !!document.querySelector('.outer_page, .newpage'),
      { timeout: 15000 }
    );

    const docInfo = await page.evaluate(() => {
      if (window.docManager && window.docManager.pages && Object.keys(window.docManager.pages).length > 0) {
        return { totalPages: Object.keys(window.docManager.pages).length };
      }
      const outerCount = document.querySelectorAll('.outer_page').length;
      if (outerCount > 0) return { totalPages: outerCount };
      return { totalPages: document.querySelectorAll('.newpage').length };
    });

    return { totalPages: docInfo.totalPages || 1 };
  } catch (err) {
    console.warn(`[Extractor] Inspect error for ${documentId}: ${err.message}`);
    return { totalPages: 1 };
  } finally {
    if (browser) {
      await closeBrowserSafely(browser);
    } else {
      await fs.promises.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

module.exports = {
  extractToPdfBuffer,
  inspectDocumentInfo,
  getBrowserExecutablePath,
  cleanupAllBrowsers,
  fetchEmbedHtml,
  parseDocumentPages,
  isHybridDocument,
  isDocumentConversionFailed,
};
