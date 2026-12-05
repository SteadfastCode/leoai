// Collapse stored URL spellings as part of the rescrape that needs them (LEO-164).
//
// LEO-137 gave every newly stored URL one canonical spelling, and rescrapeSite
// canonicalises its start URL and every enqueued link. What it could not do is
// change the rows written BEFORE it: westpca.com had 11 trailing-slash pairs and
// the same chunk text under up to four spellings, campcalvary.com kept
// /camps/mr and /camps/mr/ as two ScrapedPage rows.
//
// LEO-164 fixed half of the consequence by keying the crawl's stored-hash lookups
// on urlKey() — which now normalises the www/bare pair and the trailing slash —
// so an unchanged page under an old spelling is recognised as unchanged instead
// of being re-embedded. That is the expensive half, but not all of it:
// scrapePersist matches { domain, url } EXACTLY, so for every page the run DOES
// rewrite (a real content change, a priority URL, a stale page) the upsert mints
// a SECOND row at the canonical spelling and leaves the old row and its chunks
// behind. The corpus grows a duplicate per rewritten page per run, and
// unchangedUrls' lastScrapedAt updateMany misses the old row entirely, which
// makes the page permanently stale and so rewritten every single run.
//
// The cleanup already existed — scripts/collapse-url-variants.js — but nothing
// ran it, so it only ever helped the entities Daniel remembered to run it over.
// This module runs the SAME two halves, with the SAME assertions behind them
// (see test/collapse-url-variants.test.js), at the one moment the result is
// about to be needed: immediately before a rescrape persists anything.
//
// Two things keep that cheap and safe:
//   - the origin is the crawl's OWN canonOrigin, not a fresh home-page probe, so
//     the rename target is by construction the spelling the writes will use
//   - a cheap distinct() gate first. In the steady state — every stored URL
//     already canonical, which is every entity after its first rescrape on this
//     code — the whole pass is three index-backed distinct() calls and no writes.
//
// Debug tiers — URL_COLLAPSE_LOG_LEVEL = off | light | normal | verbose:
//   off             nothing
//   light (default) one line per domain that collapses, naming the SOURCE (which
//                   stored spellings were off-canonical and against which
//                   origin), plus the row/chunk counts it changed
//   normal          adds the no-op decision, naming what it checked
//   verbose         adds the off-canonical URLs themselves
// collapsePages/collapseChunks log their own per-URL detail under
// COLLAPSE_LOG_LEVEL, which is where the old→new pairs come from.
//
// Kill switch: SCRAPE_URL_COLLAPSE=off skips the pass entirely (the gate still
// logs at light tier so a surprise duplicate count has an explanation).

const Chunk = require('../models/Chunk');
const ScrapedPage = require('../models/ScrapedPage');
const { canonicalUrl } = require('./canonicalUrl');
const { collapsePages, collapseChunks } = require('../scripts/collapse-url-variants');

const TIERS = { off: 0, light: 1, normal: 2, verbose: 3 };

function logTier() {
  const name = String(process.env.URL_COLLAPSE_LOG_LEVEL || 'light').toLowerCase();
  return TIERS[name] ?? TIERS.light;
}

function debug(tier, message) {
  if (logTier() >= TIERS[tier]) console.log(`[UrlCollapse] ${message}`);
}

function enabled() {
  return String(process.env.SCRAPE_URL_COLLAPSE || 'on').toLowerCase() !== 'off';
}

/**
 * Which stored spellings are not the canonical one.
 *
 * Distinct values only, so the cost does not scale with the number of chunks —
 * and a group of two spellings of one page always shows up here, because two
 * DISTINCT strings cannot both equal the single canonical form.
 *
 * `sourceUrls` is checked too: a group chunk can be filed at a canonical url
 * while the member pages named inside it still carry old spellings, and those
 * are what pageRetire and the chunk viewer look a page up by.
 */
async function offCanonical(domain, origin) {
  const [pageUrls, chunkUrls, sourceUrls] = await Promise.all([
    ScrapedPage.distinct('url', { domain }),
    Chunk.distinct('url', { domain }),
    Chunk.distinct('sourceUrls', { domain }),
  ]);
  const bad = (list) => list.filter((u) => u && (canonicalUrl(u, origin) || u) !== u);
  return { pages: bad(pageUrls), chunks: bad([...chunkUrls, ...sourceUrls]) };
}

/**
 * Rewrite this domain's stored URL spellings to the crawl's canonical ones.
 *
 * Never throws: a rescrape that has already fetched the whole site must persist
 * its result even if the cleanup fails. A failure leaves the duplicates exactly
 * as they were — the state before this existed — and says so at light tier.
 *
 * @param {string} domain the entity's domain
 * @param {string|null} origin the crawl's canonOrigin ('https://www.x.com').
 *   Falsy skips the pass: without the crawl's own origin there is no way to know
 *   which of www/bare it wrote, and guessing would rename rows AWAY from it.
 * @returns {Promise<{ran: boolean, reason?: string, pages?: object, chunks?: object}>}
 */
async function collapseStoredSpellings(domain, origin) {
  if (!domain) return { ran: false, reason: 'no-domain' };
  if (!origin) {
    debug('normal', `${domain}: skipped — source: the crawl reported no canonical origin`);
    return { ran: false, reason: 'no-origin' };
  }
  if (!enabled()) {
    debug('light', `${domain}: skipped — source: SCRAPE_URL_COLLAPSE=off`);
    return { ran: false, reason: 'disabled' };
  }

  try {
    const bad = await offCanonical(domain, origin);
    if (bad.pages.length === 0 && bad.chunks.length === 0) {
      debug('normal', `${domain}: nothing to collapse — source: every distinct stored page and chunk URL already matches its canonical spelling under ${origin}`);
      return { ran: false, reason: 'already-canonical' };
    }

    debug('light', `${domain}: collapsing ${bad.pages.length} off-canonical page spelling(s) and ${bad.chunks.length} chunk spelling(s) — source: stored URLs that differ from their canonical form under ${origin}, the origin this crawl wrote its own URLs in`);
    for (const u of [...bad.pages, ...bad.chunks]) debug('verbose', `  ${domain}: off-canonical ${u} → ${canonicalUrl(u, origin)}`);

    const pages  = await collapsePages(domain, origin, true);
    const chunks = await collapseChunks(domain, origin, true);
    debug('light', `${domain}: pages ${pages.before} → ${pages.after} (${pages.renamed} renamed, ${pages.deleted} duplicate row(s) deleted), chunks ${chunks.before} → ${chunks.after} (${chunks.rewritten} rewritten, ${chunks.deleted} duplicate(s) deleted)${pages.kinds.length ? `, variants: ${pages.kinds.join('+')}` : ''}`);
    return { ran: true, pages, chunks };
  } catch (err) {
    debug('light', `${domain}: collapse failed, duplicates left as they were — source: ${err.message}`);
    return { ran: false, reason: `error: ${err.message}` };
  }
}

module.exports = { collapseStoredSpellings, offCanonical };
