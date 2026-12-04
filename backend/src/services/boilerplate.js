// Site-wide boilerplate strip (LEO-141).
//
// Measured in the 2026-11-14 scrape audit: the reCAPTCHA notice survived into
// 139 harvestlanefarmmarket.com chunks and the Squarespace consent banner into
// 46% of gbclancaster.org chunks. LEO-132 took the consent banners by selector
// and by phrase, which is the right mechanism for a known, finite list of
// vendors. What is left is the rest of a site's chrome — the reCAPTCHA notice,
// a "© 2026 …" line, a newsletter pitch, a nav list Puppeteer rendered as text,
// the footer address block — and no vendor list can enumerate that.
//
// scraper.js already dedups paragraphs across pages (seenParaHashes), but three
// gaps let site chrome through:
//
//   1. BOILERPLATE_MAX — a repeated paragraph longer than 200 chars is kept on
//      EVERY page, on the theory that it may be real content.
//   2. Thin-page cards (buildGroupChunks) deliberately skip that dedup so a
//      staff card's name and email are never silently dropped — so every card
//      in a group chunk carries the chrome too.
//   3. A rescrape starts with an empty seenParaHashes and only re-embeds the
//      pages that changed, so whichever page is handled first re-admits the
//      chrome. Over many refreshes it accumulates across the corpus.
//
// This module closes all three with ONE mechanism: fingerprint every eligible
// block of every page in a crawl, and treat a block that appears on at least
// MIN_RATIO of the pages (and on at least MIN_PAGES of them) as site-wide.
// Those fingerprints are stripped wherever scraper.js filters paragraphs —
// keepPara is the single call site, so normal pages AND thin-page cards are
// covered — and ONE copy of each is kept as a single 'Site-wide info' chunk,
// because a church footer is often the only place the service times and the
// street address appear at all.
//
// How it fits progressive saves (44ecec0). Chunks are written to MongoDB per
// URL during the crawl, so the full tally does not exist yet when the first
// pages are stored. The crawl therefore strips the PREVIOUS crawl's
// fingerprints (cached on the Entity) and recomputes the set at the end for the
// next one. A first-ever crawl of a site strips nothing and converges on the
// next refresh; it still gets its 'Site-wide info' chunk immediately.
//
// Why the hours get their own chunk (LEO-167). A small-business site publishes
// its opening hours in the footer, which makes them site-wide chrome BY
// DEFINITION — so isBoilerplate, called from keepPara, strips them from every
// page's paragraph list before chunkText hands that list to buildHoursChunk
// (LEO-018). No page produces a dedicated '[H2] Hours' chunk on any crawl after
// the first, nor on a force scrape, which also passes the cached fingerprints.
// The text survives only inside the mixed 1700-char 'Site-wide info' chunk —
// exactly the 0.68-vs-0.79 case LEO-018 measured for "what are your hours?", the
// repo's top known retrieval miss. So siteWideChunks() builds the hours chunk
// here as well, from the blocks this tracker tallied over RAW page text: the one
// place in the pipeline where the footer is still intact.
//
// Why bios are safe (0a0ab27). Headings are never eligible — "H1/H2/H3 are
// always exempt from dedup" is a repo-wide invariant — and a bio that appears
// on a listing page and its own detail page is on 2 pages, under MIN_PAGES. The
// pass does not engage at all on a site of fewer than MIN_SITE_PAGES pages, so
// a 4-page site cannot have a third of its prose called chrome. And a stripped
// block is never destroyed: it is in the 'Site-wide info' chunk.
//
// Why an unchanged page is re-chunked (LEO-169). Stripping happens where
// keepPara runs, i.e. only for a page the crawl re-chunks — and a smart
// rescrape re-chunks only the pages whose RAW text hashed differently (plus the
// priority and, when staleDays is set, the stale ones). The strip set is cached
// on the Entity and applied from the NEXT crawl on, so on that next crawl every
// page that carries the chrome hashes exactly as before and is skipped: the
// reCAPTCHA notice measured in 139 harvestlanefarmmarket.com chunks survives
// every LeoRefresh there will ever be. Nothing backfilled it; only a superadmin
// force scrape, which re-chunks everything, cleared it.
//
// So a page records WHICH of the strip set it was last chunked against, as a
// stamp over the fingerprints actually found in its own text (chromeStamp —
// '' when none, which is also how a row written before the field reads). A
// crawl re-chunks a page whose stamp no longer matches, content hash or not.
// Consequences of stamping the fingerprints PRESENT IN THIS PAGE rather than
// the whole set:
//   * a page carrying no chrome is never re-chunked by this, so growing the set
//     costs re-embeds only on the pages the new block is actually on;
//   * it converges — one refresh cleans the corpus, and the refresh after it
//     finds every stamp current and re-chunks nothing;
//   * it is scoped to this mechanism. A stamp over the post-keepPara text would
//     also catch consent-list and crawlSettings changes, at the price of
//     re-embedding whole corpora whenever any paragraph filter is touched.
// A block the site STOPS repeating moves the stamp too, so the page is
// re-chunked and gets its paragraph back.
//
// Debug tiers — BOILERPLATE_LOG_LEVEL = off | light | normal | verbose:
//   off              nothing
//   light (default)  one line when the crawl's set is computed and one when a
//                    cached Pass-1 answer is reused, each naming the SOURCE —
//                    the block's first 70 chars and the page count behind it,
//                    or the date the cached selectors were stored; plus one per
//                    chunk siteWideChunks() emits, naming what produced it;
//                    plus one per crawl counting the pages re-chunked on their
//                    chrome stamp alone (LEO-169)
//   normal           adds every block the threshold rejected, with its count,
//                    and names each of those re-chunked pages with the stamp
//                    its stored chunks carry and the one this crawl computed
//   verbose          adds a line per page whose text contributed a fingerprint
//
// Unit-tested in backend/test/boilerplate.test.js against fixture "sites".

const crypto = require('crypto');
const { toParagraphs } = require('./scheduleLines');
const { isConsentParagraph } = require('./consentStrip');
const { buildHoursChunk } = require('./hoursChunk'); // LEO-167

// A block on >= MIN_RATIO of the crawl's pages, on at least MIN_PAGES of them,
// is site-wide. The item's numbers: "~40% of pages (min 3)".
const MIN_RATIO = 0.4;
const MIN_PAGES = 3;
// Below this many pages the ratio means nothing — 3 of 5 pages is 60%, and on a
// small site that is just as likely to be a real paragraph as chrome.
const MIN_SITE_PAGES = 5;
// Blocks shorter than this are tokens, not content ("Menu", "›", "2026").
const MIN_BLOCK_LEN = 8;
// Hard caps on the 'Site-wide info' chunk so it stays a chunk, not a page dump.
const MAX_BLOCKS = 25;
const MAX_CHUNK_LEN = 1700;
// A cached Pass-1 answer older than this is recomputed — sites get redesigned.
const PASS1_MAX_AGE_DAYS = 30;

const TIERS = { off: 0, light: 1, normal: 2, verbose: 3 };

function logTier() {
  const name = String(process.env.BOILERPLATE_LOG_LEVEL || 'light').toLowerCase();
  return TIERS[name] ?? TIERS.light;
}

function debug(tier, message) {
  if (logTier() >= TIERS[tier]) console.log(`[Boilerplate] ${message}`);
}

const H_MARKER_RE = /^\[H([123])(?:#([^\]\s]*))?\] /;
const SB_MARKER_RE = /^(?:\[SB\])+/;

/** The text a fingerprint is taken over: markers off, whitespace and case flattened. */
function normalise(p) {
  return String(p ?? '')
    .replace(SB_MARKER_RE, '')
    .replace(/[ ​⁠]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/^[\s"'“”‘’(\[-]+|[\s"'“”‘’)\].,;:!-]+$/g, '');
}

/** Stable short fingerprint of one block of page text. */
function fingerprint(p) {
  return crypto.createHash('sha256').update(normalise(p)).digest('hex').slice(0, 16);
}

/**
 * Is this block allowed to be called site-wide chrome?
 *
 * Headings never are (repo-wide invariant). Consent paragraphs are already
 * handled by LEO-132 and must not reach the 'Site-wide info' chunk, which is
 * meant for the footer's service times, not for a cookie notice.
 */
function eligible(p) {
  const bare = String(p ?? '').replace(SB_MARKER_RE, '');
  if (H_MARKER_RE.test(bare)) return false;
  if (normalise(bare).length < MIN_BLOCK_LEN) return false;
  if (isConsentParagraph(bare)) return false;
  return true;
}

/**
 * Does keepPara drop this paragraph as known site-wide chrome?
 *
 * `cs.boilerplate` is the Set the current crawl was started with — the PREVIOUS
 * crawl's fingerprints. Absent (every caller outside a crawl, and every crawl of
 * a site that has never been fingerprinted) means "strip nothing".
 */
function isBoilerplate(p, cs = {}) {
  const known = cs && cs.boilerplate;
  if (!known || typeof known.has !== 'function' || known.size === 0) return false;
  if (!eligible(p)) return false;
  return known.has(fingerprint(p));
}

/**
 * Which of `known` this page's own text carries, as one stable stamp (LEO-169).
 *
 * This is the record of what a page was last CHUNKED against: compare the stamp
 * stored on its ScrapedPage row with the stamp this crawl computes and a page
 * whose stored chunks still hold chrome stands out, even though its raw text
 * hashes exactly as before. See the header note.
 *
 * '' means "this crawl strips nothing from this page" — no known set, or none of
 * it is on the page. A row written before the field existed has no stamp, which
 * reads as '' too, so a chrome-free page is never re-chunked just to learn that.
 * Segmentation is toParagraphs, the same splitter note() tallied the set over.
 */
function chromeStamp(text, known) {
  const set = known && typeof known.has === 'function'
    ? known
    : new Set(Array.isArray(known) ? known : []);
  if (set.size === 0) return '';
  const hits = new Set();
  for (const p of toParagraphs(String(text ?? ''))) {
    if (!eligible(p)) continue;
    const fp = fingerprint(p);
    if (set.has(fp)) hits.add(fp);
  }
  if (hits.size === 0) return '';
  return crypto.createHash('sha256').update([...hits].sort().join(',')).digest('hex').slice(0, 16);
}

// Blocks that carry the information a visitor actually asks for go into the
// 'Site-wide info' chunk first, so a cap can only ever drop the dross.
const INFO_RE = [
  /\d{1,2}(:\d{2})?\s*(am|pm|a\.m\.|p\.m\.)/i,                       // clock time
  /\b(sun|mon|tue|wed|thu|fri|sat)(day|s|\.)?\b/i,                   // weekday
  /\(?\d{3}\)?[\s.\-]\d{3}[\s.\-]\d{4}/,                             // phone
  /\S+@\S+\.\S+/,                                                     // email
  /\b\d+\s+[\w.'-]+\s+(st|street|ave|avenue|rd|road|dr|drive|ln|lane|blvd|pike|way|ct|court)\b/i,
  /\b[A-Z]{2}\s+\d{5}\b/,                                            // state + ZIP
  /[$€£¥]\s*\d/,                                                      // price
];

function infoScore(text) {
  return INFO_RE.reduce((n, re) => n + (re.test(text) ? 1 : 0), 0);
}

/** The synthetic URL the 'Site-wide info' chunk is filed under. */
function siteWideUrlFor(baseUrl) {
  try {
    return `${new URL(baseUrl).origin}/#site-wide`;
  } catch {
    return `${String(baseUrl).replace(/\/+$/, '')}/#site-wide`;
  }
}

/**
 * Build the single 'Site-wide info' chunk's content from the detected blocks.
 * Returns null when there is nothing worth keeping.
 */
function buildSiteWideContent(blocks, baseUrl) {
  const ranked = [...blocks]
    .map((b, i) => ({ ...b, rank: infoScore(b.text), i }))
    .sort((a, b) => b.rank - a.rank || b.pages - a.pages || a.i - b.i)
    .slice(0, MAX_BLOCKS);

  const kept = [];
  let len = 0;
  for (const b of ranked) {
    if (len + b.text.length + 2 > MAX_CHUNK_LEN && kept.length > 0) continue;
    kept.push(b.text);
    len += b.text.length + 2;
  }
  if (kept.length === 0) return null;

  let host = baseUrl;
  try { host = new URL(baseUrl).hostname; } catch { /* keep the raw string */ }
  return `[Source: ${siteWideUrlFor(baseUrl)}]\n[H1] Site-wide info\n\nThis information appears on every page of ${host}.\n\n${kept.join('\n\n')}`;
}

/**
 * Per-crawl tracker.
 *
 * `known` — the previous crawl's fingerprints, stripped during this one.
 * `note(pages)` — tally one batch of fetched pages. Called with RAW page text,
 *   before any filtering, so the recomputed set is self-correcting: a block the
 *   site has stopped repeating falls out and goes back to living in its page.
 * `stamp({ url, text }, storedStamp)` — `{ stamp, stale }` for one page: the chrome this
 *   crawl strips from it, and whether that differs from what its stored chunks
 *   were built against (LEO-169). `stale` is the crawl's cue to re-chunk a page
 *   whose content hash did not move.
 * `report()` — the set for the next crawl, plus the blocks behind it.
 * `siteWideChunks(embed)` — the crawl's embedded site-wide chunks, or [].
 */
function createChromeTracker({ known = [], baseUrl = '', domain = '' } = {}) {
  const knownSet = new Set(Array.isArray(known) ? known : []);
  const tally = new Map(); // fingerprint → { text, pages }
  let pageCount = 0;
  let stampStale = 0; // pages this crawl re-chunks on their stamp alone (LEO-169)

  function stamp(page = {}, storedStamp = '') {
    const now = chromeStamp(page.text, knownSet);
    const was = storedStamp || '';
    if (now === was) return { stamp: now, stale: false };
    stampStale += 1;
    debug('normal', `${domain || baseUrl}: re-chunking ${page.url || 'a page'} with no content change — source: its stored chunks were built against chrome stamp ${was || '(none)'}, this crawl strips ${now || '(none)'}`);
    return { stamp: now, stale: true };
  }

  function note(pages = []) {
    for (const page of pages) {
      if (!page || typeof page.text !== 'string') continue;
      pageCount += 1;
      const seenHere = new Set(); // a block repeated WITHIN one page counts once
      let noted = 0;
      for (const p of toParagraphs(page.text)) {
        if (!eligible(p)) continue;
        const fp = fingerprint(p);
        if (seenHere.has(fp)) continue;
        seenHere.add(fp);
        noted += 1;
        const entry = tally.get(fp);
        if (entry) entry.pages += 1;
        else tally.set(fp, { text: String(p).replace(SB_MARKER_RE, '').trim(), pages: 1 });
      }
      if (noted > 0) debug('verbose', `${domain || baseUrl}: ${page.url} contributed ${noted} block fingerprint(s)`);
    }
  }

  function detected() {
    if (pageCount < MIN_SITE_PAGES) return [];
    const floor = Math.max(MIN_PAGES, Math.ceil(MIN_RATIO * pageCount));
    const hits = [];
    // `order` is the tally's insertion order, i.e. the order the blocks appear in
    // the page text. Carried on every hit because this list is returned RANKED
    // and siteWideChunks needs the page order back (LEO-167).
    let order = 0;
    for (const [fp, entry] of tally) {
      if (entry.pages >= floor) hits.push({ fp, text: entry.text, pages: entry.pages, order: order++ });
      else if (entry.pages >= MIN_PAGES) {
        debug('normal', `${domain || baseUrl}: kept "${entry.text.slice(0, 70)}" — source: on ${entry.pages}/${pageCount} pages, under the ${floor}-page floor`);
      }
    }
    return hits.sort((a, b) => b.pages - a.pages || a.text.localeCompare(b.text));
  }

  function report() {
    const hits = detected();
    for (const h of hits) {
      const already = knownSet.has(h.fp) ? 'already stripped this crawl' : 'NEW — stripped from the next crawl on';
      debug('light', `${domain || baseUrl}: site-wide "${h.text.slice(0, 70)}" — source: on ${h.pages}/${pageCount} pages, ${already}`);
    }
    if (pageCount < MIN_SITE_PAGES) {
      debug('light', `${domain || baseUrl}: no site-wide pass — source: ${pageCount} page(s) crawled, under the ${MIN_SITE_PAGES}-page floor`);
    }
    if (stampStale > 0) {
      debug('light', `${domain || baseUrl}: ${stampStale} page(s) re-chunked with no content change — source: their stored chunks were built against a different chrome stamp (LEO-169 backfill)`);
    }
    return {
      fingerprints: hits.map((h) => h.fp),
      blocks: hits.map((h) => h.text),
      pageCount,
    };
  }

  /**
   * The crawl's site-wide chunks, embedded in ONE call. `embed` is injected
   * (scraper.js passes embeddings.embedTexts) so this module stays testable
   * without a network call. Returns [] when there is nothing to keep.
   *
   *   [0]  the 'Site-wide info' chunk — one copy of every repeated block.
   *   [1]  a dedicated '[H2] Hours' chunk, when those blocks hold an hours
   *        table (LEO-167 — see the header note).
   *
   * Both are filed at the same synthetic url, so scrapePersist replaces them as
   * one set and the insert-before-delete there stays a single operation.
   */
  async function siteWideChunks(embed) {
    const hits = detected();
    if (hits.length === 0 || typeof embed !== 'function') return [];
    const content = buildSiteWideContent(hits, baseUrl);
    if (!content) return [];
    const url = siteWideUrlFor(baseUrl);

    // First-seen order, NOT the ranked order buildSiteWideContent wants: a
    // <br>-separated footer reaches the tally as a day line and then a time
    // line, and buildHoursChunk pairs those two by adjacency. Ranked, they sort
    // apart and it returns null. The hours chunk is also built from every
    // detected block, not from buildSiteWideContent's capped list, so
    // MAX_CHUNK_LEN can never drop the hours and leave nothing behind.
    const inPageOrder = [...hits].sort((a, b) => a.order - b.order).map((h) => h.text);
    const hours = buildHoursChunk(inPageOrder, url);

    const texts = hours ? [content, hours.content] : [content];
    const embeddings = (await embed(texts)) || [];
    if (!embeddings[0]) return [];

    const out = [{
      content,
      url,
      embedding: embeddings[0],
      chunkIndex: 0,
      pageH1: 'Site-wide info',
      sectionH2: null,
      label: 'Site-wide info',
      sourceUrls: [url],
    }];
    debug('light', `${domain || baseUrl}: 'Site-wide info' chunk built — source: ${hits.length} site-wide block(s), ${content.length} chars, filed at ${url}`);

    if (hours && embeddings[1]) {
      out.push({ ...hours, embedding: embeddings[1], chunkIndex: 1, pageH1: 'Site-wide info' });
      debug('light', `${domain || baseUrl}: standalone 'Hours' chunk built — source: an hours table among the site-wide blocks, which keepPara strips from every page, filed at ${url}`);
    } else if (hours) {
      debug('light', `${domain || baseUrl}: 'Hours' chunk dropped — source: the embedder returned ${embeddings.length} vector(s) for ${texts.length} text(s)`);
    } else {
      debug('normal', `${domain || baseUrl}: no 'Hours' chunk — source: no day/time-range pairing among the ${hits.length} site-wide block(s)`);
    }

    return out;
  }

  return { known: knownSet, note, stamp, report, siteWideChunks, detected };
}

/**
 * Pass-1 Haiku selector cache (LEO-141).
 *
 * The structural analysis is one Haiku call per crawl over a truncated DOM
 * summary, and Haiku is not deterministic: a different answer changes what is
 * stripped from every page, which changes every page's content hash, which
 * makes a smart rescrape re-embed the entire site. Reusing the stored answer
 * makes "nothing changed" mean the site did not change.
 */
async function cachedStructure(cache, compute) {
  const exclude = cache?.pass1Exclude || [];
  const include = cache?.pass1Include || [];
  const at = cache?.pass1At ? new Date(cache.pass1At) : null;
  const ageDays = at ? (Date.now() - at.getTime()) / 86_400_000 : Infinity;
  if ((exclude.length || include.length) && ageDays <= PASS1_MAX_AGE_DAYS) {
    debug('light', `pass 1: reused ${exclude.length} exclude + ${include.length} include selector(s) — source: entity cache stored ${at ? at.toISOString() : 'unknown'}`);
    // `cached` keeps chromeUpdate from re-stamping pass1At: bumping it on a cache
    // HIT would slide the expiry window forward on every crawl, and the selectors
    // would never be recomputed however old the site's redesign made them.
    return { exclude: [...exclude], include: [...include], cached: true };
  }
  if (exclude.length || include.length) {
    debug('light', `pass 1: recomputing — source: cached selectors are ${Math.round(ageDays)} days old, over the ${PASS1_MAX_AGE_DAYS}-day limit`);
  }
  return compute();
}

/**
 * The Entity `$set` payload for a crawl result. Dotted keys so writing the
 * fingerprints never wipes the Pass-1 cache and vice versa.
 */
function chromeUpdate({ siteChrome = null, pass1Filters = null } = {}) {
  const set = {};
  if (siteChrome && Array.isArray(siteChrome.fingerprints)) {
    set['siteChrome.fingerprints'] = siteChrome.fingerprints;
    set['siteChrome.blocks'] = siteChrome.blocks || [];
    set['siteChrome.pageCount'] = siteChrome.pageCount || 0;
    set['siteChrome.at'] = new Date();
  }
  if (pass1Filters && !pass1Filters.cached && ((pass1Filters.exclude || []).length || (pass1Filters.include || []).length)) {
    set['siteChrome.pass1Exclude'] = pass1Filters.exclude || [];
    set['siteChrome.pass1Include'] = pass1Filters.include || [];
    set['siteChrome.pass1At'] = new Date();
  }
  return set;
}

module.exports = {
  createChromeTracker,
  isBoilerplate,
  chromeStamp,
  buildSiteWideContent,
  siteWideUrlFor,
  cachedStructure,
  chromeUpdate,
  fingerprint,
  eligible,
  MIN_RATIO,
  MIN_PAGES,
  MIN_SITE_PAGES,
  PASS1_MAX_AGE_DAYS,
};
