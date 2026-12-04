// Page dates, so a past event stops outranking what is happening now (LEO-142).
//
// From the 2026-11-14 scrape audit. Nothing in the pipeline knew a page's date:
// gbclancaster.org's April Holy Week page scored above the current Sunday
// schedule, and a conference that finished in March still read to the retriever
// exactly like one next week. LEO-137 (one canonical URL per page) and LEO-138
// (retire dead pages, fixed crawl order) were the prerequisites, and neither
// helps here — a finished event page is not a dead page. It returns 200, its
// text never changes, and it stays in the corpus forever.
//
// Two halves, both of them here so services/scraper.js and services/rag.js keep
// their small-diff caps:
//
//   SCRAPE TIME  the date a page declares about itself, from four sources in
//                descending order of how deliberate they are:
//                  1. JSON-LD  Event.startDate/endDate, Article.datePublished
//                  2. <time datetime="...">  (event-ish ones win)
//                  3. /YYYY/MM/ in the URL path — the blog/news convention
//                  4. sitemap.xml <lastmod>  — the weakest: it is when the FILE
//                     changed, which a template edit moves on every page
//                A known date becomes a 'Page date: YYYY-MM-DD' line in every
//                chunk header on that page, and rides on the chunk as
//                contentDate / contentIsEvent.
//
//   QUERY TIME   demoteStaleEvents() moves chunks for a FINISHED event to the
//                back of the retrieval order. Demote, never drop: a church with
//                nothing but last Easter on the site should still answer from
//                it, just behind anything current. Nothing here filters, and
//                nothing here touches a score, so the confidence band and
//                hedging logic (LEO-038) read exactly what they always did.
//
// sitemap.xml is fetched for discovery as well as for lastmod: a church calendar
// is often reachable only from a JS widget no crawler follows, and the sitemap
// lists it.
//
// Debug tiers — CONTENT_DATE_LOG_LEVEL = off | light | normal | verbose:
//   off             nothing
//   light (default) only pages and queries this module CHANGED, each naming the
//                   SOURCE of the change: which of the four extractors supplied
//                   a page's date, how many URLs the sitemap added to the crawl,
//                   and which chunk was demoted behind which date
//   normal          adds pages that yielded no date and why, and queries where
//                   nothing was demoted
//   verbose         adds every candidate each extractor considered

const axios = require('axios');
const { canonicalUrl } = require('./canonicalUrl');
const { crawlableUrl } = require('./crawlFilter');
const { LEO_USER_AGENT } = require('./robots');

const TIERS = { off: 0, light: 1, normal: 2, verbose: 3 };

function logTier() {
  const name = String(process.env.CONTENT_DATE_LOG_LEVEL || 'light').toLowerCase();
  return TIERS[name] ?? TIERS.light;
}

function debug(tier, message) {
  if (logTier() >= TIERS[tier]) console.log(`[ContentDate] ${message}`);
}

// A date outside this window is a parse artefact, not a page date: '0001-01-01'
// placeholders, a copyright year read as a date, a 1970 epoch default. The upper
// bound is generous — churches publish next year's camp dates.
const MIN_YEAR = 1995;
const MAX_YEARS_AHEAD = 10;

// Well-known sitemap locations. robots.txt may also declare one, but services/robots.js
// owns that file and parsing it twice is how the two drift apart; these two paths cover
// WordPress, Squarespace, Wix, Webflow and Square Online.
const SITEMAP_PATHS = ['/sitemap.xml', '/sitemap_index.xml'];
const SITEMAP_TIMEOUT_MS = 10000;
const MAX_SITEMAP_CHILDREN = 10;   // child sitemaps followed from an index
const MAX_SITEMAP_URLS = 2000;     // parsed entries kept — MAX_PAGES caps the crawl anyway
// Seeded into the crawl queue, which is a SMALLER number than the above on
// purpose. crawlLimits.MAX_PAGES caps a crawl at 500 pages, and a Square shop
// sitemap alone lists more than that — seeding all of it would spend the whole
// budget on sitemap URLs and starve link discovery, which is the only way the
// shop subdomain's pages are found (CLAUDE.md). lastmod is still recorded for
// every entry; only the queue seeding is capped.
const MAX_SITEMAP_SEED = 200;

// Any schema.org @type ENDING in 'Event' is an event, so ChildrensEvent,
// BusinessEvent, MusicEvent and the rest of the subtype tree need no list entry.
const EVENT_TYPE_RE = /event$/i;
const ARTICLE_TYPES = new Set([
  'article', 'newsarticle', 'blogposting', 'liveblogposting', 'report', 'webpage', 'webpageelement',
]);

// <time>/attribute names that mark a START date rather than a publication date.
const EVENT_HINT_RE = /\b(dtstart|startdate|event[-_]?date|event[-_]?start|date[-_]?start)\b/i;

const pad = (n) => String(n).padStart(2, '0');

/**
 * Parse a date string a page declared about itself.
 *
 * Deliberately narrow: ISO 8601 (with or without a time and zone), 'YYYY-MM-DD',
 * 'YYYY-MM' and a bare 'YYYY'. Everything else returns null rather than being
 * handed to `new Date()`, whose free-text parsing is implementation-defined and
 * will happily read 'Sunday Service' as a date on some runtimes.
 *
 * Date-only values are anchored at UTC midnight so the stored date does not slide
 * a day when the server's zone changes (Railway is UTC, a laptop is not).
 */
function parseDate(raw, now = Date.now()) {
  const s = String(raw ?? '').trim();
  if (!s) return null;

  let y;
  let date = null;

  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    y = Number(m[1]);
    // A value carrying an explicit zone is parsed as written; one without is read as UTC.
    const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/.test(s);
    date = zoned
      ? new Date(s)
      : new Date(Date.UTC(y, Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0)));
  } else if ((m = s.match(/^(\d{4})-(\d{2})$/))) {
    y = Number(m[1]);
    date = new Date(Date.UTC(y, Number(m[2]) - 1, 1));
  } else if ((m = s.match(/^(\d{4})$/))) {
    y = Number(m[1]);
    date = new Date(Date.UTC(y, 0, 1));
  }

  if (!date || Number.isNaN(date.getTime())) {
    debug('verbose', `unparseable date "${s}"`);
    return null;
  }
  const maxYear = new Date(now).getUTCFullYear() + MAX_YEARS_AHEAD;
  if (y < MIN_YEAR || y > maxYear) {
    debug('verbose', `date "${s}" outside ${MIN_YEAR}..${maxYear} — ignored`);
    return null;
  }
  return date;
}

/** 'Page date: 2026-04-05' — the line added to every chunk header on a dated page. */
function headerLine(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  return `Page date: ${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

function isEventType(type) {
  const list = Array.isArray(type) ? type : [type];
  return list.some((t) => EVENT_TYPE_RE.test(String(t ?? '')));
}

function isArticleType(type) {
  const list = Array.isArray(type) ? type : [type];
  return list.some((t) => ARTICLE_TYPES.has(String(t ?? '').toLowerCase()));
}

/**
 * Walk every node of a JSON-LD blob, including @graph and nested arrays, and
 * return the best date it declares. An Event beats an Article: a blog post
 * ABOUT an event carries both, and the event's own date is the one that fades.
 */
function fromJsonLdValue(value, now) {
  let best = null;
  const seen = new Set();
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const n of node) visit(n);
      return;
    }
    const type = node['@type'];
    if (type && isEventType(type)) {
      // endDate first: a week-long conference is only past once it has ended.
      const d = parseDate(node.endDate, now) || parseDate(node.startDate, now);
      if (d && (!best || !best.isEvent || d > best.date)) best = { date: d, isEvent: true, source: 'jsonld-event' };
    } else if (type && isArticleType(type) && (!best || !best.isEvent)) {
      const d = parseDate(node.datePublished, now) || parseDate(node.dateModified, now);
      if (d && !best) best = { date: d, isEvent: false, source: 'jsonld-article' };
    }
    for (const v of Object.values(node)) if (v && typeof v === 'object') visit(v);
  };
  visit(value);
  return best;
}

/**
 * JSON-LD date for a page. Called with cheerio BEFORE script tags are stripped —
 * which is the whole reason this runs where it does in fetchPage.
 */
function fromJsonLd($, now) {
  let best = null;
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).contents().text() || $(el).text();
    if (!raw || !raw.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      debug('verbose', 'ld+json block did not parse — skipped');
      return;
    }
    const found = fromJsonLdValue(parsed, now);
    if (found && (!best || (found.isEvent && !best.isEvent))) best = found;
  });
  return best;
}

/** <time datetime="..."> — an event-ish one wins over a plain publication stamp. */
function fromTimeElement($, now) {
  let best = null;
  $('time[datetime]').each((_, el) => {
    const d = parseDate($(el).attr('datetime'), now);
    if (!d) return;
    const hint = `${$(el).attr('itemprop') || ''} ${$(el).attr('class') || ''}`;
    const isEvent = EVENT_HINT_RE.test(hint);
    debug('verbose', `<time datetime="${$(el).attr('datetime')}"> event=${isEvent}`);
    if (!best || (isEvent && !best.isEvent)) best = { date: d, isEvent, source: isEvent ? 'time-event' : 'time' };
  });
  return best;
}

/** /2026/04/ or /2026/04/05/ in the path — the blog and news-archive convention. */
function fromUrlPath(url, now) {
  let path = '';
  try {
    path = new URL(String(url)).pathname;
  } catch {
    return null;
  }
  const m = path.match(/\/(\d{4})\/(\d{2})(?:\/(\d{2}))?(?:\/|$)/);
  if (!m) return null;
  const d = parseDate(`${m[1]}-${m[2]}-${m[3] || '01'}`, now);
  return d ? { date: d, isEvent: false, source: 'url-path' } : null;
}

/**
 * The best date a single page declares, from the three on-page sources, falling
 * back to the sitemap's lastmod for this URL.
 *
 * @returns {{date: Date, isEvent: boolean, source: string, header: string}|null}
 */
function pageDate($, url, lastmod = null, now = Date.now()) {
  const found =
    fromJsonLd($, now) ||
    fromTimeElement($, now) ||
    fromUrlPath(url, now) ||
    (lastmod ? { date: lastmod, isEvent: false, source: 'sitemap-lastmod' } : null);
  if (!found) {
    debug('normal', `${url}: no date — no JSON-LD date, no <time datetime>, no /YYYY/MM/ path, no sitemap lastmod`);
    return null;
  }
  const out = { ...found, header: headerLine(found.date) };
  debug('light', `${url}: ${out.header}${found.isEvent ? ' (event)' : ''} ← ${found.source}`);
  return out;
}

/**
 * Parse a sitemap.xml or sitemapindex.
 *
 * Regex rather than an XML dependency: a sitemap is a flat, machine-generated
 * file, and this never has to survive arbitrary XML.
 *
 * @returns {{urls: Array<{loc: string, lastmod: string|null}>, children: string[]}}
 */
function parseSitemap(xml) {
  const text = String(xml ?? '');
  const isIndex = /<sitemapindex[\s>]/i.test(text);
  const urls = [];
  const children = [];
  const blockRe = /<(url|sitemap)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let m;
  while ((m = blockRe.exec(text)) !== null) {
    const body = m[2];
    const loc = (body.match(/<loc>\s*([\s\S]*?)\s*<\/loc>/i) || [])[1];
    if (!loc) continue;
    const href = loc.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/, '$1').trim();
    if (!href) continue;
    if (m[1].toLowerCase() === 'sitemap' || isIndex) {
      if (children.length < MAX_SITEMAP_CHILDREN) children.push(href);
      continue;
    }
    const lastmod = ((body.match(/<lastmod>\s*([\s\S]*?)\s*<\/lastmod>/i) || [])[1] || '').trim() || null;
    if (urls.length < MAX_SITEMAP_URLS) urls.push({ loc: href, lastmod });
  }
  return { urls, children };
}

async function getText(url) {
  const r = await axios.get(url, {
    timeout: SITEMAP_TIMEOUT_MS,
    responseType: 'text',
    transformResponse: [(d) => d],
    headers: { 'User-Agent': LEO_USER_AGENT, Accept: 'application/xml,text/xml,*/*' },
  });
  return typeof r.data === 'string' ? r.data : String(r.data ?? '');
}

/**
 * Collect every URL a site's sitemap declares, following one level of
 * sitemapindex. Never throws: a site with no sitemap, a 404, an HTML error page
 * served as XML and a timeout are all 'no sitemap', and the crawl carries on
 * with link discovery exactly as before.
 *
 * @returns {Promise<Array<{loc: string, lastmod: string|null}>>}
 */
async function fetchSitemapUrls(baseUrl, { get = getText } = {}) {
  let origin;
  try {
    origin = new URL(String(baseUrl)).origin;
  } catch {
    return [];
  }
  const out = [];
  const tried = new Set();
  const queue = SITEMAP_PATHS.map((p) => `${origin}${p}`);
  while (queue.length > 0 && out.length < MAX_SITEMAP_URLS) {
    const target = queue.shift();
    if (tried.has(target)) continue;
    tried.add(target);
    let xml;
    try {
      xml = await get(target);
    } catch (err) {
      debug('normal', `${target}: not fetched (${err.message})`);
      continue;
    }
    const { urls, children } = parseSitemap(xml);
    debug('normal', `${target}: ${urls.length} url(s), ${children.length} child sitemap(s)`);
    out.push(...urls);
    for (const c of children) if (!tried.has(c) && tried.size + queue.length <= MAX_SITEMAP_CHILDREN + SITEMAP_PATHS.length) queue.push(c);
  }
  return out.slice(0, MAX_SITEMAP_URLS);
}

/**
 * The per-scrape date context the crawl hangs off its crawlSettings object.
 *
 * Created once per scrape, it fetches the sitemap, seeds the crawl queue with
 * whatever that sitemap listed and holds the lastmod of each URL. From then on
 * the crawl calls note() per page and chunkText calls for() per page.
 *
 * `seed` is the crawl's own queue array, appended in place — the crawl's existing
 * urlKey/visited de-duplication then handles anything link discovery also finds,
 * and subdomain links still unshift ahead of these (services/scrapeOrder.js).
 */
async function createDateTracker({ baseUrl, canonOrigin = null, seed = null, get = getText, now = Date.now() } = {}) {
  const lastmods = new Map(); // canonical url → Date
  const dates = new Map();    // canonical url → { date, isEvent, source, header }
  let entries = [];
  try {
    entries = await fetchSitemapUrls(baseUrl, { get });
  } catch (err) {
    debug('light', `sitemap skipped entirely: ${err.message}`);
  }

  let seeded = 0;
  for (const { loc, lastmod } of entries) {
    let url;
    try {
      url = canonicalUrl(crawlableUrl(new URL(loc, baseUrl).href), canonOrigin);
    } catch {
      continue;
    }
    if (!url) continue; // non-content path, asset or mechanism URL (LEO-136)
    const d = parseDate(lastmod, now);
    if (d) lastmods.set(url, d);
    if (Array.isArray(seed) && seeded < MAX_SITEMAP_SEED && !seed.includes(url)) {
      seed.push(url);
      seeded++;
    }
  }
  if (entries.length > 0) {
    debug('light', `sitemap for ${baseUrl}: ${entries.length} entries → ${seeded} url(s) added to the crawl queue${seeded >= MAX_SITEMAP_SEED ? ` (capped at ${MAX_SITEMAP_SEED}, the rest left to link discovery)` : ''}, ${lastmods.size} with a usable lastmod`);
  } else {
    debug('normal', `sitemap for ${baseUrl}: none found at ${SITEMAP_PATHS.join(' or ')} — link crawling only, as before`);
  }

  return {
    sitemapEntries: entries.length,
    seeded,
    /** Record the date a fetched page declares. Called with cheerio before scripts are stripped. */
    note($, url) {
      try {
        const found = pageDate($, url, lastmods.get(url) || lastmods.get(canonicalUrl(url, canonOrigin)) || null, now);
        if (found) dates.set(url, found);
        return found;
      } catch (err) {
        debug('light', `${url}: date extraction failed (${err.message}) — page keeps no date`);
        return null;
      }
    },
    /** The recorded date for a page, or null. */
    for(url) {
      return dates.get(url) || null;
    },
    size() {
      return dates.size;
    },
  };
}

/** UTC midnight of the day `now` falls in — an event is past only once its day is over. */
function startOfDay(now) {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/**
 * Move chunks for a finished event to the back, keeping everything.
 *
 * Stable on both sides, so within 'current' and within 'past' the incoming score
 * order survives untouched. The caller packs greedily by order
 * (rag.packContext), so a past event now only reaches Leo's context when there
 * is room left after everything current — demoted, not dropped.
 *
 * Only `contentIsEvent` chunks are eligible. An old ARTICLE is not demoted: its
 * 'Page date:' header already tells Leo how old it is, and a 2019 history page is
 * not stale the way last Easter is.
 */
function demoteStaleEvents(chunks, now = Date.now()) {
  const list = Array.isArray(chunks) ? chunks : [];
  if (list.length < 2) return list;
  const today = startOfDay(now);
  const current = [];
  const past = [];
  for (const c of list) {
    const t = c?.contentDate ? new Date(c.contentDate).getTime() : NaN;
    if (c?.contentIsEvent && Number.isFinite(t) && t < today) past.push(c);
    else current.push(c);
  }
  if (past.length === 0) {
    debug('normal', `nothing demoted across ${list.length} chunk(s) — no chunk carries a past event date`);
    return list;
  }
  for (const c of past) {
    debug('light', `demoted ${c.url} behind ${current.length} current chunk(s) — source: event date ${headerLine(new Date(c.contentDate))?.slice(11)} is before today`);
  }
  return [...current, ...past];
}

module.exports = {
  parseDate,
  headerLine,
  fromJsonLd,
  fromTimeElement,
  fromUrlPath,
  pageDate,
  parseSitemap,
  fetchSitemapUrls,
  createDateTracker,
  demoteStaleEvents,
  MIN_YEAR,
  SITEMAP_PATHS,
  MAX_SITEMAP_SEED,
};
