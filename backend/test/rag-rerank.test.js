// Reranking the vector candidates, and every way it is allowed to fail (LEO-140).
//
// Vector search scores query and chunk through two separate embeddings and never
// looks at the pair, so the 2026-11-14 audit found a stale Holy Week page ranked
// above the current service times. A cross-encoder scores the pair. These tests
// pin the two things that matter about putting that call on the chat path:
//
//   * when it works, the order it returns is the order retrieval uses, and no
//     candidate is ever lost on the way through;
//   * when it does NOT work — timeout, error, malformed response, no key, open
//     breaker — the candidates come back in plain vector order and nothing
//     throws, because a Voyage outage must never break chat.
//
// The Voyage client is injected, so none of this touches the network.

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.RAG_RERANK_LOG_LEVEL = process.env.RAG_RERANK_LOG_LEVEL || 'off';

const {
  rerankChunks,
  rerankEnabled,
  resetRerankState,
  breakerState,
  RERANK_CANDIDATES,
  DEFAULT_TIMEOUT_MS,
  BREAKER_FAILURES,
  DEFAULT_MODEL,
} = require('../src/services/ragRerank');

// Chunks as $vectorSearch hands them over: descending by score.
const chunk = (score, name = `c${score}`) => ({
  _id: `id-${name}`,
  score,
  url: `https://example.com/${name}`,
  content: `body of ${name}`,
});

// A stand-in for client.rerank that ranks by the order of the indices given.
const clientRanking = (indices, { usage = { totalTokens: 1234 }, scores = null } = {}) => {
  const calls = [];
  return {
    calls,
    rerank: async (request, requestOptions) => {
      calls.push({ request, requestOptions });
      return {
        object: 'list',
        model: DEFAULT_MODEL,
        data: indices.map((index, i) => ({
          index,
          relevanceScore: scores ? scores[i] : 1 - i * 0.1,
        })),
        usage,
      };
    },
  };
};

const urls = (result) => result.chunks.map((c) => c.url);

test.beforeEach(() => resetRerankState());

// ── the numbers the item fixed ───────────────────────────────────────────────

test('the candidate width sits in the item\'s 20-30 range and the model is the current lite reranker', () => {
  assert.ok(RERANK_CANDIDATES >= 20 && RERANK_CANDIDATES <= 30, 'the item asks for the top 20-30');
  // rerank-3-lite has been the Active lite reranker since 2026-09-29;
  // rerank-2.5-lite and rerank-2-lite are Legacy (MongoDB Voyage lifecycle).
  assert.equal(DEFAULT_MODEL, 'rerank-3-lite');
  // The chat path already spends ~1.8s end to end, so the ceiling must not double it.
  assert.ok(DEFAULT_TIMEOUT_MS <= 3000, 'a ceiling above 3s would be felt by the visitor');
});

// ── the switch ───────────────────────────────────────────────────────────────

test('rerankEnabled needs both the switch and a key', () => {
  const key = process.env.VOYAGE_API_KEY;
  const flag = process.env.RAG_RERANK;
  try {
    process.env.VOYAGE_API_KEY = 'test-key';
    delete process.env.RAG_RERANK;
    assert.equal(rerankEnabled(), true, 'on by default when a key is present');
    for (const off of ['off', 'OFF', 'false', '0', 'no']) {
      process.env.RAG_RERANK = off;
      assert.equal(rerankEnabled(), false, `${off} should disable it`);
    }
    process.env.RAG_RERANK = 'on';
    assert.equal(rerankEnabled(), true);
    // Without a key the call can only fail, and paying a timeout to find that
    // out on every message is worse than not trying.
    delete process.env.VOYAGE_API_KEY;
    assert.equal(rerankEnabled(), false);
  } finally {
    if (key === undefined) delete process.env.VOYAGE_API_KEY; else process.env.VOYAGE_API_KEY = key;
    if (flag === undefined) delete process.env.RAG_RERANK; else process.env.RAG_RERANK = flag;
  }
});

test('disabled returns the candidates untouched and says so', async () => {
  const chunks = [chunk(0.80, 'a'), chunk(0.70, 'b')];
  const result = await rerankChunks('service times', chunks, { enabled: false });
  assert.equal(result.applied, false);
  assert.deepEqual(urls(result), urls({ chunks }));
  assert.match(result.reason, /disabled|off/);
  assert.equal(result.chunks.length, chunks.length);
});

// ── the happy path ───────────────────────────────────────────────────────────

test('the reranked order is the order returned, with scores attached', async () => {
  // Vector order puts the stale page first; the reranker, reading the pair, does not.
  const stale = chunk(0.74, 'holy-week');
  const answer = chunk(0.709, 'service-times');
  const other = chunk(0.65, 'about');
  const client = clientRanking([1, 0, 2], { scores: [0.92, 0.31, 0.12] });

  const result = await rerankChunks('What are the service times?', [stale, answer, other], {
    enabled: true,
    client,
  });

  assert.equal(result.applied, true);
  assert.deepEqual(urls(result), [answer.url, stale.url, other.url]);
  assert.equal(result.chunks[0].rerankScore, 0.92);
  assert.equal(result.chunks[1].rerankScore, 0.31);
  // The vector score rides along untouched — it is still what gates and bands.
  assert.equal(result.chunks[0].score, 0.709);
  assert.equal(result.totalTokens, 1234);
  assert.ok(result.ms >= 0);
});

test('the request is the documented shape: the chunk bodies, the model, truncation, no topK', async () => {
  const client = clientRanking([0, 1]);
  await rerankChunks('  hours  ', [chunk(0.8, 'a'), chunk(0.7, 'b')], { enabled: true, client, timeoutMs: 900 });

  const { request, requestOptions } = client.calls[0];
  assert.equal(request.query, 'hours', 'the query is trimmed but never rewritten');
  assert.deepEqual(request.documents, ['body of a', 'body of b']);
  assert.equal(request.model, DEFAULT_MODEL);
  assert.equal(request.truncation, true, 'a pathological chunk must be clipped, not error');
  assert.equal('topK' in request, false, 'every candidate score is needed to reorder the shortlist');
  // The SDK's own default of 2 retries would spend the whole budget inside one call.
  assert.equal(requestOptions.maxRetries, 0);
  assert.equal(requestOptions.timeoutInSeconds, 1);
});

test('RAG_RERANK_MODEL overrides the model id without a code change', async () => {
  const prev = process.env.RAG_RERANK_MODEL;
  try {
    process.env.RAG_RERANK_MODEL = 'rerank-2.5-lite';
    const client = clientRanking([0, 1]);
    await rerankChunks('hours', [chunk(0.8, 'a'), chunk(0.7, 'b')], { enabled: true, client });
    assert.equal(client.calls[0].request.model, 'rerank-2.5-lite');
  } finally {
    if (prev === undefined) delete process.env.RAG_RERANK_MODEL; else process.env.RAG_RERANK_MODEL = prev;
  }
});

// ── no candidate is ever lost ────────────────────────────────────────────────

test('a candidate the response skipped keeps its vector order behind the ranked ones', async () => {
  const a = chunk(0.80, 'a');
  const b = chunk(0.75, 'b');
  const c = chunk(0.70, 'c');
  // The response mentions only index 2, plus junk that must be ignored.
  const client = {
    rerank: async () => ({
      data: [
        { index: 2, relevanceScore: 0.9 },
        { index: 99, relevanceScore: 0.8 },   // out of range
        { index: -1, relevanceScore: 0.7 },   // negative
        { index: 2, relevanceScore: 0.6 },    // duplicate
        { index: 'x', relevanceScore: 0.5 },  // not an integer
      ],
    }),
  };
  const result = await rerankChunks('q', [a, b, c], { enabled: true, client });

  assert.equal(result.applied, true);
  assert.deepEqual(urls(result), [c.url, a.url, b.url]);
  assert.equal(result.chunks.length, 3, 'the junk indices must not drop a chunk');
});

test('a blank-content chunk is parked at the back and never sent as a document', async () => {
  const a = chunk(0.80, 'a');
  const empty = { ...chunk(0.78, 'empty'), content: '   ' };
  const b = chunk(0.70, 'b');
  const client = clientRanking([1, 0]);

  const result = await rerankChunks('q', [a, empty, b], { enabled: true, client });

  assert.deepEqual(client.calls[0].request.documents, ['body of a', 'body of b']);
  assert.deepEqual(urls(result), [b.url, a.url, empty.url]);
  assert.equal(result.chunks.length, 3);
});

// ── every fallback ───────────────────────────────────────────────────────────

test('a thrown error falls back to vector order without throwing', async () => {
  const chunks = [chunk(0.80, 'a'), chunk(0.70, 'b'), chunk(0.65, 'c')];
  const client = { rerank: async () => { throw new Error('503 upstream'); } };

  const result = await rerankChunks('q', chunks, { enabled: true, client });

  assert.equal(result.applied, false);
  assert.deepEqual(urls(result), chunks.map((c) => c.url));
  assert.match(result.reason, /503 upstream/);
  assert.equal(result.chunks[0].rerankScore, undefined, 'a fallback attaches no scores');
});

test('a hanging call is cut off at the ceiling and falls back', async () => {
  const chunks = [chunk(0.80, 'a'), chunk(0.70, 'b')];
  // Never resolves. unref'd so a leaked handle cannot hold the test runner open.
  const client = { rerank: () => new Promise((resolve) => setTimeout(resolve, 60_000).unref()) };

  const started = Date.now();
  const result = await rerankChunks('q', chunks, { enabled: true, client, timeoutMs: 60 });

  assert.equal(result.applied, false);
  assert.match(result.reason, /timed out/);
  assert.deepEqual(urls(result), chunks.map((c) => c.url));
  assert.ok(Date.now() - started < 5000, 'the ceiling, not the call, decides how long chat waits');
});

test('a malformed response falls back', async () => {
  const chunks = [chunk(0.80, 'a'), chunk(0.70, 'b')];
  for (const body of [undefined, null, {}, { data: null }, { data: [] }, { data: 'nope' }]) {
    resetRerankState();
    const result = await rerankChunks('q', chunks, { enabled: true, client: { rerank: async () => body } });
    assert.equal(result.applied, false, `${JSON.stringify(body)} should fall back`);
    assert.deepEqual(urls(result), chunks.map((c) => c.url));
  }
  // A response with results but no usable index among them.
  resetRerankState();
  const result = await rerankChunks('q', chunks, {
    enabled: true,
    client: { rerank: async () => ({ data: [{ index: 42 }, { index: null }] }) },
  });
  assert.equal(result.applied, false);
  assert.deepEqual(urls(result), chunks.map((c) => c.url));
});

test('an empty query falls back rather than scoring pairs against nothing', async () => {
  const chunks = [chunk(0.80, 'a'), chunk(0.70, 'b')];
  let called = false;
  const client = { rerank: async () => { called = true; return { data: [] }; } };
  for (const q of ['', '   ', null, undefined]) {
    const result = await rerankChunks(q, chunks, { enabled: true, client });
    assert.equal(result.applied, false);
    assert.deepEqual(urls(result), chunks.map((c) => c.url));
  }
  assert.equal(called, false, 'no call is worth making');
});

test('fewer than two scorable candidates skips the call — the order cannot change', async () => {
  let called = false;
  const client = { rerank: async () => { called = true; return { data: [] }; } };
  for (const chunks of [[], [chunk(0.8, 'a')], [{ ...chunk(0.8, 'a'), content: '' }, { ...chunk(0.7, 'b'), content: '  ' }]]) {
    const result = await rerankChunks('q', chunks, { enabled: true, client });
    assert.equal(result.applied, false);
    assert.equal(result.chunks.length, chunks.length, 'the candidates still come back');
  }
  assert.equal(called, false);
});

// ── the breaker ──────────────────────────────────────────────────────────────

test('consecutive failures open the breaker, and it then skips the call entirely', async () => {
  const chunks = [chunk(0.80, 'a'), chunk(0.70, 'b')];
  let calls = 0;
  const failing = { rerank: async () => { calls++; throw new Error('down'); } };

  for (let i = 0; i < BREAKER_FAILURES; i++) {
    const result = await rerankChunks('q', chunks, { enabled: true, client: failing });
    assert.equal(result.applied, false);
  }
  assert.equal(calls, BREAKER_FAILURES);
  assert.equal(breakerState().open, true);

  // An outage now costs nothing per message instead of a timeout each.
  const after = await rerankChunks('q', chunks, { enabled: true, client: failing });
  assert.equal(calls, BREAKER_FAILURES, 'no further calls while the breaker is open');
  assert.equal(after.applied, false);
  assert.match(after.reason, /breaker is open/);
  assert.deepEqual(urls(after), chunks.map((c) => c.url));
});

test('the breaker closes once the cooldown has passed, and a success resets the count', async () => {
  const chunks = [chunk(0.80, 'a'), chunk(0.70, 'b')];
  const failing = { rerank: async () => { throw new Error('down'); } };
  for (let i = 0; i < BREAKER_FAILURES; i++) {
    await rerankChunks('q', chunks, { enabled: true, client: failing });
  }
  const { openUntil } = breakerState();
  assert.ok(openUntil > Date.now());

  // A clock past the cooldown lets the call through again.
  const working = clientRanking([1, 0]);
  const result = await rerankChunks('q', chunks, { enabled: true, client: working, now: openUntil + 1 });
  assert.equal(result.applied, true);
  assert.deepEqual(urls(result), [chunks[1].url, chunks[0].url]);
  assert.equal(breakerState().failures, 0, 'a success clears the count');
  assert.equal(breakerState().open, false);
});

test('a single failure does not open the breaker', async () => {
  const chunks = [chunk(0.80, 'a'), chunk(0.70, 'b')];
  await rerankChunks('q', chunks, { enabled: true, client: { rerank: async () => { throw new Error('blip'); } } });
  assert.equal(breakerState().open, false);
  const working = clientRanking([1, 0]);
  const result = await rerankChunks('q', chunks, { enabled: true, client: working });
  assert.equal(result.applied, true, 'one blip must not cost the next message its reranking');
});
