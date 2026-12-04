// Thin-page measurement parity between rescrapeSite and embedPageData (LEO-168).
//
// rescrapeSite decides "is this page thin?" at fetch time with estimateContentLen,
// and embedPageData decides it again with keepPara(p, cs). The two were measuring
// different things: estimateContentLen called keepPara WITHOUT cs, so it kept the
// site-wide chrome (LEO-141) that embedPageData strips.
//
// What that cost, on a staff card carrying a chrome paragraph:
//   * chrome kept  ⇒ over THIN_PAGE_THRESHOLD ⇒ not thin ⇒ into changedPages;
//   * chrome stripped inside embedPageData ⇒ under the threshold ⇒ handed back as
//     thinPageData, which rescrapeSite discarded (it destructured normalChunks only);
//   * excluded from allThinPages too, by the same cs-blind measure, so no group chunk.
// The URL was in pageHashUpdates all the same, and persistRescrapeResult reads a
// changed URL with zero chunks as "the site deleted this page": clearChunksForUrl
// wiped its stored chunks while the new contentHash was written, so the page was
// gone from the corpus AND read as unchanged from then on — never rebuilt. That is
// the 0a0ab27 staff-card case (name/title/email only) the group-chunk work exists
// to protect.
//
// Driven against the real rescrapeSite over a local fixture server. Voyage, Claude,
// Puppeteer and robots.txt are stubbed through require.cache; 127.0.0.1 is the only
// I/O. Every fixture page is server-rendered with an H1, so Pass 2 is never needed.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');

const srcDir = path.join(__dirname, '..', 'src');

function stubModule(resolvedPath, exportsObject) {
  require.cache[resolvedPath] = {
    id: resolvedPath,
    filename: resolvedPath,
    loaded: true,
    exports: exportsObject,
  };
}

stubModule(require.resolve(path.join(srcDir, 'services', 'embeddings.js')), {
  embedTexts: async (texts) => texts.map(() => [0.1, 0.2]),
  embedQuery: async () => [0.1, 0.2],
});
stubModule(require.resolve(path.join(srcDir, 'services', 'claude.js')), {
  analyzePageStructure: async () => ({ exclude: [], include: [] }),
});
stubModule(require.resolve(path.join(srcDir, 'services', 'puppeteerNav.js')), {
  launchBrowser: async () => ({ close: async () => {} }),
  acquirePage: async () => { throw new Error('Puppeteer is not available in this suite'); },
  releasePage: () => {},
  navigate: async () => {},
  noteFallback: () => {},
  puppeteerSummary: () => null,
});
stubModule(require.resolve(path.join(srcDir, 'services', 'robots.js')), {
  LEO_USER_AGENT: 'LeoAI-test/1.0',
  shouldSkipUrl: async () => false,
  summariseRobots: () => {},
});

const { rescrapeSite } = require('../src/services/scraper');
const { fingerprint } = require('../src/services/boilerplate');

// --- fixture site -----------------------------------------------------------

// On every page, and over BOILERPLATE_MAX (200) so seenParaHashes never touches it:
// stripping this is the site-wide pass's job, not paragraph dedup's. Long enough that
// a staff card carrying it clears THIN_PAGE_THRESHOLD (300) while the chrome is kept.
const CHROME = 'This site is protected by reCAPTCHA and the Google Privacy Policy and Terms of Service apply. '
  + 'Copyright 2026 Fixture Chapel, all rights reserved. Site built and maintained by somebody else entirely, '
  + 'who would like you to know about it in the footer of every single page of the site, at a length that on '
  + 'its own carries a two-line staff card over the three-hundred-character thin-page threshold.';

const BODY = (name) => `This is the body copy that belongs to the ${name} page and nowhere else on the fixture `
  + `site. It runs well past THIN_PAGE_THRESHOLD once the chrome above is stripped, so the ${name} page is `
  + 'chunked as a normal page rather than folded into a multi-URL group chunk, which is what keeps this '
  + `fixture's two staff cards the only thin pages in the crawl. Padding follows: ${name} ${name} ${name} `
  + `${name} ${name} ${name} ${name} ${name} ${name} ${name} ${name} ${name} ${name} ${name} ${name}.`;

const SPOKES = ['about', 'give', 'visit', 'what-we-believe'];
const STAFF = ['ann', 'bob'];

// The OTHER half of the divergence, which no cs-aware measure can close: embedPageData
// also applies cross-page paragraph dedup. These three paragraphs are each under
// BOILERPLATE_MAX (200) so they dedup, and they appear on /about as well as on
// /staff/cid. /about sorts first, so it keeps them and /staff/cid is emptied — over the
// threshold when rescrapeSite measures it, thin by the time embedPageData is done.
const SHARED = [1, 2, 3].map((n) => `Paragraph ${n} of Cid's biography, which the about page reproduces in full `
  + `and which paragraph dedup therefore credits to the about page rather than to this one. (${n})`);

function pageHtml(title, paragraphs, links = []) {
  return `<!doctype html><html><head><title>${title}</title></head><body>`
    + `<h1>${title}</h1>`
    + paragraphs.map((p) => `<p>${p}</p>`).join('')
    + links.map((href) => `<a href="${href}">${href}</a>`).join('')
    + '</body></html>';
}

const ROUTES = {
  '/': pageHtml('Fixture Chapel', [BODY('home'), CHROME],
    [...SPOKES.map((s) => `/${s}`), ...STAFF.map((s) => `/staff/${s}`), '/staff/cid']),
};
for (const s of SPOKES) {
  const paras = s === 'about' ? [BODY(s), ...SHARED, CHROME] : [BODY(s), CHROME];
  ROUTES[`/${s}`] = pageHtml(`Spoke ${s}`, paras, ['/']);
}
// The whole point: a name, an email, and the chrome. Nothing else.
for (const s of STAFF) ROUTES[`/staff/${s}`] = pageHtml(s.toUpperCase(), [`${s}@fixture.test`, CHROME], ['/']);
ROUTES['/staff/cid'] = pageHtml('CID', SHARED, ['/']);

let server;
let baseUrl;
// siteChrome carries the PREVIOUS crawl's fingerprints, which is how a rescrape strips
// chrome (this crawl's own tally is only complete at the end). No stored hashes, so every
// page reads as changed — the state the bug needs. One hook: a second root `before` does
// not reliably see the first one's assignments.
let result;

test.before(async () => {
  server = http.createServer((req, res) => {
    const body = ROUTES[new URL(req.url, 'http://x').pathname];
    if (!body) {
      res.writeHead(404, { 'Content-Type': 'text/html' });
      res.end('<html><body>not found</body></html>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  result = await rescrapeSite(baseUrl, [], {
    crawlSettings: {},
    siteChrome: { fingerprints: [fingerprint(CHROME)] },
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

function coveredUrls(res) {
  const covered = new Set();
  for (const c of [...res.embeddedChunks, ...res.thinGroupChunks]) {
    covered.add(c.url);
    for (const u of c.sourceUrls || []) covered.add(u);
  }
  return covered;
}

test('the chrome paragraph is stripped from every page chunk', () => {
  const leaked = [...result.embeddedChunks, ...result.thinGroupChunks]
    .filter((c) => c.content.includes('protected by reCAPTCHA'))
    .map((c) => c.url);
  assert.deepEqual(leaked, [], 'cs.boilerplate must reach keepPara on normal pages and group cards alike');
});

test('a chrome-padded staff card is grouped, not dropped', () => {
  const group = result.thinGroupChunks.filter((c) => c.url === `${baseUrl}/staff`);
  assert.equal(group.length, 1, `the two thin staff pages must produce one group chunk, got ${result.thinGroupChunks.map((c) => c.url).join(', ') || 'none'}`);
  for (const s of STAFF) {
    assert.ok(group[0].content.includes(`${s}@fixture.test`), `${s}'s email must survive into the group chunk`);
    assert.ok(group[0].sourceUrls.includes(`${baseUrl}/staff/${s}`), `${s}'s URL must be attributed on the group chunk`);
  }
  assert.ok(result.thinGroupUrls.includes(`${baseUrl}/staff`), 'the group must be listed for persistence');
});

test('a page embedPageData empties by dedup is grouped too, not dropped', () => {
  const group = result.thinGroupChunks.find((c) => c.url === `${baseUrl}/staff`);
  assert.ok(group, 'the staff group chunk must exist');
  assert.ok(group.sourceUrls.includes(`${baseUrl}/staff/cid`),
    'a page handed back as thinPageData must still reach a group chunk — rescrapeSite used to discard that list');
  assert.ok(group.content.includes("Paragraph 1 of Cid's biography"),
    'the group card is built from the page\'s own text, so dedup must not empty it');
  assert.ok(!result.embeddedChunks.some((c) => c.url === `${baseUrl}/staff/cid`),
    'and it must not ALSO be filed as a normal page chunk');
});

test('no changed URL is left owning no chunks anywhere', () => {
  const covered = coveredUrls(result);
  const failed = new Set((result.failedUrls || []).map((f) => (typeof f === 'string' ? f : f.url)));
  const skipped = new Set(result.skippedUrls || []);
  const orphans = result.pageHashUpdates
    .map((p) => p.url)
    .filter((u) => !covered.has(u) && !failed.has(u) && !skipped.has(u));
  assert.deepEqual(orphans, [], 'persistRescrapeResult clears the stored chunks of a changed URL that produced none');
});
