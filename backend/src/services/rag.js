const Chunk = require('../models/Chunk');
const { embedQuery } = require('./embeddings');
// Siblings are scored in memory; ragScore puts that score on the SAME scale as
// the Phase 1 vectorSearchScore, and owns the sibling bar (LEO-135).
const { siblingThresholdFor, keepSibling } = require('./ragScore');
// Finished events go to the BACK of the retrieval order, never out of it (LEO-142).
const { demoteStaleEvents } = require('./contentDate');
// Phase 1 is no longer a hard cutoff: ragSelect owns the rule (LEO-139).
const { selectRelevant } = require('./ragSelect');
// Rerank fixes the ORDER vector search gets wrong; it never gates (LEO-140).
const { rerankChunks, rerankEnabled, RERANK_CANDIDATES } = require('./ragRerank');

const MAX_CHUNKS = 10;
const MAX_CONTEXT_CHARS = 6000;
const DEFAULT_THRESHOLD = 0.75;

// Human-readable name for a source page, so Leo can link it as prose rather than
// pasting a bare URL (LEO-031). pageH1 is the scraped page title; manual/uploaded
// chunks have no H1, so fall back to the chunk label and finally to the URL path.
function pageName(chunk) {
  if (chunk.pageH1) return chunk.pageH1.trim();
  if (chunk.label) return chunk.label.trim();
  // Parse the pathname rather than the raw string: query and hash drop out for free,
  // and a root URL yields '' instead of a stray piece of the hostname.
  let slug = '';
  try {
    slug = new URL(chunk.url).pathname.replace(/\/+$/, '').split('/').pop() || '';
  } catch {
    slug = '';
  }
  return slug.replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ').trim() || 'this page';
}

// Anchor to deep-link for a chunk (LEO-102). A section too small to stand alone is folded
// into the chunk before it by the scraper's trailing merge: its [H2] line travels with the
// body, its metadata does not, and its anchor rides along in `extraAnchors`. Prefer the
// heading whose text actually heads this chunk — the one in the header block, which
// `sectionAnchor` describes. Only when the receiving chunk had no heading of its own is the
// absorbed heading the one this text sits under, so only then is its anchor the right link.
function citeAnchor(chunk) {
  const extras = (chunk.extraAnchors || []).filter(Boolean);
  if (extras.length === 0) return chunk.sectionAnchor || null;
  const header = (chunk.content || '').split('\n\n')[0];
  return /^\[H2\] /m.test(header) ? (chunk.sectionAnchor || null) : extras[0];
}

// Pack chunks into a context string up to maxChars. An oversized chunk is
// SKIPPED rather than aborting the loop (LEO-020) — small high-scoring
// siblings later in the list still fit. Chunk order is score order, so the
// packing remains greedy-by-relevance.
// sources entries are { url, name } — the name is what Leo uses as link text.
function packContext(chunks, maxChars) {
  let context = '';
  const sources = [];
  const seenUrls = new Set();
  for (const chunk of chunks) {
    if (context.length + chunk.content.length > maxChars) continue;
    context += chunk.content + '\n\n';
    // Dedup on the BARE page URL, not the anchored one, so a page contributing two
    // sections still yields a single source entry (LEO-032).
    if (seenUrls.has(chunk.url)) continue;
    seenUrls.add(chunk.url);
    const anchor = citeAnchor(chunk);
    sources.push({
      url: anchor ? `${chunk.url}#${anchor}` : chunk.url,
      name: pageName(chunk),
    });
  }
  return { context, sources };
}

async function retrieveContext(domain, query, threshold = DEFAULT_THRESHOLD) {
  const queryEmbedding = await embedQuery(query);
  const siblingThreshold = siblingThresholdFor(threshold);

  // ── Phase 1: semantic vector search ──────────────────────────────────────
  // Pull a wider candidate set only when there is a reranker to narrow it.
  const wantRerank = rerankEnabled();
  const chunks = await Chunk.aggregate([
    {
      $vectorSearch: {
        index: 'vector_index',
        path: 'embedding',
        queryVector: queryEmbedding,
        numCandidates: 100,
        limit: wantRerank ? RERANK_CANDIDATES : MAX_CHUNKS,
        filter: { domain },
      },
    },
    {
      $project: { content: 1, url: 1, source: 1, chunkIndex: 1, pageH1: 1, label: 1, sectionAnchor: 1, extraAnchors: 1, contentDate: 1, contentIsEvent: 1, score: { $meta: 'vectorSearchScore' } },
    },
  ]);

  // Re-score each (query, chunk) pair and reorder; a Voyage failure comes back
  // as plain vector order, so chat never depends on it (LEO-140).
  const { chunks: ranked, applied } = await rerankChunks(query, chunks);
  const shortlist = ranked.slice(0, MAX_CHUNKS);

  // Everything at or above the threshold, plus the top few above the floor —
  // a 0.709 chunk that holds the answer is weak context, not no context (LEO-139).
  // Those sub-threshold hits land in the LEO-038 'low' band, so Leo hedges.
  const { relevant } = selectRelevant(shortlist, { threshold, preserveOrder: applied });
  if (relevant.length === 0) return { context: '', ownerReplyContext: '', sources: [], topScore: chunks[0]?.score ?? 0 };

  // ── Phase 2: tree siblings ────────────────────────────────────────────────
  // Pull remaining chunks from every page that produced a primary hit.
  // Score each against the query embedding on the Atlas normalised scale (ragScore);
  // include those above the sibling bar.
  // TODO (semantic chunking): narrow candidates to chunkIndex within ±2 of a primary hit
  //   instead of the full page — meaningful once chunk boundaries are concept boundaries.
  const primaryIds = new Set(relevant.map(c => c._id.toString()));
  const matchedUrls = [...new Set(relevant.filter(c => c.source !== 'owner_reply').map(c => c.url))];

  let siblings = [];
  if (matchedUrls.length > 0) {
    const candidates = await Chunk.find({
      domain,
      url: { $in: matchedUrls },
      source: { $nin: ['owner_reply'] },
    }).select('content url source chunkIndex pageH1 label sectionAnchor extraAnchors contentDate contentIsEvent embedding').lean();

    for (const c of candidates) {
      if (primaryIds.has(c._id.toString())) continue;
      const { keep, score } = keepSibling(queryEmbedding, c.embedding, siblingThreshold, c.url);
      if (keep) {
        siblings.push({ content: c.content, url: c.url, source: c.source, chunkIndex: c.chunkIndex, pageH1: c.pageH1, label: c.label, sectionAnchor: c.sectionAnchor, extraAnchors: c.extraAnchors, contentDate: c.contentDate, contentIsEvent: c.contentIsEvent, score });
      }
    }
    siblings.sort((a, b) => b.score - a.score);
  }

  // ── Build context ─────────────────────────────────────────────────────────
  const pageChunks  = relevant.filter(c => c.source !== 'owner_reply');
  const replyChunks = relevant.filter(c => c.source === 'owner_reply');

  const { context, sources } = packContext(demoteStaleEvents([...pageChunks, ...siblings]), MAX_CONTEXT_CHARS);

  let ownerReplyContext = '';
  for (const chunk of replyChunks) {
    ownerReplyContext += chunk.content + '\n\n';
  }

  // Max, not relevant[0]: in rerank order position 0 is the best PAIR, and the
  // band (confidence.js) is calibrated on the Atlas vector scale (LEO-140).
  const topScore = Math.max(...relevant.map(c => c.score ?? 0));
  return { context: context.trim(), ownerReplyContext: ownerReplyContext.trim(), sources, topScore };
}

module.exports = { retrieveContext, packContext };
