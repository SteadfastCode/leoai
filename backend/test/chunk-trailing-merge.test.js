// Trailing micro-chunk merge (LEO-048).
//
// chunkText's pre-pass absorbs tiny *sections* (TINY_BUF_THRESHOLD = 200 chars), but the
// two TRAILING flushes did not. After a flush inside splitOversizedSection, `buf` holds only
// the carried trailingOverlap tail — so an oversized section whose last unit is short ends in
// a chunk whose only new body is that unit. The symptom on real staff-bio pages: a final
// chunk holding one duplicated sentence of overlap plus an email address, which embeds as a
// near-duplicate of the chunk before it and crowds a real hit out of the top-k.
//
// Three cases, all inline fixtures — no DB, no network, no scrape:
//   A  oversized section, last unit is an email line      → email merges into the chunk before
//   B  oversized section, trailing flush is PURE overlap   → nothing to add, chunk is dropped
//   C  merge path, final flushMergeBuf body under 200      → merges, carrying its [H2] line
//
// All three pages must be big enough to have produced a chunk BEFORE the trailing flush:
// a page whose whole text fits inside CHUNK_MAX comes out as one chunk and never reaches
// the trailing merge at all (LEO-147) — that page shape is case D below, not case C.
//
// Fixture paragraph lengths are load-bearing: they are sized so the second flush lands on the
// unit immediately before the short tail. If CHUNK_TARGET/CHUNK_MAX/CHUNK_OVERLAP ever move,
// re-tune the fixtures rather than relaxing the assertions.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { chunkText } = require('../src/services/scraper');

// Requiring rag.js (for packContext, the citation builder) pulls the embeddings service;
// stub it so no Voyage key is needed — packContext itself never touches it.
const srcDir = path.join(__dirname, '..', 'src');
require.cache[require.resolve(path.join(srcDir, 'services', 'embeddings.js'))] = {
  id: 'stub', filename: 'stub', loaded: true,
  exports: { embedQuery: async () => [0], embedTexts: async () => [[0]] },
};
const { packContext } = require('../src/services/rag');

const TINY_BUF_THRESHOLD = 200; // mirrors the scraper constant (not exported)

// Strip the [Source]/[H1]/[H2] header block, leaving the body paragraphs.
function bodyOf(chunk) {
  const parts = chunk.content.split('\n\n');
  assert.match(parts[0], /^\[Source: /, 'chunk content must open with the header block');
  return parts.slice(1).join('\n\n');
}

function assertContiguous(chunks) {
  assert.deepEqual(chunks.map((c) => c.chunkIndex), chunks.map((_, i) => i));
}

const BIO = [
  'Jane Okoro joined the pastoral staff in 2014 after a decade of community organising in the Lehigh Valley. She studied at a small liberal arts college, then spent four years abroad teaching literacy classes to adults who had never been given the chance to finish school. Her work there shaped the way she thinks about hospitality, and she returns to those years often when she teaches on welcome.',
  'Back home she took a role coordinating volunteers for a food pantry that served nine townships. The pantry had three refrigerators and a waiting list that never shrank, and the experience taught her the difference between charity that soothes a conscience and care that changes a household. She wrote a short handbook on the subject that two neighbouring congregations still use.',
  'She leads the adult formation track and oversees the small-group network, which has grown from four groups to twenty-six under her care. She is unreasonably fond of index cards, keeps a running list of every person she has promised to call, and has never once lost the list. Her colleagues describe her planning style as relentless and her manner as unhurried, which is a combination she insists anyone can learn.',
  'Jane also directs the summer service programme, a six-week placement that pairs high-school students with local tradespeople and nonprofits. The programme began as an experiment with eleven students and now places more than seventy each year. Graduates write back years later to say it was the first time an adult had trusted them with real work, which is exactly the outcome she had hoped for. She keeps every one of those letters in a shoebox on the shelf above her desk, and she reads a few of them whenever a grant application is rejected or a placement falls through at the last minute. Outside her work she restores wooden canoes in a leaky garage, plays a mediocre game of chess, and reads more biography than is strictly good for anyone. She and her husband have two grown children and a dog of uncertain ancestry who attends most staff meetings, sleeps through the difficult parts, and has opinions about the coffee. If you would like to talk with her about joining a group, about volunteering with the pantry, or about anything at all that is weighing on you this week, she would genuinely rather hear from you than not. She answers her own email and she answers it slowly. She has served on the missions board since 2019.',
];
const EMAIL = 'jane@example.org';
const BIO_URL = 'https://example.com/staff/jane-okoro';
const bioText = (paras) => ['[H1] Our Staff', '[H2] Pastor Jane Okoro', ...paras].join('\n\n');

test('A — a short trailing unit merges into the previous chunk of the same section', () => {
  const chunks = chunkText(bioText([...BIO, EMAIL]), BIO_URL);

  // The fixture must actually exercise the oversized-section split, not the merge path.
  assert.ok(chunks.length >= 2, `expected a split section, got ${chunks.length} chunk(s)`);

  for (const c of chunks) {
    assert.ok(bodyOf(c).length >= TINY_BUF_THRESHOLD,
      `chunk ${c.chunkIndex} body is ${bodyOf(c).length} chars: ${JSON.stringify(bodyOf(c))}`);
  }

  const withEmail = chunks.filter((c) => c.content.includes(EMAIL));
  assert.equal(withEmail.length, 1, 'the email must land in exactly one chunk');
  assert.equal(withEmail[0], chunks[chunks.length - 1], 'it belongs to the last chunk of the section');
  // ...and that chunk is a real chunk of prose, not an overlap tail wearing a header.
  assert.match(bodyOf(withEmail[0]), /summer service programme|index cards|missions board/);

  assertContiguous(chunks);
  // Nothing dropped: every fixture paragraph still appears somewhere.
  const all = chunks.map((c) => c.content).join('\n');
  for (const p of BIO) assert.ok(all.includes(p.slice(0, 60)), `lost paragraph: ${p.slice(0, 40)}…`);
});

test('B — a trailing flush that is pure carried overlap is dropped, not pushed', () => {
  const chunks = chunkText(bioText(BIO), BIO_URL);

  assert.ok(chunks.length >= 2, `expected a split section, got ${chunks.length} chunk(s)`);
  for (const c of chunks) {
    assert.ok(bodyOf(c).length >= TINY_BUF_THRESHOLD,
      `chunk ${c.chunkIndex} body is ${bodyOf(c).length} chars: ${JSON.stringify(bodyOf(c))}`);
  }
  // The overlap sentence is the tail of the last chunk; it must not also be a chunk of its own.
  const tail = 'She has served on the missions board since 2019.';
  assert.match(bodyOf(chunks[chunks.length - 1]), new RegExp(`${tail.replace(/\./g, '\\.')}$`));
  assertContiguous(chunks);
});

const H2_A = 'What we believe about welcome and the hospitality of strangers';
const SEC_A = 'Our congregation has met on this corner for ninety-one years, and for most of that time the front doors have been propped open whenever anyone was inside. That habit is the plainest statement of what we believe about welcome: that a stranger is not a project, and that the first thing a visitor owes us is nothing at all. We try to make the building easy to enter and easy to leave, and we try to make the people inside easy to talk to. There is no sign-in sheet, no name badge, and nobody will ask you to stand up.\n\nIn practice that means a few concrete things. Someone is at the side entrance for the half hour before anything begins. The nursery is staffed by people who have been checked and trained, and you are welcome to keep your child with you instead. The room is loud before and quiet after, which some people find backwards and others find exactly right. If the parking lot is full, the bank next door has let us use its spaces for thirty years.';
const H2_B = 'Getting in touch with the office before you come to visit us';
const SEC_B = 'The office sits in the annexe behind the main building, and the side door by the flagpole is the easier one to find.\n\noffice@example.org';

// A second paragraph for section A, which takes it past CHUNK_MAX on its own (1952 + its
// heading) so the section is paragraph-split and a chunk exists on the page before the
// trailing flush runs. SEC_A alone leaves the page at 1235 chars — under CHUNK_MAX, so it
// stays whole and the trailing flush has nothing to absorb into (LEO-147, LEO-160).
const SEC_A_MORE = 'The building is older than anyone who uses it, and it shows its age the way old buildings do. The floor in the back corner slopes toward the radiator, the third pew from the front creaks under anybody heavier than a child, and the window above the side door has been held together with lead and patience since long before any of us arrived. None of that is on the list of things we mean to fix, because the list is short and the roof is on it. What we do keep in good repair is the ramp at the side entrance, the railing beside it, and the lighting in the lot, because those three things decide whether a person can get inside at all. A visitor who cannot get through the door has not been welcomed, however warmly we meant it, and we would rather spend the money there than on anything that only looks like hospitality. If something about the building makes it hard for you to be here, tell whoever is standing nearest the door and it will be on the list before you have finished your coffee.';
const SEC_A_LONG = `${SEC_A}\n\n${SEC_A_MORE}`;

test('C — the final flushMergeBuf merges a short trailing section, keeping its heading', () => {
  // SEC_B measures 206 chars with its H2 (so the tiny-section pre-pass leaves it alone) but
  // its body alone is 136 — exactly the gap the trailing flush used to turn into a chunk.
  const text = ['[H1] Visiting Us', `[H2] ${H2_A}`, SEC_A_LONG, `[H2] ${H2_B}`, SEC_B].join('\n\n');
  const chunks = chunkText(text, 'https://example.com/visit');

  // It must ABSORB, not push: the closing section's [H2] line travelled into the previous
  // chunk's body. A header entry instead would mean the page merged whole (that is case D)
  // and this test would be passing without reaching the trailing-merge branch at all.
  assert.ok(chunks.length >= 2, `expected a split page, got ${chunks.length} chunk(s)`);
  const last = chunks[chunks.length - 1];
  assert.ok(!last.content.split('\n\n')[0].includes(H2_B), 'the absorbed heading is not a header entry');
  assert.ok(bodyOf(last).endsWith(`[H2] ${H2_B}\n\n${SEC_B}`), 'the absorbed body carries its [H2] line');

  for (const c of chunks) {
    assert.ok(bodyOf(c).length >= TINY_BUF_THRESHOLD,
      `chunk ${c.chunkIndex} body is ${bodyOf(c).length} chars: ${JSON.stringify(bodyOf(c))}`);
  }
  const all = chunks.map((c) => c.content).join('\n');
  assert.ok(all.includes('office@example.org'), 'the merged section keeps its email');
  assert.ok(all.includes(H2_B), 'the merged section keeps its [H2] heading text');
  assert.ok(all.includes(SEC_A.slice(0, 60)), 'the preceding section survives the merge');
  assertContiguous(chunks);
});

// ── Absorbed anchors (LEO-102) ────────────────────────────────────────────────────────
//
// The trailing merge above folds a too-small final section into the chunk before it. The
// text and the [H2] line travel; the metadata does not — the receiving chunk keeps its own
// sectionH2/label/sectionAnchor, and the absorbed section's anchor used to be written
// nowhere at all. rag.js builds Leo's cited link as `url#sectionAnchor`, so the absorbed
// heading became unlinkable and a hit on the appended text deep-linked to the heading
// BEFORE it. `extraAnchors` carries the absorbed anchor alongside.
//
// Boundaries and content must not move: every case below asserts the chunk text
// byte-for-byte against what main produces, so a change in chunk shape fails here first.

const VISIT_URL = 'https://example.com/visit';
const header = (...lines) => ['[Source: ' + VISIT_URL + ']', ...lines].join('\n');

// LEO-147 re-shaped cases D and E, deliberately. Both pages fit under CHUNK_MAX
// whole, so the merge loop no longer flushes at an H2 and the trailing-merge path
// is never reached for them: the same one chunk comes out with the same body text,
// but the second section's [H2] line is now a HEADER entry rather than a marker
// stranded mid-body, and its anchor rides in extraAnchors from the merge instead
// of from the absorption. The absorption path itself is still exercised on pages
// that really are oversized — A and B through splitOversizedSection's trailing
// flush, C through flushMergeBuf's — but those three pass no anchors, so the
// absorbed-anchor half of LEO-102 moved to cases G and H at the foot of this
// file when D and E stopped reaching it (LEO-160).

test('D — two small sections merge into one chunk, both headings in the header', () => {
  const text = ['[H1] Visiting Us', `[H2#welcome] ${H2_A}`, SEC_A, `[H2#office] ${H2_B}`, SEC_B].join('\n\n');
  const chunks = chunkText(text, VISIT_URL);

  assert.equal(chunks.length, 1);
  assert.equal(
    chunks[0].content,
    `${header('[H1] Visiting Us', `[H2] ${H2_A} / ${H2_B}`)}\n\n${SEC_A}\n\n${SEC_B}`,
  );

  // The chunk still leads with section A — that is what the bulk of its text is —
  // so A's heading and anchor stay primary.
  assert.equal(chunks[0].sectionH2, H2_A);
  assert.equal(chunks[0].sectionAnchor, 'welcome');
  assert.equal(chunks[0].label, `${H2_A} / ${H2_B}`);
  // ...and the merged heading's anchor is still not lost.
  assert.deepEqual(chunks[0].extraAnchors, ['office']);
  assertContiguous(chunks);
});

test('D2 — a page with no trailing merge is unchanged, with an empty extraAnchors', () => {
  const text = ['[H1] Visiting Us', `[H2#welcome] ${H2_A}`, SEC_A].join('\n\n');
  const chunks = chunkText(text, VISIT_URL);

  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].content, `${header('[H1] Visiting Us', `[H2] ${H2_A}`)}\n\n${SEC_A}`);
  assert.equal(chunks[0].sectionAnchor, 'welcome');
  assert.deepEqual(chunks[0].extraAnchors, []);
});

// An intro section (no heading of its own, so no anchor of its own) that absorbs a trailing
// anchored section. Here the absorbed heading is the ONLY heading in the chunk, so it is the
// heading the chunk's trailing text sits under — and before LEO-102 this page offered the
// visitor no anchor at all.
const INTRO = SEC_A.replace(
  'has let us use its spaces for thirty years.',
  'has let us use its spaces for thirty years, and nobody there has ever once complained about it to us.',
);
const introText = ['[H1] Visiting Us', INTRO, `[H2#office] ${H2_B}`, SEC_B].join('\n\n');

test('E — an intro section merged with the one heading on the page takes that heading', () => {
  const chunks = chunkText(introText, VISIT_URL);

  assert.equal(chunks.length, 1);
  assert.equal(
    chunks[0].content,
    `${header('[H1] Visiting Us', `[H2] ${H2_B}`)}\n\n${INTRO}\n\n${SEC_B}`,
  );
  // The only heading in the chunk is the one its trailing text sits under, so it is
  // the chunk's own heading now — and the anchor the citation builder cites (case F)
  // is the same 'office' either way.
  assert.equal(chunks[0].sectionH2, H2_B);
  assert.equal(chunks[0].sectionAnchor, 'office');
  assert.deepEqual(chunks[0].extraAnchors, []);
});

test('F — the citation builder prefers the heading this chunk actually sits under', () => {
  // Receiving chunk heads its own section: the original anchor still wins, because the
  // chunk is section A with a tail of B, not the other way round.
  const merged = chunkText(
    ['[H1] Visiting Us', `[H2#welcome] ${H2_A}`, SEC_A, `[H2#office] ${H2_B}`, SEC_B].join('\n\n'),
    VISIT_URL,
  );
  assert.equal(packContext(merged, 6000).sources[0].url, `${VISIT_URL}#welcome`);

  // Receiving chunk has no heading of its own: the absorbed heading is the one the matched
  // text sits under, so that anchor is cited instead of a bare URL.
  const absorbed = chunkText(introText, VISIT_URL);
  assert.equal(packContext(absorbed, 6000).sources[0].url, `${VISIT_URL}#office`);

  // No second anchor: unchanged from today, including the no-anchor-at-all case.
  assert.equal(
    packContext([{ content: 'a', url: VISIT_URL, label: 'P', sectionAnchor: 'one', extraAnchors: [] }], 6000).sources[0].url,
    `${VISIT_URL}#one`,
  );
  assert.equal(
    packContext([{ content: 'a', url: VISIT_URL, label: 'P', sectionAnchor: null }], 6000).sources[0].url,
    VISIT_URL,
  );
});

// ── Absorbed anchors, the absorption path (LEO-160) ───────────────────────────────────
//
// D and E are MERGE-path pages: each fits inside CHUNK_MAX whole, so the second heading
// lands in the chunk's header block and its anchor is written by flushMergeBuf's push.
// Neither reaches appendToLast — the other half of LEO-102, where a short final section is
// folded into a chunk that already exists, its [H2] line travels into the BODY, and the
// anchor has nowhere to go but extraAnchors. G and H cover that half: the same closing
// section, on a page whose first section is oversized, so a chunk is already there when
// the trailing flush runs. G's receiving chunk heads its own section; H's is an intro
// section with no heading of its own, which is the case that changes what rag.js cites.

test('G — a section absorbed by the trailing flush keeps its anchor in extraAnchors', () => {
  const text = ['[H1] Visiting Us', `[H2#welcome] ${H2_A}`, SEC_A_LONG, `[H2#office] ${H2_B}`, SEC_B].join('\n\n');
  const chunks = chunkText(text, VISIT_URL);

  assert.equal(chunks.length, 2);
  const last = chunks[1];
  // Absorbed, not pushed: the [H2] line is in the body, and the header is unchanged.
  assert.ok(last.content.endsWith(`[H2] ${H2_B}\n\n${SEC_B}`), 'the absorbed text carries its [H2] line');
  assert.equal(last.content.split('\n\n')[0], header('[H1] Visiting Us', `[H2] ${H2_A}`));

  // The receiving chunk's own metadata does not move...
  assert.equal(last.sectionH2, H2_A);
  assert.equal(last.sectionAnchor, 'welcome');
  assert.equal(last.label, H2_A);
  // ...so without extraAnchors the absorbed heading's DOM id leaves the corpus entirely.
  assert.deepEqual(last.extraAnchors, ['office']);
  assert.deepEqual(chunks[0].extraAnchors, [], 'only the chunk that received it carries it');

  // This chunk heads section A, so section A is still what it is cited as (cf. case F).
  assert.equal(packContext([last], 6000).sources[0].url, `${VISIT_URL}#welcome`);
  assertContiguous(chunks);
});

test('H — an absorbed anchor is the cited one when the receiving chunk has no heading', () => {
  const chunks = chunkText(['[H1] Visiting Us', SEC_A_LONG, `[H2#office] ${H2_B}`, SEC_B].join('\n\n'), VISIT_URL);

  assert.equal(chunks.length, 2);
  const last = chunks[1];
  assert.ok(last.content.endsWith(`[H2] ${H2_B}\n\n${SEC_B}`), 'the absorbed text carries its [H2] line');
  assert.equal(last.content.split('\n\n')[0], header('[H1] Visiting Us'));
  assert.equal(last.sectionAnchor, null, 'an intro section has no heading, so no anchor of its own');
  assert.deepEqual(last.extraAnchors, ['office']);

  // The absorbed heading is the only heading in the chunk, so the absorbed text sits under
  // it: before LEO-102 this page gave the visitor no anchor to deep-link to at all.
  assert.equal(packContext([last], 6000).sources[0].url, `${VISIT_URL}#office`);
  // The chunk before it is untouched and still has nothing to cite but the bare page.
  assert.equal(packContext([chunks[0]], 6000).sources[0].url, VISIT_URL);
  assertContiguous(chunks);
});

// ── The cited anchor follows the query (LEO-128) ───────────────────────────────────────
//
// `extraAnchors` made the absorbed anchor addressable. LEO-102's citation rule then never
// reached it unless the receiving chunk had no heading of its own — case H and nothing
// else — so for G and D the headline failure stood: a visitor whose answer came from the
// absorbed tail was still deep-linked to the section BEFORE it. The query is what says
// which of a chunk's sections the hit was for, so packContext takes it and ragAnchor
// scores the chunk's headings against it (see backend/test/rag-anchor.test.js for the
// chooser's own tests). No query at all, or one matching nothing, cites exactly what
// cases F, G and H above already assert.

test('I — a hit on the absorbed section is cited as the absorbed section', () => {
  const text = ['[H1] Visiting Us', `[H2#welcome] ${H2_A}`, SEC_A_LONG, `[H2#office] ${H2_B}`, SEC_B].join('\n\n');
  const last = chunkText(text, VISIT_URL).at(-1);
  assert.deepEqual(last.extraAnchors, ['office'], 'case G shape: the absorbed anchor rides along');

  // The absorbed heading matched the question. On main this is `#welcome` — the chunk has
  // a [H2] line of its own in the header, so `sectionAnchor` won regardless of the query.
  assert.equal(
    packContext([last], 6000, 'how do I get in touch with the office?').sources[0].url,
    `${VISIT_URL}#office`,
  );
  // Neither heading mentions the flagpole, but the absorbed section's body does and the
  // receiving chunk's does not.
  assert.equal(packContext([last], 6000, 'where is the flagpole?').sources[0].url, `${VISIT_URL}#office`);
  // The receiving chunk's own heading matched: unchanged.
  assert.equal(
    packContext([last], 6000, 'what do you believe about welcome?').sources[0].url,
    `${VISIT_URL}#welcome`,
  );
  // Nothing matched: unchanged, and identical to passing no query at all (case G).
  assert.equal(packContext([last], 6000, 'what is the wifi password?').sources[0].url, `${VISIT_URL}#welcome`);
  assert.equal(packContext([last], 6000).sources[0].url, `${VISIT_URL}#welcome`);
});

test('J — the merge path picks by heading too, which is the case LEO-102 never changed', () => {
  // Case D: one chunk, both headings in its header block, 'office' in extraAnchors.
  const chunks = chunkText(
    ['[H1] Visiting Us', `[H2#welcome] ${H2_A}`, SEC_A, `[H2#office] ${H2_B}`, SEC_B].join('\n\n'),
    VISIT_URL,
  );
  assert.equal(chunks.length, 1);
  assert.deepEqual(chunks[0].extraAnchors, ['office']);

  assert.equal(
    packContext(chunks, 6000, 'how do I get in touch with the office?').sources[0].url,
    `${VISIT_URL}#office`,
  );
  assert.equal(
    packContext(chunks, 6000, 'what do you believe about welcome?').sources[0].url,
    `${VISIT_URL}#welcome`,
  );
  // Both headings are in the header and their paragraphs run together, so nothing in the
  // body says where one section ends: a heading tie falls back to the leading section,
  // which is what the bulk of the chunk is. Only the absorption path (case I) can do
  // better, because only there is the boundary written down.
  assert.equal(packContext(chunks, 6000, 'where is the flagpole?').sources[0].url, `${VISIT_URL}#welcome`);
});
