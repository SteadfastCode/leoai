const mongoose = require('mongoose');

// One URL the latest crawl never learned (LEO-115), in the same shape
// scrapePersist.shapeFailedUrls already produces and ScrapeSnapshot already
// stores. `reason` is a plain String rather than an enum for the same reason it
// is there: a future reason, or an older backend reading a newer document, must
// never make an existing entity fail validation on save.
const lastScrapeFailedUrlSchema = new mongoose.Schema(
  {
    url:    { type: String },
    reason: { type: String },
    status: { type: Number, default: null },
  },
  { _id: false }
);

// One page whose Pass 2 render failed (LEO-150), in the shape puppeteerNav's
// recordFailure already collects: a URL and the single-line reason the render
// was abandoned. Separate from lastScrapeFailedUrlSchema above because a
// fallen-back page is NOT a lost page — its plain-HTML text was still stored,
// so there is no HTTP status to carry and it must never render as "not learned".
const lastScrapePass2FailureSchema = new mongoose.Schema(
  {
    url:    { type: String },
    reason: { type: String },
  },
  { _id: false }
);

// The latest crawl's Pass 2 (Puppeteer) tally (LEO-150).
//
// A crawl's chunk count can look perfectly healthy while every JS-rendered page
// quietly fell back to plain HTML — the 2026-11-14 Railway case LEO-146 shipped
// the tally for. But that tally lived only in the live socket payload of a
// MANUALLY triggered scrape: LeoRefresh built its own summary without it, and
// nothing persisted it. So the 03:00 UTC refreshes — the unattended runs that
// would quietly thin a KB, with nobody watching the feed — left no record of
// Pass 2 at all.
//
// Every count optional with a 0 default and no `required`: a crawl in which
// Pass 2 never fired stores zeros, which the dashboard renders as nothing.
const lastScrapePuppeteerSchema = new mongoose.Schema(
  {
    attempted: { type: Number, default: 0 },
    rendered:  { type: Number, default: 0 },
    salvaged:  { type: Number, default: 0 },
    failed:    { type: Number, default: 0 },
    failures:  { type: [lastScrapePass2FailureSchema], default: [] },
  },
  { _id: false }
);

// The latest crawl's own summary (LEO-115).
//
// LEO-056 persisted the not-learned URLs only on the run's ScrapeSnapshot, and
// createSnapshot returns null whenever there was nothing to archive — so a
// first-ever full scrape (the signup path, where it matters most) and a rescrape
// in which nothing changed both stored nothing, and no view read the copy
// anyway. This is the record a dashboard reads back.
//
// Latest run only: a ScrapeRun collection or any history beyond it is out of
// scope. Keys mirror the scrape_complete socket summary so the dashboard renders
// a stored run through exactly the code path a live one takes.
const lastScrapeSchema = new mongoose.Schema(
  {
    at:               { type: Date },
    mode:             { type: String }, // 'full' | 'force' | 'rescrape'
    pagesScraped:     { type: Number }, // full scrape
    pagesChanged:     { type: Number }, // rescrape
    chunksStored:     { type: Number }, // full scrape
    chunksUpdated:    { type: Number }, // rescrape
    // Both of a run's loss lists: pages that never produced text (LEO-056) and
    // pages that read fine but failed to embed (LEO-019). Always written, an
    // empty list included, so a clean run clears the previous run's.
    failedUrls:       { type: [lastScrapeFailedUrlSchema], default: [] },
    skippedUrls:      { type: [String], default: [] },
    robotsDisallowed: { type: [String], default: [] },
    // The run's Pass 2 tally (LEO-150). Written on every run including a zeroed
    // one, for the same reason the lists above are written empty: a stored
    // tally left behind by an older run reads as this run's.
    puppeteer:        { type: lastScrapePuppeteerSchema, default: undefined },
    durationMs:       { type: Number },
  },
  { _id: false }
);

const entitySchema = new mongoose.Schema(
  {
    domain: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    timezone: { type: String, default: 'America/New_York' },
    avgWaitTime: { type: String, default: '24 hours' },
    churchModeEnabled: { type: Boolean, default: false },
    churchConfig: {
      missionStatement: String,
      statementOfFaith: String,
      denominationalDistinctives: String,
      churchValues: String,
      pastoralToneNotes: String,
      // The service schedule, entered by the church rather than scraped
      // (LEO-133). Unlike the prose fields above it is read on EVERY chat for
      // the entity — services/serviceTimes.js puts it in the system prompt so
      // "What are the service times?" is answered whatever the retrieval score.
      // Optional, with no `required` and no default: an entity that has never
      // set one simply has none, and Leo behaves exactly as it did before.
      serviceTimes: String,
    },
    ownerPhone: { type: String, default: '' },
    ownerEmail: { type: String, default: '' },
    autoAddRepliesToKb: { type: Boolean, default: false },
    offerHandoffBeforeContact: { type: Boolean, default: true },
    linksOpenInNewTab: { type: Boolean, default: true },
    plan: {
      type: String,
      enum: ['free', 'payg', 'infinity', 'lifetime'],
      default: 'free',
    },
    messageCount: { type: Number, default: 0 },
    // Billing — Stripe
    stripeCustomerId: { type: String },
    stripeSubscriptionId: { type: String },
    subscriptionStatus: {
      type: String,
      enum: ['active', 'trialing', 'past_due', 'canceled', 'none'],
      default: 'none',
    },
    currentPeriodStart: { type: Date },
    currentPeriodEnd: { type: Date },
    // Usage tracking — per billing period (free tier: 100/month, payg: metered)
    messageCountThisPeriod: { type: Number, default: 0 },
    billingPeriodStart: { type: Date },
    billingPeriodResetAt: { type: Date },
    // Quota warning notifications
    quotaWarningThresholds: { type: [Number], default: [50, 75, 90] },
    quotaAlertChannels: { type: [String], default: ['email'] }, // 'email', 'sms', or both
    notifiedThresholds: { type: [Number], default: [] },
    quotaExceededNotified: { type: Boolean, default: false },
    // Daily volume guardrail (LEO-035) — warns owner + superadmin, never blocks
    dailyVolumeAlert: { type: Number, default: 1000, min: 0 }, // messages per UTC day; 0 = off
    dailyVolumeDay: { type: String }, // UTC day 'YYYY-MM-DD' the counter belongs to
    dailyVolumeCount: { type: Number, default: 0 },
    dailyVolumeLastAlertedDay: { type: String },
    // Visitor conversation retention (LEO-043). Days of inactivity after which
    // a conversation is swept. 0 = keep forever (the default) — existing
    // entities are unaffected and nothing is ever deleted until an owner opts in.
    conversationRetentionDays: { type: Number, default: 0, min: 0 },
    // When the retention sweep last ran for this entity (LEO-084). Optional and
    // server-written — never in the dashboard PATCH allowlist. Without it the
    // sweep could not tell a missed 05:00 UTC tick from a completed one, so a
    // dropped fire cost a whole day of deletions in silence.
    retentionLastSweepAt: { type: Date },
    ministryPlanRequested: { type: Boolean, default: false },
    ministryPlanRequestedAt: { type: Date },
    ministryPlanRequestedBy: { type: String },
    lastScrapedAt: { type: Date },
    // Optional with no `required` and no `unique`: an entity that has never
    // scraped simply has none. Server-written only — deliberately absent from
    // the dashboard PATCH allowlist, like retentionLastSweepAt above.
    lastScrape: { type: lastScrapeSchema, default: undefined },
    // Written by the Stripe webhook for the $10/mo add-on and, since LEO-134, by
    // a superadmin PATCH so an entity can be comped with no Stripe subscription.
    leoRefreshEnabled: { type: Boolean, default: false },
    leoRefreshSubscriptionId: { type: String },
    leoRefreshHour: { type: Number, default: 3, min: 0, max: 23 },
    // Weekly by default (LEO-134). Daily is only honoured for an entity with a
    // leoRefreshSubscriptionId — services/leoRefresh.js caps a comped entity at
    // the weekly gap, so a site nobody is paying to re-crawl is never hit daily.
    leoRefreshFrequency: { type: String, enum: ['daily', 'weekly'], default: 'weekly' },
    leoRefreshLastRun: { type: Date },
    // When a refresh last STARTED, written whether or not it finished (LEO-126).
    // services/leoRefresh.js measures its gap guard and catch-up window from the
    // later of this and leoRefreshLastRun, so a crawl that throws — or a
    // container restart that kills it mid-flight — no longer leaves a stale
    // success stamp that makes the entity due in every subsequent hour.
    // Optional, server-written, and absent from the dashboard PATCH allowlist.
    leoRefreshLastAttempt: { type: Date },
    ragThreshold: { type: Number, default: 0.75, min: 0.5, max: 0.95 },
    // Low-confidence hedging band above ragThreshold (LEO-038); 0 disables
    lowConfidenceBand: { type: Number, default: 0.05, min: 0, max: 0.2 },
    handoffFollowUp: {
      enabled:       { type: Boolean, default: true },
      intervalHours: { type: Number, default: 24 },
      maxReminders:  { type: Number, default: 3 },
    },
    // Question types the owner never wants forwarded (LEO-047). Optional and
    // unvalidated at the schema level on purpose — sanitised on write by
    // services/doNotRelay.sanitizeList, so an existing entity with no list
    // behaves exactly as before.
    doNotRelay: { type: [String], default: [] },
    crawlSettings: {
      keepSocialHandles:  { type: Boolean, default: false },
      keepShortUrls:      { type: Boolean, default: false },
      variantPriceSweep:  { type: Boolean, default: false },
      // Skip URLs robots.txt disallows (LEO-071). DEFAULT OFF — every crawl keeps
      // recording what robots WOULD have excluded regardless, so Daniel can read
      // the evidence for an entity before changing what it fetches.
      honorRobots:        { type: Boolean, default: false },
      // Days after which a page is re-embedded even if its content hash matches.
      // 0 = disabled (the default) — existing entities are unaffected.
      staleDays:          { type: Number,  default: 0, min: 0 },
    },
    // Site-wide boilerplate cache (LEO-141). Server-written only — never in the
    // dashboard PATCH allowlist. All optional with list defaults, so an entity
    // that has never been crawled since this shipped behaves exactly as before.
    //
    // `fingerprints` is the PREVIOUS crawl's verdict, which is what the next
    // crawl strips: chunks are saved progressively, so the current crawl's own
    // tally does not exist yet when its first pages are written.
    // `pass1Exclude`/`pass1Include` cache the Pass-1 Haiku selectors, so a
    // differently-worded Haiku answer stops changing every page's content hash
    // and making a smart rescrape re-embed the whole site.
    siteChrome: {
      fingerprints:  { type: [String], default: [] },
      blocks:        { type: [String], default: [] },
      pageCount:     { type: Number },
      at:            { type: Date },
      pass1Exclude:  { type: [String], default: [] },
      pass1Include:  { type: [String], default: [] },
      pass1At:       { type: Date },
    },
    unansweredDigest: {
      enabled:   { type: Boolean, default: false },
      frequency: { type: String, enum: ['weekly', 'daily'], default: 'weekly' },
      hourUtc:   { type: Number, default: 13, min: 0, max: 23 },
      dayOfWeek: { type: Number, default: 1, min: 0, max: 6 }, // 0=Sunday; weekly only
    },
    // Deliberately outside unansweredDigest: the PATCH handler replaces that
    // whole subdocument, which would wipe a nested send stamp.
    unansweredDigestLastSentAt: { type: Date },
    // Weekly "what Leo did" owner digest (LEO-042). DEFAULT OFF — an existing
    // entity is unaffected until an owner turns it on in Settings.
    weeklyDigest: {
      enabled:   { type: Boolean, default: false },
      dayOfWeek: { type: Number, default: 1, min: 0, max: 6 },  // 0=Sunday
      hour:      { type: Number, default: 13, min: 0, max: 23 }, // UTC
    },
    // Outside weeklyDigest for the same reason as the stamp above.
    lastWeeklyDigestAt: { type: Date },
    // Set when a digest send threw and its claim was rolled back (LEO-129).
    // Any hourly tick before this instant retries the send, instead of the
    // rolled-back entity waiting out the 8d catch-up window — or, when it has
    // never sent at all, its next weekly slot. Cleared by the next claim.
    weeklyDigestRetryUntil: { type: Date },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Entity', entitySchema);
