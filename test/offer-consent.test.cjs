'use strict';
/**
 * offer-consent.test.cjs — regression for the "yes → I'm listening" incident
 * (comms-graph.log 2026-12-05T00:44–00:45):
 *
 *   An assistant answer ended with an offer ("Would you like me to walk you
 *   through that…?"). History renderers kept only the first 200 chars of the
 *   turn — the offer was cut → OFFER_RE missed → the bare-"yes" consent fell
 *   to force_prompt → general_quick answered with no offer in context:
 *   "I'm listening — what would you like help with?"
 *
 *   Fix under test:
 *   - deriveOfferText persists the pending offer at write time (offerText)
 *   - _clipTurn keeps head+tail so the trailing offer survives legacy rows
 *   - classify splits consent by offer shape: ANSWER offers stay in
 *     general_quick (the quick lane continues the conversation); ACTION
 *     offers keep the handoff path.
 *
 * Run: node comms-graph/test/offer-consent.test.cjs
 */

const os = require('os');
const path = require('path');
process.env.TASK_JOURNAL_PATH = path.join(os.tmpdir(), `journal-offer-${process.pid}.json`);
process.env.PORT = '0';
process.env.COMMS_NO_HISTORY = '1';
process.env.COMMS_NO_LISTEN = '1';

// Mock the remote classify leg before any module binds it — the consent
// guards return before the LLM path, but a miss must not hit the network.
const llmPath = require.resolve('../src/llm-providers.cjs');
require(llmPath);
require.cache[llmPath].exports = {
  ...require.cache[llmPath].exports,
  ask: async () => ({ text: '1', provider: 'mock' }),
};

const { deriveOfferText, OFFER_RE } = require('../../shared/text-patterns.cjs');
const { classify } = require('../src/classify.cjs');
const srv = require('../src/server.cjs');

let passed = 0, failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log(`  PASS: ${name}`); }
  else { failed++; console.error(`  FAIL: ${name}${extra ? ' — ' + extra : ''}`); }
}

// The incident turn verbatim (502 chars — offer sits past the old 200 cut).
const AFP_ANSWER =
  "AFP is Apple's file-sharing protocol — that path tells your Mac to connect to a shared folder on another computer over your network. `server` is the computer's name or IP address, and `sharename` is the specific shared folder you want to access.\n\n" +
  "If you're migrating to a new Mac, you likely want to use **Migration Assistant** instead — it's built for this exact job and handles everything automatically. Would you like me to walk you through that, or do you need help setting up the file server path?";

(async () => {
  console.log('\noffer-consent / history-tail tests');

  // ── deriveOfferText ──────────────────────────────────────────────────
  check('deriveOfferText extracts the trailing offer from a long answer',
    /walk you through that.*file server path/i.test(deriveOfferText(AFP_ANSWER)),
    deriveOfferText(AFP_ANSWER));
  check('deriveOfferText → "" when nothing is pending',
    deriveOfferText('Setup failed at step 3. The log shows permission denied.') === '');
  check('deriveOfferText catches a bare trailing question',
    deriveOfferText('Done. Anything else you want changed?') !== '');
  check('deriveOfferText handles multi-line input',
    /retry/i.test(deriveOfferText('Line one.\n\nLine two.\n\nDo you want me to retry?')));

  // ── _clipTurn ────────────────────────────────────────────────────────
  check('_clipTurn keeps the trailing offer inside the cap',
    OFFER_RE.test(srv._clipTurn(AFP_ANSWER)) && srv._clipTurn(AFP_ANSWER).length <= 210,
    srv._clipTurn(AFP_ANSWER));
  check('_clipTurn renders a single line (newlines collapsed)',
    !/\n/.test(srv._clipTurn(AFP_ANSWER)));
  check('_clipTurn leaves short turns alone',
    srv._clipTurn('short reply') === 'short reply');

  // ── _addTurn / _formatContext: canonical offer line renders ──────────
  srv._addTurn('What does afp://server/sharename for the mac mean?', AFP_ANSWER, 'general_quick');
  const ctx = srv._formatContext();
  check('formatted context carries the canonical Assistant offer line',
    /Assistant offer: "[^"]*walk you through/i.test(ctx), ctx.slice(-400));
  check('formatted Assistant line stays single-line after clipping',
    ctx.split('\n').filter(l => l.startsWith('Assistant:')).length === 1, ctx);

  // ── Incident repro: "yes" to an ANSWER offer → general_quick ─────────
  {
    const r = await classify('yes', ctx, { openPlan: null });
    check('consent to answer-shaped offer → general_quick (offer_consent_answer)',
      r.intent === 1 && r.source === 'offer_consent_answer',
      `intent=${r.intent} source=${r.source}`);
  }

  // ── ACTION offer keeps the handoff path ──────────────────────────────
  srv._addTurn(
    'my mac is asking for afp://server/sharename to migrate',
    'I can configure the file-sharing path for you. Would you like me to set it up for you?',
    'general_quick');
  {
    const r = await classify('yes', srv._formatContext(), { openPlan: null });
    check('consent to action-shaped offer → handoff (offer_consent_guard)',
      r.intent === 0 && r.source === 'offer_consent_guard',
      `intent=${r.intent} source=${r.source}`);
  }

  // ── Legacy fallback: no offerText field — clipped tail still reaches ─
  // _clipTurn keeps head+tail so pre-offerText rows still expose the offer.
  {
    const legacyCtx = 'User: what is afp\nAssistant: ' + srv._clipTurn(AFP_ANSWER);
    const r = await classify('yes', legacyCtx, { openPlan: null });
    check('legacy row (no offerText) → clipped tail still reaches the guard',
      r.intent === 1 && r.source === 'offer_consent_answer',
      `intent=${r.intent} source=${r.source}`);
  }

  // ── No history → bare "yes" classifies normally (no guard) ───────────
  {
    const r = await classify('yes', null, { openPlan: null });
    check('bare "yes" with no history does not hit the consent guard',
      r.source !== 'offer_consent_guard' && r.source !== 'offer_consent_answer',
      `source=${r.source}`);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
