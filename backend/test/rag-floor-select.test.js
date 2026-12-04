// Retrieval keeps the top 3 above a floor, not only what clears the bar (LEO-139).
//
// Phase 1 of retrieveContext was a hard cutoff: one hundredth under the
// entity's ragThreshold and Leo was told nothing matched at all. These tests
// pin the replacement rule at the decision point rag.js now calls —
// services/ragSelect.selectRelevant — and keep the two halves of it honest:
//
//   * everything at or above the threshold is still kept, unchanged;
//   * at most FLOOR_TOP_N more are added from [floor, threshold);
//   * nothing below the floor is EVER kept, which is what stops the floor from
//     turning "no match" into "here is some unrelated text".
//
// Pure — no DB, no network, no embedding call.

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.RAG_SELECT_LOG_LEVEL = process.env.RAG_SELECT_LOG_LEVEL || 'off';

const {
  selectRelevant,
  retrievalFloorFor,
  RETRIEVAL_FLOOR,
  FLOOR_TOP_N,
  DEFAULT_THRESHOLD,
} = require('../src/services/ragSelect');

// Chunks as $vectorSearch hands them over: a score and a url, descending.
const chunk = (score, url = `https://example.com/${score}`) => ({ score, url, content: `body ${score}` });
const scores = (result) => result.relevant.map((c) => c.score);

// ── the constants the item fixed ──────────────────────────────────────────────

test('the floor sits above the no-similarity point and below the band LEO-037 lost', () => {
  // 0.50 is "orthogonal" on the Atlas normalised scale (services/ragScore.js),
  // and the natural phrasings being lost scored 0.63-0.74.
  assert.ok(RETRIEVAL_FLOOR > 0.5, 'a floor at or below 0.50 would admit unrelated text');
  assert.ok(RETRIEVAL_FLOOR < 0.63, 'a floor above 0.63 would still lose the LEO-037 cluster');
  assert.equal(RETRIEVAL_FLOOR, 0.6);
  assert.equal(FLOOR_TOP_N, 3);
  assert.equal(DEFAULT_THRESHOLD, 0.75);
});

// ── the floor itself ─────────────────────────────────────────────────────────

test('retrievalFloorFor uses the constant for an ordinary threshold', () => {
  assert.equal(retrievalFloorFor(0.75), RETRIEVAL_FLOOR);
  assert.equal(retrievalFloorFor(0.95), RETRIEVAL_FLOOR);
  assert.equal(retrievalFloorFor(0.6), RETRIEVAL_FLOOR);
});

test('retrievalFloorFor clamps to a threshold below the floor', () => {
  // ragThreshold is valid down to 0.50 (models/Entity.js). A floor ABOVE the
  // entity's own bar would make retrieval stricter for the entities that
  // deliberately set it loose.
  assert.equal(retrievalFloorFor(0.5), 0.5);
  assert.equal(retrievalFloorFor(0.55), 0.55);
});

test('retrievalFloorFor falls back to the default threshold on a junk threshold', () => {
  for (const bad of [undefined, null, NaN, 'high', {}]) {
    assert.equal(retrievalFloorFor(bad), RETRIEVAL_FLOOR);
  }
});

test('retrievalFloorFor honours an explicit override, still clamped', () => {
  assert.equal(retrievalFloorFor(0.75, 0.68), 0.68);
  assert.equal(retrievalFloorFor(0.65, 0.68), 0.65);
});

// ── above the threshold: unchanged ───────────────────────────────────────────

test('every chunk at or above the threshold is kept, as before', () => {
  const result = selectRelevant(
    [chunk(0.91), chunk(0.83), chunk(0.76), chunk(0.75)],
    { threshold: 0.75 },
  );
  assert.deepEqual(scores(result), [0.91, 0.83, 0.76, 0.75]);
  assert.equal(result.aboveThreshold, 4);
  assert.equal(result.floorOnly, 0);
});

test('a score exactly ON the threshold is a primary hit, not a floor hit', () => {
  const result = selectRelevant([chunk(0.75)], { threshold: 0.75 });
  assert.equal(result.aboveThreshold, 1);
  assert.equal(result.floorOnly, 0);
});

test('above-threshold hits do not consume the floor cap', () => {
  const result = selectRelevant(
    [chunk(0.88), chunk(0.79), chunk(0.74), chunk(0.71), chunk(0.68), chunk(0.64)],
    { threshold: 0.75 },
  );
  // 2 primary + 3 floor = 5; the sixth clears the floor but the cap is full.
  assert.deepEqual(scores(result), [0.88, 0.79, 0.74, 0.71, 0.68]);
  assert.equal(result.aboveThreshold, 2);
  assert.equal(result.floorOnly, 3);
});

// ── the always-top-3 rule ────────────────────────────────────────────────────

test('with nothing above the threshold, the top 3 above the floor are passed', () => {
  const result = selectRelevant(
    [chunk(0.74), chunk(0.71), chunk(0.68), chunk(0.64), chunk(0.61)],
    { threshold: 0.75 },
  );
  assert.deepEqual(scores(result), [0.74, 0.71, 0.68]);
  assert.equal(result.aboveThreshold, 0);
  assert.equal(result.floorOnly, 3);
});

test('the top 3 are the highest 3, whatever order the caller hands over', () => {
  const result = selectRelevant(
    [chunk(0.61), chunk(0.74), chunk(0.64), chunk(0.71), chunk(0.68)],
    { threshold: 0.75 },
  );
  assert.deepEqual(scores(result), [0.74, 0.71, 0.68]);
});

test('fewer than 3 above the floor passes however many there are', () => {
  assert.deepEqual(scores(selectRelevant([chunk(0.7), chunk(0.55)], { threshold: 0.75 })), [0.7]);
  assert.deepEqual(scores(selectRelevant([chunk(0.7), chunk(0.65)], { threshold: 0.75 })), [0.7, 0.65]);
});

test('kept chunks come back in descending score order, so topScore is relevant[0]', () => {
  // rag.js returns `relevant[0].score` as topScore and packs context greedily
  // in this order.
  const result = selectRelevant([chunk(0.66), chunk(0.92), chunk(0.7)], { threshold: 0.75 });
  assert.deepEqual(scores(result), [0.92, 0.7, 0.66]);
});

// ── the floor is a floor ─────────────────────────────────────────────────────

test('a score exactly ON the floor is kept; one hundredth under is not', () => {
  assert.deepEqual(scores(selectRelevant([chunk(0.6)], { threshold: 0.75 })), [0.6]);
  assert.deepEqual(scores(selectRelevant([chunk(0.59)], { threshold: 0.75 })), []);
});

test('nothing below the floor is ever kept, however empty the result would be', () => {
  const result = selectRelevant(
    [chunk(0.59), chunk(0.52), chunk(0.41), chunk(0.2)],
    { threshold: 0.75 },
  );
  assert.deepEqual(scores(result), []);
  assert.equal(result.floorOnly, 0);
  // An empty `relevant` is still the no-context path in rag.js — the floor
  // buys a hedged answer from a weak page, never an invented one.
});

test('an entity threshold below the floor keeps its own bar as the floor', () => {
  // threshold 0.50 clamps the floor to 0.50: the sub-threshold band is empty,
  // so every kept chunk is a primary hit and nothing weaker sneaks in.
  const result = selectRelevant(
    [chunk(0.62), chunk(0.55), chunk(0.5), chunk(0.49)],
    { threshold: 0.5 },
  );
  assert.deepEqual(scores(result), [0.62, 0.55, 0.5]);
  assert.equal(result.floor, 0.5);
  assert.equal(result.aboveThreshold, 3);
  assert.equal(result.floorOnly, 0);
});

// ── shape and junk input ─────────────────────────────────────────────────────

test('no chunks in, nothing out', () => {
  for (const input of [[], undefined, null, 'nope']) {
    const result = selectRelevant(input, { threshold: 0.75 });
    assert.deepEqual(result.relevant, []);
    assert.equal(result.threshold, 0.75);
    assert.equal(result.floor, RETRIEVAL_FLOOR);
  }
});

test('a missing threshold falls back to the default, not to undefined', () => {
  const result = selectRelevant([chunk(0.8), chunk(0.7)], {});
  assert.equal(result.threshold, DEFAULT_THRESHOLD);
  assert.deepEqual(scores(result), [0.8, 0.7]);
  assert.equal(selectRelevant([chunk(0.8)]).threshold, DEFAULT_THRESHOLD);
});

test('a chunk with no usable score is treated as 0 and dropped, never thrown on', () => {
  const result = selectRelevant(
    [chunk(0.8), { url: 'https://example.com/no-score' }, { url: 'https://example.com/nan', score: NaN }],
    { threshold: 0.75 },
  );
  assert.deepEqual(scores(result), [0.8]);
});

test('the kept chunks are the caller\'s own objects, not copies', () => {
  // rag.js reads content/url/source/_id off them straight afterwards.
  const a = chunk(0.9);
  const b = chunk(0.7);
  const result = selectRelevant([a, b], { threshold: 0.75 });
  assert.equal(result.relevant[0], a);
  assert.equal(result.relevant[1], b);
});

test('the input array is not mutated by the sort', () => {
  const input = [chunk(0.66), chunk(0.92), chunk(0.7)];
  const order = input.map((c) => c.score);
  selectRelevant(input, { threshold: 0.75 });
  assert.deepEqual(input.map((c) => c.score), order);
});

// ── the recorded misses this item exists for ─────────────────────────────────

test('the 2026-11-14 gbclancaster.org service-times chunk is now retrieved', () => {
  // 0.709 on the chunk that HELD the answer, recorded as a miss under the hard
  // cutoff at the default 0.75.
  const answer = chunk(0.709, 'https://gbclancaster.org/visit');
  const before = [answer].filter((c) => c.score >= 0.75);
  assert.deepEqual(before, [], 'the hard cutoff dropped it');
  const after = selectRelevant([answer], { threshold: 0.75 });
  assert.deepEqual(scores(after), [0.709]);
  assert.equal(after.floorOnly, 1, 'and it arrives as a floor hit, so Leo hedges');
});

test('the LEO-037 0.63-0.74 cluster comes back; the sub-floor tail still does not', () => {
  const cluster = [0.74, 0.72, 0.709, 0.68, 0.655, 0.63].map((s) => chunk(s));
  const tail = [0.58, 0.51].map((s) => chunk(s));
  const result = selectRelevant([...cluster, ...tail], { threshold: 0.75 });
  assert.deepEqual(scores(result), [0.74, 0.72, 0.709]);
  assert.equal(result.relevant.length, FLOOR_TOP_N);
});

// ── rerank order (LEO-140) ───────────────────────────────────────────────────

test('preserveOrder keeps the caller\'s order instead of re-sorting by score', () => {
  // What the reranker hands over: the chunk holding the answer first, even
  // though vector search scored the stale page higher.
  const reranked = [chunk(0.709, 'https://x/service-times'), chunk(0.74, 'https://x/holy-week')];
  const result = selectRelevant(reranked, { threshold: 0.75, preserveOrder: true });
  assert.deepEqual(result.relevant.map((c) => c.url), ['https://x/service-times', 'https://x/holy-week']);
  // Without it the sort puts the higher vector score back on top.
  const sorted = selectRelevant(reranked, { threshold: 0.75 });
  assert.deepEqual(sorted.relevant.map((c) => c.url), ['https://x/holy-week', 'https://x/service-times']);
});

test('preserveOrder gives the floor slots to the reranker\'s pick, not the top scorers', () => {
  // Five chunks in the weak band, in rerank order — the reranker's best three
  // are NOT the three highest vector scores.
  const reranked = [chunk(0.62), chunk(0.61), chunk(0.74), chunk(0.73), chunk(0.72)];
  const result = selectRelevant(reranked, { threshold: 0.75, preserveOrder: true });
  assert.equal(result.relevant.length, FLOOR_TOP_N);
  assert.deepEqual(scores(result), [0.62, 0.61, 0.74]);
  assert.equal(result.floorOnly, FLOOR_TOP_N);
  assert.equal(result.aboveThreshold, 0);
});

test('preserveOrder does not stop at the first chunk below the floor', () => {
  // The early exit is only sound for a score-descending list: in rerank order a
  // weak chunk says nothing about the ones behind it.
  const reranked = [chunk(0.80), chunk(0.42), chunk(0.78), chunk(0.30), chunk(0.65)];
  const result = selectRelevant(reranked, { threshold: 0.75, preserveOrder: true });
  assert.deepEqual(scores(result), [0.80, 0.78, 0.65]);
  assert.equal(result.aboveThreshold, 2);
  assert.equal(result.floorOnly, 1);
});

test('preserveOrder changes WHICH chunks are kept, never the bars', () => {
  // Nothing below the floor is kept, the cap still holds, and the floor is
  // still the Atlas-scale constant — reranking must not loosen the gate.
  const reranked = [chunk(0.59), chunk(0.58), chunk(0.57), chunk(0.56)];
  const result = selectRelevant(reranked, { threshold: 0.75, preserveOrder: true });
  assert.equal(result.relevant.length, 0, 'unrelated text stays unrelated in any order');
  assert.equal(result.floor, RETRIEVAL_FLOOR);

  const many = [0.70, 0.69, 0.68, 0.67, 0.66].map((s) => chunk(s));
  const capped = selectRelevant(many, { threshold: 0.75, preserveOrder: true });
  assert.equal(capped.relevant.length, FLOOR_TOP_N, 'the cap is not a property of the order');
});

test('preserveOrder is off by default, so retrieval without a reranker is unchanged', () => {
  const unsorted = [chunk(0.65), chunk(0.90), chunk(0.80)];
  assert.deepEqual(scores(selectRelevant(unsorted, { threshold: 0.75 })), [0.90, 0.80, 0.65]);
  assert.deepEqual(scores(selectRelevant(unsorted, { threshold: 0.75, preserveOrder: false })), [0.90, 0.80, 0.65]);
});
