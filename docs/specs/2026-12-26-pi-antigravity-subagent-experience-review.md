# Pi Antigravity-Style Subagent Experience — Review Record

- Status: plan AGY converged through round 15; implementation AGY converged through Round 6
- Date: 2026-12-26
- Canonical spec: `docs/specs/2026-12-26-pi-antigravity-subagent-experience-design.md`
- Canonical plan: `docs/plans/2026-12-26-pi-antigravity-subagent-experience.md`

## Frozen Revision Under Final Native Review

- Review ID: `pi-antigravity-20261226-r4`
- Spec SHA-256: `3d4e8a1871dba1617017127f9caadfaed05c0a03144bfcccb94f06fb982de6fc`
- Plan SHA-256: `957169fb5913b82495ec16f264ede4d1fa11367f6302b2db24dea2c6448b87d7`
- Risk map: `.omagents/hyperplan/pi-antigravity-20261226-r4/risk-map.json`

The earlier `pi-antigravity-20261226-r1` review found three additional
concurrency/lifecycle defects: cross-process double resume, stranded peer-owned
queued work, and stale fixed-ID waits. Those findings were confirmed and led to
the atomic continuation-tail check, service-owned attempt liveness, and dynamic
lane waits now frozen in round 2.

## AGY Independent Review

AGY was run through the local Antigravity CLI in read-only plan mode. It verified
the canonical hashes on every round and read the current implementation before
making claims. Raw outputs are retained under `.omagents/hyperplan/agy-review/`.

### Round 1 — CHANGES REQUIRED

Two blockers were confirmed against Pi's actual session implementation:

1. Passing the live parent file to `--fork` copies the in-flight assistant
   `subagent_fork` tool call and can create synthetic tool errors.
2. Without per-lane admission serialization, same-session double spawns,
   prepare/settlement deadlocks, and orphaned queued jobs are possible.

The review also identified active+queued wait ambiguity, resume TOCTOU and
session-header validation, DSH fork/workflow correlation gaps, Core capability
and native-rendering gaps, two-phase mouse handling, isolated-Board behavior,
pruned lane links, and queued wake behavior.

**Resolution:** adopted all BLOCKER/HIGH findings. Replaced direct parent fork
with sanitized materialization; introduced per-lane locking, queue ownership,
header proof, DSH child-ID correlation, `message`/`fork` policy tools,
`lineTargets`, and viewport/mouse contracts.

### Round 2 — CHANGES REQUIRED

No blocker remained. Three HIGH findings required more precise contracts:

1. Degraded capability state must be `unsupported` and deliberately fail full
   static-policy validation rather than being described as `unknown`.
2. Fork needed a turn-ending-assistant predicate, strict contiguous prefix,
   first-turn behavior, exact v3 header/filename, and pre/post-registration
   split.
3. Orphan prepared cancellation needed a live-gate check, and disposal needed
   lock draining before terminal settlement.

**Resolution:** adopted all HIGH findings plus MEDIUM/LOW clarifications:
`activeAttemptId`/`queuedAttemptIds`, `/ps` queued labels, materialize-failure
settlement, attempt-versus-lane references, mouse release ordering, ANSI
filtering, DSH orphan indexing, and accurate Pi 1.10 compatibility wording.

### Round 3 — CONVERGED

AGY found no unresolved BLOCKER or HIGH. It left one MEDIUM and two LOW
implementation notes: avoid duplicate DSH orphan runs, settle
`materializeFork` failures with `not_created`, skip the real host integration
cleanly in offline CI, and keep evidence descriptors lowercase.

**Resolution:** incorporated all four notes.

### Round 4 — CONVERGED

AGY verified all residual changes and reported no new BLOCKER/HIGH or unresolved
contradiction. Final verdict: **VERDICT: CONVERGED**.

## Parent Inline Review

- The lane/attempt model preserves Core terminal-state immutability and the
  public `JobDto`/result/artifact contracts.
- Ordinary isolated children stay ephemeral; research remains ephemeral and
  non-continuable. Queued prompt payloads are never added to Board persistence.
- Every spec requirement maps to at least one implementation task and at least
  one focused test. The review-focus cases are covered in Tasks 1–8.
- Pi 1.10.0 and 1.11.0 session-format compatibility was checked against the two
  local installations; the implementation difference is `getSessionName()`
  caching, not session format or lifecycle behavior.
- Static resident prompts and degraded runtime validation are deliberately
  separate: degraded runtimes fail closed and produce the explicit policy
  incoherence error instead of claiming continuation.
- TUI interaction has a keyboard path in every mode. Mouse is an optional
  fullscreen enhancement with two-phase `press`→`click`, rendered row targets,
  viewport bounds, and a shared single-flight overlay latch.
- DSH workflow events provide metadata only. Native `subagent/end` remains the
  sole terminal authority.

## Normal Hyperplan Review

Round 1 selected `concurrency-lifecycle` and confirmed all three of its
findings. AGY rounds 5–9 then reviewed and converged on the revised design:
revision-driven all-ancestors-terminal queues, scoped owner liveness with exact
disconnect evidence classes, awaited dirty-refresh draining, dynamic waits,
sanitized fork, and the human-facing Antigravity layout.

Round 2 selected `concurrency-lifecycle` and `presentation-compatibility`.
Their findings were confirmed and incorporated: native-writer-safe readiness,
atomic owner visibility, bounded observed-attempt projections, exact-attempt
cancellation, viewport-bounded `/ps history`, grapheme-safe formatting,
pre-truncation argument summaries, dual-version visual acceptance, and
responsive name budgets. AGY rounds 10–14 then closed the remaining
late-reaping/proof-exhaustion and refresh lifecycle cases, including rejected
reaping writes and synchronous supervisor-start failure.

Round 3 repeated those two lenses. Presentation completed with zero findings;
concurrency confirmed one remaining overclaim: dirty flags cannot prove a
commit whose notification has not been observed. The contract now uses a final
confirmation snapshot as the wait-settlement linearization point and limits
`refresh()` to client-observed dirty state. AGY round 15 accepted that change
and its single-flight idle-confirmation guard.

Round 4 rechecks only that final freshness contract. Every frozen plan/source
hash must be verified before findings are accepted. Changed bytes require a new
review ID rather than silent rehashing.

### Formatting Gate Note

A direct Prettier Markdown check reported style differences, but the root
`format:check` glob covers authored JS/TS/JSON/YML sources and does not include
these Markdown documents. No optional reformatting was applied, so the frozen
review bytes and review ID remain valid. `git diff --check` passed.

## Adjudication

Rounds 1–3 findings were confirmed and incorporated; AGY round 15 ended with
`VERDICT: CONVERGED`. Round 4's freshness artifact and parent adjudication are
pending.

## SessionBoard Architecture Reconciliation and Implementation Evidence

`PLAN.md` superseded the earlier profile-wide Board Service/peer-writer design. The
canonical spec/plan now describe the implemented architecture: OpenCode V2 and DSH
use process-local in-memory Boards; Pi uses Session-local `board.jsonl`,
`subagents/`, `transcripts/`, and a live-PID `session.lock`; Research uses
run-scoped registration and local artifacts. A second live Pi opener is read-only,
dead locks are taken over automatically, and no `recovery_required` repair flow
exists. Public `JobDto`, typed result, ArtifactRef, and Research security contracts
remain unchanged.

Current canonical hashes after that reconciliation:

- Spec SHA-256: `436520295dad171e9742147522d6f1380cf07149a64327e2eee4ac0502b6466c`
- Plan SHA-256: `01c18371cb8147a05d1224985cbe4ed1c4f7068ee8ee3d500b29943faa1e8209`

The earlier frozen hashes above are retained as historical plan-review evidence,
not as the current implementation-review identity. Any later substantive spec/plan
edit requires a fresh hash and implementation review.

Implementation evidence completed before the Round 3 review request:

- Root `npm test` passed across all workspaces; Prettier `format:check` passed.
- Offline lifecycle `all`: 16/16 passed; offline cache seal passed.
- Five aligned tarballs: offline packed-install probes 4/4 passed.
- Packed DSH Web composition: 1/1 passed on full Node 24.22.3.
- Real Pi 1.10.0 and 1.11.0: two lanes, queued continuation, 40/80/120-column
  layouts, keyboard/mouse detail/cancel, and parent fork passed.
- Widget screenshots under `/tmp/omagents-pi-session-acceptance-1.10.0/screenshots`
  and `/tmp/omagents-pi-session-acceptance-1.11.0/screenshots` show the completed
  rows leaving the editor widget on the next main turn while history remains.
- Fork evidence is under `/tmp/omagents-pi-fork-session-1.10.0` and
  `/tmp/omagents-pi-fork-session-1.11.0`.

AGY implementation review then inspected the actual SessionBoard code, regression
suites, and screenshots. Rounds 3–5 found and fixed Session switching, Research
artifact authorization/cold reads, read-only refresh, queued cancellation, history
selection, scrolling geometry, and in-flight lock-disposal issues. Round 6 verified
those fixes and the fresh final gates, ending with **VERDICT: CONVERGED** and no
unresolved BLOCKER/HIGH/MEDIUM findings. Raw reports are archived at
`.omagents/hyperplan/agy-review/implementation-round-2.txt` through
`implementation-round-6.txt`. Plan convergence alone was not treated as
implementation acceptance.

## Residual Limitations Accepted for This Revision

- Active follow-ups queue for the next process attempt; there is no mid-turn
  steering or long-lived RPC child.
- Ephemeral process state (background shell jobs and in-memory tool state) does
  not survive attempts; only Pi session entries carry over.
- Queued prompt payloads are not replayed after a parent crash and become
  `interrupted` rather than exactly-once work.
- Resumed attempts retain the original session working directory.
- Sessions are plaintext and have no automatic GC; doctor reports bounded
  count/bytes health and cleanup uses Pi's session picker **All** view.
- The real host integration skips when the peer Pi package cannot be resolved
  offline and runs unconditionally in the real-Pi acceptance run.
- Round 6 left only two non-blocking LOW polish notes: a numeric/string generation
  lookup may revisit one generation on a cold miss, and `research_*` handlers rely
  on Pi's normal `session_start`-before-tool lifecycle. Neither changes artifact
  authorization, selection, or normal-host behavior; no post-convergence rewrite
  was needed.
