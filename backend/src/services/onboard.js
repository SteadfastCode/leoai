/**
 * Signup rules for POST /auth/onboard, kept free of Mongoose so every one of
 * them can be unit-tested without a database (LEO-108).
 *
 * The route used to take `domain` straight off the request body and write
 * `memberships: [{ entityDomain: domain, roles: ['owner'] }]` plus an
 * `Entity.findOneAndUpdate({ domain }, { $set: { ownerEmail, ... } },
 * { upsert: true })`. Nothing checked whether that domain already belonged to
 * anyone, so a second holder of a valid alpha code could sign up naming a live
 * entity's domain and receive `owner` on it — its conversations, its settings,
 * its billing page — while the `$set` rewrote `ownerEmail`, the address every
 * handoff SMS/email and quota warning is sent to. A second person joining an
 * existing entity has a door already: the invite flow.
 *
 * The domain is also the identity here — `entityDomain` strings are compared
 * verbatim all over this backend — so `Example.com`, `www.example.com` and
 * `https://example.com/` must not be three different entities, or the claim
 * check above is trivially sidestepped by typing the same site differently.
 */

const { assertAssignableRole, SIGNUP_ROLE } = require('./team');

// Debug tiers — ONBOARD_LOG_LEVEL = off | light | normal | verbose:
//   light (default) one line per REFUSAL and per code RELEASE, naming the
//                   reason that produced it and the domain that asked. A
//                   refusal is a 403/409 body only the asker sees, and a
//                   release silently moves a code's useCount back down, so
//                   these logs are the only server-side record of either
//   normal          adds every accepted signup (raw domain -> normalised) and
//                   every code consumption with the useCount it landed on
//   verbose         adds the rejected normalisations, i.e. the 400s
const TIERS = { off: 0, light: 1, normal: 2, verbose: 3 };

function logTier() {
  const name = String(process.env.ONBOARD_LOG_LEVEL || 'light').toLowerCase();
  return TIERS[name] ?? TIERS.light;
}

function debug(tier, message) {
  if (logTier() >= TIERS[tier]) console.log(`[Onboard] ${message}`);
}

// One label of a hostname: alphanumeric ends, hyphens allowed inside.
const LABEL = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
// A plausible public hostname: at least two labels and an alphabetic TLD. A
// dotless name (`localhost`, an intranet name) is not a site Leo can crawl and
// is not accepted as an entity identity.
const HOSTNAME_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})*\\.[a-z]{2,}$`);

/**
 * The entity-identity form of whatever the signup form sent: lowercased,
 * scheme/path/query/port/`www.` stripped. Returns null — never throws — for
 * anything that is not a plausible hostname, which callers must answer with a
 * 400 rather than storing.
 */
function normalizeDomain(raw) {
  if (typeof raw !== 'string') return null;

  let host = raw.trim().toLowerCase();
  if (!host) return null;

  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, ''); // scheme
  host = host.split(/[/?#]/)[0];                      // path, query, fragment
  host = host.split(':')[0];                          // port
  if (host.startsWith('www.')) host = host.slice(4);
  host = host.replace(/\.+$/, '');                    // trailing root dot

  if (!HOSTNAME_RE.test(host)) {
    debug('verbose', `rejected domain ${JSON.stringify(raw)} -> ${JSON.stringify(host)} (not a hostname)`);
    return null;
  }
  return host;
}

/**
 * The fields a signup cannot proceed without, checked for PRESENCE and TYPE
 * before anything derives a value from them.
 *
 * The route used to test truthiness alone — `if (!name || !email || ...)` —
 * and then call `email.trim()` and `String(alphaCode)` OUTSIDE its try/catch.
 * A non-string that is merely truthy (`{"email": 42}`, `{"email": ["a@b.c"]}`,
 * `{"alphaCode": {"toString": "x"}}`) therefore threw a TypeError in the
 * synchronous prelude of an async Express 4 handler. Express 4 does not catch
 * a rejected handler and backend/index.js installs no `unhandledRejection`
 * handler, so a single unauthenticated malformed POST /auth/onboard took the
 * whole backend process down. Malformed input is a 400; it is never a restart
 * (LEO-154).
 *
 * Returns the same `{ ok, status, error, reason }` shape as the other rules
 * here, and like them it never throws — pass it whatever arrived as a body.
 */
const REQUIRED_FIELDS = ['name', 'email', 'password', 'alphaCode', 'domain'];
const REQUIRED = 'name, email, password, alphaCode, and domain are required';

function fieldCheck(body) {
  const sent = body && typeof body === 'object' ? body : {};

  for (const field of REQUIRED_FIELDS) {
    const value = sent[field];

    if (typeof value === 'string') {
      // Whitespace-only is the same as absent for every one of these: each is
      // either trimmed before use or an identity that must not be blank.
      if (value.trim()) continue;
      return { ok: false, status: 400, error: REQUIRED, reason: `${field}-blank` };
    }
    if (value === undefined || value === null) {
      return { ok: false, status: 400, error: REQUIRED, reason: `${field}-missing` };
    }
    // A number, boolean, array or object: the caller's bug, answered as one.
    return { ok: false, status: 400, error: `${field} must be text`, reason: `${field}-type` };
  }

  return { ok: true };
}

// Deliberately one message for both reasons: which of the two is true tells an
// unauthenticated caller something about an entity it has no business knowing.
// The reason is on the log line instead.
const CLAIMED =
  'That domain is already set up on LeoAI. Ask its owner to invite you from Settings → Team.';

/**
 * May this signup claim this domain? Takes the two facts rather than looking
 * them up, so the rule stays pure: `entityExists` — an Entity document for the
 * domain; `memberExists` — any User holding a membership for it (an entity
 * whose document was deleted but whose team is still around).
 */
function claimCheck({ entityExists, memberExists } = {}) {
  if (entityExists) return { ok: false, status: 409, error: CLAIMED, reason: 'entity-exists' };
  if (memberExists) return { ok: false, status: 409, error: CLAIMED, reason: 'member-exists' };
  return { ok: true };
}

// The legacy door's own message, and the ONLY part of its role rule that is
// this door's rather than the shared one's: `role` is not a thing a signup
// chooses. Whether a role may be held at all is services/team.js's call and is
// not restated here (LEO-127) — this says only that a signup does not pick.
const ROLE_NOT_CHOSEN =
  'role cannot be chosen at signup. Ask the entity owner to invite you from Settings → Team.';

/**
 * The extra rule `POST /auth/register` needs before it may hand its body to the
 * shared signup, and the body it should hand over (LEO-156).
 *
 * /register predates /onboard and was never retired, so it is a second PUBLIC,
 * UNAUTHENTICATED signup door; it is now the same door, because it forwards to
 * the same `signup()`. Two things still differ about what arrives at it:
 *
 *   - It names the domain `entityDomain`, so that is mapped onto `domain`,
 *     which is the field `signup()` normalises, claim-checks and then writes.
 *     The value CHECKED is therefore always the value WRITTEN; a body carrying
 *     both wins on `domain`, the canonical name, and there is no split-brain in
 *     which one field is vetted and the other stored.
 *   - It accepted a `role` off the body and wrote it verbatim, which is how
 *     `role: 'superadmin'` was self-assignable in ONE unauthenticated request
 *     (`isSuperAdmin()` is true when ANY membership for ANY domain holds that
 *     string). Signup writes `SIGNUP_ROLE` and nothing else, so the only `role`
 *     this door still accepts is an absent one or that same value — a role that
 *     changes nothing. Anything else is refused BY NAME rather than quietly
 *     ignored, so a caller asking for a role it will not get hears about it.
 *
 *     The verdict on whether a named role may be held at ALL comes from
 *     `assertAssignableRole` in services/team.js, the one rule every door that
 *     writes a role runs, rather than from a second copy of it living here
 *     (LEO-127). This door only narrows that verdict afterwards. Two private
 *     copies of a role rule drifting apart is exactly how LEO-106 and LEO-156
 *     happened, and the copy that was here would have been a third.
 *
 * Pure, and never throws: pass it whatever arrived as a body. Returns
 * `{ ok: true, body }` with the body to forward, or the usual
 * `{ ok, status, error, reason }` refusal.
 */
function registerDoorCheck(body) {
  const sent = body && typeof body === 'object' ? body : {};
  const { role } = sent;

  if (role !== undefined && role !== null && role !== '') {
    if (typeof role !== 'string') {
      debug('light', 'refused register door — source: role is not text');
      return { ok: false, status: 400, error: 'role must be text', reason: 'role-type' };
    }
    // The shared rule first, so this door cannot be the one that accepts a role
    // the team routes refuse. `superadmin` is refused here BY NAME because it
    // is itself a ROLE_PRESETS key, and that naming is the shared rule's — a
    // 403 rather than a 400, since it is never assignable by anybody, as
    // opposed to merely not a signup's to pick.
    const verdict = assertAssignableRole(role, 'register door');
    if (!verdict.ok) {
      // Which refusal it was comes off the verdict, so the role that is never
      // assignable is named in services/team.js and nowhere else.
      const never = verdict.reason === 'never-assignable';
      debug('light', `refused register door — source: services/team.js refused role ${JSON.stringify(role)} (${verdict.error})`);
      return {
        ok: false,
        status: never ? 403 : 400,
        error: never ? verdict.error : ROLE_NOT_CHOSEN,
        reason: never ? 'never-assignable' : 'role-not-owner',
      };
    }
    // Then this door's own, narrower rule.
    if (verdict.role !== SIGNUP_ROLE) {
      debug('light', `refused register door — source: role ${JSON.stringify(role)} is not a signup's to choose`);
      return { ok: false, status: 400, error: ROLE_NOT_CHOSEN, reason: 'role-not-owner' };
    }
  }

  // `domain` wins when both are present; `signup()` reads only `domain`.
  const domain = typeof sent.domain === 'string' && sent.domain.trim()
    ? sent.domain
    : sent.entityDomain;

  debug('verbose', `register door forwarding to signup (domain=${JSON.stringify(domain)})`);
  return { ok: true, body: { ...sent, domain } };
}

/**
 * Why the atomic consume found no slot. The consume is a single conditional
 * update so the cap cannot be read and written in two steps, which means a
 * no-match cannot say which condition failed — this re-reads the document
 * purely to keep the three messages the signup form used to get. `codeDoc` is
 * null when there is no such alpha code at all.
 */
function describeCodeRefusal(codeDoc, now = new Date()) {
  if (!codeDoc || codeDoc.active !== true) {
    return { status: 403, error: 'Invalid or inactive alpha code', reason: codeDoc ? 'inactive' : 'unknown' };
  }
  if (codeDoc.expiresAt && new Date(codeDoc.expiresAt) < now) {
    return { status: 403, error: 'This alpha code has expired', reason: 'expired' };
  }
  if (codeDoc.maxUses !== null && codeDoc.maxUses !== undefined && codeDoc.useCount >= codeDoc.maxUses) {
    return { status: 403, error: 'This alpha code has already been used', reason: 'exhausted' };
  }
  // The document satisfies every condition now, so the slot was taken between
  // the failed update and this read — a concurrent signup won it.
  return { status: 403, error: 'This alpha code has already been used', reason: 'raced' };
}

/**
 * Filter for the one-shot consume: the code, its type, the active flag, and
 * both nullable limits. `maxUses: null` also matches a missing field, which is
 * the unlimited case; the cap itself needs `$expr` because it compares two
 * fields of the same document. No match means no slot — there is no window
 * between checking the cap and spending it.
 */
function codeConsumeFilter(code, now = new Date()) {
  return {
    code,
    type: 'alpha',
    active: true,
    $and: [
      { $or: [{ maxUses: null }, { $expr: { $lt: ['$useCount', '$maxUses'] } }] },
      { $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
    ],
  };
}

module.exports = {
  normalizeDomain,
  fieldCheck,
  claimCheck,
  registerDoorCheck,
  describeCodeRefusal,
  codeConsumeFilter,
  debug,
  CLAIMED,
  REQUIRED,
  ROLE_NOT_CHOSEN,
};
