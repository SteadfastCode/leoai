// Snapshot restore: page rows marked stale, insert before delete (LEO-173).
//
// Two halves, both over the REAL code:
//
//   * planRestorePageUpdates() with no database at all — it is pure, and the one
//     thing that must never slip is an op with an empty filter, which would
//     rewrite every page row in the collection.
//   * restoreArchivedChunks() against an in-memory MongoDB, the same harness
//     scrape-persist.test.js uses. The assertions are about ORDER: the insert
//     is issued first, the page never carries zero chunks while the restore
//     runs, and an insertMany that throws leaves the pre-restore chunks alone.
//
// Run: `yarn test` (node --test).

const test = require('node:test');
const assert = require('node:assert/strict');

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const Chunk = require('../src/models/Chunk');
const ScrapedPage = require('../src/models/ScrapedPage');
const {
  planRestorePageUpdates,
  restoreArchivedChunks,
  restoredHash,
  RESTORED_HASH_PREFIX,
} = require('../src/services/scrapePersist');
const { hashContent } = require('../src/services/scraper');

const DOMAIN = 'restore.leo-nightly.test';
const PAGE = `https://${DOMAIN}/about`;
const OTHER = `https://${DOMAIN}/hours`;
const GROUP = `https://${DOMAIN}/staff/`;
const SNAP = new mongoose.Types.ObjectId();

const EMB = [0.1, 0.2];
const archivedChunk = (url, content, extra = {}) =>
  ({ domain: DOMAIN, url, content, embedding: EMB, source: 'scraped', sourceUrls: [url], ...extra });

// --- the pure planner, no database ------------------------------------------

test('planner produces one stale-marking update per restored page URL', () => {
  const ops = planRestorePageUpdates({
    domain: DOMAIN,
    snapshotId: SNAP,
    chunks: [archivedChunk(PAGE, 'a'), archivedChunk(PAGE, 'b'), archivedChunk(OTHER, 'c')],
  });

  assert.equal(ops.length, 2);
  const byUrl = Object.fromEntries(ops.map((o) => [o.updateOne.filter.url, o.updateOne.update.$set]));
  assert.deepEqual(Object.keys(byUrl).sort(), [PAGE, OTHER].sort());
  assert.equal(byUrl[PAGE].chunkCount, 2, 'chunkCount is re-tallied from what was actually restored');
  assert.equal(byUrl[OTHER].chunkCount, 1);
  for (const set of Object.values(byUrl)) {
    assert.equal(set.contentHash, restoredHash(SNAP));
    assert.equal(set.chromeStamp, '', 'the stamp described the rolled-back chunks');
  }
});

test('the sentinel hash is outside hashContent()’s range, so the page reads as changed', () => {
  const sentinel = restoredHash(SNAP);
  assert.ok(sentinel.startsWith(RESTORED_HASH_PREFIX));
  assert.ok(sentinel.length > 0, 'contentHash is required:true — the sentinel may never be empty');
  assert.ok(!/^[0-9a-f]{64}$/.test(sentinel), 'a sha256 hex digest could collide with it');
  assert.notEqual(sentinel, hashContent('any page text at all'));
});

test('planner never yields an empty filter', () => {
  const ops = planRestorePageUpdates({
    domain: DOMAIN,
    snapshotId: SNAP,
    chunks: [archivedChunk(PAGE, 'a'), { domain: DOMAIN, content: 'no url at all' }, null],
  });
  assert.equal(ops.length, 1);
  for (const op of ops) {
    assert.ok(op.updateOne.filter.domain, 'every filter is scoped to a domain');
    assert.ok(op.updateOne.filter.url, 'every filter names one url');
    assert.equal(op.updateOne.upsert, undefined, 'a retired page row is not this handler’s to recreate');
  }
  assert.deepEqual(planRestorePageUpdates({ snapshotId: SNAP, chunks: [archivedChunk(PAGE, 'a')] }), []);
  assert.deepEqual(planRestorePageUpdates({ domain: DOMAIN, chunks: [archivedChunk(PAGE, 'a')] }), []);
});

test('planner returns nothing at all for empty input', () => {
  assert.deepEqual(planRestorePageUpdates({ domain: DOMAIN, snapshotId: SNAP, chunks: [] }), []);
  assert.deepEqual(planRestorePageUpdates({ domain: DOMAIN, snapshotId: SNAP }), []);
});

// --- group chunks: mark the members, not the synthetic key (LEO-183) --------
//
// A group chunk's text IS its member pages' text. Leaving the members unmarked
// made a restore permanent: each kept the contentHash the rolled-back crawl
// wrote, so the next smart rescrape read them as unchanged, never rebuilt the
// group, and the older grouped text stayed in the corpus indefinitely.

const setsByUrl = (ops) => Object.fromEntries(ops.map((o) => [o.updateOne.filter.url, o.updateOne.update.$set]));

test('planner marks every member page of a restored group chunk, and not the synthetic key', () => {
  const ops = planRestorePageUpdates({
    domain: DOMAIN,
    snapshotId: SNAP,
    chunks: [archivedChunk(GROUP, 'ann + bob + cid', {
      sourceUrls: [`${GROUP}ann`, `${GROUP}bob`, `${GROUP}cid`],
    })],
  });

  const byUrl = setsByUrl(ops);
  assert.deepEqual(
    Object.keys(byUrl).sort(),
    [`${GROUP}ann`, `${GROUP}bob`, `${GROUP}cid`].sort(),
    'one op per member page; the group key is synthetic and no page row describes it'
  );
  assert.equal(ops.length, 3);
  for (const set of Object.values(byUrl)) {
    assert.equal(set.contentHash, restoredHash(SNAP), 'the next rescrape must re-read the member and rebuild the group');
    assert.equal(set.chromeStamp, '');
    assert.equal(set.chunkCount, 1, 'tallyChunkCounts credits each member of the group chunk once');
  }
});

test('planner writes one op, not two, when the group url is itself a member (LEO-163)', () => {
  const ops = planRestorePageUpdates({
    domain: DOMAIN,
    snapshotId: SNAP,
    chunks: [archivedChunk(GROUP, 'the listing page + ann', { sourceUrls: [GROUP, `${GROUP}ann`] })],
  });

  const atGroup = ops.filter((o) => o.updateOne.filter.url === GROUP);
  assert.equal(atGroup.length, 1, 'the group url is a member here — marked once, never twice');
  assert.equal(atGroup[0].updateOne.update.$set.contentHash, restoredHash(SNAP));
  assert.equal(atGroup[0].updateOne.update.$set.chunkCount, 1);
  assert.deepEqual(ops.map((o) => o.updateOne.filter.url).sort(), [GROUP, `${GROUP}ann`].sort());
});

test('planner credits a member folded into two group chunks with chunkCount 2', () => {
  const ops = planRestorePageUpdates({
    domain: DOMAIN,
    snapshotId: SNAP,
    chunks: [
      archivedChunk(GROUP, 'card pack 1', { sourceUrls: [`${GROUP}ann`, `${GROUP}bob`] }),
      archivedChunk(GROUP, 'card pack 2', { sourceUrls: [`${GROUP}ann`] }),
    ],
  });

  const byUrl = setsByUrl(ops);
  assert.equal(byUrl[`${GROUP}ann`].chunkCount, 2, 'ann contributed to both packed group chunks');
  assert.equal(byUrl[`${GROUP}bob`].chunkCount, 1);
  assert.equal(ops.length, 2, 'two group chunks over two member pages are still two page rows');
});

test('planner writes both halves of a snapshot mixing normal and group chunks', () => {
  const ops = planRestorePageUpdates({
    domain: DOMAIN,
    snapshotId: SNAP,
    chunks: [
      archivedChunk(PAGE, 'a'),
      archivedChunk(PAGE, 'b'),
      archivedChunk(GROUP, 'ann + bob', { sourceUrls: [`${GROUP}ann`, `${GROUP}bob`] }),
    ],
  });

  const byUrl = setsByUrl(ops);
  assert.deepEqual(Object.keys(byUrl).sort(), [PAGE, `${GROUP}ann`, `${GROUP}bob`].sort());
  assert.equal(byUrl[PAGE].chunkCount, 2, 'the normal page keeps its own per-url count');
  assert.equal(byUrl[`${GROUP}ann`].chunkCount, 1);
  for (const op of ops) {
    assert.ok(op.updateOne.filter.domain && op.updateOne.filter.url, 'never an empty filter');
    assert.equal(op.updateOne.upsert, undefined, 'a member row the rolled-back crawl created is LEO-138’s to put back');
  }
});

test('planner yields no empty filter and no upsert for malformed group chunks', () => {
  const ops = planRestorePageUpdates({
    domain: DOMAIN,
    snapshotId: SNAP,
    chunks: [
      archivedChunk(GROUP, 'blanks in sourceUrls', { sourceUrls: ['', null, `${GROUP}ann`] }),
      { domain: DOMAIN, content: 'no url at all', sourceUrls: [`${GROUP}bob`] },
      null,
    ],
  });
  assert.deepEqual(ops.map((o) => o.updateOne.filter.url), [`${GROUP}ann`]);
  for (const op of ops) {
    assert.ok(op.updateOne.filter.domain, 'every filter is scoped to a domain');
    assert.ok(op.updateOne.filter.url, 'every filter names one url');
    assert.equal(op.updateOne.upsert, undefined);
  }
});

// --- the applier, against an in-memory MongoDB -------------------------------

let mongod;

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

test.after(async () => {
  await Promise.all([Chunk.deleteMany({ domain: DOMAIN }), ScrapedPage.deleteMany({ domain: DOMAIN })]);
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

test.beforeEach(async () => {
  await Promise.all([Chunk.deleteMany({ domain: DOMAIN }), ScrapedPage.deleteMany({ domain: DOMAIN })]);
  await Chunk.insertMany([
    { domain: DOMAIN, url: PAGE, content: 'bad crawl body', embedding: EMB, source: 'scraped' },
    { domain: DOMAIN, url: PAGE, content: 'manual note', embedding: EMB, source: 'manual' },
  ]);
  await ScrapedPage.create({
    domain: DOMAIN,
    url: PAGE,
    contentHash: hashContent('the text the bad crawl read'),
    chunkCount: 1,
    chromeStamp: 'deadbeefdeadbeef',
  });
});

const ARCHIVED = [archivedChunk(PAGE, 'good old body A'), archivedChunk(PAGE, 'good old body B')];

test('a restore marks the page stale, re-tallies chunkCount and clears the stamp', async () => {
  const out = await restoreArchivedChunks({ domain: DOMAIN, snapshotId: SNAP, archived: ARCHIVED });
  assert.equal(out.restored, 2);
  assert.equal(out.pagesMarked, 1);

  const row = await ScrapedPage.findOne({ domain: DOMAIN, url: PAGE }).lean();
  assert.equal(row.contentHash, restoredHash(SNAP), 'the next rescrape must read this page as changed');
  assert.equal(row.chunkCount, 2);
  assert.equal(row.chromeStamp, '');

  const live = await Chunk.find({ domain: DOMAIN, url: PAGE }).lean();
  assert.deepEqual(
    live.map((c) => c.content).sort(),
    ['good old body A', 'good old body B', 'manual note'],
    'the rolled-back body is gone, the restored ones are present, preserved sources survive'
  );
});

test('the insert is issued before the delete, and the page never carries zero chunks', async () => {
  const order = [];
  const liveMidRestore = [];
  const realInsert = Chunk.insertMany.bind(Chunk);
  const realDelete = Chunk.deleteMany.bind(Chunk);
  Chunk.insertMany = async (...args) => { order.push('insert'); return realInsert(...args); };
  Chunk.deleteMany = async (...args) => {
    order.push('delete');
    liveMidRestore.push(await Chunk.countDocuments({ domain: DOMAIN, url: PAGE, source: 'scraped' }));
    return realDelete(...args);
  };

  try {
    await restoreArchivedChunks({ domain: DOMAIN, snapshotId: SNAP, archived: ARCHIVED });
  } finally {
    Chunk.insertMany = realInsert;
    Chunk.deleteMany = realDelete;
  }

  assert.deepEqual(order, ['insert', 'delete'], 'delete-before-insert leaves the page empty for the duration');
  assert.ok(liveMidRestore.every((n) => n > 0), `page had no scraped chunks mid-restore: ${liveMidRestore}`);
});

test('an insertMany that throws leaves the pre-restore chunks in place', async () => {
  const realInsert = Chunk.insertMany.bind(Chunk);
  Chunk.insertMany = async () => { throw new Error('write failed'); };

  try {
    await assert.rejects(
      () => restoreArchivedChunks({ domain: DOMAIN, snapshotId: SNAP, archived: ARCHIVED }),
      /write failed/
    );
  } finally {
    Chunk.insertMany = realInsert;
  }

  const live = await Chunk.find({ domain: DOMAIN, url: PAGE }).lean();
  assert.deepEqual(
    live.map((c) => c.content).sort(),
    ['bad crawl body', 'manual note'],
    'a failed restore must not destroy what it could not replace'
  );
  const row = await ScrapedPage.findOne({ domain: DOMAIN, url: PAGE }).lean();
  assert.notEqual(row.contentHash, restoredHash(SNAP), 'nothing was restored, so nothing is stale');
  assert.equal(row.chromeStamp, 'deadbeefdeadbeef');
});

test('an empty archive writes nothing', async () => {
  const out = await restoreArchivedChunks({ domain: DOMAIN, snapshotId: SNAP, archived: [] });
  assert.deepEqual(out, { restored: 0, deleted: 0, urls: [], pagesMarked: 0, memberRowsMarked: 0, groupKeysUnmarked: 0 });
  const row = await ScrapedPage.findOne({ domain: DOMAIN, url: PAGE }).lean();
  assert.notEqual(row.contentHash, restoredHash(SNAP));
});

test('restoring a group chunk marks its member rows and creates none for the synthetic key', async () => {
  const ANN = `${GROUP}ann`;
  const BOB = `${GROUP}bob`;
  for (const url of [ANN, BOB]) {
    await ScrapedPage.create({
      domain: DOMAIN,
      url,
      contentHash: hashContent(`the ${url} text the bad crawl read`),
      chunkCount: 0,
      chromeStamp: 'deadbeefdeadbeef',
    });
  }

  const out = await restoreArchivedChunks({
    domain: DOMAIN,
    snapshotId: SNAP,
    archived: [archivedChunk(GROUP, 'ann + bob cards', { sourceUrls: [ANN, BOB] })],
  });

  assert.equal(out.restored, 1);
  assert.equal(out.pagesMarked, 2, 'both member rows, not the group key');
  assert.equal(out.memberRowsMarked, 2);
  assert.equal(out.groupKeysUnmarked, 1, 'the synthetic key marked nothing of its own');

  for (const url of [ANN, BOB]) {
    const row = await ScrapedPage.findOne({ domain: DOMAIN, url }).lean();
    assert.equal(row.contentHash, restoredHash(SNAP), `${url} must re-read on the next rescrape so the group is rebuilt`);
    assert.equal(row.chunkCount, 1);
    assert.equal(row.chromeStamp, '');
  }

  assert.equal(
    await ScrapedPage.countDocuments({ domain: DOMAIN, url: GROUP }),
    0,
    'no page row is invented at the synthetic group key'
  );
});
