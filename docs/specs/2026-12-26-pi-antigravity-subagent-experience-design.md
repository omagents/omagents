# Pi Antigravity-Style Subagent Experience

- Status: draft revision 15 after native hyperplan round 3 (final-snapshot wait linearization incorporated)
- Date: 2026-12-26
- Scope: `@omagents/omagents-pi`, narrow shared Core policy/evidence metadata, and DSH native-subagent parity fixes
- Design currency: Pi 1.11.0 locally exercised; Pi 1.10.0 and 1.11.0 session format/lifecycle compatibility verified (the implementations differ only in `getSessionName()` caching); package support remains `>=1.10.0 <2`

## 1. Intent

Make Pi background subagents useful as a way to keep work out of the parent
context, not merely as one-shot processes. The product has three goals:

1. **Antigravity-style presentation.** Running lanes appear together above the
   editor, one row per lane, with an animated running indicator, green success
   and red failure states, current output, and a direct path to full details.
2. **Continuable local children.** A child is a resumable Pi session. Follow-up
   work uses the same child session and its accumulated context instead of a
   fresh process with a re-briefed prompt. A fork can inherit the parent's
   completed turns when warm context is useful.
3. **Small parent context.** Waiting is runtime-driven, results are bounded
   summaries plus opaque references, and a child that owns a skill task loads
   the skill itself instead of requiring the parent to load it first.

OpenCode already has native background children and follow-up rounds, so its
execution model does not change. DSH already has the same native capabilities;
this change fixes OmAgents' incomplete DSH activation tracking and inaccurate
one-shot policy rather than implementing a second DSH runtime.

## 2. Verified Current Behavior

### Pi

- `packages/pi/src/runner.js:buildChildArgs()` always uses
  `pi --mode json -p --no-session`; a settled child cannot be resumed.
- `packages/pi/src/contract.js` explicitly declares continuation, steer,
  resume, and input unsupported.
- The existing TUI already has an above-editor widget, running spinner frames,
  success/error/dim dots, one activity string per job, a pinned transcript
  preview, and `/ps history <job-id>` with a scrollable overlay. Activity is
  truncated, not a moving marquee. Active rows collapse after three jobs.
- Board jobs have closed execution states (`running`, `cancelling`, and four
  terminal states). Terminal execution state must never regress.
- `launch.previousJobId` and `childName` are already retained inside Core's
  durable job record and excluded from the public `JobDto`. No new public DTO
  field is required for lane linkage.
- Pi 1.11.0 supports `--session-id`, `--session-dir`, exact `--session <path>`
  resume, and `--fork <path|id>`. Pi 1.10.0 and 1.11.0 are session-format and
  lifecycle compatible (their implementations differ only in `getSessionName()`
  caching). A fresh `--session-id` emits a known warning on stderr; resume can
  silently create a new random session after a deleted/zero-byte TOCTOU file,
  so the runner must verify the emitted session header.
- Pi's fullscreen mouse dispatcher emits `click` only after a handled `press`.
  Widgets must not take editor focus; `/agents` must opt into viewport input
  and wheel handling explicitly.

### DSH 0.3

- Native `subagent` and `subagent_fork` return an activation immediately;
  `send_message`, `list_agents`, and `wait_agent` provide native continuation
  and event-driven waiting. The base composition permits eight active children
  and defaults delegation depth to one.
- `packages/dsh/src/host/subagent-tracker.ts:activationReference()` recognizes
  only `exec.name === "subagent"`, so fork activations are omitted.
- `NATIVE_CHILD_TOOL_NAMES` also omits `subagent_fork`; a definition without
  guidance metadata could bypass the unavailable-Board admission guard.
- Workflow member metadata arrives asynchronously through
  `workflow/agent-start` as `(info, { seq, label, phase?, childId })`; it has no
  `parentSessionId`. Native `subagent/start` supplies the parent and can arrive
  before or after that metadata. Native `subagent/start`/`subagent/end` remains
  the execution authority; `workflow/agent-end` and the workflow tool result do
  not settle a Board job.
- Core currently declares DSH continuation and input unsupported and tells the
  model that children are one-shot, contradicting the native tool guidance.

## 3. Product Contract

### 3.1 Lane and attempt vocabulary

A **lane** is one logical child conversation. An **attempt** is one actual
`pi --mode json -p` process performing one turn or follow-up on that lane.

- Every attempt is a normal Board job with its own job ID, attempt ID,
  artifacts, terminal outcome, and notification state.
- Every lane has a stable root job ID. The root attempt uses that job ID as the
  Pi child session ID. A follow-up attempt stores
  `launch.previousJobId = <previous attempt job ID>` and inherits the root's
  `childName`.
- The lane root is found by walking `previousJobId` links. Cycles, missing or
  pruned links, ambiguous names, and cross-parent links make only the affected
  lane broken (`resumable: false` with a bounded link diagnostic); healthy
  lanes remain readable. `send_message` to a broken lane fails closed.
- A settled attempt never becomes running again. A follow-up creates a new
  attempt; it does not reopen or rewrite the old attempt.
- A lane is **active** while any attempt is running or cancelling. A prepared
  follow-up is **queued** and may coexist with an active attempt. A lane is
  **idle** only when every attempt is terminal and none is queued. Idle is a
  derived UI state, not a new Core execution state.
- The lane projection includes `activeAttemptId` and `queuedAttemptIds[]` in
  addition to `attemptIds[]`, so queued attempts remain identifiable even when
  the lane itself is active and `tasks[]` still says `running`.
- A follow-up is admitted through the SessionBoard's per-lane FIFO with a
  `previousJobId`. Every durable Pi attempt (initial and follow-up) then uses
  real `onSpawn` PID evidence → `runner.start` → `recordStarted`; isolated legacy
  launches and keyed research keep their one-shot paths. The predecessor must
  exist in the same parent Session and lane chain. A second live process cannot
  admit a competing successor because it is read-only; there is no cross-process
  successor retry. Keyed research retry linkage is unchanged.
- Existing one-shot and trusted-research jobs are lanes with one attempt.
  Trusted `resultBinding` research jobs stay ephemeral and non-continuable;
  their result writer and artifact contract are unchanged.

This model preserves Board terminal semantics and still provides the
Antigravity/DSH experience of an idle child waking with its prior context.

### 3.2 Child session storage and degraded Boards

Ordinary `subagent` and `subagent_fork` children on a durable Session Board use:

```text
<PI_CODING_AGENT_DIR or ~/.pi/agent>/omagents/sessions/<parentSessionId>/
├── board.jsonl
├── session.lock
├── subagents/
└── transcripts/
```

The Session directory is created with mode `0700` and files with mode `0600` where
POSIX modes apply. Child sessions contain plaintext sensitive data and are not a
profile-wide artifact store. Legacy profile files are read-only history and are not
migrated.

- Fresh launch uses `--session-dir <subagents-dir> --session-id <root job ID>`.
  Session IDs must satisfy Pi's `/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/`.
- Resume resolves exactly one regular, non-symlink `*_<root job ID>.jsonl` beneath
  `subagents/`, verifies realpath containment and its header ID, and invokes
  `--session-dir <subagents-dir> --session <exact path>`. Missing, duplicate,
  unreadable, wrong-ID, or invalid sessions fail before spawn; resume never falls
  back to a fresh session.
- Fresh, fork, and resume verify the first emitted JSONL `type: "session"` header
  has `id === rootJobId`. A mismatch cancels the child and settles
  `SESSION_ID_MISMATCH`; it never runs as an empty fresh conversation.
- Resumed attempts inherit `header.cwd`; `send_message` has no `cwd` override.
- `board.jsonl` accepts only the current event schema. A truncated final line is
  ignored with a warning; malformed complete lines and future versions fail closed
  without rewriting the source.
- No automatic deletion or age-based GC is introduced. Cleanup uses Pi's session
  picker **All** view after reviewing the plaintext sessions.
- On an ephemeral or read-only Session Board, ordinary `subagent` keeps the legacy
  ephemeral `--no-session` behavior and reports `resumable: false`. `send_message`
  and `subagent_fork` return a specific persistence-degraded error and never write a
  session into another owner's directory. Trusted research always remains ephemeral
  and non-continuable.

### 3.3 Follow-up admission, ordering, and ownership

The model-facing tool is `send_message({ agent, message })`, where `agent` is a
lane root ID, attempt ID, alias, or unique `childName`.

- **Idle lane:** admit a fresh attempt immediately and resume the root session.
  Return its new Board job ID immediately.
- **Active lane:** admit a prepared follow-up job and retain its prompt only in
  this process's memory. It starts after the current attempt settles. Multiple
  follow-ups form a FIFO chain through `previousJobId`.
- A queued attempt is labelled queued (not running) in `/agents`,
  `parallel_status`, `contextBlock`, `/ps`, and `wait_for_jobs`; it has no
  process until its predecessor settles.
- Cancelling a queued attempt cancels only that prepared job with
  `not_created` evidence and removes it from the local start queue. Cancelling
  the active attempt does not implicitly cancel later queued messages.
- After a terminal outcome, the next queued attempt starts if its session is
  readable. Failure to resume settles that attempt as failed; it never falls
  back to fresh context.
- A parent restart reconciles an active or queued-but-unstarted attempt using
  existing restart rules. Because Board deliberately does not persist prompt
  text, an unstarted queued prompt is not replayed after a crash; its
  `interrupted` outcome tells the caller to resend. A started session can be
  continued from its last durable state **only when the preceding native writer
  is proven exited or not_created**. A `HOST_RESTARTED` attempt with unknown
  exit evidence leaves the lane non-resumable and any unstarted successor fails
  closed as above rather than being replayed.
- `send_message` is not mid-process steering. Pi `input` capability remains
  unsupported; `continuation` means a new attempt on the same session.

Correctness requires explicit ownership and serialization within one writer:

- A parent Session's live-PID `session.lock` admits one writer. A second live Pi
  process is a read-only observer and cannot launch, cancel, or queue follow-ups;
  there is no cross-process successor retry or remote queue drain. Dead or unreadable
  locks are taken over automatically. An unwritable config directory uses an
  ephemeral Board without durable continuation.
- A per-root, per-process promise-chain lock serializes `sendMessage`, queued start
  after settlement, queued cancellation, and disposal. Lock failures do not poison
  later queue entries. An idle follow-up starts its process before releasing the
  lane lock, so two same-tick calls cannot both spawn on one JSONL session; the next
  call queues behind the active attempt.
- A queued attempt starts only when every ancestor through `previousJobId` to the
  lane root is present, terminal, and native-writer safe: `nativeProcess` is
  `not_created`/`exited`, or `reaping.direct` is `exited` (or equivalent trusted
  proof). Unknown evidence never authorizes a blind resume. A missing or unproven
  ancestor blocks the chain and eventually fails the queued attempt with
  `ERR_PI_LANE_RECONCILE_REQUIRED` and `not_created` instead of hanging.
- `pendingLocalReaping` is independent of `handles`: it remains until safe reaping
  is persisted or `onReapingClosed` proves no further evidence can arrive. Reaping
  persistence and queue draining are awaited in that order, including during a
  blocked wait. A rejected write cannot strand the queue.
- Queued prompt text is process-memory only. Disposal or a parent restart settles
  unstarted work as `interrupted` with `not_created` and never replays it. A started
  session can resume only after its preceding writer is proven exited or
  `not_created`; terminal state alone is not proof of process-tree reclamation.
- Restart reconciliation is fail-open and Session-local. Active jobs without a live
  PID become `interrupted` with `HOST_RESTARTED`; terminal jobs never become running
  again. Research and degraded Boards retain one-shot `--no-session` semantics.

### 3.4 Parent fork without an in-flight turn

`subagent_fork({ description, prompt, name?, cwd? })` starts a fresh persistent
child whose initial session contains the parent's **completed turns only**.
The current in-flight user/assistant turn is never copied.

The implementation does not pass the live parent file directly to `--fork`:

1. Read the current active branch from `ctx.sessionManager.getBranch()` (or the
   persisted file when equivalent). Find the latest **turn-ending** assistant
   message: `message.role === "assistant"`, no `toolCall`/`tool_call` content
   block, and `stopReason !== "toolUse"`. Cut at the first user/custom-message
   turn after it; if none exists, drop any trailing assistant/toolResult turn
   but retain inter-turn system/model/compaction metadata. Always take one
   strict contiguous prefix `[0..cutoff)` of the branch, never delete an
   interior entry. With no turn-ending assistant (including a valid first-turn
   parent), retain only the initial pre-conversation system/model metadata.
2. Validate the kept entries: every assistant `toolCall` has a matching later
   `toolResult`; otherwise fail closed rather than re-chaining `parentId` or
   copying a partial turn. The staged history must contain no unresolved tool
   call and no current `subagent_fork` call. A strict prefix also preserves
   `compaction.firstKeptEntryId` references.
3. Require a genuinely persisted parent source (`isPersisted() !== false`), a
   regular source file, and a valid session header. A first-turn parent with no
   completed assistant is allowed and yields metadata-only context. An
   ephemeral parent, unflushed file, unreadable source, or invalid history
   fails before registering any job.
4. Split preparation from registration: `prepareFork()` validates and slices
   before a Board job exists; `materializeFork({ rootJobId, prepared })` runs
   only after root-ID allocation. The file is named
   `<fileTimestamp>_<rootJobId>.jsonl` (`timestamp.replace(/[:.]/g, "-")`) and
   opened with `--session`. Its header is exactly `{ type: "session",
   version: 3, id: rootJobId, timestamp: new Date().toISOString(),
   cwd: resolvedCwd, parentSession: resolvedParentFile }`, followed by the
   cleaned prefix. The original parent is never modified and lineage never
   points to a deleted staging file. If post-allocation materialization fails,
   `startAttempt` settles the allocated job as `failed` with `not_created`
   evidence, spawns no process, and releases the pending `childName`.

The fork prompt states only what is new. The child inherits completed entries,
not the current turn, and receives no synthetic `No result provided` tool
failures. Later attempts behave like any other lane.

### 3.5 Result and waiting contract

Core policy renders one shared contract for every host, with host-specific
facts where capabilities differ:

- Join only at a dependency or synthesis barrier, never after every dispatch.
- OpenCode and DSH end the turn when only waiting remains; native completion
  starts the next turn. Pi uses wake-on-idle in TUI or one `wait_for_jobs` call
  otherwise. Codex keeps native mailbox completion.
- A wait timeout permits one authoritative status read before another wait or
  cancellation. No `sleep` polling and no per-turn status loop.
- A lane brief names only verified paths and tools the child actually has;
  uncertainty is stated rather than invented.
- When a whole skill task is delegated, the parent matches the summary and
  instructs the child to load and follow the skill; the parent need not load
  the full body first.
- Automatic result delivery is a bounded summary (the existing 4096-byte DTO
  preview ceiling) plus lane/attempt identity and artifact/transcript
  references. Full output, logs, and reports stay on demand through
  `read_artifact` or `subagent_log`. Cross-lane handoffs pass references rather
  than copied reports.
- `parallel_status.tasks[]` remains the unchanged public `JobDto` list. Pi adds
  a separate top-level `lanes` projection for attempt linkage and resumability,
  including `activeAttemptId` and `queuedAttemptIds[]`. Queued IDs are the
  union of locally queued attempts and remote nonterminal attempts with
  `admission === "prepared"` and a local queued entry; an orphan gets its
  diagnostic instead of a queued label. Real `started` evidence moves that
  attempt out of the queued set.
- `/ps` and `contextBlock` use the same concise Antigravity-style roster and
  queued identity, not Core's Markdown pipe table with full UUIDs. Full IDs
  remain available only in model-facing DTOs.

`wait_for_jobs` accepts a lane root or any attempt reference. It subscribes to
local Session events before resolving its initial selection and re-resolves on
each later event, so an admitted follow-up cannot be missed. There is no RPC
mirror or remote refresh confirmation latch.

- Selecting a lane selects **all currently nonterminal active and queued
  attempts on that lane**, so it returns `settled` only when the lane is idle.
  Lane-scoped references are re-resolved on every refreshed Board revision.
  When the selection first appears idle, the wait synchronously re-resolves on
  the **final in-memory snapshot after local event delivery**. That snapshot is
  the settlement linearization point: every admission ordered before it is
  included, while admissions after it are new work rather than omissions. A follow-up admitted after the wait began is therefore included;
  an active attempt settling while another queued attempt remains does not end
  the wait, and cancelling a queued attempt while another is active does not
  end it either. Attempt-only references keep their fixed-ID semantics.
- Omitted `jobIds` selects all currently active/queued **lanes** dynamically,
  including attempt #2+ and newly admitted lanes, rather than capturing a
  fixed set of non-root attempt IDs.
- `sendMessage`, `laneStatuses`, and `parallel_status` await
  `board.refresh?.()` before reading. `updateReaping` deliberately keeps
  `{ notify: false }`, so a late exit cannot be observed through an unrelated
  mutation; the explicit refresh obtains it. A remote-queued attempt behind a
  pre-exit terminal ancestor fails closed immediately, then can be resent
  after the refresh proves the ancestor exited.
- Lane-scoped waits retain `observedAttemptCount` and a deterministic bounded
  projection of at most 32 observed attempts, plus `omittedAttemptCount`.
  Current nonterminal selection stays exact for settlement, while result rows
  and running aliases have independent caps/counts. The projection favors the
  latest attempts and recent failures (including failed `J1` followed by
  completed `J2`) and never grows wait memory or the final tool result with
  attempt cardinality. Historical attempts beyond the projection are read via
  existing bounded status/transcript calls. `formatResult` computes active and
  terminal counts from exact `activeAttemptCount`/`observedAttemptCount`, never
  by subtracting a capped running array from a capped jobs array.
- A root job ID, root alias, or `childName` is a lane reference. A non-root
  attempt ID or alias is an attempt-only reference. An attempt-only reference
  to an already terminal attempt returns `settled` immediately with that
  attempt's bounded failure digest even if the lane has newer active work. An
  idle lane reference returns `settled` with its latest attempt status.
- Omitted `jobIds` with no active/queued attempts returns `no-active` and tells
  the caller not to wait again.
- Queue state and failure digests stay bounded and partial TUI updates never
  enter model history.

Every terminal attempt still records a normal pending outcome. To avoid an
unnecessary parent turn in a continuous follow-up chain, wake-on-idle is
suppressed only when that same lane immediately starts a queued attempt; all
outcomes remain pending and are included in the next Board note. Other lanes'
wake behavior is unchanged. A request-manifest test proves marquee ticks and
queue transitions never shift the cached history prefix.

### 3.6 Why not a long-lived RPC child in this revision

One process per attempt is an intentional substitute for a long-lived RPC
child. It reuses the existing supervised JSONL runner, reaping evidence,
artifact ownership, and immutable terminal jobs. The documented differences
are:

- no mid-turn steering: active follow-ups queue until the current process exits;
- each follow-up pays process startup and loses ephemeral process state such as
  background shell jobs or in-memory tool state;
- each follow-up has a new Board job, transcript, and terminal notification;
- continuation requires a readable persisted session and durable Board;
- resumed attempts keep the lane's original working directory.

A long-lived RPC runtime may be evaluated later if real mid-turn steering is a
requirement; it is not silently emulated here.

## 4. Antigravity-Style Pi UI

### 4.1 Above-editor live widget

The existing widget remains non-modal and produces no model context.

- Every active lane gets one row; the current hard cap of three active rows is
  removed. Terminal lanes retain at most three recent rows until the next
  parent `agent_start`.
- `formatWidgetLines(model, width, theme, { maxLines })` receives a
  viewport-derived bound (`tui.terminal.rows` when available, with the existing
  bounded fallback). Only physical overflow produces `+N more`; it never
  silently pushes the editor out of a short terminal.
- Running/cancelling uses animated spinner frames; queued uses a distinct dim
  waiting glyph; completed uses a green dot; failed uses a red dot;
  cancelled/interrupted and non-continuable terminal rows use dim.
- Each row shows `childName ?? alias`, elapsed time, and current activity.
  Activity remains ANSI-stripped and credential-redacted.
- `marqueeActivity(text, frame, width)` moves a bounded window across activity
  using the same 250 ms frame clock as the spinner. Width is display-cell based
  (CJK/emoji safe), short text stays still, and no per-row timers are created.
- Every render records `lineTargets[y] = laneId | null`, including overflow
  lines. Mouse handling never assumes `y === laneIndex`. Widget pinning is
  retired: `/ps <job-id>` opens rich detail rather than adding preview rows or
  a pin hint, and this interaction change is recorded in the migration doc.
- On left-button `press` over a lane row, the widget records `pressedLaneId`
  and returns `{ handled: true, render: false }` without focus. On `click`, it
  opens details only when the pressed and clicked lane IDs match. `release`
  does not clear the pressed ID (Pi dispatches release before click); it is
  cleared on click, a new press, or drag. Drag-away, right-click, and wheel do
  not open details.
- `/agents` is the primary discovery hint. `/ps` and `/ps history` remain
  compatible. Keyboard commands work in every mode; no mouse-only feature is
  required.
- Human output never presents raw JSON/NDJSON. `parallel_status` remains a
  model-facing JSON tool, but `/ps`, `/agents`, detail views, and non-TUI
  fallbacks render aligned plain text and formatted transcript entries.
- Full job IDs never appear in list rows or the widget hint. Names are primary;
  a short attempt ID is optional secondary metadata in details only. The old
  `/ps <job-id> pin · /ps history <job-id> history` hint is removed.

### 4.2 `/agents` panel and details

`/agents [job-id]` opens a custom interactive view preselected to the optional
lane. Its visual structure follows the useful part of Antigravity's CLI board:
a restrained accent title, one horizontal separator, clear `Roster` and
`Transcript` sections, and one compact shortcut footer. It is not a JSON dump
or a wall of command hints.

- Wide terminals (at least 100 cells) use a two-pane layout: a 32-cell roster
  on the left and the selected transcript on the right. Medium terminals
  (70–99) use a short roster above the transcript. Narrow terminals use one
  column with Enter opening a full-screen detail. `/agents` passes explicit
  `overlayOptions` (`width: "100%"`, `maxHeight: "88%"`, `anchor: "center"`,
  `margin: 0`) so the full-width backdrop clears underlying history while the
  bounded-height panel keeps the wide layout readable; Pi's default 80-column overlay cannot disable the wide
  layout. `/ps history` receives the same explicit sizing and a
  terminal-height-derived page budget with a short close hint, replacing its
  fixed 15-entry page and default-width clipping.
- Column priority is glyph → readable name fragment → elapsed → activity.
  Widget names are capped at 20 cells; the 32-cell wide roster caps names at
  14 cells (always preserving elapsed and at least four activity cells when
  present); medium caps at 18; narrow ellipsizes to the remaining row width.
  Activity is omitted only when fewer than four cells remain. A valid 32-cell
  `childName` therefore cannot push elapsed/activity out of the roster.
- The overlay has deliberate framing: top/bottom rules or a muted border,
  inner padding, an exact-width vertical pane divider with an ANSI reset, and
  `selectedBg` on the selected roster row. Color and CJK content never bleed
  through the divider or composite into background chat.
- The header is `Subagents · <active> active · <queued> queued`, followed by
  one separator. Roster rows align glyph, name, elapsed time, and moving
  activity; recent terminal rows are visually secondary. Empty and error
  states get one readable sentence, not an empty JSON object.
- Detail headers show `childName ?? alias`, state, attempt number, resumability,
  and queued count, with a live bounded transcript and follow/scroll controls.
  The transcript selects the **active/cancelling attempt** when a follow-up is
  queued and the latest terminal attempt when idle. A dedicated human formatter
  renders `HH:mm:ss` timestamps, readable kind/role labels, and humanized tool
  summaries (`command`, `path`, `pattern`, `query`, `description`, or compact
  `key=value`) rather than raw JSON. Summaries are captured before destructive
  argument truncation; malformed or truncated arguments render an explicit
  `arguments truncated/unavailable` label, never serialized JSON. Model-facing
  `subagent_log` keeps its existing schema. IDs longer than eight characters
  are shown only as an optional short-ID metadata line.
- Every truncation, wrap, marquee window, and pane pad uses one shared
  grapheme-cluster pipeline. ZWJ, modifier, variation-selector, and keycap
  sequences are atomic; no UTF-16 surrogate or grapheme is split. The existing
  UTF-16 activity boundary is replaced, not patched only in the marquee.
- In split views, roster has initial focus; arrows/`j`/`k` navigate the focused
  pane, `PgUp`/`PgDn` always scroll the visible transcript, `Tab`/Enter switches
  focus, `f` toggles follow, `c` enters `confirm-cancel` (`y`/`n`), and Escape
  returns from transcript to roster or closes from roster. Narrow Enter opens
  full-screen detail and the first Escape returns to roster.
- Mouse clicks and `wheelDelta` are routed by pane geometry (x in wide, y in
  medium), using the exact same rendered bounds as keyboard focus. Selection
  and details use structural two-phase `handleMouse(event)` without importing
  Pi or `pi-tui` packages. `capturesViewportInput: true` plus explicit wheel
  handling keeps fullscreen scrolling out of the background chat.
- `/ps` without arguments renders the same concise roster summary in plain
  text, without JSON or full job refs. `/ps <job-id>` opens the rich detail
  instead of printing a pin command; `/ps history <job-id>` retains its
  formatted full-history view with timestamps and humanized tool summaries.
- `c` captures the exact attempt ID, lane ID, name, attempt number, execution
  state, and `queueState: "active" | "queued"` in the confirmation. `y`
  revalidates inside `withLaneLock(laneId)` and cancels only that exact attempt
  in that exact queue state; if it settled, started, or otherwise changed,
  nothing is cancelled and a fresh confirmation is required. When active and
  queued attempts coexist, the user can choose which one to cancel. Repeated
  `y` still produces at most one cancellation call.
- `/send <job-id> <message>` is the human follow-up path, so the overlay does
  not need a second text editor.
- Non-TUI output is bounded readable plain text, with no overlay or mouse
  assumptions.

One shared single-flight overlay guard covers widget clicks, `/agents`, and
`/ps history`; double-click or repeated commands cannot stack overlays.
Opening details never acknowledges a model notification, changes Board state,
or injects a message. Overlay, session switch, and shutdown cleanup are
repeat-safe. Mouse support degrades to keyboard-only in regular mode.

Visual acceptance includes captured output at 40, 80, and 120 cells with CJK,
ZWJ/modifier emoji, 32-cell names, and long/truncated arguments: aligned
columns, no clipped glyph or grapheme, no raw JSON, no full job ID, and one
consistent theme-token color language. Snapshot tests cover these layouts
before real-Pi screenshot review on **both Pi 1.10.0 and 1.11.0**, including
bounded heights, `/ps history`, mouse/keyboard focus, and non-TUI fallback. If
one version cannot satisfy the interaction contract, the package floor changes
deliberately with migration documentation rather than an unsupported claim.

### 4.3 Explicitly not copied

Antigravity's token-heavy narrator and monitor agents, generic swarm message
board, fixed verifier ratio, arbitrary workflow script runner, and mandatory
coordinator methodology are not adopted. There is no second scheduler or agent
loop. Ordinary lanes use the existing Board and native Pi processes.

## 5. Core and DSH Changes

### 5.1 Core policy and runtime evidence

Add canonical `message` and `fork` base tools so Pi's live tools and policy stay
in parity:

- Pi: own `send_message` and `subagent_fork`; continuation is supported only
  with a durable session store. Pi `input` stays unsupported because active
  follow-ups queue rather than steer.
- DSH: native `send_message` and `subagent_fork`; continuation and native input
  are supported when the corresponding native hooks are present.
- OpenCode V1/V2: native completed-child follow-up, without claiming a running
  steer channel or a separate parent-fork primitive.
- Codex: native V1 `send_input`/resume and V2 `followup_task` semantics; no
  separately proven `subagent_fork` equivalent.

`TOOL_OPERATIONS.message` and `fork` use continuation evidence. The
continuation check keeps the existing `native` versus `one-shot` vocabulary;
`native` now means another round on the same child conversation, including
Pi's separate-process attempts. `renderSection()` and `renderDeclaration()`
must actually render native message/fork lines (not merely add an unreachable
`nativeLine` branch) while staying within the resident-size budget.

Runtime evidence is wired through `packages/core/src/evidence.js`,
`packages/pi/src/runtime.js`, `packages/pi/src/board.js`, and
`packages/dsh/src/host/runtime.ts`. Durable Pi proves continuation through tool
activation, `board:durable`, and session-store availability; isolated Pi
resolves `continuation: "unsupported"` and its tools fail closed. DSH proves it
through native `subagents.sendMessage`/control availability; without that hook
it is likewise unsupported. Static resident prompts still render from static
host metadata, while validating a degraded runtime against that full static
policy intentionally throws `ERR_HOST_TOOL_POLICY_INCOHERENT` rather than
claiming continuation. Tests assert successful policy/audit resolution for
durable Pi and DSH-with-hook, and the explicit incoherence error plus failed
`assertCapability()` for isolated Pi and DSH-without-hook.

Update `PI_CHILD_LIFECYCLE`, `PI_CONTRACT_VERSION`, DSH child facts, and
`DSH_SUPERPOWERS_TOOL_MAPPING` with `subagent_fork` and `send_message`. Pi's
tool descriptions and Board notes must not contradict that policy.

### 5.2 DSH activation parity

- Accept both `subagent` and `subagent_fork` activation results in
  `activationReference()`, resolving the returned name to the durable child ID
  exactly as the existing subagent path does.
- Add `subagent_fork` to `NATIVE_CHILD_TOOL_NAMES` so even a definition without
  guidance metadata is denied when the Board is unavailable.
- Observe `workflow/agent-start` inside the existing tracker activation without
  injecting `workflowEngine` (profiles without that plugin must still work).
  Store `{ childId, label, seq }` keyed by `childId`; resolve `parentSessionId`
  from the matching native `subagent/start` (or retained orphan end).
- Support both event orderings (`subagent/start` before workflow metadata and
  vice versa), plus native end before late workflow metadata. Record an orphan
  end only when `!runs.has(info.runId)` (a genuinely missed start); an already
  observed start must not enqueue a duplicate pending run. Orphan ends are also
  indexed by `childId` (with their parent retained), so late metadata can
  resolve the parent. Bind one job with `description = label`; only native
  `subagent/end` settles it.
- Ignore `workflow/agent-end` and workflow tool results for terminal settlement.
- Extend existing lifecycle, recovery, cancellation, and browser composition
  tests rather than adding a second tracker.

## 6. Session event and owner-liveness contract

SessionBoard keeps the public Core DTO/result contracts unchanged while replacing
profile-wide RPC ownership with a small Session event log:

- `launch`, `started`, `cancelling`, `terminal`, `injected`, and `reaped` events are
  appended to `board.jsonl`. Each event carries the parent/job/attempt identity and
  only sanitized public fields; prompt text is never persisted in the Board.
- `openSessionBoard()` replays the current schema, ignores only a truncated final
  JSONL line with a warning, and rejects malformed complete lines or future versions
  without rewriting the source. Reopening a Session reconciles unfinished jobs to
  `interrupted` with `HOST_RESTARTED` when no live PID proves the child is alive.
- `session.lock` is a live-PID guard. A live second opener is read-only; a dead or
  unreadable lock is taken over automatically. No operator repair flow or
  `recovery_required` state is introduced. An ephemeral fallback never claims durable
  continuation.
- The Board adapter owns per-lane FIFO admission, dynamic waits, local transcript
  writes, and native cancellation. SessionBoard itself has no remote RPC, peer-owner
  registry, or cross-process writer consensus.
- Raw artifacts and transcripts remain Session-local and authorized on every read,
  with byte offsets and a 64 KiB page limit. Research registration, dispatch,
  completion, sealed plans, digest checks, and Linux pinned reads retain their
  existing fail-closed contracts.

These changes are covered by SessionBoard replay/lock tests, Pi lifecycle tests, and
real Pi acceptance on the supported host versions. No public DTO, result, artifact,
or durable Board schema field is added.

## 7. Compatibility, Privacy, and Failure Rules

- No Core `JobDto`, result, artifact, or durable Board schema change. Lane links
  reuse `launch.previousJobId` and `childName`; top-level `lanes` is additive
  Pi-specific status evidence, not a second job projection.
- Existing jobs without links remain valid one-attempt lanes. Old Board files
  need no migration and are never rewritten for this feature. Pruned links are
  isolated per lane and never take down status/UI for healthy lanes.
- This is a **semantics-changing** feature: ordinary durable Pi children now
  persist sessions and accept follow-ups. A semantics-migration document lists
  every intentionally changed test expectation; research and legacy isolated
  behavior are excluded.
- Prompt text remains absent from Board persistence. Child sessions do contain
  prompts and tool output in plaintext; documentation and doctor health point
  to their lifecycle without printing contents.
- Session and transcript reads use the existing parent/job authorization.
  Unknown and out-of-scope references have the same not-found result.
- Physical session paths, environment values, credentials, and arbitrary child
  output never enter system prompts or resident context.
- UI failures degrade to `/ps` bounded text and existing diagnostics, never
  stderr and never a fabricated child outcome.
- All new path code uses Core `platformPath`; no direct `node:path` import is
  added. Atomic durable replacements use Core `atomic-fs` where applicable.
- No host package import is introduced: components implement keyboard and mouse
  interfaces structurally through objects supplied by Pi.
- Pi 1.10.0 and 1.11.0 session format/lifecycle compatibility is pinned by
  source inspection (only `getSessionName()` caching differs); real interactive
  acceptance is performed on **both 1.10.0 and 1.11.0**. The package floor does
  not silently change.

## 8. Acceptance Evidence

The feature is complete only when all of the following are demonstrated:

1. Unit tests cover lane linking, missing/cyclic/pruned predecessors with
   per-lane isolation, scope isolation, one-shot compatibility, and unchanged
   public DTOs.
2. Runner/session tests pin fresh/resume/materialized-fork argv, exact-path
   resume, missing/duplicate/symlink/wrong-ID/zero-byte refusal, session-ID
   validation, and `SESSION_ID_MISMATCH` on an emitted wrong header.
3. Fork tests include a multi-tool in-flight parent (`read` → result →
   `subagent_fork`) and a valid first-turn parent. They prove strict prefix
   truncation, preserved metadata/parent IDs, an ISO header timestamp and
   canonical filename, no unresolved tool calls, no synthetic failures, and
   loadability through a test-only real `SessionManager.open()` integration
   without importing the host in product code.
4. Board tests cover immediate resume, two same-tick idle follow-ups with one
   initial process, FIFO queued follow-ups, queued cancellation, read-only
   second openers, dead-lock takeover, torn-line/future-version replay,
   drain-before-dispose with zero late spawns, graceful disposal with
   `not_created`, real PID/start evidence, late `recordReaping` exit unblocking
   a blocked wait, fail-closed unknown-native queued disposition without
   hanging, writer-safe restart resume through the real SessionBoard, and
   research isolation.
5. Tool/policy tests cover `send_message`, `subagent_fork`, name reservation,
   lane-aware waits/status (active+queued, follow-up admitted after the wait
   began, omitted IDs on attempt #2+, the final local snapshot as settlement
   linearization point, observed-attempt union with failure digests, and
   explicit attempt-only terminal), bounded results, runtime capability/live-tool
   parity, and cache-safe prompt placement.
6. Viewer tests cover all active rows, viewport bounds, glyphs, CJK-safe
   marquee, `lineTargets`, two-phase `press`→`release`→`click`, drag-away
   no-op, double-click single overlay, explicit overlay width/height options,
   unclipped footer, pane-aware focus/mouse geometry, human timestamps/tool
   summaries with no raw JSON or full UUIDs, cancellation confirmation,
   active-attempt transcript selection, and non-TUI fallback.
7. DSH tests cover fork activation, both workflow event orderings, late
   metadata after native end without a duplicate pending run, no settlement
   from `workflow/agent-end`, cancellation, process-local recovery,
   storage-failure Fail-Open, and activation without `workflowEngine`.
8. Automated wake tests pin same-lane queued suppression, and a
   request-manifest test proves 250 ms marquee ticks and queue transitions do
   not invalidate the cached prefix.
9. Real interactive acceptance on **both Pi 1.10.0 and 1.11.0** exercises at
   least two parallel lanes, moving output, click/Enter details, queued and
   immediate follow-up, parent-fork, writer-safe restart resume, cancellation,
   and session cleanup. The real `SessionManager.open()` fork-load check runs
   on both versions. This manual evidence is separate from offline unit/packed
   gates and never required from CI without credentials.
10. The full project gate runs in the documented order: format/static checks,
    build/typecheck, full tests, `test:eval -- --suite all`, offline seal,
    pack, packed installs, and browser composition when DSH/UI surfaces change.
11. AGENTS.md, the Pi guide, all five root READMEs, and CHANGELOG describe the
    new session persistence, continuation, UI, privacy, and migration behavior
    in the same change.

## 9. Review and Convergence Process

1. Parent self-review checks spec coverage, interface consistency, test
   proportion, platform rules, cache invariants, and semantics migration.
2. **AGY (Antigravity) independent review:** use `agy --print` read-only against
   the canonical spec/plan. Classify each finding, verify it against source,
   adopt/reject with evidence, revise, and repeat until AGY reports no blocker
   or high-severity unresolved issue and remaining limitations are explicit.
3. **Normal hyperplan review:** select only risk-justified native lenses
   (concurrency/lifecycle at minimum). Freeze the spec/plan and cited source
   hashes, adjudicate findings, and rerun AGY on any substantive revision.
4. Record AGY rounds, rejected suggestions with rationale, hyperplan
   adjudication, residual limitations, and final spec/plan SHA-256 in
   `docs/specs/2026-12-26-pi-antigravity-subagent-experience-review.md`.
5. The human reviews the final plan before implementation. No commit, push,
   tag, or publish is part of this planning task.
