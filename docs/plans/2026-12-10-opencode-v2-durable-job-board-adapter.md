# OpenCode V2 Durable Job Board Adapter Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement an offline-testable OpenCode V2 candidate controller for durable segmented synthetic delivery, exact successful-primary acknowledgement, recovery-pass coalescing, checkpoints, fork/revert handling, and per-parent legacy isolation without activating it in production.

**Architecture:** Add focused candidate modules beside the existing lifecycle adapter and inject a narrow host port in tests. Store one controller per shared Board runtime, keep legacy hooks unchanged for legacy parents, and never call the legacy injector or parent-wide ack for a candidate parent. `setupV2()` continues to call `setupParallelV2(ctx)` with no candidate host port, so current production remains legacy until a real released host supplies both contracts.

**Tech Stack:** Node.js 24, JavaScript ESM, OpenCode V2 plugin hooks, Core candidate APIs, `node:test`, fault-injecting fake host/instruction-entry sink.

**Spec:** `docs/specs/2026-12-10-opencode-v2-durable-job-board-design.md`

**Depends on:** `docs/plans/2026-12-10-durable-job-board-core.md`

## Global Constraints

- Production `setupV2()` supplies no candidate host port and activates no parent. Internal fake-host composition is not evidence of real host support or a passing rollout gate.
- Do not import an OpenCode SDK or add a runtime host dependency. The host port is an internal adapter interface, not a claim about a future host's exact method signatures.
- OpenCode 2.4.5 was the audited source baseline; the local 2.5.1 binary also has no static evidence of `lastSuccessfulPrimary`, `opencode-request-message-sha256-v1`, `SESSION_INPUT_TOO_LARGE`, or `compactionEpoch`. Neither version may activate candidate mode.
- Candidate and legacy delivery are mutually exclusive per parent. Once candidate, a parent never returns to draft injection or ordinary-idle parent-wide acknowledgement.
- Candidate activation requires a durable file-backed Board, both host contracts, and explicit internal activation. The in-memory store-initialization fallback is not candidate storage.
- Only `experimental.idle.lastSuccessfulPrimary` with final message IDs and hashes can acknowledge. Native notices, ordinary idle, request construction, checkpoints, execution settlement, Step/HTTP/WebSocket/cache events, and human inactivity cannot.
- Only structured `SESSION_INPUT_TOO_LARGE`, `retryable: false`, exact scope/parent/model/epoch, and required attempt correlation can create a capacity barrier. Never parse provider strings or HTTP statuses.
- Keep one sole-current attempt per segment, bounded metadata, no timers, no same-turn failure retry, and independent per-parent queues.
- Keep tool schemas, parallel system instructions, committed event history, `/ps`, `parallel_status`, and `cancel_task` stable. Preserve native `interrupted` as `interrupted` in candidate events.
- Do not modify cache-probe/research files, inspect credentials, run provider traffic, change dependencies/versions, perform upstream work, release, or mutate Git. Commit steps require separate explicit authorization.
- Inactive internal implementation does not justify a production README/default claim. Update developer guides only for actual new module boundaries; all five READMEs remain gated on future user-facing activation.

## Review Focus

- A later plugin may delete or rewrite a synthetic message with the same ID; Task 3 pins `later deletion and same-ID rewrite never acknowledge`.
- A shared Board opened by two setups must not create competing dispatchers; Task 4 pins `shared runtime coalesces candidate work and disposes it once`.
- Store initialization may fall back to memory; Task 4 pins `memory fallback cannot activate or dispatch candidate events`.
- Compaction is a request hook today, not a completed-compaction event; Task 5 pins `compaction request and checkpoint writes never acknowledge`.
- A fork or revert may copy/remove durable history while execution continues; Task 5 pins `fork has no ownership and ambiguous revert reopens without rolling back execution`.

---

### Task 1: Define the internal host port and exact request-proof primitives

**Files:**

- Create: `packages/opencode/src/durable-v2/host-port.js`
- Create: `packages/opencode/src/durable-v2/request-proof.js`
- Create: `tests/opencode-candidate-proof.test.js`

**Interfaces:**

- Produces: `assertCandidateHostPort(host)` requiring `hostVersion`, `getModelRef(parent)`, `getCompactionEpoch(parent)`, `synthetic({ parentSessionId, text }): Promise<{ messageId: string }>`, `capabilities.successfulPrimaryHash === "opencode-request-message-sha256-v1"`, and `capabilities.typedCapacityErrors === true`.
- Produces: `hashRequestMessage(message): string` using SHA-256 over canonical provider-neutral request-message JSON.
- Produces: `readSuccessfulPrimaryProof(event, parentSessionId): { hashAlgorithm, messageIDs, messageHashes } | null` as a detached snapshot.
- Produces: `classifyCandidateFailure(error, { parentSessionId, requestKind, attemptMessageId?, expectedModelRef, expectedCompactionEpoch }): "capacity" | "ordinary"`, where `requestKind` is `"synthetic-admission" | "primary"`.
- Consumes: no Core OpenCode special case and no provider response/body parser.

- [x] **Step 1: Write failing canonical request-hash fixtures**

Cover lexicographically sorted object keys, preserved array order, UTF-8 bytes, omitted stored-only message `metadata`, included unknown model-visible fields, and lowercase hex SHA-256. Assert equivalent objects with different insertion order hash equally, while array reordering, part edits, and same-ID text rewrites hash differently.

Use fixed expected hashes shared as fixtures for the future host contract; do not derive expectations by calling the same implementation twice.

- [x] **Step 2: Write failing proof and typed-failure tests**

Assert proof fails closed for wrong parent, missing IDs/hashes, unknown algorithm, duplicate/conflicting IDs, and malformed values. Assert the returned proof is detached: mutating the event's original ID array/hash record after reading cannot change the snapshot used for acknowledgement. Assert compaction/title/generate/control-only request kinds are ineligible.

Assert only this shape returns `capacity`:

```js
{
  code: "SESSION_INPUT_TOO_LARGE",
  retryable: false,
  sessionID: parentSessionId,
  scope: "primary-request",
  requestKind: "primary",
  attemptMessageID: "message-1",
  modelRef: "exact-model",
  compactionEpoch: "epoch-1"
}
```

Assert synthetic-admission errors rely on the rejected Promise's attempt context, while primary-request errors require the exact current `attemptMessageID`. For both scopes, require the structured `modelRef`/`compactionEpoch` to equal `expectedModelRef`/`expectedCompactionEpoch`; the controller obtains those expectations from the current host port. Provider-like messages, status 413, wrong scope/parent/model/epoch, and uncorrelated failures remain `ordinary`.

- [x] **Step 3: Run the proof suite to verify it fails**

Run: `node --test tests/opencode-candidate-proof.test.js`

Expected: FAIL because the new modules do not exist.

- [x] **Step 4: Implement the host-port validator and pure proof helpers**

Implement canonical serialization recursively without a hardcoded model-visible field allowlist. Exclude only the contract-defined stored-only message `metadata`; preserve every other field and array order. Validate proof objects by copying the required snapshot values before use.

`assertCandidateHostPort()` validates only the injected internal port. It does not detect production support, monkey patch the host, or imply that OpenCode 2.4.5/2.5.1 is compatible.

- [x] **Step 5: Run the proof suite and syntax checks**

Run:

```bash
node --test tests/opencode-candidate-proof.test.js
node --check packages/opencode/src/durable-v2/host-port.js
node --check packages/opencode/src/durable-v2/request-proof.js
```

Expected: PASS.

- [x] **Step 6: Commit only with separate explicit authorization**

```bash
git add packages/opencode/src/durable-v2/host-port.js packages/opencode/src/durable-v2/request-proof.js tests/opencode-candidate-proof.test.js
git commit -m "feat(opencode): add durable candidate request proofs"
```

---

### Task 2: Implement per-parent admission, delivered correlation, and recovery passes

**Files:**

- Create: `packages/opencode/src/durable-v2/controller.js`
- Create: `tests/opencode-candidate.test.js`
- Modify: `tests/opencode-recovery.test.js`

**Interfaces:**

- Produces: `createDurableV2Controller({ board, host, storageDurable, idGenerator, onDiagnostic })`.
- Produces: `activate(parentSessionId): Promise<void>`, `trigger(parentSessionId, trigger): Promise<void>`, `handleInboxDelivered(event): Promise<boolean>`, and `dispose(): Promise<void>`.
- Consumes: Core `activateCandidateParent`, `beginRecoveryPass(parent, { ..., unresolvedAttemptIds })`, `prepareAttempt`, `recordAdmission`, `markSegmentDelivered`, and `blockCurrentAttempt` from the Core plan.
- Uses: fixed-length generated attempt IDs and Core's exact rendered segment text/hash; no adapter-built semantic payload.

- [x] **Step 1: Write failing activation and admission-order tests**

Assert activation rejects an unsupported port or `storageDurable: false` without changing parent mode. Activate a supported file-backed parent and assert Core performs its one-way current-state projection.

Use a controlled fake `synthetic()` Promise to prove the attempt is durable before the host call, first admissions follow parent semantic/segment order, and different parents can progress while another parent's admission is blocked. Assert explicit superseded/acknowledged/capacity-blocked work is not admitted.

- [x] **Step 2: Write failing admission-outcome and delivered tests**

Cover admitted, definitely failed, and unknown admission. Assert message-ID persistence, ordinary failure barriers, and exact full-envelope delivered correlation. Assert delivered before message-ID persistence can correlate only through the current attempt's complete versioned envelope.

For every wrong parent/event/revision/segment/count/generation/hash/message/attempt and replaced/compacted attempt, assert no injected transition. Assert native `<subagent>` and user lookalikes are ignored. Assert duplicate delivered is idempotent and cannot regress acknowledgement.

- [x] **Step 3: Write failing recovery-pass/coalescing tests**

Exercise all seven Core trigger names from `trigger()`. Assert setup, semantic commit, human message, completed compaction, revert, segment ack, and changed capacity context are the only accepted reasons. Context assembly, delivered, idle without ack, status/cancellation reads, native no-op, Step/HTTP/WebSocket/cache events, and failure do not start a pass.

While a fake admission is blocked, issue every trigger repeatedly and assert at most one follow-up pass and one selected attempt per eligible segment. Assert no timer or automatic failure retry. Dispose during pending admission and assert late completion cannot write after close.

- [x] **Step 4: Run candidate tests to verify they fail**

Run: `node --test tests/opencode-candidate.test.js tests/opencode-recovery.test.js`

Expected: FAIL because the controller does not exist.

- [x] **Step 5: Implement the per-parent controller**

Maintain an adapter-local monotonically increasing pass ID, active-pass Promise, pending-reason set, unresolved current-attempt map, and in-memory candidate map per parent. Pass the unresolved IDs to `beginRecoveryPass()` so Core can exclude same-process in-flight attempts without persisting adapter memory; a fresh setup starts with an empty map. A pass snapshots Core work, prepares/admits selected segments serially within the parent, enforces preceding-segment acknowledgement before the next segment, and never holds the global Board or another parent's queue while awaiting the host.

Persist preparation before `host.synthetic()`, record its outcome, and map only qualifying typed errors to capacity barriers. Unknown outcomes remain conservatively recoverable. Clear candidate/unresolved memory on replacement, revert, restart, and disposal.

`handleInboxDelivered()` parses with Core's strict parser and awaits the exact Core delivered transition. Errors update bounded diagnostics without creating another pass.

- [x] **Step 6: Run candidate and restart tests**

Run: `node --test tests/opencode-candidate.test.js tests/opencode-candidate-proof.test.js tests/opencode-recovery.test.js`

Expected: PASS, including twenty fresh setup/delivery/no-ack cycles with bounded Core metadata and rejected stale evidence.

- [x] **Step 7: Commit only with separate explicit authorization**

```bash
git add packages/opencode/src/durable-v2/controller.js tests/opencode-candidate.test.js tests/opencode-recovery.test.js
git commit -m "feat(opencode): add durable candidate admission controller"
```

---

### Task 3: Add memory-only context candidates and successful-idle acknowledgement

**Files:**

- Modify: `packages/opencode/src/durable-v2/controller.js`
- Modify: `packages/opencode/src/durable-v2/request-proof.js`
- Test: `tests/opencode-candidate.test.js`
- Test: `tests/opencode-candidate-proof.test.js`
- Test: `tests/plugin-v2.test.js`

**Interfaces:**

- Produces: `observeContext({ parentSessionId, requestKind, messages }): void`.
- Produces: `handleExperimentalIdle(event): Promise<string[]>`, returning acknowledged event/segment identities only after durable ack.
- Produces: `handlePrimaryFailure(error, parentSessionId): Promise<void>` and `handleUnprovedSuccessfulIdle(parentSessionId): Promise<void>` for ordinary barriers.
- Consumes: Task 1 request hashing/proof validation and Core `acknowledgeSegmentAttempt()`/`blockCurrentAttempt()`.

- [x] **Step 1: Write failing exact-candidate tests**

Place a known current-attempt message in a primary parent request and assert an in-memory candidate with the exact request hash is created without changing Board state. Assert wrong parent/request kind, replaced attempt, changed segment text, malformed envelope, and missing message create no candidate.

Register an earlier rewriting hook and assert exact-payload validation fails. Register a later deleting hook and a separate later same-ID rewriting hook through the fake composition root; assert final host ID absence/hash mismatch prevents ack. Add/reorder model-visible content and assert only exact final hash equality can pass.

- [x] **Step 2: Write failing successful-idle and retry tests**

Assert a valid final successful primary proof acknowledges only the exact injected sole-current segment after the ack flush. Assert other parent/event/revision/generation/segment/attempt records remain unchanged.

Cover injected before any primary context, failed attempt then successful retry, multiple successful primary steps where only the last request contains the notification, later request omission, successful response followed by crash before idle handling, ordinary `session.idle`, missing proof, compaction/title/generate/control-only work, execution success, Step/HTTP/WebSocket/cache events, and native completion notices. Failed/omitted/non-primary/uncorrelated evidence never acknowledges; after a failed attempt, only the successful retry's final messages/hashes are eligible. Each crash/restart recovers only through a new same-revision attempt and later exact proof.

For a multi-segment event, acknowledge segments across different successful turns and assert aggregate pending/injected/acknowledged transitions plus the single next-segment continuation pass.

- [x] **Step 3: Write failing failure-classification integration tests**

Deliver a typed primary capacity error correlated to the current candidate and assert a durable capacity barrier keyed to payload/model/host/epoch. Assert restart and ordinary turns do not retry; changed epoch/model/host permits one new attempt.

Deliver uncorrelated/session-level/provider-string failures and assert ordinary barriers only. Assert parent primary failure/interruption or successful idle without proof makes affected current attempts replaceable on the next valid trigger, never immediately.

- [x] **Step 4: Run candidate tests to verify they fail**

Run: `node --test tests/opencode-candidate.test.js tests/opencode-candidate-proof.test.js tests/plugin-v2.test.js`

Expected: FAIL on missing candidate observation/idle methods.

- [x] **Step 5: Implement candidate observation and exact acknowledgement**

`observeContext()` considers only primary requests and current-attempt messages, compares exact rendered segment text and payload hash, recomputes the request-message hash, and stores the complete identity in memory. It performs no Board write.

`handleExperimentalIdle()` validates a fresh proof snapshot and calls Core once per eligible candidate, awaiting every durable ack. Clear stale candidates on replacement/reopen/restart/disposal. Successful acknowledgement of a preceding segment triggers exactly one continuation pass; idle without a new ack triggers none.

`handlePrimaryFailure()` uses only `classifyCandidateFailure()` and exact attempt correlation. Unclassified failures follow the ordinary barrier path.

- [x] **Step 6: Run focused composition tests**

Run: `node --test tests/opencode-candidate.test.js tests/opencode-candidate-proof.test.js tests/plugin-v2.test.js tests/opencode-recovery.test.js`

Expected: PASS. This remains fake-host adapter coverage, not the real-host composition gate.

- [x] **Step 7: Commit only with separate explicit authorization**

```bash
git add packages/opencode/src/durable-v2/controller.js packages/opencode/src/durable-v2/request-proof.js tests/opencode-candidate.test.js tests/opencode-candidate-proof.test.js tests/plugin-v2.test.js
git commit -m "feat(opencode): confirm exact candidate request delivery"
```

---

### Task 4: Isolate candidate behavior inside the shared V2 lifecycle runtime

**Files:**

- Create: `packages/opencode/src/durable-v2/instructions.js`
- Modify: `packages/opencode/src/parallel.js`
- Modify: `packages/opencode/src/job-presenters.js` for the optional bounded candidate-diagnostics argument
- Test: `tests/opencode-recovery.test.js`
- Test: `tests/plugin-v2.test.js`
- Test: `tests/job-presenters.test.js`
- Create: `tests/opencode-candidate-recovery.test.js`

**Interfaces:**

- Extends: `setupParallelV2(ctx, options = {})`, where only internal tests supply `{ candidateHost, onCandidateController }`; production `setupV2()` continues to call `setupParallelV2(ctx)`.
- Produces: one candidate controller on the existing shared Board entry, reference-counted with that Board and disposed before final Board close.
- Produces: constant `DURABLE_V2_SYSTEM_PROMPT` explaining greatest-semantic-revision ordering, ordered historical transport fragments, derived checkpoints, inert parent-mismatched/forked copies, and `parallel_status` as the authoritative fresh read; it contains no job IDs, attempts, elapsed values, or other delivery bookkeeping.
- Produces: async candidate launch/cancellation/terminal/backfill paths using Core `appendSemanticEvent()`, while preserving existing synchronous legacy methods for all other parents.
- Extends: `buildLegacyParallelStatus(board, sessionId, candidateDiagnostics = [])`; the existing two-argument call is unchanged, and the optional bounded adapter diagnostics use the existing redacted serializer without event payloads.
- Preserves: native child execution recovery on ordinary idle, native-only child follow-ups, tool/command schemas, TUI state, and close/reopen serialization.

- [x] **Step 1: Write failing legacy/candidate separation tests**

Activate parent A through the captured internal controller and leave parent B legacy. Assert A's context never receives the transient front/in-place Board and never calls `markInjected()`/`acknowledgeInjected()`, while B retains byte-for-byte legacy injection and ordinary-idle ack.

Assert candidate `context` still installs the base constant parallel instructions once, adds `DURABLE_V2_SYSTEM_PROMPT` exactly once with all five fixed explanations, and scans native completion notices as execution evidence. Repeated candidate contexts are byte-stable and add no duplicate; legacy parent B never receives the candidate prompt. Assert candidate native `interrupted` remains `interrupted`; a native notice cannot ack its resulting OmAgents event.

Assert compaction/title/generate contexts receive no candidate ack behavior and legacy compaction Board exclusions remain intact.

- [x] **Step 2: Write failing shared-runtime and durable-store tests**

Open two setups against the same resolved store with controlled admissions and assert one shared controller/pass queue, not competing attempts. Dispose one setup and assert the other remains operational; dispose the last and assert pending event/admission work is drained or invalidated before Board close.

Force store initialization fallback to memory and assert candidate activation/dispatch rejects with `ERR_DURABLE_STORE_REQUIRED` while legacy context remains available. Reopen the file-backed runtime and assert fresh candidate recovery uses new attempts with the same semantic revisions.

Reopen an already candidate parent with a missing/unsupported candidate port. Assert pending/injected state is retained, execution/status/reconciliation remain available, no legacy injection/coarse ack or synthetic dispatch occurs, and `parallel_status` exposes one coalesced bounded `ERR_CANDIDATE_HOST_UNSUPPORTED` diagnostic. Reattach a supported internal port and assert recovery resumes without rerunning activation projection.

- [x] **Step 3: Write failing lifecycle/cancellation tests**

Assert `execute.after` awaits candidate launch/terminal semantic commit before the controller dispatches. Assert immediate terminal results and later backfill allocate separate real events only when information changes. `sessionID` follow-ups remain native-only.

Assert accepted `cancel_task` interruption creates `cancelling`, not `cancelled`; authoritative native settlement owns terminal state. Assert parent execution events and delivered/idle handling are scheduled through per-parent queues so a blocked parent A cannot block parent B.

Through the fake V2 event stream, prove `session.inbox.delivered` reaches `handleInboxDelivered()`, `experimental.idle` reaches exact ack or the unproved-idle barrier, and parent primary failure/interruption reaches the failure classifier. Prove setup/reopen starts one post-reconciliation `setup` pass, a newly delivered human-authored non-synthetic parent user message starts `human-message`, and an exact model/host change observed during that human turn starts `capacity-context-change`. OmAgents/native synthetic messages, repeated context renders, delivered events, and idle without a new ack start no pass.

- [x] **Step 4: Run lifecycle tests to verify they fail**

Run:

```bash
node --test tests/opencode-candidate-recovery.test.js tests/opencode-recovery.test.js tests/plugin-v2.test.js tests/job-presenters.test.js
```

Expected: FAIL on missing shared candidate integration.

- [x] **Step 5: Implement shared-runtime integration**

Extend the existing board entry/runtime with optional controller ownership, `storageDurable` identity, and a bounded redacted candidate-diagnostic list passed to the status presenter. Do not create another Board/store. Construct the dispatching controller only for the internal candidate option and expose it to tests through `onCandidateController`; production has neither option nor new-parent activation call.

Branch each lifecycle mutation by the owning parent's persisted mode. Candidate branches await Core semantic commits even when host support has disappeared, then schedule a semantic-commit pass only if a supported controller exists; otherwise record/coalesce `ERR_CANDIDATE_HOST_UNSUPPORTED` and pause dispatch. Legacy branches retain their existing timing. Candidate context installs `DURABLE_V2_SYSTEM_PROMPT` idempotently, performs native scan plus `observeContext()`, and skips `injectBoardIntoParts()` whether supported or paused. Ordinary idle skips coarse ack for every candidate parent while preserving child execution recovery.

After shared Board reconciliation, request one `setup` pass for every already candidate parent with a supported controller. Route `session.inbox.delivered` through exact OmAgents correlation and identify only a new human-authored non-synthetic parent user message as `human-message`; on its primary human context, observe candidates and request `capacity-context-change` only when exact model/host changed. Route `experimental.idle` to `handleExperimentalIdle()` or `handleUnprovedSuccessfulIdle()`, and parent primary failure/interruption to `handlePrimaryFailure()`. Do not infer triggers from context renders alone.

Track candidate async event work in a per-parent queue with observed rejections. Cleanup aborts the host event stream, prevents new admissions, awaits or invalidates tracked work, disposes the shared controller at final release, then closes the Board. An uncancellable late host Promise must be invalidated so it cannot write after close rather than being allowed to hang cleanup forever.

- [x] **Step 6: Run all OpenCode regression tests**

Run:

```bash
node --check packages/opencode/src/index.js
node --check packages/opencode/src/parallel.js
node --test tests/plugin.test.js tests/plugin-v2.test.js tests/opencode-cli.test.js tests/opencode-recovery.test.js tests/opencode-candidate.test.js tests/opencode-candidate-proof.test.js tests/opencode-candidate-recovery.test.js tests/job-presenters.test.js
```

Expected: PASS with production `setupV2()` keeping all current parents legacy and pausing any internal candidate fixture rather than falling back.

- [x] **Step 7: Commit only with separate explicit authorization**

```bash
git add packages/opencode/src/durable-v2/instructions.js packages/opencode/src/parallel.js packages/opencode/src/job-presenters.js tests/opencode-recovery.test.js tests/plugin-v2.test.js tests/job-presenters.test.js tests/opencode-candidate-recovery.test.js
git commit -m "feat(opencode): isolate candidate protocol in shared runtime"
```

---

### Task 5: Add checkpoint publication, fork cleanup, and revert integration

**Files:**

- Create: `packages/opencode/src/durable-v2/checkpoint-adapter.js`
- Modify: `packages/opencode/src/durable-v2/controller.js`
- Modify: `packages/opencode/src/parallel.js` only to route internal completed-compaction/fork/revert port events
- Test: `tests/opencode-candidate-recovery.test.js`
- Test: `tests/plugin-v2.test.js`

**Interfaces:**

- Extends the internal host port with `readInstructionEntries(parent)`, `writeInstructionEntry(parent, key, value)`, and `deleteInstructionEntry(parent, key)` for the fake sink; these names are not asserted as future host APIs.
- Produces: `publishCheckpoint(parentSessionId): Promise<{ checkpointId, status }>` and `reconcileCheckpoint(parentSessionId): Promise<{ checkpointId?, status }>`; reconciliation validates the fixed manifest-selected tree, removes owned orphans, and rebuilds from Board when the host shows compaction completed but the tree is absent/invalid.
- Produces: `handleCompactionCompleted(parentSessionId, epoch)`, `handleFork({ parentSessionId, forkSessionId })`, and `handleRevert({ parentSessionId, affectedEventIds?, affectedAttemptIds?, affectedMessageIds?, ambiguous? })` controller methods. Revert maps retained attempt/message identities to event IDs through Core's cloned delivery reads; incomplete boundaries require `ambiguous: true`.
- Consumes: Core `prepareCheckpoint`, `validateCheckpoint`, `checkpointShardKey`, `listSemanticEvents`, and `reopenForRevert({ parentSessionId, eventIds, ambiguous })`.

- [x] **Step 1: Write failing manifest/shard publication tests**

Use a fault-injecting instruction sink to prove write/verify all shards, write fixed manifest last, then delete only unreferenced owned old shards/orphans. Inject crash before shards, during shards, after manifest, and during cleanup; reopen and assert exactly one valid manifest-selected logical checkpoint after reconciliation.

Cover exact 240 KiB entry boundaries, multibyte content, results over 256 KiB, very large shard counts, corrupt/missing/duplicate/reordered shards, wrong parent, and hash mismatch. Assert invalid trees are rebuilt from Board without guessing or advancing notification state. Exercise repeated completed compactions and setup/reconciliation with a host epoch that already advanced; each reconciliation leaves exactly one valid manifest-selected tree and cleans only unreferenced owned fragments.

- [x] **Step 2: Write failing compaction/ack separation tests**

Assert the existing `compaction` request hook only adds its state-preservation note and does not publish or recover. Only the internal completed-compaction event invokes checkpoint publication followed by a recovery pass.

Assert checkpoint writes allocate no semantic revision and never mark injected/acknowledged. After compaction, every unacknowledged outcome still requires a new synthetic segment and normal final-primary proof.

- [x] **Step 3: Write failing fork/revert tests**

Copy delivered/acked messages and checkpoint entries into a fake fork. Assert original-parent state is unchanged, copied attempts cannot ack under the fork, no Core parent sequence is copied, and parent-mismatched owned checkpoint entries are removed no later than first fork reconciliation. New fork jobs receive independent parent/revision identity.

For precise revert, supply affected event, attempt, and message identities in separate cases and reopen only matching non-pruned deliveries; for ambiguous retained-message/ack-turn data, reopen every potentially affected non-pruned parent delivery. Assert execution state and semantic counters never roll back, all segments of each ambiguously affected event advance generation, stale idle/delivered evidence fails, and supersession references follow Core's atomic repair. Assert pruned events/jobs and evicted historical attempt IDs are not resurrected.

- [x] **Step 4: Run checkpoint/fork/revert tests to verify they fail**

Run: `node --test tests/opencode-candidate-recovery.test.js tests/plugin-v2.test.js`

Expected: FAIL because checkpoint adapter and lifecycle methods are absent.

- [x] **Step 5: Implement the checkpoint adapter and lifecycle methods**

Keep all host entry I/O in `checkpoint-adapter.js`. Read back and validate every new shard before manifest publication; never interpret orphan fragments as a second current checkpoint. Clean only the owned `omagents.job-board.` namespace and never rewrite synthetic history.

`handleCompactionCompleted()` publishes/reconciles before requesting Core's `compaction` pass. `reconcileCheckpoint()` runs on candidate setup/reopen when the fake host reports an already-advanced compaction epoch, and follows the same validate/rebuild/orphan-cleanup path. `handleFork()` removes copied owned instruction state and performs no Board ownership transfer; first fork context/reconciliation invokes the same cleanup if the fork event was missed. `handleRevert()` resolves precise retained event/attempt/message identities (or uses `ambiguous: true`), awaits Core reopen/supersession repair, then requests the `revert` pass. Every method is per-parent serialized and disposal-safe.

- [x] **Step 6: Add deterministic adapter property/fault coverage**

Interleave semantic completion/backfill, admission, delivered, context, retry, idle, revert, compaction, and restart with a seeded fake host. After every crash/reopen assert terminal stickiness, parent isolation, no-proof-no-ack, complete Board results, bounded attempts, and one valid logical checkpoint after reconciliation.

Run: `node --test tests/opencode-candidate-recovery.test.js tests/opencode-candidate.test.js tests/plugin-v2.test.js tests/opencode-recovery.test.js`

Expected: PASS without external provider traffic.

- [x] **Step 7: Commit only with separate explicit authorization**

```bash
git add packages/opencode/src/durable-v2/checkpoint-adapter.js packages/opencode/src/durable-v2/controller.js packages/opencode/src/parallel.js tests/opencode-candidate-recovery.test.js tests/plugin-v2.test.js
git commit -m "feat(opencode): recover candidate state across compaction and revert"
```

---

### Task 6: Verify inactive packaging, documentation boundaries, and the complete offline gate

**Files:**

- Modify: `packages/core/AGENTS.md`
- Modify: `packages/opencode/AGENTS.md`
- Modify: `tests/package-assets.test.js`
- Modify: `tests/workspace.test.js`
- Modify: `scripts/test-packed-installs.js` only for packed internal module/export surface, not fake production activation
- Test: `tests/documentation.test.js`

**Interfaces:**

- Preserves: four-package aligned versions/dependencies and all existing install/default behavior.
- Produces: developer-guide descriptions of the inactive Core/candidate module boundaries and the two real-host blockers, without user-facing activation instructions.

- [x] **Step 1: Write failing package/documentation guards**

Assert all new runtime modules are included in the OpenCode/Core tarballs, no test/fake host/credential/provider dependency is published, and `setupV2()` still invokes `setupParallelV2(ctx)` without a candidate port.

Assert developer guides state that candidate activation requires both final ID+hash proof and typed capacity errors, remains internal/offline, and never falls back to legacy after activation. Assert no README or public configuration text claims a new default or supported host.

- [x] **Step 2: Run package/documentation tests to verify they fail**

Run: `node --test tests/package-assets.test.js tests/workspace.test.js tests/documentation.test.js`

Expected: FAIL on the new inactive-module/package assertions.

- [x] **Step 3: Implement minimal package and developer-guide updates**

Update only actual module ownership and verification instructions in the two package guides. Do not add a user option, environment flag, version floor, release note version, or production activation claim. Keep all five README files unchanged while there is no user-facing behavior; add a documentation test that prevents an unsupported rollout claim.

- [x] **Step 4: Run formatting and the complete repository gate**

Run:

```bash
npm run format:check
npm test
python -m compileall -q packages/core/skills/deep-research/scripts
python -m compileall -q packages/core/skills/_shared/scripts
npm run pack:all
npm run test:packed
```

Expected: PASS. DSH build/tests are included by the repository/workspace gates; run browser verification only if DSH/UI surfaces actually changed.

- [x] **Step 5: Inspect the final offline diff and artifacts**

Verify no cache-probe/research files were changed by this work, no live report was created, no host/version/dependency pin changed, and no generated DSH source/artifact was hand edited. Inspect tarball contents and confirm internal candidate code cannot activate through production `setupV2()`.

- [x] **Step 6: Commit only with separate explicit authorization**

```bash
git add packages/core/AGENTS.md packages/opencode/AGENTS.md tests/package-assets.test.js tests/workspace.test.js tests/documentation.test.js scripts/test-packed-installs.js
git commit -m "test(opencode): gate inactive durable candidate packaging"
```

---

## External Production Gate — Explicitly Blocked

Do not implement or mark this gate complete from the six offline tasks above. It requires separate upstream authorization and an actual released OpenCode version with both contracts. At that point, write a new exact-host plan that:

1. maps the internal host port to the released host's real synthetic/inbox/instruction/fork/revert APIs without SDK/runtime dependency changes to the plugin;
2. runs the actual host with a local fake model transport and all registered context hooks, proving deletion, same-ID rewrite, retry, last-step, request-kind, parent/fork, capacity, compaction, and revert semantics;
3. runs the packed plugin inside that exact host offline with no silent skips;
4. adds the pinned reproducible host gate to CI; and
5. separately obtains the complete authorized rollout experiment with `gate.passed === true` before any default change.

Until then, candidate parents in these tests are internal fixtures only, production parents remain legacy, and the existing failed R2 report remains unchanged. This plan's offline completion is not production completion, upstream completion, release authorization, or default-rollout approval.
