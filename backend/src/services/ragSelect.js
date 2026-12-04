// What retrieval keeps: top-N above a floor, not a hard cutoff (LEO-139).
//
// Phase 1 of `retrieveContext` used to be a hard cutoff —
// `chunks.filter(c => c.score >= threshold)` — and an empty result put Leo on
// the no-context path, which tells it in so many words that nothing in the
// knowledge base matched. The chunk holding the answer being one hundredth
// under the bar reads identically to the site never mentioning the subject:
//
//   * LEO-037 measured 0/12 natural phrasings clearing 0.75, with scores
//     clustering 0.63-0.74.
//   * The 2026-11-14 scrape audit scored gbclancaster.org's "What are the
//     service times?" at 0.709 — on the chunk that HELD the answer.
//
// The rule now, and the whole of this module:
//
//   keep every chunk at or above the entity's ragThreshold, exactly as before,
//   PLUS the best FLOOR_TOP_N chunks that reach RETRIEVAL_FLOOR but not the
//   threshold.
//
// ragThreshold stays per entity (models/Entity.js, 0.50-0.95); the floor is a
// constant here, deliberately: it is the point below which text is unrelated
// rather than weakly related, which is a property of the embedding scale, not
// of a business. On the Atlas normalised scale (1 + cosine) / 2 — see
// services/ragScore.js — 0.50 is "orthogonal, no similarity at all", so the
// 0.60 floor sits just above noise and comfortably under the whole 0.63-0.74
// band LEO-037 was losing.
//
// Floor-only hits are weak BY CONSTRUCTION, so they must never be asserted as
// fact: `confidenceBand` (services/confidence.js) takes the same floor and puts
// them in the LEO-038 'low' band, where Leo answers tentatively and offers a
// handoff. A floor hit buys a hedged answer from the right page instead of a
// flat "I don't have that information" — never a confident answer.
//
// Why cap the sub-threshold hits at 3 rather than passing everything above the
// floor: the floor is low enough to admit loosely related text, context is a
// fixed budget (MAX_CONTEXT_CHARS in rag.js), and packing is greedy by score —
// so an uncapped floor would let six weak chunks crowd out the siblings of a
// strong one. Three is the item's number and matches what Phase 2 then expands.
//
// Debug tiers — RAG_SELECT_LOG_LEVEL = off | light | normal | verbose:
//   off             nothing
//   light (default) one line per retrieval: how many chunks each half of the
//                   rule contributed, and the SOURCE of the floor that was
//                   applied (the constant, or an entity threshold below it)
//   normal          adds one line per chunk kept ONLY because of the floor —
//                   i.e. exactly what LEO-139 changed — and one line when the
//                   cap dropped a chunk that was above the floor
//   verbose         adds one line per candidate, kept or dropped, with its score
//
// Pure apart from those log lines: no DB, no network, no mutation. Unit-tested
// in backend/test/rag-floor-select.test.js.

const TIERS = { off: 0, light: 1, normal: 2, verbose: 3 };

// The score below which a chunk is treated as unrelated, on the Atlas
// normalised scale. Set from the LEO-037/LEO-055 distribution: the natural
// phrasings that were being lost sat at 0.63-0.74.
const RETRIEVAL_FLOOR = 0.60;

// How many sub-threshold chunks the floor may add. Chunks at or above the
// entity's own threshold are NOT counted against it.
const FLOOR_TOP_N = 3;

// Mirrors rag.js / confidence.js when an entity has no ragThreshold at all.
const DEFAULT_THRESHOLD = 0.75;

function logTier() {
  const name = String(process.env.RAG_SELECT_LOG_LEVEL || 'light').toLowerCase();
  return TIERS[name] ?? TIERS.light;
}

function debug(tier, message) {
  if (logTier() >= TIERS[tier]) console.log(`[RagSelect] ${message}`);
}

function asScore(chunk) {
  return chunk && Number.isFinite(chunk.score) ? chunk.score : 0;
}

/**
 * The floor actually applied for a given primary threshold.
 *
 * An entity may set `ragThreshold` as low as 0.50, BELOW the constant floor. A
 * floor above the threshold would reject chunks the entity's own bar accepts —
 * the change would make retrieval stricter for exactly the entities that asked
 * for it to be looser — so the floor is clamped down to the threshold.
 *
 * @param {number} threshold  the entity's ragThreshold
 * @param {number} [floor]    override, for tests and future per-entity tuning
 * @returns {number} the floor to compare scores against
 */
function retrievalFloorFor(threshold, floor = RETRIEVAL_FLOOR) {
  const t = Number.isFinite(threshold) ? threshold : DEFAULT_THRESHOLD;
  const f = Number.isFinite(floor) ? floor : RETRIEVAL_FLOOR;
  return Math.min(f, t);
}

/**
 * Apply the rule to one Phase 1 result set.
 *
 * @param {Array<{score?: number, url?: string}>} chunks  $vectorSearch output,
 *        any order (sorted here, descending by score, so the "top 3" is the top
 *        3 whatever order the caller hands over)
 * @param {{threshold?: number, floor?: number, preserveOrder?: boolean}} [opts]
 *        `preserveOrder` keeps the caller's order instead of sorting by score,
 *        for a list a reranker has already ordered (LEO-140). The BARS are
 *        unchanged — still the entity's threshold and the floor, still on the
 *        Atlas vector scale — so this only changes WHICH chunks fill the
 *        FLOOR_TOP_N slots, never how many or how weak they may be.
 * @returns {{
 *   relevant: Array<object>,   kept chunks, descending by score
 *   threshold: number,         the primary bar used
 *   floor: number,             the floor used, after clamping
 *   aboveThreshold: number,    how many kept chunks cleared the threshold
 *   floorOnly: number          how many were added by the floor
 * }}
 */
function selectRelevant(chunks, { threshold, floor, preserveOrder } = {}) {
  const t = Number.isFinite(threshold) ? threshold : DEFAULT_THRESHOLD;
  const asked = Number.isFinite(floor) ? floor : RETRIEVAL_FLOOR;
  const bar = retrievalFloorFor(t, asked);
  const ordered = Array.isArray(chunks) ? chunks.slice() : [];
  if (!preserveOrder) ordered.sort((a, b) => asScore(b) - asScore(a));

  const relevant = [];
  let aboveThreshold = 0;
  let floorOnly = 0;
  let capped = 0;

  for (const chunk of ordered) {
    const score = asScore(chunk);
    if (score >= t) {
      relevant.push(chunk);
      aboveThreshold++;
      debug('verbose', `kept ${chunk?.url || 'an unlabelled chunk'} at ${score.toFixed(4)} — at/above threshold ${t}`);
      continue;
    }
    if (score < bar) {
      if (preserveOrder) {
        // Rerank order is not score order, so a low scorer here says nothing
        // about the ones behind it — they must still be checked (LEO-140).
        debug('verbose', `dropped ${chunk?.url || 'an unlabelled chunk'} at ${score.toFixed(4)} — below floor ${bar.toFixed(4)}; the list is in rerank order, so later candidates are still considered`);
        continue;
      }
      // Descending order: nothing further down can clear the floor either.
      debug('verbose', `dropped ${chunk?.url || 'an unlabelled chunk'} at ${score.toFixed(4)} — below floor ${bar.toFixed(4)}; so is everything after it`);
      break;
    }
    if (floorOnly >= FLOOR_TOP_N) {
      capped++;
      debug('normal', `dropped ${chunk?.url || 'an unlabelled chunk'} at ${score.toFixed(4)} — source: the FLOOR_TOP_N cap of ${FLOOR_TOP_N} is already full, though it clears the floor ${bar.toFixed(4)}`);
      continue;
    }
    relevant.push(chunk);
    floorOnly++;
    debug('normal', `kept ${chunk?.url || 'an unlabelled chunk'} at ${score.toFixed(4)} ← source: LEO-139 floor ${bar.toFixed(4)}; it is under the threshold ${t}, so this chunk was dropped entirely before`);
  }

  debug('light', `kept ${relevant.length} of ${ordered.length} in ${preserveOrder ? 'RERANK order (LEO-140), so the floor slots went to the reranker\'s pick' : 'vector score order'} ← ${aboveThreshold} at/above threshold ${t}, ${floorOnly} added by floor ${bar.toFixed(4)}${
    capped ? ` (${capped} more above the floor dropped by the cap of ${FLOOR_TOP_N})` : ''
  } — floor source: ${
    bar < asked
      ? `entity ragThreshold ${t}, clamped down from the requested floor ${asked}`
      : asked === RETRIEVAL_FLOOR
        ? `the RETRIEVAL_FLOOR constant ${RETRIEVAL_FLOOR}`
        : `an explicit floor override ${asked}`
  }`);

  return { relevant, threshold: t, floor: bar, aboveThreshold, floorOnly };
}

module.exports = {
  selectRelevant,
  retrievalFloorFor,
  RETRIEVAL_FLOOR,
  FLOOR_TOP_N,
  DEFAULT_THRESHOLD,
};
