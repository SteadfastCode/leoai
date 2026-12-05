// Standalone hours chunk builder (LEO-018).
//
// Pure-function tests — no DB, no network. The day/time paragraph fixtures
// mirror what extractStructuredText + keepPara actually emit for real footer
// hours (verified against dosiedough.com's live homepage HTML).

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildHoursChunk } = require('../src/services/hoursChunk');
// The near-empty tests below cross modules on purpose — see their header.
const { chunkText } = require('../src/services/scraper');
const { chunkBody, dropNearEmptyChunks, MIN_CHUNK_BODY } = require('../src/services/crawlFilter');

process.env.CRAWL_FILTER_LOG_LEVEL = 'off';

const URL = 'https://example.com';

test('dosiedough footer pattern: day-only line paired with following time line', () => {
  const paras = ['Hours', 'Monday - Saturday', '7 am - 2 pm', 'Sunday', '8 am - 2 pm'];
  const chunk = buildHoursChunk(paras, URL);
  assert.ok(chunk, 'expected a chunk');
  assert.match(chunk.content, /^\[Source: https:\/\/example\.com\]\n\[H2\] Hours\n/);
  assert.match(chunk.content, /Monday - Saturday: 7 am - 2 pm/);
  assert.match(chunk.content, /Sunday: 8 am - 2 pm/);
  assert.equal(chunk.label, 'Hours');
  assert.equal(chunk.sectionH2, 'Hours');
  assert.deepEqual(chunk.sourceUrls, [URL]);
});

test('single-line day+time paragraphs are kept as-is', () => {
  const paras = ['Open Monday through Friday 8:00 am to 5:00 pm'];
  const chunk = buildHoursChunk(paras, URL);
  assert.ok(chunk);
  assert.match(chunk.content, /Open Monday through Friday 8:00 am to 5:00 pm/);
});

test('day paired with a Closed line, alongside a real time range', () => {
  const paras = ['Monday - Saturday', '7 am - 2 pm', 'Sunday', 'Closed'];
  const chunk = buildHoursChunk(paras, URL);
  assert.ok(chunk);
  assert.match(chunk.content, /Sunday: Closed/);
});

test('closed-only with no time range anywhere returns null', () => {
  assert.equal(buildHoursChunk(['Sunday', 'Closed'], URL), null);
});

test('time range without any day word returns null', () => {
  assert.equal(buildHoursChunk(['7 am - 2 pm', 'Come visit us!'], URL), null);
});

test('day names in prose paragraphs (over 80 chars) are ignored', () => {
  const paras = [
    'Join us every Sunday for our weekly community brunch, where friends and neighbors gather from 9 am - 2 pm for pastries.',
  ];
  assert.equal(buildHoursChunk(paras, URL), null);
});

test('bare numeric ranges do not count as time ranges', () => {
  // "10 - 12" without a closing meridiem must not match (scores, quantities)
  assert.equal(buildHoursChunk(['Monday', '10 - 12'], URL), null);
});

test('testimonial and menu content produces no chunk', () => {
  const paras = [
    '"Dosie Dough serves the highest quality European-style breads!"',
    'Latte 3.25',
    '45 S Broad St',
    '(717) 626 - 2266',
  ];
  assert.equal(buildHoursChunk(paras, URL), null);
});

test('empty input returns null', () => {
  assert.equal(buildHoursChunk([], URL), null);
});

test('heading-marker paragraphs are never treated as hours lines', () => {
  const paras = ['[H2] Sunday Services', 'Monday - Friday', '9 am - 5 pm'];
  const chunk = buildHoursChunk(paras, URL);
  assert.ok(chunk);
  assert.ok(!chunk.content.includes('[H2] Sunday Services'), 'H2 marker line must not be swept in');
  assert.match(chunk.content, /Monday - Friday: 9 am - 5 pm/);
});

// ── The chunk has to survive the LEO-136 near-empty drop (LEO-165) ───────
//
// embedPageData runs crawlFilter's dropNearEmptyChunks over chunkText's output,
// and that list includes the chunk this module appends. chunkBody() discounts
// the leading '[Source: …]' / '[H2] Hours' header as provenance, so a site that
// states its hours in ONE day/time line — the dosiedough.com shape this module
// was written for — had 30 chars of body against a floor of 40 and lost the
// chunk before it was ever embedded, taking the documented top Known Issue
// ('RAG misses what are your hours?') back with it. Only sites with two or more
// paired lines kept it, which is why nothing here noticed.
//
// These assertions deliberately span both modules: each half passes its own
// tests while the pipeline between them drops the chunk.

test('a single-pair footer leaves a body under the near-empty floor', () => {
  const chunk = buildHoursChunk(['Monday - Saturday', '7 am - 2 pm'], URL);
  assert.ok(chunk, 'expected a chunk');
  assert.equal(chunkBody(chunk.content), 'Monday - Saturday: 7 am - 2 pm');
  assert.ok(
    chunkBody(chunk.content).length < MIN_CHUNK_BODY,
    `the fixture must measure under the ${MIN_CHUNK_BODY}-char floor or it proves nothing`,
  );
  assert.equal(chunk.minBodyExempt, true, 'and says so to the filter');
});

test('so the filter keeps it: a one-line hours table still reaches the embedder', () => {
  const chunk = buildHoursChunk(['Monday - Saturday', '7 am - 2 pm'], URL);
  assert.deepEqual(dropNearEmptyChunks([chunk]), [chunk]);
});

test('end to end: chunkText appends the hours chunk and the embed filter keeps it', () => {
  // Extracted-page shape: [SB] block markers, blank-line-separated paragraphs,
  // the footer hours arriving as one <br>-joined paragraph (LEO-143).
  const text = [
    '[H1] Dosie Dough',
    'A family bakery in Lititz turning out European-style breads, pastries and cakes every morning.',
    '[SB]Monday - Saturday\n7 am - 2 pm',
  ].join('\n\n');

  const chunks = chunkText(text, 'https://dosiedough.test/');
  const hours = chunks.filter((c) => c.label === 'Hours');
  assert.equal(hours.length, 1, 'chunkText built one');

  const kept = dropNearEmptyChunks(chunks);
  assert.deepEqual(kept.filter((c) => c.label === 'Hours'), hours, 'and it is still there at embed time');
  assert.equal(kept.length, chunks.length, 'the page chunk is unaffected');
});
