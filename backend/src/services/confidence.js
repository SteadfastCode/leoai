// Low-confidence hedging (LEO-038).
//
// When retrieval succeeds but only barely (topScore just above the entity's
// ragThreshold), Leo can answer with false confidence. The band decision is a
// pure function so it is unit-testable without a DB or model call; claude.js
// uses it to inject a hedging hint into the context turn.
//
//   'none' — topScore below the retrieval floor: nothing was retrieved,
//            the existing no-context instructions already apply.
//   'low'  — floor <= topScore < threshold + band: retrieved but weak;
//            answer tentatively and proactively offer a handoff.
//   'high' — comfortably above the band: answer normally.
//
// band = 0 disables the hedging band ABOVE the threshold. It never disables
// hedging on a floor-only hit — see `floor` below.

const DEFAULT_THRESHOLD = 0.75;
const DEFAULT_BAND = 0.05;

/**
 * @param {object} args
 * @param {number} args.topScore   the top retrieval score
 * @param {number} [args.threshold] the entity's ragThreshold
 * @param {number} [args.band]     hedging band width above the threshold
 * @param {number} [args.floor]    the retrieval floor (LEO-139). Retrieval now
 *        also passes the top few chunks between the floor and the threshold, so
 *        a topScore under the threshold no longer means "nothing was retrieved"
 *        — it means "retrieved, weakly". Defaults to the threshold, which is
 *        the pre-LEO-139 behaviour exactly; clamped so it can never exceed it.
 * @returns {'none'|'low'|'high'}
 */
function confidenceBand({ topScore, threshold, band, floor }) {
  const t = Number.isFinite(threshold) ? threshold : DEFAULT_THRESHOLD;
  const b = Number.isFinite(band) && band >= 0 ? band : DEFAULT_BAND;
  const f = Number.isFinite(floor) ? Math.min(floor, t) : t;
  if (!Number.isFinite(topScore) || topScore < f) return 'none';
  // A floor-only hit is below the entity's OWN bar, so it always hedges: band 0
  // switches off the band above the threshold, never this.
  if (topScore < t) return 'low';
  if (topScore < t + b) return 'low';
  return 'high';
}

module.exports = { confidenceBand, DEFAULT_BAND };
