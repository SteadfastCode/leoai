const express = require('express');
const router = express.Router();
const Entity = require('../models/Entity');
const Chunk = require('../models/Chunk');
const ScrapedPage = require('../models/ScrapedPage');
const ScrapeSnapshot = require('../models/ScrapeSnapshot');
const ArchivedChunk = require('../models/ArchivedChunk');
const { scrapeSite, rescrapeSite } = require('../services/scraper');
const { chromeUpdate, chromeStamp } = require('../services/boilerplate'); // LEO-141/169
const { createSnapshot, persistRescrapeResult, restoreArchivedChunks, tallyChunkCounts, recordFailedUrls, recordRobotsDisallowed, recordLastScrape } = require('../services/scrapePersist');
const { sweepChunks, mergeSweep, logSweep } = require('../services/scanSweep');
const scrapeRegistry = require('../services/scrapeRegistry');
const { requireAuth, isSuperAdmin } = require('../middleware/auth');
const { makeBroadcastIo } = require('../utils/broadcastIo');
const logger = require('../services/logger');
const { recordAudit } = require('../services/audit');

// Chunk sources a scrape may never delete — defined once on the model, see Chunk.js.
const { PRESERVED_SOURCES } = Chunk;

// Currently active scrapes live in services/scrapeRegistry.js, NOT here — a Map
// private to this file was invisible to LeoRefresh, so an unattended nightly
// rescrape never showed up on /active (LEO-078). The registry also REFUSES a
// second crawl of a domain one is already running on (LEO-172); this route
// answers that refusal with 409 and the holder's source and startedAt.

function formatDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

// GET /scrape/active — superadmin only, returns currently running scrapes
router.get('/active', requireAuth(), (req, res) => {
  if (!isSuperAdmin(req.user)) return res.status(403).json({ error: 'Forbidden' });
  res.json(scrapeRegistry.list());
});

// GET /scrape/pages — superadmin only, paginated scraped page records for a domain
router.get('/pages', requireAuth(), async (req, res) => {
  if (!isSuperAdmin(req.user)) return res.status(403).json({ error: 'Forbidden' });
  const { domain, page = 1, limit = 50, search = '' } = req.query;
  if (!domain) return res.status(400).json({ error: 'domain is required' });

  const filter = { domain };
  if (search) filter.url = { $regex: search, $options: 'i' };

  const [pages, total, entity] = await Promise.all([
    ScrapedPage.find(filter)
      .sort({ url: 1 })
      .skip((page - 1) * limit)
      .limit(Number(limit))
      .select('url priority usedPuppeteer hasVariants chunkCount scanRules lastScrapedAt lastChangedAt -_id'),
    ScrapedPage.countDocuments(filter),
    Entity.findOne({ domain }).select('lastScrapedAt name -_id'),
  ]);

  res.json({ pages, total, page: Number(page), limit: Number(limit), lastScrapedAt: entity?.lastScrapedAt, entityName: entity?.name });
});

// GET /scrape/snapshots — list snapshots for a domain (superadmin only)
router.get('/snapshots', requireAuth(), async (req, res) => {
  if (!isSuperAdmin(req.user)) return res.status(403).json({ error: 'Forbidden' });
  const { domain } = req.query;
  if (!domain) return res.status(400).json({ error: 'domain is required' });
  const snapshots = await ScrapeSnapshot.find({ domain }).sort({ createdAt: -1 }).select('-affectedUrls');
  res.json(snapshots);
});

// GET /scrape/snapshots/:id/chunks — chunks for a specific snapshot + URL (superadmin only)
router.get('/snapshots/:id/chunks', requireAuth(), async (req, res) => {
  if (!isSuperAdmin(req.user)) return res.status(403).json({ error: 'Forbidden' });
  const { url } = req.query;
  const filter = { snapshotId: req.params.id };
  if (url) filter.url = url;
  const chunks = await ArchivedChunk.find(filter).select('-embedding').sort({ chunkIndex: 1 });
  res.json(chunks);
});

// POST /scrape/snapshots/:id/restore — restore a snapshot (superadmin only)
// If url query param is provided, restores only that page's chunks. Otherwise restores all.
router.post('/snapshots/:id/restore', requireAuth(), async (req, res) => {
  if (!isSuperAdmin(req.user)) return res.status(403).json({ error: 'Forbidden' });
  const { url } = req.query;

  const snapshot = await ScrapeSnapshot.findById(req.params.id);
  if (!snapshot) return res.status(404).json({ error: 'Snapshot not found' });

  const filter = { snapshotId: snapshot._id };
  if (url) filter.url = url;

  const archived = await ArchivedChunk.find(filter).lean();
  if (archived.length === 0) return res.status(404).json({ error: 'No archived chunks found' });

  const domain = snapshot.domain;

  // Replace the current chunks for the affected URLs, then mark those pages
  // stale. Both live in services/scrapePersist.js (LEO-173): the write order is
  // insert-before-delete, as on the crawl path, and a restore that left the
  // page rows describing the rolled-back crawl made itself permanent — the next
  // smart rescrape matched the stored hash and never re-embedded the page.
  const outcome = await restoreArchivedChunks({ domain, snapshotId: snapshot._id, archived });

  recordAudit(req, 'snapshot.restore', {
    domain,
    details: {
      snapshotId: req.params.id,
      restoredChunks: archived.length,
      url: url || null,
      pagesMarkedStale: outcome.pagesMarked,
    },
  });

  res.json({
    restored: outcome.restored,
    urls: outcome.urls.length,
    pagesMarkedStale: outcome.pagesMarked,
  });
});

router.post('/', requireAuth(), async (req, res) => {
  const { domain, url, name, timezone, rescrape, force } = req.body;

  // Superadmins can crawl any domain. Owners can only rescrape their own domain.
  if (!isSuperAdmin(req.user)) {
    const hasMembership = req.user.memberships?.some((m) => m.entityDomain === domain);
    if (!hasMembership) return res.status(403).json({ error: 'Forbidden' });
    if (force) return res.status(403).json({ error: 'Force rescrape requires superadmin' });
  }

  if (!domain || !url || !name) {
    return res.status(400).json({ error: 'domain, url, and name are required' });
  }

  const io = req.app.get('io');
  const broadcastedIo = makeBroadcastIo(io, domain);
  const entity = await Entity.findOne({ domain }).lean();
  // LEO-141 — the previous crawl's site-wide fingerprints and cached Pass-1 selectors
  const opts = { io: broadcastedIo, domain, crawlSettings: entity?.crawlSettings || {}, siteChrome: entity?.siteChrome || null };

  // Declared out here, not in the try: the catch below releases it, and a const
  // scoped to the try block is not in scope there (LEO-172).
  let claim = null;

  try {
    let result;
    const storedPages = await ScrapedPage.find({ domain });
    // force=true: wipe all scraped chunks and re-embed from scratch (SA only)
    // rescrape=true: smart hash-diff, only re-embed changed pages
    const isForce    = force && isSuperAdmin(req.user);
    const isRescrape = !isForce && rescrape && storedPages.length > 0;
    const mode = isForce ? 'force' : isRescrape ? 'rescrape' : 'full';
    // The snapshot this run's not-learned URLs are recorded on (LEO-056). A force
    // scrape takes its snapshot here and then deletes the chunks, so the 'full'
    // snapshot taken below finds nothing to archive and returns null — keep whichever
    // of the two actually exists.
    let runSnapshot = null;

    // Nothing below this line may run while another crawl holds the domain
    // (LEO-172). Both branches delete chunks and ScrapedPage rows for URLs the
    // other crawl is writing, and the per-URL insert-before-delete gives no
    // ordering between two crawls — whichever deletes last removes rows the
    // other just inserted. The refusal is the registry's, not this route's: it
    // is the one place that knows what is in flight, and asking it with a
    // separate isActive() first would leave a gap between the question and the
    // claim. 409, not 423 or 429 — the request conflicts with the state of the
    // resource, and `activeCrawl` carries the same shape GET /active reports so
    // the dashboard can name the crawl in the way rather than appearing to do
    // nothing.
    claim = scrapeRegistry.begin(domain, { url, name, mode, source: 'manual' });
    if (!claim.ok) {
      const holder = claim.holder;
      logger.warn('scrape', `manual ${mode} refused — ${holder.source} crawl already running`, { since: holder.startedAt, holderMode: holder.mode }, domain);
      return res.status(409).json({
        error: holder.source === 'leorefresh'
          ? 'A scheduled LeoRefresh crawl is already running on this site — try again once it finishes'
          : 'A crawl is already running on this site — try again once it finishes',
        activeCrawl: { domain, ...holder },
      });
    }

    if (isForce) {
      // Force rescrape: same as full scrape but triggered on an existing entity.
      // Snapshot current chunks before wiping so they can be restored.
      recordAudit(req, 'scrape.force', { domain, details: { url } });
      runSnapshot = await createSnapshot(domain, 'force');
      await Chunk.deleteMany({ domain, source: { $nin: PRESERVED_SOURCES } });
      await ScrapedPage.deleteMany({ domain });
    }

    if (isRescrape) {
      result = await rescrapeSite(url, storedPages, opts);

      // Snapshot + per-URL insert-before-delete + ScrapedPage upserts.
      // Shared with LeoRefresh — see services/scrapePersist.js.
      const { pagesChanged, failedUrls, robotsDisallowed } = await persistRescrapeResult({ domain, result, io: broadcastedIo });

      const summary = {
        success: true,
        mode: 'rescrape',
        pagesChecked: result.changedUrls.length + result.unchangedUrls.length,
        pagesChanged,
        pagesUnchanged: result.unchangedUrls.length,
        chunksUpdated: result.embeddedChunks.length + result.thinGroupChunks.length,
        skippedUrls: result.skippedUrls || [],
        failedUrls,
        robotsDisallowed,
        // Pass 2 tally (LEO-146): pages that needed JS rendering, and how many
        // could not be rendered and fell back to plain HTML.
        puppeteer: result.puppeteer || null,
        durationMs: result.durationMs,
        durationFormatted: formatDuration(result.durationMs),
      };

      claim.release();
      broadcastedIo.to(`domain:${domain}`).emit('scrape_complete', summary);
      res.json(summary);
    } else {
      // Snapshot existing scraped chunks before wiping (full scrape is destructive)
      runSnapshot = (await createSnapshot(domain, 'full')) || runSnapshot;

      // Delete only scraped chunks — preserve manual, upload, and owner_reply chunks.
      await Chunk.deleteMany({ domain, source: { $nin: PRESERVED_SOURCES } });
      await ScrapedPage.deleteMany({ domain });

      let totalChunks = 0;
      const chunkCountByUrl = {};
      // Report-only LeoScan findings, accumulated across batches (LEO-060).
      // Thin group chunks arrive in the LAST onChunks call, so a page's rule
      // list is only complete by the time the final bulkWrite runs.
      const scanRulesByUrl = {};

      const { pageData, durationMs, skippedUrls, failedUrls, robotsDisallowed, puppeteer: pass2, siteChrome, pass1Filters } = await scrapeSite(url, {
        ...opts,
        // onChunks receives (chunks, pageRecords) — pageRecords present for non-thin pages only
        onChunks: async (batchChunks, pageRecords = []) => {
          await Chunk.insertMany(batchChunks.map(c => ({ ...c, domain })));
          totalChunks += batchChunks.length;
          // Credits every URL in a group chunk's sourceUrls, not just the group URL.
          tallyChunkCounts(batchChunks, chunkCountByUrl);
          // Scan AFTER the insert, and only record rule names: the sweep reports,
          // it never decides what is stored.
          mergeSweep(scanRulesByUrl, sweepChunks(batchChunks));
          // Upsert ScrapedPage records progressively for non-thin pages
          if (pageRecords.length > 0) {
            await Promise.all(pageRecords.map(p =>
              ScrapedPage.findOneAndUpdate(
                { domain, url: p.url },
                { contentHash: p.hash, priority: p.priority, usedPuppeteer: !!p.usedPuppeteer, hasVariants: !!p.hasVariants, lastScrapedAt: new Date(), lastChangedAt: new Date(), chunkCount: chunkCountByUrl[p.url] || 0, scanRules: scanRulesByUrl[p.url] || [] },
                { upsert: true }
              )
            ));
            broadcastedIo.to(`domain:${domain}`).emit('scrape_page_saved', { count: pageRecords.length });
          }
        },
      });

      // Final pass: upsert ScrapedPage for ALL pages via bulkWrite.
      // Non-thin pages were already upserted in onChunks — this is idempotent for them.
      // Thin pages and any zero-chunk pages are picked up here for the first time.
      //
      // chromeStamp (LEO-169): a full or force scrape re-chunks every page, and it
      // does so against the set in opts.siteChrome — the same set the stamp is
      // taken over here, so the row records what its chunks were actually built
      // against. Without it every chrome-carrying page would read as stamp-stale
      // on the next smart rescrape and be re-embedded once for nothing.
      const knownChrome = new Set(opts.siteChrome?.fingerprints || []);
      if (pageData.length > 0) {
        await ScrapedPage.bulkWrite(
          pageData.map(({ url: pageUrl, hash, usedPuppeteer, hasVariants, text }) => ({
            updateOne: {
              filter: { domain, url: pageUrl },
              update: { $set: { contentHash: hash, usedPuppeteer: !!usedPuppeteer, hasVariants: !!hasVariants, lastScrapedAt: new Date(), lastChangedAt: new Date(), chunkCount: chunkCountByUrl[pageUrl] || 0, scanRules: scanRulesByUrl[pageUrl] || [], chromeStamp: chromeStamp(text, knownChrome) } },
              upsert: true,
            },
          }))
        );
      }

      await Entity.findOneAndUpdate(
        { domain },
        // LEO-141 — chromeUpdate() uses dotted keys, so writing the fingerprints
        // never wipes the Pass-1 selector cache and vice versa.
        { name, timezone: timezone || 'America/New_York', lastScrapedAt: new Date(), ...chromeUpdate({ siteChrome, pass1Filters }) },
        { upsert: true, new: true }
      );

      // One line for the whole crawl — never one per chunk, never the matched text.
      logSweep(domain, scanRulesByUrl, totalChunks);

      // Shape + persist the URLs this crawl never learned, then report them.
      const notLearned = await recordFailedUrls(runSnapshot?._id, failedUrls);
      // What robots.txt would have excluded (LEO-071). On a full scrape these pages
      // WERE fetched unless crawlSettings.honorRobots is on — evidence first.
      const robotsExcluded = await recordRobotsDisallowed(runSnapshot?._id, robotsDisallowed, domain);

      const summary = {
        success: true,
        mode: 'full',
        pagesScraped: pageData.length,
        chunksStored: totalChunks,
        skippedUrls: skippedUrls || [],
        failedUrls: notLearned,
        robotsDisallowed: robotsExcluded,
        // Pass 2 tally (LEO-146) — see the rescrape branch above.
        puppeteer: pass2 || null,
        durationMs,
        durationFormatted: formatDuration(durationMs),
      };

      // The run's own summary, on the Entity, whether or not it had a snapshot
      // to hang the lists off (LEO-115). A first-ever full scrape archives
      // nothing, so runSnapshot is null and the two record* calls above were
      // no-ops — this is the copy the dashboard reads back.
      await recordLastScrape(domain, summary);

      claim.release();
      broadcastedIo.to(`domain:${domain}`).emit('scrape_complete', summary);
      res.json(summary);
    }
  } catch (err) {
    // `claim` is still null if the throw came from above it (the ScrapedPage
    // read), and a refused claim's release is a no-op, so neither case can
    // clear an entry this request never held (LEO-172).
    claim?.release();
    logger.error('scrape', err.message, { stack: err.stack }, domain);
    res.status(500).json({ error: 'Scrape failed', details: err.message });
  }
});

module.exports = router;
