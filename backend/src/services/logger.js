const Log = require('../models/Log');

// ---------------------------------------------------------------------------
// logger — one call, two readers (LEO-174)
//
// Every logger call writes twice: to the console, which services/consoleBuf.js
// monkey-patches, so the line reaches the live /logs socket stream; and to
// Mongo, which is the history the SAME /logs page loads on mount.
//
// models/Log.js declares level, source and message all `required: true`, so a
// document the caller happened to assemble badly is REFUSED by validation, and
// the old empty `.catch(() => {})` discarded the rejection. The two readers then
// disagreed: the superadmin saw the entry live and lost it on refresh, with
// nothing anywhere saying it had been dropped.
//
// `message` is routinely whatever an error happened to carry — routes/chat.js
// passes `err.message`. `new Error()` carries '', which is falsy and so fails
// `required`; a thrown string, plain object or AggregateError member has no
// `.message` at all. `meta` is Mixed and receives `{ stack: err.stack }` with
// no size or cycle guard, which refuses the same write a second way. Those
// malformed failures are exactly the ones most worth keeping.
//
// So: NORMALISE before the write rather than loosen the schema. Dropping
// `required: true` would accept the malformed rows this exists to fix.
// buildLogDoc is pure and unit-tested in backend/test/logger-doc.test.js
// against `new Log(doc).validateSync()`, which needs no DB connection.
//
// Debug tiers — LOGGER_LOG_LEVEL = off | light | normal | verbose:
//   off              nothing
//   light (default)  one console.warn per refused persisted write, naming the
//                    SOURCE (which logger source the dropped line came from)
//                    and the reason the write was refused — never just a count
//   normal           adds the normalisations buildLogDoc applied on the way in
//                    (a blanked message, a capped or unserialisable meta),
//                    which is what explains a line that persisted but reads
//                    differently from the one in the live stream
//   verbose          adds the length of the serialised meta on every write
// ---------------------------------------------------------------------------

const TIERS = { off: 0, light: 1, normal: 2, verbose: 3 };

function logTier() {
  const name = String(process.env.LOGGER_LOG_LEVEL || 'light').toLowerCase();
  return TIERS[name] ?? TIERS.light;
}

// WHY console and not logger.warn: this fires from inside Log.create's own
// catch. console.warn recurses through consoleBuf — which persists console
// lines through Log.insertMany with its own empty catch and NO console call of
// its own — but never back through Log.create, so it terminates. Calling
// logger.warn here would not. Asserted in logger-doc.test.js.
function debug(tier, message) {
  if (logTier() >= TIERS[tier]) console.warn(`[Logger] ${message}`);
}

// Last-resort stand-in for a message the caller did not supply. Chosen over
// loosening the schema: the row survives, and reads as the absence it is.
const NO_MESSAGE = '(no message)';

// consoleBuf bounds every buffered entry at 2000 chars; the persisted copy of
// the same line is bounded the same way so the two readers agree.
const MESSAGE_MAX_CHARS = 2000;

// A stack is a few KB, so this leaves real `{ stack }` meta untouched while
// still bounding an accidental 60KB embedding or page dump.
const META_MAX_CHARS = 8000;
// What is kept of an over-cap meta: the head of a giant stack is where the
// frames that matter are.
const META_PREVIEW_CHARS = 2000;
const META_MAX_NAMED_FIELDS = 20;

// null when `value` cannot be represented as JSON: JSON.stringify throws on a
// cycle and on a BigInt, and returns undefined for a function or a symbol.
function serialise(value) {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? null : json;
  } catch {
    return null;
  }
}

// The first top-level field that will not serialise, so the note names which
// one rather than reporting that "meta" as a whole was dropped. A cycle deeper
// in the tree surfaces as the top-level field that contains it.
function offendingField(meta) {
  if (!meta || typeof meta !== 'object') return null;
  for (const key of Object.keys(meta)) {
    if (serialise(meta[key]) === null) return key;
  }
  return null;
}

function namedFields(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const keys = Object.keys(meta);
  if (!keys.length) return null;
  return keys.slice(0, META_MAX_NAMED_FIELDS);
}

// Anything `message` may actually be, reduced to a string. An Error passed in
// place of its own .message is the common accident, so it keeps its text.
function coerceMessage(message) {
  if (typeof message === 'string') return message;
  if (message === null || message === undefined) return '';
  if (message instanceof Error) return message.message || String(message);
  if (typeof message === 'object') {
    return serialise(message) ?? Object.prototype.toString.call(message);
  }
  return String(message);
}

/**
 * Pure. Returns the document Log.create is handed, normalised so that the
 * model's required fields are satisfied and Mixed meta is bounded.
 *
 * level, source and domain pass through untouched — they come from the three
 * wrappers below and from literal call sites, never from error data.
 */
function buildLogDoc(level, source, message, meta = {}, domain = null) {
  let text = coerceMessage(message);
  if (!text.trim()) {
    text = NO_MESSAGE;
    debug('normal', `source '${source}': empty message replaced with ${NO_MESSAGE}`);
  } else if (text.length > MESSAGE_MAX_CHARS) {
    debug('normal', `source '${source}': message capped from ${text.length} to ${MESSAGE_MAX_CHARS} chars`);
    text = text.slice(0, MESSAGE_MAX_CHARS) + ' …[truncated]';
  }

  return { level, source, message: text, meta: capMeta(meta, source), domain };
}

function capMeta(meta, source) {
  if (meta === undefined || meta === null) return meta;

  const json = serialise(meta);
  if (json === null) {
    const field = offendingField(meta);
    const why = field
      ? `field '${field}' is circular or not serialisable`
      : 'value is circular or not serialisable';
    debug('normal', `source '${source}': meta replaced — ${why}`);
    return { _note: `meta dropped — ${why}` };
  }

  if (json.length > META_MAX_CHARS) {
    debug('normal', `source '${source}': meta capped from ${json.length} to ${META_MAX_CHARS} chars`);
    const capped = {
      _note: `meta truncated — ${json.length} chars over the ${META_MAX_CHARS}-char cap`,
      _preview: json.slice(0, META_PREVIEW_CHARS),
    };
    const fields = namedFields(meta);
    if (fields) capped._fields = fields;
    return capped;
  }

  debug('verbose', `source '${source}': meta ${json.length} chars`);
  return meta;
}

async function log(level, source, message, meta = {}, domain = null) {
  // Always write to console
  const consoleFn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  consoleFn(`[${level.toUpperCase()}] [${source}]`, message, meta && Object.keys(meta).length ? meta : '');

  // Write to DB — fire-and-forget, never blocks the caller. The catch has a
  // BODY now: a refused write is reported in the one channel demonstrably
  // still working, so the drop is visible instead of silent.
  Log.create(buildLogDoc(level, source, message, meta, domain)).catch((err) => {
    const why = (err && err.message) || String(err);
    debug('light', `persisted write refused for source '${source}': ${why}`);
  });
}

module.exports = {
  info:  (source, message, meta, domain) => log('info',  source, message, meta, domain),
  warn:  (source, message, meta, domain) => log('warn',  source, message, meta, domain),
  error: (source, message, meta, domain) => log('error', source, message, meta, domain),
  buildLogDoc,
};
