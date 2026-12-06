// Which heading a merged chunk's cited link should land on (LEO-102, LEO-128).
//
// Leo cites a source as `url#anchor` (LEO-031, LEO-032) so a visitor lands on the
// section that answered them rather than the top of the page. One chunk can carry
// MORE than one heading, by two different routes in the scraper:
//
//   absorbed  flushMergeBuf's trailing branch folds a too-small final section into
//             the chunk before it (`appendToLast`). The section's text and its
//             `[H2]` line travel into the BODY; its metadata does not — the
//             receiving chunk keeps its own sectionH2/label/sectionAnchor — so the
//             absorbed anchor rides alongside in `extraAnchors`.
//   merged    flushMergeBuf's push puts several short sections in one chunk. Every
//             heading is in the HEADER block, joined as 'A / B / C'; the first
//             section's anchor becomes `sectionAnchor` and the rest go to
//             `extraAnchors`.
//
// LEO-102 added `extraAnchors` and then chose between them with "does the header
// block have an `[H2]` line of its own?". It almost always does, so `sectionAnchor`
// won every time and the headline failure LEO-102 set out to fix was untouched: a
// visitor whose answer came from the absorbed tail was still deep-linked to the
// section BEFORE it. That is LEO-128, and the missing input is the query — nothing
// about the chunk alone says which of its sections the retrieval hit was for.
//
// So: score each heading the chunk carries against the query, and cite the winner.
//
//   * The HEADING text decides. A deep link targets a heading, and headings are
//     short and of comparable length, so term overlap between them is a fair
//     comparison. Body text is only a tie-break, because the sections differ
//     wildly in length and the longest would otherwise win on volume alone.
//   * Body text is attributed only where the chunk says where one section ends and
//     the next begins — i.e. to an ABSORBED section, whose `[H2]` line is in the
//     body. Sections MERGED into one header block have their paragraphs run
//     together with no marker between them, so there only the heading is evidence.
//   * Ties go to the earliest heading, which is the chunk's own. With no query, or
//     a query matching nothing, every score is 0 and the citation is exactly what
//     it was before this module existed.
//
// Lexical, not semantic, and deliberately: this runs per source on every chat
// response, so it may not embed or call out anywhere, and the two candidates are
// headings off the same page rather than arbitrary text.
//
// Debug tiers — RAG_ANCHOR_LOG_LEVEL = off | light | normal | verbose:
//   off             nothing
//   light (default) one line per citation this module MOVES — naming the SOURCE of
//                   the move: the heading that won, the query terms it matched on,
//                   and the anchor that would have been cited before
//   normal          adds one line per chunk that carried more than one anchor and
//                   was NOT moved, with the reason (no term matched any heading,
//                   or the chunk's own heading matched at least as well)
//   verbose         adds the per-heading heading/body scores behind each decision
//
// Pure apart from those log lines: no DB, no network, no mutation. Unit-tested in
// backend/test/rag-anchor.test.js; the end-to-end citation cases, from real
// scraper output, are in backend/test/chunk-trailing-merge.test.js.

const TIERS = { off: 0, light: 1, normal: 2, verbose: 3 };

// Words every page and every question has. Left in, they make each heading tie
// with every other one and the comparison says nothing.
const STOPWORDS = new Set([
  'the', 'and', 'are', 'but', 'for', 'not', 'you', 'your', 'our', 'their', 'its',
  'with', 'from', 'that', 'this', 'these', 'those', 'what', 'when', 'where',
  'which', 'who', 'whom', 'whose', 'how', 'why', 'can', 'could', 'would',
  'should', 'will', 'shall', 'does', 'did', 'has', 'have', 'had', 'been', 'was',
  'were', 'any', 'all', 'about', 'into', 'out', 'off', 'before', 'after', 'here',
  'there', 'then', 'than', 'they', 'them', 'his', 'her', 'hers', 'him', 'she',
  'some', 'such', 'more', 'most', 'much', 'many', 'other', 'also', 'get',
  'getting', 'got', 'just', 'like', 'know', 'want', 'need', 'please', 'tell',
  'say', 'see', 'look', 'come', 'coming', 'going', 'one', 'two', 'use', 'using',
  'very', 'well', 'way', 'thing', 'things', 'anything', 'something', 'everything',
]);

// 3+ characters, so single letters and two-letter connectives drop out with the
// stopwords. Apostrophes stay inside a word ("don't", "o'clock").
const TERM_RE = /[a-z0-9][a-z0-9']{2,}/g;

// A term also matches a longer one it is a prefix of, so a question's "park"
// finds a heading's "Parking" and "hour" finds "hours" — without this, exact
// matching misses the plural/gerund pairs that make up most of the real
// question-to-heading overlap. Only from 4 characters up: a 3-letter prefix
// matches far too much to mean anything.
const PREFIX_MIN = 4;

function logTier() {
  const name = String(process.env.RAG_ANCHOR_LOG_LEVEL || 'light').toLowerCase();
  return TIERS[name] ?? TIERS.light;
}

function debug(tier, message) {
  if (logTier() >= TIERS[tier]) console.log(`[RagAnchor] ${message}`);
}

/**
 * The topic-bearing terms of a piece of text, lowercased and deduplicated.
 *
 * @param {string} text
 * @returns {Set<string>}
 */
function terms(text) {
  const out = new Set();
  for (const t of String(text || '').toLowerCase().match(TERM_RE) || []) {
    if (!STOPWORDS.has(t)) out.add(t);
  }
  return out;
}

/**
 * Whether one query term is in a text's term set, exactly or as a 4+ character
 * prefix either way round.
 *
 * @param {string} term
 * @param {Set<string>} textTerms  from terms()
 * @returns {boolean}
 */
function matches(term, textTerms) {
  if (textTerms.has(term)) return true;
  if (term.length < PREFIX_MIN) return false;
  for (const t of textTerms) {
    if (t.length >= PREFIX_MIN && (t.startsWith(term) || term.startsWith(t))) return true;
  }
  return false;
}

/**
 * How many DISTINCT query terms appear in `text`. Distinct, so a heading cannot
 * win by repeating one word.
 *
 * @param {Set<string>} queryTerms  from terms()
 * @param {string} text
 * @returns {{score: number, matched: string[]}}
 */
function overlap(queryTerms, text) {
  if (queryTerms.size === 0) return { score: 0, matched: [] };
  const present = terms(text);
  const matched = [...queryTerms].filter((t) => matches(t, present));
  return { score: matched.length, matched };
}

/**
 * Every heading a chunk carries, in document order, with the anchor that deep-links
 * to it and whatever body text is provably its own.
 *
 * Order is the whole mechanism for pairing anchors with headings: `sectionAnchor` is
 * the chunk's own heading (the first entry of the header block's 'A / B / C' line),
 * and `extraAnchors` holds the rest in the order the scraper folded them in. A
 * heading whose source element had no DOM id contributes no anchor at all, so a page
 * mixing anchored and unanchored headings can shift that pairing by one; the result
 * is then a wrong anchor rather than today's wrong anchor, never a broken link, and
 * an unanchored heading has nothing to cite either way.
 *
 * A leading body with no heading above it (an intro section) is deliberately left
 * out: it has no anchor, so it is not a candidate for a link.
 *
 * @param {object} chunk  needs content, sectionAnchor, extraAnchors
 * @param {string[]} extras  chunk.extraAnchors, already filtered of blanks
 * @returns {Array<{name: string, body: string, anchor: string|null}>}
 */
function anchorTargets(chunk, extras) {
  const parts = String(chunk.content || '').split('\n\n');
  const headerLine = (parts[0] || '').split('\n').find((l) => l.startsWith('[H2] '));
  const targets = [];

  // Header block: the chunk's own heading, then the ones merged beside it. Their
  // paragraphs are indistinguishable in the body, so they get no body text.
  if (headerLine) for (const name of headerLine.slice(5).split(' / ')) targets.push({ name, body: [] });

  // Body: an absorbed section opens with its own [H2] line, and every paragraph
  // after it up to the next one is that section's text.
  let sink = headerLine ? targets[0] : null;
  for (const part of parts.slice(1)) {
    const heading = /^\[H2\] ([\s\S]+)$/.exec(part);
    if (heading) {
      sink = { name: heading[1], body: [] };
      targets.push(sink);
    } else if (sink) {
      sink.body.push(part);
    }
  }

  // Anchors, in that same document order.
  let next = 0;
  targets.forEach((t, i) => {
    t.anchor = headerLine && i === 0
      ? (chunk.sectionAnchor || null)
      : (next < extras.length ? extras[next++] : null);
    t.body = t.body.join('\n\n');
  });
  return targets;
}

/**
 * The anchor to cite for one retrieved chunk.
 *
 * @param {object} chunk  the retrieved chunk (content, sectionAnchor, extraAnchors)
 * @param {string} [query]  the visitor's retrieval query; absent means "no opinion",
 *   and the chunk's own anchor is cited exactly as it was before LEO-128
 * @returns {string|null} the anchor, or null for a bare page URL
 */
function citeAnchor(chunk, query = '') {
  const extras = (chunk.extraAnchors || []).filter(Boolean);
  const own = chunk.sectionAnchor || null;
  // One heading, one anchor — nothing to choose between.
  if (extras.length === 0) return own;

  const targets = anchorTargets(chunk, extras);
  if (targets.length === 0) {
    // Extra anchors with no [H2] anywhere in the content: not a shape the scraper
    // produces. Fall back to what LEO-102 cited for it rather than invent a rule.
    debug('normal', `kept ${extras[0]} for ${chunk.url || 'an unlabelled chunk'} — source: ${extras.length} extra anchor(s) but no [H2] line in the content to match a query against`);
    return extras[0];
  }

  const q = terms(query);
  let best = 0;
  let bestHead = overlap(q, targets[0].name);
  let bestBody = overlap(q, targets[0].body);
  debug('verbose', `heading 0 "${targets[0].name.slice(0, 60)}" → #${targets[0].anchor || '(none)'}, heading score ${bestHead.score}, body score ${bestBody.score}`);
  for (let i = 1; i < targets.length; i++) {
    const head = overlap(q, targets[i].name);
    const body = overlap(q, targets[i].body);
    debug('verbose', `heading ${i} "${targets[i].name.slice(0, 60)}" → #${targets[i].anchor || '(none)'}, heading score ${head.score}, body score ${body.score}`);
    if (head.score > bestHead.score || (head.score === bestHead.score && body.score > bestBody.score)) {
      best = i;
      bestHead = head;
      bestBody = body;
    }
  }

  const chosen = targets[best].anchor;
  const page = chunk.url || 'an unlabelled chunk';
  if (best === 0) {
    debug('normal', `kept #${chosen || '(none)'} for ${page} — source: ${
      bestHead.score + bestBody.score === 0
        ? `no query term matched any of its ${targets.length} headings`
        : `its own heading "${targets[0].name.slice(0, 60)}" matched ${bestHead.matched.join(', ') || `(body: ${bestBody.matched.join(', ')})`}, and nothing beat it`
    }`);
  } else {
    debug('light', `moved ${page} to #${chosen || '(none)'} from #${targets[0].anchor || '(none)'} — source: heading ${best} of ${targets.length}, "${targets[best].name.slice(0, 60)}", matched ${
      bestHead.score > 0 ? `heading term(s) ${bestHead.matched.join(', ')}` : `body term(s) ${bestBody.matched.join(', ')} on a heading tie`
    }`);
  }
  return chosen;
}

module.exports = { citeAnchor, anchorTargets, terms, overlap, matches, STOPWORDS, PREFIX_MIN };
