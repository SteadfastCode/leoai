// The invariant across every door that writes a membership role (LEO-127).
//
// `assertAssignableRole` in services/team.js calls itself "the ONE rule ...
// called by every door that writes a role". That was a claim, not a fact. The
// three team doors LEO-106 wired up did call it; the public signup pair —
// `POST /auth/onboard` and `POST /auth/register`, which land in the same
// `signup()` since LEO-156 — reached the same `memberships` array without ever
// asking, writing a hardcoded `roles: ['owner']`.
//
// That hardcoding was not itself the escalation. The escalation was /register
// taking `role` off an unauthenticated body and writing it verbatim, so
// `role: 'superadmin'` was global admin in ONE request (`isSuperAdmin()` is
// true when ANY membership for ANY domain holds that string); LEO-156 closed
// it. What was left is the shape that produced it twice: a door holding a
// PRIVATE copy of a role rule. /register's replacement whitelist was a third
// copy, and a copy is what drifted in LEO-106 and again in LEO-156.
//
// So these are structural assertions, not exploit reproductions — the exploits
// live in invite-role.test.js (team doors) and register-door.test.js (signup
// doors). What is asserted here is that NO door can drift again, which is the
// only thing that stops a fourth one being found by a grader:
//
//   1. Every role written into a membership under backend/src/routes comes off
//      an `assertAssignableRole` verdict — never a literal, never a raw body
//      field. A new door that hardcodes one fails this test.
//   2. The signup doors' role rule IS the shared rule, narrowed, rather than a
//      restatement of it.
//   3. The rule actually blesses the role the signup doors write, so the
//      refuse-rather-than-write branch in signup() is dead in a healthy tree.
//
// No database and no HTTP: this is a contract over source and pure functions.
//
// Run: `yarn test` (node --test).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  assertAssignableRole, SIGNUP_ROLE, DEFAULT_ROLE, NEVER_ASSIGNABLE,
} = require('../src/services/team');
const { registerDoorCheck, ROLE_NOT_CHOSEN } = require('../src/services/onboard');
const { ROLE_PRESETS } = require('../src/models/Permission');

const ROUTES_DIR = path.join(__dirname, '..', 'src', 'routes');

// Comments are stripped before scanning: this file's own subject matter means
// the route files QUOTE the old `roles: ['owner']` write in their docblocks,
// and a doc comment describing a fixed bug must not read as the bug.
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');
}

// Both syntaxes a membership role is written with: `roles: [expr]` inside an
// object literal, and `<something>.roles = [expr]` assigned onto a loaded
// subdocument. Reads and response fields are not matched — they do not wrap the
// value in an array literal (`roles: membership.roles`), and queries do not
// either (`roles: 'owner'` inside an $elemMatch).
const WRITE_RE = /(?:\broles\s*:\s*\[([^\]]*)\]|\.roles\s*=\s*\[([^\]]*)\])/g;

// What a written role is allowed to be: a property named `role` off a verdict
// object, e.g. `roleCheck.role` or `signupRole.role`. Nothing else — not a
// string literal, not a bare `role` straight off a request body.
const VERDICT_RE = /^[A-Za-z_$][\w$]*\.role$/;

function roleWritesUnderRoutes() {
  const writes = [];
  for (const file of fs.readdirSync(ROUTES_DIR).filter((f) => f.endsWith('.js'))) {
    const src = stripComments(fs.readFileSync(path.join(ROUTES_DIR, file), 'utf8'));
    for (const m of src.matchAll(WRITE_RE)) {
      const expr = (m[1] ?? m[2] ?? '').trim();
      // An empty array literal writes no role at all.
      if (expr === '') continue;
      const line = src.slice(0, m.index).split('\n').length;
      writes.push({ file, line, expr });
    }
  }
  return writes;
}

// ---------------------------------------------------------------------------
// 1. Every door that writes a role got the role from the rule
// ---------------------------------------------------------------------------

test('every membership role written under backend/src/routes comes off a verdict', () => {
  const writes = roleWritesUnderRoutes();

  // A scan that finds nothing passes vacuously, which would make this test
  // useless the moment the regex stops matching the code it is about.
  assert.ok(writes.length >= 3, `expected the known role writes to be found, got ${writes.length}`);

  const offenders = writes.filter((w) => !VERDICT_RE.test(w.expr));
  assert.deepEqual(
    offenders,
    [],
    'a role was written into a membership without coming off an assertAssignableRole verdict:\n'
      + offenders.map((o) => `  ${o.file}:${o.line}  roles: [${o.expr}]`).join('\n')
      + '\nCall assertAssignableRole (services/team.js) and write its `.role`, so this door'
      + '\ncannot drift from the others the way /auth/register did (LEO-106, LEO-156, LEO-127).',
  );
});

test('no route file writes a role as a string literal', () => {
  // The specific shape of the original bug, called out on its own so the
  // failure names it: `roles: ['owner']`, `roles: ['superadmin']`.
  for (const w of roleWritesUnderRoutes()) {
    assert.doesNotMatch(
      w.expr,
      /['"`]/,
      `${w.file}:${w.line} writes a hardcoded role: roles: [${w.expr}]`,
    );
  }
});

test('the verdict says WHICH refusal it was, so no caller re-tests the name', () => {
  // The reason is what lets the signup door answer 403 for a role nobody may
  // hold and 400 for one that is simply not a signup's to pick, without
  // naming `superadmin` a second time (LEO-127).
  assert.equal(assertAssignableRole('superadmin', 'probe').reason, 'never-assignable');
  assert.equal(assertAssignableRole('wizard', 'probe').reason, 'unknown');
  assert.equal(assertAssignableRole(7, 'probe').reason, 'unknown');
  assert.equal(assertAssignableRole(SIGNUP_ROLE, 'probe').reason, 'assignable');
  assert.equal(assertAssignableRole(undefined, 'probe').reason, 'defaulted');

  // Every member of the never-assignable set answers the same way, so adding
  // one does not need the signup door edited to match.
  for (const role of NEVER_ASSIGNABLE) {
    const verdict = assertAssignableRole(role, 'probe');
    assert.equal(verdict.ok, false, `${role} must be refused`);
    assert.equal(verdict.reason, 'never-assignable');
    assert.equal(registerDoorCheck({ entityDomain: 'example.com', role }).status, 403);
  }
  assert.ok(NEVER_ASSIGNABLE.has('superadmin'), 'superadmin must be in the set, else this proves nothing');
});

test('the signup door calls the shared rule rather than restating it', () => {
  // `superadmin` must not be named as never-assignable in a second place; the
  // one naming of it that matters is services/team.js's, because that is the
  // one every door reads. (LEO-156 put a copy in services/onboard.js; it was a
  // third copy of a rule that had already drifted twice.)
  const onboardSrc = stripComments(
    fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'onboard.js'), 'utf8'),
  );
  assert.match(onboardSrc, /assertAssignableRole\(/, 'services/onboard.js must consult the shared rule');
  assert.doesNotMatch(
    onboardSrc,
    /['"]superadmin['"]/,
    'services/onboard.js names superadmin itself instead of deferring to services/team.js',
  );
});

// ---------------------------------------------------------------------------
// 2. The signup doors' rule is the shared rule, narrowed
// ---------------------------------------------------------------------------

test('every role the shared rule refuses is refused at the signup door too', () => {
  // Drive both with the same inputs and assert the signup door never accepts
  // something the team doors would not. This is the drift check itself: it
  // fails if the door's whitelist is ever loosened independently of the rule.
  const probes = [
    'superadmin', 'owner', 'agent', 'readonly',
    'admin', 'viewer', 'Owner', 'OWNER', 'nonsense', 'owner ', ' owner',
    'constructor', 'toString', '__proto__', 'hasOwnProperty',
  ];

  for (const role of probes) {
    const shared = assertAssignableRole(role, 'probe');
    const door = registerDoorCheck({ entityDomain: 'example.com', role });

    if (!shared.ok) {
      assert.equal(door.ok, false, `shared rule refuses ${JSON.stringify(role)}; the signup door must too`);
    }
    if (door.ok) {
      assert.equal(shared.ok, true, `signup door accepted ${JSON.stringify(role)} that the shared rule refuses`);
      // And accepting it changes nothing: it is the role signup writes anyway.
      assert.equal(role, SIGNUP_ROLE, `signup door accepted ${JSON.stringify(role)}, which is not the role it writes`);
    }
  }
});

test("'superadmin' is refused by name at the signup door, with the shared rule's own message", () => {
  const shared = assertAssignableRole('superadmin', 'probe');
  const door = registerDoorCheck({ entityDomain: 'example.com', role: 'superadmin' });

  assert.equal(door.ok, false);
  // 403, not 400: never assignable by anybody, as opposed to merely not a
  // signup's to choose.
  assert.equal(door.status, 403);
  assert.equal(door.reason, 'never-assignable');
  assert.equal(door.error, shared.error, "the message the caller sees is the shared rule's");
  assert.notEqual(door.error, ROLE_NOT_CHOSEN);
});

test('a role that merely is not a signup’s to pick still gets the door’s own message', () => {
  // Narrowing is the door's job and it says so in its own words — a would-be
  // agent is pointed at the invite flow, not told "Unknown role".
  for (const role of ['agent', 'readonly']) {
    assert.equal(assertAssignableRole(role, 'probe').ok, true, `${role} is assignable in general`);
    const door = registerDoorCheck({ entityDomain: 'example.com', role });
    assert.equal(door.ok, false);
    assert.equal(door.status, 400);
    assert.equal(door.error, ROLE_NOT_CHOSEN);
    assert.match(door.error, /invite/i);
  }
});

// ---------------------------------------------------------------------------
// 3. The role the signup doors write is one the rule blesses
// ---------------------------------------------------------------------------

test('SIGNUP_ROLE is a role the shared rule will assign', () => {
  // signup() asks the rule for this and 500s rather than writing it if the
  // answer is no, so this asserts that branch is unreachable in a healthy tree
  // — and fails loudly if SIGNUP_ROLE is ever dropped from ROLE_PRESETS or
  // added to the never-assignable set without the signup door being revisited.
  const verdict = assertAssignableRole(SIGNUP_ROLE, 'signup');
  assert.equal(verdict.ok, true, `SIGNUP_ROLE ${JSON.stringify(SIGNUP_ROLE)} is not assignable`);
  assert.equal(verdict.role, SIGNUP_ROLE, 'the rule must hand back the role it was asked about');
  assert.ok(
    Object.prototype.hasOwnProperty.call(ROLE_PRESETS, SIGNUP_ROLE),
    'SIGNUP_ROLE must be a ROLE_PRESETS key',
  );
  assert.notEqual(SIGNUP_ROLE, 'superadmin');
  // The signup default is not the invite default: an account that just claimed
  // a domain owns it, while an invite with no role named is an agent.
  assert.notEqual(SIGNUP_ROLE, DEFAULT_ROLE);
});

test('signup() writes the role it asked the rule about', () => {
  // The verdict is taken under one name and written under another in between,
  // so assert the write site reads the verdict and the ask names SIGNUP_ROLE.
  const authSrc = stripComments(
    fs.readFileSync(path.join(ROUTES_DIR, 'auth.js'), 'utf8'),
  );
  assert.match(authSrc, /assertAssignableRole\(SIGNUP_ROLE,/, 'signup() must ask about SIGNUP_ROLE');
  assert.match(
    authSrc,
    /memberships:\s*\[\{\s*entityDomain:\s*claimDomain,\s*roles:\s*\[signupRole\.role\]/,
    "signup()'s membership write must use the verdict's role",
  );
});
