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
// a 4-page site cannot have a third of its prose called chrome.
//
// Why a stripped block is never destroyed (LEO-170). That claim used to be
// false. The preserved copy was ONE chunk capped at 25 blocks and 1700 chars,
// ranked by infoScore, and every block past the cap was still stripped from
// every page while being stored nowhere. It bit hardest on exactly the text the
// old BOILERPLATE_MAX rule protected: eligible() has no upper length bound, so
// a mission statement or a long footer blurb repeated site-wide is now stripped
// — and with an infoScore of 0 it is the first thing a length budget drops.
//
// So the strip set is now exactly what the preserved copy holds. The detected
// blocks are packed, in rank order, into up to MAX_CHUNKS chunks of
// MAX_CHUNK_LEN each, and a block there is no room for is NOT CALLED SITE-WIDE
// at all: report() leaves its fingerprint out of the set the next crawl strips,
// and it goes on living in every page it appears on, exactly as it did before
// this module existed. The caps bound how much chrome the strip is willing to
// take; they can no longer bound what survives the crawl. A block longer than
// MAX_CHUNK_LEN on its own therefore never fits and is never stripped — which
// is also how the cap finally holds for the first block of a chunk, where the
// old loop admitted an oversized block unconditionally.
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
// Why a short crawl no longer wipes the cache (LEO-178). detected() returns []
// both for "the whole site was read and nothing repeats" and for "fewer than
// MIN_SITE_PAGES pages were read, so the pass never engaged" — and chromeUpdate
// wrote whichever array it was handed, on every rescrape. So a small site, a
// crawl where honorRobots disallowed most paths, a night where fetches failed
// or a rescrape that stopped early set the entity's learned fingerprints to [].
// That did not merely pause the strip. scrapePersist guards the preserved copy
// with `siteWideChunks.length > 0`, so the 'Site-wide info' chunk SURVIVED the
// wipe; the next crawl then had nothing to strip with, and every page's chunks
// carried the nav, footer and hours blocks again while that preserved copy was
// still in the corpus — the chrome embedded twice over, with retrieval handing
// back the footer for questions the page body answers. It self-healed only when
// a crawl next reached five pages, and each boundary crossing re-embedded the
// whole site through chromeStale (LEO-169). report() now reports `learned` and
// chromeUpdate holds the stored set when it is false; a crawl that DOES reach
// the floor still replaces the set in full, empty included.
//
// Debug tiers — BOILERPLATE_LOG_LEVEL = off | light | normal | verbose:
//   off              nothing
//   light (default)  one line when the crawl's set is computed and one when a
//                    cached Pass-1 answer is reused, each naming the SOURCE —
//                    the block's first 70 chars and the page count behind it,
//                    or the date the cached selectors were stored; plus one per
//                    chunk siteWideChunks() emits, naming what produced it;
//                    plus one per crawl counting the pages re-chunked on their
//                    chrome stamp alone (LEO-169); plus one naming how many
//                    detected blocks the preserved copy had no room for and so
//                    are NOT stripped, and how many of those this crawl was
//                    still stripping (LEO-170); plus one when the crawl formed
//                    no verdict at all and the stored fingerprints are HELD,
//                    naming the floor, the page count behind it and how many
//                    fingerprints are kept because of it (LEO-178)
//   normal           adds every block the threshold rejected, with its count,
//                    names each of those re-chunked pages with the stamp its
//                    stored chunks carry and the one this crawl computed, and
//                    names each block left unstripped with the cap that did it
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
// Hard caps on the preserved copy. MAX_CHUNK_LEN bounds the repeated text in
// ONE 'Site-wide info' chunk so it stays a chunk and not a page dump;
// MAX_CHUNKS bounds how many of them a crawl may emit. Four is deliberately
// generous — 6.8 KB of text repeated on 40% of a site's pages is far more than
// the measured cases (a nav list, a reCAPTCHA notice, a footer address block) —
// because overflow no longer destroys anything: it falls back to leaving the
// block on its pages. See the LEO-170 note in the header.
const MAX_CHUNKS = 4;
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

// Blocks that carry the information a visitor actually asks for are packed
// first, so they land in part 1 — the chunk a visitor's question is most likely
// to retrieve — and an overflow can only ever push the dross out of the strip
// set, never the hours or the address.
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
 * Pack the detected blocks into the preserved copy (LEO-170).
 *
 * Returns `{ groups, dropped }`. `groups` is one array of hits per 'Site-wide
 * info' chunk, in rank order — info-bearing blocks first, so part 1 is the one
 * carrying the hours and the address. `dropped` is every hit there was no room
 * for, each tagged with `why`.
 *
 * A dropped hit is not site-wide as far as the rest of the module is concerned:
 * report() keeps its fingerprint out of the set the next crawl strips, so the
 * block stays in its pages instead of being removed and stored nowhere. Two
 * ways to be dropped:
 *
 *   'oversized' — longer than MAX_CHUNK_LEN by itself, so it cannot fit even an
 *                 empty chunk. Deterministic: such a block is never stripped on
 *                 any crawl, whatever else the site repeats.
 *   'budget'    — it would have needed chunk MAX_CHUNKS + 1.
 *
 * Packing is greedy over the ranked list rather than best-fit: a later, shorter
 * block may still slot into the chunk in progress, but nothing is reordered to
 * make something fit, because the rank order is what decides which chunk the
 * information-bearing text lands in.
 */
function splitSiteWide(blocks) {
  const ranked = [...blocks]
    .map((b, i) => ({ ...b, rank: infoScore(b.text), i }))
    .sort((a, b) => b.rank - a.rank || b.pages - a.pages || a.i - b.i);

  const groups = [];
  const dropped = [];
  let current = [];
  let len = 0;

  for (const b of ranked) {
    // The '\n\n' the join below writes, counted for the last block of a chunk
    // too: 2 chars of slack, which is the pre-LEO-170 arithmetic kept as-is.
    const cost = b.text.length + 2;
    if (cost > MAX_CHUNK_LEN) { dropped.push({ ...b, why: 'oversized' }); continue; }
    if (len + cost > MAX_CHUNK_LEN) {
      // `current` is non-empty here — len > 0, because a cost over the whole
      // budget was already taken by the branch above. Flushing it makes
      // groups.length + 1 chunks, and the one we are about to open is the next.
      if (groups.length + 2 > MAX_CHUNKS) { dropped.push({ ...b, why: 'budget' }); continue; }
      groups.push(current);
      current = [];
      len = 0;
    }
    current.push(b);
    len += cost;
  }
  if (current.length > 0) groups.push(current);

  return { groups, dropped };
}

/** Render packed groups as chunk contents — one string per chunk. */
function renderSiteWide(groups, baseUrl) {
  let host = baseUrl;
  try { host = new URL(baseUrl).hostname; } catch { /* keep the raw string */ }
  const head = `[Source: ${siteWideUrlFor(baseUrl)}]\n[H1] Site-wide info`;
  return groups.map((group, i) => {
    // Every part carries the same [H1], so the set reads as one thing in the
    // chunk viewer and in retrieval; the part number lives in the sentence
    // under it. A single part is worded exactly as it was before LEO-170, so a
    // site whose chrome already fit produces byte-identical text and
    // scrapePersist's set comparison leaves its stored chunk alone.
    const part = groups.length > 1 ? ` (part ${i + 1} of ${groups.length})` : '';
    return `${head}\n\nThis information appears on every page of ${host}${part}.\n\n${group.map((b) => b.text).join('\n\n')}`;
  });
}

/**
 * Build the 'Site-wide info' chunk contents from the detected blocks — one
 * string per chunk, `[]` when there is nothing worth keeping.
 */
function buildSiteWideContent(blocks, baseUrl) {
  return renderSiteWide(splitSiteWide(blocks).groups, baseUrl);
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
 * `report()` — the set for the next crawl, plus the blocks behind it. Only the
 *   blocks the preserved copy actually holds: a block that does not fit is left
 *   on its pages rather than stripped and stored nowhere (LEO-170). `learned`
 *   is false, and both lists `null`, when this crawl could not form a verdict
 *   at all — under the MIN_SITE_PAGES floor — as opposed to reaching the floor
 *   and finding nothing repeated (LEO-178).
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
    // LEO-178 — "this crawl found no chrome" and "this crawl could not look" are
    // different facts, and detected() returns [] for both: once when a block has
    // to clear the ratio floor and none did, once when pageCount never reached
    // MIN_SITE_PAGES and the pass did not engage at all. `learned` carries them
    // apart, because only the first is evidence about the site. A crawl that
    // read four pages — a small site, one where honorRobots disallowed most
    // paths, a night where fetches failed, a rescrape that stopped early — says
    // nothing about whether the fingerprints the last real crawl learned are
    // still right, and chromeUpdate holds them instead of writing [].
    const learned = pageCount >= MIN_SITE_PAGES;
    const hits = detected();
    // Only what the preserved copy actually holds may be stripped (LEO-170).
    const { groups, dropped } = splitSiteWide(hits);
    const droppedFps = new Set(dropped.map((d) => d.fp));
    const kept = hits.filter((h) => !droppedFps.has(h.fp));

    for (const h of kept) {
      const already = knownSet.has(h.fp) ? 'already stripped this crawl' : 'NEW — stripped from the next crawl on';
      debug('light', `${domain || baseUrl}: site-wide "${h.text.slice(0, 70)}" — source: on ${h.pages}/${pageCount} pages, ${already}`);
    }
    if (dropped.length > 0) {
      // Named at light tier because it is a change of verdict, not a statistic:
      // these blocks stay in the corpus page by page, and any of them the
      // PREVIOUS crawl's set stripped comes back on the pages it is on.
      const returning = dropped.filter((d) => knownSet.has(d.fp)).length;
      const back = returning > 0 ? `, ${returning} of them stripped during this crawl, so those pages get that text back` : '';
      debug('light', `${domain || baseUrl}: ${dropped.length} repeated block(s) left on their pages instead of stripped${back} — source: no room in the preserved copy (${groups.length}/${MAX_CHUNKS} chunk(s) of ${MAX_CHUNK_LEN} chars); first is "${dropped[0].text.slice(0, 70)}"`);
      for (const d of dropped) {
        const why = d.why === 'oversized'
          ? `${d.text.length} chars, over the ${MAX_CHUNK_LEN}-char cap for a single chunk`
          : `the ${MAX_CHUNKS}-chunk preserved copy was already full`;
        debug('normal', `${domain || baseUrl}: not stripping "${d.text.slice(0, 70)}" — source: ${why}, on ${d.pages}/${pageCount} pages`);
      }
    }
    if (!learned) {
      // Never silent, and it names the source of the DECISION, not just the
      // count: which floor held, how many pages this crawl actually read, and
      // how many stored fingerprints are being kept because of it (LEO-178).
      debug('light', `${domain || baseUrl}: no site-wide pass, ${knownSet.size} stored fingerprint(s) HELD — source: ${pageCount} page(s) crawled, under the ${MIN_SITE_PAGES}-page floor, so this crawl's empty result is not evidence the stored set is wrong`);
    }
    if (stampStale > 0) {
      debug('light', `${domain || baseUrl}: ${stampStale} page(s) re-chunked with no content change — source: their stored chunks were built against a different chrome stamp (LEO-169 backfill)`);
    }
    return {
      // `null`, not `[]`: a reader that ignores `learned` and asks only whether
      // it was handed an array of fingerprints gets the same answer (LEO-178).
      learned,
      fingerprints: learned ? kept.map((h) => h.fp) : null,
      blocks: learned ? kept.map((h) => h.text) : null,
      // What THIS crawl read, held verdict or not — without it the next reader
      // cannot tell a held cache from a freshly confirmed one.
      pageCount,
    };
  }

  /**
   * The crawl's site-wide chunks, embedded in ONE call. `embed` is injected
   * (scraper.js passes embeddings.embedTexts) so this module stays testable
   * without a network call. Returns [] when there is nothing to keep.
   *
   *   [0..n]  the 'Site-wide info' chunks — one copy of every repeated block
   *           the strip set claims, packed across up to MAX_CHUNKS of them so
   *           the cap can never leave a stripped block stored nowhere (LEO-170).
   *   [last]  a dedicated '[H2] Hours' chunk, when those blocks hold an hours
   *           table (LEO-167 — see the header note).
   *
   * All are filed at the same synthetic url, so scrapePersist replaces them as
   * one set and the insert-before-delete there stays a single operation.
   */
  async function siteWideChunks(embed) {
    const hits = detected();
    if (hits.length === 0 || typeof embed !== 'function') return [];
    const { groups } = splitSiteWide(hits);
    const contents = renderSiteWide(groups, baseUrl);
    if (contents.length === 0) return [];
    const url = siteWideUrlFor(baseUrl);

    // First-seen order, NOT the ranked order the packer wants: a <br>-separated
    // footer reaches the tally as a day line and then a time line, and
    // buildHoursChunk pairs those two by adjacency. Ranked, they sort apart and
    // it returns null. The hours chunk is also built from every detected block,
    // not from the packed list, so no cap can drop the hours and leave nothing
    // behind — day and time lines are short and score high on infoScore, so in
    // practice they are packed into part 1 as well.
    const inPageOrder = [...hits].sort((a, b) => a.order - b.order).map((h) => h.text);
    const hours = buildHoursChunk(inPageOrder, url);

    const texts = hours ? [...contents, hours.content] : [...contents];
    const embeddings = (await embed(texts)) || [];
    if (!embeddings[0]) return [];

    const out = [];
    for (let i = 0; i < contents.length; i++) {
      if (!embeddings[i]) {
        debug('light', `${domain || baseUrl}: 'Site-wide info' part ${i + 1} of ${contents.length} dropped — source: the embedder returned ${embeddings.length} vector(s) for ${texts.length} text(s)`);
        continue;
      }
      const label = contents.length > 1 ? `Site-wide info (part ${i + 1})` : 'Site-wide info';
      out.push({
        content: contents[i],
        url,
        embedding: embeddings[i],
        chunkIndex: out.length,
        pageH1: 'Site-wide info',
        sectionH2: null,
        label,
        sourceUrls: [url],
      });
      debug('light', `${domain || baseUrl}: '${label}' chunk built — source: ${groups[i].length} of the crawl's ${hits.length} site-wide block(s), ${contents[i].length} chars, filed at ${url}`);
    }

    const hoursEmbedding = hours ? embeddings[contents.length] : null;
    if (hours && hoursEmbedding) {
      out.push({ ...hours, embedding: hoursEmbedding, chunkIndex: out.length, pageH1: 'Site-wide info' });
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
 *
 * A crawl that learned nothing (`learned: false` from report() — under the
 * MIN_SITE_PAGES floor) leaves `siteChrome.fingerprints` ALONE rather than
 * writing its empty set (LEO-178). Blanking it was worse than pausing the
 * strip: scrapePersist guards the preserved 'Site-wide info' chunk with
 * `siteWideChunks.length > 0`, so that copy of the nav, footer and hours
 * survives the wipe, and the next crawl — with nothing to strip with — embeds
 * the same text again on every page. The site's chrome ends up in the corpus
 * twice over, which is the duplication LEO-141 exists to remove.
 *
 * A crawl that DID reach the floor replaces the set in full, empty included, so
 * a site that redesigns or drops its footer is never stuck with the old one.
 * `pageCount` is written either way: it is what tells the next reader whether
 * the stored fingerprints were confirmed by this crawl or merely held, and
 * `siteChrome.at` stays the date the set was last actually learned.
 */
function chromeUpdate({ siteChrome = null, pass1Filters = null } = {}) {
  const set = {};
  // `learned` is absent only on a payload built by hand (tests, and the
  // module's own callers all pass report()); such a payload is taken at its word.
  const learned = siteChrome && siteChrome.learned !== false && Array.isArray(siteChrome.fingerprints);
  if (learned) {
    set['siteChrome.fingerprints'] = siteChrome.fingerprints;
    set['siteChrome.blocks'] = siteChrome.blocks || [];
    set['siteChrome.at'] = new Date();
  }
  if (siteChrome && Number.isFinite(siteChrome.pageCount)) {
    set['siteChrome.pageCount'] = siteChrome.pageCount;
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
  splitSiteWide,
  siteWideUrlFor,
  cachedStructure,
  chromeUpdate,
  fingerprint,
  eligible,
  MIN_RATIO,
  MIN_PAGES,
  MIN_SITE_PAGES,
  MAX_CHUNKS,
  MAX_CHUNK_LEN,
  PASS1_MAX_AGE_DAYS,
};
