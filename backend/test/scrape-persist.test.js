// Shared rescrape persistence (LEO-027).
//
// Drives the REAL persistRescrapeResult against an in-memory MongoDB with a
// hand-built rescrapeSite() result — no network, no puppeteer, no embeddings.
// This is the code path BOTH routes/scrape.js and services/leoRefresh.js now
// take, so the assertions here cover the nightly job as well as the route.
//
// Run: `yarn test` (node --test).

const test = require('node:test');
const assert = require('node:assert/strict');

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const Chunk = require('../src/models/Chunk');
const Entity = require('../src/models/Entity');
const ScrapedPage = require('../src/models/ScrapedPage');
const ScrapeSnapshot = require('../src/models/ScrapeSnapshot');
const ArchivedChunk = require('../src/models/ArchivedChunk');
const { persistRescrapeResult } = require('../src/services/scrapePersist');
const { createChromeTracker, fingerprint, MIN_SITE_PAGES } = require('../src/services/boilerplate');

const DOMAIN = 'scratch.leo-nightly.test';
const PAGE = `https://${DOMAIN}/about`;
const GROUP = `https://${DOMAIN}/staff/`;
const UNCHANGED = `https://${DOMAIN}/contact`;

const EMB = [0.1, 0.2];
const chunk = (url, content, source = 'scraped', extra = {}) =>
  ({ domain: DOMAIN, url, content, embedding: EMB, source, ...extra });

let mongod;

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

test.after(async () => {
  // Delete the scratch domain, then tear the server down.
  await Promise.all([
    Chunk.deleteMany({ domain: DOMAIN }),
    Entity.deleteMany({ domain: DOMAIN }),
    ScrapedPage.deleteMany({ domain: DOMAIN }),
    ScrapeSnapshot.deleteMany({ domain: DOMAIN }),
  ]);
  await ArchivedChunk.deleteMany({ domain: DOMAIN });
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
  // Every rescrape runs against an existing entity — the row the run's summary
  // is recorded on (LEO-115).
  await Entity.create({ domain: DOMAIN, name: 'Scratch' });
});

// Every source the model preserves, seeded on the very URL being rescraped —
// derived from the model so a newly added source fails this test rather than
// being silently destroyed.
async function seed() {
  await Chunk.insertMany([
    chunk(PAGE, 'old scraped body'),
    chunk(PAGE, 'second old scraped body'),
    ...Chunk.PRESERVED_SOURCES.map((s) => chunk(PAGE, `preserved ${s}`, s)),
    chunk(GROUP, 'old group card A', 'scraped', { sourceUrls: [`${GROUP}ann`, `${GROUP}bob`] }),
    chunk(UNCHANGED, 'contact page body'),
  ]);
  await ScrapedPage.insertMany([
    { domain: DOMAIN, url: PAGE, contentHash: 'old', chunkCount: 2, hasVariants: true },
    { domain: DOMAIN, url: UNCHANGED, contentHash: 'same', chunkCount: 1 },
  ]);
}

const RESULT = {
  embeddedChunks: [
    chunk(PAGE, 'new scraped body', 'scraped', { chunkIndex: 0 }),
    chunk(PAGE, 'new scraped body 2', 'scraped', { chunkIndex: 1 }),
  ],
  thinGroupChunks: [
    chunk(GROUP, 'new group card A + B', 'scraped', { sourceUrls: [`${GROUP}ann`, `${GROUP}bob`] }),
  ],
  thinGroupUrls: [GROUP],
  changedUrls: [PAGE],
  unchangedUrls: [UNCHANGED],
  pageHashUpdates: [
    { url: PAGE, hash: 'new', priority: 'normal', usedPuppeteer: false, contentChanged: true },
  ],
};

test('preserved-source chunks survive a rescrape of their own URL', async () => {
  await seed();
  await persistRescrapeResult({ domain: DOMAIN, result: RESULT });

  const survivors = await Chunk.find({ domain: DOMAIN, url: PAGE, source: { $ne: 'scraped' } }).lean();
  assert.deepEqual(
    survivors.map((c) => c.source).sort(),
    [...Chunk.PRESERVED_SOURCES].sort(),
    'every preserved source must still be present'
  );
});

test('scraped chunks are replaced, not duplicated', async () => {
  await seed();
  await persistRescrapeResult({ domain: DOMAIN, result: RESULT });

  const scraped = await Chunk.find({ domain: DOMAIN, url: PAGE, source: 'scraped' }).lean();
  assert.equal(scraped.length, 2);
  assert.deepEqual(
    scraped.map((c) => c.content).sort(),
    ['new scraped body', 'new scraped body 2'],
    'old scraped bodies must be gone and the new ones present'
  );
});

test('group chunks are replaced keyed by the group URL', async () => {
  await seed();
  await persistRescrapeResult({ domain: DOMAIN, result: RESULT });

  const group = await Chunk.find({ domain: DOMAIN, url: GROUP }).lean();
  assert.equal(group.length, 1);
  assert.equal(group[0].content, 'new group card A + B');
  assert.deepEqual(group[0].sourceUrls, [`${GROUP}ann`, `${GROUP}bob`]);
});

// LEO-137 made every stored URL canonical, which means a GROUP url can now be
// byte-identical to a normal page's url: the group for thin top-level pages is
// the site root, and the site root is the home page. replaceChunksForUrl deletes
// everything at a url except the ids IT just inserted, so two calls for one url
// meant the second wiped the first. Both sets have to go in one call.
const ROOT = `https://${DOMAIN}/`;
const COLLIDING = {
  embeddedChunks: [
    chunk(ROOT, 'home page body', 'scraped', { chunkIndex: 0 }),
    chunk(ROOT, 'home page body 2', 'scraped', { chunkIndex: 1 }),
  ],
  thinGroupChunks: [
    chunk(ROOT, 'thin cards packed under the root', 'scraped', { sourceUrls: [`https://${DOMAIN}/cart`, `https://${DOMAIN}/thanks`] }),
  ],
  thinGroupUrls: [ROOT],
  changedUrls: [ROOT],
  unchangedUrls: [],
  pageHashUpdates: [
    { url: ROOT, hash: 'new', priority: 'normal', usedPuppeteer: false, contentChanged: true },
  ],
};

test('a group URL equal to a page URL keeps BOTH sets of chunks', async () => {
  await Chunk.insertMany([chunk(ROOT, 'stale home body'), chunk(ROOT, 'stale group body')]);
  await ScrapedPage.create({ domain: DOMAIN, url: ROOT, contentHash: 'old', chunkCount: 2 });

  await persistRescrapeResult({ domain: DOMAIN, result: COLLIDING });

  const stored = await Chunk.find({ domain: DOMAIN, url: ROOT }).lean();
  assert.deepEqual(
    stored.map((c) => c.content).sort(),
    ['home page body', 'home page body 2', 'thin cards packed under the root'],
    'the group write must not delete the page chunks written moments earlier'
  );
});

test('a colliding group URL still credits its member pages on their own rows', async () => {
  await ScrapedPage.insertMany([
    { domain: DOMAIN, url: ROOT, contentHash: 'old', chunkCount: 2 },
    { domain: DOMAIN, url: `https://${DOMAIN}/cart`, contentHash: 'c', chunkCount: 0 },
  ]);

  await persistRescrapeResult({ domain: DOMAIN, result: COLLIDING });

  const root = await ScrapedPage.findOne({ domain: DOMAIN, url: ROOT }).lean();
  // Two page chunks plus the group chunk filed at the same URL.
  assert.equal(root.chunkCount, 3);
  // The member row is reached by the sweep pass, which writes scanRules and
  // leaves chunkCount alone — the group's own row carries the count.
  const member = await ScrapedPage.findOne({ domain: DOMAIN, url: `https://${DOMAIN}/cart` }).lean();
  assert.deepEqual(member.scanRules, [], 'the sweep still reaches a colliding group\'s members');
});

// LEO-163 — the collision guard above skips only group urls that appear in
// pageHashUpdates, i.e. pages this run rewrote. A colliding page the run left
// UNCHANGED is absent from that list, so its url still reached the thin loop's
// full replace, which deletes everything at the url except the group chunks it
// just inserted. The page's own chunks went, its contentHash did not — so the
// next rescrape read the page as unchanged and never re-embedded it. '/' is not
// a high-priority path, so an unchanged home page is the normal case.
const COLLIDING_UNCHANGED = {
  embeddedChunks: [],
  thinGroupChunks: [
    chunk(ROOT, 'thin cards packed under the root', 'scraped', { sourceUrls: [`https://${DOMAIN}/cart`, `https://${DOMAIN}/thanks`] }),
  ],
  thinGroupUrls: [ROOT],
  changedUrls: [],
  unchangedUrls: [ROOT],
  pageHashUpdates: [],
};

test('a group URL equal to an UNCHANGED page URL keeps that page\'s chunks', async () => {
  await Chunk.insertMany([
    chunk(ROOT, 'home page body', 'scraped', { chunkIndex: 0, sourceUrls: [ROOT] }),
    chunk(ROOT, 'home page body 2', 'scraped', { chunkIndex: 1, sourceUrls: [ROOT] }),
    // Written before sourceUrls existed: unattributable, so it is kept, not guessed at.
    chunk(ROOT, 'legacy home body, no sourceUrls'),
    // The previous run's group chunk at the same url — this IS the group's to replace.
    chunk(ROOT, 'stale group cards', 'scraped', { sourceUrls: [`https://${DOMAIN}/cart`] }),
    ...Chunk.PRESERVED_SOURCES.map((s) => chunk(ROOT, `preserved ${s}`, s)),
  ]);
  await ScrapedPage.create({ domain: DOMAIN, url: ROOT, contentHash: 'same', chunkCount: 3 });

  await persistRescrapeResult({ domain: DOMAIN, result: COLLIDING_UNCHANGED });

  const scraped = await Chunk.find({ domain: DOMAIN, url: ROOT, source: 'scraped' }).lean();
  assert.deepEqual(
    scraped.map((c) => c.content).sort(),
    ['home page body', 'home page body 2', 'legacy home body, no sourceUrls', 'thin cards packed under the root'],
    'the page\'s own chunks must survive a group write for a page the run never rewrote, and the stale group chunk must not'
  );

  const survivors = await Chunk.find({ domain: DOMAIN, url: ROOT, source: { $ne: 'scraped' } }).lean();
  assert.deepEqual(
    survivors.map((c) => c.source).sort(),
    [...Chunk.PRESERVED_SOURCES].sort(),
    'a group write never touches a preserved source either'
  );

  const page = await ScrapedPage.findOne({ domain: DOMAIN, url: ROOT }).lean();
  assert.equal(
    page.contentHash,
    'same',
    'the unchanged page keeps its hash — which is only safe because it also kept its chunks'
  );
});

// LEO-184 — the collision guard skipped every url in pageHashUpdates, but the
// loop that list drives writes NOTHING for a url in skippedUrls: it takes the
// embed-failure `continue` first. So a group whose url collided with a page
// whose own embedding failed was dropped on the floor, on the comment's claim
// that "the next rescrape retries the whole URL". Only the colliding page's hash
// is held back; the group's member thin pages are not in skippedUrls, so the
// loop wrote their new hashes and cleared their old chunks — the members' text
// left the corpus and the next smart rescrape read them as unchanged.
const CART = `https://${DOMAIN}/cart`;
const THANKS = `https://${DOMAIN}/thanks`;
const COLLIDING_SKIPPED = {
  // The home page's own embed failed this run, so it produced no chunks at all,
  // while the thin group filed at the same canonical url embedded fine.
  embeddedChunks: [],
  thinGroupChunks: [
    chunk(ROOT, 'thin cards packed under the root', 'scraped', { sourceUrls: [CART, THANKS] }),
  ],
  thinGroupUrls: [ROOT],
  changedUrls: [ROOT],
  unchangedUrls: [],
  skippedUrls: [ROOT],
  pageHashUpdates: [
    { url: ROOT, hash: 'new', priority: 'normal', usedPuppeteer: false, contentChanged: true },
    // The members: changed, embedded into the group, NOT skipped. Their hashes
    // advance and they own no individual chunks — which is why losing the group
    // write loses their text for good.
    { url: CART, hash: 'cart-new', priority: 'normal', usedPuppeteer: false, contentChanged: true },
    { url: THANKS, hash: 'thanks-new', priority: 'normal', usedPuppeteer: false, contentChanged: true },
  ],
};

async function seedCollidingSkipped() {
  await Chunk.insertMany([
    chunk(ROOT, 'home page body', 'scraped', { chunkIndex: 0, sourceUrls: [ROOT] }),
    chunk(ROOT, 'home page body 2', 'scraped', { chunkIndex: 1, sourceUrls: [ROOT] }),
    // Written before sourceUrls existed: unattributable, so it is kept, not guessed at.
    chunk(ROOT, 'legacy home body, no sourceUrls'),
    // The previous run's group chunk at the same url — this IS the group's to replace.
    chunk(ROOT, 'stale group cards', 'scraped', { sourceUrls: [CART] }),
    ...Chunk.PRESERVED_SOURCES.map((s) => chunk(ROOT, `preserved ${s}`, s)),
  ]);
  await ScrapedPage.insertMany([
    { domain: DOMAIN, url: ROOT, contentHash: 'old', chunkCount: 4, scanRules: ['api_key'] },
    { domain: DOMAIN, url: CART, contentHash: 'cart-old', chunkCount: 0 },
    { domain: DOMAIN, url: THANKS, contentHash: 'thanks-old', chunkCount: 0 },
  ]);
}

test('a group URL equal to an EMBED-SKIPPED page URL still writes the group chunks', async () => {
  await seedCollidingSkipped();

  await persistRescrapeResult({ domain: DOMAIN, result: COLLIDING_SKIPPED });

  const scraped = await Chunk.find({ domain: DOMAIN, url: ROOT, source: 'scraped' }).lean();
  assert.deepEqual(
    scraped.map((c) => c.content).sort(),
    ['home page body', 'home page body 2', 'legacy home body, no sourceUrls', 'thin cards packed under the root'],
    'the group embedded successfully, so it must be written — and the skipped page\'s own chunks must survive it'
  );

  const survivors = await Chunk.find({ domain: DOMAIN, url: ROOT, source: { $ne: 'scraped' } }).lean();
  assert.deepEqual(
    survivors.map((c) => c.source).sort(),
    [...Chunk.PRESERVED_SOURCES].sort(),
    'a group write never touches a preserved source either'
  );
});

test('writing that group leaves the embed-skipped page\'s own row exactly as it was', async () => {
  await seedCollidingSkipped();

  await persistRescrapeResult({ domain: DOMAIN, result: COLLIDING_SKIPPED });

  const root = await ScrapedPage.findOne({ domain: DOMAIN, url: ROOT }).lean();
  assert.equal(root.contentHash, 'old', 'the skipped page keeps its OLD hash, so the next rescrape retries its embed');
  assert.equal(root.chunkCount, 4, 'and its count is not written back from a run that never embedded it');
  assert.deepEqual(
    root.scanRules,
    ['api_key'],
    'nor may the group\'s verdict overwrite the finding on a page row this run did not re-embed'
  );

  // The members, whose hashes DID advance — the half-written state the old
  // comment mistook for "the next rescrape retries the whole URL".
  const cart = await ScrapedPage.findOne({ domain: DOMAIN, url: CART }).lean();
  assert.equal(cart.contentHash, 'cart-new', 'a member page is not skipped, so its hash advances');
  const carrying = await Chunk.find({ domain: DOMAIN, url: ROOT, source: 'scraped', sourceUrls: CART }).lean();
  assert.deepEqual(
    carrying.map((c) => c.content),
    ['thin cards packed under the root'],
    'which is only safe because THIS run\'s group chunk carrying its text was written, replacing the stale one'
  );
});

test('the same collision with the page NOT skipped still writes both sets exactly once', async () => {
  await seedCollidingSkipped();

  // Identical run, except the home page embedded fine: it owns chunks again, so
  // the page loop writes both sets in ONE call and the thin loop must skip it.
  await persistRescrapeResult({
    domain: DOMAIN,
    result: {
      ...COLLIDING_SKIPPED,
      embeddedChunks: [
        chunk(ROOT, 'home page body', 'scraped', { chunkIndex: 0, sourceUrls: [ROOT] }),
        chunk(ROOT, 'home page body 2', 'scraped', { chunkIndex: 1, sourceUrls: [ROOT] }),
      ],
      skippedUrls: [],
    },
  });

  const scraped = await Chunk.find({ domain: DOMAIN, url: ROOT, source: 'scraped' }).lean();
  assert.deepEqual(
    scraped.map((c) => c.content).sort(),
    ['home page body', 'home page body 2', 'thin cards packed under the root'],
    'one copy of each — the group write must not run a second time and must not duplicate the page chunks'
  );
  const root = await ScrapedPage.findOne({ domain: DOMAIN, url: ROOT }).lean();
  assert.equal(root.contentHash, 'new', 'and a page that DID embed advances its hash as before');
});

test('a ScrapeSnapshot is written before the mutation, archiving the old chunks', async () => {
  await seed();
  const { snapshotId } = await persistRescrapeResult({ domain: DOMAIN, result: RESULT });

  assert.ok(snapshotId, 'persistRescrapeResult must report a snapshot id');
  const snapshot = await ScrapeSnapshot.findById(snapshotId).lean();
  assert.equal(snapshot.mode, 'rescrape');
  assert.deepEqual([...snapshot.affectedUrls].sort(), [GROUP, PAGE].sort());

  const archived = await ArchivedChunk.find({ snapshotId }).lean();
  const contents = archived.map((c) => c.content).sort();
  assert.ok(contents.includes('old scraped body'), 'the pre-mutation scraped chunk must be archived');
  assert.ok(contents.includes('old group card A'), 'the pre-mutation group chunk must be archived');
  assert.ok(
    !archived.some((c) => c.url === UNCHANGED),
    'a rescrape snapshot must archive only the affected URLs'
  );
});

test('the rescraped URL never drops to zero chunks', async () => {
  await seed();

  // Sample the chunk count after every await inside the persist call by racing a
  // poller against it. Insert-before-delete means the count only ever goes up
  // then back down — it must never be observed at zero.
  let floor = Infinity;
  let polling = true;
  const poller = (async () => {
    while (polling) {
      floor = Math.min(floor, await Chunk.countDocuments({ domain: DOMAIN, url: PAGE }));
    }
  })();

  await persistRescrapeResult({ domain: DOMAIN, result: RESULT });
  polling = false;
  await poller;

  assert.ok(floor > 0, `chunk count for the rescraped URL hit ${floor}`);
});

test('unchanged pages are touched but their chunks are left alone', async () => {
  await seed();
  const before = await ScrapedPage.findOne({ domain: DOMAIN, url: UNCHANGED }).lean();
  await new Promise((r) => setTimeout(r, 5));
  await persistRescrapeResult({ domain: DOMAIN, result: RESULT });

  const after = await ScrapedPage.findOne({ domain: DOMAIN, url: UNCHANGED }).lean();
  assert.ok(after.lastScrapedAt > before.lastScrapedAt, 'lastScrapedAt must advance');
  assert.equal(await Chunk.countDocuments({ domain: DOMAIN, url: UNCHANGED }), 1);
});

test('hasVariants is preserved when the result does not report it', async () => {
  await seed();
  await persistRescrapeResult({ domain: DOMAIN, result: RESULT });

  const page = await ScrapedPage.findOne({ domain: DOMAIN, url: PAGE }).lean();
  assert.equal(page.hasVariants, true, 'rescrapeSite omits hasVariants — the stored flag must survive');
  assert.equal(page.contentHash, 'new');
  assert.equal(page.chunkCount, 2);
});

test('a page whose embedding failed keeps its OLD hash and chunks, so the next rescrape retries', async () => {
  await seed();

  // PAGE's embed failed this run (listed in skippedUrls, no embeddedChunks) while the
  // group chunk succeeded — the mixed case where the persist block still runs.
  // rescrapeSite always lists PAGE in pageHashUpdates carrying the NEW hash; persisting
  // that hash while the chunks are stale would lock the stale content in forever, because
  // the next rescrape would see the hash unchanged and never retry the embed.
  const result = {
    embeddedChunks: [],
    thinGroupChunks: [chunk(GROUP, 'new group card A + B', 'scraped', { sourceUrls: [`${GROUP}ann`, `${GROUP}bob`] })],
    thinGroupUrls: [GROUP],
    changedUrls: [PAGE],
    unchangedUrls: [UNCHANGED],
    skippedUrls: [PAGE],
    pageHashUpdates: [
      { url: PAGE, hash: 'new', priority: 'normal', usedPuppeteer: false, contentChanged: true },
    ],
  };

  const before = await ScrapedPage.findOne({ domain: DOMAIN, url: PAGE }).lean();
  await new Promise((r) => setTimeout(r, 5));
  await persistRescrapeResult({ domain: DOMAIN, result });

  const page = await ScrapedPage.findOne({ domain: DOMAIN, url: PAGE }).lean();
  assert.equal(page.contentHash, 'old', 'a skipped-embed page must keep its OLD hash so the change is re-detected next run');
  assert.equal(page.chunkCount, 2, 'its chunkCount must not be zeroed');
  assert.ok(page.lastScrapedAt > before.lastScrapedAt, 'but lastScrapedAt still advances to record the attempt');

  const scraped = await Chunk.find({ domain: DOMAIN, url: PAGE, source: 'scraped' }).lean();
  assert.deepEqual(
    scraped.map((c) => c.content).sort(),
    ['old scraped body', 'second old scraped body'],
    'the old scraped chunks must survive intact — not replaced by nothing'
  );
});

test('a thin page folded into a group chunk is credited on its own row (LEO-028)', async () => {
  await seed();
  const ANN = `${GROUP}ann`;
  // A thin page: it produced no chunk of its own, only a contribution to the
  // group chunk. rescrapeSite still reports it in pageHashUpdates.
  const result = {
    ...RESULT,
    pageHashUpdates: [
      ...RESULT.pageHashUpdates,
      { url: ANN, hash: 'ann-new', priority: 'normal', usedPuppeteer: false, contentChanged: true },
    ],
  };
  await persistRescrapeResult({ domain: DOMAIN, result });

  const annPage = await ScrapedPage.findOne({ domain: DOMAIN, url: ANN }).lean();
  assert.equal(annPage.chunkCount, 1, 'a group member must not be written back as producing nothing');
  assert.equal(await Chunk.countDocuments({ domain: DOMAIN, url: ANN }), 0, 'and it still owns no chunk of its own');
});

test('an empty result mutates nothing and writes no snapshot', async () => {
  await seed();
  const emptyResult = {
    embeddedChunks: [], thinGroupChunks: [], thinGroupUrls: [],
    changedUrls: [], unchangedUrls: [], pageHashUpdates: [],
  };
  const out = await persistRescrapeResult({ domain: DOMAIN, result: emptyResult });

  assert.equal(out.snapshotId, null);
  assert.equal(await ScrapeSnapshot.countDocuments({ domain: DOMAIN }), 0);
  assert.equal(
    await Chunk.countDocuments({ domain: DOMAIN }),
    2 + Chunk.PRESERVED_SOURCES.length + 2,
    'no chunk may be added or removed'
  );
});

// ── The report-only LeoScan sweep must be provably inert (LEO-060) ─────────
//
// The sweep runs inside persistRescrapeResult, over the very chunks it is about
// to write. The whole safety argument for running it on the unattended path is
// that a finding changes nothing but a ScrapedPage field — so the comparison is
// the same batch twice, once clean and once with a secret in it, asserting the
// persisted chunks are identical in count, content and order.

// A fabricated fixture, not a real credential.
const SECRET_LINE = 'password: hunter2AB';

// beforeEach only fires between tests, and this one persists twice.
const reset = async () => {
  await Promise.all([
    Chunk.deleteMany({ domain: DOMAIN }),
    ScrapedPage.deleteMany({ domain: DOMAIN }),
    ScrapeSnapshot.deleteMany({ domain: DOMAIN }),
    ArchivedChunk.deleteMany({ domain: DOMAIN }),
  ]);
};

const snapshotChunks = async () => {
  const chunks = await Chunk.find({ domain: DOMAIN, source: 'scraped' }).sort({ url: 1, chunkIndex: 1 }).lean();
  return chunks.map((c) => ({ url: c.url, content: c.content, chunkIndex: c.chunkIndex ?? null }));
};

test('a flagged chunk is persisted exactly as an unflagged one — same count, same content, same order', async () => {
  await seed();
  await persistRescrapeResult({ domain: DOMAIN, result: RESULT });
  const clean = await snapshotChunks();

  // Same batch, same chunk count, with a secret appended to the SECOND body only.
  const flaggedResult = {
    ...RESULT,
    embeddedChunks: [
      RESULT.embeddedChunks[0],
      { ...RESULT.embeddedChunks[1], content: `${RESULT.embeddedChunks[1].content}\n${SECRET_LINE}` },
    ],
  };

  await reset();
  await seed();
  await persistRescrapeResult({ domain: DOMAIN, result: flaggedResult });
  const flagged = await snapshotChunks();

  assert.equal(flagged.length, clean.length, 'a flagged batch must store exactly as many chunks');
  assert.deepEqual(
    flagged.map((c) => c.url),
    clean.map((c) => c.url),
    'same URLs, same order — the sweep must not reorder or drop'
  );
  assert.deepEqual(
    flagged.map((c) => c.content),
    clean.map((c, i) => (i === 1 ? `${c.content}\n${SECRET_LINE}` : c.content)),
    'every body stored byte-for-byte as given — the sweep reports, it never redacts'
  );
});

test('scanRules records the rule name on the page row and clears itself next run', async () => {
  const flaggedResult = {
    ...RESULT,
    embeddedChunks: [
      RESULT.embeddedChunks[0],
      { ...RESULT.embeddedChunks[1], content: `${RESULT.embeddedChunks[1].content}\n${SECRET_LINE}` },
    ],
  };

  await seed();
  await persistRescrapeResult({ domain: DOMAIN, result: flaggedResult });

  let page = await ScrapedPage.findOne({ domain: DOMAIN, url: PAGE }).lean();
  assert.deepEqual(page.scanRules, ['labelled_password']);
  assert.ok(
    !JSON.stringify(page).includes('hunter2'),
    'the row carries the rule name only — never the matched text'
  );

  // The page no longer trips: the next run must blank the field, not keep a stale warning.
  await persistRescrapeResult({ domain: DOMAIN, result: RESULT });
  page = await ScrapedPage.findOne({ domain: DOMAIN, url: PAGE }).lean();
  assert.deepEqual(page.scanRules, [], 'a page that stops tripping clears itself');
});

test('a clean rescrape leaves scanRules empty', async () => {
  await seed();
  await persistRescrapeResult({ domain: DOMAIN, result: RESULT });
  const page = await ScrapedPage.findOne({ domain: DOMAIN, url: PAGE }).lean();
  assert.deepEqual(page.scanRules, []);
});

// ── A finding on an UNCHANGED page must reach its row too (LEO-116) ────────
//
// sweepChunks credits a group chunk to every URL in its sourceUrls, but a thin
// page only reaches pageHashUpdates when its OWN text changed (scraper.js
// filters on contentChanged || staleRefresh || priority). So a group rebuilt
// because a SIBLING changed computed a finding for every unchanged member and
// dropped it: those URLs take the unchangedUrls updateMany, which writes
// lastScrapedAt and nothing else. The first two tests below are red against
// unmodified main — ANN is written there, BOB is not.

const ANN = `${GROUP}ann`;
const BOB = `${GROUP}bob`;

const FLAGGED_GROUP = `[H1] Ann\nann@example.com\n[H1] Bob\n${SECRET_LINE}`;
const CLEAN_GROUP = '[H1] Ann\nann@example.com\n[H1] Bob\nbob@example.com';

// One thin page changed (ANN), one unchanged (BOB), and the group rebuilt from
// BOTH because ANN changed — exactly the shape rescrapeSite reports.
const groupResult = (groupContent) => ({
  embeddedChunks: [],
  thinGroupChunks: [chunk(GROUP, groupContent, 'scraped', { sourceUrls: [ANN, BOB] })],
  thinGroupUrls: [GROUP],
  changedUrls: [ANN],
  unchangedUrls: [BOB, UNCHANGED],
  pageHashUpdates: [
    { url: ANN, hash: 'ann-new', priority: 'normal', usedPuppeteer: false, contentChanged: true },
  ],
});

const seedThinPages = async (scanRules = []) => {
  await ScrapedPage.insertMany([
    { domain: DOMAIN, url: ANN, contentHash: 'ann-old', chunkCount: 1, scanRules },
    { domain: DOMAIN, url: BOB, contentHash: 'bob-same', chunkCount: 1, scanRules },
  ]);
};

test('a thin page flagged through a group its SIBLING rebuilt gets scanRules on its own row', async () => {
  await seed();
  await seedThinPages();
  await persistRescrapeResult({ domain: DOMAIN, result: groupResult(FLAGGED_GROUP) });

  for (const url of [ANN, BOB]) {
    const page = await ScrapedPage.findOne({ domain: DOMAIN, url }).lean();
    assert.deepEqual(
      page.scanRules,
      ['labelled_password'],
      `${url} is credited by the sweep, so its own row must say so — it is the only row a thin page has`
    );
    assert.ok(!JSON.stringify(page).includes('hunter2'), 'rule names only — never the matched text');
  }

  // BOB's own text never changed: recording the finding must not touch its
  // content state, or the next rescrape would re-embed a page that is current.
  const bob = await ScrapedPage.findOne({ domain: DOMAIN, url: BOB }).lean();
  assert.equal(bob.contentHash, 'bob-same', 'an unchanged page keeps its hash');
  assert.equal(bob.chunkCount, 1);

  assert.equal(
    await ScrapedPage.countDocuments({ domain: DOMAIN, url: GROUP }),
    0,
    'a synthetic group URL must never mint a page row'
  );
});

test('a stale finding on an unchanged group member clears when the group stops tripping', async () => {
  await seed();
  // Both rows already carry a finding — what the last full scrape left behind.
  await seedThinPages(['labelled_password']);

  await persistRescrapeResult({ domain: DOMAIN, result: groupResult(CLEAN_GROUP) });

  for (const url of [ANN, BOB]) {
    const page = await ScrapedPage.findOne({ domain: DOMAIN, url }).lean();
    assert.deepEqual(page.scanRules, [], `${url} stopped tripping, so its row must clear itself`);
  }
});

test('flagged one run, cleared the next, for both members of the group', async () => {
  await seed();
  await seedThinPages();

  await persistRescrapeResult({ domain: DOMAIN, result: groupResult(FLAGGED_GROUP) });
  for (const url of [ANN, BOB]) {
    const page = await ScrapedPage.findOne({ domain: DOMAIN, url }).lean();
    assert.deepEqual(page.scanRules, ['labelled_password'], `${url} must be flagged by the first run`);
  }

  await persistRescrapeResult({ domain: DOMAIN, result: groupResult(CLEAN_GROUP) });
  for (const url of [ANN, BOB]) {
    const page = await ScrapedPage.findOne({ domain: DOMAIN, url }).lean();
    assert.deepEqual(page.scanRules, [], `${url} must be cleared by the second`);
  }
});

test('a page the sweep never looked at keeps the finding already on its row', async () => {
  await seed();
  await seedThinPages();
  await ScrapedPage.updateOne({ domain: DOMAIN, url: UNCHANGED }, { scanRules: ['api_key'] });

  // UNCHANGED contributed no chunk this run — its content was never re-read, so
  // its stored finding is still the truth. Blanking it would drop a live warning
  // on every rescrape that happened not to touch the page.
  await persistRescrapeResult({ domain: DOMAIN, result: groupResult(CLEAN_GROUP) });

  const page = await ScrapedPage.findOne({ domain: DOMAIN, url: UNCHANGED }).lean();
  assert.deepEqual(page.scanRules, ['api_key'], 'a page this run never re-read keeps its finding');
});

// ── The group KEY is not a swept page (LEO-159) ────────────────────────────
//
// getGroupUrl() maps '/staff/ann' → '/staff/' and any root-level thin page →
// '/', so a group's url is routinely a real crawlable page: the listing page, or
// the home page. tallyChunkCounts credits chunk.url, so the group url always
// lands in chunkCountByUrl, and the pass above read that as "a page this run
// looked at". The no-upsert guard stopped it minting a row at a synthetic url; it
// never stopped it writing to one that already exists. Both tests below are red
// against the pass as LEO-116 shipped it.
//
// The group's members are credited through sourceUrls either way — that part is
// LEO-116's and must keep working, so each test asserts it alongside.

test('a real page row at the group url keeps its finding when the group trips nothing', async () => {
  await seed();
  await seedThinPages();
  // The listing page itself: an ordinary crawled page that happens to sit at the
  // url getGroupUrl() derives for its children, carrying a finding from the last
  // crawl that DID read it. This run leaves it alone — it is not in
  // pageHashUpdates, so its content was never re-read.
  await ScrapedPage.create({ domain: DOMAIN, url: GROUP, contentHash: 'staff-same', chunkCount: 1, scanRules: ['api_key'] });

  await persistRescrapeResult({ domain: DOMAIN, result: groupResult(CLEAN_GROUP) });

  const listing = await ScrapedPage.findOne({ domain: DOMAIN, url: GROUP }).lean();
  assert.deepEqual(
    listing.scanRules,
    ['api_key'],
    'the listing page was not re-read this run, so a clean group must not blank its live finding'
  );
  assert.equal(listing.contentHash, 'staff-same', 'and nothing else on its row moved either');

  // LEO-116 still holds for the members, which WERE re-read into the group.
  for (const url of [ANN, BOB]) {
    const page = await ScrapedPage.findOne({ domain: DOMAIN, url }).lean();
    assert.deepEqual(page.scanRules, [], `${url} contributed to the clean group, so its own row clears`);
  }
});

test('a secret in a member card is not attributed to the page at the group url', async () => {
  await seed();
  await seedThinPages();
  await ScrapedPage.create({ domain: DOMAIN, url: GROUP, contentHash: 'staff-same', chunkCount: 1 });

  await persistRescrapeResult({ domain: DOMAIN, result: groupResult(FLAGGED_GROUP) });

  const listing = await ScrapedPage.findOne({ domain: DOMAIN, url: GROUP }).lean();
  assert.deepEqual(
    listing.scanRules,
    [],
    'the secret is on a member card, not on the listing page the group url names'
  );

  for (const url of [ANN, BOB]) {
    const page = await ScrapedPage.findOne({ domain: DOMAIN, url }).lean();
    assert.deepEqual(page.scanRules, ['labelled_password'], `${url} is a member and must still be flagged`);
  }
});

// The exclusion is by contribution, not by name: getGroupUrl('/') === '/', so a
// thin HOME page is a genuine member of the root group — named in sourceUrls, its
// text re-read into the group chunk this run. Excluding every group url by name
// would have silently dropped its verdict instead.
const rootMemberResult = (groupContent) => ({
  embeddedChunks: [],
  thinGroupChunks: [chunk(ROOT, groupContent, 'scraped', { sourceUrls: [ROOT, `https://${DOMAIN}/cart`] })],
  thinGroupUrls: [ROOT],
  changedUrls: [`https://${DOMAIN}/cart`],
  unchangedUrls: [ROOT],
  pageHashUpdates: [
    { url: `https://${DOMAIN}/cart`, hash: 'cart-new', priority: 'normal', usedPuppeteer: false, contentChanged: true },
  ],
});

test('a thin home page that is its own group\'s member still gets the verdict', async () => {
  await ScrapedPage.insertMany([
    { domain: DOMAIN, url: ROOT, contentHash: 'root-same', chunkCount: 1 },
    { domain: DOMAIN, url: `https://${DOMAIN}/cart`, contentHash: 'cart-old', chunkCount: 1 },
  ]);

  await persistRescrapeResult({ domain: DOMAIN, result: rootMemberResult(FLAGGED_GROUP) });
  let root = await ScrapedPage.findOne({ domain: DOMAIN, url: ROOT }).lean();
  assert.deepEqual(
    root.scanRules,
    ['labelled_password'],
    'the home page is named in sourceUrls, so it WAS re-read and its verdict is this run\'s'
  );
  assert.equal(root.contentHash, 'root-same', 'recording the finding must not touch its content state');

  await persistRescrapeResult({ domain: DOMAIN, result: rootMemberResult(CLEAN_GROUP) });
  root = await ScrapedPage.findOne({ domain: DOMAIN, url: ROOT }).lean();
  assert.deepEqual(root.scanRules, [], 'and it clears itself the run it stops tripping');
});

// ── The run's own summary, on the entity, unconditionally (LEO-115) ────────
//
// LEO-056's copies hang off the run's ScrapeSnapshot, and createSnapshot returns
// null whenever there was nothing to archive. So the two runs an owner most
// wants to read back — a rescrape in which nothing changed, and a first-ever
// full scrape — persisted nothing at all. Both tests below are red against
// unmodified main: entity.lastScrape does not exist there.

const LOSSES = [
  { url: `https://${DOMAIN}/missing`, reason: 'http_error', status: 404 },
  { url: `https://${DOMAIN}/empty`, reason: 'empty_after_render', status: null },
];

const noChangeResult = (extra = {}) => ({
  embeddedChunks: [], thinGroupChunks: [], thinGroupUrls: [],
  changedUrls: [], unchangedUrls: [UNCHANGED], pageHashUpdates: [],
  durationMs: 4000,
  ...extra,
});

test('a rescrape that changed nothing still records its lost URLs on the entity', async () => {
  await seed();
  const out = await persistRescrapeResult({
    domain: DOMAIN,
    result: noChangeResult({ failedUrls: LOSSES, skippedUrls: [PAGE] }),
  });

  // The precondition that used to lose the list: no snapshot, because there was
  // nothing to archive.
  assert.equal(out.snapshotId, null, 'a no-change rescrape must still take no snapshot');
  assert.equal(await ScrapeSnapshot.countDocuments({ domain: DOMAIN }), 0);

  const entity = await Entity.findOne({ domain: DOMAIN }).lean();
  assert.ok(entity.lastScrape, 'the run must be recorded on the entity');
  assert.equal(entity.lastScrape.mode, 'rescrape');
  assert.ok(entity.lastScrape.at instanceof Date, 'the record must say when it ran');
  assert.deepEqual(entity.lastScrape.failedUrls, LOSSES);
  assert.deepEqual(entity.lastScrape.skippedUrls, [PAGE], 'the embedding skips are recorded too');
  assert.equal(entity.lastScrape.durationMs, 4000);
});

test('a rescrape that DID change pages records the same summary beside its snapshot', async () => {
  await seed();
  const { snapshotId } = await persistRescrapeResult({
    domain: DOMAIN,
    result: { ...RESULT, durationMs: 9000, failedUrls: LOSSES, robotsDisallowed: [`https://${DOMAIN}/private`] },
  });

  // The snapshot copy is untouched by this item — it is still written, and still
  // only when there was something to archive.
  assert.ok(snapshotId, 'a changed rescrape still snapshots');
  const snapshot = await ScrapeSnapshot.findById(snapshotId).lean();
  assert.deepEqual(snapshot.failedUrls, LOSSES, 'the snapshot copy must still be written');

  const { lastScrape } = await Entity.findOne({ domain: DOMAIN }).lean();
  assert.deepEqual(lastScrape.failedUrls, LOSSES);
  assert.deepEqual(lastScrape.robotsDisallowed, [`https://${DOMAIN}/private`]);
  assert.equal(lastScrape.pagesChanged, 2, 'the changed page and the group URL');
  assert.equal(lastScrape.chunksUpdated, 3);
});

test('a clean run stores empty lists rather than leaving the previous run\'s', async () => {
  await seed();
  await persistRescrapeResult({ domain: DOMAIN, result: noChangeResult({ failedUrls: LOSSES }) });
  const first = await Entity.findOne({ domain: DOMAIN }).lean();
  assert.equal(first.lastScrape.failedUrls.length, 2);

  await persistRescrapeResult({ domain: DOMAIN, result: noChangeResult() });
  const second = await Entity.findOne({ domain: DOMAIN }).lean();
  assert.deepEqual(second.lastScrape.failedUrls, [], 'a clean run must not read as the last broken one');
  assert.deepEqual(second.lastScrape.skippedUrls, []);
  assert.deepEqual(second.lastScrape.robotsDisallowed, []);
  assert.ok(second.lastScrape.at >= first.lastScrape.at, 'and the timestamp advances');
});

test('a full scrape of an entity with no prior chunks records its summary too', async () => {
  const { recordLastScrape, MAX_STORED_URLS } = require('../src/services/scrapePersist');

  // The signup path: a brand-new entity, nothing scraped before, so the 'full'
  // snapshot finds nothing to archive and the LEO-056 copy was never written.
  assert.equal(await Chunk.countDocuments({ domain: DOMAIN }), 0);
  const stored = await recordLastScrape(DOMAIN, {
    success: true,
    mode: 'full',
    pagesScraped: 12,
    chunksStored: 40,
    skippedUrls: [],
    failedUrls: LOSSES,
    robotsDisallowed: [],
    durationMs: 120000,
    durationFormatted: '2m 0s',
  });

  assert.ok(stored, 'recordLastScrape must report what it stored');
  const { lastScrape } = await Entity.findOne({ domain: DOMAIN }).lean();
  assert.equal(lastScrape.mode, 'full');
  assert.equal(lastScrape.pagesScraped, 12);
  assert.equal(lastScrape.chunksStored, 40);
  assert.deepEqual(lastScrape.failedUrls, LOSSES);
  // Keys outside the stored set are dropped rather than written loose.
  assert.ok(!('success' in lastScrape), 'only the summary keys the schema declares are stored');
  assert.ok(!('durationFormatted' in lastScrape), 'the duration label is derived in the dashboard from durationMs');

  // A crawl can lose up to MAX_PAGES URLs and the entities list returns whole
  // documents, so the stored lists are capped.
  const many = Array.from({ length: MAX_STORED_URLS + 25 }, (_, i) => ({
    url: `https://${DOMAIN}/gone/${i}`, reason: 'http_error', status: 404,
  }));
  await recordLastScrape(DOMAIN, { mode: 'full', failedUrls: many });
  const capped = await Entity.findOne({ domain: DOMAIN }).lean();
  assert.equal(capped.lastScrape.failedUrls.length, MAX_STORED_URLS);
});

// ── The run's Pass 2 (Puppeteer) tally, persisted beside it (LEO-150) ──────
//
// LEO-146 shipped the tally so a crawl in which every JS-rendered page quietly
// fell back to plain HTML stops looking identical to a clean one. But it lived
// only in the live socket payload of a MANUALLY triggered scrape — SUMMARY_KEYS
// did not carry it and the lastScrape sub-schema had no field for it — so the
// 03:00 UTC refreshes, the unattended runs that would actually thin a KB with
// nobody watching the feed, recorded nothing. These tests are red against
// unmodified main: entity.lastScrape.puppeteer does not exist there.

const PASS2 = {
  attempted: 25,
  rendered: 0,
  salvaged: 0,
  failed: 25,
  failures: [{ url: PAGE, reason: 'Navigation timeout of 30000 ms exceeded' }],
};

test('a rescrape records its Pass 2 tally on the entity', async () => {
  await seed();
  await persistRescrapeResult({
    domain: DOMAIN,
    result: { ...RESULT, durationMs: 9000, puppeteer: PASS2 },
  });

  const { lastScrape } = await Entity.findOne({ domain: DOMAIN }).lean();
  assert.ok(lastScrape.puppeteer, 'the run must record whether Pass 2 worked');
  assert.equal(lastScrape.puppeteer.attempted, 25);
  assert.equal(lastScrape.puppeteer.rendered, 0);
  assert.equal(lastScrape.puppeteer.failed, 25, 'the number the page counts hide');
  assert.deepEqual(lastScrape.puppeteer.failures, PASS2.failures, 'with the URLs and the reason');
  // The counts that looked healthy while all 25 renders failed are still stored,
  // so the stored run reads exactly as the live payload does.
  assert.equal(lastScrape.pagesChanged, 2);
});

test('a run in which Pass 2 never fired stores zeros, not the last run\'s tally', async () => {
  await seed();
  await persistRescrapeResult({ domain: DOMAIN, result: { ...RESULT, puppeteer: PASS2 } });
  const first = await Entity.findOne({ domain: DOMAIN }).lean();
  assert.equal(first.lastScrape.puppeteer.failed, 25);

  // No browser launched this run — every page was server-rendered. Leaving the
  // previous tally in place would report 25 dead renders that did not happen.
  await persistRescrapeResult({ domain: DOMAIN, result: noChangeResult() });
  const second = await Entity.findOne({ domain: DOMAIN }).lean();
  assert.equal(second.lastScrape.puppeteer.attempted, 0);
  assert.equal(second.lastScrape.puppeteer.failed, 0);
  assert.deepEqual(second.lastScrape.puppeteer.failures, []);
});

test('a junk or absent tally shapes to zeros rather than failing the write', async () => {
  const { recordLastScrape, shapePuppeteer } = require('../src/services/scrapePersist');
  await seed();

  // An older or newer collector, or a cached socket payload from one. Numbers
  // are coerced, negatives and non-numerics floor at 0, and a failures entry
  // with no URL is dropped — the field must never be the reason a crawl that
  // stored real chunks fails to record itself.
  assert.deepEqual(shapePuppeteer(null), { attempted: 0, rendered: 0, salvaged: 0, failed: 0, failures: [] });
  assert.deepEqual(shapePuppeteer({ attempted: '4', rendered: -2, failed: 'x', failures: 'nope' }),
    { attempted: 4, rendered: 0, salvaged: 0, failed: 0, failures: [] });
  assert.deepEqual(shapePuppeteer({ failures: [{ reason: 'no url' }, { url: '  ' }, { url: PAGE }] }).failures,
    [{ url: PAGE, reason: '' }]);

  await recordLastScrape(DOMAIN, { mode: 'full', puppeteer: { attempted: 3.7, rendered: null } });
  const { lastScrape } = await Entity.findOne({ domain: DOMAIN }).lean();
  assert.equal(lastScrape.puppeteer.attempted, 3, 'truncated, because a page count is whole');
  assert.equal(lastScrape.puppeteer.rendered, 0);
});

test('an unknown domain is a no-op, not a thrown scrape', async () => {
  const { recordLastScrape } = require('../src/services/scrapePersist');
  assert.equal(await recordLastScrape('no-such-entity.leo-nightly.test', { mode: 'full' }), null);
});

// ── A page that went empty, and a page that went away (LEO-138) ────────────
//
// Two consistency gaps from the 2026-11-14 scrape audit, both of which left the
// corpus holding text the site no longer says:
//
//   * replaceChunksForUrl returns early on an empty chunk list, so a page that
//     turned thin kept its OWN chunks and also appeared inside the group chunk
//     its content moved into — the same text, twice, under two URLs;
//   * a rescrape never removed a stored page the crawl no longer reaches, so a
//     deleted page answered questions until somebody ran a full scrape.
//
// The decision logic for the second one is asserted in page-retire.test.js. What
// is asserted here is what actually reaches the database, and the two things the
// rules exist to protect: owner-authored chunks, and a page that is merely down.

const DEAD = `https://${DOMAIN}/holy-week`;

const deadResult = (extra = {}) => ({
  embeddedChunks: [], thinGroupChunks: [], thinGroupUrls: [],
  changedUrls: [], unchangedUrls: [PAGE, UNCHANGED], pageHashUpdates: [],
  ...extra,
});

// A page the crawl no longer reaches, with chunks of every source on it.
async function seedDead(missedCrawls = 0) {
  await seed();
  await Chunk.insertMany([
    chunk(DEAD, 'Holy Week service times for April'),
    ...Chunk.PRESERVED_SOURCES.map((s) => chunk(DEAD, `preserved ${s}`, s)),
  ]);
  await ScrapedPage.create({ domain: DOMAIN, url: DEAD, contentHash: 'old', chunkCount: 1, missedCrawls });
}

test('a page the crawl missed once keeps everything, and only takes a miss', async () => {
  await seedDead();
  const out = await persistRescrapeResult({ domain: DOMAIN, result: deadResult() });

  assert.equal(out.pagesRetired, 0);
  assert.equal(await Chunk.countDocuments({ domain: DOMAIN, url: DEAD, source: 'scraped' }), 1);
  const page = await ScrapedPage.findOne({ domain: DOMAIN, url: DEAD }).lean();
  assert.equal(page.missedCrawls, 1, 'one missed crawl is recorded, not acted on');
});

test('a page the crawl has now missed twice is retired, chunks and row', async () => {
  await seedDead(1);
  const out = await persistRescrapeResult({ domain: DOMAIN, result: deadResult() });

  assert.equal(out.pagesRetired, 1);
  assert.equal(out.chunksRetired, 1);
  assert.equal(await Chunk.countDocuments({ domain: DOMAIN, url: DEAD, source: 'scraped' }), 0, 'the dead page\'s scraped chunks are gone');
  assert.equal(await ScrapedPage.countDocuments({ domain: DOMAIN, url: DEAD }), 0, 'and so is its row');
  // The pages the crawl DID reach are untouched by any of it.
  assert.equal(await Chunk.countDocuments({ domain: DOMAIN, url: UNCHANGED }), 1);
});

// LEO-161 — a linked document (LEO-144) lives on a ScrapedPage row like any
// other page, but it is reached through a LINK rather than through the crawl
// queue, and it is deliberately not re-fetched while its linking page is
// unchanged. Retirement therefore saw it as missed every single run.
const BROCHURE = 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz01234/view';

test('a linked document the crawl saw but did not re-fetch keeps its chunks and its row', async () => {
  await seed();
  await Chunk.insertMany([chunk(BROCHURE, 'Men\'s Retreat — March 6-8, 2026, $199', 'scraped', { sourceUrls: [BROCHURE, PAGE] })]);
  await ScrapedPage.create({ domain: DOMAIN, url: BROCHURE, contentHash: 'doc-hash', chunkCount: 1, missedCrawls: 1 });

  const out = await persistRescrapeResult({ domain: DOMAIN, result: deadResult({ linkedDocUrls: [BROCHURE] }) });

  assert.equal(out.pagesRetired, 0, 'a document the crawl chose not to re-read is not a dead page');
  assert.equal(await Chunk.countDocuments({ domain: DOMAIN, url: BROCHURE }), 1, 'the brochure\'s dates and prices stay in the corpus');
  const row = await ScrapedPage.findOne({ domain: DOMAIN, url: BROCHURE }).lean();
  assert.equal(row.missedCrawls, 0, 'and the miss counter the churn cycle ran on is cleared');
});

test('owner-authored chunks on a retired page survive it', async () => {
  await seedDead(1);
  await persistRescrapeResult({ domain: DOMAIN, result: deadResult() });

  const survivors = await Chunk.find({ domain: DOMAIN, url: DEAD }).lean();
  assert.deepEqual(
    survivors.map((c) => c.source).sort(),
    [...Chunk.PRESERVED_SOURCES].sort(),
    'every preserved source must still be present on a retired URL'
  );
});

test('a 404 retires the page on the first run', async () => {
  await seedDead();
  const out = await persistRescrapeResult({
    domain: DOMAIN,
    result: deadResult({ failedUrls: [{ url: DEAD, reason: 'http_error', status: 404 }] }),
  });

  assert.equal(out.pagesRetired, 1, 'the site said it is gone — there is nothing to wait for');
  assert.equal(await Chunk.countDocuments({ domain: DOMAIN, url: DEAD, source: 'scraped' }), 0);
});

test('a retirement is archived in the run\'s snapshot, so it can be restored', async () => {
  await seedDead();
  const { snapshotId } = await persistRescrapeResult({
    domain: DOMAIN,
    result: deadResult({ failedUrls: [{ url: DEAD, reason: 'http_error', status: 404 }] }),
  });

  assert.ok(snapshotId, 'a rescrape that retires a page must take a snapshot even if nothing else changed');
  const archived = await ArchivedChunk.find({ snapshotId }).lean();
  assert.ok(
    archived.some((c) => c.url === DEAD && c.content === 'Holy Week service times for April'),
    'the retired page\'s chunk must be archived before it is deleted'
  );
  const snapshot = await ScrapeSnapshot.findById(snapshotId).lean();
  assert.ok(snapshot.affectedUrls.includes(DEAD));
});

test('a page that is merely down is never retired, however often', async () => {
  await seedDead(1);
  const out = await persistRescrapeResult({
    domain: DOMAIN,
    result: deadResult({ failedUrls: [{ url: DEAD, reason: 'fetch_error', status: null }] }),
  });

  assert.equal(out.pagesRetired, 0);
  assert.equal(await Chunk.countDocuments({ domain: DOMAIN, url: DEAD, source: 'scraped' }), 1);
  const page = await ScrapedPage.findOne({ domain: DOMAIN, url: DEAD }).lean();
  assert.equal(page.missedCrawls, 0, 'a failed fetch is evidence the crawl tried, so the counter clears');
});

test('a crawl that reached almost nothing retires nothing and spends no grace', async () => {
  await seedDead(1);
  const out = await persistRescrapeResult({
    domain: DOMAIN,
    result: deadResult({ unchangedUrls: [] }),
  });

  assert.equal(out.pagesRetired, 0);
  assert.match(out.retireSkipped, /floor/);
  assert.equal(await Chunk.countDocuments({ domain: DOMAIN, url: DEAD, source: 'scraped' }), 1);
  const page = await ScrapedPage.findOne({ domain: DOMAIN, url: DEAD }).lean();
  assert.equal(page.missedCrawls, 1, 'the counter must not move on a run whose verdict was thrown away');
});

test('a page that fetched fine and produced no chunks loses its old ones', async () => {
  await seed();
  // PAGE went thin: its text now lives in the group chunk under GROUP, and it
  // produces no chunk of its own. rescrapeSite still reports it as changed.
  const result = {
    embeddedChunks: [],
    thinGroupChunks: [chunk(GROUP, 'new group card A + B + about', 'scraped', { sourceUrls: [`${GROUP}ann`, PAGE] })],
    thinGroupUrls: [GROUP],
    changedUrls: [PAGE],
    unchangedUrls: [UNCHANGED],
    pageHashUpdates: [
      { url: PAGE, hash: 'new', priority: 'normal', usedPuppeteer: false, contentChanged: true },
    ],
  };
  await persistRescrapeResult({ domain: DOMAIN, result });

  assert.equal(
    await Chunk.countDocuments({ domain: DOMAIN, url: PAGE, source: 'scraped' }),
    0,
    'a page whose content moved into a group chunk must not keep a second copy under its own URL'
  );
  const survivors = await Chunk.find({ domain: DOMAIN, url: PAGE, source: { $ne: 'scraped' } }).lean();
  assert.deepEqual(
    survivors.map((c) => c.source).sort(),
    [...Chunk.PRESERVED_SOURCES].sort(),
    'clearing a page must still never touch owner-authored chunks'
  );
  const page = await ScrapedPage.findOne({ domain: DOMAIN, url: PAGE }).lean();
  assert.equal(page.contentHash, 'new', 'the page itself was read successfully, so its hash advances');
  assert.equal(page.chunkCount, 1, 'and it is credited for the group chunk it contributed to');
});

test('a page that produced no chunks because its FETCH came back empty keeps them', async () => {
  await seed();
  const result = {
    embeddedChunks: [],
    thinGroupChunks: [chunk(GROUP, 'new group card A + B', 'scraped', { sourceUrls: [`${GROUP}ann`, `${GROUP}bob`] })],
    thinGroupUrls: [GROUP],
    changedUrls: [PAGE],
    unchangedUrls: [UNCHANGED],
    failedUrls: [{ url: PAGE, reason: 'empty_after_render', status: null }],
    pageHashUpdates: [
      { url: PAGE, hash: 'new', priority: 'normal', usedPuppeteer: false, contentChanged: true },
    ],
  };
  await persistRescrapeResult({ domain: DOMAIN, result });

  const scraped = await Chunk.find({ domain: DOMAIN, url: PAGE, source: 'scraped' }).lean();
  assert.deepEqual(
    scraped.map((c) => c.content).sort(),
    ['old scraped body', 'second old scraped body'],
    'an empty render is a failed read, not an emptied page — the old chunks stand'
  );
});

// ── The clear has to be REACHABLE on a run that changed nothing else (LEO-162) ──
//
// Found by the grader of LEO-138. The clear above lives inside the loop over
// pageHashUpdates, and that loop used to be gated on `hasNormalChanges ||
// hasThinChanges` — the two chunk sets. A rescrape whose ONLY change is a page
// that now yields zero chunks has nothing in either set, so the loop never ran:
// the page kept its stale chunks AND its old contentHash, which meant the next
// run saw no change at all and never listed the page again. The gap could not
// heal itself; it recurred every night until somebody ran a full scrape.

test('a rescrape whose only change is a page that went empty still clears it', async () => {
  await seed();
  // Nothing in either chunk set — the page's text is gone, and no sibling
  // changed, so no group was rebuilt either.
  const result = {
    embeddedChunks: [], thinGroupChunks: [], thinGroupUrls: [],
    changedUrls: [PAGE], unchangedUrls: [UNCHANGED],
    pageHashUpdates: [
      { url: PAGE, hash: 'now-empty', priority: 'normal', usedPuppeteer: false, contentChanged: true },
    ],
  };
  await persistRescrapeResult({ domain: DOMAIN, result });

  assert.equal(
    await Chunk.countDocuments({ domain: DOMAIN, url: PAGE, source: 'scraped' }),
    0,
    'the page no longer says this, so the corpus must not either'
  );
  const page = await ScrapedPage.findOne({ domain: DOMAIN, url: PAGE }).lean();
  assert.equal(
    page.contentHash,
    'now-empty',
    'and the hash must advance, or the next run re-detects the same change for ever'
  );
  assert.ok(page.lastScrapedAt instanceof Date, 'the run looked at the page, so say so');
});

test('clearing the only changed page still spares owner-authored chunks', async () => {
  await seed();
  await persistRescrapeResult({
    domain: DOMAIN,
    result: {
      embeddedChunks: [], thinGroupChunks: [], thinGroupUrls: [],
      changedUrls: [PAGE], unchangedUrls: [UNCHANGED],
      pageHashUpdates: [{ url: PAGE, hash: 'now-empty', priority: 'normal', usedPuppeteer: false, contentChanged: true }],
    },
  });

  assert.equal(await Chunk.countDocuments({ domain: DOMAIN, url: PAGE, source: 'scraped' }), 0, 'precondition: the clear ran');
  const survivors = await Chunk.find({ domain: DOMAIN, url: PAGE, source: { $ne: 'scraped' } }).lean();
  assert.deepEqual(
    survivors.map((c) => c.source).sort(),
    [...Chunk.PRESERVED_SOURCES].sort(),
    'every preserved source must still be present'
  );
  assert.equal(await Chunk.countDocuments({ domain: DOMAIN, url: UNCHANGED }), 1, 'and the pages it did not touch are untouched');
});

test('the chunks such a run deletes are archived, even though changedUrls is empty', async () => {
  await seed();
  // A page that went THIN: rescrapeSite reports thin pages in pageHashUpdates
  // only — changedUrls is the non-thin set — and this run's group chunk came back
  // empty, so neither chunk set names the page either. Without the URL in the
  // snapshot this would be the run's one deletion with no restore path.
  const { snapshotId } = await persistRescrapeResult({
    domain: DOMAIN,
    result: {
      embeddedChunks: [], thinGroupChunks: [], thinGroupUrls: [],
      changedUrls: [], unchangedUrls: [UNCHANGED],
      pageHashUpdates: [{ url: PAGE, hash: 'went-thin', priority: 'normal', usedPuppeteer: false, contentChanged: true }],
    },
  });

  assert.ok(snapshotId, 'a run that deletes chunks must take a snapshot');
  const archived = await ArchivedChunk.find({ snapshotId }).lean();
  assert.deepEqual(
    archived.filter((c) => c.url === PAGE && c.source === 'scraped').map((c) => c.content).sort(),
    ['old scraped body', 'second old scraped body'],
    'both cleared chunks must be restorable'
  );
  assert.equal(await Chunk.countDocuments({ domain: DOMAIN, url: PAGE, source: 'scraped' }), 0);
  const snapshot = await ScrapeSnapshot.findById(snapshotId).lean();
  assert.ok(snapshot.affectedUrls.includes(PAGE));
});

test('a run whose only changed pages all failed to embed keeps their chunks and hashes', async () => {
  await seed();
  // The LEO-019 case, now that the loop is reachable: both chunk sets are empty
  // because every embed failed, so the loop runs and must take the skippedUrls
  // branch for the page rather than reading "no chunks" as "the page went empty".
  const before = await ScrapedPage.findOne({ domain: DOMAIN, url: PAGE }).lean();
  await persistRescrapeResult({
    domain: DOMAIN,
    result: {
      embeddedChunks: [], thinGroupChunks: [], thinGroupUrls: [],
      changedUrls: [PAGE], unchangedUrls: [UNCHANGED], skippedUrls: [PAGE],
      pageHashUpdates: [{ url: PAGE, hash: 'new', priority: 'normal', usedPuppeteer: false, contentChanged: true }],
    },
  });

  const scraped = await Chunk.find({ domain: DOMAIN, url: PAGE, source: 'scraped' }).lean();
  assert.deepEqual(
    scraped.map((c) => c.content).sort(),
    ['old scraped body', 'second old scraped body'],
    'an embedding failure is not an emptied page — the old chunks stand'
  );
  const page = await ScrapedPage.findOne({ domain: DOMAIN, url: PAGE }).lean();
  assert.equal(page.contentHash, 'old', 'and the hash must NOT advance, so the next run retries');
  assert.equal(page.chunkCount, before.chunkCount, 'nor may the count be written back as zero');
});

// --- the learned site-chrome cache (LEO-141/178) -----------------------------

// Blocks a previous, full crawl of this site learned to strip.
const FOOTER = 'Scratch Bakery · 123 Lititz Pike, Lancaster, PA 17601 · (717) 555-0142 · Mon - Sat 7 am - 2 pm';
const RECAPTCHA = 'This site is protected by reCAPTCHA and the Google Privacy Policy and Terms of Service apply.';

// That verdict as it sits on the entity, with a page count and a date from the
// crawl that reached it.
const LEARNED = {
  'siteChrome.fingerprints': [fingerprint(FOOTER), fingerprint(RECAPTCHA)],
  'siteChrome.blocks': [FOOTER, RECAPTCHA],
  'siteChrome.pageCount': 34,
  'siteChrome.at': new Date('2026-12-01T00:00:00.000Z'),
};

/**
 * The `siteChrome` report a crawl of `n` pages hands this module — built by the
 * REAL tracker rather than written out by hand, because the shape of an
 * under-floor report is exactly what LEO-178 changed, and a literal would be
 * asserting against itself. No page here repeats a block, so the only thing
 * separating the two cases is how many pages were read.
 */
function crawlOf(n) {
  const chrome = createChromeTracker({ known: LEARNED['siteChrome.fingerprints'], baseUrl: `https://${DOMAIN}` });
  chrome.note(Array.from({ length: n }, (_v, i) => ({
    url: `https://${DOMAIN}/p${i}`,
    text: `[H1] Page ${i}\n\nBody copy that belongs to page ${i} of this site and to no other page of it.`,
  })));
  return chrome.report();
}

test('a crawl under the site-page floor does not clear the stored chrome fingerprints', async () => {
  await seed();
  await Entity.updateOne({ domain: DOMAIN }, { $set: LEARNED });

  // Four pages read — a small site, a crawl where honorRobots disallowed most
  // paths, a night where fetches failed, a rescrape that stopped early. The
  // site-wide pass never engaged, so this crawl has no verdict to offer.
  // Writing its empty set would leave the preserved 'Site-wide info' chunk
  // standing (it is guarded by siteWideChunks.length > 0) with nothing
  // stripping the same text from the pages — the site's chrome embedded twice.
  const siteChrome = crawlOf(MIN_SITE_PAGES - 1);
  assert.equal(siteChrome.pageCount, MIN_SITE_PAGES - 1, 'precondition: an under-floor crawl');

  await persistRescrapeResult({ domain: DOMAIN, result: { ...RESULT, siteChrome } });

  const stored = (await Entity.findOne({ domain: DOMAIN }).lean()).siteChrome;
  assert.deepEqual(stored.fingerprints, LEARNED['siteChrome.fingerprints'],
    'a short crawl is not evidence that the learned set is wrong');
  assert.deepEqual(stored.blocks, LEARNED['siteChrome.blocks'], 'nor are the blocks behind it');
  assert.equal(stored.at.toISOString(), LEARNED['siteChrome.at'].toISOString(),
    'and `at` still says when the set was actually learned');
  assert.equal(stored.pageCount, MIN_SITE_PAGES - 1,
    "but the page count is this crawl's, or a held cache cannot be told from a confirmed one");
});

test('a crawl that reached the floor and found nothing does clear it', async () => {
  await seed();
  await Entity.updateOne({ domain: DOMAIN }, { $set: LEARNED });

  // Enough of the site read to say something, and what it says is that nothing
  // repeats any more: a site that redesigned or dropped its footer must not be
  // stuck with the old set.
  const siteChrome = crawlOf(MIN_SITE_PAGES);
  assert.deepEqual(siteChrome.fingerprints, [], 'precondition: a verdict, and an empty one');

  await persistRescrapeResult({ domain: DOMAIN, result: { ...RESULT, siteChrome } });

  const stored = (await Entity.findOne({ domain: DOMAIN }).lean()).siteChrome;
  assert.deepEqual(stored.fingerprints, [], 'the stored set is replaced in full');
  assert.deepEqual(stored.blocks, []);
  assert.equal(stored.pageCount, MIN_SITE_PAGES);
  assert.ok(stored.at > LEARNED['siteChrome.at'], 'this crawl learned it, so it is stamped now');
});
