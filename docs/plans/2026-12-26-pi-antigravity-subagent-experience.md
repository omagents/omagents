# Pi Antigravity-Style Subagent Experience Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give Pi Antigravity-style parallel-lane visibility plus resumable child sessions, serialized queued follow-up, sanitized parent fork, bounded result delivery, and matching DSH native-parity fixes without changing the Core public job/result contracts.

**Architecture:** A lane is a logical child conversation and an attempt is one terminal Board job/process. The root attempt's job ID is the persistent Pi session ID; later attempts link through the existing internal `launch.previousJobId` and `childName`. A fixed private Pi session root supports exact-path resume and a sanitized materialized fork. The existing Board, transcript, wake, wait, and widget are extended rather than replaced.

**Tech Stack:** Node ESM, node:test, Pi 1.10/1.11 CLI and TUI structural interfaces, Core Job Board/local artifacts/policy/evidence, DSH 0.3 TypeScript host tracker.

**Spec:** `docs/specs/2026-12-26-pi-antigravity-subagent-experience-design.md`

## Global Constraints

- No Core `JobDto`, result, artifact, or durable Board schema change; `parallel_status.tasks[]` stays the only public job projection and Pi `lanes` is a separate additive map.
- Terminal jobs never become running again; every follow-up is a new attempt linked by `launch.previousJobId`.
- Ordinary durable Pi children persist beneath `<config-dir>/omagents/sessions/<parentSessionId>/subagents/`; isolated Boards keep legacy ephemeral children; trusted research remains `--no-session` and non-continuable.
- Board persistence never gains prompt text. An unstarted queued prompt is process-memory only and is not replayed after a parent restart.
- No mid-process steer claim: `send_message` means immediate resume when idle or FIFO admission while active; Pi `input` stays unsupported.
- No live parent file goes directly to `--fork`; fork materializes a new child JSONL containing completed turns only, with no unresolved tool call.
- No Pi/`pi-tui` package imports. Keyboard and normalized mouse handlers are structural objects supplied by Pi.
- Board notes and policy stay request-tail/idempotent; no UI content enters model history and no full child transcript is injected automatically.
- Unknown and out-of-scope jobs have identical not-found behavior. Physical session paths and secrets never enter public DTOs or resident prompts.
- New path code uses Core `platformPath`; no new direct `node:path` import. Durable replacements use Core `atomic-fs`.
- Preserve startup silence, bounded transcripts, cancellation/reaping evidence, single-flight settlement, and research result ownership.
- This is semantics-changing: update the migration record, AGENTS.md, Pi guide, all five READMEs, and CHANGELOG with every intentionally changed expectation.
- No commit, push, tag, or publish without explicit owner authorization.

## Review Focus

- A queued follow-up whose parent dies before the predecessor settles must become `interrupted`, never start with a fabricated or empty prompt.
- Exact-path resume and the first emitted session header must agree on `rootJobId`; deleted/zero-byte TOCTOU input must never silently create a fresh session.
- Same-tick idle follow-ups, prepare/settlement races, duplicate names, cancellation, and disposal must be serialized per lane. Lane-tail validation is serialized by one Session writer; a second live opener is read-only.
- Parent fork must exclude the current user/assistant turn and every unresolved tool call.
- Mouse coordinates must use the rendered `lineTargets`; `press` must be handled before `click`; regular-mode keyboard interaction must work without mouse support.
- DSH workflow metadata must not settle a job early; only native `subagent/end` is authoritative.
- Pruned lane links must degrade only the affected lane, and prompt-cache/notification behavior must remain unchanged when `lanes`, marquee rows, or a follow-up result is added.
- A follow-up admitted after a lane wait began must be included on the next refreshed revision and in the final settled check; attempt-only references remain fixed. Omitted IDs and final failure-digest sets are dynamic too.
- A local predecessor settling triggers queue draining. A queued attempt starts only when every ancestor to its lane root is present, terminal, and writer-safe, so mid-queue cancellation cannot double-spawn.
- A local Session event wakes waiters and queue draining; a queued start or wait must never remain on a stale snapshot.

---

### Task 1: Pure lane/attempt projection and semantics-migration baseline

**Files:**
- Create: `packages/pi/src/lanes.js`
- Create: `packages/pi/test/lanes.test.js`
- Create: `docs/specs/2026-12-26-pi-subagent-continuation-semantics-migration.md`

**Interfaces:**
- `laneRootId(job, jobsById) -> string`; throws `ERR_PI_LANE_LINK` on a cycle, missing predecessor, or cross-parent chain.
- `resolveLaneReference(jobs, reference) -> { root, latest, attempts }`; accepts root/attempt ID, alias, or unique `childName`, rejects ambiguous/broken/unknown references.
- `projectPiLanes(jobs, { queuedAttemptIds = new Set(), resumableRoots = new Map() }) -> Array<{ id, name, attemptIds, activeAttemptId, queuedAttemptIds, latestJobId, state, executionState, resumable, linkError? }>`; `state` is `active|queued|idle`; a broken or native-exit-unknown lane never suppresses healthy lanes.
- `isNativeWriterSafe(job) -> boolean` accepts only `nativeProcess: "not_created"`, `nativeProcess: "exited"`, or `reaping.direct: "exited"` (or equivalent trusted proof). Unknown evidence yields `ERR_PI_LANE_RECONCILE_REQUIRED`, never a blind resume; with no `pendingLocalReaping` entry able to produce later proof, the queued attempt settles `failed` with `not_created` instead of hanging.
- `isContinuableJob(job) -> boolean`; false for `resultBinding` and legacy/ephemeral records without a resolvable session.

- [ ] Write failing tests for one-attempt legacy jobs, FIFO chains, cycles, missing/pruned links with one healthy sibling, duplicate names, cross-parent links, active+queued state, idle state, and research exclusion.
- [ ] Run `node --test packages/pi/test/lanes.test.js`; confirm intended failures.
- [ ] Implement the pure projection without filesystem, Pi, or Core imports beyond documented job-field shapes.
- [ ] Rerun the focused test and write the migration document covering persistent durable sessions, ephemeral isolated sessions, new follow-up jobs, queued interruption, wait/wake semantics, `/ps <job-id>` pin-to-detail and concise roster output, DSH corrections, and unchanged research/legacy behavior.
- [ ] Run `npm test --workspace @omagents/omagents-pi`; record every existing expectation changed only by an explicit migration reason.

### Task 2: Private session store, sanitized fork, and runner session proof

**Files:**
- Create: `packages/pi/src/session-store.js`
- Create: `packages/pi/test/session-store.test.js`
- Modify: `packages/pi/src/runner.js` (`buildChildArgs`, `start` input, session-header validation)
- Modify: `packages/pi/test/runner.test.js`

**Interfaces:**
- `createPiSessionStore({ configDir, platform = process.platform, fs })` returns:
  - `directory() -> <configDir>/omagents/sessions/<parentSessionId>/subagents`
  - `fresh({ rootJobId }) -> { mode: "fresh", sessionDir, sessionId }`
  - `resume({ rootJobId }) -> Promise<{ mode: "resume", sessionDir, sessionId, sessionFile }>`
  - `prepareFork({ isPersisted, parentSessionFile, branchEntries, cwd }) -> { entries, cwd, parentSessionFile }` after pre-registration validation and strict-prefix slicing.
  - `materializeFork({ rootJobId, prepared }) -> Promise<{ mode: "resume", sessionDir, sessionId, sessionFile }>` after root-ID allocation, writing `<fileTimestamp>_<rootJobId>.jsonl` with `wx`.
- A materialized header is `{ type: "session", version: 3, id: rootJobId, timestamp: new Date().toISOString(), cwd, parentSession: originalParentFile }`; the child uses `--session <exact path>`.
- `buildChildArgs({ prompt, model, thinking, session })`: fresh uses `--session-dir/--session-id`; resume/materialized fork uses `--session-dir/--session <exact path>`; no descriptor preserves legacy `--no-session`.
- `runner.start({ ..., session })` expects `sessionId` for every persistent mode and fails with `SESSION_ID_MISMATCH` when the first emitted session header differs.

- [ ] Write failing tests for fresh/resume/fork argv, legacy mode, valid/invalid session IDs, missing file, duplicate suffixes, wrong header ID, symlink/realpath escape, zero-byte TOCTOU, and ephemeral/unflushed-parent fork rejection.
- [ ] Add a multi-tool parent fixture (`read` → result → `subagent_fork`) and a first-turn fixture. Assert strict contiguous-prefix truncation at the latest turn-ending assistant (zero tool calls and `stopReason !== "toolUse"`), preserved metadata/`parentId`/compaction links, canonical filename/ISO timestamp, original `parentSession`, and no unresolved tool call.
- [ ] Run `node --test packages/pi/test/session-store.test.js packages/pi/test/runner.test.js`; confirm intended failures.
- [ ] Implement mode-`0700` root creation, exact regular-file resolution, bounded header checks, pre-registration `prepareFork`, post-allocation `materializeFork`, and direct child materialization. Never modify the parent file or accept a model-supplied fork path.
- [ ] Implement runner descriptor plumbing and first-header verification without changing timeout, supervisor, artifact, cancellation, or settlement behavior. Keep raw stderr canonical; run `stripTerminalControls()` before matching and excluding only Pi's exact fresh-create notice from derived failure digests.
- [ ] Rerun focused tests and `npm test --workspace @omagents/omagents-pi`.

### Task 3: SessionBoard, serialized continuation, idle resume, and FIFO follow-up

**Files:**
- Create: `packages/pi/src/session-board.js`, `packages/pi/test/session-board.test.js`
- Modify: `packages/pi/src/board.js`, `packages/pi/src/lanes.js`, `packages/pi/src/wait.js`
- Modify: `packages/pi/test/board.test.js`, `packages/pi/test/runner.test.js`, `packages/pi/test/wake.test.js`
- Modify: `packages/core/src/local-artifacts.js`, `packages/core/src/serial-queue.js`

**Interfaces and rules:**
- `openSessionBoard({ configDir, parentSessionId })` owns `board.jsonl`, `subagents/`,
  `transcripts/`, and `session.lock` beneath the parent Session. It replays current
  events, tolerates only a truncated final line, and rejects malformed/future events
  without rewriting bytes. A live second opener is read-only; dead/unreadable locks
  are taken over, and config failures use an ephemeral in-memory Board.
- `board.sendMessage({ parentSessionId, reference, message })` returns
  `{ job, rootJobId, delivery: "started"|"queued" }`. Idle follow-ups resume the
  same root session immediately; active follow-ups are FIFO and prompt text remains
  process-memory only. A parent crash never replays an unstarted prompt.
- `startAttempt()` is shared by ordinary launch, fork, and follow-up. Real `onSpawn`
  PID evidence writes `started`; materialization failures settle `failed` with
  `not_created`. Research and degraded paths remain `--no-session` and cannot be
  continued. Terminal jobs never become running again.
- A per-root lane lock serializes admission, dequeue, cancellation, and disposal.
  Queue readiness requires every ancestor to be present, terminal, and writer-safe
  (`not_created`, `exited`, or trusted direct-exit evidence). Unknown native effects
  never authorize a blind resume and fail closed with `ERR_PI_LANE_RECONCILE_REQUIRED`.
- `pendingLocalReaping` and `onReapingClosed` track proof independently of `handles`.
  Reaping persistence precedes queue draining and wakes dynamic waits; late output
  and late exits never resurrect terminal records. Queued disposal settles
  `interrupted` without prompt replay.
- Public `tasks[]`, `JobDto`, typed result, and ArtifactRef remain unchanged;
  `parallel_status.lanes` is additive. Artifacts and transcripts are Session-local
  with deterministic IDs, per-call authorization, and 64 KiB reads.

- [ ] Test launch/started/cancel/terminal/injected/reaped replay, torn lines, future
  versions, read-only second openers, dead-lock takeover, ephemeral fallback, FIFO
  follow-up, queued cancellation, writer-safe readiness, restart interruption, and
  terminal monotonicity.
- [ ] Test dynamic waits for newly admitted attempts, attempt-only references,
  bounded failure evidence, no prompt persistence, and no cross-parent authorization.
- [ ] Run `node --test packages/pi/test/session-board.test.js packages/pi/test/board.test.js packages/pi/test/wait.test.js`, then the complete Pi suite.

### Task 4: `subagent_fork`, `send_message`, names, and lane-aware model tools

**Files:**
- Modify: `packages/pi/src/tools.js`
- Modify: `packages/pi/src/wait.js`
- Modify: `packages/pi/src/extension.js` (tool wiring and `/send` command)
- Modify: `packages/pi/test/extension.test.js`
- Modify: `packages/pi/test/wait.test.js`
- Create: `packages/pi/test/tools.test.js` (or extend existing tools coverage without duplicating suites)

**Interfaces:**
- `subagent({ description, prompt, name?, cwd? })` returns `jobId`, `laneId`, `attemptId`, `childName`, and durable-dependent `resumable`.
- `subagent_fork({ description, prompt, name?, cwd? })` reads only the current persisted parent session/branch and fails before launch when absent, unflushed, or invalid.
- `send_message({ agent, message })` returns `jobId`, `laneId`, and `delivery: started|queued`; isolated Boards return the persistence-degraded error.
- `parallel_status` adds top-level `lanes` from `board.laneStatuses`; `tasks[]` is unchanged.
- `/send <job-id> <message>` calls the same board method and authorization as the tool.
- `wait_for_jobs` subscribes to local Session events before resolving its initial selection. `jobIds` lane references select all nonterminal attempts for a lane and are re-resolved on every local event. When the selection first appears idle, the final in-memory snapshot after event delivery linearizes settlement, including every admission ordered before it and treating later admissions as new work. Omitted IDs dynamically select all active/queued lanes, including attempt #2+ and newly admitted lanes.
- Root ID/alias/`childName` is a lane reference; non-root attempt ID/alias is attempt-only and preserves immediate `settled` when terminal even if newer work is active. Idle lanes also return `settled`; omitted IDs with no work return `no-active`.
- Lane-scoped waits report exact `observedAttemptCount`, at most 32 deterministic recent/failure-focused `details.jobs`, and `omittedAttemptCount`; current nonterminal selection stays exact for settlement while result rows/running aliases and retained IDs have independent caps. Failure digests for observed failed attempts remain bounded, including failed J1 followed by completed J2. `formatResult` uses exact `activeAttemptCount`/`observedAttemptCount` for header counts, never capped-array subtraction.

- [ ] Write failing tool tests for schemas/results, invalid and duplicate names/aliases, ephemeral or unflushed fork, queued versus started delivery, `/send`, isolated refusal, out-of-scope not-found, and no nested Board tools in child role.
- [ ] Write wait/status tests for active+queued lane waiting, a follow-up admitted after the wait began (including around the terminal revision), omitted IDs on attempt #2+, initial cross-client refresh, a single-flight final confirmation snapshot that includes every admission ordered before it, treats later admissions as new work, and cannot re-enter on a same-revision notification or refresh rejection, failed-then-completed evidence, more-than-32-attempt bounded output with explicit omission counts and exact header/settlement counts, queued cancellation while active runs, attempt-only terminal `settled`, omitted `no-active`, unchanged `tasks[]`, and additive `lanes`.
- [ ] Implement tool registration and descriptions with exact queued-input and no-steer semantics.
- [ ] Implement `/send` and lane-aware status/wait without introducing a new public job field or message-history injection.
- [ ] Run focused tests and `npm test --workspace @omagents/omagents-pi`.

### Task 5: Core message/fork capabilities, runtime evidence, and shared routing contract

**Files:**
- Modify: `packages/core/src/hosts/host-manifest.js`
- Modify: `packages/core/src/hosts/tool-policy.js`
- Modify: `packages/core/src/evidence.js` and capability resolution only where the new proofs require it
- Modify: `packages/pi/src/runtime.js`, `packages/pi/src/board.js`, `packages/pi/src/contract.js`
- Modify: `packages/dsh/src/host/runtime.ts`, `packages/dsh/src/host/prompt.ts`
- Modify: `packages/core/test/tool-policy.test.js`, `packages/core/test/fixtures/reference-host/manifest.js`, and intentional policy baselines
- Modify: `packages/pi/test/contract.test.js`, `packages/dsh/test/context.test.ts`

**Interfaces:**
- Add base tools `message` and `fork` with continuation evidence and per-host own/native mappings. Pi owns `send_message`/`subagent_fork`; DSH proves native equivalents; OpenCode/Codex render their actual follow-up/fork availability.
- Keep Pi `input` unsupported. Durable Pi proves continuation from tool activation, `board:durable`, and session-store availability; isolated Pi reports `unsupported` and tools return the persistence-degraded error. DSH proves continuation/input from native hooks and reports `unsupported` without them. New evidence descriptor keys use host-manifest's lowercase form (for example `hook:subagents.send-message`), never camelCase.
- `renderSection()` and `renderDeclaration()` render native message/fork lines within the resident-size budget; no unreachable `nativeLine`-only implementation.
- Shared guidance adds barrier-only joins, one status read after timeout, verified-only brief facts, child-loaded skills, and bounded result/artifact references.
- Update `PI_CHILD_LIFECYCLE`, `PI_CONTRACT_VERSION`, DSH facts, and `DSH_SUPERPOWERS_TOOL_MAPPING`.

- [ ] Update failing policy tests for both base tools, every host's availability/name, runtime continuation evidence, live-tool parity, native rendered lines, resident-size budget, and exact waiting/result/skill sentences.
- [ ] Implement Core policy/evidence changes and regenerate only intentional fixture/baseline changes, recording them in the migration document.
- [ ] Add end-to-end capability tests: durable Pi and DSH-with-hook resolve `continuation: "supported"` and pass policy/audit; isolated Pi and DSH-without-hook resolve `unsupported`, fail `assertCapability()`, and intentionally throw `ERR_HOST_TOOL_POLICY_INCOHERENT` when validated against the full static policy. Static resident prompts still render from static metadata.
- [ ] Update Pi lifecycle/contract and DSH mapping so native guidance no longer contradicts OmAgents guidance.
- [ ] Run `node --test packages/core/test/tool-policy.test.js packages/pi/test/contract.test.js` and the DSH context suite.

### Task 6: DSH fork and workflow activation tracking

**Files:**
- Modify: `packages/dsh/src/host/runtime.ts` (`NATIVE_CHILD_TOOL_NAMES`)
- Modify: `packages/dsh/src/host/subagent-tracker.ts`
- Modify: `packages/dsh/test/subagent-lifecycle.test.ts`
- Modify: `packages/dsh/test/subagent-recovery.test.ts`
- Modify: `packages/dsh/test/browser-job-board.spec.ts` (real composition coverage where needed)
- Rebuild: `packages/dsh/dist/host/subagent-tracker.js`, `runtime.js`, and declarations through the declared build

**Interfaces:**
- `activationReference(exec, result)` accepts `subagent` and `subagent_fork` with the same `{ kind: "activation", name }` result and `resolveName` path.
- Workflow `agent-start` contributes `{ childId, label, seq }` keyed by `childId`; parent identity comes from native `subagent/start` or a retained orphan end, which is also indexed by `childId`. No `workflowEngine` injection is added.
- Native `subagent/end` alone calls `recordEnd`; `workflow/agent-end` and the workflow tool result never settle jobs.

- [ ] Write failing tests for fork launch/name resolution/end, fork admission denial without guidance metadata, both workflow event orderings, late metadata after native end, cancellation, and recovery.
- [ ] Add regressions proving `workflow/agent-end` alone neither creates nor settles a job and a profile without `workflowEngine` activates the tracker normally. Cover `subagent/start` → `subagent/end` → late workflow metadata and assert one bound terminal job with no duplicate pending run.
- [ ] Implement the minimal tracker changes while retaining monotonic Board-unavailable admission and existing correlation queues.
- [ ] Run `npm run build --workspace @omagents/omagents-dsh && npm test --workspace @omagents/omagents-dsh`.
- [ ] Confirm generated `dist` is unchanged except for this source change, as required by the release drift gate.

### Task 7: Full active-row widget, viewport bounds, and CJK-safe marquee

**Files:**
- Create: `packages/pi/src/unicode.js`
- Create: `packages/pi/test/unicode.test.js`
- Modify: `packages/pi/src/viewer.js`
- Modify: `packages/pi/src/transcript.js` (activity boundary and pre-truncation summaries)
- Modify: `packages/pi/src/extension.js` (lane-based widget model and row-open callback)
- Modify: `packages/pi/test/viewer.test.js`
- Modify: `packages/pi/test/transcript.test.js`
- Modify: `packages/pi/test/extension.test.js`

**Interfaces:**
- `formatWidgetLines(model, width, theme, { maxLines })` consumes lanes and renders every active lane before retained terminal rows within the viewport bound.
- `marqueeActivity(text, frame, width) -> string` is pure, bounded, ANSI-free, display-cell safe, and stationary when text fits.
- Each render records `lineTargets[y] = laneId | null`, including overflow lines. Widget pinning is retired: `/ps <job-id>` opens detail rather than adding preview rows or a pin hint. List rows and hints use `childName ?? alias`, never full job IDs; human surfaces never print raw JSON/NDJSON.
- A dedicated human formatter renders `HH:mm:ss` timestamps, kind/role labels, and humanized tool summaries (`command`/`path`/`pattern`/`query`/`description` or compact `key=value`) for activity and transcript views. Summaries are captured before destructive argument truncation; malformed/truncated arguments show `arguments truncated/unavailable`, never serialized JSON. Streaming `toolcall_delta`/`toolcall_end` uses the same formatter or tool-name fallback, never raw partial JSON. Model-facing `subagent_log` output is unchanged.
- Create `packages/pi/src/unicode.js`: one grapheme-cluster segmentation/width/truncation/wrap/slice pipeline used by transcript activity and every viewer/pane boundary. ZWJ, modifiers, variation selectors, and keycaps stay atomic; the old UTF-16 activity slice is replaced.
- `createWidgetComponent({ ..., onOpenLane })` implements two-phase `handleMouse(event)`: handled left `press` records the lane without focus; matching `click` opens it. `release` does not clear the pressed ID (click follows release); it is cleared on click, a new press, or drag. Drag-away/right-click/wheel never opens it.

- [ ] Write failing tests for more than three active lanes, queued/completed/failed/dim glyphs, viewport overflow, short/long/CJK/ZWJ/modifier/keycap text, 32-cell names with elapsed/activity preserved, `lineTargets` with overflow rows, human timestamps/tool summaries, malformed/truncated-argument and streaming-partial-JSON fallback, and the absence of raw JSON/full job refs or pin UI in human rows and hints.
- [ ] Add exact `press`→`release`→`click`, drag-away no-op, double-click single-open, and non-mouse keyboard-fallback tests.
- [ ] Implement the widget using one existing frame timer and bounded transcript activity; no per-lane timers or model-context output.
- [ ] Replace the flat widget model with `projectPiLanes`, retaining three recent terminal rows until the next parent `agent_start` and using a shared single-flight overlay guard.
- [ ] Run `node --test packages/pi/test/viewer.test.js packages/pi/test/extension.test.js` and a request-manifest prefix-invariance test across 250 ms ticks and queue transitions.

### Task 8: `/agents` interactive panel, details, and confirmed cancellation

**Files:**
- Create: `packages/pi/src/agents-view.js`
- Create: `packages/pi/test/agents-view.test.js`
- Modify: `packages/pi/src/viewer.js` (`/ps history` viewport-derived page budget and short close hint)
- Modify: `packages/pi/src/extension.js` (`/agents [job-id]`, shared detail opener, `/ps` compatibility)
- Modify: `packages/pi/test/viewer.test.js`
- Modify: `packages/pi/test/extension.test.js`

**Interfaces:**
- `createAgentsComponent({ tui, theme, keybindings, done, getModel, onCancel })` supports `list|detail|confirm-cancel` states and `capturesViewportInput: true` with explicit wheel handling.
- Wide layouts (≥100 cells) use a 32-cell roster plus transcript pane; medium layouts (70–99) stack a short roster over the transcript; narrow layouts use one column and full-screen details. `/agents` passes `overlayOptions: { width: "100%", maxHeight: "88%", anchor: "center", margin: 0 }` and derives its body budget from the viewport so the footer is never clipped. Framing includes inner padding, exact-width pane divider plus ANSI reset, and `selectedBg`.
- Split-view focus starts on roster; arrows/`j`/`k` navigate the focused pane, `PgUp`/`PgDn` always scroll the visible transcript, `Tab`/Enter switches focus, `f` toggles follow, and Escape returns from transcript to roster or closes from roster. Mouse clicks and `wheelDelta` route by the same pane geometry (x in wide, y in medium). Headers/separators/footers and theme tokens follow the spec's Antigravity visual reference.
- `getModel()` returns the same lane rows and bounded detail transcript used by the widget; detail selects the active/cancelling attempt first, otherwise the latest terminal attempt, and reports queued count.
- `onCancel({ attemptId, laneId, executionState, queueState }) -> Promise<{ accepted: boolean, executionState: string }>` revalidates inside `withLaneLock(laneId)` and cancels only the exact attempt in the exact captured queue state (`active` or `queued`); a stale/changed target cancels nothing and requires fresh confirmation. Active and queued attempts are separately selectable, and repeated `y` produces at most one call.
- `/agents [job-id]` preselects a lane; `/ps` renders the same concise roster without JSON/full refs, `/ps <job-id>` opens rich detail instead of a pin hint, and `/ps history <job-id>` uses the same explicit overlay sizing plus terminal-height page budget and short close hint. One shared overlay latch prevents stacking.
- Column priority is glyph → readable name fragment → elapsed → activity: widget name ≤20 cells, wide-roster name ≤14, medium ≤18, with activity omitted only below four remaining cells.

- [ ] Write failing visual tests at 40/80/120 cells and bounded heights for aligned sections/dividers and CJK/ZWJ/modifier/keycap text, 32-cell names, explicit overlay options, always-visible footers (including `/ps history`), no raw JSON or full job refs, wide/medium/narrow layouts, focus and `PgUp`/`PgDn`/`Tab`/Enter/Escape behavior, pane-routed clicks/wheel deltas, active-attempt transcript while queued, exact-attempt stale-confirmation refusal and separate queued cancellation, and plain-text non-TUI fallback.
- [ ] Implement the component with structural `handleInput`/`handleMouse`, one interaction instance per open, and repeat-safe subscription/dispose/shutdown cleanup.
- [ ] Wire `/agents`, row-open callbacks, `/send`, and `/ps` to the shared board methods. Viewing details never acknowledges an outcome or mutates Board state.
- [ ] Run focused tests and `npm test --workspace @omagents/omagents-pi`; verify zero startup stderr and no cached-prefix changes.

### Task 9: Documentation, health evidence, and interactive acceptance checklist

**Files:**
- Modify: `AGENTS.md`, `packages/pi/AGENTS.md`, `packages/pi/README.md`
- Modify: `README.md`, `README.zh-cn.md`, `README.ja.md`, `README.ko.md`, `README.tr.md`
- Modify: `CHANGELOG.md`
- Modify: `packages/pi/bin/doctor.js`, `packages/pi/test/doctor.test.js`
- Create: `docs/verification/2026-12-26-pi-antigravity-subagent-acceptance.md`

**Interfaces:**
- Doctor reports `subagentSessions: { directoryConfigured, count, bytes, readable }` without printing session paths, prompts, or tool output; unreadable storage is `degraded`/`unknown`, never fabricated healthy evidence.
- The acceptance checklist records Pi version, OS, exact commands, two-lane visual behavior, click/Enter details, queued/immediate `/send`, sanitized parent fork, restart resume, cancellation, and manual cleanup through the session picker's **All** view. It includes 40/80/120-cell screenshot review against the referenced Antigravity CLI board/status-line examples: clear sections, aligned roster, readable formatted transcript, no raw JSON, and no full job ID in rows/hints.

- [ ] Write failing doctor tests for empty, populated, unreadable, and oversized session directories with bounded health output and no content/path leakage.
- [ ] Implement health evidence and update all user-facing documentation, including plaintext sensitivity, no automatic GC, original-cwd resume, no mid-turn steering, and the exact cleanup workflow.
- [ ] Update architecture/public-surface baselines only for intentional new modules/tools, with no new runtime dependency.
- [ ] Add a test-only real `SessionManager.open()` integration proving the materialized fork is loadable. It skips cleanly when the peer Pi package is not resolvable in offline CI and runs unconditionally in the real-Pi acceptance runs on **both 1.10.0 and 1.11.0**; product code never imports the host. Execute the visual/input checklist on both versions, recording host-specific 40/80/120-cell and bounded-height screenshots and behavior; if one cannot satisfy the contract, change the package floor deliberately with migration documentation.

### Task 10: Full verification and review closure

**Files:**
- Modify: `docs/specs/2026-12-26-pi-antigravity-subagent-experience-review.md`
- Modify: `docs/specs/2026-12-26-pi-subagent-continuation-semantics-migration.md`

**Interfaces:**
- Final evidence names exact commands, results, platform, Pi versions, spec/plan SHA-256, AGY convergence, hyperplan adjudication, and residual limitations.

- [ ] Run formatting/static checks, DSH typecheck/build, Python compile checks, and `npm test`; confirm root coverage, governance, documentation, and platform tests pass.
- [ ] Run `npm run test:eval -- --suite all` and `npm run cache:seal:offline`.
- [ ] Run `npm run pack:all && npm run test:packed`; confirm the packed Pi extension, tools, skills, and DSH artifacts work offline.
- [ ] Run `npm run test:browser` because DSH and interactive composition surfaces change; do not claim it from unit evidence.
- [ ] Re-read the live Board after async terminal conditions in every test; never assert against a captured pre-mutation record.
- [ ] Complete the AGY/hyperplan review record. Any substantive post-review change receives a new review ID and fresh hashes.
