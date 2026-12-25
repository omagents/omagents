# Pi Subagent Transcript Visibility

- Status: approved (implemented)
- Date: 2026-12-25
- Scope: `@omagents/omagents-pi`, small additive Core artifact/Board-Service and tool-policy metadata changes, and Pi documentation
- Size: project (one host subsystem plus narrow Core support)

## Intent

A Pi parent launches background children with `subagent`. Today the parent and
the human cannot see what a child is doing while it runs, and a failed child
leaves the parent with only an error code. The parent model cannot diagnose and
repair a failed child without reading opaque raw artifacts. The goal is to make
the child's actual input, tool calls, tool results, assistant output, stderr,
and terminal error visible:

- to the parent model while running, on failure, and on demand;
- to the human in the Pi TUI, live above the editor without blocking input,
  and through an on-demand history view;
- without changing Core's `JobDto`, durable Board schema, child process
  semantics, provider-prompt history-prefix caching, or other hosts' tools/UI.

## Current Behavior (verified)

- `buildChildArgs()` runs `pi --mode json -p --no-session`. Child stdout is the
  canonical Pi JSON event stream (`json.md`: session header, `message_start`,
  `message_update` deltas, `message_end`, `tool_execution_start/update/end`,
  `turn_end`, retries, compaction, `agent_end`, `agent_settled`), which contains
  the prompt, assistant text/thinking, tool arguments, tool results, and errors.
- `runner.js` parses every stdout record but forwards only `message_end` to
  `onEvent`; `tools.js` does not pass `onEvent` to `board.launch()`, so running
  activity is discarded. `jsonl.js` text mode forwards no decoded text to any
  callback.
- Durable jobs write stdout/stderr artifacts, but they become readable only
  after settlement (`ArtifactStore.readArtifact` accepts only `referenced` or
  `link_pending`). Failure terminal events carry no `resultSummary`, so
  `resultPreview` is empty; the Board note adds only `error.code`/`message`.
  Isolated (in-memory) boards write no artifacts at all.
- `--no-session` means no persisted child session exists to open natively.
- `/ps` shows only the table plus 500 chars of result preview; `wait_for_jobs`
  returns alias/state/elapsed only; `parallel_status` exposes the public DTO
  including artifact refs, but raw JSONL is not human- or model-readable.
- There are two launch paths: `board.launch()` (the `subagent` tool) and
  `board.launchKeyed()` (trusted research). `settle()` currently calls
  `board.recordResult()` for the runner result, which races with
  research ingestion's own `recordResult()` for `resultBinding` jobs.

## Goals

1. Record a bounded, normalized, ordered transcript for every child launched by
   this process on either launch path: launch input/metadata, user prompt,
   assistant text/thinking, tool calls with arguments, tool results, stderr,
   lifecycle/errors, and the terminal error.
2. Keep the full raw stdout/stderr artifacts unchanged as canonical evidence.
3. Make the transcript readable by the parent model:
   - a small automatic failure digest in the Board note/wake path and
     `wait_for_jobs` results (local-process transcripts only);
   - a new read-only `subagent_log` tool for on-demand slices, with bounded
     pagination and filters, including cross-process terminal artifacts.
4. Make the transcript visible to the human in Pi:
   - a persistent live component above the editor as the primary surface,
     leaving the editor and input queue usable at all times;
   - `/ps <jobRef>` pins that job expanded in the live panel;
   - an on-demand scrollable overlay for full history (`/ps history <jobRef>`);
   - bounded text fallback in non-TUI modes.
5. Keep all transcript content inside the existing job-scope authorization
   boundary and the ArtifactStore lifecycle/quotas.
6. Preserve existing timeout, cancellation, reaping, notification, wake,
   history-prefix prompt-cache, and startup-silence contracts.

## Non-goals

- No Core `JobDto` or durable Board/artifact record schema change; no new durable
  Board fields and no shared live-progress channel. Adapter enrichments on
  `parallel_status` stay outside `tasks[]` (see §4).
- No child session persistence: `pi --mode json -p --no-session` is unchanged.
- No full transcript injected automatically into the parent context; only a
  bounded failure digest is automatic, everything else is on demand.
- No changes to child prompt, model/thinking inheritance, environment,
  cancellation, retries, or provider request behavior.
- No changes to OpenCode, Codex, or DSH behavior, tool surface, or UI (their
  resident tool-policy text gains one explicit unavailable line for the new
  base tool; see §7 and §8).
- No live transcript for another Pi process's running job; cross-process reads
  work after terminal settlement through the durable transcript artifact.
- No transcript backfill for jobs created before this feature or settled by
  host-restart reconciliation without a parent process to finalize it.
- No completed-research typed-result change: `resultBinding` completed jobs keep
  research ingestion as the sole result writer and keep the transcript
  in-memory only (see §3/§6).

## Anti-goals

- A second full-copy log file under the profile that bypasses artifact
  ownership, quotas, or GC.
- Feeding raw multi-megabyte JSONL or full tool outputs into the model context.
- Transcript write failures turning a completed job into a failure, or a
  transcript failure silently reported as success evidence.
- UI calls that inject messages/context, print to stderr, block typing/queued
  input, or alter the cached request history prefix (the failure digest stays in
  the existing request-tail Board note).
- Fabricated transcript entries or fabricated success/error claims when no
  transcript exists.

## Approaches

### A. Persist child sessions and open natively (not chosen alone)

Drop `--no-session`, give each child a dedicated session file, and point the
human at `pi --session <path>`. Full fidelity and native rendering, but no live
in-TUI visibility and no model-readable interface; adds session storage and
retention policy. Rejected as the primary approach; may be layered later.

### B. Adapter-owned normalized transcript + model read surface + non-modal TUI (chosen)

Normalize the existing JSON record stream into a bounded transcript in the Pi
adapter, keep a live in-memory copy, finalize a bounded derived transcript
artifact at settlement, and expose it through one shared read layer used by
`subagent_log`, the failure digest, `parallel_status`/`wait_for_jobs`
enrichments, `/ps`, the live above-editor component, and the history overlay.
No Core Job DTO/schema changes; the transcript artifact rides the existing
artifact pipeline and authorization with two narrow Core additions (exact-size
in-memory write reservation and a trusted abandonment RPC for failed settlement
cleanup).

### C. Core-level progress fields and shared transcript store (rejected)

Would give all hosts and cross-process live progress, but requires durable
Board schema/DTO changes, cross-host client updates, governance baseline
updates, and a much larger release. Not needed for the Pi requirement.

## Design

### 1. Normalized transcript model (`packages/pi/src/transcript.js`)

A pure, host-import-free module owns normalization, bounds, sanitation,
formatting, and serialization. Every record is one JSON object:

```json
{
  "v": 1,
  "seq": 7,
  "ts": 1733234401000,
  "kind": "tool_call",
  "toolCallId": "call_abc",
  "toolName": "bash",
  "args": "{\"command\":\"npm test\"}",
  "truncated": false
}
```

Record kinds and content:

- `meta` (seq 0, pinned): `jobId`, `description`, `model`, `thinking`, `cwd`
  from the launch request; never prompt text.
- `user` (seq 1, pinned): the launch `prompt` seeded at start (so input exists
  even if the child emits nothing), with `originalBytes`, `truncated`, and
  `promptSha256` of the complete raw prompt. A stream user message is skipped
  only when its complete content SHA-256 equals `promptSha256`; a different
  later user message is recorded.
- `message` (`role: "assistant"`): final assistant text (text blocks joined),
  bounded thinking text, `stopReason`, optional `errorMessage`, optional usage
  summary (`input`/`output` tokens). Assistant `toolCall` blocks are not copied
  here; `tool_call`/`tool_result` records are canonical.
- `tool_call`: `toolCallId`, `toolName`, bounded serialized `args` from
  `tool_execution_start`.
- `tool_result`: `toolCallId`, `toolName`, `isError`, optional `durationMs`,
  bounded text extracted from `result.content` text blocks (images/binaries are
  represented by type+size summary, never bytes).
- `stderr`: bounded decoded text from the child's stderr stream.
- `error`: `code`/`message` from the terminal classification.
- `lifecycle`: significant non-message events only: `agent_start`,
  `agent_settled`, retry (`auto_retry_*`), compaction start/end summary, parser
  problems (`JSONL_*`, `STDIO_OVERFLOW`) as bounded summaries.

Event normalization rules:

- Ignore `message_start`, `message_end` with `role: "toolResult"` (duplicate of
  `tool_execution_end`), `turn_end`, `agent_end` (avoid copying its full
  `messages` history), `queue_update`, `entry_appended`,
  `session_info_changed`, and `thinking_level_changed`. Session header may
  contribute `cwd` to `meta` only.
- `message_update` deltas are never appended as entries. They update only an
  ephemeral live activity snapshot: `text_delta`/`thinking_delta` update the
  streaming text tail; `toolcall_start` records `{contentIndex → {id, toolName}}`;
  `toolcall_delta` carries only `contentIndex` and resolves its active tool via
  that map (safe for concurrent tool calls); `toolcall_end` carries the complete
  tool call. `message_end` clears the assistant streaming map and replaces the
  activity with the final message. `tool_execution_update` updates live activity
  only; `tool_execution_start`/`tool_execution_end` append records.
- `stderr` capture is adapter-local and independent of `jsonl.js` artifact
  parsing: the runner passes raw stderr chunks to the transcript handle, which
  decodes with a streaming **non-fatal** `TextDecoder("utf-8", { fatal: false })`,
  coalesces bounded chunks, flushes at stream end, and stops accepting output
  once the handle is frozen, overflowed, or terminal. Raw stderr artifact bytes
  and `jsonl.js` behavior stay unchanged.

Bounds (named constants in `transcript.js`, testable):

- per-field UTF-8 byte caps: user/assistant text 8 KiB, thinking 2 KiB, tool
  args 2 KiB, tool result text 4 KiB, stderr chunk 2 KiB, error message 1 KiB;
  a truncated field carries `truncated: true` and its original byte count.
- per-record serialized cap 16 KiB; a record exceeding it is truncated to fit
  with a truncation marker.
- document cap `MAX_TRANSCRIPT_DOCUMENT_BYTES = 512 * 1024`; the metadata header
  is reserved up to `TRANSCRIPT_META_MAX_BYTES = 4096`, and the record ring is
  capped at `512 KiB - 4096` serialized bytes or 1000 records, whichever is
  reached first. The final serialized document (header + records) is asserted
  `<= 512 KiB`; the header includes `droppedEntries`, schema version, and the
  bounded launch metadata. `meta` and seeded `user` records are pinned and never
  evicted; eviction skips them and drops the oldest other records. `seq` stays
  monotonic so cursors remain stable.
- display sanitation (see §6): every string leaving the adapter to the model,
  Board note, widget, viewer, or `/ps` passes ANSI/control-sequence stripping
  and credential redaction before formatting; stored records and the transcript
  artifact keep bounded raw text, and only display projections sanitize.

Failure digest formatter (also in `transcript.js`): deterministic, bounded to
at most 10 lines / 1200 UTF-8 bytes per job, built from the terminal error code
and message plus the last relevant transcript entries: last failed tool call or
last tool call (`name`, args tail, result error/summary tail), last stderr
line, last assistant text tail, and a hint to call `subagent_log`. Each field is
individually capped and uses the display sanitation rules. It never includes
bytes not present in the transcript/error.

### 2. Capture pipeline, freeze, and live activity (`runner.js`)

- `runner.start()` gains internal collector callbacks for every parsed stdout
  record and raw stderr chunks, in stream order. Existing `onEvent` behavior for
  `message_end` stays unchanged for current callers.
- `board.launch()` and `board.launchKeyed()` both create one transcript handle
  per job (seeded with meta/user) and pass it to the runner. The handle tracks:
  bounded entries + ring metadata, current live activity `{ seq, updatedAt,
text, toolName, toolCallId, isError }`, and a `revision` counter.
- `runner.emitTerminal()` calls `handle.freeze()` synchronously **before**
  invoking `onExit()`, so no queued parser write can append after terminal
  classification (including early-terminal `CHILD_TIMEOUT`/`SPAWN_FAILED`/
  `SUPERVISOR_*` paths). Late bytes still reach the raw stdout/stderr artifacts
  but are ignored by the frozen transcript.
- Collector errors are contained: a collector failure disables further transcript
  recording for that job and records one `ERR_PI_TRANSCRIPT_CAPTURE` diagnostic;
  it never throws into parsing, stream backpressure, timeout re-arming,
  classification, or reaping.
- Activity updates are coalesced through one adapter-level notification hub
  (`subscribeActivity(listener)`), shared by `wait_for_jobs` partial updates and
  the TUI component. No per-delta timers, no polling of the Board or child.
- No transcript artifact writer lives in the runner and no runner settlement or
  timeout branch changes.

### 3. Persistence and settlement ordering

The adapter (not the runner) writes the transcript artifact during Board
settlement from the frozen snapshot. `board.launch()`/`launchKeyed()` retain the
handle, artifact owner, and hostAttemptId for settlement.

Settlement sequence (replaces the current unordered `markTerminal` →
`recordSettlementResult` flow):

1. **Synchronous settlement marker.** On terminal event receipt, before any
   await, register `jobId` in an adapter `settlingJobs` set and delete its
   native handle (`handles.delete(jobId)`) so no late cancellation can reach a
   dead child. `dispose()` must skip jobs in `settlingJobs` (never rewrite them
   to `interrupted/HOST_RESTARTED`) and still await their `pendingResults`
   before closing. `board.cancel()` must check `settlingJobs.has(before.id)`:
   for a settling job it sends neither `board.requestCancellation()` nor
   `handle.cancel()`, and returns after the settlement promise (the caller
   observes the actual terminal state instead of a transient `cancelling`).
   The marker clears when settlement completes.
2. Await `recordReaping` as today.
3. **Result ownership decision.**
   - `resultBinding` + `completed` (trusted research): the adapter does not
     write a typed result or a transcript artifact; `research-ingestion` remains
     the sole result writer. The frozen transcript stays in memory for live
     UI/`subagent_log`/digest while the process lives. Because the runner's
     finalized stdout/stderr artifacts would otherwise be stranded as
     `link_pending` with no result reference, the adapter abandons each ref
     actually present in `event.result?.artifacts` (none for a fake/empty
     runner) best-effort through the trusted abandonment RPC (step 4 cleanup
     path).
   - `resultBinding` + `failed`/`cancelled`/`interrupted`: no ingestion result
     will be written, so the adapter owns a transcript/stdout/stderr result as
     below.
   - Non-`resultBinding` jobs: the adapter owns the result as below.
4. **Transcript artifact, bounded and atomic.** If the launch is durable, the
   handle is not a `direct === "not_created"` pre-creation failure, and the
   adapter owns the result:
   - serialize the frozen bounded NDJSON document (`transcript_meta` header +
     retained records, ≤ 512 KiB);
   - write it with the single in-memory `artifacts.writeArtifact(owner,
{ jobId, hostAttemptId, artifactKind: "transcript" },
{ mediaType: "application/x-omagents-transcript+ndjson", bytes,
sourceBytes: bytes.length, metadataBytes: 0 })` call, awaited with a
     2000 ms bound;
   - Core's `ArtifactStore.writeArtifact()` reserves the known payload byte
     length rather than `maxBlobBytes` (streaming `createArtifactWriter`
     reservations stay `maxBlobBytes`), so a ≤ 512 KiB transcript cannot hit
     `maxJobBytes` while stdout/stderr are still `reserved` at 128 MiB each in
     early-terminal paths;
   - on error/timeout, attempt best-effort abandonment of the deterministic
     transcript artifact id through the new trusted Board-Service
     `artifact.abandon` RPC (client method `abandonArtifact(owner, importKey,
{ reason })`), omit the ref, and record one `ERR_PI_TRANSCRIPT_ARTIFACT`
     diagnostic. The RPC accepts `{ invocation, owner, importKey, reason }`
     (never a bare artifact id): the service authorizes the job owner exactly
     like `artifact.write`/`artifact.import` (kind/host/profileId/
     parentSessionId), derives `artifactId = artifactIdFor(owner, importKey)`
     so no other job's artifact can be named, checks that
     `resultArtifacts(job)` does not reference that id, and calls
     `ArtifactStore.abandonArtifact(artifactId, { grant, confirmAbandonment:
true })` inside one `runtime.mutationQueue.run()` critical section
     (`artifact.abandon` is added to `isMutatingMethod`), closing the
     recordResult/abandon TOCTOU race. The service creates the profile-bound
     grant itself and the grant is only a local capability, never model
     input; `reserved` aborts, `link_pending` → `unreferenced`, `referenced`
     refuses. A crash between blob write and cleanup can still leave one
     unreferenced `link_pending` record; that residual is documented and
     bounded by the 512 KiB cap, and explicit `subagent_log`/GC never
     fabricates it.
5. **Result before terminal.** Build the typed result from a shallow copy of
   `event.result` when present, appending the transcript ref when written. When
   `event.result === undefined` (early-terminal failures) and a transcript ref
   exists, submit `{ artifacts: [transcriptRef] }`; omit the write when neither
   exists. Call `board.recordResult()` while the job is still non-terminal and
   await it, then `board.flush()` and `markReferenced()` for its artifact ids.
   Because the job is not terminal, `recordResult()` does not touch
   `notificationState`; the subsequent `markTerminal()` sets `pending` exactly
   once. One small Core fix is required here (§8): `markTerminal()` must update
   `projectLegacyResult(job.result, { executionState: job.executionState,
...(resultSummary === undefined ? {} : { resultSummary }) })` whenever
   `job.result` exists, not only when a summary is present. Otherwise a
   failed/cancelled/interrupted job would keep `legacyProjection.executionState`
   stuck at `"running"`/`"cancelling"` because the result was recorded while
   active and `markTerminal` receives no `resultSummary`. With that fix the
   final legacy projection is equivalent for completed and failed outcomes.
   This removes the duplicate-note/wake race where a late result reopens
   `pending`, and guarantees `wait_for_jobs`/readers observe the transcript
   artifact as soon as the job is terminal. If `recordResult` fails, report
   `ERR_PI_TYPED_RESULT` as today, abandon the transcript ref (if any), and
   continue; terminal state still settles.
6. `board.markTerminal(jobId, { state, resultSummary, error })` — single
   notification transition with the result already present.
7. Admission evidence (`recordSettlementAdmission`) as today.
8. `onTerminal()` (wake + research reconciliation) only after the terminal
   record is committed.

No transcript artifact is created for isolated/degraded Boards (memory handle
only), for pre-creation failures (`event.direct === "not_created"` or
`event.spawnEvidence?.creation === "not_created"`, never inferred from
`failedSafe`), or for completed `resultBinding` jobs.

### 4. Model-facing reads

#### `subagent_log` tool

Registered for top-level Pi sessions beside `parallel_status`/`read_artifact`
(never in child roles). Parameters:

```
{
  jobId: string,                       // Board ID or alias
  tail?: number,                       // 1..50, default 12
  beforeSeq?: number,                  // optional cursor: return records before this seq
  kinds?: ("message"|"tool"|"error"|"stderr"|"lifecycle")[]
}
```

Resolution first awaits `board.board.refresh?.()`, then uses the same
parent-scoped invocation and `isJobAuthorized` boundary as `parallel_status`:
unknown and out-of-scope IDs return the same not-found error. A known authorized
job with no transcript returns a successful structured result with
`available: false` and a specific reason (spawn-never-created, host-restarted,
legacy job, completed research memory-only after restart, or live transcript in
another process); it never fabricates entries.

`kinds` semantics: `"message"` selects `user` + assistant `message`;
`"tool"` selects `tool_call` + `tool_result`; `"error"` selects records where
`record.kind === "error" || (record.kind === "lifecycle" && record.isProblem ===
true)` (parser-problem lifecycle summaries carry `isProblem: true`),
`"stderr"` selects `stderr`,
`"lifecycle"` selects lifecycle records. `meta` is returned separately in
`details.meta` and is never filtered out; omitted `kinds` returns all kinds.

Read source order:

1. This process's in-memory handle (live or terminal local job) — always current,
   works in isolated mode.
2. Otherwise, for a terminal job, locate the transcript artifact by its media
   type in the job's result artifacts and read it through authorized
   `board.artifacts.readArtifact` calls, at most 64 KiB each, looping up to the
   `512 KiB` document bound (8 calls, each re-authorizing). Missing/corrupt bytes
   yield `available: false`, never fabricated content.
3. Otherwise return `available: false` with the reason above.

Output: bounded plain text one line per entry (≤ 16 KiB / 50 records per call;
earlier entries reachable with `beforeSeq`), sanitized for display, with
`details`: `{ jobId, alias, available, source: "live"|"memory"|"artifact"|"none",
meta, entries, firstSeq, lastSeq, hasMore, droppedEntries, truncated }`.
The pinned `user` entry is shown when selected by the tail window or cursor, so
the input prompt is inspectable.

`parallel_status` stays the authoritative complete read of Core's status plus
the existing top-level `capabilities`/`persistence`/`health`. Adapter
enrichments live in a **top-level** `transcripts` map keyed by job id
(`{ [jobId]: { available, source, activity? } }`); `tasks[]` remains strictly
the whitelisted `JobDto` shape and Core status objects are never mutated. Absent
evidence is reported unavailable, never guessed.

#### Automatic failure digest (local-process only)

Built once at settlement from the frozen local transcript (cached in a bounded
LRU cleared on dispose) and used only for jobs launched by this process; no RPC
or artifact read happens in the request path, so `contextBlock` assembly stays
fast and deterministic. Cross-process/restarted failed jobs show only the
existing error lines automatically; `subagent_log` remains the explicit path to
their terminal artifact.

Surfaces and budgets:

- `board.contextBlock()` pending terminal outcomes: existing lines stay and a
  bounded `Failure trace:` block is appended after the error line for `failed`,
  `cancelled`, or `interrupted` outcomes with local evidence. Per-job digest ≤ 10
  lines / 1200 bytes; aggregate digest budget across all pending jobs in one
  note ≤ 2400 bytes / 18 lines, deterministic job order; jobs past the budget
  get a single error line + `subagent_log` hint. Placement stays inside the
  request-tail Board note; no history-prefix change.
- `board.snapshotText()` (`/ps`): the same digest is shown in Outcomes
  (human-only, aggregate ≤ 4800 bytes).
- `wait_for_jobs`: `details.jobs[]` adds bounded `activity` (≤ 120 chars,
  current/last live activity) and, for failed outcomes with local evidence,
  `failureDigest` (≤ 1200 bytes per job; aggregate details digest ≤ 4 KiB).
  Waiting partial text keeps `MAX_STATUS_LINES = 10`: activity is truncated and
  appended on the same job line (`alias  state  elapsed  · activity`), never as
  extra lines. Settled text includes an aggregate failure-digest section ≤ 2400
  bytes, then points to `subagent_log`; successful result bodies still arrive
  only through the Board note.

Activity refresh: `board.subscribeActivity(listener)` fires coalesced on
transcript/Board changes; `wait_for_jobs` subscribes to it in addition to
`board.board.subscribe()` so waiting partial output reflects live activity
without waiting for the 15-second heartbeat. Existing abort/timeout/cleanup and
10-line formatting stay intact.

### 5. Human-facing Pi UI (TUI primary, non-blocking)

All human surfaces read the same sanitized transcript projection. They never
append messages, modify `context`/system prompts, write stderr, or acknowledge
outcomes.

#### Persistent live component above the editor (primary)

- When the session is TUI (`ctx.mode === "tui" && ctx.hasUI !== false`) and the
  required `ctx.ui.setWidget` function exists, the adapter mounts one component
  via the factory form `ctx.ui.setWidget("omagents", (tui, theme) => component)`
  (default above-editor placement). It does not replace the editor, so typing
  and queued input/steering remain available while children run.
- The component implements the Pi widget contract (`render(width)`,
  `invalidate()`, optional `dispose()`), uses the real `width` and theme colors,
  and redraws via `tui.requestRender()` (the TUI coalesces render requests and
  caches unchanged arrays; the component returns a fresh array only when state
  changes). Visual grammar follows the Antigravity-CLI-style live status block:
  - one compact line per active job with a theme-colored live status glyph
    (animated spinner frames while running + live elapsed; green `●` completed;
    red `●` failed; dim `●` cancelled/interrupted), alias, tool/step count and
    current step summary (`tool name + args tail` or streaming assistant text
    tail), and branch-style continuation lines for the latest output tail;
  - at most 3 collapsed jobs plus `+N more`, total widget height bounded (≤ 12
    lines including header/pinned section/hint) so it never crowds the
    conversation or editor;
  - when a job is pinned via `/ps <jobRef>`, an expanded section for that job
    showing the newest N sanitized transcript lines (tool calls/results,
    messages, errors; ≤ 8 lines), still above the editor with editor input
    live, plus a short expand/history hint;
  - terminal-only layout (no mouse): pin/expand via `/ps <jobRef>`, full history
    via `/ps history <jobRef>` overlay.
- Mount/lifecycle rule: mount when any of these is true: an active job exists,
  a `/ps <jobRef>` pinned job exists, or a recently terminal job from the
  current turn is retained (bounded LRU, latest outcomes with green/red/dim
  dots). Retained terminal summaries clear on the next `agent_start`, on unpin
  when no active/other pinned jobs remain, on session switch, and on disposal.
  Startup with none of these still makes no `setWidget` call (startup silence);
  clearing an already-mounted widget uses `setWidget("omagents", undefined)`.
  Therefore the terminal status dots and pinning remain observable after the
  last active job finishes instead of the widget disappearing immediately.
- Refresh is event-driven from coalesced transcript/Board updates plus one
  lightweight animation/elapsed tick (250 ms, unref'd) only while active jobs
  exist; the tick stops immediately when no active jobs remain (retained
  terminal/pinned views stay static), on session switch, or disposal and is
  shared/coalesced so only one timer runs per adapter.
- Non-TUI modes skip the widget entirely; no output is emitted.

#### `/ps` command forms

Arguments are trimmed and split on whitespace (empty tokens collapsed):

- `/ps`: existing authoritative snapshot text (including diagnostics), plus
  activity lines for active jobs and failure digest in Outcomes.
- `/ps <jobRef>`: resolves the job after `board.board.refresh?.()` within parent
  session scope and pins/unpins it in the live component (toggle). Non-TUI or
  no-widget hosts emit a bounded sanitized plain-text transcript slice via
  `ctx.ui.notify` (human-only; no model message). Unknown/out-of-scope ids use
  the same not-found notice.
- `/ps history <jobRef>`: opens the scrollable full-history component only on
  explicit request. In TUI with `ctx.ui.custom` available it uses
  `ctx.ui.custom(component, { overlay: true })` so it floats above the current
  screen and is closed with Escape; keys: up/down, page up/down, `f` toggles
  follow-tail. It subscribes to live updates, cancels/unsubscribes and stops any
  timers on close, and never blocks the normal input path unless the user chose
  to open history. Non-TUI falls back to bounded text.
- Any other token shape shows a short usage notice. Diagnostics output stays on
  `/ps` only; pin/history views do not duplicate it.

#### Viewer implementation

Layout/wrapping lives in `packages/pi/src/viewer.js` without importing
`pi-tui` or any other host package: a pure width-aware wrapper/stripper helper
handles ANSI stripping, CJK/emoji widths, and truncation, and both the widget
component and overlay component are built from it using the injected theme/tui/
keybindings. All transcript lines are sanitized per §6 before rendering.

### 6. Authorization, bounds, failure semantics, and safety

- Transcript content stays within the existing parent/session/job scope.
  Reads use the same invocation and authorization checks as `parallel_status`
  and `read_artifact`; `/ps` filters by the current parent session; unknown and
  out-of-scope identities are indistinguishable. No transcript API accepts a
  path or artifact ID to read arbitrary artifacts.
- Display sanitation (in `transcript.js`, shared by every model/human display
  surface): strip complete ANSI escape sequences (CSI, OSC including BEL/ST
  termination, DCS/PM/APC/SOS, single-character escapes) and C0/C1 control
  characters (keeping normalized newline/tab), including unterminated sequences;
  apply credential redaction to Authorization Bearer/Basic values, URL userinfo,
  and `api_key`/`token`/`password`/`secret` fields in query/form/JSON-like text
  while preserving filesystem paths (do not use `sanitizePublicText` here because
  it removes paths). Raw stdout/stderr artifacts remain canonical for authorized
  unredacted reads; the transcript artifact stores bounded raw text and every
  display path applies this sanitation.
- Memory bounds: per-job ring ≤ 512 KiB document / 1000 records; adapter registry
  holds local handles with a bounded LRU (at most 32 terminal jobs / 4 MiB,
  active jobs always retained); dispose clears all handles, activity
  subscribers, timers, widget, open overlay components, and transcript caches.
- Diagnostics: add capability prefix `ERR_PI_TRANSCRIPT` → `transcript` with
  remediation, and two codes: `ERR_PI_TRANSCRIPT_CAPTURE` (collector failure,
  warning) and `ERR_PI_TRANSCRIPT_ARTIFACT` (write/abandon failure, warning).
  Healthy sessions add no footer chip; no diagnostics print to stderr.
- Terminal/failure matrix:

| Situation                                                             | Transcript available                                                                                       | Digest / log behavior                                                         |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Completed non-research durable job                                    | live during run; artifact after settlement                                                                 | result body unchanged; `subagent_log` reads bounded trace                     |
| Failed/cancelled/timeout/malformed-output/overflow with child created | captured up to termination; artifact finalized best-effort                                                 | error lines + bounded digest; `subagent_log` returns trace                    |
| Cancelled while running                                               | captured up to cancellation; artifact afterward                                                            | digest explains cancellation state without inventing child failure            |
| Spawn not created / pre-creation failure (`direct === "not_created"`) | none                                                                                                       | error only; `subagent_log` reports unavailable reason                         |
| Host restart (`HOST_RESTARTED`) or parent crash                       | none (no process left to finalize)                                                                         | error only; `subagent_log` reports unavailable reason                         |
| Completed trusted-research job (`resultBinding` + `completed`)        | memory only in launching process; no transcript artifact; research result unchanged (2 evidence artifacts) | live/digest while process lives; after restart unavailable                    |
| Failed trusted-research job                                           | transcript/stdout/stderr result recorded by adapter; no ingestion conflict                                 | digest + `subagent_log` available                                             |
| Isolated in-memory Board, same process                                | memory handle, no artifact                                                                                 | live + in-process reads until disposal; other processes cannot read           |
| Durable job from another Pi process                                   | artifact after terminal only (explicit read); no live activity                                             | terminal `subagent_log` works through artifact; live widget/digest local-only |

- No transcript operation changes execution state, notification semantics,
  acknowledgement, result summary, reaping evidence, or launch admission.
  Reading never acknowledges an outcome.

### 7. Host tool policy and capability metadata

Add one base-tool id `transcript` (canonical tool name `subagent_log`) to Core's
single tool-policy table and manifest contract:

- `BASE_TOOL_IDS` gains `transcript`; `SHARED_TOOL_LINES` and
  `TOOL_NAME_KEYS` add its shared line and `subagent_log` spelling;
  `TOOL_OPERATIONS.transcript` is `null` (like `status`/`join`: pure Board
  transport data, not a new host capability), so `CAPABILITY_OPERATIONS`,
  manifest schema versions, and capability metadata stay unchanged. Pi's tool
  is registered when the top-level Board tools are activated; content
  availability is reported per job and never assumed.
- Pi's manifest policy gets the compact `tools.transcript` line, `NAMING.pi`
  gets `subagent_log`, and `availability.own` includes `transcript`. Guidance
  comes only from Core `renderHostToolPolicy()` into the existing
  `omagents:pi-base-tool-policy` system-prompt block; `packages/pi/src/contract.js`
  and `PI_CONTRACT_VERSION` are unchanged.
- Host-manifest validation requires every unavailable base tool to state a
  reason, so OpenCode V1/V2, Codex, and DSH gain one explicit
  `policy.unsupported.transcript` line naming their honest reason (OpenCode
  native session UI, Codex native subagent output, DSH native session/Web
  surfaces), and their resident policy text/snapshots change by that one line.
  Codex declaration rendering gains the corresponding unavailable sentence. This
  is an intentional contract change covered by tool-policy parity tests.

### 8. Contract changes, governance, and test expectations (semantics record)

This change is additive except for these intentional, documented expectation
changes (no old behavior is silently altered):

- Durable non-research Pi child typed results carry up to three artifacts
  (stdout, stderr, derived transcript) instead of exactly two; tests asserting
  artifact count 2 and writer import keys must include the transcript artifact
  and assert its media type/content, while stdout/stderr evidence assertions
  stay valid. Completed trusted-research results keep their existing evidence
  artifacts and remain owned by research ingestion.
- Pi settlement result writes happen before `markTerminal` (notification
  pending set once) and `settle()` delegates to extracted helpers so the
  `packages/pi/src/board.js:settle` cyclomatic-complexity ceiling of 9 in
  `tests/architecture-governance-baseline.js` is not raised.
- `registerPiTools()` returns `subagent_log` in addition to the existing tool
  names; Pi tool-policy/capability/contract snapshots, hardcoded Pi tool lists
  in `packages/pi/test/extension.test.js` and
  `scripts/test-packed-installs.js`, `packages/core/test/tool-policy.test.js`
  liveTools/naming checks, and `packages/core/test/fixtures/reference-host/manifest.js`
  (plus `host-policy-manifest-baseline.json`) are updated in the same commit.
- Pi failure Board note/snapshot/wait results include bounded failure digest and
  activity fields; `parallel_status` gains a top-level `transcripts` map without
  changing `tasks[]`/`JobDto`; success result bodies through the Board note are
  unchanged.
- Core's base-tool table gains `transcript`; OpenCode/Codex/DSH resident policy
  text gains one explicit unavailable line for it, and their policy snapshots
  change accordingly. No host gains the tool.
- Narrow Core additive behaviors: `ArtifactStore.writeArtifact()` charges the
  actual in-memory payload length for its reservation on both new and
  aborted/unreferenced retry reserve paths (streaming writer and
  `importArtifact` reservations unchanged); `markTerminal()` refreshes an
  existing typed result's `legacyProjection.executionState` even without a
  `resultSummary`; and Board Service exposes the trusted `artifact.abandon`
  RPC/client method for owner+importKey-bound unreferenced `link_pending`
  cleanup inside the mutation queue. No artifact/Board schema version changes;
  tests cover quota math, terminal projection updates, abandonment
  authorization/refusal cases, and service RPC. Pi artifact failure test stubs
  (`packages/pi/test/board.test.js` `failingArtifacts` and similar fakes) must
  either gain `writeArtifact`/`abandonArtifact` or the adapter must fall back
  to omission + diagnostic; stdout/stderr artifact failure behavior is
  unchanged.
- No Core JobDto, durable Board schema, or other-host behavior/UI changes. No
  `contract.js`/`PI_CONTRACT_VERSION` change; the Pi system-prompt policy block
  gains the Core-rendered `subagent_log` line idempotently (same marker).

### 9. Documentation

In the same commit: update `AGENTS.md` (Pi section, tool policy note, Pi test
scope), `packages/pi/AGENTS.md`, `README.md` and all four translated READMEs (Pi
row/paragraph), the Pi package README, and this design's status. Keep docs tests
(`tests/documentation` and language guards) green.

## Implementation Surface

- `packages/pi/src/transcript.js` (new): normalization, bounds, pinned records,
  activity/streaming maps, display sanitation/redaction, digest, NDJSON/slice
  helpers.
- `packages/pi/src/viewer.js` (new): width-aware widget/overlay component
  factories and plain-text fallback formatting; no host package imports.
- `packages/pi/src/runner.js`: all-record/stderr capture hooks, synchronous
  freeze before `onExit`; no transcript artifact writer and no settlement/early
  terminal changes.
- `packages/pi/src/board.js`: transcript registry for `launch` and
  `launchKeyed`, settlement marker/sequence, transcript artifact write/abandon
  via atomic `writeArtifact`, result ownership rules for `resultBinding`, activity
  hub, local digest cache, enriched context block/snapshot text, disposal.
- `packages/pi/src/tools.js`: `subagent_log`, top-level `transcripts` map on
  `parallel_status`, wait integration, tool-list registration.
- `packages/pi/src/wait.js`: same-line activity partials, aggregate failure
  digest budget, activity subscription.
- `packages/pi/src/extension.js`: `/ps` argument forms, widget component
  lifecycle, history overlay, session-switch/shutdown cleanup, TUI guards.
- `packages/pi/src/diagnostics.js`: transcript capability prefix/remediation and
  two diagnostic codes.
- `packages/core/src/artifacts.js`: exact-size reservation for `writeArtifact`.
- `packages/core/src/job-board/job-board.js`: terminal legacy-projection
  refresh without a result summary.
- `packages/core/src/board-service/runtime.js` and `client.js`: trusted
  `artifact.abandon` RPC/client.
- `packages/core/src/hosts/host-manifest.js`,
  `packages/core/src/hosts/tool-policy.js`: transcript base tool for Pi and the
  explicit unavailable lines on other hosts.
- `packages/pi/src/contract.js`: **no change**.
- Pi/unit/extension tests, Core artifact/Board-Service/tool-policy tests,
  governance baseline fixture updates, documentation updates.

## Verification

- Unit tests for normalization of every event kind, ignored events, streaming
  `contentIndex` toolcall correlation, prompt SHA dedupe, pinned retention,
  truncation/eviction, document ≤ 512 KiB assertion, activity derivation, display
  sanitation (ANSI CSI/OSC/control, credential redaction, path preservation),
  digest determinism/budgets, NDJSON cursor/filter roundtrips, viewer wrapping
  (CJK/emoji/ANSI) without host imports.
- Runner tests: all records/stderr captured; non-fatal stderr decoding and stop
  after overflow/freeze; collector failure isolated; synchronous freeze before
  `onExit` including early-terminal paths; timeout/early-failure timing
  unchanged; pre-creation `direct === "not_created"` (including non-ENOENT)
  records/creates no transcript artifact.
- Board settlement tests: result recorded before `markTerminal` with single
  `pending` transition and no duplicate note/wake; `settlingJobs` prevents
  `dispose()` rewriting settled/interrupted outcomes; transcript artifact
  included for normal and early-terminal failures (including
  `event.result === undefined` → `{ artifacts: [ref] }`); 2000 ms timeout/error
  omits ref, abandons deterministic id, leaves stdout/stderr, result summary,
  classification, and notification otherwise unchanged; `writeArtifact`
  exact-size reservation passes `maxJobBytes` with two outstanding reservations;
  abandonment RPC authorization/refusal cases; completed `resultBinding` job
  skips adapter result/transcript artifact, abandons runner stdout/stderr
  artifacts, and research ingestion produces its existing result without
  conflict; failed `resultBinding` job records transcript result; isolated/
  degraded Board writes no transcript artifact.
- Model surfaces tests: `subagent_log` live/memory/artifact sources,
  authorization parity and same not-found, `refresh` before resolution,
  pagination/filter/max-size, pinned user/meta visibility, no-transcript reasons,
  cross-process terminal artifact read; `parallel_status` top-level
  `transcripts` map with `tasks[]` passing `assertPublicJobDto`; failure digest
  in Board note/snapshot; aggregate budgets for multiple failures; wait partial
  same-line activity within 10 lines and activity-triggered refresh; settled
  wait digest budgets.
- TUI tests with the fake Pi API: widget factory render(width)/theme/requestRender,
  active/idle/clear lifecycle, 250 ms tick only while active, retained terminal
  dots and pinned job mounting, no call at startup with no active/pinned/
  retained jobs, session switch/shutdown/dispose cleanup; `/ps` parsing forms,
  pin toggle,
  history overlay `{ overlay: true }` open/keys/close/live-update/cleanup,
  non-TUI text fallback, unknown job notice; zero `console.error`; no
  message/context/system-prompt mutation (history-prefix pins stay green);
  child-role registers no new tools/UI.
- Core tests: artifact exact-size reservation quota/streaming behavior,
  abandonment RPC, tool-policy/capability parity, reference-host fixture,
  resident-size policy snapshots, diagnostics capability; docs checks; full unit
  suite, Python tests, typecheck/build (DSH), format, eval, offline cache seal,
  pack, and packed-install gates before integration; browser gate only if
  DSH/Web surfaces change (they do not).

## Out of Scope and Limits

- Live transcript visibility across processes (two Pi processes sharing a
  profile) is not provided; each process sees live activity for its own
  children, and terminal transcript artifacts are shared/durable.
- Host-restarted/crashed jobs have no captured transcript; only the durable
  error is available.
- Completed trusted-research jobs keep the transcript in memory only; after the
  launching process exits, `subagent_log` reports unavailable while research
  evidence artifacts remain canonical.
- The transcript is a bounded derived tail, not a lossless copy; raw stdout/
  stderr artifacts remain canonical for complete streams.
- A crash between transcript blob write and result/abandon cleanup can leave one
  unreferenced `link_pending` transcript record (bounded ≤ 512 KiB); normal
  failures and timeouts clean up through the abandonment RPC.

## Left to the Builder

- Exact wording of failure-digest/log lines, widget status glyphs/colors, and
  viewer key hints.
- Exact widget pinned-expansion line count (≤ 8) and width thresholds.
- Whether the viewer wrapper needs additional script/width rules beyond the
  listed CJK/emoji/ANSI cases.
- Exact spinner frame set/colors of the Antigravity-style live block (must stay
  within the injected theme tokens and the bounded line budget).
