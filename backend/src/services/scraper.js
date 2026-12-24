const axios = require('axios');
const cheerio = require('cheerio');
const crypto = require('crypto');
const { launchBrowser, acquirePage, releasePage, navigate, noteFallback, puppeteerSummary } = require('./puppeteerNav');
const pdfParse = require('pdf-parse/lib/pdf-parse.js');
const { embedTexts } = require('./embeddings');
const { analyzePageStructure } = require('./claude');
const { isStale } = require('./staleness');
const { buildHoursChunk } = require('./hoursChunk');
const { tryEmbed } = require('./embedGuard');
const { classifyFetchFailure, noteEmptyAfterRender } = require('./fetchFailure');
const { toParagraphs, isScheduleLine } = require('./scheduleLines');
const { LEO_USER_AGENT, shouldSkipUrl } = require('./robots');
const { noteDocLinks, embedLinkedDocs, DOC_REREAD_DAYS } = require('./linkedDocs');
const { stripConsentNodes, stripConsentInPage, isConsentParagraph } = require('./consentStrip');
const { crawlableUrl, dropNearEmptyChunks } = require('./crawlFilter');
const { createChromeTracker, isBoilerplate, cachedStructure } = require('./boilerplate'); // LEO-141
const { canonicalUrl, resolveCanonicalOrigin, inSite, urlKey } = require('./canonicalUrl');
const { orderPages, makeLinkQueue } = require('./scrapeOrder'); // LEO-138 — deterministic order
const { withTitleHeading, mergeTargetFor, sectionLen } = require('./chunkShape'); // LEO-147
const { createDateTracker } = require('./contentDate'); // LEO-142 — page dates + sitemap discovery

const { MAX_PAGES } = require('./crawlLimits');
const CONCURRENCY = 5; // pages fetched in parallel per batch
const CHUNK_TARGET  = 1200; // flush chunk when buffer reaches this size
const CHUNK_MAX     = 1800; // hard cap — a single unit may never exceed this
const CHUNK_OVERLAP = 200;  // chars of sentence-boundary overlap carried into next chunk
const THIN_PAGE_THRESHOLD    = 300; // chars — below this, page is held for multi-URL grouping
const MAX_HEADING_OCCURRENCES = 5;  // heading text seen more than this is boilerplate
const BOILERPLATE_MAX = 200;        // paragraphs shorter than this are deduped across pages
const TINY_BUF_THRESHOLD     = 200; // merge buffer below this is never flushed alone — absorbs into next section

// URL patterns that indicate high-change pages
const HIGH_PRIORITY_PATTERNS = [
  /\/menu/i, /\/hours/i, /\/events/i, /\/specials/i, /\/news/i,
  /\/blog/i, /\/sermons/i, /\/schedule/i, /\/calendar/i,
];

function isPriorityUrl(url) {
  return HIGH_PRIORITY_PATTERNS.some((p) => p.test(url));
}

function hashContent(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// Paragraphs shorter than 20 chars are usually nav noise — but contact info (emails,
// phone numbers) must be kept even when short. This predicate is used in every
// paragraph filter pass so all four sites stay in sync.
const PHONE_RE           = /\(?\d{3}\)?[\s.\-]\d{3}[\s.\-]\d{4}/;
const MONEY_RE           = /[$€£¥]\s*\d[\d.,]*/;
const TIME_RE            = /\d{1,2}(:\d{2})?\s*(am|pm|a\.m\.|p\.m\.)/i;
const ADDRESS_FRAGMENT_RE = /\b(suite|ste\.?|apt\.?|unit|floor|fl\.?)\s*[\w\d-]+/i;
const SOCIAL_HANDLE_RE   = /@\w{3,}/;
const SHORT_URL_RE       = /\bhttps?:\/\/\S+/i;

// Strip [SB] block marker(s) from a paragraph — called after keepPara filtering.
function stripBlockMarker(p) {
  return p.startsWith('[SB]') ? p.replace(/^(?:\[SB\])+/, '') : p;
}

// Heading markers carry the heading's DOM id when it has one: [H2#the-id] Title (LEO-032).
// ONE regex for every consumer — keepPara, the chunkText H1/H2 split, buildGroupChunks and
// the Puppeteer hasH1 trigger all match through this. They were four separate literals; a
// widening that missed one would silently degrade chunk labels for every entity on the next
// LeoRefresh. Group 1 = level, group 2 = anchor (undefined when the heading had no id).
const H_MARKER_RE = /^\[H([123])(?:#([^\]\s]*))?\] /;
// Anchor-tolerant, unanchored form — for "does this text contain an H1 anywhere" tests.
const H1_ANYWHERE_RE = /\[H1(?:#[^\]\s]*)?\]/;

// H3 markers (and any heading not consumed as a section boundary) travel into chunk BODY
// text. The anchor must be dropped there or every such chunk grows by the anchor's length
// and stops matching pre-LEO-032 content byte-for-byte — which is exactly how a rescrape
// would silently re-embed unchanged pages. The marker itself stays; only '#id' goes.
function stripMarkerAnchor(p) {
  return p.replace(H_MARKER_RE, (_m, lvl) => `[H${lvl}] `);
}

// cs = crawlSettings (entity-level). Always-on regexes are hardcoded;
// optional ones are gated on cs flags.
// Paragraphs prefixed with [SB] (emitted by semantic leaf elements in extractStructuredText)
// use a 4-char floor — short but real content like "Closed Sundays" or table cell values passes.
// All other paragraphs (inline element text, generic divs) keep the 20-char floor.
function keepPara(p, cs = {}) {
  if (isConsentParagraph(p)) return false; // LEO-132 — cookie-banner boilerplate
  if (isBoilerplate(p, cs)) return false;  // LEO-141 — site-wide block, kept once in the 'Site-wide info' chunk
  const isSB = p.startsWith('[SB]');
  const bare = isSB ? p.replace(/^(?:\[SB\])+/, '') : p;
  const minLen = isSB ? 4 : 20;
  return bare.length >= minLen
    || H_MARKER_RE.test(bare)
    || /\S+@\S+\.\S+/.test(bare)
    || PHONE_RE.test(bare)
    || MONEY_RE.test(bare)
    || TIME_RE.test(bare)
    || ADDRESS_FRAGMENT_RE.test(bare)
    || isScheduleLine(bare) // LEO-143 — clock time, weekday, date or price, whatever the length
    || (cs.keepSocialHandles && SOCIAL_HANDLE_RE.test(bare))
    || (cs.keepShortUrls    && SHORT_URL_RE.test(bare));
}

// Estimate the unique content length of a page's text without a full seenParaHashes pass.
// cs is NOT optional at a crawl call site (LEO-168): cs-blind it keeps the site-wide chrome that
// embedPageData's keepPara(p, cs) strips — a padded card then measures non-thin here, thin there.
function estimateContentLen(text, cs = {}) {
  return toParagraphs(text)
    .filter(p => keepPara(p, cs))
    .map(stripBlockMarker)
    .join('\n\n').length;
}

// Returns the parent-path URL used to group thin pages under a common key.
// e.g. https://site.com/staff/kelly-robinson/ → https://site.com/staff/
// Falls back to origin for top-level pages (e.g. /about → /).
function getGroupUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    const path = u.pathname.replace(/\/$/, ''); // strip trailing slash
    const lastSlash = path.lastIndexOf('/');
    u.pathname = lastSlash <= 0 ? '/' : path.slice(0, lastSlash) + '/';
    u.search = '';
    u.hash = '';
    return canonicalUrl(u.href); // LEO-137 — u.href re-adds the slash getGroupUrl just stripped
  } catch {
    return urlStr;
  }
}

// Script src patterns and DOM markers that indicate a JS-rendered page.
// When detected, Puppeteer is used regardless of content length — these platforms
// render real content client-side and axios/cheerio will miss it.
const JS_FRAMEWORK_SCRIPTS = [
  /\breact\b/i,             // React (react.js, react-dom, react-router…)
  /\bvue\b/i,               // Vue.js (vue.js, vue-router, vuetify…)
  /\bangular\b/i,           // Angular
  /\bsvelte\b/i,            // Svelte
  /\/_next\//i,             // Next.js (/_next/static/…)
  /\bnuxt\b/i,              // Nuxt.js
  /\bgatsby\b/i,            // Gatsby
  /webflow\.com/i,          // Webflow CDN
  /squarespace\.com/i,      // Squarespace CDN
  /squarecdn\.com/i,        // Square Online CDN
  /squareupscdn\.com/i,     // Square CDN (alternate)
  /shopify\.com\/s\//i,     // Shopify CDN
  /wixstatic\.com/i,        // Wix CDN
  /weebly\.com/i,           // Weebly CDN
];

const JS_GENERATOR_RE = /webflow|squarespace|wix|shopify|squareup/i;

// Returns true if the page likely requires JS rendering.
// Must be called before script tags are removed from the cheerio DOM.
function detectsJsFramework($) {
  // Check script src attributes for framework/platform CDN patterns
  const scriptSrcs = $('script[src]').map((_, el) => $(el).attr('src') || '').get();
  if (scriptSrcs.some(src => JS_FRAMEWORK_SCRIPTS.some(p => p.test(src)))) return true;

  // Check meta generator tag (Webflow, Squarespace, Wix etc. all set this)
  const generator = $('meta[name="generator"]').attr('content') || '';
  if (JS_GENERATOR_RE.test(generator)) return true;

  // Framework-specific DOM mount-point markers
  if ($('[data-reactroot], #__next, #__nuxt, [data-v-app]').length > 0) return true;

  return false;
}

// Semantic leaf elements — their content gets a lower keepPara floor (4 chars vs 20).
// Inline elements (a, span, button, label) are absent and retain the standard 20-char floor.
// h4-h6 are included so short minor headings ("Hours", "Menu") survive the floor —
// only h1-h3 get [H*] markers, so without this a 5-char h4 was silently dropped.
const SEMANTIC_LEAF_TAGS = new Set(['p', 'dt', 'dd', 'td', 'th', 'blockquote', 'figcaption', 'address', 'h4', 'h5', 'h6']);

// Block-level tags that warrant a paragraph break in extracted text.
const BLOCK_TAGS = new Set([
  'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'li', 'td', 'th', 'article', 'section', 'blockquote',
  'main', 'ul', 'ol', 'table', 'tr', 'figure', 'figcaption', 'address',
]);

// Recursively walk the DOM and emit text with paragraph breaks around block elements.
// This is more reliable than cheerio's .text() which flattens all whitespace.
function extractStructuredText($, el) {
  let out = '';
  $(el).contents().each((_, node) => {
    if (node.type === 'text') {
      out += node.data;
    } else if (node.type === 'tag') {
      const tag = node.name.toLowerCase();
      const inner = extractStructuredText($, node);
      if (tag === 'br') {
        out += '\n';
      } else if (tag === 'h1' || tag === 'h2' || tag === 'h3') {
        // Prefix headings so paragraph dedup can exempt them — page titles must never be filtered.
        // The DOM id rides along as [H2#the-id] so chunks can deep-link to the section (LEO-032).
        const id = ($(node).attr('id') || '').trim();
        out += '\n\n[' + tag.toUpperCase() + (id ? '#' + id : '') + '] ' + inner.trim() + '\n\n';
      } else if (tag === 'ul' || tag === 'ol') {
        // Join list items into a single comma-separated line so short items (e.g. product names,
        // partner names, staff titles) are never individually killed by the keepPara length floor.
        // Strip [SB] from item text before joining — the joined string gets [SB] as a unit.
        const items = [];
        $(node).children('li').each((_, li) => {
          const t = extractStructuredText($, li).replace(/\[SB\]/g, '').replace(/\n+/g, ' ').trim();
          if (t) items.push(t);
        });
        if (items.length) out += '\n\n[SB]' + items.join(', ') + '\n\n';
      } else if (SEMANTIC_LEAF_TAGS.has(tag)) {
        // Strip any nested [SB] markers before wrapping the whole unit — prevents double-marking
        // when semantic elements are nested (e.g. <td><p>text</p></td>).
        const trimmed = inner.replace(/\[SB\]/g, '').trim();
        if (trimmed) out += '\n\n[SB]' + trimmed + '\n\n';
      } else if (BLOCK_TAGS.has(tag)) {
        out += '\n\n' + inner + '\n\n';
      } else {
        out += inner;
      }
    }
  });
  return out;
}

// Price patterns used by both the main scraper and the variant sweep.
const PRICE_RE        = /[$€£¥]\s*\d[\d.,]*/;
const PRICE_RANGE_RE  = /[$€£¥]\s*\d[\d.,]*\s*[-–—]\s*[$€£¥]?\s*\d[\d.,]*/;

// Build a compact DOM summary of a page for Haiku structural analysis.
// Emits tag + up to 3 classes/id + first 50 chars of direct text per element,
// max 3 levels of nesting depth. Skips empty elements. Output is capped at 6000 chars.
function buildDomSummary($, maxDepth = 3) {
  const lines = [];

  function walk(el, depth) {
    if (!el || depth > maxDepth) return;
    $(el).children().each((_, child) => {
      const tag = child.name?.toLowerCase();
      if (!tag || ['script', 'style', 'noscript', 'svg', 'path', 'head'].includes(tag)) return;

      const cls = ($(child).attr('class') || '').trim().split(/\s+/).filter(Boolean).slice(0, 3).join('.');
      const id  = $(child).attr('id') || '';
      // Direct text only (not recursive) — clone + remove children to avoid flattening deep subtrees
      const directText = $(child).clone().children().remove().end().text().replace(/\s+/g, ' ').trim().slice(0, 50);
      const hasChildren = $(child).children().length > 0;

      if (!directText && !hasChildren) return;

      const selector = tag + (id ? '#' + id : '') + (cls ? '.' + cls : '');
      lines.push('  '.repeat(depth) + selector + (directText ? ` "${directText}"` : ''));
      walk(child, depth + 1);
    });
  }

  walk($('body')[0], 0);
  const result = lines.join('\n');
  return result.length > 6000 ? result.slice(0, 6000) + '\n[truncated]' : result;
}

// knownHasVariants — true when ScrapedPage.hasVariants was set on a previous crawl,
// meaning we skip trigger detection and always run the sweep.
// plainTextLength — chars Pass 1 already extracted for this URL, so a salvaged
// nav timeout is only used when it beats what it would replace (LEO-149).
async function fetchPageWithPuppeteer(url, browser, cs = {}, knownHasVariants = false, pass1Filters = {}, plainTextLength = 0) {
  const page = await acquirePage(browser);
  try {
    // Say who we are (LEO-071) — this used to claim to be desktop Chrome
    await page.setUserAgent(LEO_USER_AGENT);

    // Navigation, settle wait and container-safe Chromium args all live in
    // puppeteerNav (LEO-146) — it salvages a timed-out page that did render.
    await navigate(page, url, { browser, plainTextLength });

    // Deterministic consent banners (LEO-132) plus the Pass 1 structural filters
    // (Haiku-identified boilerplate) — one removal pass, in browser context.
    await stripConsentInPage(page, pass1Filters.exclude, url);

    const result = await page.evaluate(() => {
      // Only remove script/style/noscript — JS frameworks (Square, Webflow, etc.)
      // often render real content inside nav/header/footer so we leave those alone
      ['script', 'style', 'noscript'].forEach((tag) => {
        document.querySelectorAll(tag).forEach((el) => el.remove());
      });
      // Join list items into a single line before innerText so short items
      // (product names, partner names, etc.) survive the keepPara length floor.
      // Use textContent (not innerText) to avoid forcing layout reflow per element.
      // Skip large lists (>30 items) — product catalog pages with hundreds of items
      // produce unhelpful mega-strings and cause performance issues.
      document.querySelectorAll('ul, ol').forEach((list) => {
        const lis = [...list.querySelectorAll(':scope > li')];
        if (lis.length > 30) return;
        const items = lis.map(li => li.textContent.trim()).filter(Boolean);
        if (items.length) {
          const p = document.createElement('p');
          p.textContent = items.join(', ');
          list.replaceWith(p);
        }
      });
      // Prefix headings with markers before innerText extraction so dedup can exempt them.
      // innerText flattens structure, so we inject the markers into the DOM text directly.
      document.querySelectorAll('h1, h2, h3').forEach((el) => {
        const tag = el.tagName.toLowerCase();
        const id = (el.id || '').trim();
        el.prepend(`[${tag.toUpperCase()}${id ? '#' + id : ''}] `);
      });
      const text = (document.body?.innerText || '')
        .replace(/[ \t]+/g, ' ')
        .replace(/ *\n */g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      const links = [...document.querySelectorAll('a[href]')]
        .map((a) => a.getAttribute('href'))
        .filter((href) => href && !href.startsWith('#') && !href.startsWith('mailto:'));
      return { text, links, title: document.title };
    });

    // Variant price sweep — runs when:
    //   (a) setting enabled AND page has a price range (anchor = that range element)
    //   (b) setting enabled AND no price found at all (DOM search from select)
    //   (c) previously tagged as hasVariants (skip detection, go straight to sweep)
    const hasRange = PRICE_RANGE_RE.test(result.text);
    const shouldSweep = cs.variantPriceSweep && (knownHasVariants || hasRange || !PRICE_RE.test(result.text));
    result.hasVariants = false;

    if (shouldSweep) {
      const variantLines = await sweepVariantPrices(page);
      if (variantLines.length) {
        result.text += '\n\nVariant Pricing:\n' + variantLines.join('\n');
        result.hasVariants = true;
        console.log(`Variant sweep: ${url} — captured ${variantLines.length} variant/price pairs`);
      }
    }

    result.text = withTitleHeading(result.text, result.title, url); // LEO-147
    console.log(`Puppeteer: ${url} — ${result.text.length} chars`);
    return result;
  } finally {
    await releasePage(page, browser);
  }
}

// Iterate every <select> on the page, poll for price changes per option.
// Re-queries the DOM fresh on every poll tick so React re-renders (which replace
// DOM nodes rather than updating them in place) don't leave us with stale handles.
async function sweepVariantPrices(page) {
  const lines = [];
  const selects = await page.$$('select');

  for (const select of selects) {
    const options = await page.evaluate((sel) =>
      [...sel.options].map(o => ({ value: o.value, label: o.text.trim() })).filter(o => o.value),
      select
    );
    if (!options.length) continue;

    for (const { value, label } of options) {
      await page.evaluate((sel, val) => {
        sel.value = val;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        sel.dispatchEvent(new Event('input',  { bubbles: true }));
      }, select, value);

      // Poll by re-querying DOM fresh each tick — outward search from the select
      // so we find the price element closest to it, not a price in "Similar Items".
      // textContent (not innerText) avoids forced reflow.
      let price = null;
      for (let i = 0; i < 15; i++) {
        await new Promise(r => setTimeout(r, 100));
        price = await page.evaluate((sel) => {
          const RE = /[$€£¥]\s*\d[\d.,]*/;
          function search(el, depth) {
            if (depth > 8 || !el?.parentElement) return null;
            for (const sib of el.parentElement.children) {
              if (sib === el) continue;
              const txt = sib.textContent?.trim();
              if (txt && RE.test(txt) && txt.length < 40) return txt;
              for (const child of sib.children) {
                const ct = child.textContent?.trim();
                if (ct && RE.test(ct) && ct.length < 40) return ct;
              }
            }
            return search(el.parentElement, depth + 1);
          }
          const r = search(sel, 0);
          return r ? r.replace(/\s+/g, ' ') : null;
        }, select);
        if (price) break;
      }

      if (price) lines.push(`${label}: ${price}`);
    }
  }

  return lines;
}

async function fetchPage(url, browser, cs = {}, knownHasVariants = false, pass1Filters = {}) {
  const response = await axios.get(url, {
    timeout: 10000,
    responseType: 'arraybuffer',
    headers: { 'Accept-Encoding': 'identity', 'User-Agent': LEO_USER_AGENT },
  });

  const contentType = response.headers['content-type'] || '';

  // Parse PDFs — often contain the most structured content (menus, schedules, etc.)
  if (contentType.includes('application/pdf')) {
    const pdf = await pdfParse(response.data);
    const text = pdf.text.replace(/\s+/g, ' ').trim();
    return { text, links: [], usedPuppeteer: false };
  }

  // Skip images and other binary types
  if (!contentType.includes('text/html')) {
    throw new Error(`Skipping non-HTML/PDF content type: ${contentType}`);
  }

  const html = response.data.toString('utf8');

  // Guard against binary data slipping through
  if (html.includes('\x00')) {
    throw new Error('Binary data detected in HTML response');
  }

  const $ = cheerio.load(html);

  // LEO-142 — read the page's own date BEFORE script tags go, or the JSON-LD goes with them.
  if (cs.dates) cs.dates.note($, url);

  // Detect JS frameworks BEFORE removing script tags — detection reads script src attrs.
  const jsFramework = browser && detectsJsFramework($);

  // Decode Cloudflare email obfuscation — CF replaces emails with [email protected]
  // and an XOR-encoded href. Decode before text extraction so real emails end up in chunks.
  $('a[href^="/cdn-cgi/l/email-protection#"]').each((_, el) => {
    const encoded = $(el).attr('href').split('#')[1];
    if (!encoded) return;
    try {
      const r = parseInt(encoded.slice(0, 2), 16);
      let email = '';
      for (let n = 2; n < encoded.length; n += 2) {
        email += String.fromCharCode(parseInt(encoded.slice(n, n + 2), 16) ^ r);
      }
      $(el).replaceWith(email);
    } catch { /* malformed encoding, leave as-is */ }
  });

  // Remove nav and footer boilerplate. Leave <header> — many CMS templates
  // place the page H1 inside <header class="entry-header"> and stripping it
  // caused staff/page titles to vanish from chunks. <nav> removal already
  // handles navigation menus whether they're inside <header> or not.
  $('nav, footer, script, style, noscript').remove();

  // Apply Pass 1 structural filters (Haiku-identified boilerplate selectors)
  for (const sel of (pass1Filters.exclude || [])) {
    try { $(sel).remove(); } catch { /* invalid selector — skip */ }
  }

  // Server-rendered cookie-consent banners (LEO-132) — deterministic, so a
  // banner Pass 1 missed still never reaches the embeddings.
  stripConsentNodes($, url);

  const text = extractStructuredText($, $('body')[0])
    .replace(/[ \t]+/g, ' ')       // collapse horizontal whitespace only
    .replace(/ *\n */g, '\n')      // strip spaces that crept around newlines
    .replace(/\n{3,}/g, '\n\n')    // normalize 3+ newlines → double
    .trim();
  const links = [];

  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    if (href && !href.startsWith('#') && !href.startsWith('mailto:')) {
      links.push(href);
    }
  });

  // Pass 2 — use Puppeteer if JS framework detected, or if cheerio found no H1
  // (a missing H1 suggests a JS-rendered shell that didn't produce real structure).
  const hasH1 = H1_ANYWHERE_RE.test(text);
  const needsPuppeteer = jsFramework || !hasH1;
  if (needsPuppeteer && browser) {
    const reason = jsFramework ? 'JS framework detected' : 'no H1 found (possible JS shell)';
    console.log(`${reason} on ${url} — retrying with Puppeteer`);
    try {
      const puppeteerResult = await fetchPageWithPuppeteer(url, browser, cs, knownHasVariants, pass1Filters, text.length);
      return { ...puppeteerResult, usedPuppeteer: true };
    } catch (err) {
      noteFallback(browser, url, err, text.length);
    }
  }

  return { text: withTitleHeading(text, $('title').first().text(), url), links, usedPuppeteer: false, hasVariants: false };
}

// Returns the trailing overlap to carry into the next chunk.
// Walks back from the end of `text` to find a clean sentence boundary.
function trailingOverlap(text) {
  if (text.length <= CHUNK_OVERLAP) return text;
  const window = text.slice(-(CHUNK_OVERLAP * 2));
  const matches = [...window.matchAll(/[.!?]\s+/g)];
  for (let i = matches.length - 1; i >= 0; i--) {
    const start = matches[i].index + matches[i][0].length;
    const candidate = window.slice(start);
    if (candidate.length >= 40 && candidate.length <= CHUNK_OVERLAP * 1.5) return candidate;
  }
  const tail = text.slice(-CHUNK_OVERLAP);
  const space = tail.indexOf(' ');
  return space !== -1 ? tail.slice(space + 1) : tail;
}

// Split a block of text into sentences (period/exclamation/question followed by whitespace).
function toSentences(text) {
  return text.match(/[^.!?]+[.!?]+(?:\s|$)|[^.!?]+$/g)?.map(s => s.trim()).filter(Boolean) ?? [text];
}

// H2-aware semantic chunking.
//
// Strategy:
//   1. Parse the page into H2-bounded sections (content before the first H2 is the "intro" section).
//   2. Merge consecutive short sections into a single chunk (up to CHUNK_TARGET).
//   3. Oversized sections (> CHUNK_MAX) are paragraph-split with the usual sentence/word fallbacks.
//   4. Every chunk is prefixed with [Source], [H1], and the H2(s) it contains.
//
// Each chunk carries: content, url, chunkIndex, pageH1, sectionH2, label, sourceUrls, extraAnchors.
function chunkText(text, url, cs = {}) {
  const chunks = [];
  const dated = (cs.dates && cs.dates.for(url)) || null; // LEO-142

  // Parse paragraphs — headings and emails are exempt from the 20-char minimum.
  // [SB] markers (semantic block elements) use a 4-char floor; strip after filtering.
  const allParas = toParagraphs(text, url)
    .filter(p => keepPara(p, cs))
    .map(stripBlockMarker);

  // Extract page-level H1 (first [H1] paragraph). The marker may carry an anchor.
  const h1Para  = allParas.find(p => (p.match(H_MARKER_RE) || [])[1] === '1');
  const pageH1  = h1Para ? h1Para.replace(H_MARKER_RE, '').trim() : null;

  // Split into H2-bounded sections: [{ h2: string|null, anchor: string|null, paras: string[] }]
  const sections = [];
  let cur = { h2: null, anchor: null, paras: [] };
  for (const para of allParas) {
    const m = para.match(H_MARKER_RE);
    if (m && m[1] === '1') continue; // page-level, prepended to every chunk separately
    if (m && m[1] === '2') {
      if (cur.paras.length > 0 || cur.h2 !== null) sections.push(cur);
      cur = { h2: para.replace(H_MARKER_RE, '').trim(), anchor: m[2] || null, paras: [] };
    } else {
      cur.paras.push(stripMarkerAnchor(para));
    }
  }
  if (cur.paras.length > 0 || cur.h2 !== null) sections.push(cur);
  if (sections.length === 0) return [];

  // Pre-pass: absorb tiny sections (< TINY_BUF_THRESHOLD) into the adjacent section.
  // Without this, a short "Contact" or intro section before/after a large bio section
  // ends up as its own micro-chunk regardless of the merge-loop logic below.
  // Iterate backwards so splice indices stay stable.
  for (let i = sections.length - 1; i >= 0; i--) {
    const len = sections[i].paras.join('\n\n').length + (sections[i].h2 ? sections[i].h2.length + 10 : 0);
    if (len >= TINY_BUF_THRESHOLD) continue;
    if (i + 1 < sections.length) {
      // Absorb forward: prepend paras into the next section (keep next section's H2 label)
      sections[i + 1] = { h2: sections[i + 1].h2, anchor: sections[i + 1].anchor, paras: [...sections[i].paras, ...sections[i + 1].paras] };
      sections.splice(i, 1);
    } else if (i > 0) {
      // Last section is tiny — absorb backward into the previous section
      sections[i - 1] = { h2: sections[i - 1].h2, anchor: sections[i - 1].anchor, paras: [...sections[i - 1].paras, ...sections[i].paras] };
      sections.splice(i, 1);
    }
  }
  if (sections.length === 0) return [];

  // Build the full content string for a chunk
  function buildContent(h2s, bodyParas) {
    const lines = [`[Source: ${url}]`];
    if (pageH1) lines.push(`[H1] ${pageH1}`);
    if (h2s.length > 0) lines.push(`[H2] ${h2s.join(' / ')}`);
    if (dated && dated.header) lines.push(dated.header); // LEO-142
    lines.push('');
    return (lines.join('\n') + '\n' + bodyParas.join('\n\n')).trim();
  }

  function pushChunk(h2s, bodyParas, primaryH2, primaryAnchor) {
    const content = buildContent(h2s, bodyParas);
    if (!content.trim()) return;
    chunks.push({
      content,
      url,
      chunkIndex: chunks.length,
      pageH1:    pageH1 || null,
      sectionH2: primaryH2 || null,
      sectionAnchor: primaryAnchor || null,
      extraAnchors: [], // anchors of sections later folded in by the trailing merge (LEO-102)
      label:     h2s.length > 0 ? h2s.join(' / ') : (pageH1 || 'Intro'),
      sourceUrls: [url],
      contentDate: dated ? dated.date : null,       // LEO-142
      contentIsEvent: !!(dated && dated.isEvent),    // LEO-142 — only these are demoted at retrieval
    });
  }

  // LEO-048: append a trailing flush's NEW text (past the header and any carried overlap)
  // to the previous chunk instead of pushing a sub-TINY_BUF_THRESHOLD micro-chunk. Empty
  // text means the flush was pure overlap — already that chunk's tail — so it is dropped.
  // LEO-102: an absorbed section's [H2] line travels with the text but its metadata does
  // not — the receiving chunk keeps its own sectionH2/label/sectionAnchor. Carry the
  // absorbed anchor alongside in extraAnchors so the heading stays addressable.
  const appendToLast = (novel, anchors = []) => {
    if (!novel) return;
    const last = chunks[chunks.length - 1];
    last.content += `\n\n${novel}`;
    if (!last.extraAnchors) last.extraAnchors = [];
    for (const a of anchors) if (a && !last.extraAnchors.includes(a)) last.extraAnchors.push(a);
  };

  // Paragraph-split fallback for a single section that exceeds CHUNK_MAX
  function splitOversizedSection(section) {
    const h2s       = section.h2 ? [section.h2] : [];
    const primaryH2 = section.h2 || null;
    const primaryAnchor = section.anchor || null;
    const firstChunk = chunks.length;
    let buf = '', overlap = '';

    function flushBuf() {
      const trimmed = buf.trim();
      if (!trimmed) return;
      pushChunk(h2s, [trimmed], primaryH2, primaryAnchor);
      buf = overlap = trailingOverlap(trimmed);
    }

    function addUnit(unit, sep) {
      const joined = buf ? buf + sep + unit : unit;
      if (buf.length > 0 && joined.length > CHUNK_MAX) { flushBuf(); buf = buf ? buf + sep + unit : unit; }
      else buf = joined;
      if (buf.length >= CHUNK_TARGET) flushBuf();
    }

    for (const para of section.paras) {
      if (para.length <= CHUNK_MAX) {
        addUnit(para, '\n\n');
      } else {
        for (const sent of toSentences(para)) {
          if (sent.length <= CHUNK_MAX) addUnit(sent, ' ');
          else for (const word of sent.split(/\s+/)) addUnit(word, ' ');
        }
      }
    }
    const trimmed = buf.trim();
    if (!trimmed) return;
    const novel = overlap && trimmed.startsWith(overlap) ? trimmed.slice(overlap.length).trim() : trimmed;
    if (chunks.length > firstChunk && novel.length < TINY_BUF_THRESHOLD) appendToLast(novel);
    else pushChunk(h2s, [trimmed], primaryH2, primaryAnchor);
  }

  // Main pass: merge short sections, split oversized ones. A page that fits
  // inside CHUNK_MAX whole never flushes early (LEO-147) — it stays one chunk.
  const mergeTarget = mergeTargetFor(sections, { target: CHUNK_TARGET, max: CHUNK_MAX, url });
  let mergeBuf = [];
  let mergeBufLen = 0;

  function flushMergeBuf(trailing = false) {
    if (mergeBuf.length === 0) return;
    const h2s   = mergeBuf.map(s => s.h2).filter(Boolean);
    const paras = mergeBuf.flatMap(s => s.paras);
    // Merge path: same guard. The [H2] line travels with the body text so the heading is
    // not lost from the corpus along with the chunk it would have had to itself.
    if (trailing && chunks.length > 0 && paras.join('\n\n').length < TINY_BUF_THRESHOLD) {
      appendToLast([...h2s.map(h => `[H2] ${h}`), ...paras].join('\n\n'),
        mergeBuf.filter(s => s.h2).map(s => s.anchor));
      mergeBuf = []; mergeBufLen = 0;
      return;
    }
    // Anchor of the first section that contributed an H2 — mirrors how primaryH2 is chosen.
    const [anchorSrc, ...alsoHere] = mergeBuf.filter(s => s.h2);
    const at = chunks.length;
    pushChunk(h2s, paras, h2s[0] || null, anchorSrc ? anchorSrc.anchor : null);
    // LEO-147 merges more sections into one chunk; the headings past the first are
    // in its header, so keep their anchors addressable too (LEO-102).
    if (chunks.length > at) chunks[at].extraAnchors = alsoHere.map(s => s.anchor).filter(Boolean);
    mergeBuf    = [];
    mergeBufLen = 0;
  }

  for (const section of sections) {
    const len = sectionLen(section);
    if (len > CHUNK_MAX) {
      flushMergeBuf();
      splitOversizedSection(section);
    } else {
      // Don't flush a tiny buffer just because the next section is large —
      // absorb the small leading section into the next chunk even if it overruns CHUNK_TARGET slightly.
      if (mergeBufLen > TINY_BUF_THRESHOLD && mergeBufLen + len > mergeTarget) flushMergeBuf();
      mergeBuf.push(section);
      mergeBufLen += len;
      if (mergeBufLen >= mergeTarget) flushMergeBuf();
    }
  }
  flushMergeBuf(true);

  // Standalone opening-hours chunk (LEO-018): terse footer hours embedded in a
  // mixed chunk score below the retrieval threshold; an isolated [H2] Hours
  // chunk clears it. Upstream seenParaHashes dedup limits this to one per crawl.
  const hoursChunk = buildHoursChunk(allParas, url);
  if (hoursChunk) chunks.push({ ...hoursChunk, chunkIndex: chunks.length });

  return chunks;
}

// Build combined multi-URL chunks for a group of thin pages.
// Each page becomes a "card" (source URL + H1 + body). Cards are packed into
// CHUNK_TARGET-sized chunks attributed to the parent group URL.
// Does NOT apply seenParaHashes — thin pages' content must be preserved even
// if paragraphs appeared on a listing page.
function buildGroupChunks(groupUrl, pages, cs = {}) {
  const rawChunks = [];

  // Build a card per page with lightweight filtering (no seenParaHashes)
  const cards = pages.map(({ url, text }) => {
    const paras = toParagraphs(text);
    const h1Para = paras.find(p => (p.match(H_MARKER_RE) || [])[1] === '1');
    const h1 = h1Para ? h1Para.replace(H_MARKER_RE, '').trim() : null;
    const bodyParas = paras
      .filter(p => (p.match(H_MARKER_RE) || [])[1] !== '1')
      .filter(p => keepPara(p, cs))
      .map(stripBlockMarker)
      .map(stripMarkerAnchor);

    let cardText = `[Source: ${url}]`;
    if (h1) cardText += `\n[H1] ${h1}`;
    if (bodyParas.length > 0) cardText += '\n\n' + bodyParas.join('\n\n');

    return { url, h1, cardText };
  });

  // Pack cards into CHUNK_TARGET-sized combined chunks
  let buf = [];
  let bufLen = 0;

  function flush() {
    if (buf.length === 0) return;
    const content = [`[Source: ${groupUrl}]`, ''].concat(buf.map(c => c.cardText)).join('\n\n').trim();
    const h1s = buf.map(c => c.h1).filter(Boolean);
    const label = h1s.length > 0
      ? h1s.slice(0, 3).join(', ') + (h1s.length > 3 ? ', …' : '')
      : 'Group';
    rawChunks.push({
      content,
      url: groupUrl,
      chunkIndex: rawChunks.length,
      pageH1: null,
      sectionH2: null,
      label,
      sourceUrls: buf.map(c => c.url),
      // LEO-166 — exempt from crawlFilter's MIN_CHUNK_BODY floor. Grouping
      // exists BECAUSE these pages are too thin to stand alone, and chunkBody()
      // discounts every card's own '[Source: …]' line, so a group of one staff
      // card measures '[H1] Bob Lee bob@gbc.org' — 25 chars against a floor of
      // 40 — and the near-empty drop deleted the page grouping was added to
      // save (LEO-083). A group whose cards rendered no text at all still has
      // an empty body and is still dropped; see dropNearEmptyChunks.
      minBodyExempt: true,
    });
    buf = [];
    bufLen = 0;
  }

  for (const card of cards) {
    if (bufLen > 0 && bufLen + card.cardText.length + 10 > CHUNK_TARGET) flush();
    buf.push(card);
    bufLen += card.cardText.length;
  }
  flush();

  return rawChunks;
}

// Embed a set of thin pages grouped by parent URL.
// Returns { chunks: embedded[], groupUrls: string[] }
async function embedThinPageGroups(thinPages, seenChunkHashes = new Set(), cs = {}) {
  if (thinPages.length === 0) return { chunks: [], groupUrls: [] };

  // Group by parent path URL
  const groups = new Map(); // groupUrl → pages[]
  for (const page of thinPages) {
    const groupUrl = getGroupUrl(page.url);
    if (!groups.has(groupUrl)) groups.set(groupUrl, []);
    groups.get(groupUrl).push(page);
  }

  const rawChunks = [];
  for (const [groupUrl, pages] of groups) {
    rawChunks.push(...dropNearEmptyChunks(buildGroupChunks(groupUrl, pages, cs)));
  }

  // Chunk-level dedup
  const allChunks = rawChunks.filter(chunk => {
    const h = hashContent(chunk.content);
    if (seenChunkHashes.has(h)) return false;
    seenChunkHashes.add(h);
    return true;
  });

  if (allChunks.length === 0) return { chunks: [], groupUrls: [...groups.keys()] };

  console.log(`Embedding ${allChunks.length} thin-group chunks across ${groups.size} groups...`);
  const embeddings = await embedTexts(allChunks.map(c => c.content));
  const chunks = allChunks.map((chunk, i) => ({ ...chunk, embedding: embeddings[i] }));

  return { chunks, groupUrls: [...groups.keys()] };
}

// Process a batch of fetched pages: run paragraph dedup, split into normal vs thin.
// Normal pages are chunked and embedded immediately; thin pages are returned for
// deferred multi-URL grouping.
//
// Returns { normalChunks: embedded[], thinPageData: pageEntry[] }
async function embedPageData(pageData, seenChunkHashes = new Set(), seenParaHashes = new Map(), cs = {}) {
  const thinPageData = [];
  const toChunk = []; // { url, filteredText }

  for (const page of pageData) {
    // Apply paragraph-level dedup for ALL pages to track boilerplate.
    // Short paragraphs already seen on a previous page are filtered out.
    // Long paragraphs (>BOILERPLATE_MAX) always pass — they may be real content
    // appearing on both an index page and a detail page.
    const paras = toParagraphs(page.text)
      .filter(p => keepPara(p, cs));

    const filtered = paras.filter(p => {
      const bare = stripBlockMarker(p);
      if (bare.length > BOILERPLATE_MAX) return true;
      const h = hashContent(bare); // hash clean text so [SB]-prefixed and plain variants dedup correctly
      const count = seenParaHashes.get(h) ?? 0;
      const isHeading = /^\[H[123]\] /.test(bare);
      const limit = isHeading ? MAX_HEADING_OCCURRENCES : 1;
      if (count >= limit) return false;
      seenParaHashes.set(h, count + 1);
      return true;
    });

    // Thin pages are grouped separately. Use filtered text length — raw text includes
    // Puppeteer-rendered nav/global elements that inflate char count far above the real
    // content. A page with only name+title+email may have 80 chars of content but
    // 500 chars of raw text. We pass original page.text to buildGroupChunks so
    // content unique to the detail page isn't lost to seenParaHashes filtering.
    const filteredLen = filtered.join('\n\n').length;
    if (filteredLen < THIN_PAGE_THRESHOLD) {
      thinPageData.push(page);
      continue;
    }

    if (filtered.length === 0) continue;
    toChunk.push({ url: page.url, filteredText: filtered.join('\n\n') });
  }

  const rawChunks = dropNearEmptyChunks(toChunk.flatMap(({ url, filteredText }) => chunkText(filteredText, url, cs)));

  // Secondary: chunk-level dedup as a safety net for any remaining exact duplicates
  const allChunks = rawChunks.filter(chunk => {
    const h = hashContent(chunk.content);
    if (seenChunkHashes.has(h)) return false;
    seenChunkHashes.add(h);
    return true;
  });

  let normalChunks = [];
  if (allChunks.length > 0) {
    console.log(`Embedding ${allChunks.length} chunks (${rawChunks.length - allChunks.length} duplicates removed)...`);
    const embeddings = await embedTexts(allChunks.map(c => c.content));
    normalChunks = allChunks.map((chunk, i) => ({ ...chunk, embedding: embeddings[i] }));
  }

  return { normalChunks, thinPageData };
}

// Full scrape — crawls entire site, embeds chunks progressively per batch.
// Normal-page chunks reach MongoDB after each batch (KB is queryable early).
// Thin pages are buffered and grouped into multi-URL chunks after the full crawl.
// opts.onChunks(chunks) is called for both normal batches and the final thin groups.
async function scrapeSite(baseUrl, opts = {}) {
  const { io, domain, onChunks, crawlSettings: cs0 = {}, siteChrome = null } = opts;
  const startedAt = Date.now();
  const canonOrigin = await resolveCanonicalOrigin(baseUrl); // LEO-137 — one spelling per page
  baseUrl = canonicalUrl(baseUrl, canonOrigin); // reassigned so queue AND baseDomain follow
  const chrome = createChromeTracker({ known: siteChrome?.fingerprints, baseUrl, domain }); // LEO-141
  const cs = { ...cs0, boilerplate: chrome.known };
  const visited = new Set();
  const queue = [baseUrl];
  const allPageData = []; // kept for page record building in the route
  const thinPageBuffer = []; // thin pages accumulated across all batches
  const skippedUrls = []; // pages whose embedding failed after retries (LEO-019)
  const failedUrls = [];  // pages that never produced text — shaped in scrapePersist (LEO-056)
  const robotsDisallowed = []; // URLs robots.txt disallows — shaped in scrapePersist (LEO-071)
  const seenChunkHashes = new Set();
  const seenParaHashes  = new Map();
  const baseDomain = new URL(baseUrl).hostname;
  const docLinks = new Map(); // off-domain documents linked from a crawled page (LEO-144)
  const docKnown = null;      // a full scrape fetches every document it finds
  let docResult = { chunks: [], pages: [] };

  // Pass 1 — Haiku structural analysis of the home page to identify per-site boilerplate.
  // Selectors are applied as a cheerio pre-filter on every subsequent page before text extraction.
  // On any failure the scrape continues with no extra filters.
  let pass1Filters = { exclude: [], include: [] };
  try {
    const homeResp = await axios.get(baseUrl, { timeout: 10000, responseType: 'arraybuffer', headers: { 'Accept-Encoding': 'identity', 'User-Agent': LEO_USER_AGENT } });
    const homeHtml = homeResp.data.toString('utf8');
    if (!homeHtml.includes('\x00')) {
      const $home = cheerio.load(homeHtml);
      pass1Filters = await cachedStructure(siteChrome, () => analyzePageStructure(buildDomSummary($home))); // LEO-141
      if (pass1Filters.exclude.length || pass1Filters.include.length) {
        console.log(`Pass 1 filters — exclude: [${pass1Filters.exclude.join(', ')}]`);
      }
    }
  } catch (err) {
    console.warn(`Pass 1 structural analysis skipped: ${err.message}`);
  }

  cs.dates = await createDateTracker({ baseUrl, canonOrigin, seed: queue }); // LEO-142 — sitemap lastmod + discovery
  const browser = await launchBrowser();
  const linkQueue = makeLinkQueue(queue); // LEO-138 — links enqueued in page order, not completion order

  try {
    while (queue.length > 0 && visited.size < MAX_PAGES) {
      // Take up to CONCURRENCY unvisited URLs from the front of the queue
      const batch = [];
      while (batch.length < CONCURRENCY && queue.length > 0 && visited.size + batch.length < MAX_PAGES) {
        const url = queue.shift();
        const key = urlKey(url);
        if (!visited.has(key)) {
          visited.add(key);
          batch.push(url);
        }
      }
      if (batch.length === 0) break;

      const batchPageData = [];

      await Promise.all(batch.map(async (url) => {
        try {
          if (await shouldSkipUrl(url, cs, robotsDisallowed)) return; // always records; only skips when crawlSettings.honorRobots
          const { text, links, usedPuppeteer, hasVariants } = await fetchPage(url, browser, cs, false, pass1Filters);
          if (!text.trim()) failedUrls.push(noteEmptyAfterRender(url));
          const pageEntry = { url, text, hash: hashContent(text), priority: isPriorityUrl(url) ? 'high' : 'normal', usedPuppeteer, hasVariants: !!hasVariants };
          batchPageData.push(pageEntry);

          if (io && domain) {
            io.to(`domain:${domain}`).emit('scrape_progress', {
              url,
              chars: text.length,
              usedPuppeteer,
              pagesVisited: visited.size,
            });
          }

          noteDocLinks(links, url, baseDomain, docLinks, docKnown);
          for (const link of links) {
            try {
              const resolved = canonicalUrl(crawlableUrl(new URL(link, url).href), canonOrigin);
              if (!resolved) continue; // LEO-136 — non-content path, asset or mechanism URL
              const h = new URL(resolved).hostname;
              if (inSite(h, baseDomain) && !visited.has(urlKey(resolved))) { // LEO-137
                linkQueue.note(resolved, url, h !== baseDomain);
              }
            } catch { /* invalid URL, skip */ }
          }
        } catch (err) {
          console.warn(`Skipping ${url}: ${err.message}`);
          failedUrls.push(classifyFetchFailure(url, err));
        }
      }));

      // LEO-138 — one order for the batch, the canonical URL's, before anything
      // reads it: dedup attribution, thin-page grouping and the crawl queue must
      // not depend on which of the five fetches finished first.
      orderPages(batchPageData);
      chrome.note(batchPageData); // LEO-141 — raw text, before any filtering
      allPageData.push(...batchPageData);
      linkQueue.flush();

      // Embed normal chunks immediately — thin pages are buffered for end-of-crawl grouping
      if (batchPageData.length > 0) {
        if (onChunks) {
          const { normalChunks, thinPageData } = await tryEmbed(
            () => embedPageData(batchPageData, seenChunkHashes, seenParaHashes, cs),
            batchPageData, skippedUrls, { normalChunks: [], thinPageData: [] });
          if (normalChunks.length > 0) {
            // Tell the route which pages produced chunks so it can upsert ScrapedPage records
            const normalPageUrls = new Set(normalChunks.map(c => c.url));
            const batchPageRecords = batchPageData
              .filter(p => normalPageUrls.has(p.url))
              .map(p => ({ url: p.url, hash: p.hash, priority: p.priority, usedPuppeteer: p.usedPuppeteer, hasVariants: p.hasVariants }));
            await onChunks(normalChunks, batchPageRecords);
          }
          thinPageBuffer.push(...thinPageData);
        }
      }
    }

    // After full crawl: group thin pages and embed them together
    if (thinPageBuffer.length > 0) {
      const { chunks: thinGroupChunks } = await tryEmbed(
        () => embedThinPageGroups(thinPageBuffer, seenChunkHashes, cs),
        thinPageBuffer, skippedUrls, { chunks: [] });
      // No page records — thin group pages' ScrapedPage records are handled by bulkWrite at end
      if (thinGroupChunks.length > 0 && onChunks) await onChunks(thinGroupChunks, []);
    }

    const siteWide = await tryEmbed(() => chrome.siteWideChunks(embedTexts), [], skippedUrls, []); // LEO-141/167 — one copy of the repeated blocks, plus their hours table
    if (siteWide.length > 0 && onChunks) await onChunks(siteWide, []);

    // One hop to the documents those pages linked (LEO-144) — brochures, menus
    docResult = await embedLinkedDocs(docLinks, { chunkText, cs, known: docKnown });
    if (docResult.chunks.length > 0 && onChunks) await onChunks(docResult.chunks, docResult.pages);
  } finally {
    await browser.close();
  }

  // If no onChunks callback (e.g. tests), embed everything at the end
  if (!onChunks) {
    const { normalChunks, thinPageData } = await tryEmbed(
      () => embedPageData(allPageData, seenChunkHashes, seenParaHashes, cs),
      allPageData, skippedUrls, { normalChunks: [], thinPageData: [] });
    const { chunks: thinGroupChunks } = await tryEmbed(
      () => embedThinPageGroups(thinPageData, seenChunkHashes, cs),
      thinPageData, skippedUrls, { chunks: [] });
    return { chunks: [...normalChunks, ...thinGroupChunks, ...docResult.chunks], pageData: allPageData, skippedUrls, failedUrls, robotsDisallowed, puppeteer: puppeteerSummary(browser, domain || baseUrl), siteChrome: chrome.report(), pass1Filters, durationMs: Date.now() - startedAt };
  }

  return { chunks: [], pageData: allPageData, skippedUrls, failedUrls, robotsDisallowed, puppeteer: puppeteerSummary(browser, domain || baseUrl), siteChrome: chrome.report(), pass1Filters, durationMs: Date.now() - startedAt };
}

// Smart rescrape — only re-embeds pages whose content has changed.
// Thin pages are always re-grouped since we have their text from the hash-check crawl.
// Only thin groups with at least one changed page are re-embedded.
async function rescrapeSite(baseUrl, storedPages, opts = {}) {
  const { io, domain, crawlSettings: cs0 = {}, siteChrome = null } = opts;
  const startedAt = Date.now();
  const canonOrigin = await resolveCanonicalOrigin(baseUrl); // LEO-137 — one spelling per page
  baseUrl = canonicalUrl(baseUrl, canonOrigin); // reassigned so queue AND baseDomain follow
  const chrome = createChromeTracker({ known: siteChrome?.fingerprints, baseUrl, domain }); // LEO-141
  const cs = { ...cs0, boilerplate: chrome.known };
  // Key stored hashes by urlKey (hostname+pathname) to match normalization
  const storedHashMap = new Map(storedPages.map((p) => [urlKey(p.url), p.contentHash]));
  // The site-wide chrome each page's STORED chunks were built against (LEO-169)
  const storedStampMap = new Map(storedPages.map((p) => [urlKey(p.url), p.chromeStamp || '']));
  // Pages tagged from a previous crawl as having variants — skip trigger detection, always sweep
  const variantUrlKeys = new Set(storedPages.filter(p => p.hasVariants).map(p => urlKey(p.url)));
  // Pages older than crawlSettings.staleDays — re-embedded even if the hash matches (LEO-029)
  const staleNow = Date.now();
  const staleUrlKeys = new Set(
    storedPages.filter(p => isStale(p.lastScrapedAt, cs.staleDays, staleNow)).map(p => urlKey(p.url))
  );
  // Stored documents due their own weekly re-read (LEO-176) — a brochure replaced
  // in place changes nothing on the page linking to it, so docKnown's page-hash
  // verdict alone keeps last year's dates and prices for ever. Same keying.
  const docStaleKeys = new Set(
    storedPages.filter(p => isStale(p.lastScrapedAt, DOC_REREAD_DAYS, staleNow)).map(p => urlKey(p.url))
  );
  const visited = new Set();
  const queue = [baseUrl];
  const allPageData = []; // all fetched pages (text available for thin grouping)
  const changedPages = []; // non-thin pages with changed hash or high-priority
  const unchangedUrls = [];
  const failedUrls = [];  // pages that never produced text — shaped in scrapePersist (LEO-056)
  const robotsDisallowed = []; // URLs robots.txt disallows — shaped in scrapePersist (LEO-071)
  const baseDomain = new URL(baseUrl).hostname;
  const docLinks = new Map(); // off-domain documents linked from a crawled page (LEO-144)
  const docSeen = new Set();  // every document URL this crawl saw linked, fetched or not (LEO-161)

  let pass1Filters = { exclude: [], include: [] };
  try {
    const homeResp = await axios.get(baseUrl, { timeout: 10000, responseType: 'arraybuffer', headers: { 'Accept-Encoding': 'identity', 'User-Agent': LEO_USER_AGENT } });
    const homeHtml = homeResp.data.toString('utf8');
    if (!homeHtml.includes('\x00')) {
      const $home = cheerio.load(homeHtml);
      pass1Filters = await cachedStructure(siteChrome, () => analyzePageStructure(buildDomSummary($home))); // LEO-141
      if (pass1Filters.exclude.length || pass1Filters.include.length) {
        console.log(`Pass 1 filters — exclude: [${pass1Filters.exclude.join(', ')}]`);
      }
    }
  } catch (err) {
    console.warn(`Pass 1 structural analysis skipped: ${err.message}`);
  }

  cs.dates = await createDateTracker({ baseUrl, canonOrigin, seed: queue }); // LEO-142 — sitemap lastmod + discovery
  const browser = await launchBrowser();
  const linkQueue = makeLinkQueue(queue); // LEO-138 — links enqueued in page order, not completion order

  try {
    while (queue.length > 0 && visited.size < MAX_PAGES) {
      // Take up to CONCURRENCY unvisited URLs from the front of the queue
      const batch = [];
      while (batch.length < CONCURRENCY && queue.length > 0 && visited.size + batch.length < MAX_PAGES) {
        const url = queue.shift();
        const key = urlKey(url);
        if (!visited.has(key)) {
          visited.add(key);
          batch.push(url);
        }
      }
      if (batch.length === 0) break;

      await Promise.all(batch.map(async (url) => {
        try {
          if (await shouldSkipUrl(url, cs, robotsDisallowed)) return; // always records; only skips when crawlSettings.honorRobots
          const { text, links, usedPuppeteer, hasVariants } = await fetchPage(url, browser, cs, variantUrlKeys.has(urlKey(url)), pass1Filters);
          const hash        = hashContent(text);
          const isPriority  = isPriorityUrl(url);
          const hashChanged = storedHashMap.get(urlKey(url)) !== hash;
          const isThin      = estimateContentLen(text, cs) < THIN_PAGE_THRESHOLD;
          const staleRefresh = staleUrlKeys.has(urlKey(url));
          const { stamp: chromeStamp, stale: chromeStale } = chrome.stamp({ url, text }, storedStampMap.get(urlKey(url))); // LEO-169
          const needsRefresh = hashChanged || staleRefresh || chromeStale;
          const docKnown     = hashChanged ? null : storedHashMap; // LEO-144 — changed page ⇒ re-read its documents

          if (!text.trim()) failedUrls.push(noteEmptyAfterRender(url));
          const pageEntry = { url, text, hash, priority: isPriority ? 'high' : 'normal', usedPuppeteer, hasVariants: !!hasVariants, contentChanged: hashChanged, staleRefresh, chromeStamp, chromeStale };
          allPageData.push(pageEntry);

          if (!isThin) {
            // High-priority and stale pages are re-embedded even if hash matches
            if (needsRefresh || isPriority) {
              changedPages.push(pageEntry);
            } else {
              unchangedUrls.push(url);
            }
          } else if (!needsRefresh) {
            // Unchanged thin pages still need lastScrapedAt updated even though they're re-grouped
            unchangedUrls.push(url);
          }
          // Thin pages are collected from allPageData at the end — always re-grouped

          if (io && domain) {
            io.to(`domain:${domain}`).emit('scrape_progress', {
              url,
              chars: text.length,
              usedPuppeteer,
              pagesVisited: visited.size,
            });
          }

          noteDocLinks(links, url, baseDomain, docLinks, docKnown, docSeen, docStaleKeys);
          for (const link of links) {
            try {
              const resolved = canonicalUrl(crawlableUrl(new URL(link, url).href), canonOrigin);
              if (!resolved) continue; // LEO-136 — non-content path, asset or mechanism URL
              const h = new URL(resolved).hostname;
              if (inSite(h, baseDomain) && !visited.has(urlKey(resolved))) { // LEO-137
                linkQueue.note(resolved, url, h !== baseDomain);
              }
            } catch { /* invalid URL, skip */ }
          }
        } catch (err) {
          console.warn(`Skipping ${url}: ${err.message}`);
          failedUrls.push(classifyFetchFailure(url, err));
        }
      }));
      linkQueue.flush(); // LEO-138
    }
  } finally {
    await browser.close();
  }

  // LEO-138 — both lists are only consumed from here down, so one sort each puts
  // the WHOLE crawl in canonical URL order: dedup attribution and the card order
  // inside a group chunk stop depending on which fetch finished first.
  orderPages(allPageData);
  orderPages(changedPages);
  chrome.note(allPageData); // LEO-141 — raw text of every page this crawl saw

  // Embed normal changed pages
  const seenChunkHashes = new Set();
  const seenParaHashes  = new Map();
  const skippedUrls = []; // pages whose embedding failed after retries (LEO-019)
  const { normalChunks: embeddedChunks, thinPageData: lateThin = [] } = changedPages.length > 0
    ? await tryEmbed(() => embedPageData(changedPages, seenChunkHashes, seenParaHashes, cs),
        changedPages, skippedUrls, { normalChunks: [], thinPageData: [] })
    : { normalChunks: [], thinPageData: [] };

  // Thin pages: re-group all thin pages; only re-embed groups with ≥1 changed page.
  // lateThin (LEO-168): embedPageData ALSO applies cross-page dedup, so it can still find a page
  // thin that the estimate above let through. Those were dropped on the floor here; they now join
  // the group pass, group always rebuilt — a changed URL owning no chunks anywhere is read by
  // persistRescrapeResult as "the site deleted this page" and cleared from the corpus for good.
  const lateThinUrls = new Set(lateThin.map(p => p.url));
  const allThinPages = allPageData.filter(p => lateThinUrls.has(p.url) || estimateContentLen(p.text, cs) < THIN_PAGE_THRESHOLD);
  const changedThinUrls = new Set(allThinPages.filter(p => p.contentChanged || p.staleRefresh || p.chromeStale || lateThinUrls.has(p.url)).map(p => p.url));

  // Group all thin pages; identify which groups contain at least one changed page
  const thinGroups = new Map(); // groupUrl → pages[]
  for (const page of allThinPages) {
    const groupUrl = getGroupUrl(page.url);
    if (!thinGroups.has(groupUrl)) thinGroups.set(groupUrl, []);
    thinGroups.get(groupUrl).push(page);
  }

  const changedThinGroups = new Map();
  for (const [groupUrl, pages] of thinGroups) {
    const hasChanged = pages.some(p => changedThinUrls.has(p.url));
    if (hasChanged) changedThinGroups.set(groupUrl, pages);
  }

  let thinGroupChunks = [];
  const thinGroupUrls = [...changedThinGroups.keys()];
  if (changedThinGroups.size > 0) {
    const thinPagesForEmbedding = [...changedThinGroups.values()].flat();
    const result = await tryEmbed(() => embedThinPageGroups(thinPagesForEmbedding, seenChunkHashes, cs),
      thinPagesForEmbedding, skippedUrls, { chunks: [] });
    thinGroupChunks = result.chunks;
  }

  // One hop to the documents the crawl's pages linked (LEO-144). An already-stored
  // document is noted when its linking page changed OR it is past its own re-read
  // interval (LEO-176); either way, one whose text still hashes to the stored hash
  // is not re-embedded — it comes back in docResult.unchanged instead.
  const docResult = await embedLinkedDocs(docLinks, { chunkText, cs, known: storedHashMap });
  const siteWideChunks = await tryEmbed(() => chrome.siteWideChunks(embedTexts), [], skippedUrls, []); // LEO-141/167

  return {
    embeddedChunks: [...embeddedChunks, ...docResult.chunks],
    thinGroupChunks,
    siteWideChunks,
    siteChrome: chrome.report(), pass1Filters,
    canonOrigin, // LEO-164 — the spelling every URL above was written in, for scrapePersist
    skippedUrls,
    failedUrls,
    robotsDisallowed,
    puppeteer: puppeteerSummary(browser, domain || baseUrl),
    changedUrls:    [...changedPages.map(p => p.url), ...docResult.pages.map(p => p.url)],
    thinGroupUrls,
    // Documents fetched and found unchanged join the unchanged pages (LEO-176):
    // scrapePersist bumps lastScrapedAt from this list, which is what keeps the
    // weekly document re-read weekly instead of nightly.
    unchangedUrls: [...unchangedUrls, ...docResult.unchanged],
    // Every document this crawl saw linked, including the ones it deliberately
    // did not re-read: pageRetire's only evidence that they are still live (LEO-161).
    linkedDocUrls: [...docSeen],
    // pageHashUpdates covers ALL changed pages (normal + thin) for ScrapedPage record updates
    pageHashUpdates: allPageData
      .filter(p => p.contentChanged || p.staleRefresh || p.chromeStale || (isPriorityUrl(p.url) && p.text.length >= THIN_PAGE_THRESHOLD))
      .map(p => ({ url: p.url, hash: p.hash, priority: p.priority, usedPuppeteer: p.usedPuppeteer, contentChanged: p.contentChanged, chromeStamp: p.chromeStamp }))
      .concat(docResult.pages),
    durationMs: Date.now() - startedAt,
  };
}

module.exports = { scrapeSite, rescrapeSite, hashContent, isPriorityUrl, chunkText, buildGroupChunks, extractStructuredText, getGroupUrl };
