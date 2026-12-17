# OpenCode V2 Default Board Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Default-enable a hardened OpenCode V2 legacy Board that durably captures current records, repeatedly presents every unacknowledged outcome, and conditionally retires only the exact outcome fingerprints presented by the current plugin runtime.

**Architecture:** Add host-neutral current-outcome fingerprints, immutable delivery captures, and conditional presentation/acknowledgement transitions to Core without changing persistence. Keep V1 and DSH delivery APIs unchanged, and use the new capture API only in the OpenCode V2 front/in-place Board transaction. Use released OpenCode 2.5.1 primary-context, `experimental.idle`, execution, compaction, revert, and fork boundaries for best-effort recovery; the inactive append-only candidate remains untouched and inactive.

**Tech Stack:** JavaScript ESM, Node.js 24, `node:test`, existing Core `JsonJobStore`, OpenCode 2.5.1 plugin APIs, and a local loopback fake model plus local stdio MCP fixtures for released-host verification. No new runtime dependency.

**Spec:** `docs/specs/2026-12-16-opencode-v2-default-board-recovery-design.md`

## Global Constraints

- Implement approach A only. Production `setupV2(ctx)` must continue calling `setupParallelV2(ctx)` without a candidate port; do not activate, migrate, or silently fall back from a candidate parent.
- Do not change the Board storage path, schema version, persisted job fields, candidate deliveries/checkpoints/tombstones, Board-tail layout, cache markers, or the failed R2 experiment.
- Fingerprints and presented-outcome evidence are process-local. The only persisted notification values remain `pending | injected | acknowledged`.
- Preserve the existing Board heading, sentinel, end marker, front/in-place placement, active-job wording, acknowledgement instruction, 500-character result preview, error rendering, and 200-character status preview.
- OpenCode V2 acknowledgement is heuristic and best-effort. Never describe it as exactly-once delivery, final-request proof, provider acknowledgement, model comprehension, or a human read receipt.
- V1 and DSH retain their current render/inject/ack APIs and lifecycle. Only the host-neutral genuine-backfill reopening rule is shared with their legacy jobs; candidate jobs do not use `markTerminal()`.
- A supplied `requestKind !== "primary"` must leave messages and Board/presentation state untouched. An absent `requestKind` retains primary-compatible behavior.
- Use only released event names for the reduced adapter: `session.compaction.ended|failed`, `session.revert.staged|cleared|committed`, and `session.forked`. Normal V2 acknowledgement uses `ctx.session.hook("experimental.idle")`; deprecated `session.idle` is only an idempotent compatibility fallback.
- Execution state never regresses. Parent execution events never settle independent children, viewing status never acknowledges, and `session.execution.succeeded` never acknowledges an outcome.
- Tests and released-host verification must use no external provider credential, public network call, or live cache/provider experiment.
- Execute in a clean isolated worktree through `using-git-worktrees`. Materialize only the approved spec and this plan there; do not copy or include the current cache-probe/research edits, `research/`, or old Board-tail plans. Before Task 1, confirm the isolated worktree contains none of those experiment modifications.
- Keep all product and test code cross-platform on Linux, macOS, and Windows. Use `path.join()`/`path.resolve()` and bounded process-tree cleanup for host tests.
- Update all five README languages together in Task 6. Do not invent a package version, tag, release, or publication step.
- Every commit step requires separate explicit user authorization. If authorization is absent, skip the commit and continue with the reviewed working tree.

## Review Focus

- **Partial or rewritten outcome block:** a row without its complete `Objective` and applicable `Result`/`Error` detail must not become presented or acknowledged; Task 2 owns the matcher test and Task 5 proves a later real hook can cause this without any exact-delivery claim.
- **Capture/backfill race:** a result arriving after capture but before observation must invalidate the old fingerprint rather than allowing stale injection or idle acknowledgement; Tasks 3 and 4 own the deferred-flush and stale-idle tests.
- **Non-primary copied content:** compaction/title/generate-shaped input containing a completion notice or owned Board must not scan, flush, render, or add presentation evidence; Task 3 owns the byte/revision stability test.
- **Fork history replay:** copied message IDs must remain inert on later fork contexts and after reopen, while a genuinely new fork-scoped job may still recover its result; Tasks 4 and 5 own copied-history and new-child tests.
- **Two storage failure modes:** initialization failure uses a bounded, diagnosed in-memory best-effort fallback, whereas a file-backed flush failure leaves the existing part unchanged and blocks new presentation/acknowledgement; Task 3 owns both tests.

## File Structure

- Create `packages/core/src/job-board/current-outcome.js` for canonical current-outcome fingerprints only.
- Modify `packages/core/src/job-board/job-board.js` for immutable captures, conditional transitions, and genuine-backfill reopening; retain all existing legacy and candidate APIs.
- Modify `packages/core/src/job-board/presenters.js` and `packages/core/src/index.js` to render an immutable capture without changing existing presenter behavior.
- Modify `packages/opencode/src/job-presenters.js` for captured OpenCode formatting and complete outcome-block matching.
- Modify `packages/opencode/src/parallel.js` for the V2-only delivery transaction, process-local evidence, storage diagnostics, released lifecycle hooks/events, and fork isolation.
- Create focused Core tests and extend `tests/job-presenters.test.js` plus `tests/opencode-recovery.test.js`; retain candidate suites as compatibility gates.
- Create a separate `scripts/opencode-v2-board/` local-host verification fixture. Do not import or modify `scripts/cache-probe/`.
- Update the guides, candidate-design addendum, five READMEs, changelog, and documentation-contract tests only in Task 6.

---

### Task 1: Add Core current-outcome capture and conditional transitions

**Files:**

- Create: `packages/core/src/job-board/current-outcome.js`
- Create: `packages/core/test/current-outcome.test.js`
- Modify: `packages/core/src/job-board/job-board.js:390-448,588-600`
- Modify: `packages/core/src/job-board/presenters.js:57-96`
- Modify: `packages/core/src/index.js:20-28`
- Modify: `packages/core/test/presenters.test.js`
- Modify: `packages/core/test/migration-v2.test.js`

**Interfaces:**

- Consumes: existing `canonicalJson(value)`, `isTerminalState(state)`, `#commit(job)`, `#assertLegacyParent(parentSessionId)`, and `#assertLegacyJob(job)`.
- Produces: `fingerprintCurrentOutcome(job: JobRecord): string`, returning 64 lowercase SHA-256 hex characters.
- Produces: `board.captureCurrentDelivery(parentSessionId: string): { active: JobRecord[], outcomes: Array<{ job: JobRecord, fingerprint: string }> }`; every returned record is a structured clone.
- Produces: `board.observePresentedOutcomes(parentSessionId: string, entries: PresentedOutcome[]): PresentedOutcome[]`, where `PresentedOutcome = { jobId: string, fingerprint: string }`.
- Produces: `board.acknowledgePresentedOutcomes(parentSessionId: string, entries: PresentedOutcome[]): PresentedOutcome[]`.
- Produces: `buildCapturedJobBoardContext(capture): string`, exported through Core and consumed by Task 2.
- Retains: `listPendingOutcomes()`, `markInjected(ids)`, and `acknowledgeInjected(parentSessionId)` with unchanged behavior for V1, DSH, and migration callers.

- [ ] **Step 1: Write failing fingerprint and immutable-capture tests**

In `packages/core/test/current-outcome.test.js`, build terminal jobs with fixed IDs, parent IDs, execution states, and terminal timestamps. Assert:

```js
assert.equal(
  fingerprintCurrentOutcome({ ...base, error: { code: "E", details: { a: 1, b: 2 } } }),
  fingerprintCurrentOutcome({ ...base, error: { details: { b: 2, a: 1 }, code: "E" } })
)
assert.notEqual(
  fingerprintCurrentOutcome({ ...base, resultSummary: "x".repeat(500) + "A" }),
  fingerprintCurrentOutcome({ ...base, resultSummary: "x".repeat(500) + "B" })
)
assert.notEqual(
  fingerprintCurrentOutcome(base),
  fingerprintCurrentOutcome({ ...base, resultSummary: "" })
)
assert.notEqual(
  fingerprintCurrentOutcome(base),
  fingerprintCurrentOutcome({ ...base, error: "" })
)
```

Also prove object array order remains significant and that changing only `notificationState`, `revision`, or `updatedAt` does not change the fingerprint.

Create one running, one pending, one injected, one acknowledged, and one other-parent job. Assert `captureCurrentDelivery("parent-1")` contains the active job and only the pending/injected outcomes, in Board insertion order. Mutate a captured record and assert the live Board record is unchanged. Save and reopen a `MemoryStore` snapshot containing an injected outcome and assert it appears in the restored capture without a migration write or schema change.

In `packages/core/test/presenters.test.js`, assert existing `buildJobBoardContext()` still renders pending but not injected outcomes, while `buildCapturedJobBoardContext(capture)` renders active plus pending/injected records and excludes acknowledged/other-parent records. Keep all existing anchor and 500-character preview assertions.

- [ ] **Step 2: Run the new tests to verify they fail**

Run: `node --test packages/core/test/current-outcome.test.js packages/core/test/presenters.test.js`

Expected: FAIL because `current-outcome.js`, `captureCurrentDelivery()`, and `buildCapturedJobBoardContext()` do not exist.

- [ ] **Step 3: Implement fingerprints, capture, and captured formatting**

In `current-outcome.js`, hash `canonicalJson()` of a domain-separated object containing `jobId`, `parentSessionId`, `host`, `hostTaskId`, `executionState`, `terminalAt`, and explicit present/absent wrappers for the complete `resultSummary` and `error` values. Do not include notification or presentation bookkeeping.

In `JobBoard.captureCurrentDelivery()`, select active jobs and terminal pending/injected jobs for exactly one legacy parent, clone only those records, and calculate each outcome fingerprint from the same cloned current record. Do not call `snapshot()` or copy delivery/checkpoint history.

Extract the existing Board formatter into a private formatter over active/outcome records. `buildCapturedJobBoardContext(capture)` uses the captured records; existing `buildJobBoardContext()` retains its current active-plus-pending selection and byte format.

- [ ] **Step 4: Run capture and presenter tests to verify they pass**

Run: `node --test packages/core/test/current-outcome.test.js packages/core/test/presenters.test.js packages/core/test/migration-v2.test.js`

Expected: PASS, including version-1/version-2 and candidate fixtures with no schema or migration-write change.

- [ ] **Step 5: Write failing conditional-transition and backfill tests**

Add tests proving:

```js
const capture = board.captureCurrentDelivery("parent-1")
const expected = [{ jobId: finished.id, fingerprint: capture.outcomes[0].fingerprint }]
assert.deepEqual(board.observePresentedOutcomes("parent-1", expected), expected)
assert.equal(board.get(finished.id).notificationState, "injected")
const revision = board.revision
assert.deepEqual(board.observePresentedOutcomes("parent-1", expected), expected)
assert.equal(board.revision, revision)
assert.deepEqual(board.acknowledgePresentedOutcomes("parent-1", expected), expected)
assert.equal(board.get(finished.id).notificationState, "acknowledged")
```

Cover wrong parent, wrong fingerprint, missing/pruned job, pending acknowledgement, and a second injected job omitted from the supplied set; none may transition. For each of pending, injected, and acknowledged states, supply a previously missing result or error through an equivalent `markTerminal()` observation and assert notification returns to `pending` while execution state and `terminalAt` remain unchanged. Assert an old presented entry cannot observe or acknowledge the backfilled fingerprint. Assert a repeated observation adding no field is revision-stable, a present empty/null value is not treated as missing under the existing `undefined` fill rule, and a conflicting terminal state cannot rewrite the first terminal state.

- [ ] **Step 6: Run the transition tests to verify they fail**

Run: `node --test packages/core/test/current-outcome.test.js`

Expected: FAIL because the conditional methods are absent, and genuine backfill currently leaves injected/acknowledged notification state unchanged.

- [ ] **Step 7: Implement conditional transitions and genuine-backfill reopening**

`observePresentedOutcomes()` must synchronously recheck parent, terminal state, live fingerprint, and `pending|injected` state. Commit only `pending -> injected`; return only matching live entries, including an already-injected match without a semantic write.

`acknowledgePresentedOutcomes()` must recheck the same identity/fingerprint and require live `injected`; commit each match through `#commit()` and return only acknowledged entries. Never fall back to parent-wide acknowledgement.

In the equivalent-terminal branch of `markTerminal()`, when at least one previously missing result/error field is added, set `notificationState = "pending"` before `#commit(job)`. Fill only missing fields and leave execution state and terminal timestamp sticky. Do not alter candidate append/projection methods.

- [ ] **Step 8: Run the complete Core compatibility gate**

Run: `npm test --workspace @omagents/core`

Expected: PASS, including legacy migration, downgrade, candidate protocol/state, retention, presenter, and storage suites.

- [ ] **Step 9: Commit only with explicit user authorization**

```bash
git add packages/core/src/job-board/current-outcome.js packages/core/src/job-board/job-board.js packages/core/src/job-board/presenters.js packages/core/src/index.js packages/core/test/current-outcome.test.js packages/core/test/presenters.test.js packages/core/test/migration-v2.test.js
git commit -m "fix(core): recover current job outcomes by fingerprint"
```

---

### Task 2: Render captured OpenCode outcomes and match complete blocks

**Files:**

- Modify: `packages/opencode/src/job-presenters.js`
- Modify: `tests/job-presenters.test.js`

**Interfaces:**

- Consumes: Task 1 `captureCurrentDelivery()` and `buildCapturedJobBoardContext(capture)`.
- Produces: `buildOpenCodeJobBoardContext(board, parentSessionId, capture?)`: existing two-argument calls retain their current output; a supplied capture renders only that capture and maps Core job IDs/states to existing OpenCode legacy labels.
- Produces: `matchOpenCodePresentedOutcomes(capture, contextText): PresentedOutcome[]` for Task 3.

- [ ] **Step 1: Write failing captured-format and complete-block tests**

Use a real legacy Core Board with one result-bearing job, one error-bearing job, one active job, and another-parent job. Assert captured OpenCode text uses `hostTaskId` and legacy execution labels while retaining the exact Core anchors and bounded result preview.

Assert the matcher returns each captured `{jobId, fingerprint}` only when its full row and detail block occur in `contextText`. Add separate removals of the identifying row, `Objective`, `Result`, and `Error`; each removal must exclude only the affected outcome. Assert active-only text, another parent's text, a sentinel without a pending section, and a 501st-character result truncation mismatch do not manufacture a match. A terminal job with neither result nor error requires its row plus `Objective`, not an invented detail line.

- [ ] **Step 2: Run the helper tests to verify they fail**

Run: `node --test tests/job-presenters.test.js`

Expected: FAIL because `matchOpenCodePresentedOutcomes` is not exported and captured formatting is not implemented.

- [ ] **Step 3: Implement captured formatting and exact per-outcome block matching**

When a capture is supplied, format through `buildCapturedJobBoardContext()` and perform the existing Core-to-legacy row replacement using only captured active/outcome records.

For matching, derive the expected pending section from that same captured OpenCode rendering. For each captured outcome, locate its complete legacy identifying row and the block ending at the next captured outcome row or `JOB_BOARD_ACK`; return its fingerprint only if that entire nonempty block is present in the actual owned part text. Do not accept row-only/prefix matches and do not parse prompt text as Board state.

- [ ] **Step 4: Run presenter compatibility tests**

Run: `node --test tests/job-presenters.test.js packages/core/test/presenters.test.js`

Expected: PASS; existing two-argument OpenCode formatting, DSH status projections, anchors, and previews remain unchanged.

- [ ] **Step 5: Commit only with explicit user authorization**

```bash
git add packages/opencode/src/job-presenters.js tests/job-presenters.test.js
git commit -m "fix(opencode): match complete captured outcome blocks"
```

---

### Task 3: Make the V2 primary delivery capture-flush-render-observe transaction

**Files:**

- Modify: `packages/opencode/src/parallel.js:188-268,621-727,1024-1052,1431-1498,1517-1539`
- Modify: `tests/opencode-recovery.test.js`
- Modify: `tests/plugin-v2.test.js` only if its hook-registration assertions need the new primary guard

**Interfaces:**

- Consumes: Task 1 capture/observation methods and Task 2 formatting/matching.
- Produces: private `updateBoardPart(parts, boardText, { cloneReferencePart? }): { updated: boolean, contextText: string }`; malformed legacy input returns `updated: false` without mutation.
- Produces: private `injectCurrentBoardIntoParts({ board, entry, parentSessionId, parts }): Promise<PresentedOutcome[]>` for V2 only.
- Produces: entry-scoped `recordLegacyPresentation()`, `clearLegacyPresentation()`, `clearAllLegacyPresentations()`, and `acknowledgeLegacyPresentation()` helpers over `Map<parentSessionId, Map<jobId, Set<fingerprint>>>`; Task 4 consumes them.
- Produces: bounded adapter diagnostic code `ERR_OPENCODE_BOARD_NON_DURABLE`, exposed through existing V2 `parallel_status.diagnostics` with `occurrences` and `lastAt`.

- [ ] **Step 1: Update deliberately changed expectations and write failing transaction tests**

In `tests/opencode-recovery.test.js`, change the V2 duplicate/restart/legacy-block expectations so an injected outcome remains visible on a second pre-idle primary context. Keep the equivalent V1 duplicate test expecting no second Board. Rename the restart test to describe unacknowledged-outcome retention and assert both resumed contexts contain the result before idle.

Add a crash-after-injected case: complete and present a job, close without idle, reopen the same real JSON store, and assert the restored injected outcome is rendered again. Task 4 adds the assertion that this runtime's later presentation, rather than the restored persisted state alone, is what permits conditional idle acknowledgement.

Add these independent cases:

1. **Non-primary no-op:** pass `requestKind: "compaction"` and separately `"generate"` with copied completion text and an owned Board. Deep-equal messages before/after, assert Board revision/notification state are unchanged, and assert no capture/flush occurs. System-prompt registration is outside this message snapshot.
2. **Storeless fallback:** make store loading fail by using a directory as the store path, then complete and present a job. Assert the result is visible and status contains one bounded `ERR_OPENCODE_BOARD_NON_DURABLE` diagnostic after repeated contexts; never call the fallback durable.
3. **Flush failure:** after one successful Board rendering, force the next real `JsonJobStore.save()` to reject. Assert the prior Board part text is byte-identical, the new outcome stays pending, presented evidence is cleared, existing persistence diagnostics remain visible, and status/cancellation still work. Handle the expected sticky close rejection explicitly in cleanup.
4. **Capture/backfill race:** capture the real opened Board through a temporary `JobBoard.open` wrapper, defer `JsonJobStore.flush()`, start a primary render, backfill a missing result through the captured live Board, then release the flush. Assert the stale capture is not marked injected; the following healthy primary renders the new result and marks its new fingerprint injected.

Use `contextV2(..., { requestKind })` only after extending that helper compatibly; do not weaken the existing completion-authentication assertions.

- [ ] **Step 2: Run the V2 tests to verify they fail**

Run: `node --test tests/opencode-recovery.test.js`

Expected: FAIL on second-pre-idle retention/restored-injected delivery, non-primary mutation, missing diagnostic, and stale-capture handling.

- [ ] **Step 3: Implement the V2 transaction and runtime diagnostics**

Refactor the existing owned/legacy Board mutation into `updateBoardPart()` without changing its anchors or placement. Keep the existing V1 `injectBoardIntoParts()` selection and `markInjected()` behavior over that primitive.

For V2, implement this order exactly: authenticated native scan -> immutable capture -> mandatory `board.flush()` only when `entry.storageDurable === true` -> render the same capture -> mutate the owned part -> match complete blocks -> `board.observePresentedOutcomes()` -> add returned fingerprints to the parent-scoped set. Multiple fingerprints for one job are additive; live Core checks make an old fingerprint harmless and prevent it from overwriting newer evidence.

On file-backed flush failure, do not call `updateBoardPart()`, clear that parent's evidence, retain in-memory jobs, and return without injecting. On malformed owned/legacy input or failed observation, conservatively clear that parent's evidence. Storeless/injected in-memory Boards skip only the flush await and remain best-effort.

Record one coalesced non-durable adapter diagnostic when initialization falls back to `new JobBoard()`; cap the adapter diagnostic list at 100 and pass it together with candidate diagnostics to V2 `buildLegacyParallelStatus()`. Do not add DSH-style store repair/degradation semantics.

Immediately after system-prompt setup and before candidate/fork handling, native scanning, capture, or Board mutation, return when a supplied request kind is not `primary`. Leave non-primary messages and presentation evidence untouched.

- [ ] **Step 4: Run focused transaction and V1 compatibility tests**

Run: `node --test tests/opencode-recovery.test.js tests/job-presenters.test.js tests/plugin-v2.test.js`

Expected: PASS for the new V2 transaction and unchanged V1 rendering/cancellation behavior. Acknowledgement-specific assertions that require Task 4's hook are added there, not bypassed here.

- [ ] **Step 5: Commit only with explicit user authorization**

```bash
git add packages/opencode/src/parallel.js tests/opencode-recovery.test.js tests/plugin-v2.test.js
git commit -m "fix(opencode): flush and observe v2 board deliveries"
```

---

### Task 4: Add heuristic idle, execution recovery, and fork isolation

**Files:**

- Modify: `packages/opencode/src/parallel.js:976-1022,1246-1388,1390-1515,1616-1624`
- Modify: `tests/opencode-recovery.test.js`
- Test compatibility: `tests/opencode-candidate.test.js`, `tests/opencode-candidate-recovery.test.js`, `tests/opencode-candidate-proof.test.js`, `tests/plugin-v2.test.js`

**Interfaces:**

- Consumes: Task 3 evidence helpers and `board.acknowledgePresentedOutcomes()`.
- Produces: private `acknowledgeLegacyIdle(parentSessionId)` that flattens only that parent's evidence, calls Core conditionally, and clears the set in `finally`.
- Produces: private `classifyV2Interruption(reason): "cancelled" | "interrupted" | "shutdown"` for legacy child events.
- Produces: entry-scoped fork tracking: `forkSessions: Set<string>`, `initializedPrimaryScopes: Set<string>`, and `forkCopiedMessageIds: Map<string, Set<string>>`; none is persisted.

- [ ] **Step 1: Write failing idle and stale-acknowledgement tests**

Assert `captured.sessionHooks["experimental.idle"]` is registered. Across two primary contexts, prove pending/injected outcomes remain visible; parent `session.execution.succeeded` alone and an idle with an empty presented set do not acknowledge. After a real presentation, invoke the hook with `{sessionID, background: false}` and assert only matching presented outcomes become acknowledged. A repeated hook is revision-stable.

Prove deprecated `session.idle` applies the same conditional rules and cannot acknowledge a job that was merely persisted as injected after restart but never presented by this runtime. After genuine backfill, an old idle cannot acknowledge the new pending fingerprint; after backfill after acknowledgement, the next primary presents the new result before a new idle can retire it.

Add an event-stream termination case: present an outcome, terminate the fake subscription, then invoke the idle hook and assert no acknowledgement. Reopening and presenting again creates fresh evidence.

- [ ] **Step 2: Run idle tests to verify they fail**

Run: `node --test tests/opencode-recovery.test.js`

Expected: FAIL because no `experimental.idle` session hook exists and legacy `session.idle` still uses parent-wide acknowledgement.

- [ ] **Step 3: Implement conditional idle boundaries and stream invalidation**

Register `ctx.session.hook("experimental.idle", ...)`; ignore candidate parents and never read or require `lastSuccessfulPrimary`. Do not register reduced acknowledgement through event-subscribed `experimental.idle`.

Route legacy parent `session.idle` through the same helper only as compatibility fallback. Known child idle retains its child execution meaning and never becomes parent presentation evidence. `session.execution.succeeded` retains child settlement only and performs no parent acknowledgement.

Clear all process-local presentation evidence when the event subscription terminates/errors and during cleanup. Parent `session.execution.failed|interrupted` clears only that parent's evidence and never changes independent child execution state.

- [ ] **Step 4: Run the idle tests to verify they pass**

Run: `node --test tests/opencode-recovery.test.js`

Expected: PASS for conditional hook/fallback acknowledgement, stale-fingerprint rejection, parent success/failure behavior, and stream invalidation.

- [ ] **Step 5: Write failing interruption, compaction/revert, and fork tests**

Update the existing cancellation event to use `reason: "user"`. Add a table proving legacy child `user -> cancelled`, `superseded|inactivity|missing|unknown -> interrupted`, and `shutdown -> active` with no fabricated terminal notification. Reopen after shutdown with a readable completed host result and assert reconciliation settles/backfills it.

For each exact event `session.compaction.ended`, `.failed`, `session.revert.staged`, `.cleared`, and `.committed`, assert presented evidence is invalidated (a subsequent artificial idle acknowledges nothing), pending/injected outcomes render on the next primary, and running/terminal execution facts do not roll back. Already acknowledged outcomes remain acknowledged without genuine backfill.

Cover all three fork signals independently: `session.forked` with `{sessionID: fork, parentID: source, boundary}`, `ctx.session.hook("fork")` with `{sessionID: fork}`, and missed-signal fallback through `ctx.session.get()` returning `{fork: {sessionID: source, boundary}, parentID: source}`. On first and later fork primary contexts, copied completion IDs and copied Board parts must not backfill/acknowledge the source. Remove copied owned/legacy Board text without damaging surrounding user text. Launch a new job in the fork after the boundary but before its first primary and prove its new completion message ID is not misclassified as copied; a second new job after initialization must also affect only fork scope. Assert a source-parent idle/fork event does not reopen or retire source outcomes.

- [ ] **Step 6: Run lifecycle/fork tests to verify they fail**

Run: `node --test tests/opencode-recovery.test.js`

Expected: FAIL on reason mapping, actual compaction/revert invalidation, fork-hook registration, and copied-history suppression.

- [ ] **Step 7: Implement released lifecycle routing and fork isolation**

Classify only known legacy child interruption events by `data.reason`; `shutdown` leaves `running|cancelling` unchanged for restart reconciliation. Preserve candidate controller routing and V1 behavior.

Subscribe to the five exact compaction/revert event names and clear only reduced legacy parent evidence. On `session.forked`, mark the new fork and leave the source parent/evidence untouched. Register the separate `fork` session hook as the second signal.

On each scope's first primary, if no event/hook marked it, read `ctx.session.get()` and normalize `response.data ?? response`; a truthy `info.fork` establishes fork scope. When the separate fork hook supplies only `{sessionID}`, perform the same lookup to obtain the boundary. If the lookup fails, conservatively skip native text scanning for that first context and retry detection later rather than inventing ownership.

On the first fork primary with a known boundary, record only visible message IDs at or before that boundary as copied; IDs after the boundary remain eligible new fork evidence. Skip copied IDs and remove copied owned/legacy Board blocks before normal fork-scoped capture/render. Without a known boundary, conservatively treat the currently visible pre-initialization IDs as copied for that pass, but never suppress an ID first observed after scope initialization. On later fork contexts, skip recorded copied IDs and idless historical synthetic notices; scan genuinely new IDs normally. Never copy jobs or presentation sets to the fork. A new fork-scoped Board is built only from jobs whose `parentSessionId` is the fork.

- [ ] **Step 8: Run OpenCode and candidate compatibility suites**

Run: `node --test tests/opencode-recovery.test.js tests/plugin-v2.test.js tests/opencode-candidate.test.js tests/opencode-candidate-recovery.test.js tests/opencode-candidate-proof.test.js`

Expected: PASS. Candidate parents retain their own protocol behavior and never enter reduced presentation or idle acknowledgement; production registration still supplies no candidate port.

- [ ] **Step 9: Commit only with explicit user authorization**

```bash
git add packages/opencode/src/parallel.js tests/opencode-recovery.test.js tests/plugin-v2.test.js
git commit -m "fix(opencode): recover v2 outcomes across host boundaries"
```

---

### Task 5: Add the released OpenCode 2.5.1 offline composition gate

**Files:**

- Create: `scripts/opencode-v2-board/run.js`
- Create: `scripts/opencode-v2-board/fake-model.js`
- Create: `scripts/opencode-v2-board/fixture-plugin.js`
- Create: `scripts/opencode-v2-board/fixture-mcp.js`
- Modify: `package.json` scripts and formatting globs for `scripts/opencode-v2-board/*.js`

**Interfaces:**

- Consumes: production `packages/opencode/src/index.js`, a released host selected by `OMAGENTS_OPENCODE_BIN` (default `opencode`), and only loopback HTTP/stdio transports.
- Produces: `npm run test:opencode-v2`, which fails unless `opencode --version` reports `2.5.1` and every scenario passes; it never silently skips a missing/wrong host.
- Produces: sanitized JSONL hook/event/request evidence and a scenario summary in an isolated temporary directory removed on success/failure after diagnostics are printed.

- [ ] **Step 1: Build the fully offline host fixture**

`fake-model.js` starts an Anthropic-compatible loopback server with scripted final text, native `subagent` tool calls, multi-step tool continuation, HTTP failure, and stalled-response modes. Use a dummy provider key and bind only to `127.0.0.1`; do not import the cache-probe loopback.

`fixture-mcp.js` implements a Node-builtins-only stdio MCP initialize/tools-list fixture. In the isolated OpenCode config, supply local entries for every MCP name the plugin can register (`agentmemory`, `codegraph`, `context7`, `websearch`, and `grep_app`/`github`) so user precedence prevents `npx` downloads and remote MCP connections.

`fixture-plugin.js` loads after the production adapter, records primary context drafts and `experimental.idle`/compaction/generate/title/fork hooks plus subscribed event names/payloads, and supports a scenario that removes or rewrites the owned Board after OmAgents has rendered it. It must not inject a candidate host, synthesize `lastSuccessfulPrimary`, or wait for deprecated `session.idle`.

`run.js` creates isolated HOME/XDG/config/data/temp/project directories, starts `opencode serve --hostname 127.0.0.1 --port <reserved-local-port>`, uses the local HTTP API for session/prompt/fork/compaction/revert/interrupt operations, and applies independent startup/scenario/overall timeouts with POSIX process-group and Windows process-tree cleanup.

- [ ] **Step 2: Encode the real-host scenarios and assertions**

Run these scenarios against the same production adapter, resetting isolated state between independent cases:

1. **Primary multi-step and idle:** a child completes; two primary model requests before normal idle retain the same unacknowledged outcome. The recorded `experimental.idle` hook follows presentation and only then does JSON state become acknowledged. Assert no candidate proof or deprecated idle event participates.
2. **Primary-only composition:** actual compaction/generate/title activity uses its separate hooks and carries no injected Board; the production context log contains only primary request kinds.
3. **Execution outcomes:** fake-model failure and API interruption produce parent execution failure/interruption without acknowledgement or child regression; a later successful primary redelivers. A control-only success has no acknowledgement opportunity.
4. **Compaction and revert:** real host operations emit exactly `session.compaction.ended|failed` and `session.revert.staged|cleared|committed` as applicable, invalidate presentation evidence, and preserve execution facts.
5. **Restart after injected:** kill the host after the fake model receives a complete Board but before it answers/idle occurs; reopen and assert the persisted injected outcome appears in the next primary request.
6. **Later-hook mutation:** remove `Objective`/`Result` or the whole owned part after OmAgents. Assert the fixture proves the mutation and that the evidence distinguishes OmAgents' draft observation from final post-hook/provider content. If normal idle follows, heuristic acknowledgement remains possible and must be reported as accepted best-effort composition behavior; do not require exact post-hook detection or claim the incomplete provider draft was independently observed by Core.
7. **Child shutdown and restart:** stop the host with active child work, preserve active state under `shutdown`, then reconcile the readable final outcome after restart without fabricating success.
8. **Fork with copied history:** use the real fork API with copied native notices/Board text, assert copied IDs never backfill or acknowledge the source, then launch/complete a new fork-scoped child and assert independent ownership and delivery.

Every assertion must inspect the real JSON Board plus sanitized hook/event/model evidence. No assertion may wait for `lastSuccessfulPrimary`, use candidate event names, or require public network access.

- [ ] **Step 3: Run the released-host gate**

Run: `OMAGENTS_OPENCODE_BIN=/usr/bin/opencode npm run test:opencode-v2`

Expected: PASS on OpenCode `2.5.1`, with every scenario listed in the summary and no external provider credential/network use. If a scenario exposes an adapter defect, return to the owning task and add a focused regression before fixing it; do not relax or delete the scenario.

- [ ] **Step 4: Run formatting and offline static checks**

Run: `npm run format:check && node --check scripts/opencode-v2-board/run.js && node --check scripts/opencode-v2-board/fixture-plugin.js`

Expected: PASS. The normal repository formatter must cover the new directory without formatting or modifying `scripts/cache-probe/` as part of this change.

- [ ] **Step 5: Commit only with explicit user authorization**

```bash
git add package.json scripts/opencode-v2-board/run.js scripts/opencode-v2-board/fake-model.js scripts/opencode-v2-board/fixture-plugin.js scripts/opencode-v2-board/fixture-mcp.js
git commit -m "test(opencode): verify board recovery on released host"
```

---

### Task 6: Document the reduced contract and run the complete gate

**Files:**

- Modify: `AGENTS.md`, `packages/core/AGENTS.md`, `packages/opencode/AGENTS.md`
- Modify: `packages/dsh/AGENTS.md`, `packages/dsh/docs/job-board.md` only for shared genuine-backfill behavior
- Modify: `docs/specs/2026-12-10-opencode-v2-durable-job-board-design.md` with a dated addendum
- Modify: `README.md`, `README.zh-cn.md`, `README.ja.md`, `README.ko.md`, `README.tr.md`
- Modify: `CHANGELOG.md` under a new `Unreleased` section, without a version
- Modify: `tests/documentation.test.js`
- Verify: `docs/specs/2026-12-16-opencode-v2-default-board-recovery-design.md` records the existing approval accurately

**Interfaces:**

- No code interface.

- [ ] **Step 1: Update the documentation contract tests first**

Strengthen `tests/documentation.test.js` to require the root/Core/OpenCode guides to state: pending and injected current outcomes are V2-deliverable; complete captured blocks plus live fingerprints guard transitions; released `experimental.idle` is heuristic best-effort; genuine backfill reopens notification without execution regression; store initialization fallback is non-durable and diagnosed; and `parallel_status` remains the complete authoritative retained-record read.

Retain every inactive-candidate guard and add assertions that public documentation exposes no rollout switch, final-request-proof claim, exactly-once promise, new Board path/schema, or Board-tail/cache change. Require all five README files to carry the same user-visible semantics in their respective languages and require the candidate-design addendum to preserve both full-candidate blockers.

- [ ] **Step 2: Run documentation tests to verify they fail**

Run: `node --test tests/documentation.test.js`

Expected: FAIL because the reduced default contract and addendum are not yet documented.

- [ ] **Step 3: Update guides, addendum, README translations, and changelog**

In the root/Core/OpenCode guides, describe only the implemented reduced current-record behavior and the exact released event/hook names. Preserve the candidate module ownership and production-inactivity sections.

Add a 2026-12-16 addendum to the full candidate design stating that the reduced profile supersedes only its rejection of a minimal intermediate **as the near-term default product decision**. It does not activate the candidate, satisfy final successful-primary ID/hash proof or typed attempt-correlated capacity requirements, or prove released-host candidate compatibility.

In DSH documentation, add only that a genuine equivalent-terminal result/error backfill reopens a legacy outcome even after injection/acknowledgement. Keep DSH commit-confirmed snapshot and native `agent/turn-stopping` semantics unchanged.

Add the same concise OpenCode V2 user-facing paragraph to all five README languages: unacknowledged outcomes may repeat across primary contexts until heuristic idle acknowledgement; genuine late result/error details are re-notified; duplicates after uncertain delivery are possible; and `parallel_status` is the authoritative complete retained-record read. Do not translate this into an exactly-once or model-comprehension claim.

Add `CHANGELOG.md` `## [Unreleased]` / `### Fixed` entries for V2 restart/multi-step recovery, conditional fingerprints, backfill reopening, interruption/fork handling, and diagnosed non-durable fallback. Do not add a version or release date.

- [ ] **Step 4: Run formatting, documentation, syntax, and unit gates**

```bash
npm run format
npm run format:check
git diff --check
node --check packages/opencode/src/index.js
node --check packages/opencode/src/parallel.js
node --test tests/documentation.test.js
python -m compileall -q packages/core/skills/deep-research/scripts
python -m compileall -q packages/core/skills/_shared/scripts
npm test
npm run build --workspace @omagents/omagents-dsh
npm test --workspace @omagents/omagents-dsh
```

Expected: all PASS. Formatting must not include the pre-existing cache-probe/research modifications in this product change; inspect the diff rather than staging by broad directory.

- [ ] **Step 5: Run packed, browser, and released-host verification**

```bash
npm run pack:all
npm run test:packed
npm run test:browser
OMAGENTS_OPENCODE_BIN=/usr/bin/opencode npm run test:opencode-v2
```

Expected: all PASS with local fixtures and no live provider/cache experiment. Browser verification is required because shared backfill behavior can alter the DSH notification surface.

- [ ] **Step 6: Audit the final diff and documentation scope**

Run `git status --short` and `git diff --name-only`; confirm no `research/`, `scripts/cache-probe/`, `tests/cache-probe*.test.js`, Board-tail experiment plan, package-version, tag, or release file changed. Confirm candidate source changes, if any, are limited to tests required by shared Core compatibility and contain no activation behavior. Review the accepted limitations against Spec §§9–11 and ensure no test or document upgrades them into exact guarantees.

- [ ] **Step 7: Commit only with explicit user authorization**

```bash
git add AGENTS.md packages/core/AGENTS.md packages/opencode/AGENTS.md packages/dsh/AGENTS.md packages/dsh/docs/job-board.md docs/specs/2026-12-10-opencode-v2-durable-job-board-design.md README.md README.zh-cn.md README.ja.md README.ko.md README.tr.md CHANGELOG.md tests/documentation.test.js
git commit -m "docs: describe best-effort opencode board recovery"
```

---

## Rollback

Revert only the product, test, fixture, and documentation changes listed in this plan. Reuse the existing Board file without conversion: every persisted notification value remains readable by older packages. Never delete `job-board.json`, candidate deliveries/checkpoints/tombstones, or experiment evidence as part of rollback. Publication remains a separate aligned four-package decision requiring explicit user authorization and the normal release gate.
