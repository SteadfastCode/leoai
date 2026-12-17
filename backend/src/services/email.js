// Outbound email — the ONE mail path in the backend (LEO-171).
//
// services/notifications.js, services/unansweredDigest.js and services/weeklyDigest.js
// all import sendEmailRaw from here, so handoff alerts, quota warnings, team invites,
// password resets and the weekly digest all land on these few lines. Resend replaced
// the nodemailer/SMTP stack; RESEND_API_KEY and RESEND_FROM are the only two mail
// variables anything under backend/src reads.
//
// Until LEO-171 neither name appeared in backend/.env.example — what that file
// documented instead was the retired SMTP_* stack, which no code reads. So an
// environment configured from the only instruction this repo gives sent NO mail at
// all, and nothing said so: sendEmailRaw returned early with no log line and no
// throw, and every caller is fire-and-forget so no caller noticed either. The gate
// that should have caught it matches a literal dotted read (`process.env.` + a name)
// and RESEND_API_KEY is destructured — see backend/test/env-example-parity.test.js, which now closes that.
//
// The absence has to be LOUD here or it is invisible everywhere. It must still
// RESOLVE rather than throw: callers that never await would turn a throw into an
// unhandled rejection.
//
// Debug tiers — EMAIL_LOG_LEVEL = off | light | normal | verbose:
//   off              nothing, even when mail is disabled
//   light (default)  one warning the first time a send is dropped because mail is
//                    not configured, naming the missing VARIABLE and the subject
//                    that was dropped — the source of the silence, never a count
//   normal           adds every later dropped send (missing key or missing
//                    recipient) and one line per successful send
//   verbose          adds the resolved from-address and where it came from
//                    (RESEND_FROM, or the built-in default)
//
// Out of scope here: making a Resend *send* error loud (LEO-054 — line below still
// throws into callers that swallow it), and the localhost dashboard links inside the
// notification bodies (LEO-082).

const { Resend } = require('resend');

const DEFAULT_FROM = 'notifications@leo-ai.app';

const TIERS = { off: 0, light: 1, normal: 2, verbose: 3 };

function logTier() {
  const name = String(process.env.EMAIL_LOG_LEVEL || 'light').toLowerCase();
  return TIERS[name] ?? TIERS.light;
}

function debug(tier, message) {
  if (logTier() >= TIERS[tier]) console.log(`[Email] ${message}`);
}

let _resend = null;
// Once per process: a warning on every dropped send would bury a busy log, but
// silence is what made this invisible for months. One loud line, then normal tier.
let _warnedDisabled = false;

function getResend() {
  if (_resend) return _resend;
  const { RESEND_API_KEY } = process.env;
  if (!RESEND_API_KEY) return null;
  _resend = new Resend(RESEND_API_KEY);
  return _resend;
}

function describe(subject) {
  return `"${subject || '(no subject)'}"`;
}

// Mail is off. Say which variable is missing and what was dropped, not just that
// "email is disabled" — the point is that the reader can act on the line.
function noteDisabled(subject) {
  if (_warnedDisabled) {
    debug('normal', `dropped ${describe(subject)} — source: RESEND_API_KEY is not set`);
    return;
  }
  _warnedDisabled = true;
  if (logTier() >= TIERS.light) {
    console.warn(
      `[Email] email is DISABLED — source: RESEND_API_KEY is not set. Dropped ${describe(subject)} ` +
      'and will drop every send this process makes: handoff alerts, quota warnings, team invites, ' +
      'password resets, digests. Set RESEND_API_KEY (and RESEND_FROM) in the backend environment — ' +
      'both are documented in backend/.env.example.'
    );
  }
}

async function sendEmailRaw(toAddress, subject, text) {
  if (!toAddress) {
    debug('normal', `dropped ${describe(subject)} — source: no recipient address was given`);
    return;
  }
  const resend = getResend();
  if (!resend) {
    noteDisabled(subject);
    return;
  }
  const from = process.env.RESEND_FROM || DEFAULT_FROM;
  debug(
    'verbose',
    `sending ${describe(subject)} to ${toAddress} from ${from} — source: ` +
    `${process.env.RESEND_FROM ? 'RESEND_FROM' : `built-in default, RESEND_FROM unset`}`
  );
  const { error } = await resend.emails.send({ from, to: toAddress, subject, text });
  if (error) throw new Error(error.message);
  debug('normal', `sent ${describe(subject)} to ${toAddress}`);
}

module.exports = { sendEmailRaw };
