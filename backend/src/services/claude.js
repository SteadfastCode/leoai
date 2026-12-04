const Anthropic = require('@anthropic-ai/sdk');
const fs = require('fs');
const path = require('path');
const { confidenceBand } = require('./confidence');
// The same floor retrieval keeps chunks above, so a floor-only hit hedges (LEO-139).
const { RETRIEVAL_FLOOR } = require('./ragSelect');
const { sanitizeList: sanitizeDoNotRelay } = require('./doNotRelay');
const { serviceTimesSection, serviceTimesContextNote } = require('./serviceTimes');

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const PROMPT_PATH = path.join(__dirname, '../../prompts/leo-system-prompt.md');

// Read fresh from disk on every call — prompt edits take effect immediately, no restart needed
//
// GREEDY on purpose. The prompt body contains its own nested ``` fences (the [OPTIONS: ...]
// format example), so a non-greedy match stops at the first inner fence and silently drops
// everything after it. Match the opening fence to the LAST fence in the file instead; the
// trailing "Prompt Variables Reference" / "Version History" sections live outside it and are
// correctly excluded. Verify with `node src/scripts/verify-prompt.js` after editing.
// \r?\n throughout: .gitattributes sets `* text=auto`, so a fresh checkout on Windows gets
// CRLF and a \n-only pattern matches NOTHING — the fallback then feeds the entire file,
// Version History and all, to Claude as the system prompt. Linux hosts are unaffected,
// which is exactly what makes it the kind of bug that survives to production untouched.
function getRawPrompt() {
  const template = fs.readFileSync(PROMPT_PATH, 'utf8');
  const match = template.match(/```\r?\n([\s\S]*)\r?\n```/);
  return match ? match[1] : template;
}

function buildSystemPrompt(entity, conversation) {
  const now = new Date().toLocaleString('en-US', {
    timeZone: entity.timezone || 'America/New_York',
    dateStyle: 'full',
    timeStyle: 'short',
  });

  const lastChatAt = conversation?.lastActiveAt
    ? new Date(conversation.lastActiveAt).toLocaleString('en-US', {
        timeZone: entity.timezone || 'America/New_York',
        dateStyle: 'medium',
        timeStyle: 'short',
      })
    : null;

  let handoffModeInstruction = entity.offerHandoffBeforeContact === false
    ? 'When you cannot answer a question, share whatever contact information you have from your knowledge base (phone, email, contact form) directly. Still append [HANDOFF_REQUESTED] whenever you direct someone to contact the business.'
    : 'When you cannot answer a question, always offer to forward the question to the team first (two-step flow below). Only share contact info if the visitor declines.';

  // Per-entity do-not-relay list (LEO-047) — topics the team will never answer.
  // Appended to the handoff instruction rather than added to the prompt file:
  // it already reaches the prompt through [HANDOFF_MODE_INSTRUCTION], so the
  // prompt template (and verify-prompt.js) stays untouched.
  const doNotRelay = sanitizeDoNotRelay(entity.doNotRelay);
  if (doNotRelay.length) {
    handoffModeInstruction += ` The team has asked you NEVER to forward questions on these topics: ${doNotRelay.map((t) => `"${t}"`).join(', ')}. If a visitor asks about one of them, do not offer to forward it and do NOT append [HANDOFF_REQUESTED] for it. Instead decline warmly and in your own words — that is not something the team can help with here, but here is what you CAN do — and then steer back to something you can genuinely help with. Stay kind about it; the visitor has not done anything wrong by asking.`;
  }

  let prompt = getRawPrompt()
    .replace(/\[BUSINESS_NAME\]/g, entity.name)
    .replace(/\[AVG_WAIT_TIME\]/g, entity.avgWaitTime || '24 hours')
    .replace(/\[CHURCH_MODE_ENABLED\]/g, entity.churchModeEnabled ? 'true' : 'false')
    .replace(/\[PREVIOUS_TOPIC\]/g, conversation?.lastTopic || '')
    .replace(/\[HANDOFF_MODE_INSTRUCTION\]/g, handoffModeInstruction);

  // Substituted unconditionally, NOT gated on churchModeEnabled. The Church Mode section is
  // always present in the prompt body (it self-gates on the "ENABLED: true|false" header), so
  // gating substitution here would leave literal "[CHURCH_MISSION]" text in every non-church
  // entity's prompt. An empty value renders inert inside an already-inactive section.
  const c = (entity.churchModeEnabled && entity.churchConfig) ? entity.churchConfig : {};
  prompt = prompt
    .replace(/\[DENOMINATIONAL_DISTINCTIVES\]/g, c.denominationalDistinctives || '')
    .replace(/\[CHURCH_MISSION\]/g, c.missionStatement || '')
    .replace(/\[CHURCH_VALUES\]/g, c.churchValues || '')
    .replace(/\[STATEMENT_OF_FAITH\]/g, c.statementOfFaith || '')
    .replace(/\[PASTORAL_TONE\]/g, c.pastoralToneNotes || 'warm and conversational');

  // The one churchConfig field that is not a prompt variable (LEO-133): the
  // church's own service schedule, stated rather than retrieved, so the most
  // common question a church gets is answered whatever the retrieval score.
  // Appended as its own section rather than templated — the prompt file is
  // verify-prompt.js's subject and stays untouched by a settings item, exactly
  // as the do-not-relay list does above. '' when the entity has no schedule or
  // Church Mode is off, which leaves the prompt byte-identical to before.
  prompt += serviceTimesSection(entity);

  // Inject temporal context so Leo knows current time and when user last visited
  prompt += `\n\n---\n\n## CURRENT CONTEXT\n\nCurrent date and time (${entity.timezone || 'America/New_York'}): ${now}`;
  if (lastChatAt) {
    prompt += `\nThis visitor last chatted with you on: ${lastChatAt}`;
  }

  // Inject handoff state so Leo knows whether there's an active open handoff
  if (conversation?.handoffPending && conversation.pendingQuestions?.length) {
    const questions = conversation.pendingQuestions.map((q, i) => `  ${i + 1}. ${q.text}`).join('\n');
    prompt += `\nHandoff status: ACTIVE — the following question${conversation.pendingQuestions.length !== 1 ? 's have' : ' has'} been forwarded to the team and awaiting reply:\n${questions}\nDo NOT start a new handoff cycle. If the visitor raises another unanswerable question, let them know it will be added to the existing list. If the visitor asks to cancel a question: if there is only one, cancel it directly; if there are multiple, use [OPTIONS: ...] with the exact question texts so the visitor can pick which one to remove.`;
  } else {
    prompt += `\nHandoff status: NONE — no open handoff. If you cannot answer a question, treat it as a fresh start and follow the normal handoff flow.`;
  }

  return prompt;
}

// Pre-call classifier: single Haiku call to decide simple vs complex routing.
// Conservative — defaults to "complex" on any error or uncertainty.
async function classifyQuery(userMessage, conversation) {
  const turnCount = conversation?.messages
    ? conversation.messages.filter((m) => m.role === 'user').length
    : 0;

  try {
    const response = await client.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 60,
      messages: [
        {
          role: 'user',
          content: `Classify this chatbot visitor message as "simple" or "complex".

SIMPLE: Single-fact lookups — hours, location, price, menu item, contact info, address. One clear question. Short.
COMPLEX: Multi-part or multi-sentence questions. Pushback on a previous answer ("but you said", "that's wrong", "I disagree"). Requests for explanation or nuance. Emotional or sensitive topics. Unclear intent. When uncertain, use "complex".

Conversation turns so far: ${turnCount}
Message: "${userMessage.slice(0, 300)}"

Respond with valid JSON only: {"route": "simple" or "complex", "reason": "one short phrase"}`,
        },
      ],
    });

    const raw = response.content[0].text.trim();
    const match = raw.match(/\{[^}]+\}/);
    if (!match) return { route: 'complex', reason: 'parse_failed' };
    const parsed = JSON.parse(match[0]);
    if (parsed.route !== 'simple' && parsed.route !== 'complex') return { route: 'complex', reason: 'invalid_route' };
    return { route: parsed.route, reason: parsed.reason || '' };
  } catch {
    return { route: 'complex', reason: 'classifier_error' };
  }
}

function selectModel(entity, userMessage, classifierResult) {
  // Hard overrides — classifier result is ignored
  if (entity.churchModeEnabled) return 'claude-sonnet-4-6';
  if (userMessage && userMessage.length > 500) return 'claude-sonnet-4-6';
  // Conservative fallback: any non-simple result routes to Sonnet
  if (!classifierResult || classifierResult.route !== 'simple') return 'claude-sonnet-4-6';
  return 'claude-haiku-4-5-20251001';
}

async function chat({ entity, conversation, ragContext, ownerReplyContext, sources, topScore, userMessage, classifierResult }) {
  const systemPrompt = buildSystemPrompt(entity, conversation);
  const model = selectModel(entity, userMessage, classifierResult);

  const messages = [];

  // Name–URL pairs, so Leo can close with a readable markdown link instead of a bare
  // URL (LEO-031). Tolerates the pre-LEO-031 shape (plain string) defensively.
  const sourceNote = sources?.length
    ? `\n\nSource pages this content came from. If you link, the URL must be copied exactly from this list:\n${sources
        .map((s) => (typeof s === 'string' ? `- ${s}` : `- ${s.name} — ${s.url}`))
        .join('\n')}`
    : '';

  let contextContent;
  let contextAck;

  const ownerReplyBlock = ownerReplyContext
    ? `\n\n---\n\nThe following are Q&A pairs answered directly by the ${entity.name} team. These are authoritative — treat them as reliable supplemental answers, not general website content:\n\n${ownerReplyContext}`
    : '';

  // The stated schedule is in the system prompt (LEO-133), but this context
  // message is the last thing Leo reads before the question and, with nothing
  // retrieved, it says in so many words to tell the visitor the church's
  // schedule is not available — which would talk straight over it. One sentence
  // here, last in the block, settles the conflict. '' when there is no schedule.
  const serviceTimesNote = serviceTimesContextNote(entity);

  if (entity.churchModeEnabled) {
    // Church mode: entity-specific content is available for church questions, but
    // Leo must also be free to draw on built-in biblical/theological knowledge.
    if (ragContext) {
      contextContent =
        `Here is content from ${entity.name}'s website that may be relevant to the visitor's question:\n\n${ragContext}${sourceNote}\n\n` +
        `Use this website content for questions specific to ${entity.name} — their schedule, programs, staff, events, location, contact info, and ministry details.\n` +
        `For questions about Scripture, theology, church history, apologetics, or the historical evidence for the Christian faith, draw directly on your biblical and theological knowledge — do not limit yourself to the website content for those topics.` +
        ownerReplyBlock + serviceTimesNote;
      contextAck =
        `Understood. I'll use the website content for ${entity.name}-specific questions, and my own biblical and theological knowledge for Scripture, history, and apologetics questions.`;
    } else {
      contextContent =
        `No content from ${entity.name}'s website matched this query. ` +
        `For questions about the church specifically (hours, events, staff, programs), let the visitor know you don't have that detail and offer to connect them with the team. ` +
        `For questions about Scripture, theology, church history, apologetics, or the historical evidence for the Christian faith, draw directly on your biblical and theological knowledge and answer fully.` +
        ownerReplyBlock + serviceTimesNote;
      contextAck =
        `Understood. No church-specific content found — I'll answer biblical and theological questions from my own knowledge, and offer a handoff for church-specific details I don't have.`
        // Without this the pre-filled acknowledgement promises a handoff for
        // every church detail, including the one Leo was just handed (LEO-133).
        + (serviceTimesNote ? ` The one thing I do have is the service schedule the team entered, so I'll answer service-time questions straight from it.` : '');
    }
  } else {
    // Standard mode: KB is the only source of truth.
    contextContent = ragContext
      ? `Here is the ONLY information you are allowed to use when answering the next question. It comes directly from ${entity.name}'s website.\n\nCRITICAL RULES:\n- Only state facts that are explicitly present in this content.\n- Do NOT infer, extrapolate, or fill gaps with what seems reasonable.\n- Do NOT use the entity's name or any outside knowledge to guess at products, services, or details not mentioned here.\n- If the answer is not clearly present in this content, say so honestly and offer to connect the visitor with someone who can help.\n\n${ragContext}${sourceNote}` + ownerReplyBlock
      : `No relevant content was found in ${entity.name}'s website data for this query. Do NOT infer, guess, or assume anything — not from the business name, not from general knowledge, not from what seems reasonable. Ask a clarifying question or let the visitor know you don't have that information and offer to connect them with someone who does.` + ownerReplyBlock;
    contextAck = (ragContext || ownerReplyContext)
      ? 'Understood. I will only state facts explicitly present in that content and will not fill any gaps with inference or assumption.'
      : 'Understood — I have no relevant website content for this query. I will not guess or infer. I will ask a clarifying question or offer a handoff.';
  }

  // Low-confidence hedging (LEO-038): context was retrieved but only barely
  // cleared the threshold — tell Leo to answer tentatively and proactively
  // offer a handoff instead of asserting. Honest-by-design.
  // Passing the retrieval floor (LEO-139) puts the sub-threshold chunks that
  // retrieval now also keeps in this same band: a 0.709 hit is answered
  // tentatively with a handoff offered, never asserted.
  const band = confidenceBand({ topScore, threshold: entity.ragThreshold, band: entity.lowConfidenceBand, floor: RETRIEVAL_FLOOR });
  if (band === 'low' && ragContext) {
    contextContent +=
      `\n\nIMPORTANT: the content above is only weakly related to the visitor's question (retrieval confidence is low). ` +
      `Answer tentatively — be upfront that you may not have the full picture, do not assert details beyond what clearly matches the question, ` +
      `and proactively offer to connect the visitor with the ${entity.name} team for a definitive answer.`;
  }

  messages.push({ role: 'user', content: contextContent });
  messages.push({ role: 'assistant', content: contextAck });

  // Append conversation history — map owner_reply to assistant so Claude API accepts it
  if (conversation?.messages?.length) {
    for (const msg of conversation.messages.slice(-10)) {
      if (msg.role === 'owner_reply') {
        messages.push({ role: 'assistant', content: `[A team member replied]: ${msg.content}` });
      } else {
        messages.push({ role: msg.role, content: msg.content });
      }
    }
  }

  messages.push({ role: 'user', content: userMessage });

  const response = await client.messages.create({
    model,
    max_tokens: 1024,
    system: systemPrompt,
    messages,
  });

  return {
    text: response.content[0].text,
    model,
    classifierRoute: classifierResult?.route || null,
    classifierReason: classifierResult?.reason || null,
  };
}

// Fire-and-forget topic summarization using Haiku — called after each chat response.
// Returns a comma-separated list of specific topics discussed (used in returning visitor greeting).
async function summarizeTopic(messages) {
  const transcript = messages
    .slice(-10)
    .map((m) => {
      const role = m.role === 'owner_reply' ? 'team' : m.role;
      const content = typeof m.content === 'string' ? m.content : m.interactiveData?.selected || '';
      return `${role}: ${content}`;
    })
    .join('\n');

  const response = await client.messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 60,
    messages: [
      {
        role: 'user',
        content: `List the specific topics discussed in this conversation as a short comma-separated list (2-5 items, 2-4 words each).

Be specific — name the actual subjects (e.g. "gluten-free bagel options, Sunday brunch hours, parking near the shop").
Never use generic terms like "store information", "customer questions", or "general inquiries".
Lowercase only. No punctuation except commas.

Conversation:
${transcript}`,
      },
    ],
  });

  return response.content[0].text.trim().toLowerCase().replace(/[^a-z0-9 ,]/g, '');
}

// Analyze the DOM structure of a site's home page and return CSS selectors for
// boilerplate elements to exclude from all pages (cookie banners, promo ribbons,
// social share widgets, etc.). Called once per scrape before the main crawl loop.
// Returns { exclude: [], include: [] } on any error — never blocks a scrape.
async function analyzePageStructure(domSummary) {
  try {
    const response = await client.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 400,
      messages: [{
        role: 'user',
        content: `Analyze this website DOM structure and identify CSS selectors for boilerplate elements.

DOM summary (depth-limited; tag + classes/id + first 50 chars of direct text):
${domSummary}

Return ONLY a JSON object with two arrays:
- "exclude": selectors for site-wide boilerplate present on every page — cookie consent banners, promotional/announcement ribbon bars, social share widgets, "back to top" buttons, newsletter popup overlays, breadcrumb nav bars. Do NOT exclude nav, header, or footer — those often contain real content on JS-rendered sites.
- "include": selectors for elements that look like boilerplate but contain real content to preserve.

Respond with only valid JSON, no explanation. Example:
{"exclude":[".cookie-banner","#announcement-bar",".social-share"],"include":[]}`,
      }],
    });

    const text = response.content[0].text.trim();
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('No JSON in response');
    const parsed = JSON.parse(jsonMatch[0]);
    if (!Array.isArray(parsed.exclude) || !Array.isArray(parsed.include)) {
      throw new Error('Invalid response shape');
    }
    return {
      exclude: parsed.exclude.filter(s => typeof s === 'string' && s.trim()),
      include: parsed.include.filter(s => typeof s === 'string' && s.trim()),
    };
  } catch (err) {
    console.warn(`analyzePageStructure failed: ${err.message}`);
    return { exclude: [], include: [] };
  }
}

// buildSystemPrompt and getRawPrompt are exported for verification, not for callers —
// the prompt is assembled internally by chat(). Exposed so a test can assert the fully
// substituted prompt is intact without reaching into module internals.
module.exports = { chat, classifyQuery, selectModel, summarizeTopic, analyzePageStructure, buildSystemPrompt, getRawPrompt };
