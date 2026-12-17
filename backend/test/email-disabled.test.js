// services/email.js — the loud-when-disabled contract (LEO-171).
//
// sendEmailRaw used to return silently when RESEND_API_KEY was unset, which is how
// a from-.env.example environment sent no mail for months without a single log
// line. These tests pin the three things that matter:
//
//   1. light tier (the default) warns ONCE per process, naming the missing variable
//      and the subject that was dropped.
//   2. `off` stays completely quiet — an operator who knows mail is off can silence
//      it without losing the rest of the log.
//   3. It still RESOLVES. Every caller is fire-and-forget (notifications.js pushes
//      the promise into a list, weeklyDigest awaits inside a swallowed try), so a
//      throw would surface as an unhandled rejection rather than as an alert.
//
// No send can fire from here: every test deletes RESEND_API_KEY first, so
// getResend() returns null before resend.emails.send is ever reached.
//
// Run: `yarn test` (node --test), from backend/.

const test = require('node:test');
const assert = require('node:assert/strict');

const EMAIL_PATH = require.resolve('../src/services/email');

// email.js holds the "warned once" flag in module scope, which is the behaviour
// under test — so each scenario needs a genuinely fresh module.
function freshEmailModule(level) {
  delete require.cache[EMAIL_PATH];
  delete process.env.RESEND_API_KEY;
  delete process.env.RESEND_FROM;
  if (level === undefined) delete process.env.EMAIL_LOG_LEVEL;
  else process.env.EMAIL_LOG_LEVEL = level;
  return require('../src/services/email');
}

// Capture both streams: the disabled notice is a console.warn (so it survives the
// admin log viewer's Warn+ filter), the tier traces are console.log.
async function capture(fn) {
  const realLog = console.log;
  const realWarn = console.warn;
  const logs = [];
  const warns = [];
  console.log = (...a) => { logs.push(a.join(' ')); };
  console.warn = (...a) => { warns.push(a.join(' ')); };
  try {
    await fn();
  } finally {
    console.log = realLog;
    console.warn = realWarn;
  }
  return { logs, warns };
}

const ENV_SNAPSHOT = {
  RESEND_API_KEY: process.env.RESEND_API_KEY,
  RESEND_FROM: process.env.RESEND_FROM,
  EMAIL_LOG_LEVEL: process.env.EMAIL_LOG_LEVEL,
};

test.after(() => {
  delete require.cache[EMAIL_PATH];
  for (const [k, v] of Object.entries(ENV_SNAPSHOT)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test('light tier warns once, naming the missing variable and the dropped subject', async () => {
  const { sendEmailRaw } = freshEmailModule('light');

  const { warns } = await capture(() => sendEmailRaw('owner@example.com', 'Leo needs you', 'body'));

  assert.equal(warns.length, 1, `expected exactly one warning, got:\n${warns.join('\n')}`);
  assert.match(warns[0], /RESEND_API_KEY/, 'the warning must name the variable, not just say "disabled"');
  assert.match(warns[0], /Leo needs you/, 'the warning must name the subject that was dropped');
});

test('the default tier is light — an unset EMAIL_LOG_LEVEL still warns', async () => {
  const { sendEmailRaw } = freshEmailModule(undefined);

  const { warns } = await capture(() => sendEmailRaw('owner@example.com', 'Handoff requested', 'body'));

  assert.equal(warns.length, 1);
  assert.match(warns[0], /RESEND_API_KEY/);
});

test('an unrecognised tier falls back to light rather than going silent', async () => {
  const { sendEmailRaw } = freshEmailModule('chatty');

  const { warns } = await capture(() => sendEmailRaw('owner@example.com', 'Quota warning', 'body'));

  assert.equal(warns.length, 1);
});

test('light warns only once per process, however many sends are dropped', async () => {
  const { sendEmailRaw } = freshEmailModule('light');

  const { logs, warns } = await capture(async () => {
    await sendEmailRaw('a@example.com', 'First', 'body');
    await sendEmailRaw('b@example.com', 'Second', 'body');
    await sendEmailRaw('c@example.com', 'Third', 'body');
  });

  assert.equal(warns.length, 1, 'a busy log must not be buried by one misconfiguration');
  assert.match(warns[0], /First/);
  assert.deepEqual(logs, [], 'the later drops belong to the normal tier, not light');
});

test('normal tier adds a line for every later dropped send', async () => {
  const { sendEmailRaw } = freshEmailModule('normal');

  const { logs, warns } = await capture(async () => {
    await sendEmailRaw('a@example.com', 'First', 'body');
    await sendEmailRaw('b@example.com', 'Second', 'body');
  });

  assert.equal(warns.length, 1);
  assert.equal(logs.length, 1, `expected one follow-up line, got:\n${logs.join('\n')}`);
  assert.match(logs[0], /Second/);
  assert.match(logs[0], /RESEND_API_KEY/);
});

test('off stays completely quiet', async () => {
  const { sendEmailRaw } = freshEmailModule('off');

  const { logs, warns } = await capture(async () => {
    await sendEmailRaw('owner@example.com', 'Password reset', 'body');
    await sendEmailRaw('owner@example.com', 'Weekly digest', 'body');
  });

  assert.deepEqual(warns, []);
  assert.deepEqual(logs, []);
});

test('sendEmailRaw resolves rather than throwing when mail is disabled', async () => {
  const { sendEmailRaw } = freshEmailModule('off');

  // The shape every caller uses: the promise is collected, not guarded.
  const settled = await Promise.allSettled([
    sendEmailRaw('owner@example.com', 'Handoff requested', 'body'),
    sendEmailRaw('owner@example.com', 'Team invite', 'body'),
  ]);

  assert.deepEqual(settled.map((s) => s.status), ['fulfilled', 'fulfilled']);
  assert.deepEqual(settled.map((s) => s.value), [undefined, undefined]);
});

test('a missing recipient is a normal-tier drop, not the disabled warning', async () => {
  const { sendEmailRaw } = freshEmailModule('normal');

  const { logs, warns } = await capture(() => sendEmailRaw(undefined, 'No owner email on file', 'body'));

  assert.deepEqual(warns, [], 'an entity with a blank ownerEmail is not a misconfigured process');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /no recipient address/);
  assert.match(logs[0], /No owner email on file/);
});

test('a dropped send with no subject still logs something identifiable', async () => {
  const { sendEmailRaw } = freshEmailModule('light');

  const { warns } = await capture(() => sendEmailRaw('owner@example.com', '', 'body'));

  assert.equal(warns.length, 1);
  assert.match(warns[0], /no subject/);
});
