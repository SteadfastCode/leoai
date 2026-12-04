// Low-confidence hedging band (LEO-038).
//
// The band decision is pure (topScore, threshold, band width) — no DB, no
// model call. The hint injection itself lives in claude.js and rides on the
// model's behavior; only the decision is asserted here.
//
// Run: `yarn test` (node --test).

const test = require('node:test');
const assert = require('node:assert/strict');

const { confidenceBand, DEFAULT_BAND } = require('../src/services/confidence');

test('below threshold: none — the no-context path owns it', () => {
  assert.equal(confidenceBand({ topScore: 0.7499, threshold: 0.75, band: 0.05 }), 'none');
  assert.equal(confidenceBand({ topScore: 0, threshold: 0.75, band: 0.05 }), 'none');
});

test('exactly at threshold: low', () => {
  assert.equal(confidenceBand({ topScore: 0.75, threshold: 0.75, band: 0.05 }), 'low');
});

test('inside the band: low', () => {
  assert.equal(confidenceBand({ topScore: 0.7799, threshold: 0.75, band: 0.05 }), 'low');
});

test('at threshold + band: high', () => {
  assert.equal(confidenceBand({ topScore: 0.8, threshold: 0.75, band: 0.05 }), 'high');
});

test('comfortably above: high', () => {
  assert.equal(confidenceBand({ topScore: 0.92, threshold: 0.75, band: 0.05 }), 'high');
});

test('band 0 disables hedging: at-threshold goes straight to high', () => {
  assert.equal(confidenceBand({ topScore: 0.75, threshold: 0.75, band: 0 }), 'high');
});

test('per-entity tuning: wider band, custom threshold', () => {
  assert.equal(confidenceBand({ topScore: 0.68, threshold: 0.6, band: 0.1 }), 'low');
  assert.equal(confidenceBand({ topScore: 0.71, threshold: 0.6, band: 0.1 }), 'high');
});

test('absent threshold/band fall back to defaults (0.75 / DEFAULT_BAND)', () => {
  assert.equal(DEFAULT_BAND, 0.05);
  assert.equal(confidenceBand({ topScore: 0.76 }), 'low');
  assert.equal(confidenceBand({ topScore: 0.81 }), 'high');
  assert.equal(confidenceBand({ topScore: 0.74 }), 'none');
});

test('non-numeric topScore: none', () => {
  assert.equal(confidenceBand({ topScore: undefined, threshold: 0.75, band: 0.05 }), 'none');
  assert.equal(confidenceBand({ topScore: null, threshold: 0.75, band: 0.05 }), 'none');
});

// ── the retrieval floor (LEO-139) ────────────────────────────────────────────
//
// Retrieval no longer stops dead at the threshold: it also passes the top 3
// chunks above a floor. Those hits are real context, so the band has to call
// them 'low' — hedge and offer a handoff — rather than 'none', which routes
// Leo onto the "nothing matched, don't guess" path while context is in hand.

test('a floor-only hit is low, not none', () => {
  assert.equal(confidenceBand({ topScore: 0.709, threshold: 0.75, band: 0.05, floor: 0.6 }), 'low');
  assert.equal(confidenceBand({ topScore: 0.6, threshold: 0.75, band: 0.05, floor: 0.6 }), 'low');
  assert.equal(confidenceBand({ topScore: 0.7499, threshold: 0.75, band: 0.05, floor: 0.6 }), 'low');
});

test('below the floor is still none — nothing was retrieved', () => {
  assert.equal(confidenceBand({ topScore: 0.5999, threshold: 0.75, band: 0.05, floor: 0.6 }), 'none');
  assert.equal(confidenceBand({ topScore: 0, threshold: 0.75, band: 0.05, floor: 0.6 }), 'none');
});

test('the floor does not move the high end of the band', () => {
  assert.equal(confidenceBand({ topScore: 0.7999, threshold: 0.75, band: 0.05, floor: 0.6 }), 'low');
  assert.equal(confidenceBand({ topScore: 0.8, threshold: 0.75, band: 0.05, floor: 0.6 }), 'high');
});

test('band 0 still hedges a floor-only hit', () => {
  // band 0 switches off the hedging band ABOVE the threshold. A chunk under the
  // entity's own bar is weak by construction and must never be asserted.
  assert.equal(confidenceBand({ topScore: 0.7, threshold: 0.75, band: 0, floor: 0.6 }), 'low');
  assert.equal(confidenceBand({ topScore: 0.75, threshold: 0.75, band: 0, floor: 0.6 }), 'high');
});

test('a floor above the threshold is clamped, never stricter than the threshold', () => {
  // An entity may set ragThreshold as low as 0.50; the floor must not override
  // its own bar.
  assert.equal(confidenceBand({ topScore: 0.55, threshold: 0.5, band: 0.05, floor: 0.6 }), 'high');
  assert.equal(confidenceBand({ topScore: 0.5, threshold: 0.5, band: 0.05, floor: 0.6 }), 'low');
  assert.equal(confidenceBand({ topScore: 0.4999, threshold: 0.5, band: 0.05, floor: 0.6 }), 'none');
});

test('no floor given is exactly the pre-LEO-139 behaviour', () => {
  for (const floor of [undefined, null, NaN, 'low']) {
    assert.equal(confidenceBand({ topScore: 0.709, threshold: 0.75, band: 0.05, floor }), 'none');
    assert.equal(confidenceBand({ topScore: 0.75, threshold: 0.75, band: 0.05, floor }), 'low');
    assert.equal(confidenceBand({ topScore: 0.81, threshold: 0.75, band: 0.05, floor }), 'high');
  }
});

test('the floor claude.js passes is the one retrieval kept chunks above', () => {
  // One constant, one decision: if these drift, retrieval returns context the
  // band calls 'none' and Leo denies having it.
  const { RETRIEVAL_FLOOR } = require('../src/services/ragSelect');
  assert.equal(
    confidenceBand({ topScore: RETRIEVAL_FLOOR, threshold: 0.75, band: 0.05, floor: RETRIEVAL_FLOOR }),
    'low',
  );
});
