// Rerank the vector candidates before anything is kept (LEO-140).
//
// WHAT THIS FIXES. Vector search scores a query against a chunk through two
// separately-computed embeddings; it never looks at the pair. The 2026-11-14
// scrape audit caught the consequence on gbclancaster.org: a stale Holy Week
// page ranked ABOVE the current service times for "What are the service
// times?". Both pages are about services at that church, so both embed close to
// the query; nothing in a dot product knows which one answers it. A cross-
// encoder reranker reads the query and the chunk TOGETHER and scores the pair,
// which is the one thing the embedding cannot do.
//
// This is NOT the query expansion CLAUDE.md records as tried and rejected.
// That rewrote the query with Haiku and re-embedded it. This re-scores the
// candidates the existing query already found; the query is never altered.
//
// WHAT THIS DELIBERATELY DOES NOT DO — ordering only, no gating.
//
// The item asks for the kept set to be "the top N by rerank score above a floor
// set from rag-eval", with the reranked score fed to the band/hedging logic.
// Both of those need a number this run could not obtain, and shipping them
// without it would have been guesswork on the main chat path:
//
//   * `rag-eval.js` needs MONGODB_URI and `/api/admin/search` needs an admin
//     API key; neither was available (see the PR body), so there is no measured
//     rerank-score distribution to set a floor from.
//   * Voyage does not DOCUMENT a range for `relevance_score` at all. The API
//     reference types it as a bare `number` and its own examples show 0.455 and
//     0.94. So the scale a floor would sit on is not merely unmeasured here, it
//     is unspecified upstream.
//   * `selectRelevant` (ragSelect.js) and `confidenceBand` (confidence.js)
//     compare against `ragThreshold` (0.50-0.95 per entity) and RETRIEVAL_FLOOR
//     (0.60), both calibrated on the Atlas normalised scale by LEO-037/LEO-055.
//     Feeding a rerank score into those comparisons would reclassify the
//     confidence of every message against bars that were measured for a
//     different scale — which is the LEO-117 mistake exactly.
//
// So: rerank decides the ORDER, and the Atlas-scale vector score keeps deciding
// what is kept and how confident Leo is. Every chunk carries its `rerankScore`
// onward and the log lines print it, so the distribution needed to set that
// floor accumulates in production instead of being invented here.
//
// FALLBACK. Reranking is one network call on the chat path, so it is never
// allowed to break or stall chat. Any failure — timeout, HTTP error, malformed
// response, missing key — returns the candidates in vector order with
// `applied: false`, and the caller carries on exactly as it did before this
// module existed. `rerankChunks` does not throw. After BREAKER_FAILURES
// consecutive failures the breaker opens for BREAKER_COOLDOWN_MS and calls are
// skipped outright, so a Voyage outage costs one timeout per cooldown rather
// than one per message.
//
// MODEL, LIMITS, COST (confirmed against MongoDB's Voyage docs, 2026-12-04;
// Voyage is MongoDB-owned and the lifecycle page is the current source):
//   * `rerank-3-lite` is the current lite reranker, Active since 2026-09-29.
//     `rerank-2.5-lite` and `rerank-2-lite` are Legacy — still callable,
//     deprecation 2027-06-01, retirement 2027-09-01. RAG_RERANK_MODEL overrides
//     the id without a code change, since this list keeps moving.
//   * Limits: 32K tokens per query+document pair, 8K query tokens, 1000
//     documents, 600K total tokens per request. RERANK_CANDIDATES chunks of at
//     most CHUNK_MAX (1800 chars, ~450 tokens) is ~11.5K total — two orders of
//     magnitude inside the cap. `truncation: true` (the default) keeps a
//     pathological chunk from erroring instead of being clipped.
//   * $0.02 per 1M tokens, billed as (query tokens x documents) + sum of
//     document tokens. 25 chunks at ~450 tokens with a ~12-token query is
//     ~11.6K tokens, so ~$0.00023 per message.
//   * Rate limit 4M TPM / 2000 RPM on the basic tier.
//
// Debug tiers - RAG_RERANK_LOG_LEVEL = off | light | normal | verbose:
//   off             nothing
//   light (default) one line per retrieval. On success it names the SOURCE of
//                   the change: which model reordered how many candidates, in
//                   how many ms, and which chunk the new top position was taken
//                   FROM, with both scores. On a fallback it names the reason
//                   and says the order is unchanged vector order.
//   normal          adds one line per candidate whose rank actually moved, from
//                   which position to which, and the breaker's transitions
//   verbose         adds one line per candidate with its vector and rerank score
//
// No DB, no mutation. The Voyage client is injectable (`opts.client`), so every
// path here including the fallbacks is unit-tested with no network -
// backend/test/rag-rerank.test.js.

const TIERS = { off: 0, light: 1, normal: 2, verbose: 3 };

// How many Phase 1 candidates to rerank. The item's range is 20-30; 25 sits in
// the middle and costs ~$0.00023 a message.
const RERANK_CANDIDATES = 25;

// Hard ceiling on the call. The chat path already spends ~1.8s end to end
// (ops/leo-nightly/.baseline.json), so a stalled rerank must not double it.
const DEFAULT_TIMEOUT_MS = 2500;

// Consecutive failures that open the breaker, and how long it stays open.
const BREAKER_FAILURES = 3;
const BREAKER_COOLDOWN_MS = 5 * 60 * 1000;

const DEFAULT_MODEL = 'rerank-3-lite';

const OFF_VALUES = new Set(['off', 'false', '0', 'no']);

let client = null;
let failures = 0;
let openUntil = 0;

function logTier() {
  const name = String(process.env.RAG_RERANK_LOG_LEVEL || 'light').toLowerCase();
  return TIERS[name] ?? TIERS.light;
}

function debug(tier, message) {
  if (logTier() >= TIERS[tier]) console.log(`[RagRerank] ${message}`);
}

function modelName() {
  return process.env.RAG_RERANK_MODEL || DEFAULT_MODEL;
}

function timeoutMs() {
  const raw = Number(process.env.RAG_RERANK_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS;
}

/**
 * Whether reranking should be attempted at all.
 *
 * Needs VOYAGE_API_KEY as well as the switch: without a key the call can only
 * fail, and paying a timeout to discover that on every message is worse than
 * not trying. Retrieval already needs that key to embed the query, so a
 * key-less environment is not a working one anyway.
 *
 * @returns {boolean}
 */
function rerankEnabled() {
  if (OFF_VALUES.has(String(process.env.RAG_RERANK ?? 'on').toLowerCase())) return false;
  return !!process.env.VOYAGE_API_KEY;
}

// Lazily built so requiring this module never needs a key, and so a test that
// injects a client never constructs a real one.
function voyageClient() {
  if (!client) {
    const { VoyageAIClient } = require('voyageai');
    client = new VoyageAIClient({ apiKey: process.env.VOYAGE_API_KEY });
  }
  return client;
}

// Test seam: forget both the client and the breaker state.
function resetRerankState() {
  client = null;
  failures = 0;
  openUntil = 0;
}

function breakerState(now = Date.now()) {
  return { failures, openUntil, open: now < openUntil };
}

function recordFailure(now = Date.now()) {
  failures++;
  if (failures >= BREAKER_FAILURES && now >= openUntil) {
    openUntil = now + BREAKER_COOLDOWN_MS;
    debug('normal', `breaker OPEN for ${BREAKER_COOLDOWN_MS / 1000}s ← source: ${failures} consecutive rerank failures; retrieval stays on plain vector order until it closes`);
  }
}

function recordSuccess() {
  if (failures) debug('normal', `breaker reset ← source: a rerank call succeeded after ${failures} consecutive failures`);
  failures = 0;
  openUntil = 0;
}

// Promise.race against a timer, as well as the SDK's own timeoutInSeconds: the
// SDK timeout governs the HTTP request, this one governs the whole call, so a
// client that hangs before or after the request still cannot stall chat. The
// timer is cleared in both outcomes — an un-cleared one keeps `node --test`
// alive for its full duration.
function withTimeout(promise, ms) {
  let timer = null;
  const expiry = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`rerank timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
}

function scoreOf(chunk) {
  return chunk && Number.isFinite(chunk.score) ? chunk.score : 0;
}

function label(chunk) {
  return (chunk && (chunk.url || chunk.label)) || 'an unlabelled chunk';
}

// The SDK camelCases the wire format (relevance_score -> relevanceScore). Read
// both so a future SDK that stops doing so does not silently null every score.
function relevanceOf(item) {
  const raw = item && (item.relevanceScore ?? item.relevance_score);
  return Number.isFinite(raw) ? raw : null;
}

/**
 * Reorder Phase 1 candidates by cross-encoder relevance.
 *
 * Never throws and never returns fewer chunks than it was given: on any
 * failure the input order comes back with `applied: false`.
 *
 * @param {string} query  the text that was embedded for retrieval, verbatim
 * @param {Array<object>} chunks  $vectorSearch output, descending by score
 * @param {object} [opts]
 * @param {boolean} [opts.enabled]  override `rerankEnabled()`
 * @param {object} [opts.client]    a stand-in for the Voyage client
 * @param {number} [opts.timeoutMs] override the call ceiling
 * @param {number} [opts.now]       clock, for breaker tests
 * @returns {Promise<{chunks: Array<object>, applied: boolean, reason: string, ms: number, totalTokens: number}>}
 *   `chunks` carry `rerankScore` when applied. `ms` is the measured call
 *   duration — the added latency this change costs, which is why it is
 *   returned rather than only logged.
 */
async function rerankChunks(query, chunks, opts = {}) {
  const started = Date.now();
  const list = Array.isArray(chunks) ? chunks.slice() : [];
  const fallback = (reason, ms = 0) => {
    debug('light', `NOT reranked (${list.length} candidate${list.length === 1 ? '' : 's'} left in plain vector order) ← source: ${reason}`);
    return { chunks: list, applied: false, reason, ms, totalTokens: 0 };
  };

  const enabled = opts.enabled === undefined ? rerankEnabled() : !!opts.enabled;
  if (!enabled) {
    return fallback(OFF_VALUES.has(String(process.env.RAG_RERANK ?? 'on').toLowerCase())
      ? 'RAG_RERANK is off'
      : 'reranking is disabled (no VOYAGE_API_KEY, or opts.enabled is false)');
  }

  const text = String(query || '').trim();
  if (!text) return fallback('the retrieval query is empty, so there is nothing to score pairs against');

  // A blank-content chunk cannot be scored as a document; keep it rather than
  // send an empty string, and park it behind the ranked ones.
  const scorable = [];
  const blank = [];
  for (const chunk of list) {
    const content = String((chunk && chunk.content) || '');
    (content.trim() ? scorable : blank).push(chunk);
  }
  if (scorable.length < 2) {
    return fallback(`only ${scorable.length} candidate${scorable.length === 1 ? '' : 's'} has content to rerank, so the order cannot change`);
  }

  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  if (now < openUntil) {
    return fallback(`the breaker is open for another ${Math.ceil((openUntil - now) / 1000)}s after ${failures} consecutive failures`);
  }

  const model = modelName();
  const ms = () => Date.now() - started;
  let response;
  try {
    const api = opts.client || voyageClient();
    const limit = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : timeoutMs();
    response = await withTimeout(
      // topK is omitted on purpose: every candidate's score is needed to
      // reorder the whole shortlist, and omitting it returns them all.
      api.rerank(
        { query: text, documents: scorable.map((c) => String(c.content)), model, truncation: true },
        // maxRetries 0: the SDK's default of 2 would spend the caller's whole
        // budget retrying inside one call.
        { timeoutInSeconds: Math.max(1, Math.ceil(limit / 1000)), maxRetries: 0 },
      ),
      limit,
    );
  } catch (err) {
    recordFailure(now);
    return fallback(`the ${model} call failed after ${ms()}ms — ${err && err.message ? err.message : err}`, ms());
  }

  const data = response && Array.isArray(response.data) ? response.data : null;
  if (!data || data.length === 0) {
    recordFailure(now);
    return fallback(`${model} returned no ranking (${data ? 'an empty data array' : 'no data array'}) after ${ms()}ms`, ms());
  }

  // `rankedFrom` keeps each reranked chunk's ORIGINAL vector position. The
  // chunks themselves are copies (rerankScore is added), so identity comparison
  // against the input array would report every one of them as moved.
  const ordered = [];
  const rankedFrom = [];
  const seen = new Set();
  for (const item of data) {
    const i = item && item.index;
    if (!Number.isInteger(i) || i < 0 || i >= scorable.length || seen.has(i)) continue;
    seen.add(i);
    ordered.push({ ...scorable[i], rerankScore: relevanceOf(item) });
    rankedFrom.push(i);
  }
  // A response that skipped or mangled an index must not lose the chunk: the
  // unmentioned ones keep their vector order behind the ranked ones.
  const unranked = scorable.filter((_, i) => !seen.has(i));
  if (unranked.length) {
    debug('normal', `${unranked.length} of ${scorable.length} candidates were not in the ${model} ranking ← kept in vector order behind the ranked ones`);
  }
  if (ordered.length === 0) {
    recordFailure(now);
    return fallback(`${model} returned ${data.length} result(s) but none carried a usable index`, ms());
  }

  recordSuccess();
  const totalTokens = (response.usage && Number(response.usage.totalTokens ?? response.usage.total_tokens)) || 0;
  const result = [...ordered, ...unranked, ...blank];
  const elapsed = ms();

  const wasTop = scorable[0];
  const isTop = result[0];
  // Position 0 changed hands iff the chunk now there is not the one vector
  // search had first — a comparison of ORIGINAL indices, not of objects.
  const moved = rankedFrom[0] !== 0;
  debug('light', `reordered ${scorable.length} candidates in ${elapsed}ms ← source: ${model}${
    moved
      ? `; top position TAKEN FROM ${label(wasTop)} (vector ${scoreOf(wasTop).toFixed(4)}) and given to ${label(isTop)} (vector ${scoreOf(isTop).toFixed(4)}, rerank ${isTop.rerankScore == null ? 'n/a' : isTop.rerankScore.toFixed(4)})`
      : `; top position unchanged at ${label(isTop)} (vector ${scoreOf(isTop).toFixed(4)}, rerank ${isTop.rerankScore == null ? 'n/a' : isTop.rerankScore.toFixed(4)})`
  }; ${totalTokens} tokens`);

  ordered.forEach((chunk, to) => {
    const from = rankedFrom[to];
    if (from !== to) {
      debug('normal', `${label(chunk)} moved from vector rank ${from + 1} to rerank rank ${to + 1} ← source: rerank ${chunk.rerankScore == null ? 'n/a' : chunk.rerankScore.toFixed(4)} vs vector ${scoreOf(chunk).toFixed(4)}`);
    }
  });
  debug('verbose', result.map((c, i) => `${i + 1}. ${label(c)} vector ${scoreOf(c).toFixed(4)} rerank ${c.rerankScore == null ? 'n/a' : c.rerankScore.toFixed(4)}`).join('\n'));

  return { chunks: result, applied: true, reason: `reranked by ${model}`, ms: elapsed, totalTokens };
}

module.exports = {
  rerankChunks,
  rerankEnabled,
  resetRerankState,
  breakerState,
  RERANK_CANDIDATES,
  DEFAULT_TIMEOUT_MS,
  BREAKER_FAILURES,
  BREAKER_COOLDOWN_MS,
  DEFAULT_MODEL,
};
