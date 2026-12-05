// The scrape_complete payload LeoRefresh emits (LEO-150).
//
// This object is the entire record an unattended refresh leaves in the
// dashboard's Crawls feed, and LeoRefresh hand-builds it rather than sharing
// routes/scrape.js's — so a field added on one side and not the other is simply
// absent from every 03:00 run, with nothing to notice it. That is what happened
// to LEO-146's `puppeteer` tally: Pass 2 was reported for a manually triggered
// scrape and for no refresh at all, which is backwards — a manual scrape has
// somebody watching the feed.
//
// buildRefreshSummary is pure (no DB, no clock, no sockets), so the shape is
// asserted directly. The test is red against unmodified main: `puppeteer` is
// not in the payload there.
//
// Run: `yarn test` (node --test).

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildRefreshSummary } = require('../src/services/leoRefresh');

const DOMAIN = 'scratch.leo-nightly.test';
const PASS2 = {
  attempted: 25,
  rendered: 0,
  salvaged: 0,
  failed: 25,
  failures: [{ url: `https://${DOMAIN}/menu`, reason: 'Navigation timeout of 30000 ms exceeded' }],
};

const crawl = (extra = {}) => ({
  changedUrls: [`https://${DOMAIN}/about`],
  unchangedUrls: [`https://${DOMAIN}/contact`, `https://${DOMAIN}/hours`],
  skippedUrls: [],
  durationMs: 61000,
  ...extra,
});

const written = (extra = {}) => ({
  pagesChanged: 1,
  chunksUpdated: 4,
  failedUrls: [],
  robotsDisallowed: [],
  ...extra,
});

test('a refresh reports its Pass 2 tally, exactly as a manual rescrape does', () => {
  const summary = buildRefreshSummary(crawl({ puppeteer: PASS2 }), written());

  // The 2026-11-14 shape: every JS page needed rendering and none rendered,
  // while the page and chunk counts look perfectly healthy.
  assert.deepEqual(summary.puppeteer, PASS2, 'the tally must reach the socket payload unchanged');
  assert.equal(summary.pagesChanged, 1, 'and the counts that hid it are still reported');
  assert.equal(summary.chunksUpdated, 4);
});

test('a crawl that never launched a browser reports null, not a missing key', () => {
  // routes/scrape.js sends `result.puppeteer || null`, and the dashboard's
  // pass2Line() renders nothing for either — but the two payloads must agree,
  // because the Crawls feed cannot tell which path produced the one it is given.
  const summary = buildRefreshSummary(crawl(), written());
  assert.equal(summary.puppeteer, null);
  assert.ok('puppeteer' in summary, 'the key is always present');
});

test('the rest of the payload the Crawls feed reads is unchanged', () => {
  const losses = [{ url: `https://${DOMAIN}/gone`, reason: 'http_error', status: 404 }];
  const summary = buildRefreshSummary(
    crawl({ skippedUrls: [`https://${DOMAIN}/slow`], puppeteer: PASS2 }),
    written({ failedUrls: losses, robotsDisallowed: [`https://${DOMAIN}/private`] }),
  );

  assert.equal(summary.success, true);
  assert.equal(summary.mode, 'rescrape');
  assert.equal(summary.source, 'leorefresh', 'the feed distinguishes a refresh from a manual run');
  assert.equal(summary.pagesChecked, 3, 'changed plus unchanged');
  assert.equal(summary.pagesUnchanged, 2);
  // Both loss lists come from what persistRescrapeResult actually wrote, never
  // from the raw crawl result — shapeFailedUrls dedupes and normalises there.
  assert.deepEqual(summary.failedUrls, losses);
  assert.deepEqual(summary.skippedUrls, [`https://${DOMAIN}/slow`]);
  assert.deepEqual(summary.robotsDisallowed, [`https://${DOMAIN}/private`]);
  assert.equal(summary.durationMs, 61000);
  assert.equal(summary.durationFormatted, '1m 1s');
});

test('an empty crawl result is a payload, not a throw', () => {
  // The scheduler runs away from a human: a malformed result must still emit
  // something the feed can render rather than killing the refresh loop.
  const summary = buildRefreshSummary();
  assert.equal(summary.pagesChecked, 0);
  assert.deepEqual(summary.skippedUrls, []);
  assert.equal(summary.puppeteer, null);
});
