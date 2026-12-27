# Pi Subagent Continuation — Semantics Migration

- Date: 2026-12-26
- Status: implementation baseline
- Spec: `docs/specs/2026-12-26-pi-antigravity-subagent-experience-design.md`

## Intentional behavior changes

1. **Durable ordinary Pi children become persistent sessions.** New ordinary
   `subagent` and `subagent_fork` children use the private
   `omagents/sessions/<parentSessionId>/subagents` root. Isolated/unavailable Boards keep the
   legacy `--no-session` behavior; trusted research is always ephemeral.
2. **A lane is a logical child conversation, and each attempt is a separate
   terminal job/process.** Follow-ups create jobs linked by
   `launch.previousJobId`; completed jobs never become running again.
3. **`send_message` resumes an idle session or admits a prepared follow-up.**
   Active follow-ups queue rather than steer an in-flight process. Queued
   prompts remain process-local and are not replayed after a parent crash.
4. **Queued work is released only by terminal and native-writer-safe
   ancestors.** Unknown native exit evidence fails the queued attempt closed
   with `ERR_PI_LANE_RECONCILE_REQUIRED` and `not_created`; it never hangs or
   blindly resumes the session. Local late reaping has an explicit close path.
5. **Waits are lane-aware.** Lane references dynamically select all current
   nonterminal attempts and settle at a final local Session snapshot; non-root
   attempt-only references preserve immediate terminal behavior. Result
   projections are capped at 32 attempts with explicit counts.
6. **Wake is suppressed only when the same lane immediately starts a queued
   attempt.** Other lanes' completion/wake behavior is unchanged; Board
   outcomes remain pending and travel in the next note.
7. **Parent fork contains completed turns only.** The current in-flight user or
   assistant turn and every unresolved tool call are excluded by a strict
   contiguous prefix and a newly materialized v3 child session.
8. **Human `/ps` and `/agents` use the Antigravity-style roster.** Raw JSON and
   full job UUIDs disappear from human output. `/ps <job-id>` opens rich detail
   with no pin mode; `/ps history` is viewport bounded. Completed widget rows
   clear after Board-note delivery or on the next main turn while history remains.
   Model-facing DTOs and `subagent_log` retain their existing schemas.
9. **DSH native capabilities are declared accurately.** `subagent_fork` and
   `send_message` are native continuation tools, and workflow metadata is
   correlated without settling jobs before native `subagent/end`.
10. **Degraded capability validation fails honestly.** Isolated Pi and DSH
    cannot claim continuation; runtime evidence remains unproven or explicitly
    unsupported while native launch remains Fail-Open rather than being blocked
    by storage failures.
11. **Profile-wide Board Service ownership is removed.** OpenCode V2 and DSH use
    process-local Boards. Pi uses Session-local `board.jsonl` and a live-PID
    `session.lock`: a second live opener is read-only, dead locks are taken over,
    and there is no `recovery_required` repair flow or online migration.

## Unchanged contracts

- Public `JobDto`, result, and ArtifactRef schemas; no second public Board projection is introduced.
- Research result ownership, dispatch, completion, and ephemeral sessions.
- Process supervision, cancellation/reaping evidence, timeout classification,
  artifact ownership, and parent/job authorization.
- Board note tail placement, system-prompt marker idempotence, startup silence,
  and cached history-prefix rules.
- Legacy one-attempt jobs and isolated in-memory Board behavior.

## Test expectation migrations

- Persistent fresh launches now allow Pi's exact fresh-session creation notice
  on stderr; raw stderr stays canonical while only that exact benign line is
  excluded from derived failure digests.
- `/ps <jobRef>` pin expectations become `/ps <job-id>` rich-detail expectations, and the old
  pin hint/preview rows are retired. Completed widget rows now clear after
  Board-note delivery or on the next main turn.
- Queued attempts display `queued` rather than `running` in lane-aware views;
  public `tasks[]` still reports Core's `executionState: "running"`.
- Explicit terminal attempt waits keep `settled`; lane waits additionally
  require the final local Session snapshot, so newly admitted follow-ups are
  included only when ordered before that snapshot.
- Unknown-native interrupted ancestors no longer look resumable: a queued
  successor fails closed and the user is directed to a fresh lane.
- Degraded capability tests assert that continuation is not proven and native
  launch remains available despite legacy storage failures; no RPC recovery
  workflow is required.
