// One page key, and one stored spelling per page (LEO-164).
//
// LEO-137 made every URL rescrapeSite stores canonical. The three copies of
// "hostname + pathname" it left behind — urlKey in scraper.js, pageKey in
// pageRetire.js, docKey in linkedDocs.js — normalised neither the www/bare pair
// nor the trailing slash, so for an entity whose rows predate LEO-137:
//
//   - every storedHashMap lookup missed, the whole site read as changed, and it
//     was re-embedded under the new spelling (the first half, below)
//   - scrapePersist's exact { domain, url } matches missed the old row, so the
//     upsert minted a duplicate beside it and unchangedUrls never bumped its
//     lastScrapedAt — which made it permanently stale, so permanently rewritten
//     (the second half, driven through the REAL persistRescrapeResult)
//
// Run: `yarn test` (node --test).

const test = require('node:test');
const assert = require('node:assert/strict');

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

process.env.URL_COLLAPSE_LOG_LEVEL = 'off';
process.env.COLLAPSE_LOG_LEVEL = 'off';
process.env.CANONICAL_URL_LOG_LEVEL = 'off';
process.env.LAST_SCRAPE_LOG_LEVEL = 'off';
process.env.PAGE_RETIRE_LOG_LEVEL = 'off';

const Chunk = require('../src/models/Chunk');
const Entity = require('../src/models/Entity');
const ScrapedPage = require('../src/models/ScrapedPage');
const ScrapeSnapshot = require('../src/models/ScrapeSnapshot');
const ArchivedChunk = require('../src/models/ArchivedChunk');

const { urlKey } = require('../src/services/canonicalUrl');
const { collapseStoredSpellings, offCanonical } = require('../src/services/urlCollapse');
const { persistRescrapeResult } = require('../src/services/scrapePersist');

const DOMAIN = 'spelling.leo-nightly.test';
const ORIGIN = `https://www.${DOMAIN}`;
// What a row written before LEO-137 looks like, and what the crawl now reads.
const OLD = `https://${DOMAIN}/about/`;
const NEW = `${ORIGIN}/about`;

const EMB = [0.1, 0.2];
const chunk = (url, content, source = 'scraped', extra = {}) =>
  ({ domain: DOMAIN, url, content, embedding: EMB, source, ...extra });

// ── The key itself ────────────────────────────────────────────────────────

test('urlKey collapses the four spellings of one page to one key', () => {
  const key = urlKey(`https://www.${DOMAIN}/about`);
  for (const spelling of [
    `http://${DOMAIN}/about`,
    `https://${DOMAIN}/about`,
    `https://${DOMAIN}/about/`,
    `https://www.${DOMAIN}/about/`,
    `https://WWW.${DOMAIN.toUpperCase()}/about`,
    `https://www.${DOMAIN}/about#staff`,
  ]) {
    assert.equal(urlKey(spelling), key, spelling);
  }
});

test('urlKey keeps genuinely different pages apart', () => {
  const keys = [
    `https://${DOMAIN}/about`,
    `https://${DOMAIN}/about/staff`,
    `https://shop.${DOMAIN}/about`,
  ].map(urlKey);
  assert.equal(new Set(keys).size, 3);
});

test('urlKey still ignores query parameters — its original purpose', () => {
  assert.equal(urlKey(`https://${DOMAIN}/p?category_id=7`), urlKey(`https://${DOMAIN}/p`));
});

test('urlKey keeps the root path, and never returns undefined', () => {
  assert.equal(urlKey(`https://${DOMAIN}`), urlKey(`https://www.${DOMAIN}/`));
  assert.equal(urlKey('not a url'), 'not a url');
  assert.equal(urlKey(undefined), '');
  assert.equal(urlKey(null), '');
});

test('pageRetire and linkedDocs key on the SAME function, not a copy', () => {
  // The three copies drifting apart is what LEO-164 was: a hash keyed one way
  // and looked up another. Asserted as an alias so re-introducing a local copy
  // fails here rather than on some entity's next LeoRefresh.
  const retire = require('fs').readFileSync(require.resolve('../src/services/pageRetire'), 'utf8');
  const docs   = require('fs').readFileSync(require.resolve('../src/services/linkedDocs'), 'utf8');
  assert.match(retire, /const pageKey = urlKey;/);
  assert.match(docs, /const docKey = urlKey;/);
});

// ── The stored spelling ───────────────────────────────────────────────────

let mongod;

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

test.after(async () => {
  await Promise.all([
    Chunk.deleteMany({ domain: DOMAIN }),
    Entity.deleteMany({ domain: DOMAIN }),
    ScrapedPage.deleteMany({ domain: DOMAIN }),
    ScrapeSnapshot.deleteMany({ domain: DOMAIN }),
    ArchivedChunk.deleteMany({ domain: DOMAIN }),
  ]);
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

test.beforeEach(async () => {
  await Promise.all([
    Chunk.deleteMany({ domain: DOMAIN }),
    Entity.deleteMany({ domain: DOMAIN }),
    ScrapedPage.deleteMany({ domain: DOMAIN }),
    ScrapeSnapshot.deleteMany({ domain: DOMAIN }),
    ArchivedChunk.deleteMany({ domain: DOMAIN }),
  ]);
  await Entity.create({ domain: DOMAIN, name: 'Spelling' });
});

async function seedPreLeo137() {
  await ScrapedPage.create({ domain: DOMAIN, url: OLD, contentHash: 'h1', chunkCount: 1, lastScrapedAt: new Date('2026-01-01') });
  await Chunk.insertMany([chunk(OLD, `[Source: ${OLD}]\nAbout us.`)]);
}

test('offCanonical names the stored spellings that differ from the crawl\'s', async () => {
  await seedPreLeo137();
  const bad = await offCanonical(DOMAIN, ORIGIN);
  assert.deepEqual(bad.pages, [OLD]);
  assert.deepEqual(bad.chunks, [OLD]);
});

test('an unchanged page under an old spelling is renamed, not duplicated', async () => {
  await seedPreLeo137();
  // The shape rescrapeSite now produces: the page's hash MATCHED (urlKey found
  // it), so the page is unchanged and nothing was re-embedded.
  await persistRescrapeResult({
    domain: DOMAIN,
    result: { canonOrigin: ORIGIN, unchangedUrls: [NEW], durationMs: 1 },
  });

  const rows = await ScrapedPage.find({ domain: DOMAIN }).lean();
  assert.equal(rows.length, 1, 'no second row at the canonical spelling');
  assert.equal(rows[0].url, NEW);
  assert.equal(rows[0].contentHash, 'h1', 'the hash is still valid — nothing was re-embedded');
  assert.ok(new Date(rows[0].lastScrapedAt) > new Date('2026-06-01'), 'lastScrapedAt bumped, so the page is not permanently stale');

  const chunks = await Chunk.find({ domain: DOMAIN }).lean();
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].url, NEW);
  assert.match(chunks[0].content, new RegExp(`\\[Source: ${NEW}\\]`), 'the cited URL is canonical too');
});

test('a CHANGED page under an old spelling leaves no orphan row or chunk', async () => {
  await seedPreLeo137();
  await persistRescrapeResult({
    domain: DOMAIN,
    result: {
      canonOrigin: ORIGIN,
      embeddedChunks: [chunk(NEW, `[Source: ${NEW}]\nAbout us, rewritten.`)],
      changedUrls: [NEW],
      pageHashUpdates: [{ url: NEW, hash: 'h2', priority: 'normal', usedPuppeteer: false, contentChanged: true }],
      durationMs: 1,
    },
  });

  const rows = await ScrapedPage.find({ domain: DOMAIN }).lean();
  assert.equal(rows.length, 1, 'the upsert hit the renamed row instead of minting a duplicate');
  assert.equal(rows[0].url, NEW);
  assert.equal(rows[0].contentHash, 'h2');

  const chunks = await Chunk.find({ domain: DOMAIN }).lean();
  assert.equal(chunks.length, 1, 'the old spelling\'s chunk was replaced, not left beside the new one');
  assert.match(chunks[0].content, /rewritten/);
});

test('the old spelling\'s chunks are archived, so the rename is restorable', async () => {
  await seedPreLeo137();
  await persistRescrapeResult({
    domain: DOMAIN,
    result: {
      canonOrigin: ORIGIN,
      embeddedChunks: [chunk(NEW, 'new body')],
      changedUrls: [NEW],
      pageHashUpdates: [{ url: NEW, hash: 'h2', priority: 'normal', contentChanged: true }],
      durationMs: 1,
    },
  });
  const archived = await ArchivedChunk.find({ domain: DOMAIN }).lean();
  assert.equal(archived.length, 1, 'the snapshot saw the renamed chunk at the URL it archives by');
  assert.match(archived[0].content, /About us\./);
});

test('an owner-added chunk under an old spelling is renamed, never deleted', async () => {
  await ScrapedPage.create({ domain: DOMAIN, url: OLD, contentHash: 'h1' });
  await Chunk.insertMany([
    chunk(OLD, 'identical text', 'scraped'),
    chunk(OLD, 'identical text', 'manual'),
  ]);
  await collapseStoredSpellings(DOMAIN, ORIGIN);
  const kept = await Chunk.find({ domain: DOMAIN }).lean();
  assert.equal(kept.length, 2, 'the duplicate is the owner\'s own content and survives');
  assert.deepEqual([...new Set(kept.map((c) => c.url))], [NEW]);
});

test('an already-canonical domain is a no-op, and writes nothing', async () => {
  await ScrapedPage.create({ domain: DOMAIN, url: NEW, contentHash: 'h1' });
  await Chunk.insertMany([chunk(NEW, 'body')]);
  const before = await ScrapedPage.findOne({ domain: DOMAIN }).lean();
  const out = await collapseStoredSpellings(DOMAIN, ORIGIN);
  assert.deepEqual(out, { ran: false, reason: 'already-canonical' });
  const after = await ScrapedPage.findOne({ domain: DOMAIN }).lean();
  assert.equal(String(after._id), String(before._id));
  assert.deepEqual(after.updatedAt, before.updatedAt, 'the row was not rewritten');
});

test('a crawl that reported no canonical origin is skipped, not guessed at', async () => {
  await seedPreLeo137();
  assert.deepEqual(await collapseStoredSpellings(DOMAIN, null), { ran: false, reason: 'no-origin' });
  const rows = await ScrapedPage.find({ domain: DOMAIN }).lean();
  assert.equal(rows[0].url, OLD, 'left exactly as it was');
});

test('SCRAPE_URL_COLLAPSE=off skips the pass', async () => {
  await seedPreLeo137();
  process.env.SCRAPE_URL_COLLAPSE = 'off';
  try {
    assert.deepEqual(await collapseStoredSpellings(DOMAIN, ORIGIN), { ran: false, reason: 'disabled' });
  } finally {
    delete process.env.SCRAPE_URL_COLLAPSE;
  }
  const rows = await ScrapedPage.find({ domain: DOMAIN }).lean();
  assert.equal(rows[0].url, OLD);
});
