// Chunk/ScrapedPage persistence for scrape results (LEO-027).
//
// Extracted from routes/scrape.js so the HTTP route and the nightly LeoRefresh
// job write the database through exactly one code path. They had drifted:
// leoRefresh.js ignored thinGroupChunks/thinGroupUrls entirely (group chunks
// were never refreshed by the nightly job) and never called createSnapshot, so
// a bad nightly run had no restore path.
//
// rescrapeSite() itself is untouched — this module only consumes its result.

const Chunk = require('../models/Chunk');
const Entity = require('../models/Entity');
const ScrapedPage = require('../models/ScrapedPage');
const ScrapeSnapshot = require('../models/ScrapeSnapshot');
const ArchivedChunk = require('../models/ArchivedChunk');
const { REASONS } = require('./fetchFailure');
const { summariseRobots } = require('./robots');
const { sweepChunks, mergeSweep, logSweep } = require('./scanSweep');
const { planRetirement, applyRetirement } = require('./pageRetire');
const { chromeUpdate, MIN_SITE_PAGES } = require('./boilerplate'); // LEO-141/178
const { collapseStoredSpellings } = require('./urlCollapse'); // LEO-164

const MAX_SNAPSHOTS_PER_DOMAIN = 10;

// Debug tiers — LAST_SCRAPE_LOG_LEVEL = off | light | normal | verbose:
//   off             nothing
//   light (default) one line per run naming the loss counts and where they were
//                   stored, and one per list that had to be truncated
//   normal          adds the keys actually copied off the summary
//   verbose         adds one line per stored not-learned URL
const TIERS = { off: 0, light: 1, normal: 2, verbose: 3 };

function logTier() {
  const name = String(process.env.LAST_SCRAPE_LOG_LEVEL || 'light').toLowerCase();
  return TIERS[name] ?? TIERS.light;
}

function debug(tier, message) {
  if (logTier() >= TIERS[tier]) console.log(`[LastScrape] ${message}`);
}

// Chunk sources a scrape may never delete — defined once on the model, see Chunk.js.
const { PRESERVED_SOURCES } = Chunk;

// Create a snapshot of current scraped chunks before a destructive operation.
// mode: 'full'|'force' archives all scraped chunks; 'rescrape' archives only affected URLs.
// Prunes oldest snapshots if count exceeds MAX_SNAPSHOTS_PER_DOMAIN.
async function createSnapshot(domain, mode, affectedUrls = null) {
  const query = { domain, source: { $nin: PRESERVED_SOURCES } };
  if (affectedUrls) query.url = { $in: affectedUrls };

  const chunksToArchive = await Chunk.find(query).lean();
  if (chunksToArchive.length === 0) return null;

  const snapshot = await ScrapeSnapshot.create({
    domain,
    mode,
    chunkCount: chunksToArchive.length,
    pageCount: new Set(chunksToArchive.map(c => c.url)).size,
    affectedUrls: affectedUrls ?? [...new Set(chunksToArchive.map(c => c.url))],
  });

  await ArchivedChunk.insertMany(
    chunksToArchive.map(({ _id, __v, createdAt, updatedAt, ...c }) => ({ ...c, snapshotId: snapshot._id }))
  );

  // Prune oldest snapshots for this domain
  const allSnapshots = await ScrapeSnapshot.find({ domain }).sort({ createdAt: 1 });
  if (allSnapshots.length > MAX_SNAPSHOTS_PER_DOMAIN) {
    const toDelete = allSnapshots.slice(0, allSnapshots.length - MAX_SNAPSHOTS_PER_DOMAIN);
    const toDeleteIds = toDelete.map(s => s._id);
    await ArchivedChunk.deleteMany({ snapshotId: { $in: toDeleteIds } });
    await ScrapeSnapshot.deleteMany({ _id: { $in: toDeleteIds } });
  }

  return snapshot;
}

// Shape a crawl's raw failure list for the summary, the snapshot and the owner (LEO-056).
//
// scrapeSite/rescrapeSite only COLLECT — scraper.js is restricted to small diffs —
// so every assumption the dashboard is allowed to make is established here:
//   * one entry per URL, since the same URL can be pushed twice in a run (fetched
//     empty on one pass, failed on a retry of a link to it from another page);
//   * a reason outside the known set falls back to fetch_error rather than
//     reaching the UI as an unlabelled chip;
//   * status is a positive number or null — never 0, which would render as a
//     plausible-looking HTTP code.
// A bare string is accepted too, so this can shape skippedUrls (LEO-019, strings)
// with an explicit reason when a caller wants the two lists merged.
function shapeFailedUrls(failedUrls = [], defaultReason = 'fetch_error') {
  const byUrl = new Map();
  for (const entry of Array.isArray(failedUrls) ? failedUrls : []) {
    const url = typeof entry === 'string' ? entry : entry?.url;
    if (!url || byUrl.has(url)) continue;
    const reason = REASONS.includes(entry?.reason) ? entry.reason : defaultReason;
    const raw = Number(typeof entry === 'string' ? NaN : entry?.status);
    byUrl.set(url, { url, reason, status: Number.isFinite(raw) && raw > 0 ? raw : null });
  }
  return [...byUrl.values()];
}

// Record the run's not-learned URLs on its snapshot, so "which pages did this
// scrape lose?" survives the run that produced it.
//
// Best-effort on purpose: a snapshot is null when there was nothing to archive
// (a first-ever scrape), and a failed write here must never fail a scrape that
// stored real chunks. Returns the shaped list either way, so the caller can put
// it in the summary whether or not it was persisted.
async function recordFailedUrls(snapshotId, failedUrls = []) {
  const shaped = shapeFailedUrls(failedUrls);
  if (!snapshotId || shaped.length === 0) return shaped;
  try {
    await ScrapeSnapshot.updateOne({ _id: snapshotId }, { failedUrls: shaped });
  } catch (err) {
    console.warn(`Could not record ${shaped.length} failed URL(s) on snapshot ${snapshotId}: ${err.message}`);
  }
  return shaped;
}

// Shape a crawl's raw robots.txt evidence for the summary and the snapshot (LEO-071).
//
// Same division of labour as shapeFailedUrls above: scrapeSite/rescrapeSite only
// COLLECT, because services/scraper.js is restricted to small diffs, so every
// assumption the dashboard is allowed to make is established here:
//   * one entry per URL — the same URL is pushed twice in a run when two pages
//     link to it and both batches reach the gate before either is marked visited;
//   * strings only, non-strings and blanks dropped, so the field stays writable
//     to a plain [String] on ScrapeSnapshot;
//   * order preserved, so the list reads in crawl order like affectedUrls does.
function shapeRobotsDisallowed(urls = []) {
  const seen = new Set();
  for (const entry of Array.isArray(urls) ? urls : []) {
    if (typeof entry !== 'string') continue;
    const url = entry.trim();
    if (url) seen.add(url);
  }
  return [...seen];
}

// Record what robots.txt would have excluded on the run's snapshot, and log the
// per-host summary.
//
// Best-effort for exactly the reasons recordFailedUrls is: a snapshot is null on
// a first-ever scrape (nothing to archive), and a failed write here must never
// fail a scrape that stored real chunks. Returns the shaped list either way so
// the caller can report it whether or not it was persisted.
async function recordRobotsDisallowed(snapshotId, urls = [], domain = '') {
  const shaped = shapeRobotsDisallowed(urls);
  summariseRobots(shaped, domain);
  if (!snapshotId || shaped.length === 0) return shaped;
  try {
    await ScrapeSnapshot.updateOne({ _id: snapshotId }, { robotsDisallowed: shaped });
  } catch (err) {
    console.warn(`Could not record ${shaped.length} robots-disallowed URL(s) on snapshot ${snapshotId}: ${err.message}`);
  }
  return shaped;
}

// Keys copied verbatim off a scrape_complete summary onto Entity.lastScrape, so
// a stored run renders through exactly the dashboard code a live one takes. The
// two loss lists are handled separately below (they are re-shaped and capped),
// and so is the Pass 2 tally (a nested object — see shapePuppeteer).
const SUMMARY_KEYS = ['mode', 'pagesScraped', 'pagesChanged', 'chunksStored', 'chunksUpdated', 'durationMs'];

// Shape a run's Pass 2 (Puppeteer) tally for storage on Entity.lastScrape (LEO-150).
//
// Same division of labour as the two shapers above: puppeteerNav only COLLECTS,
// and every assumption the dashboard is allowed to make is established here —
//   * the four counts are finite non-negative integers, so a junk value from an
//     older or newer collector stores as 0 rather than failing the schema cast;
//   * `failures` is a list of {url, reason} strings only, blanks dropped;
//   * a missing or non-object tally shapes to the ZEROED one, never to
//     undefined: the field is written on every run, so the previous run's tally
//     can never survive to read as this one's. pass2Stats() in the dashboard
//     returns null for attempted <= 0, so zeros render as nothing at all.
const ZERO_PASS2 = { attempted: 0, rendered: 0, salvaged: 0, failed: 0, failures: [] };
const wholeCount = (n) => {
  const v = Math.trunc(Number(n));
  return Number.isFinite(v) && v > 0 ? v : 0;
};
function shapePuppeteer(tally) {
  if (!tally || typeof tally !== 'object') return { ...ZERO_PASS2 };
  const failures = [];
  for (const entry of Array.isArray(tally.failures) ? tally.failures : []) {
    if (!entry || typeof entry !== 'object') continue;
    const url = typeof entry.url === 'string' ? entry.url.trim() : '';
    if (!url) continue;
    failures.push({ url, reason: typeof entry.reason === 'string' ? entry.reason : '' });
  }
  return {
    attempted: wholeCount(tally.attempted),
    rendered:  wholeCount(tally.rendered),
    salvaged:  wholeCount(tally.salvaged),
    failed:    wholeCount(tally.failed),
    failures,
  };
}

// A crawl can lose up to MAX_PAGES URLs, and GET /api/dashboard/entities returns
// every entity document in full — so the STORED lists are capped while the
// socket payload stays whole. An owner acts on the first screenful; the run's
// snapshot (when it has one) still holds the complete record.
const MAX_STORED_URLS = 200;

// Store the run's own summary on the Entity (LEO-115).
//
// Unconditional, and that is the entire point of the item: LEO-056's copies hang
// off the run's ScrapeSnapshot, and createSnapshot returns null whenever there
// was nothing to archive — a first-ever full scrape and a rescrape in which
// nothing changed both persisted nothing, which is exactly when an owner most
// wants to know what was missed. The snapshot writes above are unchanged; this
// is a second, always-written copy that a non-superadmin view can read.
//
// Every list is written even when empty, so a clean run clears the previous
// run's losses rather than leaving them to read as current.
//
// Best-effort for the same reason recordFailedUrls is: a failed write here must
// never fail a scrape that stored real chunks. Returns what was stored, or null.
async function recordLastScrape(domain, summary = {}) {
  const cap = (list, label) => {
    if (list.length <= MAX_STORED_URLS) return list;
    debug('light', `${domain}: ${label} capped at ${MAX_STORED_URLS} of ${list.length} for storage (source: this run's summary, which carried all of them)`);
    return list.slice(0, MAX_STORED_URLS);
  };

  const lastScrape = { at: new Date() };
  for (const key of SUMMARY_KEYS) {
    if (summary[key] !== undefined) lastScrape[key] = summary[key];
  }
  lastScrape.failedUrls = cap(shapeFailedUrls(summary.failedUrls), 'failedUrls');
  // skippedUrls (LEO-019) and robotsDisallowed (LEO-071) are both plain URL
  // lists, so they take the same string shaper.
  lastScrape.skippedUrls = cap(shapeRobotsDisallowed(summary.skippedUrls), 'skippedUrls');
  lastScrape.robotsDisallowed = cap(shapeRobotsDisallowed(summary.robotsDisallowed), 'robotsDisallowed');
  // The Pass 2 tally (LEO-150). Capped like the lists above — puppeteerNav stops
  // recording at 20 failures, so this never binds unless that cap is raised.
  lastScrape.puppeteer = shapePuppeteer(summary.puppeteer);
  lastScrape.puppeteer.failures = cap(lastScrape.puppeteer.failures, 'pass-2 render failures');

  const mode = lastScrape.mode || 'unknown';
  const pass2 = lastScrape.puppeteer;
  try {
    const updated = await Entity.findOneAndUpdate({ domain }, { lastScrape });
    if (!updated) {
      debug('light', `${domain}: no entity row — the ${mode} run's summary was not stored`);
      return null;
    }
    debug('light', `${domain}: stored the ${mode} run's summary on entity.lastScrape — ${lastScrape.failedUrls.length} not learned, ${lastScrape.skippedUrls.length} embed-skipped, ${lastScrape.robotsDisallowed.length} robots-disallowed (source: this run's scrape_complete summary)`);
    // Its own line at the light tier WHEN Pass 2 actually ran, because this is
    // the number an unattended refresh used to leave nowhere at all: a crawl
    // whose every render fell back to plain HTML is indistinguishable from a
    // clean one by page and chunk counts alone (LEO-150). A crawl that launched
    // no browser has nothing to report and drops to normal, so the light tier
    // stays one line per run on a server-rendered site.
    if (pass2.attempted > 0) {
      debug('light', `${domain}: Pass 2 — ${pass2.attempted} page(s) needed JS rendering, ${pass2.rendered} rendered${pass2.salvaged ? ` (${pass2.salvaged} salvaged)` : ''}, ${pass2.failed} fell back to plain HTML (source: this run's puppeteer tally, stored on entity.lastScrape.puppeteer)`);
    } else {
      debug('normal', `  ${domain}: Pass 2 stored as zeros — source: this run's puppeteer tally fired for no page, and writing it anyway stops the previous run's reading as this one's`);
    }
    debug('normal', `  ${domain}: keys ${Object.keys(lastScrape).join(', ')}`);
    for (const f of lastScrape.failedUrls) {
      debug('verbose', `  ${domain}: not learned ${f.url} — ${f.reason}${f.status ? ` (HTTP ${f.status})` : ''}`);
    }
    for (const f of pass2.failures) {
      debug('verbose', `  ${domain}: render failed ${f.url} — ${f.reason} (plain HTML used instead)`);
    }
    return lastScrape;
  } catch (err) {
    console.warn(`Could not store the ${mode} run's summary on ${domain}: ${err.message}`);
    return null;
  }
}

// Tally how many chunks each page URL contributed to (LEO-028).
//
// A group chunk (multi-URL chunking for thin pages) carries the GROUP url on
// `chunk.url` and lists its member pages in `sourceUrls`. Counting by
// `chunk.url` alone therefore writes `chunkCount: 0` back to every thin page
// folded into a group, and Page Explorer reports it as having produced
// nothing — exactly the failure multi-URL chunking exists to fix.
//
// Each URL is credited at most once per chunk: single-URL chunks have
// `sourceUrls: [url]`, so a naive sum would double-count them.
function tallyChunkCounts(chunks, into = {}) {
  for (const chunk of chunks) {
    for (const url of new Set([chunk.url, ...(chunk.sourceUrls || [])])) {
      if (!url) continue;
      into[url] = (into[url] || 0) + 1;
    }
  }
  return into;
}

function groupByUrl(chunks) {
  const byUrl = new Map();
  for (const chunk of chunks) {
    if (!byUrl.has(chunk.url)) byUrl.set(chunk.url, []);
    byUrl.get(chunk.url).push(chunk);
  }
  return byUrl;
}

// io is optional (LeoRefresh may run before any socket is attached, and tests pass none).
function emitPageSaved(io, domain, url) {
  try {
    io?.to?.(`domain:${domain}`)?.emit?.('scrape_page_saved', { url });
  } catch (_) {
    // A broadcast failure must never abort a persistence run.
  }
}

// Insert new chunks FIRST (no gap where the page has none), then delete the old
// ones, excluding the ids just written so the delete can never touch them.
// Preserved sources (manual, upload, owner_reply, unanswered_qa) are never deleted.
async function replaceChunksForUrl(domain, pageUrl, chunks) {
  if (chunks.length === 0) return 0;
  const inserted = await Chunk.insertMany(chunks.map(c => ({ ...c, domain })));
  const insertedIds = inserted.map(d => d._id);
  await Chunk.deleteMany({
    domain,
    url: pageUrl,
    source: { $nin: PRESERVED_SOURCES },
    _id: { $nin: insertedIds },
  });
  return inserted.length;
}

// Replace a GROUP url's chunks without touching a colliding page's own (LEO-163).
//
// Since LEO-137 made every stored URL canonical, a thin group's url can be
// byte-identical to a real page's: the group for thin top-level pages is the
// site root, and the site root is the home page; '/staff' is both the group for
// '/staff/*' and the listing page's own url. Where that page was REWRITTEN this
// run the loop below writes both sets in ONE call and the thin loop skips the
// url — so this is reached only for a page the run did not rewrite: one it left
// unchanged (absent from pageHashUpdates) or one whose embedding failed (in
// pageHashUpdates, but written nowhere — LEO-184). replaceChunksForUrl
// there deletes every chunk at the url except the group chunks it just inserted:
// the page's own chunks are destroyed while its contentHash is left alone, so
// the next rescrape reads the page as unchanged and never re-embeds it. '/' is
// not a high-priority path, so an unchanged home page is the normal case.
//
// The delete is therefore scoped to what a group write actually owns: a chunk at
// this url whose sourceUrls name some OTHER url. That is exactly what
// buildGroupChunks writes (its member pages), and what a page's own chunk never
// has — those carry sourceUrls: [url]. A chunk with no sourceUrls at all
// predates the field and is left alone: over-preserving leaves a stale chunk
// that the page's next write replaces, over-deleting destroys content that
// nothing puts back.
//
// Empty chunk list is a no-op for the same reason replaceChunksForUrl's is — see
// clearChunksForUrl: "the group produced nothing" is not "delete what is there".
async function replaceGroupChunksForUrl(domain, groupUrl, chunks) {
  if (chunks.length === 0) return 0;
  const inserted = await Chunk.insertMany(chunks.map(c => ({ ...c, domain })));
  const insertedIds = inserted.map(d => d._id);
  const stale = await Chunk.find(
    { domain, url: groupUrl, source: { $nin: PRESERVED_SOURCES }, _id: { $nin: insertedIds } },
    'sourceUrls'
  ).lean();
  const ownedByGroup = stale.filter(c => (c.sourceUrls || []).some(u => u !== groupUrl));
  if (ownedByGroup.length > 0) {
    await Chunk.deleteMany({ _id: { $in: ownedByGroup.map(c => c._id) } });
  }
  const kept = stale.length - ownedByGroup.length;
  if (kept > 0) {
    debug('light', `${domain}: ${groupUrl} — deleted ${ownedByGroup.length} stale group chunk(s), kept ${kept} no group write owns — source: their sourceUrls name no other url, so they belong to the page at the same canonical url`);
  } else {
    debug('normal', `${domain}: ${groupUrl} — deleted ${ownedByGroup.length} stale group chunk(s), nothing else stored at the url — source: sourceUrls naming a member page`);
  }
  return inserted.length;
}

// Delete a URL's scraped chunks without writing any back (LEO-138).
//
// A deliberately separate, opt-in function rather than dropping the
// `chunks.length === 0` early return above. replaceChunksForUrl is called for
// synthetic group URLs too, and a group that produced nothing this run may still
// have members whose own fetch merely came back empty — so "no chunks" is only
// SAFE to read as "delete what is there" where the caller has established that
// the page itself was fetched successfully. That judgement belongs at the call
// site, not inside the shared helper.
//
// Preserved sources (manual, upload, owner_reply, unanswered_qa) are never
// deleted, exactly as in replaceChunksForUrl.
async function clearChunksForUrl(domain, pageUrl) {
  const res = await Chunk.deleteMany({
    domain,
    url: pageUrl,
    source: { $nin: PRESERVED_SOURCES },
  });
  const deleted = res?.deletedCount || 0;
  if (deleted > 0) {
    debug('light', `${domain}: cleared ${deleted} chunk(s) at ${pageUrl} — source: the page was fetched successfully this run and produced none`);
  }
  return deleted;
}

// --- snapshot restore (LEO-173) ---------------------------------------------
//
// Restoring a snapshot rolls a page's chunks back to an earlier crawl, which
// makes the page row describing those chunks wrong the moment the insert lands.
// `contentHash` still holds the hash of the text the rolled-back crawl READ, so
// the next smart rescrape fetches the page, matches that hash and classifies it
// unchanged: the restored OLD chunks are never re-embedded and stay in Leo's
// knowledge base for as long as the live page itself does not change again. A
// restore meant to undo one bad crawl silently became permanent. `chunkCount`
// and `chromeStamp` described the rolled-back chunks too, so the KB page's
// per-page count and LEO-169's re-chunk trigger both read from stale state.
//
// Marking the page stale has to be a SENTINEL rather than a removal, because
// `contentHash` is `required: true` on the model. Any value hashContent() can
// never produce makes `storedHash !== hash` true on the next pass, and it is a
// sha256 hex digest — so a value carrying a ':' is outside its range for good.
// Naming the snapshot in it means a later "why did this page re-embed?" can be
// answered from the row itself.
const RESTORED_HASH_PREFIX = 'restored:';

function restoredHash(snapshotId) {
  return `${RESTORED_HASH_PREFIX}${snapshotId}`;
}

// Restore logging shares LAST_SCRAPE_LOG_LEVEL with the rest of this module (no
// new env var), but carries its own tag: a restore is a hand-driven event, and
// "why did this page never update" is read in the log weeks later.
function debugRestore(tier, message) {
  if (logTier() >= TIERS[tier]) console.log(`[Restore] ${message}`);
}

// A group chunk carries the GROUP url on `chunk.url` and its member pages in
// `sourceUrls` (multi-URL chunking for thin pages). The group url is a
// synthetic key — '/staff/' for '/staff/ann' and '/staff/bob' — and since
// LEO-137 made every stored URL canonical it can also be byte-identical to a
// real page's own url (LEO-163).
function isGroupChunk(chunk) {
  return (chunk.sourceUrls || []).some((u) => u && u !== chunk.url);
}

// The page rows one restored chunk describes.
//
// For a normal chunk that is its own url. For a GROUP chunk the restored text
// is the member pages' text, so the rows that describe it are the members in
// `sourceUrls` — and NOT the synthetic group key, which usually has no page row
// at all and, where LEO-163's collision puts a real page there, describes a
// page this restore did not roll back. The one case the key is included is the
// one where it earns it: it appears in its own `sourceUrls`, so the page at that
// url really was folded into the group, and it is credited exactly once.
function restoredPageUrls(chunk) {
  const urls = new Set((chunk.sourceUrls || []).filter(Boolean));
  if (!isGroupChunk(chunk)) urls.add(chunk.url);
  return urls;
}

// Pure: the per-URL ScrapedPage writes a restore of `chunks` implies.
//
// Returns bulkWrite ops — [] when there is nothing to write, and never an op
// with an empty filter, which would rewrite every page row in the collection.
// No upsert: a row the rolled-back crawl created, or that page retirement has
// since removed, is LEO-138's to put back, not a restore's.
//
// A group chunk's members are marked, not skipped (LEO-183). Skipping them left
// precisely the permanence bug LEO-173 fixed for normal pages: the restore
// re-inserts the older grouped text, every member page keeps the contentHash
// the rolled-back crawl wrote, the next smart rescrape matches that hash, never
// marks the group changed and never rebuilds it — so the rolled-back text stays
// in the corpus for as long as the member pages themselves do not change.
//
// `chunkCount` cannot be counted per url here, because a group chunk counts
// towards several: tallyChunkCounts (LEO-028) credits `chunk.url` plus every
// `sourceUrls` entry, which is exactly what the crawl path writes, so the
// restore writes what that same helper returns over the whole restored set.
// Its entry for a synthetic group key is simply never read.
function planRestorePageUpdates({ domain, snapshotId, chunks = [] }) {
  if (!domain || !snapshotId) return [];
  const valid = (chunks || []).filter((c) => c && c.url);
  // Null-prototype: a url is a key here, and `counts['toString']` off a plain
  // object literal is a function, not a count.
  const counts = tallyChunkCounts(valid, Object.create(null));
  const urls = new Set();
  for (const chunk of valid) {
    for (const url of restoredPageUrls(chunk)) urls.add(url);
  }
  return [...urls].map((url) => ({
    updateOne: {
      filter: { domain, url },
      update: {
        $set: {
          contentHash: restoredHash(snapshotId),
          chunkCount: counts[url] || 0,
          chromeStamp: '',
        },
      },
    },
  }));
}

// Pure: what the log needs to say about the group chunks in a restore — per
// group url, never a bare total, because "some group somewhere" is unreadable
// weeks later when the question is why one page never updated.
//
// `members` are the page rows that group marked. `keyIsMember` says whether the
// group url itself was one of them; where it is false the synthetic key got no
// op, which is the deliberate behaviour and the thing worth naming.
function summarizeRestoredGroups(chunks = []) {
  const groups = new Map();
  for (const chunk of chunks || []) {
    if (!chunk || !chunk.url || !isGroupChunk(chunk)) continue;
    const group = groups.get(chunk.url) || { members: new Set(), keyIsMember: false };
    for (const url of chunk.sourceUrls || []) {
      if (!url) continue;
      if (url === chunk.url) group.keyIsMember = true;
      else group.members.add(url);
    }
    groups.set(chunk.url, group);
  }
  return groups;
}

// Apply a snapshot's archived chunks over the live ones, then mark the pages
// they cover stale so the next rescrape re-reads them.
//
// Insert FIRST, then delete what the insert replaces excluding the ids just
// written — the order the crawl path takes (replaceChunksForUrl), for the
// reason it takes it. A delete-then-insert leaves the page carrying zero chunks
// for the duration, and an insertMany that throws in between leaves it carrying
// none at all, with the archive as the only surviving copy and no second chance
// to apply it.
async function restoreArchivedChunks({ domain, snapshotId, archived = [] }) {
  const urls = [...new Set((archived || []).map((c) => c && c.url).filter(Boolean))];
  if (!archived || archived.length === 0) {
    return { restored: 0, deleted: 0, urls, pagesMarked: 0, memberRowsMarked: 0, groupKeysUnmarked: 0 };
  }

  const inserted = await Chunk.insertMany(
    archived.map(({ _id, snapshotId: _snap, __v, createdAt, updatedAt, ...c }) => ({ ...c, domain }))
  );
  const insertedIds = inserted.map((d) => d._id);
  const del = await Chunk.deleteMany({
    domain,
    url: { $in: urls },
    source: { $nin: PRESERVED_SOURCES },
    _id: { $nin: insertedIds },
  });

  const ops = planRestorePageUpdates({ domain, snapshotId, chunks: archived });
  if (ops.length > 0) await ScrapedPage.bulkWrite(ops);

  const groups = summarizeRestoredGroups(archived);
  const memberUrls = new Set();
  for (const [groupUrl, group] of groups) {
    for (const url of group.members) memberUrls.add(url);
    if (group.keyIsMember) memberUrls.add(groupUrl);
  }
  const memberRowsMarked = ops.filter((o) => memberUrls.has(o.updateOne.filter.url)).length;
  const groupKeysUnmarked = [...groups.values()].filter((g) => !g.keyIsMember).length;

  debugRestore(
    'light',
    `${domain}: restored ${inserted.length} chunk(s) from snapshot ${snapshotId} across ${urls.length} url(s); ` +
    `marked ${ops.length} page row(s) stale (contentHash ${restoredHash(snapshotId)}, chunkCount re-tallied, chromeStamp cleared) ` +
    `so the next rescrape re-reads them — source: this restore replaced their chunks, so the stored hash described the crawl that was rolled back`
  );
  // Named per group url, not summed (LEO-183): a restore that put grouped text
  // back and left its member pages describing the rolled-back crawl made itself
  // permanent, and the only way to answer "why is /staff/ann still stale text?"
  // weeks later is a line that says /staff/ by name.
  for (const [groupUrl, group] of groups) {
    const keyNote = group.keyIsMember
      ? 'the group key is one of them — source: it appears in its own sourceUrls, so a real page row sits at it'
      : 'no op for the group key itself — source: it is a synthetic key absent from its own sourceUrls, so no page row describes it';
    debugRestore(
      'light',
      `${domain}: group ${groupUrl} — marked ${group.members.size + (group.keyIsMember ? 1 : 0)} member page row(s) stale, ${keyNote}`
    );
  }
  if (groups.size > 0) {
    debugRestore(
      'light',
      `${domain}: ${groups.size} group key(s) restored — ${memberRowsMarked} member page row(s) marked across them, ${groupKeysUnmarked} group key(s) marked nothing of their own — ` +
      `source: a group chunk's text is its member pages' text, so marking the members is what makes the next rescrape re-read them and rebuild the group`
    );
  }
  debugRestore('normal', `${domain}: deleted ${del?.deletedCount || 0} superseded chunk(s) AFTER the insert — source: insert-before-delete, ids just written excluded`);
  for (const op of ops) {
    debugRestore('verbose', `${domain}: ${op.updateOne.filter.url} — chunkCount ${op.updateOne.update.$set.chunkCount}, marked stale`);
  }

  return { restored: inserted.length, deleted: del?.deletedCount || 0, urls, pagesMarked: ops.length, memberRowsMarked, groupKeysUnmarked };
}

// Report which synthetic group keys the sweep-verdict pass stepped over, and
// whether stepping over them actually protected anything (LEO-159).
//
// Read-only, and best-effort: this is a log line, so a failure here must never
// abort a persistence run that has already written its chunks. The light tier
// fires only for a key that a REAL page row sits at — the case the pass used to
// corrupt — and names the finding that row kept, because "nothing happened" is
// only useful in the log if it says what would otherwise have been overwritten.
async function logGroupKeysSkipped(domain, groupKeysOnly) {
  if (groupKeysOnly.length === 0) return;
  let rows = [];
  try {
    rows = await ScrapedPage.find({ domain, url: { $in: groupKeysOnly } }, 'url scanRules').lean();
  } catch (err) {
    debug('normal', `${domain}: could not check for page rows at ${groupKeysOnly.length} group key(s) — source: ${err.message}`);
    return;
  }
  for (const row of rows) {
    const kept = (row.scanRules || []).length > 0 ? row.scanRules.join(', ') : 'no finding';
    debug('light', `${domain}: ${row.url} — kept its stored scan verdict (${kept}), the group filed at the same url did NOT overwrite it — source: a real page row sits at this group key and no chunk this run names the url in sourceUrls, so the page itself was never re-read`);
  }
  const bare = groupKeysOnly.length - rows.length;
  if (bare > 0) {
    debug('normal', `${domain}: skipped the scan verdict for ${bare} group key(s) with no page row — source: synthetic group urls, nothing to write to`);
  }
}

// Persist a rescrapeSite() result. Snapshot first (so a restore is always
// possible), then per-URL insert-before-delete for normal chunks and thin
// group chunks, then touch lastScrapedAt on the unchanged pages.
async function persistRescrapeResult({ domain, result, io = null }) {
  const embeddedChunks  = result.embeddedChunks  || [];
  const thinGroupChunks = result.thinGroupChunks || [];
  const thinGroupUrls   = result.thinGroupUrls   || [];
  const pageHashUpdates = result.pageHashUpdates || [];
  const changedUrls     = result.changedUrls     || [];
  const unchangedUrls   = result.unchangedUrls   || [];
  // URLs whose embedding failed this run (LEO-019). rescrapeSite still lists them
  // in pageHashUpdates carrying the NEW content hash — but their chunks were never
  // re-embedded. Writing the new hash here would mark the page "current" while its
  // stored chunks are stale, and the next rescrape would see the hash unchanged and
  // never retry — locking the stale content in permanently. Skip the hash bump for
  // these so the change is re-detected next run.
  const skippedUrls = new Set(result.skippedUrls || []);
  // URLs that never produced text this run (LEO-056) — collected raw by the crawl,
  // shaped here, and reported in the summary beside skippedUrls.
  const failedUrls = shapeFailedUrls(result.failedUrls);
  // URLs robots.txt disallowed this run (LEO-071). Recorded whether or not they
  // were skipped — with crawlSettings.honorRobots off they WERE fetched, which is
  // the whole point of shipping the evidence before the enforcement.
  const robotsDisallowed = shapeRobotsDisallowed(result.robotsDisallowed);

  // URLs whose page fetch produced nothing this run (LEO-056/LEO-138). A page in
  // here keeps whatever it already had: "the fetch failed" and "the page is now
  // empty" must never be persisted the same way.
  const failedUrlSet = new Set(failedUrls.map((f) => f.url));

  // Before ANY read or write below (LEO-164). Every match in this function is an
  // exact { domain, url }, and the URLs in `result` are canonical since LEO-137 —
  // so a row written under an older spelling is invisible to all of them: the
  // upsert mints a duplicate beside it, the unchangedUrls updateMany misses it,
  // and the snapshot archives the wrong rows. Renaming the stored spellings to
  // the one THIS crawl used makes every match below hit the row it means.
  await collapseStoredSpellings(domain, result.canonOrigin);

  const hasNormalChanges = embeddedChunks.length > 0;
  const hasThinChanges   = thinGroupChunks.length > 0;
  // The loop below OWNS pageHashUpdates (LEO-162). It is the only writer of a
  // changed page's contentHash, and since LEO-138 the only place a page that went
  // empty has its stale chunks cleared. Gating it on the two chunk sets was a
  // proxy for "is there work to do", and that proxy is wrong in exactly the case
  // the clear exists for: a rescrape whose ONLY change is a page that now yields
  // zero chunks has nothing in EITHER set, so the whole loop was skipped and the
  // page kept its stale chunks AND its old contentHash. The next run then saw no
  // change at all, so it did not even list the page — and the state recurred for
  // good. Ask pageHashUpdates itself whether the loop has anything to write.
  const hasPageUpdates   = pageHashUpdates.length > 0;
  let snapshot = null;

  // Dead-page retirement (LEO-138), decided BEFORE anything is written: the rows
  // are read while they still carry the previous run's miss counters, and the
  // URLs it wants to retire go into the snapshot below so the chunks it deletes
  // are archived with the rest of the run's losses.
  const storedPages = await ScrapedPage.find({ domain }, 'url missedCrawls').lean();
  const retirement = planRetirement({ storedPages, result, domain });
  const retiredUrls = retirement.retire.map((r) => r.url);

  // Hoisted out of the change block below: a rescrape in which nothing changed
  // can still retire a page the site has deleted, and that deletion needs a
  // restore path exactly as much as a content change does.
  if (hasNormalChanges || hasThinChanges || hasPageUpdates || retiredUrls.length > 0) {
    // Snapshot first — before any mutations so a restore is always possible.
    // The pageHashUpdates URLs are in the list for the same reason the retired
    // ones are (LEO-162): the loop below can CLEAR a page's chunks, and a page
    // that went thin is named nowhere else in the result — changedUrls is the
    // non-thin set, and the group chunk its text moved into is filed under the
    // group URL — so without them the one deletion of the run would be the one
    // deletion with no restore path. Deduped: a normal changed page is in both
    // lists, and since LEO-137 a group URL can equal a page URL.
    snapshot = await createSnapshot(domain, 'rescrape', [
      ...new Set([...changedUrls, ...thinGroupUrls, ...pageHashUpdates.map((p) => p.url), ...retiredUrls]),
    ]);
    await recordFailedUrls(snapshot?._id, failedUrls);
  }

  if (hasNormalChanges || hasThinChanges || hasPageUpdates) {
    // Counted across BOTH chunk sets so a thin page folded into a group chunk is
    // credited on its own ScrapedPage row rather than written back as zero.
    const chunkCountByUrl = tallyChunkCounts([...embeddedChunks, ...thinGroupChunks]);

    // Report-only LeoScan sweep (LEO-060). Rule names only, computed from the
    // chunks that are about to be written and recorded beside them — it never
    // decides whether a chunk is written, so the persistence below is identical
    // whether or not anything tripped.
    const scanRulesByUrl = mergeSweep({}, sweepChunks([...embeddedChunks, ...thinGroupChunks]));
    logSweep(domain, scanRulesByUrl, embeddedChunks.length + thinGroupChunks.length);

    const normalByUrl = groupByUrl(embeddedChunks);
    // A group chunk is keyed by its GROUP url, and since LEO-137 made every stored
    // URL canonical that url can be IDENTICAL to a normal page's: the group for
    // thin top-level pages is the site root, and the site root is the home page.
    // Both sets must therefore reach replaceChunksForUrl in ONE call — it deletes
    // everything at that url except the ids it just inserted, so two calls meant
    // the second silently deleted what the first had written. Pre-LEO-137 this
    // could already happen whenever a listing page was queued with its trailing
    // slash ('/staff/' as both a page and a group); it was just rarer.
    // That one-call rule covers only a colliding page this run REWROTE. One it
    // left unchanged never enters this loop, and one whose embedding failed
    // enters it but writes nothing (LEO-184); both take the thin loop's scoped
    // delete instead — see replaceGroupChunksForUrl.
    const thinByUrl = groupByUrl(thinGroupChunks);
    const chunksForUrl = (u) => [...(normalByUrl.get(u) || []), ...(thinByUrl.get(u) || [])];
    // Every URL the loop below actually WRITES — which is not every URL in
    // pageHashUpdates (LEO-184). A URL in skippedUrls takes the `continue` just
    // below and writes nothing at all: no chunks, no hash, no scanRules. Both
    // readers of this set ask the same question — "did the loop already write
    // this url?" — and for an embed-skipped one the honest answer is no, so it
    // is excluded here rather than at each reader. The sweep-verdict pass
    // further down covers the pages this run looked at that the loop never
    // reaches; a skipped page joins it only when some chunk written this run
    // credits it, which happens exactly when it is a thin member of a group
    // that DID embed — in which case the verdict is computed from the chunk
    // that now holds its text, not from chunks that were never written.
    const hashUpdateUrls = new Set(
      pageHashUpdates.filter((p) => !skippedUrls.has(p.url)).map((p) => p.url)
    );
    for (const { url: pageUrl, hash, priority, usedPuppeteer, hasVariants, contentChanged, chromeStamp } of pageHashUpdates) {
      // Embedding failed for this page — leave its old chunks AND its old contentHash
      // intact so the next rescrape retries. Only bump lastScrapedAt to record we looked.
      if (skippedUrls.has(pageUrl)) {
        await ScrapedPage.updateOne({ domain, url: pageUrl }, { lastScrapedAt: new Date() });
        emitPageSaved(io, domain, pageUrl);
        continue;
      }

      // A page that fetched fine and produced NOTHING this run (LEO-138): it went
      // thin, so its content now lives in a group chunk filed under the group
      // URL, or its paragraphs all deduped away against another changed page.
      // Either way its old chunks are no longer what the page says, and
      // replaceChunksForUrl returns early on an empty list — so they used to
      // survive, and a thin page's text was in the corpus twice. Excluded: a
      // page in failedUrls, whose fetch is why it produced nothing.
      const chunks = chunksForUrl(pageUrl);
      if (chunks.length === 0 && !failedUrlSet.has(pageUrl)) {
        await clearChunksForUrl(domain, pageUrl);
      } else {
        await replaceChunksForUrl(domain, pageUrl, chunks);
      }

      const update = {
        contentHash: hash,
        priority,
        usedPuppeteer: !!usedPuppeteer,
        lastScrapedAt: new Date(),
        chunkCount: chunkCountByUrl[pageUrl] || 0,
        // Always written, including as [] — a page that stops tripping clears itself.
        scanRules: scanRulesByUrl[pageUrl] || [],
      };
      // rescrapeSite does not report hasVariants on pageHashUpdates. Writing
      // `!!undefined` would clear the flag on every rescrape of a variant page,
      // so only write it when the caller actually supplied a value.
      if (hasVariants !== undefined) update.hasVariants = !!hasVariants;
      // The chrome these chunks were just built against (LEO-169). Same guard:
      // a caller that reports no stamp leaves the stored one alone rather than
      // blanking it, which would re-chunk the page again on the next crawl.
      // Reached only below the skippedUrls `continue` above — a page whose
      // embedding failed keeps its old stamp with its old hash and chunks, so
      // the next crawl retries it.
      if (chromeStamp !== undefined) update.chromeStamp = chromeStamp;
      if (contentChanged) update.lastChangedAt = new Date();

      await ScrapedPage.findOneAndUpdate({ domain, url: pageUrl }, update, { upsert: true });
      emitPageSaved(io, domain, pageUrl);
    }

    // Thin group chunks: same insert-before-delete pattern, keyed by group URL
    if (hasThinChanges) {
      for (const groupUrl of thinGroupUrls) {
        // Case 1 — the page loop REWROTE a page at this url: it found both sets
        // through chunksForUrl and passed them to replaceChunksForUrl in one
        // call, so the group chunks are already stored. Writing them again here
        // would delete the page's own chunks, because that helper keeps only the
        // ids it just inserted. Skip.
        if (hashUpdateUrls.has(groupUrl)) {
          debug('normal', `${domain}: ${groupUrl} group chunks written with the page's own — source: canonical group URL equals a page URL this run rewrote`);
          continue;
        }
        // Case 2 — the page loop wrote nothing at this url, in either of two
        // ways, and both need the scoped delete of LEO-163:
        //   (a) a group url equal to an UNCHANGED page's url, absent from
        //       pageHashUpdates altogether — the full replace used to delete
        //       that page's chunks while leaving its contentHash, so the next
        //       rescrape read it as unchanged and never re-embedded it;
        //   (b) a group url equal to an embed-skipped page's url (LEO-184),
        //       present in pageHashUpdates but written nowhere.
        // (b) used to take the `continue` above as well, on the claim that the
        // next rescrape retries the whole URL. It does not. Only the colliding
        // page's own hash is held back; the group's member thin pages have their
        // own pageHashUpdates entries, are not in skippedUrls, so the loop above
        // wrote their NEW hashes and — they produce no individual chunks —
        // cleared their old ones. The members' text left the corpus and the next
        // smart rescrape read them as unchanged, so the group was never rebuilt.
        // The scoped delete is what makes writing it here safe: it removes only
        // chunks whose sourceUrls name some OTHER url, so the skipped page's own
        // chunks stay exactly where that `continue` meant to leave them.
        if (skippedUrls.has(groupUrl)) {
          debug(
            'light',
            `${domain}: ${groupUrl} — writing ${(thinByUrl.get(groupUrl) || []).length} group chunk(s) at the url of a page whose OWN embedding failed this run — ` +
            `source: the url is in skippedUrls, so the page loop wrote nothing for it; before LEO-184 this write was skipped as "already written" and the group's text was dropped. ` +
            `The page's own chunks and contentHash are left untouched by the scoped delete.`
          );
        }
        await replaceGroupChunksForUrl(domain, groupUrl, thinByUrl.get(groupUrl) || []);
        emitPageSaved(io, domain, groupUrl);
      }
    }

    // The sweep's verdict for every page it LOOKED at, not only the changed ones (LEO-116).
    //
    // sweepChunks credits a group chunk to every URL in its sourceUrls, so a thin
    // page folded into a group is flagged — but a thin page only reaches
    // pageHashUpdates when its OWN text changed. A group rebuilt because a
    // SIBLING changed therefore computed a finding for every unchanged member and
    // threw it away: those URLs take the unchangedUrls updateMany below, which
    // writes lastScrapedAt and nothing else, so the row kept whatever it already
    // had — nothing, for any page last crawled before LEO-060 — and no chip
    // appeared in Page Explorer until a full or forced scrape. The full-scrape
    // path never had the gap: its final bulkWrite writes scanRules for every page.
    //
    // The pages this run looked at are the keys of chunkCountByUrl:
    // tallyChunkCounts credits chunk.url plus every sourceUrls entry, which is the
    // same rule urlsFor() applies inside the sweep, so the two sets agree by
    // construction. A page that contributed no chunk this run was NOT looked at —
    // its content was never re-read, so the rules already on its row are still the
    // truth and blanking them would drop a live finding.
    //
    // No upsert: a synthetic group URL need not have a ScrapedPage row at all, and
    // recording a finding must never mint one.
    //
    // But the group KEY itself is not a page this run read (LEO-159), and the
    // no-upsert guard stopped the pass MINTING a row, never hitting one that
    // already exists. getGroupUrl() maps '/staff/ann' → '/staff/' and any
    // root-level thin page → '/', both of which are ordinary crawlable pages; and
    // tallyChunkCounts credits chunk.url, so the group url always lands in
    // chunkCountByUrl. Where a real row sits at that url and this run left the
    // page alone — unchanged, therefore absent from pageHashUpdates — the pass
    // wrote the GROUP's verdict onto it: a group that tripped nothing blanked a
    // live finding on a page whose content was never re-read, and symmetrically a
    // secret in a member card was attributed to the listing page. The sentence
    // above ("contributed no chunk ⇒ not looked at") is sound for a page url and
    // simply does not hold for a group key.
    //
    // Excluded by CONTRIBUTION, not by name: the root is its own group
    // (getGroupUrl('/') === '/'), so a thin home page is a genuine member of the
    // root group and its text WAS re-read this run. Any group url that some chunk
    // names in sourceUrls is therefore a contributing page and keeps its verdict;
    // one that appears only as a group's chunk.url does not. Members are still
    // credited through sourceUrls exactly as before, so nothing is lost by
    // dropping the key — a thin page's own row is the only row it has.
    const contributedUrls = new Set(
      [...embeddedChunks, ...thinGroupChunks].flatMap((c) =>
        (c.sourceUrls || []).length > 0 ? c.sourceUrls : [c.url]
      ).filter(Boolean)
    );
    const groupKeysOnly = [...thinByUrl.keys()].filter((u) => !contributedUrls.has(u));
    const groupKeySet = new Set(groupKeysOnly);
    const sweptUrls = Object.keys(chunkCountByUrl)
      .filter((u) => !hashUpdateUrls.has(u) && !groupKeySet.has(u));
    await logGroupKeysSkipped(domain, groupKeysOnly);
    const sweptFlagged = sweptUrls.filter((u) => (scanRulesByUrl[u] || []).length > 0);
    const sweptCleared = sweptUrls.filter((u) => (scanRulesByUrl[u] || []).length === 0);

    for (const url of sweptFlagged) {
      await ScrapedPage.updateOne({ domain, url }, { scanRules: scanRulesByUrl[url] });
    }
    if (sweptCleared.length > 0) {
      // Written as [] on purpose — a page that stops tripping clears itself.
      await ScrapedPage.updateMany({ domain, url: { $in: sweptCleared } }, { scanRules: [] });
    }

    if (sweptFlagged.length > 0) {
      debug('light', `${domain}: scan verdict written to ${sweptUrls.length} page row(s) outside pageHashUpdates, ${sweptFlagged.length} of them flagged — source: this run's group chunks, whose sourceUrls credit members whose own text did not change`);
      for (const url of sweptFlagged) debug('verbose', `  ${domain}: ${url} — ${scanRulesByUrl[url].join(', ')}`);
    } else if (sweptUrls.length > 0) {
      debug('normal', `${domain}: cleared the scan verdict on ${sweptCleared.length} page row(s) outside pageHashUpdates — source: this run's group chunks, which tripped nothing`);
    }
  }

  // LEO-141 — the site's repeated blocks, kept as a 'Site-wide info' chunk at a
  // synthetic url (origin + '/#site-wide') no page crawl ever owns, so the
  // insert-before-delete below can never collide with the home page's chunks.
  // LEO-167 files a second chunk — the hours table inside those blocks — at the
  // same url, so this replaces the whole SET rather than one chunk.
  // Replaced only when the set's text actually changed: a rescrape rebuilds it
  // every run, and rewriting identical chunks would churn the corpus for nothing.
  const siteWideChunks = result.siteWideChunks || [];
  if (siteWideChunks.length > 0) {
    const swUrl = siteWideChunks[0].url;
    const stored = await Chunk.find({ domain, url: swUrl, source: { $nin: PRESERVED_SOURCES } }, 'content').lean();
    // Compared as a SET: Chunk.find has no ordering guarantee, and the only
    // question here is whether this crawl's text differs from what is stored.
    const sorted = (list) => list.map((c) => c.content).sort().join('\n\u0000\n');
    if (sorted(stored) !== sorted(siteWideChunks)) {
      await replaceChunksForUrl(domain, swUrl, siteWideChunks);
      debug('light', `${domain}: site-wide chunk set ${stored.length > 0 ? 'updated' : 'created'} — source: ${siteWideChunks.length} chunk(s) (${siteWideChunks.map((c) => c.label).join(', ')}) built from blocks repeated across the crawl`);
    } else {
      debug('normal', `${domain}: site-wide chunk set unchanged — source: the same ${stored.length} chunk(s) already stored at ${swUrl}`);
    }
  }

  // LEO-141 — the fingerprints the NEXT crawl strips, and the Pass-1 selector
  // cache. Written on every rescrape, including one where nothing changed: the
  // tally is over every page the crawl read, not only the changed ones.
  // LEO-178 — except the fingerprints of a crawl that formed no verdict, which
  // chromeUpdate holds; this call site stays unconditional and the page count is
  // still written, so the held cache is visible rather than silent.
  const chromeSet = chromeUpdate(result);
  if (Object.keys(chromeSet).length > 0) {
    await Entity.updateOne({ domain }, { $set: chromeSet });
    if (result.siteChrome && !('siteChrome.fingerprints' in chromeSet)) {
      debug('light', `${domain}: site-chrome fingerprints HELD, page count written — source: this crawl read ${result.siteChrome.pageCount ?? 0} page(s), under the ${MIN_SITE_PAGES}-page floor, so it learned nothing that could overwrite the stored set`);
    } else {
      debug('light', `${domain}: site-chrome cache written — source: ${(result.siteChrome?.fingerprints || []).length} fingerprint(s) over ${result.siteChrome?.pageCount || 0} page(s) this crawl`);
    }
  }

  // Outside the block above on purpose: a rescrape where nothing changed takes no
  // snapshot, and the robots summary for the hosts it crawled is still worth logging.
  await recordRobotsDisallowed(snapshot?._id, robotsDisallowed, domain);

  if (unchangedUrls.length > 0) {
    await ScrapedPage.updateMany(
      { domain, url: { $in: unchangedUrls } },
      { lastScrapedAt: new Date() }
    );
  }

  // Last, and after the snapshot above archived what it deletes (LEO-138).
  const retired = await applyRetirement(domain, retirement);

  const out = {
    snapshotId: snapshot ? snapshot._id : null,
    pagesChanged: changedUrls.length + thinGroupUrls.length,
    pagesUnchanged: unchangedUrls.length,
    chunksUpdated: embeddedChunks.length + thinGroupChunks.length,
    failedUrls,
    robotsDisallowed,
    // Added, never replacing a field: the dashboard's existing reads are untouched.
    pagesRetired: retired.pages,
    chunksRetired: retired.chunks,
    retireSkipped: retired.skipped,
  };

  // Outside every branch above, unconditionally (LEO-115): a rescrape in which
  // nothing changed takes no snapshot, and its loss lists are exactly the ones
  // that used to be dropped. Shared with LeoRefresh, so a 3am refresh records
  // its summary the same way a manual rescrape does.
  await recordLastScrape(domain, {
    mode: 'rescrape',
    pagesChanged: out.pagesChanged,
    chunksUpdated: out.chunksUpdated,
    skippedUrls: [...skippedUrls],
    failedUrls,
    robotsDisallowed,
    // The crawl's Pass 2 tally (LEO-150). Taken from the result rather than
    // rebuilt, so the stored copy is the same object both scrape_complete
    // payloads carry — and taken HERE, in the shared path, so the nightly
    // refresh records it without LeoRefresh having to remember to.
    puppeteer: result.puppeteer || null,
    durationMs: result.durationMs,
  });

  return out;
}

module.exports = {
  createSnapshot,
  persistRescrapeResult,
  replaceChunksForUrl,
  replaceGroupChunksForUrl,
  clearChunksForUrl,
  planRestorePageUpdates,
  restoreArchivedChunks,
  restoredHash,
  RESTORED_HASH_PREFIX,
  tallyChunkCounts,
  shapeFailedUrls,
  recordFailedUrls,
  shapeRobotsDisallowed,
  recordRobotsDisallowed,
  shapePuppeteer,
  recordLastScrape,
  MAX_SNAPSHOTS_PER_DOMAIN,
  MAX_STORED_URLS,
};
