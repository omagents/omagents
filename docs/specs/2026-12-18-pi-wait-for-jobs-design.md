# Pi Async Job Waiting and Wake-on-Idle

- Status: approved (final async dispatch + explicit join + wake-on-idle architecture)
- Date: 2026-12-18
- Scope: `@omagents/omagents-pi` and its Pi-specific skill guidance
- Size: small change within one host subsystem

## Intent

Pi is the only OmAgents host with no native completion-notification channel for
OmAgents children. OpenCode V2 delivers synthetic completion messages, DSH
delivers native subagent settlement, and Codex uses native multi-agent tools.
Pi children are independent `pi --mode json -p --no-session` processes, so a
finished child produces no provider request by itself.

Board delivery in Pi is passive: `pi.on("context")` attaches the Board note
only while a request is already being assembled. Without an explicit wait or a
wake-up, a parent that ends its turn cannot observe a later child exit until
the user or another tool creates a request. In practice the model polls with
`bash: sleep N` and `parallel_status`.

The final architecture is **async by default, explicit join when useful, and a
lightweight wake only when the parent is idle**. It avoids both sleep polling
and unconditional full-result push messages.

## Goals

1. Keep `subagent` asynchronous and immediately returning in every supported
   mode.
2. Provide `wait_for_jobs` as an explicit deterministic join with live,
   token-free TUI progress.
3. Wake an idle TUI parent when a pending outcome would otherwise require user
   input to be noticed.
4. Keep Core Job Board as the only execution authority and the Board note as
   the only result-body channel.
5. Preserve request-tail placement, `injected`-only notification semantics,
   single-writer persistence, cancellation, timeout, and restart recovery.
6. Keep all code, comments, logs, tool descriptions, and agent-facing prompts
   in English; conversational responses follow the user's input language.

## Non-goals

- No change to OpenCode, Codex, DSH, or Core Board behavior.
- No unconditional `sendMessage` on every settlement and no full-result custom
  message envelope.
- No mid-turn result interruption while the parent is working or waiting.
- No custom TUI components or imports of `pi-tui` or other host packages.
- No startup/reload-triggered model turn and no automatic non-TUI wake-up.
- No change to job lifecycle, cancellation, timeout, restart reconciliation, or
  result-summary production.
- No acknowledgement boundary and no claim of provider inclusion, model
  comprehension, or human reading.
- No mandatory read-only parent, dispatch roster, or methodology.

## Anti-goals

- Replacing sleep-spinning with immediate `no-active` wait-spinning.
- Duplicating result bodies in both a persistent custom message and Board note.
- Waking a busy parent or sending repeated wake messages for the same pending
  outcome set.
- A collapsed status block over Pi's 10-line fallback preview.
- Waiting on another parent session's jobs without validation.
- Treating `timeout`, wake acceptance, or inactivity as a child outcome.

## Constraints (verified against Pi 1.10.0)

- `registerTool.execute(toolCallId, params, signal, onUpdate, ctx)` partial
  results repaint the tool row but only the final return value becomes a
  `toolResult` message. Partial results do not enter the transcript or LLM
  context.
- Pi's fallback renderer shows the first 10 lines when collapsed. The wait
  status must fit within 10 lines and have a self-sufficient first line.
- Pi aborts tools through `signal`; it does not reject their promises. Waiting
  must handle `abort` itself and must not cancel children.
- Core `JobBoard.subscribe()` returns an unsubscribe function and fires
  synchronously on commits.
- Core `board.get(idOrAlias)` resolves a global alias table, so explicit job IDs
  require a parent-session check.
- `agent_end` is not final idle. `agent_settled` is Pi's notification-only
  boundary after automatic retries, compaction, and queued work.
- `pi.sendMessage()` custom messages participate in LLM context. With
  `{ deliverAs: "steer", triggerTurn: true }`, an idle session starts a turn;
  a racing busy session queues the message before its next LLM call.
- Extension commands such as `/ps` remain available during streaming.
- A second live Pi process may own an isolated in-memory Board. Durable jobs in
  another process are not visible there.

## Approaches

### A. Explicit blocking wait only (retained as one component)

`wait_for_jobs` subscribes to the Board, emits partial status, and returns one
compact outcome. It eliminates polling while called and adds no custom
messages. Alone, it cannot wake a parent whose turn already ended.

### B. Push a full result on every settlement (rejected)

This permits fire-and-forget turns but persists complete results alongside the
Board note and can steer a busy parent away from its current plan. It spends
history and complexity even when an existing request already guarantees
passive delivery.

### C. Documented polling only (rejected)

This retains request cost, latency, and unreliable model behavior.

### D. Async dispatch + explicit join + wake-on-idle (chosen)

Track native `agent_start`/`agent_settled`. A settlement while busy needs no
custom message: either the next ordinary request carries the Board note or the
subsequent `agent_settled` performs the idle check. A settlement while a wait
is active resolves that wait. Only an idle parent with pending outcomes gets a
small wake message.

This is not two result channels. The wake is a control signal; the Board note
remains the sole result-body delivery.

## Design

### `wait_for_jobs` tool surface

Registered beside `subagent`, `parallel_status`, and `cancel_task`. Child-role
sessions still register no Board tools.

```
wait_for_jobs({
  jobIds?: string[],   // default: this parent's running/cancelling jobs
  timeoutMs?: number   // default 120000, clamped to [1000, 900000]
})
```

The selected IDs are captured once. The only wait mode is "all selected jobs
are terminal". There is no `mode` or `statusRefreshMs` parameter.

### Wait result

```
{
  reason: "settled" | "timeout" | "aborted" | "no-active",
  persistence: "durable" | "isolated",
  jobs: [{ alias, executionState, elapsedSeconds }],
  stillRunning: [alias],
  pendingOutcomes: [alias]
}
```

- Result bodies are excluded and remain in the Board note.
- `timeout` explicitly is not a failure and names `stillRunning`.
- `no-active` returns immediately, names pending outcomes, and directs the model
  to continue the workflow rather than wait again.
- `aborted` stops only waiting; children continue.
- `isolated` explains process-local visibility.
- Unknown and cross-parent IDs are errors; already-terminal explicit IDs settle
  immediately.

### Wait refresh and preview

- Subscribe before the first read and re-read authoritative state on revisions.
- Emit immediately, on revision changes, and on a 15-second heartbeat.
- Coalesce intermediate revisions for 500 ms, skip byte-identical payloads, and
  never delay final settlement.
- Clear timers/subscriptions in `finally`; unref the heartbeat.
- Show one header, at most eight job rows, and one overflow row, never exceeding
  10 lines.

### Wake-on-idle controller

A focused Pi adapter controller tracks per-parent state:

```
{
  busy: boolean,
  mode: string | undefined,
  operation: number,
  wakeInFlight: boolean,
  wakeFingerprint: string | undefined,
  wakeJobIds: string[],
  suppressedFingerprint: string | undefined
}
```

- `agent_start` marks busy and invalidates any asynchronous read, but retains
  an accepted wake fingerprint until Board delivery is proven.
- `agent_settled` marks idle and schedules one wake check. An aborted settle
  suppresses automatic resubmission of the same undelivered fingerprint.
- A new terminal Board record offered by `createPiBoard` triggers a wake check
  only when that parent is known, idle, and in TUI mode.
- `context` only updates observation state. After the Board note is attached
  and its IDs are marked `injected`, `delivered(ctx, pendingIds)` clears the
  accepted fingerprint when those exact jobs were covered by the wake.
- Startup reconciliation does not invoke the terminal callback and therefore
  never starts an unsolicited turn.

When pending outcomes exist and no wake is in flight, send one message for the
whole pending set:

```
customType: "omagents-board-wakeup"
content: aliases + states + "completion signal, not a new user instruction;
continue the current mainline task; full outcomes are in the Board note"
display: true
details: { jobIds, revision }
options: { deliverAs: "steer", triggerTurn: true }
```

Set `wakeInFlight` and an operation token before the asynchronous Board read
to coalesce concurrent checks. Revalidate lifecycle generation, parent
identity, operation, busy state, and TUI mode after the read and before send;
session start/replacement and shutdown invalidate older operations. An
accepted outcome fingerprint remains until confirmed Board-note delivery, so
pre-context aborts cannot create a wake loop, while a revised pending set can
still produce a genuinely new wake. A missing or throwing `sendMessage`
degrades to passive Board delivery and records a bounded error. Wake
acceptance never changes `notificationState`; only the existing `context`
hook marks outcomes `injected`.

Non-TUI sessions use `wait_for_jobs` for synchronization and never receive this
automatic wake. No startup wake is emitted for recovered outcomes.

### Guidance

- `subagent`: continue independent work, call `wait_for_jobs` for a join, or end
  the turn and let wake-on-idle deliver completion; never sleep-poll.
- Pi routing contract and Board context state the same choice and keep
  `parallel_status` as the authoritative complete read.
- `deep-research/SKILL.pi.md`: after binding IDs, use `wait_for_jobs` when the
  next research stage needs all results; ending the turn is also safe in TUI.
  `no-active` means continue research immediately.
- `hyperplan/SKILL.pi.md`: apply the same guidance after useful parent-side
  verification is exhausted.

### Tests

Use the fake Pi API/runner, real Core Board, and injected schedulers:

1. Wait registration, no-active, settlement, timeout, abort, validation,
   isolation, heartbeat/coalescing, timeout clamps, and 10-line preview.
2. Busy settlement sends no wake; passive context delivery means the later
   `agent_settled` also sends none.
3. Ending with pending outcomes sends one lightweight wake containing all
   pending aliases, `steer`, and `triggerTurn`, but no result body.
4. An already-idle TUI parent wakes immediately; repeated checks do not
   duplicate an in-flight wake.
5. Non-TUI never wakes; a throwing `sendMessage` leaves outcomes pending and
   passive delivery intact.
6. Deferred Board reads cannot send after busy, shutdown, or session
   replacement; stale operations cannot clear a newer wake guard.
7. Abort-before-context and repeated pre-context settles do not duplicate an
   undelivered wake; confirmed delivery and a genuinely new outcome permit
   the next one.
8. Startup reconciliation does not call the terminal wake callback.
9. Both Pi skill overrides and all documentation describe the final choice and
   prohibit `sleep` polling.
10. AGENTS.md pins English code/agent-facing prompts and user-language replies.

Existing Board, cancellation, and context tests must pass unchanged except for
the deliberately updated guidance.

### Documentation

Update root and Pi AGENTS guides, all five README languages, the Pi package
README, and CHANGELOG. Document the four wait reasons, default timeout, live
partial updates, abort-without-cancel, wake-on-idle scope, and lack of non-TUI
or startup wake without cache-hit/token-saving claims.

## Left to the builder

- Exact wording of wait results and wake messages.
- Internal helper names in `wait.js` and `wake.js`.
- Whether wake checks share small formatting helpers with `/ps` or remain
  independent to avoid coupling model and human views.
