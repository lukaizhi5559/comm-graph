# comms-graph conventions

## Test hygiene — never write into live history

Tests that call `processMessage` MUST set `COMMS_NO_HISTORY=1` (and
`COMMS_NO_LISTEN=1`) before requiring server.cjs. The flag makes tests
hermetic on conversation history: it gates BOTH `_logConversationTurn`
(`message.add` writes — stub replies render as real assistant turns in the
user's feed; observed: raw RULE_JSON echoes looked like the app authoring
rules it never committed) AND `_fetchConversationHistory` (`session.route` +
`message.list` reads — live history bleed makes verdict-call counts
environment-dependent; observed: offer-echo fired on the user's real history
mid-test). In-memory `_addTurn`/`_formatContext` stays usable for seeded
context.

## RouteDecision envelope — ONE task classification per turn

`src/route-decision.cjs` (`classifyRoute`) runs stategraph's `classifyTask`
ONCE at ingress, in parallel with `classify()`. The envelope `{taskType,
suggestedIntent, targetService, isFollowUp, planShape, …, lane}` is the
authoritative "what is this prompt" — downstream layers consume it, they do
not re-derive intent:

- **Executor lanes are vetoed by it.** intent 7 (screen) / 8 (web_search) are
  executors with context-free surfaces — a regex pin alone cannot put a
  task-shaped, follow-up, service-named, or clarification-needed prompt on
  them (observed: "search for it" → public SERP for a local-filesystem
  question). intent 6 (planning) is arbitrated the same way: a pick dies on
  `isFollowUp` or a non-handoff envelope lane absent plan evidence —
  plan vocabulary, a definite plan referent, resume phrasing, or a
  session-bound plan awaiting input (observed: "show me examples
  side-by-side" → planning → bound an unrelated paused career plan and ran
  its stale web.search). Session stickiness only applies to THIS session's
  plan: `planReply.canInheritOpenPlan` is the single inheritance predicate —
  foreign (other-session) plans bind on explicit resume vocabulary only,
  never short length.
- **The handoff carries it** via `routeDecision` → `state._taskClassification`
  — `parseIntentV2`, `gatherPlanContext`, `resolveReferencesV2` consume the
  seeded verdict. `planShape: 'single'` suppresses `no_skill_coverage`
  escalation: a single local deliverable runs the bounded planner instead of
  a named-plan grill.
- **executionIntent is the corrected verdict.** `suggestedIntent` is the
  classifier's semantic pick; `executionIntent` folds in the deterministic
  post-conditions (resolved file/url referent → `command_automate`,
  conversation-recall / possessive personal-fact → `memory_retrieve`,
  scheduling → `command_automate`) at classification time. decomposePromptV2's
  authoritative route prefers it; parseIntentV2's legacy overrides drift-check
  against it (`[Node:ParseIntentV2] executionIntent drift` in
  intent-classifier.log — a warn means the envelope missed a case; a quiet
  soak means the overrides can be retired).
- **Resolved surface is shared evidence, not per-node trivia.**
  `stategraph-module/src/utils/liveSurface.js` owns the contract:
  `liveSurface(state).block` feeds every prompt that can generate a user
  question; `isIdentityResolved`/`isReferentIdentityQuestion`/`dropUnanswerableQuestions`
  kill page/site/tab/URL/file-identity and tab-choice questions — the deictic
  referent IS the active surface, so those asks are unanswerable-by-design
  (observed twice: grill's "Which page are we summarizing comments from?" and
  resolveAgent's "Which page would you like me to explain?", both while the
  resolved URL sat in activeDocTarget). A bound ThinkDrop extension tab is
  NOT required — `_priorScreenContext.url`/`activeDocTarget`/`activeBrowserUrl`
  prove the same page via OS-level app tracking.
- **Asks are filtered at the boundary.** `utils/askBoundary.js`
  (`wrapGatherAnswer`) wraps `state.gatherAnswerCallback` once inside
  `StateGraph.execute` with a `() => state` getter that sees current merged
  state at every ask — no node can emit a resolved-referent question, even
  one that never adopted the surface contract.
- **Lexical layers are hints only.** `intentGuesser`, `classifier-fallback`,
  and guard regexes PROPOSE — a lane override on lexical evidence alone needs
  either the envelope's structural answer or a `confirmJudgment` verdict
  (sites: `keyword-veto`, `offer-echo`, `selection-veto`, `pin-escape`,
  `plan-referent`). Never add another independent intent classifier.
- **Ambiguity favors the low-blast-radius lane.** When "produce text" vs
  "act on a service" is undecidable (e.g. highlight + "reply to this"), pick
  drafting — `generalQuick`'s 0-sentinel self-corrects to handoff; a wrong
  browser takeover cannot be undone (observed: LinkedIn tab driven+closed).
- **Loop-back settle contract.** A `needs_plan`/`plan_update` task is
  pseudo-terminal — `taskJournal.settleEscalation(id, status)` moves it to a
  real terminal status when the replan resolves (run/fallback/fail/cancel);
  `/plan.replanning.end` + task-scoped `plan_replanning_end` progress clear
  the card. `updateTask` correctly refuses these statuses — only the
  loop-back may settle them.

## Turn facts — never re-derive, never match raw text

`shared/turn-facts.cjs` (`computeTurnFacts`) is the single derivation of "what
is this turn" — same pattern as stategraph's `taskFacts`
(`stategraph-module/src/nodes/preflightAgents.js`).

- Context blobs `[File:]` `[Folder:]` `[Context:]` `[Thought:]`
  `[Highlighted:]` ride INSIDE the prompt. Any matcher that runs on raw prompt
  text can fire on quoted/attached content (observed bugs: a highlighted "My
  current plan…" rerouted a vocab question to status_check; an inline exit
  phrase inside a selection printed "Planning mode isn't on right now.").
- Routing/control decisions read `facts.userText` or a computed verdict
  (`exitish`, `cancelish`, `confirmish`, `runish`, `planRef`, `logMention`,
  `isQuestion`) — NEVER `rawText` / `englishText` directly.
- `rawText` + `attachments` are for answering nodes that need the content.

## Deterministic vs semantic

- Regexes / turn-facts generate candidates and fire **anchored** control
  phrases on `userText` only.
- Any lexical match that **overrides** a lane, agent pick, or mode exit needs
  a semantic verdict: `decision.confirmJudgment({ site, question, state })`
  in `src/decision.cjs` — the single helper for YES/NO judgments. Returns
  `'YES' | 'NO' | null` (model down — the caller picks the fallback).
- Raw `askDecision` stays for multi-option picks / batches (classify intent,
  capability select, spec-completeness, memory attributes).
- `findPlans` fuzzes on any token overlap — it is ONLY the in-lane
  `plan.find` search tool's matcher. Reroute/probe/display callers use
  `findPlansByName` (name/title/planId scoring — never prompt/task content);
  time-scoped recall ("plans last week") goes through `planWindowFor` +
  `plansInWindow`.
- **Plan-offer gate.** An intent-6 without explicit plan evidence
  (deliverable/complexity/missing-detail/capability-gap/LLM picks, plus
  ideation openers like "I have an idea") emits a `plan_offer` ask instead
  of entering the lane — consent replays the stored prompt as
  `plan_offer_consent`, decline answers it via general_quick. Only
  `planning_pinned|planning_phrase_guard|plan_resume_guard|open_plan_reply|
  plan_offer_consent|plan_referent|fresh_plan_sentinel`, a `_resumePlanId`,
  explicit resume vocabulary with an open plan (`PLAN_EXPLICIT_RESUME_RE`
  + `_openPlan`), or `planning.escalated`/`planning.planId` bypass the offer.
- Guardian rules: `when` is deterministic; `semanticMatch`/`semanticExempt`
  are the frame/anti-frame exception — `whenMatches` returns false on them
  and callers run `evaluateAsync(ctx, seam, judge)` where the injected judge
  (phi4 decision.answer, two-question frame/exempt batch) decides. Det fields
  AND first as prefilters; monitorService judges two evidence lanes OR'd —
  OCR text by the text decision model (vision can't read screen text) and
  the screenshot `ctx.image` by the vision model — same module, four seams,
  model-free by construction.
- Guard actions (`block`/`ask`) are passcode-gated at authoring — `rule
  confirm` and `guardian add` refuse them while no guardian passphrase
  exists. Their displays post with `locked:true` (Esc/click/clear all skip
  them); dismissal goes through `rules:guardian:unlock` in main, which
  verifies the passphrase and stamps `unlockedUntil` via rules.cjs
  `suppressRule` — a re-arm grace every evaluator honors (guard actions
  bypass cooldown but not unlock grace).

## requestText — judgments read the ask, matchers read the turn

`facts.requestText` (turn-facts.cjs, `deriveRequestText`) is the segment of
`userText` carrying the user's actual request — the trailing ask in a
paste+question turn, or the whole text when it's short/single-sentence.

- Matchers/candidates still run on full `userText` (a pasted "if I go to…"
  SHOULD generate a rule candidate; a pasted "commit messages" SHOULD
  generate a tool candidate).
- Verdicts about intent read the ASK: `confirmJudgment` state must be
  `requestText` — or `_focusState(facts, evidenceRe)` when the matched
  evidence sentence should stay in view — never whole `userText` /
  `englishText`. Whole-text state on a paste+question turn judges the pasted
  material as intent (observed: pasted audit containing "AGENTS.md rule" +
  "what does envelope mean" → rule-author verdict YES → guardian dead end).
- Deterministic token checks that gate a lane (`logMention`, plan-ref entry)
  likewise require the token inside `requestText`.
- Content judgments are exempt — "does required info exist anywhere" sees
  the full turn (spec-completeness: a pasted address legitimately supplies a
  missing recipient).

### History turns

The same boundary applies to PAST turns. History rows persist each user
turn's ask: `metadata.requestText` on conversation-service messages (written
by `_logConversationTurn`), `requestText` on in-memory turns (`_addTurn`).

- Any consumer that feeds history to a judgment — classifyTask, clarify
  question-gen, referent resolution, web-search target derivation — reads
  `msg.requestText ?? msg.content` for user turns. Assistant turns render
  verbatim; raw `content` stays available to answer-generation nodes.
- `_historyEntry` (stategraph resolveReferencesV2) normalizes the field;
  `deriveRequestText` covers legacy rows logged before the field existed.
- Observed: a clarify asked "the YouTube notification rule, or just the
  emoji?" because history carried a pasted rule unscoped — the judgment saw
  the paste, not the ask.
- Assistant turns persist their pending offer/question as
  `metadata.offerText` (write-time `deriveOfferText`, shared/text-patterns)
  — the assistant-side analog of `requestText`. Renderers emit a canonical
  `Assistant offer: "…"` line and clip long turns head+tail (`_clipTurn`):
  a pending offer is TRAILING text — bare-head truncation hid it from
  `OFFER_RE`/offer-echo and the reply LLM (observed: "yes" → "I'm listening —
  what would you like help with?"). Legacy rows fall back to the clipped
  tail. Consent routing splits by offer shape: ANSWER offers
  (`OFFER_ANSWER_RE` — walk-through/explain/tell-you) stay in general_quick;
  ACTION offers hand off (`offer_consent_guard`).

## instructionText — the channel rule covers the skill layer too

The same instruction/data boundary exists downstream of routing.
`shared/instruction-text.cjs` (`instructionText`/`dataTail`/`stripFilePaths`)
is the skill + stategraph counterpart of `userText`/`requestText`:

- A dispatched prompt mixes channels: the user's ask + appended payload
  ("— use extracted data:\n<doc text>", "Extracted from attached image:",
  `[File:]`/`[Resolved file path:]` chips).
- Structural matchers read `instructionText(prompt)` ONLY — destination
  tables (ui-plan `_destSetup`), clause splitters, entity extractors
  (flow-cache), tutorial-query builders (screen.task `_originalAsk`),
  retrieval queries (retrieveMemory BM25). Payload vocabulary read as
  intent breaks everything downstream (observed: "vscode" inside a
  doc-read resume → destination=VS Code → "opening Code" focus war; the
  data tail → tutorial query carried the file path + resume body →
  YouTube hijack; the path then became an entity typed into a form field;
  BM25 query embedded the raw [File:] path → retrieval pollution).
- `dataTail` is model-facing context — LLM prompts, never matchers.
- Emits must keep actionable direction BEFORE the data-tail marker so it
  survives the cut ("upload the attached file to file-upload fields — use
  this extracted data:\n{{prev_stdout}}").
- Token fast-paths fire only on anchored vocabulary, never bare intent
  tokens — `LOG_FILE_ASK_RE` (shared/text-patterns) requires a `.log`
  name, a "the X log(s)" noun phrase, or a retrieval verb before logs;
  "log into" can't reach probeLog.
- The incident-corpus layer (`test/fixtures/scenario-corpus.json` +
  `scenario-corpus.test.js`) replays real pipeline failures through the
  REAL derivers — add a JSON row per new incident.
