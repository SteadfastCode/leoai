// Active-scrape registry (LEO-078, LEO-172) — the Map behind `GET /scrape/active`.
//
// Two halves. First the registry itself, which is pure in-process state and
// needs no harness. Then the REAL scrape router driven over HTTP, in the shape
// of test/kb-search.test.js: the auth middleware is stubbed so a JWT user and
// an X-API-Key principal can both be injected from a header, and the scraper
// module is stubbed so requiring the router never loads puppeteer. Still no
// Mongo — the models POST /scrape reads before it claims a domain are stubbed
// to the one or two methods the handler calls, which also makes "it deleted
// nothing" provable as "deleteMany was never called" rather than as a row count.
//
// What matters here is that the endpoint and LeoRefresh share ONE Map. Before
// LEO-078 the Map was private to routes/scrape.js, so a nightly rescrape ran
// for minutes with `/active` answering `[]` — blinding the dashboard and the
// routine's own mid-crawl merge gate. LEO-172 is the other half of that: a
// second crawl of a domain one is already running on is now REFUSED, because
// `end` is a single delete and the first of two overlapping crawls to finish
// cleared the entry while the other was still fetching — re-blinding both
// readers mid-crawl, and letting the two crawls delete each other's freshly
// inserted chunks.
//
// Run: `yarn test` (node --test).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');

function stubModule(resolvedPath, exportsObject) {
  require.cache[resolvedPath] = {
    id: resolvedPath,
    filename: resolvedPath,
    loaded: true,
    exports: exportsObject,
  };
}

const srcDir = path.join(__dirname, '..', 'src');

// Fake auth, mirroring the real middleware's two accepted principals:
//   x-api-key   → the synthetic superadmin principal (how the MCP server and
//                 the routine's gate call this endpoint)
//   x-test-user → a JSON user object, standing in for a verified JWT
stubModule(require.resolve(path.join(srcDir, 'middleware', 'auth.js')), {
  requireAuth: () => (req, res, next) => {
    if (req.headers['x-api-key'] === 'test-admin-key') {
      req.apiKey = { label: 'test' };
      req.user = { isApiKey: true, memberships: [{ entityDomain: '*', roles: ['superadmin'] }] };
      return next();
    }
    const raw = req.headers['x-test-user'];
    if (!raw) return res.status(401).json({ error: 'Unauthorized' });
    req.user = JSON.parse(raw);
    next();
  },
  // Same predicate as the real one — the role, not the domain.
  isSuperAdmin: (user) => user?.memberships?.some((m) => m.roles?.includes('superadmin')) ?? false,
});

// Keeps puppeteer out of the process, and doubles as the observation point for
// "did this request actually start a crawl?": a crawl is under way exactly when
// the router reaches the scraper, so each call records the registry as it stood
// at that moment and then throws, which the handler turns into a 500. A call
// nobody expected therefore still fails its test loudly.
const crawlCalls = [];
const recordCall = (fn) => async (url) => {
  crawlCalls.push({ fn, url, registry: registryList() });
  throw new Error(`${fn} reached`);
};
stubModule(require.resolve(path.join(srcDir, 'services', 'scraper.js')), {
  scrapeSite: recordCall('scrapeSite'),
  rescrapeSite: recordCall('rescrapeSite'),
  chunkText: () => [],
});

// The models POST /scrape touches before (and just after) the claim. Only the
// methods the handler calls — anything else would be a silent undefined, and
// the suite asserts on these two having been called rather than on rows.
const deleteCalls = [];
stubModule(require.resolve(path.join(srcDir, 'models', 'Entity.js')), {
  findOne: () => ({ lean: async () => ({ domain: 'a.example.com', crawlSettings: {}, siteChrome: null }) }),
  findOneAndUpdate: async () => null,
});
stubModule(require.resolve(path.join(srcDir, 'models', 'ScrapedPage.js')), {
  find: async () => [],
  deleteMany: async (filter) => { deleteCalls.push({ model: 'ScrapedPage', filter }); return { deletedCount: 0 }; },
  bulkWrite: async () => ({}),
});
stubModule(require.resolve(path.join(srcDir, 'models', 'Chunk.js')), {
  // Destructured at router load — a missing one breaks the require, not a test.
  PRESERVED_SOURCES: ['manual', 'upload', 'owner_reply'],
  deleteMany: async (filter) => { deleteCalls.push({ model: 'Chunk', filter }); return { deletedCount: 0 }; },
  insertMany: async () => [],
});
// createSnapshot is the only one a refused request could otherwise reach; the
// rest throw so an unexpected call names itself.
stubModule(require.resolve(path.join(srcDir, 'services', 'scrapePersist.js')), {
  createSnapshot: async () => null,
  persistRescrapeResult: async () => { throw new Error('persistRescrapeResult must not be called in this suite'); },
  tallyChunkCounts: () => {},
  recordFailedUrls: async () => [],
  recordRobotsDisallowed: async () => [],
  recordLastScrape: async () => {},
});
// Writes a Log row otherwise — there is no Mongo here, and a buffered write
// would hold the process open for the whole bufferTimeoutMS.
stubModule(require.resolve(path.join(srcDir, 'services', 'logger.js')), {
  info: () => {},
  warn: () => {},
  error: () => {},
});

const express = require('express');

const registry = require('../src/services/scrapeRegistry');
const scrapeRouter = require('../src/routes/scrape');

// Hoisted so the scraper stub above can read the registry without caring that
// `registry` is required below it.
function registryList() {
  return registry.list().map(({ domain, source, mode }) => ({ domain, source, mode }));
}

const OWNER = JSON.stringify({ memberships: [{ entityDomain: 'a.example.com', roles: ['owner'] }] });
const SUPER = JSON.stringify({ memberships: [{ entityDomain: '*', roles: ['superadmin'] }] });

let server;
let baseUrl;

test.before(async () => {
  // Same mount shape as index.js.
  const app = express();
  app.use(express.json());
  app.use('/scrape', scrapeRouter);

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
});

// The registry is module state shared by every test in this file, so each one
// leaves it empty rather than trusting the order they run in.
function clearRegistry() {
  for (const { domain } of registry.list()) registry.end(domain);
}

// ---------------------------------------------------------------- the registry

test('begin registers an entry that list() reports with its source', () => {
  clearRegistry();
  const claim = registry.begin('a.example.com', { url: 'https://a.example.com', name: 'A', mode: 'full', source: 'manual' });
  assert.equal(claim.ok, true, 'an idle domain is claimable');
  assert.equal(claim.reason, 'registered');

  const entries = registry.list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].domain, 'a.example.com');
  assert.equal(entries[0].source, 'manual');
  assert.equal(entries[0].mode, 'full');
  assert.equal(entries[0].url, 'https://a.example.com');
  assert.equal(entries[0].name, 'A');
  assert.ok(entries[0].startedAt instanceof Date, 'startedAt is stamped by the registry');
  assert.equal(registry.isActive('a.example.com'), true);
  clearRegistry();
});

test('a leorefresh crawl is visible on the same registry as a manual one', () => {
  clearRegistry();
  registry.begin('a.example.com', { url: 'https://a.example.com', name: 'A', mode: 'full', source: 'manual' });
  registry.begin('b.example.com', { url: 'https://b.example.com', name: 'B', mode: 'rescrape', source: 'leorefresh' });

  const bySource = Object.fromEntries(registry.list().map((e) => [e.domain, e.source]));
  assert.deepEqual(bySource, { 'a.example.com': 'manual', 'b.example.com': 'leorefresh' });
  clearRegistry();
});

test('end removes the entry and leaves the registry empty', () => {
  clearRegistry();
  registry.begin('a.example.com', { source: 'manual' });
  assert.equal(registry.end('a.example.com'), true);
  assert.deepEqual(registry.list(), []);
  assert.equal(registry.isActive('a.example.com'), false);
});

test('a second begin for a live domain is refused, and the running crawl is untouched', () => {
  clearRegistry();
  const first = registry.begin('a.example.com', { mode: 'full', source: 'manual' });
  const second = registry.begin('a.example.com', { mode: 'rescrape', source: 'leorefresh' });

  // Refused, not folded (LEO-172): the second crawl must not start at all.
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'already-running');
  // The refusal hands back the crawl in the way, which is what the 409 reports.
  assert.equal(second.holder, first.holder);
  assert.equal(second.holder.source, 'manual');
  assert.equal(second.holder.mode, 'full');

  assert.equal(registry.list().length, 1, 'one domain, one entry');
  assert.equal(registry.list()[0].source, 'manual', 'the entry still describes the crawl that is running');
  assert.equal(registry.list()[0].mode, 'full');
  assert.equal(registry.list()[0].startedAt.getTime(), first.holder.startedAt.getTime(), 'startedAt is the running crawl\'s');
  assert.equal(registry.isActive('a.example.com'), true, 'the refusal cannot blind /active');
  clearRegistry();
});

test('a refused caller cannot release the holder\'s entry, and the holder can', () => {
  clearRegistry();
  const holder = registry.begin('a.example.com', { mode: 'rescrape', source: 'leorefresh' });
  const refused = registry.begin('a.example.com', { mode: 'full', source: 'manual' });

  // The whole invariant: `end` must never clear an entry another in-flight
  // crawl still depends on. A refused caller that releases in a `finally` —
  // which both call sites do — clears nothing.
  assert.equal(refused.release(), false);
  assert.equal(registry.isActive('a.example.com'), true, 'the live crawl is still registered');
  assert.equal(registry.list()[0].source, 'leorefresh');

  assert.equal(holder.release(), true);
  assert.equal(registry.isActive('a.example.com'), false);
  assert.deepEqual(registry.list(), []);
});

test('releasing a claim twice cannot clear a later crawl', () => {
  clearRegistry();
  const stale = registry.begin('a.example.com', { mode: 'rescrape', source: 'leorefresh' });
  assert.equal(stale.release(), true);

  // The domain is free, so the next crawl claims it legitimately. A second
  // release of the finished crawl's claim must not take the new one's entry
  // down with it — `end` compares the claim, not just the domain.
  const next = registry.begin('a.example.com', { mode: 'full', source: 'manual' });
  assert.equal(next.ok, true);
  assert.equal(stale.release(), false);
  assert.equal(registry.isActive('a.example.com'), true);
  assert.equal(registry.list()[0].source, 'manual');
  clearRegistry();
});

test('begin with no domain is refused and holds nothing', () => {
  clearRegistry();
  const claim = registry.begin('', { source: 'manual' });
  assert.equal(claim.ok, false);
  assert.equal(claim.reason, 'no-domain');
  assert.equal(claim.holder, null);
  assert.equal(claim.release(), false);
  assert.deepEqual(registry.list(), []);
});

test('end with no claim still clears unconditionally — the administrative reset', () => {
  clearRegistry();
  registry.begin('a.example.com', { mode: 'full', source: 'manual' });
  // clearRegistry() below, and any future "unwedge this domain" admin path,
  // pass no claim and must still work.
  assert.equal(registry.end('a.example.com'), true);
  assert.deepEqual(registry.list(), []);
});

test('end on an unknown domain is a no-op, not a throw', () => {
  clearRegistry();
  registry.begin('a.example.com', { source: 'manual' });
  assert.equal(registry.end('never-registered.example.com'), false);
  assert.equal(registry.list().length, 1, 'the live entry is untouched');
  assert.equal(registry.end(undefined), false);
  clearRegistry();
});

test('a body that throws still clears its entry via finally', async () => {
  clearRegistry();
  const boom = async () => {
    const claim = registry.begin('a.example.com', { mode: 'rescrape', source: 'leorefresh' });
    try {
      throw new Error('rescrape blew up');
    } finally {
      claim.release();
    }
  };

  await assert.rejects(boom, /rescrape blew up/);
  // The gate reads this endpoint: an entry left behind by a failed nightly
  // rescrape would defer every merge until the container restarted.
  assert.deepEqual(registry.list(), []);
});

test('an absent source records as manual — the only writer before this item', () => {
  clearRegistry();
  registry.begin('a.example.com', { url: 'https://a.example.com' });
  assert.equal(registry.list()[0].source, 'manual');
  clearRegistry();
});

// ------------------------------------------------------ GET /scrape/active

async function getActive(headers) {
  const res = await fetch(`${baseUrl}/scrape/active`, { headers });
  const body = res.status === 200 ? await res.json() : null;
  return { status: res.status, body };
}

test('GET /scrape/active rejects a non-superadmin JWT', async () => {
  clearRegistry();
  const { status } = await getActive({ 'x-test-user': OWNER });
  assert.equal(status, 403);
});

test('GET /scrape/active rejects an unauthenticated request', async () => {
  const { status } = await getActive({});
  assert.equal(status, 401);
});

test('GET /scrape/active returns [] for the admin key when idle', async () => {
  clearRegistry();
  const { status, body } = await getActive({ 'x-api-key': 'test-admin-key' });
  assert.equal(status, 200);
  assert.deepEqual(body, []);
});

test('GET /scrape/active reports a registered LeoRefresh crawl to the admin key', async () => {
  clearRegistry();
  registry.begin('a.example.com', { url: 'https://a.example.com', name: 'A', mode: 'rescrape', source: 'leorefresh' });

  const { status, body } = await getActive({ 'x-api-key': 'test-admin-key' });
  assert.equal(status, 200);
  assert.equal(body.length, 1, 'the gate must see the one crawl that runs unattended');
  // Every field the old route returned, plus source.
  assert.equal(body[0].domain, 'a.example.com');
  assert.equal(body[0].url, 'https://a.example.com');
  assert.equal(body[0].name, 'A');
  assert.equal(body[0].mode, 'rescrape');
  assert.equal(body[0].source, 'leorefresh');
  assert.ok(Date.parse(body[0].startedAt) > 0, 'startedAt serialises to a date');
  clearRegistry();
});

test('a superadmin JWT sees the same entry as the admin key', async () => {
  clearRegistry();
  registry.begin('a.example.com', { url: 'https://a.example.com', name: 'A', mode: 'full', source: 'manual' });

  const { status, body } = await getActive({ 'x-test-user': SUPER });
  assert.equal(status, 200);
  assert.equal(body.length, 1);
  assert.equal(body[0].source, 'manual');
  clearRegistry();
});

test('GET /scrape/active goes back to [] once the crawl ends', async () => {
  clearRegistry();
  registry.begin('a.example.com', { mode: 'rescrape', source: 'leorefresh' });
  registry.end('a.example.com');

  const { status, body } = await getActive({ 'x-api-key': 'test-admin-key' });
  assert.equal(status, 200);
  assert.deepEqual(body, []);
});

// --------------------------------------------------- POST /scrape, refused (LEO-172)

async function postScrape(headers, body) {
  const res = await fetch(`${baseUrl}/scrape`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

function resetCalls() {
  crawlCalls.length = 0;
  deleteCalls.length = 0;
}

test('POST /scrape answers 409 while a LeoRefresh crawl holds the domain, and starts nothing', async () => {
  clearRegistry();
  resetCalls();
  const holder = registry.begin('a.example.com', { url: 'https://a.example.com', name: 'A', mode: 'rescrape', source: 'leorefresh' });

  const { status, body } = await postScrape(
    { 'x-test-user': OWNER },
    { domain: 'a.example.com', url: 'https://a.example.com', name: 'A', rescrape: true }
  );

  assert.equal(status, 409);
  // The holder's source and startedAt, so the dashboard can name the crawl in
  // the way instead of appearing to do nothing.
  assert.equal(body.activeCrawl.domain, 'a.example.com');
  assert.equal(body.activeCrawl.source, 'leorefresh');
  assert.equal(new Date(body.activeCrawl.startedAt).getTime(), holder.holder.startedAt.getTime());
  assert.match(body.error, /LeoRefresh/);

  // Refused means refused: no crawl, and nothing deleted out from under the
  // crawl that is running.
  assert.deepEqual(crawlCalls, [], 'the scraper was never reached');
  assert.deepEqual(deleteCalls, [], 'no chunk or page delete was issued');

  // And the endpoint still reports the live crawl — the re-blinding this item exists to stop.
  assert.equal(registry.list().length, 1);
  assert.equal(registry.list()[0].source, 'leorefresh');
  assert.equal(registry.list()[0].startedAt.getTime(), holder.holder.startedAt.getTime());
  clearRegistry();
});

test('a refused force rescrape deletes nothing — the destructive path is behind the guard', async () => {
  clearRegistry();
  resetCalls();
  registry.begin('a.example.com', { url: 'https://a.example.com', name: 'A', mode: 'rescrape', source: 'leorefresh' });

  const { status, body } = await postScrape(
    { 'x-test-user': SUPER },
    { domain: 'a.example.com', url: 'https://a.example.com', name: 'A', force: true }
  );

  assert.equal(status, 409);
  assert.equal(body.activeCrawl.source, 'leorefresh');
  // A force rescrape wipes every scraped chunk and page row for the domain
  // before it re-embeds. Running that against a live crawl's URLs is the worst
  // of the overlap cases, so it has to be refused before the first deleteMany.
  assert.deepEqual(deleteCalls, [], 'force deleted nothing');
  assert.deepEqual(crawlCalls, []);
  assert.equal(registry.isActive('a.example.com'), true);
  clearRegistry();
});

test('POST /scrape for an unregistered domain is unaffected — it claims and crawls', async () => {
  clearRegistry();
  resetCalls();

  const { status, body } = await postScrape(
    { 'x-api-key': 'test-admin-key' },
    { domain: 'c.example.com', url: 'https://c.example.com', name: 'C' }
  );

  // The stubbed scraper throws once reached, which the handler reports as 500 —
  // what matters is that it got there rather than being turned away.
  assert.notEqual(status, 409);
  assert.equal(body.activeCrawl, undefined);
  assert.equal(crawlCalls.length, 1, 'the crawl started');
  assert.equal(crawlCalls[0].fn, 'scrapeSite');
  // Claimed, by this request, for as long as the crawl ran.
  assert.deepEqual(crawlCalls[0].registry, [{ domain: 'c.example.com', source: 'manual', mode: 'full' }]);
  // And released on the way out, so a failed manual scrape cannot wedge the gate shut.
  assert.equal(registry.isActive('c.example.com'), false);
  assert.deepEqual(registry.list(), []);
});

test('a domain held by a manual crawl refuses the next manual crawl too', async () => {
  clearRegistry();
  resetCalls();
  registry.begin('a.example.com', { url: 'https://a.example.com', name: 'A', mode: 'full', source: 'manual' });

  const { status, body } = await postScrape(
    { 'x-test-user': OWNER },
    { domain: 'a.example.com', url: 'https://a.example.com', name: 'A', rescrape: true }
  );

  assert.equal(status, 409);
  assert.equal(body.activeCrawl.source, 'manual');
  // Two manual crawls overlap exactly as a manual and a nightly one do — the
  // wording is the only thing that differs.
  assert.doesNotMatch(body.error, /LeoRefresh/);
  assert.deepEqual(crawlCalls, []);
  clearRegistry();
});
