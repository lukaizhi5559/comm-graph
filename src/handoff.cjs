'use strict';

/**
 * handoff.cjs — Async stategraph handoff with per-agent locking
 *
 * When the intent classifier returns 0 (handoff), this module:
 *   1. Resolves the target agentId from the prompt (if determinable)
 *   2. Checks the agent lock — acquire or park
 *   3. If acquired: notifies main.js to spawn a concurrent stategraph run
 *   4. Returns a handoff phrase (generated through the personality layer)
 *
 * The actual stategraph execution happens in main.js/handoffRunner.js.
 * This module just coordinates the lock + task journal + notification.
 */

const http = require('http');
const logger = require('./logger.cjs');
const { createTask, updateTask, getTask } = require('./taskJournal.cjs');
const { RUN_LOCK_KEY, tryAcquire, release, isLocked, getWaitingCount } = require('./agentLock.cjs');

const THINKDROP_MAIN_PORT = parseInt(process.env.THINKDROP_MAIN_PORT || '3010', 10);

// ── Agent detection from prompt ────────────────────────────────────────────────
// Lightweight regex to guess the target agent from the English prompt.
// This is a hint — the main stategraph's resolveAgent node does the real resolution.
const AGENT_PATTERNS = [
  { agentId: 'chatgpt.agent',   pattern: /\b(chatgpt|chat\s*gpt|openai)\b/i },
  { agentId: 'claude.agent',     pattern: /\b(claude|anthropic)\b/i },
  { agentId: 'perplexity.agent', pattern: /\b(perplexity)\b/i },
  { agentId: 'grok.agent',       pattern: /\b(grok|x\.ai)\b/i },
  { agentId: 'gmail.agent',      pattern: /\b(gmail|google\s*mail)\b/i },
  { agentId: 'youtube.agent',    pattern: /\b(youtube|yt)\b/i },
  { agentId: 'amazon.agent',     pattern: /\b(amazon)\b/i },
  { agentId: 'twitter.agent',    pattern: /\b(twitter|x\.com|tweet)\b/i },
  { agentId: 'reddit.agent',     pattern: /\b(reddit)\b/i },
  { agentId: 'github.agent',     pattern: /\b(github|git\s*hub)\b/i },
  { agentId: 'notion.agent',     pattern: /\b(notion)\b/i },
  { agentId: 'slack.agent',      pattern: /\b(slack)\b/i },
  { agentId: 'spotify.agent',    pattern: /\b(spotify)\b/i },
  { agentId: 'netflix.agent',    pattern: /\b(netflix)\b/i },
];

/**
 * Try to detect the target agent from the prompt text.
 * Returns the first matching agentId, or null if no match.
 * @param {string} englishPrompt
 * @returns {string|null}
 */
function detectAgent(englishPrompt) {
  // Agent hints come from the USER'S words only — attachment blobs and bare
  // email addresses are content, not intent (observed: a highlighted
  // "…@gmail.com" inside a resume dispatched the analysis to gmail.agent).
  const { _stripTags } = require('../../shared/decision-state.cjs');
  const clean = _stripTags(englishPrompt).replace(/\S+@\S+/g, ' ');
  for (const { agentId, pattern } of AGENT_PATTERNS) {
    if (!pattern.test(clean)) continue;
    // Only pin agents the registry actually serves — retired browser
    // descriptors (spotify, youtube, …) are service hints for the universal
    // screen lane, and pinning a phantom id creates a dead lane + blocks
    // plan readiness on a registration that can never exist.
    try {
      const svcMap = require('../../shared/service-map.cjs');
      if (!svcMap.isServiceAgent(agentId)) return null;
    } catch (_) { return null; }
    return agentId;
  }
  return null;
}

/**
 * Notify main.js to spawn a concurrent stategraph run for a task.
 * POSTs to main.js /comms.handoff endpoint.
 *
 * @param {string} taskId
 * @param {string} englishPrompt
 * @param {string} agentId
 * @param {string} source  - 'voice' or 'text'
 * @param {string|null} originalPrompt - non-English original (for display)
 * @param {string|null} [guessedIntent] - comms-graph regex guess (for early sound/UX)
 * @param {string|null} [sessionId] - Conversation session this task belongs to
 * @param {object|null} [thoughtContext] - Proactive card being replied to { id, text, tag }
 * @returns {Promise<boolean>} true if notification was sent
 */
function _notifyMain(taskId, englishPrompt, agentId, source, originalPrompt, guessedIntent, sessionId = null, userApproved = false, thoughtContext = null, planMeta = null, detectedLanguage = null, capabilityReason = null, routeDecision = null, compiledPlan = null) {
  return new Promise((resolve) => {
    const body = JSON.stringify({
      taskId,
      prompt: englishPrompt,
      agentId,
      source,
      originalPrompt: originalPrompt || englishPrompt,
      detectedLanguage: detectedLanguage || null,
      guessedIntent: guessedIntent !== undefined ? guessedIntent : null,
      sessionId: sessionId || null,
      userApproved: userApproved === true,
      thoughtContext: thoughtContext || null,
      // Compiler-hoist payload — typed steps comms-graph compiled for this
      // task. stategraph's _skillPlan fast-path executes them verbatim.
      ...(Array.isArray(compiledPlan) && compiledPlan.length ? { compiledPlan } : {}),
      // A compiled task may still hit no_skill_coverage at runtime — grant the
      // coverage gate's planner-escalation permission up front.
      ...(Array.isArray(compiledPlan) && compiledPlan.length ? { allowPlannerFallback: true } : {}),
      ...(capabilityReason ? { capabilityReason } : {}),
      // RouteDecision envelope — the single upstream classification;
      // resolveReferencesV2 consumes it instead of re-classifying.
      ...(routeDecision ? { routeDecision } : {}),
      ...(planMeta && planMeta.planId ? { planId: planMeta.planId } : {}),
      ...(planMeta && planMeta.planTaskNum ? { planTaskNum: planMeta.planTaskNum } : {}),
      ...(planMeta && planMeta.planTask ? { planTask: true } : {}),
      ...(planMeta && planMeta.preflightAuthBypass?.length ? { preflightAuthBypass: planMeta.preflightAuthBypass } : {}),
      ...(planMeta && Array.isArray(planMeta.deterministicPlan) && planMeta.deterministicPlan.length
        ? { deterministicPlan: planMeta.deterministicPlan } : {}),
      ...(planMeta && Array.isArray(planMeta.priorResults) && planMeta.priorResults.length
        ? { priorResults: planMeta.priorResults } : {}),
      ...(planMeta && planMeta.allowPlannerFallback ? { allowPlannerFallback: true } : {}),
      // Loop-back re-dispatch — not a fresh user turn; main suppresses the
      // feed's user-bubble echo for the replayed prompt.
      ...(planMeta && planMeta.loopBack ? { loopBack: true } : {}),
      ...(planMeta && Array.isArray(planMeta.refs) && planMeta.refs.length
        ? { refs: planMeta.refs } : {}),
    });
    const req = http.request({
      hostname: '127.0.0.1',
      port: THINKDROP_MAIN_PORT,
      path: '/comms.handoff',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 5000,
    }, (res) => {
      res.on('data', () => {});
      res.on('end', () => resolve(res.statusCode === 200));
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.write(body);
    req.end();
  });
}

// ── Compiler hoist ────────────────────────────────────────────────────────────
// comms-graph is the compile layer; stategraph is the runtime. A task-lane
// prompt that arrives without a plan gets compiled HERE — one bounded
// step-generation call — so the stategraph run takes the _skillPlan fast-path
// (parseIntent passthrough → planSkills decode → execute) instead of paying
// for the internal decompose→gather→planSkills pipeline. A failed or
// low-quality compile degrades to a plain handoff — stategraph's internal
// pipeline remains the fallback, unchanged.

// Build the context block the bare prompt can't carry — a follow-up like
// "next chapter 7" only resolves against earlier turns. convHistory (session
// turns fetched for classification) is the richest channel; recent task
// journal entries cover sessions with no fetched history.
// ── live tabs ──────────────────────────────────────────────────────────────
// The stepgen can't see the user's browser — a compiled "watch this video"
// step used to emit video.agent with NO videoUrl, fail, and fall into the
// terminal recovery lane. Feed it the extension's bound sessions (playing
// flags included) instead; _bakeVideoArgs then pins live-video steps to a
// real tab. Resolution is skill-driven: it fires on video.agent step
// identity + missing args, never on prompt text.
const _COMMAND_PORT = parseInt(process.env.COMMAND_SERVICE_PORT || '3007', 10);

async function _extSessions(timeoutMs = 2000) {
  return new Promise((resolve) => {
    try {
      const req = require('http').get(
        { hostname: '127.0.0.1', port: _COMMAND_PORT, path: '/ext.sessions', timeout: timeoutMs },
        (res) => {
          let data = '';
          res.on('data', c => { data += c; });
          res.on('end', () => {
            try {
              const parsed = JSON.parse(data);
              const list = parsed?.sessions || parsed?.data?.sessions || parsed;
              resolve(Array.isArray(list) ? list : []);
            } catch (_) { resolve([]); }
          });
        }
      );
      req.on('error', () => resolve([]));
      req.on('timeout', () => { req.destroy(); resolve([]); });
    } catch (_) { resolve([]); }
  });
}

// Hosts/picking live in shared/live-tabs.cjs — same binding order as the
// stategraph runtime guard so compile-time and runtime resolution agree.
const _lt = require('../../shared/live-tabs.cjs');
const _liveTabsContext = _lt.liveTabsContext;

/**
 * video.agent arg bake — for live-watch actions missing a URL, resolve the
 * tab the user means NOW (compile time) from extension session/media state.
 * Runs after _bakeUrlFirstArgs, before the strict gate.
 *   watch_video / watch_from_page → bake videoUrl (extraction then runs on a
 *     background tab — the user's page is never navigated).
 *   watch_live → bake sessionId + videoUrl so playback binds the resolved tab.
 * Discovery (find_and_watch / query steps) never binds a live tab — a "find
 * me a video" request must not hijack whatever happens to be open.
 */
function _bakeVideoArgs(steps, sessions) {
  if (!Array.isArray(steps) || !steps.length) return steps;
  for (const s of steps) {
    if (!_lt.wantsLiveTab(s)) continue;   // discovery steps never bind a live tab
    // A bg/extraction session is never a valid live target — a planner that
    // emitted one (e.g. sessionId:'ext:bg:video_extract') must be corrected:
    // strip it so pickVideoTab re-resolves a real tab instead of the step
    // dying on 'no <video> element on ext:bg:video_extract'.
    if (_lt.isBackgroundSession(s.args && s.args.sessionId)) {
      delete s.args.sessionId;
      logger.info(`[Handoff] video.agent bake — stripped bg sessionId from ${(s.args && s.args.action) || 'watch_video'}`);
    }
    const tab = (sessions && sessions.length) ? _lt.pickVideoTab(sessions) : null;
    if (!tab) continue;
    const args = s.args || {};
    const action = args.action || 'watch_video';
    const next = { ...args };
    if (tab.url) next.videoUrl = tab.url;
    next.sessionId = tab.sessionId;
    if (action === 'watch_live') next.liveTab = true;
    s.args = next;
    logger.info(`[Handoff] video.agent bake — ${action} bound to ${tab.sessionId} (${tab.url || 'no url'})`);
  }
  return steps;
}

function _compileContextBlock(conversationContext, sessionId, liveTabsBlock) {
  const parts = [];
  if (liveTabsBlock) parts.push(liveTabsBlock);
  if (conversationContext) {
    parts.push(String(conversationContext).slice(0, 1200));
  } else {
    try {
      const { getRecentTasks } = require('./taskJournal.cjs');
      const recent = getRecentTasks(8);
      const sameSession = sessionId ? recent.filter(t => t.sessionId === sessionId) : [];
      const pool = (sameSession.length ? sameSession : recent).slice(0, 6);
      const lines = pool
        .map(t => `- [${t.status}] "${String(t.prompt || '').replace(/\s+/g, ' ').slice(0, 120)}" → ${String(t.result || '(no result)').replace(/\s+/g, ' ').slice(0, 280)}`)
        .filter(l => l.length > 12);
      if (lines.length) parts.push(lines.join('\n'));
    } catch (_) {}
  }
  return parts.join('\n').slice(0, 1800) || null;
}

// ── url-first arg bake ─────────────────────────────────────────────────────
// A url.first.agent step should carry args.url resolved at COMPILE time — the
// query belongs to this task and is known now. Without it, the runtime
// resolution chain (intent-templates → caches → LLM) can serve empty/stale
// URLs (observed: "goto the latest AI video" → youtube.com/results?search_query=
// — an EMPTY query nav'd to a no-results page and burned the recovery loop).
// What we bake: service→host via the site-search template table + query via
// the service-gated extractor → deterministic template fill. Anything we
// can't derive stays for the runtime chain — the bake never guesses.
async function _bakeUrlFirstArgs(steps, taskText) {
  if (!Array.isArray(steps) || !steps.length) return steps;
  let ss = null, dr = null;
  try { ss = require('../../mcp-services/command-service/src/skill-helpers/site-search.cjs'); } catch (_) {}
  try { dr = require('../../mcp-services/command-service/src/skill-helpers/destination-resolver.cjs'); } catch (_) {}
  if (!ss) return steps;

  const _validUrl = (u) => {
    if (!u || typeof u !== 'string' || u.includes('{')) return false;
    if (!/^https?:/i.test(u)) return false;
    try { if (dr?._hasEmptySearchParam?.(u)) return false; } catch (_) {}
    return true;
  };

  const tmplHosts = Object.keys(ss.SITE_SEARCH_URL_TEMPLATES || {});
  const _hostStem = (h) => String(h || '').replace(/^www\./, '').split('.')[0];
  let baked = 0;

  for (const s of steps) {
    if (!s || s.skill !== 'url.first.agent') continue;
    const args = s.args || {};
    const emitted = typeof args.url === 'string' && args.url.trim() ? args.url.trim() : null;
    if (emitted && _validUrl(emitted)) continue;

    // service → host: explicit args.service, the step's agentId stem, or a
    // template-table host stem mentioned in the task text.
    const svcKey = String(args.service || s.agentId || '').replace(/\.agent$/, '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const taskLc = String(taskText || '').toLowerCase();
    const host = tmplHosts.find(h => _hostStem(h) === svcKey)
      || tmplHosts.find(h => taskLc.includes(_hostStem(h)))
      || null;

    // Query extraction — same service-gated path the runtime uses.
    const q = ss.extractServiceSearchTerm(taskText, [svcKey, host ? _hostStem(host) : ''].filter(Boolean));
    let url = null;
    if (q && host) {
      try { url = await ss.buildSiteSearchUrl(host, q); } catch (_) { url = null; }
      // "latest/newest/recent" — YouTube sort-by-upload-date (learned-rule
      // shape made deterministic; service-specific params live here, not in
      // the generic template).
      if (url && host === 'youtube.com' && /\b(latest|newest|recent|new)\b/i.test(taskText || '')) {
        url += '&sp=CAISBAgBEAE%3D';
      }
    }

    if (url && _validUrl(url)) {
      s.args = { ...args, url, ...(svcKey && !args.service ? { service: svcKey } : {}) };
      baked++;
    } else if (emitted) {
      // Invalid emitted URL and rebake couldn't fix — strip so the runtime
      // resolution chain runs rather than navigating a dead URL.
      const { url: _drop, ...rest } = args;
      s.args = rest;
    }
  }
  if (baked) logger.info(`[Handoff] url.first bake — resolved ${baked} destination URL(s) at compile`);
  return steps;
}

// The RouteDecision envelope is authoritative — a verdict naming a non-skill
// lane (memory_retrieve, web_search, general_knowledge, screen intents,
// clarify/decline resolutions) belongs to stategraph nodes that the _skillPlan
// fast-path bypasses entirely. Compiling executable steps here would preempt
// every guard that reads these fields (observed: envelope said
// memory_retrieve — hoist still compiled "shell.run browser history" →
// decompose skipped → "None found" on an answerable recall question).
// command_automate or null suggestedIntent keeps the compile (unchanged path).
const { skillEnvelope: _skillEnvelope } = require('../../shared/route-envelope.cjs');

async function _compileTaskSteps(prompt, agentId, { conversationContext = null, sessionId = null, routeDecision = null, contextBodies = null } = {}) {
  // ── UI-goal + plan-rules emit (runs BEFORE the skill-envelope gate) ──────
  // nonSkillEnvelope flags (isImageAnalysis, isScreenFollowUp…) veto the
  // whole compile — but an attachment-fed ACTION is still task-shaped, and
  // the emit rows discriminate action-vs-query on facts, not the envelope
  // (observed: "[File: shot.png] add songs to Spotify" → isImageAnalysis
  // veto → needs_plan detour → planning grill typed chords into Calendar).
  // An interactive-UI task belongs on ONE screen.task.agent step carrying
  // the FULL prompt — the service_task template routes the same goal to the
  // retired dom.act lane (observed: spotify playlist → url.first → dom.act).
  const _envInteractive = String(routeDecision?.webAccessMode || '') === 'interactive';
  const _envActions = Array.isArray(routeDecision?.interactiveActions) && routeDecision.interactiveActions.length > 0;
  let _interactiveUi =
    /command_automate|app_automation|browser/.test(String(routeDecision?.taskType || ''))
    && (_envInteractive || _envActions);
  // Unverified interactive claim — 'interactive' with ZERO actions means the
  // classifier asserted a browser session on no evidence. A dispatch-baked
  // screen.task.agent plan bypasses every in-graph correction (observed:
  // "look online…handshake test" → interactive+[] → ~4-min UI takeover).
  // Same binary verdict the envelope producer + graph now run; keep on error.
  if (_interactiveUi && _envInteractive && !_envActions) {
    try {
      const { confirmWebAccessMode } = require('../../stategraph-module/src/utils/webAccessConfirm.js');
      const { askDecision } = require('./decision.cjs');
      const { _llmBackend } = require('./route-decision.cjs');
      const _v = await confirmWebAccessMode({
        userMessage: prompt, llmBackend: _llmBackend || null, logger,
        askDecision: typeof askDecision === 'function' ? askDecision : null,
        extSessions: await _extSessions().catch(() => []),
        site: 'handoff.compileUi',
      });
      if (_v === 0) {
        logger.info(`[Handoff] unverified interactive claim (interactive+[]) → downgrading UI evidence: "${String(prompt).slice(0, 70)}"`);
        _interactiveUi = false;
        // Mutate the envelope too — a cleared flag alone re-derives
        // 'interactive' downstream (envUi reads routeDecision; observed:
        // "research george washington…write a doc" → downgrade →
        // computePlanFacts saw interactive+[] anyway → single_screen_goal
        // still emitted). The serialized handoff envelope and the
        // nonSkillEnvelope check consume the same object.
        if (routeDecision && typeof routeDecision === 'object') {
          routeDecision.webAccessMode = 'public_read';
          routeDecision.interactiveActions = [];
        }
      }
    } catch (_) { /* fail-safe — keep the claim */ }
  }
  // Lexical UI evidence — interactive verb + named service (registered
  // agent, retired browser descriptor, or a hostname/service-map hit).
  // Matchers read turn-facts' userText, never the raw prompt (blob-safe).
  const _lexicalUi = (() => {
    let p = String(prompt || '');
    try { p = require('../../shared/turn-facts.cjs').computeTurnFacts({ rawText: p }).userText || p; } catch (_) {}
    const hasVerb = /\b(make|create|add|play|open|click|type|write|draft|send|post|search|rename|delete|remove|upload|download|schedule|book|order|buy|reply|compose|fill|submit|follow|like|share|save|queue|shuffle|skip|pause|resume|mute|join|leave|accept|decline|sign|enable|disable|rename|edit|insert|select|scroll|drag|drop|hover|expand|collapse|capture|print|export|import|sync|install|launch|quit|organize|sort|filter|merge|split|highlight|format|translate|transcribe|summarize|record|listen|watch)\b/i.test(p);
    if (!hasVerb) return false;
    for (const { pattern } of AGENT_PATTERNS) { if (pattern.test(p)) return true; }
    try {
      const svcMap = require('../../shared/service-map.cjs');
      const m = p.match(/\b([a-z0-9-]+\.(?:com|net|org|io|ai|app|dev|co|fm|tv|me))\b/i);
      if (m && svcMap.serviceForUrl(`https://${m[1]}`)) return true;
    } catch (_) {}
    return false;
  })();
  // Classifier-abstain fallback — an 'ambiguous'/empty taskType with an
  // affirmative lane still carries structural evidence. Without this, a
  // classifier miss skips compile → stepgen shreds the goal →
  // no_skill_coverage → the task detours through the planning lane
  // (observed: "make a playlist … on spotify" parked on a plan card).
  const _tt = String(routeDecision?.taskType || '');
  const _uiFallback = !_interactiveUi && (!_tt || /^(ambiguous|app_automation|command_automate)$/.test(_tt))
    && _lexicalUi;
  let _uiPrompt = null;
  try {
    const { computePlanFacts, applyEmitRules, applyRepairRules } = require('../../shared/plan-rules.cjs');
    let _facts = computePlanFacts({ message: prompt, routeDecision, interactiveUi: _interactiveUi || _uiFallback || null });
    // Attachment-fed action under a vetoed envelope — facts.interactiveUi
    // falls back to lexical evidence (verb + named target) when the
    // envelope abstains; a pure "describe this image" query emits nothing.
    if (_facts.interactiveUi) {
      // Pre-emit enhancement — emitted plans never reach the stategraph's
      // enhancePrompt node (prebuilt-plan skip), but the spec is exactly
      // what screen.task needs: terse prompts get SURFACE/MECHANISM/
      // TERMINATION slots before the emit sees them. Same node, same log —
      // the gate flips from skipped:prebuilt-plan to enhanced here.
      try {
        const enhancePrompt = require('../../stategraph-module/src/nodes/enhancePrompt.js');
        const { _llmBackend } = require('./route-decision.cjs');
        const _enh = await enhancePrompt({ message: prompt, resolvedMessage: prompt,
          _taskClassification: routeDecision || {}, llmBackend: _llmBackend,
          sessionId, logger });
        if (_enh?.resolvedMessage && _enh.resolvedMessage !== prompt) {
          const _origPrompt = prompt;
          prompt = _enh.resolvedMessage;
          // Lane evidence reads the USER'S words — the enhancement rewrites
          // multi-lane asks into a single-screen spec ("In the Google Search
          // results page, identify relevant information…"), which destroys
          // the clause ordering multi_lane_compose matches (observed:
          // "research george washington…write a doc" → enhanced spec →
          // research.re only matched inside the compose clause → declined →
          // single_screen_goal emitted a UI takeover instead).
          _facts = computePlanFacts({ message: prompt, routeDecision, interactiveUi: true, matchText: _origPrompt });
        }
      } catch (_enhErr) {
        logger.info(`[Handoff] pre-emit enhance skipped — ${_enhErr.message}`);
      }
      // Open-vs-navigate is a judgment, not a regex — 'my open sheet'
      // claims the surface exists; only a verdict suppresses URL-first.
      if (_facts.openDocLex) {
        try {
          const { confirmJudgment } = require('./decision.cjs');
          _facts.openDoc = await confirmJudgment({
            site: 'emit.open_doc',
            question: 'Is the user referring to a document or surface that is already open on screen, rather than asking to open or navigate to one?',
            state: String(_facts.userText || '').slice(0, 600),
          });
        } catch (_) { _facts.openDoc = null; }
      }
      const _emit = applyEmitRules(_facts);
      if (_emit) {
        logger.info(`[Handoff] plan-rule ${_emit.ruleId} → ${_emit.steps.length} step(s)${_facts.emitEvidence ? ` [${_facts.emitEvidence}]` : ''}${_uiFallback && !_interactiveUi ? ' [classifier-abstain fallback]' : ''}`);
        return _emit.steps;
      }
      _uiPrompt = applyRepairRules(_facts, { steps: [{ skill: 'screen.task.agent', args: { prompt: String(prompt || '').trim() } }] }).steps[0].args.prompt;
    } else if (_facts.hasAttachments) {
      // Non-interactive ask about an attachment ("compare these models" +
      // screenshot) — the materialize emit answers from extracted content.
      // No enhance: a question isn't a UI spec, and rewriting it could
      // shred the referent (enhanced specs describe screens, not asks).
      const _emit = applyEmitRules(_facts);
      if (_emit) {
        logger.info(`[Handoff] plan-rule ${_emit.ruleId} → ${_emit.steps.length} step(s) [attachment-ask]`);
        return _emit.steps;
      }
    }
  } catch (_ruleErr) {
    logger.info(`[Handoff] plan-rules emit skipped — ${_ruleErr.message}`);
  }
  if (!_skillEnvelope(routeDecision)) {
    logger.info(`[Handoff] compile skipped — no affirmative task signal (taskType=${routeDecision?.taskType || 'null'} suggestedIntent=${routeDecision?.suggestedIntent || 'null'})`);
    return null;
  }
  try {
    if (_uiPrompt) {
      logger.info(`[Handoff] deterministic UI compile → single screen.task step (${_uiPrompt.slice(0, 60)})${_uiFallback && !_interactiveUi ? ' [classifier-abstain fallback]' : ''}`);
      return [{ skill: 'screen.task.agent', args: { prompt: _uiPrompt }, description: `Drive the UI: ${_uiPrompt.slice(0, 70)}` }];
    }

    // Deterministic templates before the LLM stepgen — a force-classified
    // plan (page_nav_scan, reply_draft, url_open…) is verbatim-validated and
    // needs no generation. Without this the stepgen re-invents steps for
    // shapes the catalog already covers (observed: "give me a response to the
    // message" compiled into "Find and open the conversation" → url.first
    // browser driving; the RouteDecision envelope carries the same tc fields
    // the template classifier reads). Runs AFTER the UI-goal return — an
    // interactive-UI task belongs on screen.task, never dom.act.
    try {
      const { forceClassifyLocalPlan } = require('../../stategraph-module/src/utils/localPlanTemplates.js');
      const { _llmBackend } = require('./route-decision.cjs');
      const hit = await forceClassifyLocalPlan(prompt, routeDecision || null, _llmBackend || null, logger);
      if (hit && Array.isArray(hit.skillPlan) && hit.skillPlan.length) {
        logger.info(`[Handoff] deterministic template ${hit.template} → ${hit.skillPlan.length} compiled step(s)`);
        return hit.skillPlan;
      }
    } catch (_detErr) {
      logger.info(`[Handoff] deterministic compile skipped — ${_detErr.message}`);
    }

    const { _generateTaskSteps } = require('./nodes/planning.cjs');
    const { normalizeTaskStepsAsync, agentFamilyMismatch } = require('../../shared/plan-steps.cjs');
    const { validatePlanSteps } = require('../../shared/skill-contracts.cjs');
    const _sessions = await _extSessions().catch(() => []);
    const steps = await _generateTaskSteps({
      num: 1,
      prompt,
      title: prompt,
      agents: agentId ? [agentId] : [],
      doneWhen: '',
      context: _compileContextBlock(conversationContext, sessionId, _liveTabsContext(_sessions)),
      contextBodies,
    }, null, _sessions);
    if (!Array.isArray(steps) || !steps.length) return null;
    const normalized = await normalizeTaskStepsAsync({ steps, agents: agentId ? [agentId] : [] }, { extSessions: _sessions }).catch(() => null);
    const out = (normalized && Array.isArray(normalized.steps) && normalized.steps.length) ? normalized.steps : steps;
    // Degenerate floor — a compile whose entire plan is `synthesize` decided
    // nothing; the internal pipeline reads richer context than we injected.
    if (!out.some(s => s && s.skill && s.skill !== 'synthesize')) {
      logger.info('[Handoff] compile rejected — synthesize-only plan (no work steps)');
      return null;
    }
    const mismatch = agentFamilyMismatch(out);
    if (mismatch) {
      logger.info('[Handoff] compile rejected — ' + mismatch);
      return null;
    }
    // url-first bake — args.url resolved at compile time so the runtime
    // executes the destination, not a resolution chain. Runs before the
    // strict gate so baked args are contract-checked too. Extraction runs on
    // facts.userText — raw prompt may carry [File:]/[Folder:] attachment blobs
    // that would leak into the captured query (AGENTS.md: never match blobs).
    const { computeTurnFacts } = require('../../shared/turn-facts.cjs');
    const _factsText = computeTurnFacts({ rawText: prompt }).userText || prompt;
    const baked = await _bakeUrlFirstArgs(out, _factsText).catch(() => out);
    _bakeVideoArgs(baked || out, _sessions);
    // Strict gate — wildcard steps (shell.run goal-mode, cli.agent task-mode)
    // re-plan at replay; a deterministic runtime has nothing to execute. The
    // internal pipeline has the context to compile these properly instead.
    const v = validatePlanSteps(baked || out, { strict: true });
    if (!v.ok) {
      logger.info(`[Handoff] compile rejected — ${v.violations.length} contract violation(s): ${v.violations.slice(0, 3).map(x => `step${x.step}:${x.field}:${x.msg}`).join('; ')}`);
      return null;
    }
    // Filesystem grounding — verify → repair → reject. A compiled plan that
    // references paths which don't exist on this machine is a guaranteed
    // recovery-loop burn (observed: /Users/luca/dev/… hallucination; every cd
    // failed and each failure cost a cli.agent loop). Journal/mdfind may fix
    // a single unambiguous candidate; anything still missing rejects the
    // compile so the internal pipeline resolves real paths at runtime.
    const { missingInputPaths, repairMissingPaths, journalRecord, collectMustExistPaths } = require('../../shared/path-context.cjs');
    const final = baked || out;
    const _missing = missingInputPaths(final);
    if (_missing.length) {
      const _rep = repairMissingPaths(final, _missing);
      for (const r of _rep.repairs) {
        logger.info(`[Handoff] compile path repair — step ${r.stepIndex + 1}: ${r.from} → ${r.to}`);
      }
      if (_rep.stillMissing.length) {
        logger.info(`[Handoff] compile rejected — missing path(s): ${_rep.stillMissing.map(m => `step${m.stepIndex + 1}:${m.path}`).join(', ')}`);
        return null;
      }
    }
    journalRecord(collectMustExistPaths(final).map(x => x.path));
    return final;
  } catch (e) {
    logger.info(`[Handoff] compile skipped — ${e.message}`);
    return null;
  }
}

/**
 * Lock key for a dispatch: user-facing work (text/voice prompts AND plan
 * tasks) shares the single __run__ lane — one interactive run at a time,
 * FIFO. Background thought dispatches keep per-agent locking so the Brain
 * can run while the user works.
 */
function _lockKeyFor(source, planTask, agentId) {
  const isThought = source === 'proactive' && !planTask;
  return isThought ? agentId : RUN_LOCK_KEY;
}

/**
 * Notify main.js for a task that just (re)gained its locks. Re-checks the
 * task's service agent for non-thought tasks — a thought may hold it, in
 * which case the task parks on the agent queue while KEEPING the run lane
 * (lock ordering __run__ → agent is consistent; no deadlock).
 */
function _resumeNotify(nextTaskId) {
  const task = getTask(nextTaskId);
  if (!task || task.status === 'cancelled') return;
  const isThought = task.source === 'proactive' && !(task.planMeta && task.planMeta.planTask);
  if (!isThought && task.agentId) {
    const r = tryAcquire(task.agentId, nextTaskId);
    if (!r.acquired) return; // parked on the agent queue — notified on agent release
  }
  const guessedIntent = require('./intentGuesser.cjs').guess(task.prompt).guessedIntent;
  _notifyMain(nextTaskId, task.prompt, task.agentId, task.source, task.originalPrompt || null, guessedIntent, task.sessionId, task.userApproved === true, task.thoughtContext || null, task.planMeta || null, task.detectedLanguage || null, null, task.routeDecision || null)
    .catch(() => {});
}

/**
 * Release every lock a task could hold (run lane + service agent) and resume
 * whatever was parked behind each.
 */
function _releaseTask(taskId, agentIdHint) {
  const task = getTask(taskId);
  const keys = new Set();
  // The interactive lane is always worth a release attempt — release()
  // no-ops for non-holders, and a journal-miss/null-agent task can ONLY be
  // holding __run__ anyway (unagented work takes no agent lock).
  keys.add(RUN_LOCK_KEY);
  if (task && task.lockKey) keys.add(task.lockKey);
  else if (task) keys.add(_lockKeyFor(task.source, task.planMeta && task.planMeta.planTask, task.agentId));
  else if (agentIdHint) keys.add(agentIdHint); // journal miss — caller's hint
  if (task && task.agentId) keys.add(task.agentId);
  for (const key of keys) {
    if (!key) continue;
    const nextTaskId = release(key, taskId);
    if (nextTaskId) _resumeNotify(nextTaskId);
  }
}

/**
 * Execute a handoff: create task, check lock, notify main.js.
 *
 * @param {Object} args
 * @param {string} args.englishPrompt  - English translation of user request
 * @param {string} args.source        - 'voice' or 'text'
 * @param {string|null} [args.originalPrompt] - Non-English original (for display)
 * @param {string|null} [args.guessedIntent] - comms-graph regex guess (forwarded to main.js)
 * @param {string|null} [args.sessionId] - Conversation session this prompt was routed into
 * @param {object|null} [args.thoughtContext] - Proactive card being replied to { id, text, tag }
 * @returns {Promise<{ taskId: string, agentId: string|null, parked: boolean, waitingBehind: string|null }>}
 */
async function execute({ englishPrompt, source, originalPrompt, detectedLanguage = null, guessedIntent, sessionId = null, userApproved = false, thoughtContext = null, planId = null, planTaskNum = null, planTask = false, preflightAuthBypass = null, agentId: pinnedAgentId = null, deterministicPlan = null, priorResults = null, refs = null, capabilityReason = null, routeDecision = null, allowPlannerFallback = false, conversationContext = null, contextBodies = null, loopBack = false }) {
  // Plan-dispatched tasks carry the task's canonical agentId so the lock key
  // is the shared session (google_*.agent → google.agent), not prompt text.
  const agentId = pinnedAgentId || detectAgent(englishPrompt);
  // allowPlannerFallback rides planMeta: a no_skill_coverage escalation the
  // user declines re-dispatches here with the flag so stategraph's coverage
  // gate lets the bounded planner run instead of looping back to planning.
  const planMeta = (planId || allowPlannerFallback || loopBack) ? { planId, planTaskNum, planTask, preflightAuthBypass, deterministicPlan, priorResults, refs, allowPlannerFallback, loopBack } : null;
  const isThought = source === 'proactive' && !planTask;
  const lockKey = _lockKeyFor(source, planTask, agentId);

  // Create task in journal
  const taskId = createTask({
    prompt: englishPrompt,
    agentId,
    intent: 'handoff',
    source,
    sessionId,
    userApproved,
    thoughtContext,
    planMeta,
    originalPrompt,
    detectedLanguage,
    routeDecision,
  });

  // Persist the lane so complete()/remove() release the right keys even if
  // the source/planMeta inference ever changes shape.
  updateTask(taskId, 'queued', { lockKey });

  // Try to acquire the lane lock (null for unagented thoughts → runs free)
  let acquired = true, waitingBehind = null;
  if (lockKey) {
    const r = tryAcquire(lockKey, taskId);
    acquired = r.acquired; waitingBehind = r.waitingBehind;
  }

  // An interactive task that owns the run lane still can't collide with a
  // thought holding its service agent — park on the agent queue while
  // HOLDING __run__ (everything behind simply waits its turn).
  if (acquired && !isThought && agentId) {
    const r = tryAcquire(agentId, taskId);
    if (!r.acquired) { acquired = false; waitingBehind = r.waitingBehind; }
  }

  if (acquired) {
    // Locks acquired — notify main.js to spawn stategraph run
    updateTask(taskId, 'queued');
    // Compiler hoist — task-lane dispatch only (no plan context already
    // attached). Proactive thoughts and plan tasks keep their existing lanes.
    // The RouteDecision envelope is authoritative: a non-skill verdict must
    // reach the stategraph pipeline, not a pre-compiled _skillPlan that would
    // bypass the guards which consume it.
    const _skillEnv = _skillEnvelope(routeDecision);
    let _compiled = null;
    if (!_skillEnv) {
      // The envelope declines query prompts — but an attachment-referenced
      // ask ("compare these models" + screenshot) still has an affirmative
      // answer path: materialize the attachment and answer from its content.
      // The emit consult inside _compileTaskSteps is unreachable here, so it
      // runs above the gate. Observed: a query-routed screenshot ask fell to
      // RetrieveMemory+answer, which saw only the "[File:]" chip and replied
      // it couldn't see the image.
      try {
        const { computePlanFacts, applyEmitRules } = require('../../shared/plan-rules.cjs');
        const _afacts = computePlanFacts({ message: englishPrompt, routeDecision, interactiveUi: null });
        if (_afacts.hasAttachments) {
          const _emit = applyEmitRules(_afacts);
          if (_emit) {
            logger.info(`[Handoff] plan-rule ${_emit.ruleId} → ${_emit.steps.length} step(s) [attachment-ask pre-gate]`);
            _compiled = _emit.steps;
          }
        }
      } catch (_emErr) {
        logger.info(`[Handoff] pre-gate emit consult skipped — ${_emErr.message}`);
      }
      if (!_compiled) {
        logger.info(`[Handoff] compile skipped — no affirmative task signal (taskType=${routeDecision?.taskType || 'null'} suggestedIntent=${routeDecision?.suggestedIntent || 'null'})`);
      }
    }
    const _canCompile = _skillEnv && !deterministicPlan && !planId && !planTask && !thoughtContext
      && !(Array.isArray(priorResults) && priorResults.length)
      && !(Array.isArray(refs) && refs.length);
    _compiled = _compiled || (_canCompile ? await _compileTaskSteps(englishPrompt, agentId, { conversationContext, sessionId, routeDecision, contextBodies }) : null);
    if (_compiled) {
      logger.info(`[Handoff] Compiled ${_compiled.length} steps at dispatch — task ${_compiled.map(s => s.skill).join(' → ').slice(0, 160)}`);
      // Persist the plan itself, not just the count — the re-notify sweep
      // re-sends the handoff after a missed notify, and without compiledPlan
      // the stategraph pays the full pipeline (observed: Quiet Hour task
      // re-notified → no compiled plan → no_skill_coverage → planning lane).
      updateTask(taskId, 'queued', { compiledSteps: _compiled.length, compiledPlan: _compiled });
    }
    const notified = await _notifyMain(taskId, englishPrompt, agentId, source, originalPrompt, guessedIntent, sessionId, userApproved, thoughtContext, planMeta, detectedLanguage, capabilityReason, routeDecision, _compiled);
    if (!notified) {
      logger.warn('[Handoff] Failed to notify main.js — task will be picked up on retry', { taskId });
    }
    logger.info('[Handoff] Dispatched', { taskId, agentId, source, lane: lockKey });
  } else {
    // Parked — waiting for the lane or its service agent
    logger.info('[Handoff] Parked — waiting for lock', {
      taskId, agentId, lane: lockKey, waitingBehind,
    });
  }

  return { taskId, agentId, parked: !acquired, waitingBehind };
}

/**
 * Release an agent lock when a task completes (called by main.js via /comms.release).
 *
 * @param {string} taskId
 * @param {string} agentId
 * @param {string} status  - 'done' | 'failed' | 'cancelled'
 * @param {string} [result]
 * @param {Array}  [items] - structured page cards extracted by web.crawl/browser.agent.
 *   Item shape: { title?, imageUrl?, url?, price?, snippet?, hostname?,
 *                mediaType?, videoUrl?, embedUrl?, posterUrl?, duration?,
 *                channel?, sourceUrl? }
 * @param {string|null} [sessionId] - Conversation session the run resolved into
 * @param {object|null} [artifacts] - Run artifacts { steps, savedFilePaths, drafts }
 *   persisted on the task so queue cards re-expand to real outputs after restart.
 */
function complete(taskId, agentId, status, result, items, sessionId = null, planFile = null, trace = null, artifacts = null) {
  updateTask(taskId, status, { result: result || null, items: items || null, sessionId, ...(planFile ? { planFile } : {}), ...(trace ? { trace } : {}), ...(artifacts ? { artifacts } : {}) });
  _releaseTask(taskId, agentId);
  logger.info('[Handoff] Completed', { taskId, agentId, status });
}

/**
 * Remove a task from the journal and release any held agent lock.
 * @param {string} taskId
 * @returns {boolean}
 */
function remove(taskId) {
  const task = getTask(taskId);
  if (!task) {
    // Journal entry already gone — the run lane may still name it holder
    // (e.g. a delete that skipped release). Safe: no-ops for non-holders.
    const nextTaskId = release(RUN_LOCK_KEY, taskId);
    if (nextTaskId) _resumeNotify(nextTaskId);
    return false;
  }
  // Release unless the task is terminal-and-already-released (done/failed —
  // complete() runs _releaseTask). 'cancelled' MUST release: /comms.cancel
  // marks status before remove() runs, so gating on active-only leaked the
  // run lane — every later task parked forever behind the dead holder.
  // _resumeNotify still skips a cancelled next-task, so releasing here can't
  // spawn siblings during a plan cancel.
  if (task.status !== 'done' && task.status !== 'failed') {
    _releaseTask(taskId, task.agentId);
  }
  const deleted = require('./taskJournal.cjs').deleteTask(taskId);
  logger.info('[Handoff] Removed', { taskId, deleted });
  return deleted;
}

// ── Queued-task re-notify sweep ─────────────────────────────────────────────
// _notifyMain can fail (main process down, port stolen by a stale instance —
// observed: a 5h-old zombie Electron held :3010 and every approved plan
// "dispatched" into the void). Tasks then sat `queued` forever — the old log
// line claimed "picked up on retry" but no retry existed. This sweep re-notifies
// queued tasks that never got a `running` ping, up to 3 attempts, then fails
// them honestly so the UI shows the truth instead of a silent stuck queue.
const _notifyAttempts = new Map(); // taskId → attempt count
const SWEEP_INTERVAL_MS = 15 * 1000;
const STALE_QUEUED_MS   = 20 * 1000; // queued with no ack for this long = notify missed
const MAX_NOTIFY_ATTEMPTS = 3;
// User-blocked statuses die after 10min unanswered — a parked ask_user /
// approval / auth card used to sit forever (observed: 447min "Needs input").
// The stamp lives on the journal entry (taskJournal.updateTask waitingSince)
// so restarts keep aging the same wait rather than restarting it.
const STALE_WAITING_MS = 10 * 60 * 1000;
const WAITING_STATUSES = new Set(['waiting-for-input', 'awaiting-approval', 'auth-required']);

let _sweepTimer = null;
function startRetrySweep() {
  if (_sweepTimer) return;
  _sweepTimer = setInterval(async () => {
    const journal = require('./taskJournal.cjs');
    for (const task of journal.getActiveTasks()) {
      // Stale user-blocked tasks — nobody answered; cancel + remove so the
      // card clears and any lock-parked siblings can proceed.
      if (WAITING_STATUSES.has(task.status)
          && Date.now() - (task.waitingSince || task.createdAt || 0) > STALE_WAITING_MS) {
        logger.info('[Handoff] User-blocked task timed out — auto-cancelling', { taskId: task.id, status: task.status });
        journal.updateTask(task.id, 'cancelled', { error: 'timed out waiting for user input' });
        try { remove(task.id); } catch (_) {}
        continue;
      }
      if (task.status !== 'queued') continue;
      if (Date.now() - (task.createdAt || 0) < STALE_QUEUED_MS) continue;
      const attempts = (_notifyAttempts.get(task.id) || 0) + 1;
      _notifyAttempts.set(task.id, attempts);
      if (attempts > MAX_NOTIFY_ATTEMPTS) {
        logger.warn('[Handoff] Notify retry exhausted — marking task failed', { taskId: task.id, attempts });
        journal.updateTask(task.id, 'failed', {
          error: 'dispatch unreachable — the app did not acknowledge the task (is a stale instance holding the port?)',
        });
        _notifyAttempts.delete(task.id);
        continue;
      }
      logger.info('[Handoff] Re-notifying queued task (attempt ' + attempts + ')', { taskId: task.id });
      try {
        const guessedIntent = require('./intentGuesser.cjs').guess(task.prompt).guessedIntent;
        const ok = await _notifyMain(task.id, task.prompt, task.agentId, task.source, task.originalPrompt || null,
          guessedIntent, task.sessionId, task.userApproved === true, task.thoughtContext || null, task.planMeta || null, task.detectedLanguage || null, null, task.routeDecision || null, task.compiledPlan || null);
        if (ok) _notifyAttempts.delete(task.id);
      } catch (_) { /* next sweep */ }
    }
  }, SWEEP_INTERVAL_MS);
  _sweepTimer.unref?.();
}

/**
 * Release every lane a task could hold. Public hook for the journal's
 * onTerminal callback — terminal transitions that bypass complete()/remove()
 * (direct updateTask writes, test endpoints, killed drivers) must not strand
 * an agent lane for the 10-min TTL (observed: a terminal task held
 * youtube.agent, parking every later task behind a dead holder).
 */
function releaseTaskLocks(taskId, agentIdHint) {
  _releaseTask(taskId, agentIdHint);
}

module.exports = { execute, complete, remove, detectAgent, isLocked, getWaitingCount, startRetrySweep, releaseTaskLocks, _compileTaskSteps };
