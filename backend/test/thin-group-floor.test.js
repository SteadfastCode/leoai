// Thin-page group chunks against the LEO-136 near-empty floor (LEO-166).
//
// Multi-URL grouping (LEO-083) exists for one reason: a staff page carrying
// nothing but a name, a title and an email is too thin to embed on its own, so
// the cards are packed into one chunk filed under the parent URL. The near-empty
// rule then measures that chunk with every card's '[Source: …]' line discounted
// as provenance — correct for provenance, but it leaves a one-card group
// measured as its [H1] plus a line of body: 25 chars against a floor of 40. The
// chunk was dropped before embedding and the staff member left the KB.
//
// Two short names ('[H1] Al Ng [H1] Bo Vo', 21 chars) measure short as well, so
// the bug was never only about single-card groups. The existing crawl-filter
// test used a two-card group with full names and emails (42+ chars), which is
// why nothing noticed.
//
// On rescrape the drop compounds: the member page is in pageHashUpdates either
// way, so its stored contentHash is written forward while its text never
// reached a chunk. The next crawl sees an unchanged page, never rebuilds the
// group, and the loss is permanent. Where the group URL is also a page this run
// rewrote, the stale group chunks at that URL are deleted too.
//
// These assertions deliberately span both modules — buildGroupChunks builds the
// chunk, crawlFilter decides whether it is worth embedding, and embedThinPageGroups
// is the composition of exactly those two calls. Each half passes its own tests
// while the pipeline between them drops the chunk. Pure functions: no DB, no network.

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildGroupChunks } = require('../src/services/scraper');
const { chunkBody, dropNearEmptyChunks, isNearEmptyChunk, MIN_CHUNK_BODY } = require('../src/services/crawlFilter');

process.env.CRAWL_FILTER_LOG_LEVEL = 'off';

const GROUP = 'https://gbc.test/staff/';

// What extractStructuredText emits for a staff card: an [H1] paragraph and the
// email as a semantic block ([SB], 4-char keepPara floor). Mirrors the fixtures
// in boilerplate.test.js.
const BOB = { url: 'https://gbc.test/staff/bob-lee', text: ['[H1] Bob Lee', '[SB]bob@gbc.test'].join('\n\n') };
const AL  = { url: 'https://gbc.test/staff/al-ng',  text: '[H1] Al Ng' };
const BO  = { url: 'https://gbc.test/staff/bo-vo',  text: '[H1] Bo Vo' };

// A page that rendered nothing a visitor could be told: no heading, and a
// paragraph under keepPara's 20-char floor. This is the LEO-136 shape.
const EMPTY = { url: 'https://gbc.test/staff/tbd', text: 'Cart' };

test('a one-card staff group measures under the near-empty floor', () => {
  const [chunk] = buildGroupChunks(GROUP, [BOB], {});
  assert.ok(chunk, 'expected one group chunk');
  assert.equal(chunkBody(chunk.content), '[H1] Bob Lee bob@gbc.test');
  assert.ok(
    chunkBody(chunk.content).length < MIN_CHUNK_BODY,
    `the fixture must measure under the ${MIN_CHUNK_BODY}-char floor or it proves nothing`,
  );
  assert.equal(isNearEmptyChunk(chunk.content), true, 'the text alone measures short');
  assert.equal(chunk.minBodyExempt, true, 'and the builder says so to the filter');
});

test('so the filter keeps it: the staff member still reaches the embedder', () => {
  const chunks = buildGroupChunks(GROUP, [BOB], {});
  assert.deepEqual(dropNearEmptyChunks(chunks), chunks);
  // Without the flag this is the regression — the card disappears from the KB.
  assert.deepEqual(dropNearEmptyChunks(chunks.map((c) => ({ ...c, minBodyExempt: false }))), []);
});

test('two cards with short names and no email are kept as well', () => {
  const chunks = buildGroupChunks(GROUP, [AL, BO], {});
  assert.equal(chunks.length, 1);
  assert.equal(chunkBody(chunks[0].content), '[H1] Al Ng [H1] Bo Vo');
  assert.ok(chunkBody(chunks[0].content).length < MIN_CHUNK_BODY, 'a two-card group can measure short too');
  assert.deepEqual(dropNearEmptyChunks(chunks), chunks);
});

test('every chunk a group produces carries the flag, not just the small ones', () => {
  // Enough cards to fill more than one CHUNK_TARGET-sized chunk, so the flag is
  // asserted on the packed chunks and on the short trailing one alike.
  const pages = Array.from({ length: 40 }, (_, i) => ({
    url: `https://gbc.test/staff/person-${i}`,
    text: [`[H1] Person Number ${i}`, `[SB]person${i}@gbc.test`, '[SB]Associate Pastor of Something Particular'].join('\n\n'),
  }));
  const chunks = buildGroupChunks(GROUP, pages, {});
  assert.ok(chunks.length > 1, 'the fixture must pack into more than one chunk');
  for (const c of chunks) assert.equal(c.minBodyExempt, true);
  assert.deepEqual(dropNearEmptyChunks(chunks), chunks);
});

test('a group whose every card rendered no text at all is still dropped (LEO-136)', () => {
  const chunks = buildGroupChunks(GROUP, [EMPTY], {});
  assert.equal(chunks.length, 1, 'the builder still builds it');
  assert.equal(chunkBody(chunks[0].content), '', 'its whole content is two URLs');
  assert.equal(chunks[0].minBodyExempt, true, 'flagged like any group chunk');
  assert.deepEqual(dropNearEmptyChunks(chunks), [], 'short on purpose is not empty on purpose');
});

test('one real card rescues the group it shares with an empty one', () => {
  const chunks = buildGroupChunks(GROUP, [EMPTY, BOB], {});
  assert.equal(chunks.length, 1);
  const kept = dropNearEmptyChunks(chunks);
  assert.deepEqual(kept, chunks);
  assert.match(kept[0].content, /Bob Lee/);
});

test('the kept chunk is filed under the group URL, so the rescrape replace has something to write', () => {
  // scrapePersist calls replaceGroupChunksForUrl(domain, groupUrl, chunksForThatUrl)
  // and returns early on an empty list; the member page's hash is written forward
  // regardless. A chunk keyed to the group URL and naming its members is what
  // pairs the two halves up.
  const [chunk] = dropNearEmptyChunks(buildGroupChunks(GROUP, [BOB], {}));
  assert.ok(chunk, 'the group must produce a chunk to write');
  assert.equal(chunk.url, GROUP);
  assert.deepEqual(chunk.sourceUrls, [BOB.url]);
  assert.ok(chunk.sourceUrls.some((u) => u !== chunk.url), 'and reads as group-owned to the scoped delete');
});
