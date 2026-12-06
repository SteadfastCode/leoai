/**
 * Pure helpers for team membership logic, kept free of Mongoose so they can be
 * unit-tested without a database.
 */

const { ROLE_PRESETS } = require('../models/Permission');

// The role an invite gets when the caller names none — unchanged from the
// `role || 'agent'` that used to sit inline in the invite route.
const DEFAULT_ROLE = 'agent';

// The role the public signup doors write, named here rather than in the handler
// so the role that is WRITTEN and the rule that BLESSES it live in one module
// (LEO-127). An account created by a signup owns the domain it just claimed;
// every other role is handed out by somebody who already holds the entity.
const SIGNUP_ROLE = 'owner';

// Roles no door may hand out, however the caller asks. `superadmin` is in here
// and not merely caught by the ROLE_PRESETS check because it IS a presets key,
// so the membership check alone lets it through. This set is the one place the
// name is written down: a door that needs to answer differently for it branches
// on the verdict's `reason`, not on the string (LEO-127).
const NEVER_ASSIGNABLE = new Set(['superadmin']);

// Debug tiers — TEAM_ROLE_LOG_LEVEL = off | light | normal | verbose:
//   light (default) one line per REFUSAL, naming the SOURCE that asked for the
//                   role and the role it asked for — the refusal is a 400/403
//                   body the asker sees and nobody else does, so the log is the
//                   only place the attempt is recorded server-side
//   normal          adds every accepted role, with its source
//   verbose         adds the no-role-given case, i.e. the 'agent' default
const TIERS = { off: 0, light: 1, normal: 2, verbose: 3 };

function logTier() {
  const name = String(process.env.TEAM_ROLE_LOG_LEVEL || 'light').toLowerCase();
  return TIERS[name] ?? TIERS.light;
}

function debug(tier, message) {
  if (logTier() >= TIERS[tier]) console.log(`[TeamRole] ${message}`);
}

/**
 * The ONE rule for "may this role string be handed to a member?" — called by
 * every door that writes a role, so they cannot drift apart again (LEO-106).
 *
 * That sentence was a claim before it was a fact, which is the whole of LEO-127.
 * The doors, and what each of them now runs this rule on:
 *
 *   POST /api/dashboard/entities/:domain/invites    the `role` off the body
 *   POST /auth/invite/:token/accept                 the role on the invite row
 *   PATCH /api/dashboard/entities/:domain/team/:id  the `role` off the body
 *   POST /auth/onboard and POST /auth/register      SIGNUP_ROLE, the constant
 *                                                   they write (LEO-127)
 *
 * The first three arrived with LEO-106, which is why that item's notes talk
 * about three doors. The signup pair is the fourth, and it reached the same
 * membership array by a different route: it does not take a role off the body
 * at all (LEO-156 closed that; `role: 'superadmin'` on an unauthenticated
 * `POST /auth/register` used to be one request to global admin), but it still
 * WROTE one — a hardcoded `roles: ['owner']` that trusted, without asking,
 * that `owner` is a role anybody may hold. A private copy of a rule is a copy
 * that can go stale, and two of those drifting is how LEO-106 and LEO-156
 * happened; so the signup doors ask as well, and `SIGNUP_ROLE` ceasing to be
 * assignable here refuses a signup rather than writing it anyway.
 *
 * Since `isSuperAdmin()` is true when ANY membership for ANY domain holds the
 * string `superadmin`, and the `owner` preset carries USERS_MANAGE, an entity
 * owner could once invite themselves as `superadmin` on their own domain and
 * accept it — global admin in two requests. No door assigns it now.
 *
 * `superadmin` needs refusing BY NAME and not merely by the preset check,
 * because it is itself a ROLE_PRESETS key.
 *
 * `source` is for the log line only; it never affects the verdict.
 *
 * Returns { ok: true, role } where `role` is what the caller should store (the
 * default when none was given), or { ok: false, error } with a message fit to
 * hand straight back to the caller.
 *
 * Every verdict also carries a `reason` the caller can BRANCH on, so a door
 * needing to tell "never assignable by anybody" from "not a role at all" —
 * the signup door answers 403 and 400 respectively — reads it off the verdict
 * instead of testing `role === 'superadmin'` for itself (LEO-127). The name is
 * then written down once, here, which is the whole point of this function.
 */
function assertAssignableRole(role, source = 'unknown') {
  if (role === undefined || role === null || role === '') {
    debug('verbose', `${source}: no role given, defaulting to '${DEFAULT_ROLE}'`);
    return { ok: true, role: DEFAULT_ROLE, reason: 'defaulted' };
  }

  if (typeof role !== 'string' || !Object.prototype.hasOwnProperty.call(ROLE_PRESETS, role)) {
    debug('light', `${source}: refused unknown role ${JSON.stringify(role)}`);
    return { ok: false, error: 'Unknown role', reason: 'unknown' };
  }

  if (NEVER_ASSIGNABLE.has(role)) {
    debug('light', `${source}: refused '${role}' — it is never assignable through any door`);
    return { ok: false, error: `${role} cannot be assigned`, reason: 'never-assignable' };
  }

  debug('normal', `${source}: accepted role '${role}'`);
  return { ok: true, role, reason: 'assignable' };
}

/**
 * True when the given user is an owner of `domain` and no OTHER member also
 * holds the owner role there — i.e. demoting or removing them would leave the
 * entity ownerless.
 *
 * `members` is an array of user-shaped objects: { _id, memberships: [{ entityDomain, roles }] }.
 * Returns false when the user is not a member or not an owner of the domain.
 */
function isLastOwner(members, userId, domain) {
  const id = String(userId);
  const ownsDomain = (m) =>
    (m.memberships || []).some(
      (ms) => ms.entityDomain === domain && (ms.roles || []).includes('owner')
    );

  const target = members.find((m) => String(m._id) === id);
  if (!target || !ownsDomain(target)) return false;

  return !members.some((m) => String(m._id) !== id && ownsDomain(m));
}

module.exports = { isLastOwner, assertAssignableRole, DEFAULT_ROLE, SIGNUP_ROLE, NEVER_ASSIGNABLE };
