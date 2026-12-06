// Cited-anchor choice for a chunk carrying more than one heading (LEO-128).
//
// LEO-102 gave an absorbed section's anchor somewhere to live (`extraAnchors`) and then
// chose between it and the chunk's own `sectionAnchor` by asking whether the header block
// had an `[H2]` line. It nearly always does, so `sectionAnchor` won every time and the
// failure LEO-102 was filed for — a hit on the appended trailing text deep-linking the
// visitor to the section BEFORE it — was unchanged. What was missing is the query: nothing
// about a chunk alone says which of its sections the retrieval hit was for.
//
// These are unit tests on the chooser itself: hand-built chunk shapes, no scraper, no DB,
// no network. The end-to-end cases over real `chunkText` output are cases I and J of
// backend/test/chunk-trailing-merge.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const { citeAnchor, anchorTargets, terms, overlap } = require('../src/services/ragAnchor');

const URL = 'https://example.com/visit';

// The two scraper shapes, spelled out. `absorbed` is flushMergeBuf's trailing branch: the
// folded section's [H2] line is in the BODY. `merged` is its push: every heading is in the
// header block, joined with ' / ', and the bodies run together with no marker between them.
const absorbed = (extra = ['office']) => ({
  url: URL,
  content: [
    '[Source: ' + URL + ']\n[H1] Visiting Us\n[H2] Welcome to the corner church',
    'The front doors are propped open whenever anyone is inside.',
    '[H2] Getting in touch with the office',
    'The annexe sits behind the main building, by the flagpole.',
  ].join('\n\n'),
  sectionAnchor: 'welcome',
  extraAnchors: extra,
});

const merged = {
  url: URL,
  content: [
    '[Source: ' + URL + ']\n[H1] Visiting Us\n[H2] Welcome to the corner church / Getting in touch with the office',
    'The front doors are propped open whenever anyone is inside.',
    'The annexe sits behind the main building, by the flagpole.',
  ].join('\n\n'),
  sectionAnchor: 'welcome',
  extraAnchors: ['office'],
};

test('terms() drops stopwords, short words and punctuation', () => {
  assert.deepEqual([...terms('What are your opening hours?')], ['opening', 'hours']);
  assert.deepEqual([...terms('office@example.org')], ['office', 'example', 'org']);
  assert.deepEqual([...terms('')], []);
  assert.deepEqual([...terms(undefined)], []);
  // Every word a stopword leaves nothing to compare on, which is the no-opinion case.
  assert.equal(terms('What about that one?').size, 0);
});

test('overlap() counts DISTINCT query terms, so repetition cannot win', () => {
  const q = terms('where is the office');
  assert.equal(overlap(q, 'the office, the office, the office').score, 1);
  assert.equal(overlap(q, 'the welcome desk').score, 0);
  assert.deepEqual(overlap(q, 'our office').matched, ['office']);
  // An empty query matches nothing rather than everything.
  assert.equal(overlap(terms('what about it'), 'the office').score, 0);
});

test('anchorTargets pairs each heading with its anchor, in document order', () => {
  const t = anchorTargets(absorbed(), ['office']);
  assert.equal(t.length, 2);
  assert.equal(t[0].anchor, 'welcome');
  assert.match(t[0].name, /^Welcome to the corner church$/);
  assert.match(t[0].body, /front doors/);
  assert.equal(t[1].anchor, 'office');
  assert.match(t[1].name, /^Getting in touch with the office$/);
  // Body is attributed only where the chunk marks the boundary — the absorbed section's
  // [H2] line does, so everything after it is provably its own text.
  assert.match(t[1].body, /flagpole/);
  assert.ok(!t[0].body.includes('flagpole'));
});

test('anchorTargets gives header-merged headings their name but no body', () => {
  const t = anchorTargets(merged, ['office']);
  assert.equal(t.length, 2);
  assert.equal(t[0].anchor, 'welcome');
  assert.equal(t[1].anchor, 'office');
  assert.equal(t[1].body, '', 'merged sections have no boundary in the body to attribute text with');
  assert.match(t[0].body, /flagpole/, 'so it all counts as the leading section’s');
});

test('an unanchored heading leaves its slot null rather than borrowing the next anchor', () => {
  // A chunk with two headings and one extra anchor: the last heading has no DOM id.
  const chunk = absorbed(['office']);
  chunk.content += '\n\n[H2] Parking and the lot next door\n\nThe bank has let us use its spaces.';
  const t = anchorTargets(chunk, ['office']);
  assert.equal(t.length, 3);
  assert.deepEqual(t.map((x) => x.anchor), ['welcome', 'office', null]);
  // ...and a query that matches it cites the bare page rather than a wrong section.
  assert.equal(citeAnchor(chunk, 'is there parking?'), null);
});

test('the query decides which heading is cited', () => {
  const chunk = absorbed();
  // The absorbed heading matched: this is the citation LEO-102 could never produce.
  assert.equal(citeAnchor(chunk, 'how do I get in touch with the office?'), 'office');
  // The chunk's own heading matched.
  assert.equal(citeAnchor(chunk, 'what is the welcome like?'), 'welcome');
  // Heading tie, broken on the absorbed section's own body text: 'flagpole' is in the
  // absorbed section and nowhere else, and neither heading mentions it.
  assert.equal(citeAnchor(chunk, 'where is the flagpole?'), 'office');
  // Nothing matched: the chunk's own anchor, exactly as before LEO-128.
  assert.equal(citeAnchor(chunk, 'what is the wifi password?'), 'welcome');
  assert.equal(citeAnchor(chunk, ''), 'welcome');
  assert.equal(citeAnchor(chunk), 'welcome');
});

test('the heading decides and the body only breaks a tie, so length cannot win', () => {
  const chunk = absorbed();
  // 'office' is in the leading section's body too, and that body is the longer one...
  chunk.content = chunk.content.replace(
    'The front doors are propped open whenever anyone is inside.',
    'The front doors are propped open whenever anyone is inside. Ask at the office desk, or the office by the door, or any office at all.',
  );
  // ...but the heading comparison is settled before any body is read.
  assert.equal(citeAnchor(chunk, 'where is the office?'), 'office');
});

test('a chunk with one anchor is untouched (the LEO-031 / LEO-032 path)', () => {
  assert.equal(citeAnchor({ url: URL, content: 'a', sectionAnchor: 'one', extraAnchors: [] }, 'anything'), 'one');
  assert.equal(citeAnchor({ url: URL, content: 'a', sectionAnchor: null }, 'anything'), null);
  assert.equal(citeAnchor({ url: URL, content: 'a' }, 'anything'), null);
  // Blank entries do not count as a second anchor.
  assert.equal(citeAnchor({ url: URL, content: 'a', sectionAnchor: 'one', extraAnchors: [null, ''] }, 'x'), 'one');
});

test('extras with no [H2] in the content fall back to what LEO-102 cited', () => {
  // Not a shape the scraper produces — extras only ever arrive with a heading. There is
  // nothing to match a query against, so the rule is left where LEO-102 put it.
  const chunk = { url: URL, content: 'just prose', sectionAnchor: null, extraAnchors: ['office'] };
  assert.equal(citeAnchor(chunk, 'where is the office?'), 'office');
  assert.equal(citeAnchor(chunk), 'office');
});

test('an intro section that absorbed the only heading on the page still cites it', () => {
  // Case H of chunk-trailing-merge: no header [H2] at all, so the absorbed heading is the
  // only thing on the page that can be linked to — whatever the query says.
  const chunk = {
    url: URL,
    content: [
      '[Source: ' + URL + ']\n[H1] Visiting Us',
      'The front doors are propped open whenever anyone is inside.',
      '[H2] Getting in touch with the office',
      'The annexe sits behind the main building, by the flagpole.',
    ].join('\n\n'),
    sectionAnchor: null,
    extraAnchors: ['office'],
  };
  assert.equal(citeAnchor(chunk, 'where is the office?'), 'office');
  assert.equal(citeAnchor(chunk, 'what is the wifi password?'), 'office');
  assert.equal(citeAnchor(chunk), 'office');
});

test('three headings: the middle one is reachable too', () => {
  const chunk = {
    url: URL,
    content: [
      '[Source: ' + URL + ']\n[H1] Visiting Us\n[H2] Welcome',
      'The front doors are propped open.',
      '[H2] Getting in touch with the office',
      'The annexe sits behind the main building.',
      '[H2] Parking and the lot next door',
      'The bank has let us use its spaces.',
    ].join('\n\n'),
    sectionAnchor: 'welcome',
    extraAnchors: ['office', 'parking'],
  };
  assert.equal(citeAnchor(chunk, 'how do I reach the office?'), 'office');
  assert.equal(citeAnchor(chunk, 'where do I park?'), 'parking');
  assert.equal(citeAnchor(chunk, 'the bank next door'), 'parking');
  assert.equal(citeAnchor(chunk, 'how warm is the welcome?'), 'welcome');
});
