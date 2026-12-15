# Durable Job Board Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the host-neutral v2 Board schema, immutable semantic events, segmented delivery ledger, recovery barriers, revert/supersession, retention tombstones, and checkpoint codec without changing any existing host's notification behavior.

**Architecture:** Preserve the existing synchronous legacy `JobBoard` methods and add separate awaitable candidate operations that return only after `flush()` succeeds. Keep one atomic whole-snapshot JSON store; put canonical event rendering and checkpoint encoding in focused pure modules, while `JobBoard` owns validated mutation and persistence. Candidate data is inactive until the OpenCode adapter explicitly activates a parent.

**Tech Stack:** Node.js 24, JavaScript ESM, `node:test`, `node:crypto`, existing `JsonJobStore` atomic snapshot persistence.

**Spec:** `docs/specs/2026-12-10-opencode-v2-durable-job-board-design.md`

## Global Constraints

- Core imports no OpenCode, Codex, DSH, Cordis, React, provider SDK, or host-specific capability code.
- Existing V1, Codex, DSH, and legacy OpenCode behavior stays synchronous and event-free; candidate-only methods never run during `JobBoard.open()`.
- Opening or upgrading a store performs no save, synthetic dispatch, checkpoint write, or notification transition.
- Candidate semantic methods return only after the Board and store flush successfully; listeners for candidate commits run after that durable boundary.
- Semantic revisions are per-parent and independent of the global Board mutation revision. Delivery, checkpoint, retention, and read operations never allocate one.
- Rendered synthetic segments are at most `32 * 1024` UTF-8 bytes including their envelope; complete results/errors are never preview-truncated.
- Checkpoint manifest and shard values are at most `240 * 1024` UTF-8 bytes each, leaving 16 KiB below the host's 256 KiB entry ceiling.
- `candidateRequestHash` and other request-candidate data remain adapter-memory-only and are never serialized by Core.
- Do not modify existing cache-probe/research files or claim that fake-host tests satisfy the real released-host gate.
- No live provider calls, credential inspection, host upgrade, upstream submission, release, version bump, or Git mutation. Commit commands below remain blocked until separately authorized.
- Run new and existing Core tests on Linux without changing Windows-safe path and persistence behavior.

## Review Focus

- A v1 store with legacy `pending`, `injected`, and `acknowledged` jobs must upgrade in memory without dispatch or an open-time rewrite; Task 1 pins this with `upgrades v1 without saving or changing notification states`.
- Circular, BigInt, or otherwise non-JSON-safe result/error data must fail before a partial candidate event commit; Task 2 pins pure payload rejection and Task 3 pins `rejects unserializable semantic observations atomically` at the Board boundary.
- A delivered old attempt followed by a replacement must no longer accept late delivered or idle evidence; Task 4 pins this with `replacement leaves one current attempt and rejects all stale evidence`.
- Reverting an acknowledged anchor after an earlier event was pruned must reopen the retained full event without recreating pruned history; Task 5 pins this with `repairs supersession across revert and retention boundaries`.
- A multibyte result larger than 256 KiB, missing shards, and a crash before manifest publication must preserve complete Board data without changing notification state; Task 6 pins this with `round-trips large checkpoints and fails closed on incomplete trees`.

---

### Task 1: Add v2 snapshot validation and non-dispatching v1 upgrade

**Files:**

- Modify: `packages/core/src/storage/schema.js`
- Modify: `packages/core/src/storage/json-job-store.js`
- Modify: `packages/core/src/job-board/records.js`
- Modify: `packages/core/src/job-board/job-board.js`
- Test: `packages/core/test/json-job-store.test.js`
- Test: `packages/core/test/recovery.test.js`
- Create: `packages/core/test/migration-v2.test.js`

**Interfaces:**

- Consumes: existing `validateJobSnapshot(snapshot)`, `JsonJobStore.load()/save()/flush()`, and v1 job records.
- Produces: `emptyJobSnapshot()` returning `{ version: 2, revision: 0, jobs: [], parents: [], deliveries: [], checkpoints: [], tombstones: [] }`.
- Produces: `upgradeJobSnapshot(snapshot): { version: 2, ... }`, a pure function that validates first and never writes.
- Produces: `validateJobSnapshot(snapshot)` accepting versions 1 and 2, rejecting version 3 and later, and enforcing all cross-record invariants.
- Produces: `getParentProtocol(parentSessionId): ParentProtocolRecord | undefined` and deep-cloned protocol read methods; existing live job references remain unchanged.

- [x] **Step 1: Write failing v1 upgrade and legacy-continuity tests**

In `migration-v2.test.js`, create a v1 snapshot containing active jobs and terminal jobs in each notification state. Assert after `JobBoard.open()`:

```js
assert.equal(board.snapshot().version, 2)
assert.equal(store.saveCalls.length, 0)
assert.equal(legacyAcknowledged.notificationState, "acknowledged")
assert.equal(legacyAcknowledged.semanticRevision, 0)
assert.equal(legacyAcknowledged.outcomeRevision, undefined)
assert.deepEqual(board.listSemanticEvents("parent-1"), [])
```

Continue legacy terminal, injected, acknowledged, launch, cancellation, and prune operations and assert no semantic event appears. Assert V1/DSH-style `acknowledgeInjected()` retains its current result for legacy parents.

Update `json-job-store.test.js` so version 2 is valid and versions `3..107` are unsupported. Add malformed parent/delivery/segment/attempt/checkpoint/tombstone cases and assert corrupt input is preserved by the store's existing `.corrupt-*` path rather than silently emptied.

- [x] **Step 2: Run the focused tests to verify they fail**

Run:

```bash
node --test packages/core/test/migration-v2.test.js packages/core/test/json-job-store.test.js packages/core/test/recovery.test.js
```

Expected: FAIL because v2 is rejected and the new read/upgrade APIs do not exist.

- [x] **Step 3: Implement versioned schema and pure upgrade**

Extend `schema.js` with exact runtime validators for the spec's `ParentProtocolRecord`, `DeliveryRecord`, `SegmentRecord`, and `AttemptRecord`. Add:

```js
CheckpointRecord = {
  parentSessionId,
  checkpointId,
  checkpointSequence,
  boardRevision,
  parentSemanticHighWater,
  payloadHash,
  shardCount,
  encoding,
  createdAt,
}
RetentionTombstone = {
  jobId,
  alias,
  host,
  hostTaskId,
  parentSessionId,
  terminalSemanticRevision,
  outcomeEventId,
  prunedAt,
}
```

Validate unique event IDs, `(eventId, segmentIndex)` pairs, attempt IDs per segment, contiguous segment indexes, aggregate/segment state consistency, current-attempt membership, replacement references, semantic/outcome revision links, parent ownership, nondecreasing counters, checkpoint identity, and unique tombstone/job/host identities. Every `retryBarrier` references the segment's current attempt and that attempt's exact rendered `payloadHash`; `kind === "capacity"` additionally requires non-empty `modelRef`, `hostVersion`, and `compactionEpoch`. An ordinary barrier may reference an admitted/delivered attempt after an unproved idle, so validation must not require `admission === "failed"`.

`upgradeJobSnapshot()` initializes every missing parent as `{ mode: "legacy", nextSemanticRevision: 1, checkpointSequence: 0 }`, sets legacy job `semanticRevision` to 0, preserves legacy notification state and global Board revision, and adds empty protocol arrays. `JsonJobStore.load()` may upgrade its in-memory snapshot after validation but must not call `save()`.

Add `JobBoard.snapshot()` as a deep clone for tests/export and `listSemanticEvents(parentSessionId)` as deep-cloned deliveries ordered by semantic revision. Do not freeze or replace existing job objects.

- [x] **Step 4: Run migration and existing Core regression tests**

Run:

```bash
node --test packages/core/test/migration-v2.test.js packages/core/test/json-job-store.test.js packages/core/test/job-board.test.js packages/core/test/recovery.test.js
```

Expected: PASS, including unchanged synchronous legacy behavior.

- [x] **Step 5: Commit only with separate explicit authorization**

```bash
git add packages/core/src/storage/schema.js packages/core/src/storage/json-job-store.js packages/core/src/job-board/records.js packages/core/src/job-board/job-board.js packages/core/test/json-job-store.test.js packages/core/test/recovery.test.js packages/core/test/migration-v2.test.js
git commit -m "feat(core): add non-dispatching job snapshot v2"
```

---

### Task 2: Implement canonical immutable event payloads and UTF-8 segmentation

**Files:**

- Create: `packages/core/src/job-board/event-payload.js`
- Modify: `packages/core/src/job-board/records.js`
- Test: `packages/core/test/event-payload.test.js`

**Interfaces:**

- Produces: `canonicalJson(value): string`, rejecting circular values, BigInt, non-finite numbers, undefined/function/symbol values at any depth (including array entries), and invalid surrogate input rather than substituting success data.
- Produces: `normalizeEventError(value): JSONValue`, preserving an `Error`'s non-enumerable `name`/`message` plus complete JSON-safe own `code`/`details`/other enumerable fields, omitting raw `stack`, and rejecting unserializable content.
- Produces: `buildSemanticPayload({ job, parentSessionId, kind, semanticRevision, occurredAt }): { payloadText, semanticHash, segments }`.
- Produces: `renderEventSegment({ delivery, segmentIndex, attemptId, redeliveryOf }): { text, payloadHash, segmentIndex, segmentCount }`; `delivery.generation` supplies the envelope generation.
- Produces: `parseEventSegment(text): { eventId, parentSessionId, jobId, semanticRevision, generation, attemptId, redeliveryOf, semanticHash, completePayloadHash, segmentIndex, segmentCount, data } | null`; the self-referential segment `payloadHash` is deliberately not an envelope field and is recomputed from `text`.
- Produces: constants `EVENT_PAYLOAD_SCHEMA_VERSION = 1`, `EVENT_SENTINEL = "OMAGENTS_DURABLE_EVENT_V1"`, and `EVENT_SEGMENT_LIMIT_BYTES = 32768`.
- Consumes: full current job observations, never `buildJobBoardContext()` or legacy status previews.

- [x] **Step 1: Write failing canonicalization and complete-payload tests**

Cover stable key ordering, array order, complete multibyte results, structured errors, fixed `occurredAt`, and equal semantic hashes across different attempt IDs and generations. Assert `generation`, `attemptId`, `redeliveryOf`, and segment position occur only in the rendered delivery envelope, not in immutable `payloadText` or its semantic hash.

For a result larger than 100 KiB, concatenate all segment `data` fields and assert exact equality with the stored semantic payload. Assert every rendered segment is at most 32768 bytes using `Buffer.byteLength(text, "utf8")`, including exact-boundary and multibyte cases.

- [x] **Step 2: Write failing invalid-observation tests**

Use circular and BigInt error details at object and array positions and assert `buildSemanticPayload()` throws a typed `TypeError` without returning a partial payload, hash, or segment descriptor. Assert an `Error` retains its non-enumerable name/message and complete structured details while omitting raw stack. Task 3 adds the Board-level atomic rejection assertion after candidate mutations exist.

- [x] **Step 3: Run the payload tests to verify they fail**

Run: `node --test packages/core/test/event-payload.test.js`

Expected: FAIL because `event-payload.js` does not exist.

- [x] **Step 4: Implement the pure payload module**

Build the versioned semantic object from the spec, including full `description`, `resultSummary`, and `normalizeEventError()` output, plus `authority: "parallel_status"` and explicit greatest-revision supersession language. Hash canonical UTF-8 JSON with SHA-256 lowercase hex. The semantic hash covers the immutable complete payload, and the envelope's `completePayloadHash` repeats that same SHA-256 value for transport reassembly; the separate segment `payloadHash` is SHA-256 of final rendered text and is not embedded in that text.

Store segment descriptors as `{ index, count, start, end }`, where offsets address Unicode code points in the single retained `payloadText`; do not store another full result copy per attempt. Compute chunks against the worst-case versioned envelope using fixed-length attempt IDs and the maximum safe-integer generation width. `renderEventSegment()` adds generation, attempt identity, segment index/count, semantic hash, complete-payload hash, and the exact data slice, then verifies the 32 KiB ceiling before returning.

Use a versioned parser that requires the sentinel and every envelope field; malformed JSON, changed count, missing data, invalid hashes, and payload mismatch return no event rather than throwing into host event processing.

- [x] **Step 5: Run payload tests**

Run: `node --test packages/core/test/event-payload.test.js`

Expected: PASS for complete content, exact bytes, stable semantic identity, and atomic rejection.

- [x] **Step 6: Commit only with separate explicit authorization**

```bash
git add packages/core/src/job-board/event-payload.js packages/core/src/job-board/records.js packages/core/test/event-payload.test.js
git commit -m "feat(core): add immutable segmented job events"
```

---

### Task 3: Add one-way candidate activation and awaitable semantic commits

**Files:**

- Modify: `packages/core/src/job-board/job-board.js`
- Modify: `packages/core/src/job-board/records.js`
- Modify: `packages/core/src/job-board/event-payload.js`
- Test: `packages/core/test/job-board.test.js`
- Test: `packages/core/test/migration-v2.test.js`
- Test: `packages/core/test/recovery.test.js`

**Interfaces:**

- Produces: `activateCandidateParent(parentSessionId): Promise<DeliveryRecord[]>`.
- Produces: `appendSemanticEvent(input): Promise<{ job, event? }>` where input is exactly one of:
  - `{ type: "launch", launch }`
  - `{ type: "cancellation", idOrAlias }`
  - `{ type: "terminal", idOrAlias, state, resultSummary?, error? }`
- Produces: candidate-safe `reconcile({ query })`, which awaits `appendSemanticEvent()` for candidate parents and retains legacy behavior otherwise.
- Consumes: Task 2's `buildSemanticPayload()` and Task 1's parent/delivery schema.

- [x] **Step 1: Write failing activation-projection tests**

Populate a legacy parent with active, cancelling, pending terminal, injected terminal, and acknowledged terminal jobs in non-sorted insertion order. Activate and assert jobs are projected in `(launchedAt, id)` order with consecutive revisions, full current payloads, and no event for the acknowledged legacy terminal. Assert the acknowledged job keeps `notificationState === "acknowledged"` and absent `outcomeRevision`.

Call activation again and after reopen; assert no additional event or counter change. Assert separate parents start at semantic revision 1 and never share sequences.

- [x] **Step 2: Write failing semantic-operation tests**

Test launch, cancellation admission, terminal settlement, and genuine result/error backfill. Assert each actual change atomically updates the job, parent counter, immutable delivery, pending segments, and latest-outcome projection after one awaited durable operation.

Assert duplicate completion, equivalent backfill, duplicate host-task launch, status reads, injected/ack bookkeeping, and no-op reconciliation append no event. Assert terminal states remain sticky and an `interrupted` input remains `interrupted`.

Assert circular and BigInt result/error observations reject before any partial candidate commit, leaving the preexisting job, parent counter, delivery count, and global revision unchanged.

Assert legacy mutation methods called for an already candidate parent fail with `ERR_CANDIDATE_PROTOCOL_REQUIRED` instead of bypassing event creation; in particular, candidate parents never use parent-wide `acknowledgeInjected()`.

- [x] **Step 3: Run the tests to verify they fail**

Run: `node --test packages/core/test/job-board.test.js packages/core/test/migration-v2.test.js packages/core/test/recovery.test.js`

Expected: FAIL because candidate activation and semantic commit methods are absent.

- [x] **Step 4: Implement atomic candidate operations**

Add a candidate mutation path separate from legacy `#commit(job)`. Each operation clones and validates the prospective whole snapshot, performs the semantic change and event allocation together, schedules one save, and awaits `flush()` before returning or emitting candidate listeners. On validation/save/flush failure, retain the existing sticky diagnostic behavior and report the operation as not durable; the adapter must receive a rejection and cannot dispatch. A failed candidate persistence boundary blocks further candidate mutation/dispatch for that Board until reopen, preventing an in-memory-only event from being treated as recoverable durable state.

Activation persists `mode: "candidate"`, `activatedAt`, current-state events, and counters in one flush. Once candidate, mode never returns to legacy. Legacy operations continue to use their existing fire-and-forget timing and listener behavior.

Update reconciliation so a late terminal observation on a candidate job uses the awaitable path and cannot resurrect a pruned/tombstoned identity.

- [x] **Step 5: Inject persistence failure before dispatch**

In `recovery.test.js`, fail the semantic save and the flush at separate points. Assert both reject, no candidate listener reports a durable semantic commit, no adapter dispatch token is produced, and reopening exposes the actual persisted state rather than an assumed commit.

- [x] **Step 6: Run Core tests**

Run: `npm test --workspace @omagents/core`

Expected: PASS.

- [x] **Step 7: Commit only with separate explicit authorization**

```bash
git add packages/core/src/job-board/job-board.js packages/core/src/job-board/records.js packages/core/src/job-board/event-payload.js packages/core/test/job-board.test.js packages/core/test/migration-v2.test.js packages/core/test/recovery.test.js
git commit -m "feat(core): add durable candidate semantic commits"
```

---

### Task 4: Add segmented delivery, sole-current attempts, and recovery barriers

**Files:**

- Modify: `packages/core/src/job-board/job-board.js`
- Modify: `packages/core/src/job-board/event-payload.js`
- Modify: `packages/core/src/storage/schema.js`
- Create: `packages/core/test/candidate-delivery.test.js`
- Modify: `packages/core/test/recovery.test.js`

**Interfaces:**

- Produces: `prepareAttempt({ parentSessionId, eventId, segmentIndex, attemptId, redeliveryOf? }): Promise<{ text, payloadHash, generation } | null>`.
- Produces: `recordAdmission({ parentSessionId, eventId, segmentIndex, attemptId, outcome }): Promise<void>` with `outcome` equal to `{ status: "admitted", messageId }`, `{ status: "unknown" }`, or `{ status: "failed" }`.
- Produces: `markSegmentDelivered(identity): Promise<boolean>` and `acknowledgeSegmentAttempt(identity): Promise<boolean>`; identity includes parent, event, revision, semantic hash, segment index/count, generation, attempt ID, message ID, and rendered payload hash.
- Produces: `blockCurrentAttempt(identity, barrier): Promise<void>` for `ordinary-failure` or fully correlated `capacity` barriers.
- Produces: `beginRecoveryPass(parentSessionId, { trigger, modelRef, hostVersion, compactionEpoch, unresolvedAttemptIds = [] }): Promise<Array<{ eventId, segmentIndex, generation }>>`, where `trigger` is `"setup" | "semantic-commit" | "human-message" | "compaction" | "revert" | "segment-ack" | "capacity-context-change"`. `unresolvedAttemptIds` is the adapter's memory-only in-flight set, is never persisted, and prevents same-process replacement; a fresh process passes an empty set so durable attempts become replaceable.
- `acknowledgeSegmentAttempt(identity)` additionally requires an opaque, already validated `{ proof: { hashAlgorithm, requestHash } }` value. Core requires both non-empty strings but does not interpret the host algorithm or persist either proof field; the OpenCode adapter alone checks the exact algorithm and candidate/final-hash equality.

- [x] **Step 1: Write failing delivered/ack proof tests**

Cover every mismatch in spec §§9.2 and 9.4: wrong parent, event, revision, generation, segment index/count, semantic hash, rendered hash, message ID, replaced attempt, compacted attempt, superseded event, and already acknowledged event. Assert false/no durable transition in each case.

Assert one segment becomes injected only after delivered and acknowledged only after exact proof. For a multi-segment event, assert segment N+1 is ineligible until segment N is acknowledged, aggregate `pending` until every segment is at least injected (acknowledged segments satisfy this), aggregate `injected` until all are acknowledged, then aggregate `acknowledged`. Restart after partial segment acknowledgement and assert only the oldest non-acknowledged segment is selected; acknowledged segments are not redelivered without revert. Assert the latest-outcome job projection follows only the aggregate outcome event.

- [x] **Step 2: Write failing replacement and bounded-ledger tests**

Repeat twenty fresh setup/reopen recovery cycles of prepare → admitted → delivered → next-pass replacement without ack. Assert exactly one current, ack-eligible attempt remains, older attempts are replaced/evicted, and all late evidence fails closed. Assert an injected unacknowledged segment returns to pending until its replacement is delivered and no semantic revision changes. Also cover an `unknown` admission whose later delivered event supplies the exact current attempt envelope; it may persist the delivered message ID, while an ambiguous lookalike cannot.

Retain one acknowledged attempt per acknowledged segment and permit prior-generation proof eviction only after revert reopening is durable.

- [x] **Step 3: Write failing recovery-barrier tests**

Exercise every trigger and non-trigger listed in §10.4. Assert ordinary barriers clear on the next valid trigger, while capacity barriers survive setup/restart and ordinary human turns. Assert capacity clears once for a changed compaction epoch, exact model reference, or host version and a repeated rejection installs a fresh barrier. Each typed rejection exposes one coalesced bounded `ERR_EVENT_CAPACITY` diagnostic without full payload/credentials; an untyped rejection never receives that code.

Assert selection is in parent semantic/segment order, returns only the oldest eligible non-acknowledged segment per event, skips superseded/acknowledged work and every attempt listed in `unresolvedAttemptIds`, and never automatically retries a failure. Reopen and call the same pass with an empty in-flight set to prove a persisted unresolved attempt is replaceable without a new semantic revision.

- [x] **Step 4: Run the new tests to verify they fail**

Run: `node --test packages/core/test/candidate-delivery.test.js packages/core/test/recovery.test.js`

Expected: FAIL because delivery operations are absent.

- [x] **Step 5: Implement atomic delivery transitions**

Use one whole-snapshot mutation plus awaited flush per operation. Preparation validates eligibility, renders and hashes the exact segment, marks every older unacknowledged attempt replaced, sets the sole `currentAttemptId`, evicts older unacknowledged metadata, recomputes aggregate state, and persists before host admission.

Delivered and ack operations require the complete immutable identity and sole-current attempt. `beginRecoveryPass()` owns durable barrier clearing, excludes the supplied memory-only unresolved attempt IDs, and returns a stable work snapshot; it does not call any host. `blockCurrentAttempt()` persists bounded diagnostics without allocating a semantic revision.

- [x] **Step 6: Inject crashes at every delivery boundary**

Extend `recovery.test.js` for after semantic commit before preparation, after prepare before admission, unknown admission, admitted before message-ID save, admitted with message ID before delivered, delivered before injected flush, ack before ack flush, and capacity-barrier save failure. Reopen the real store after each and assert the conservative result in spec §14, including same-revision replacement and no memory-based ack.

- [x] **Step 7: Run Core tests**

Run: `npm test --workspace @omagents/core`

Expected: PASS.

- [x] **Step 8: Commit only with separate explicit authorization**

```bash
git add packages/core/src/job-board/job-board.js packages/core/src/job-board/event-payload.js packages/core/src/storage/schema.js packages/core/test/candidate-delivery.test.js packages/core/test/recovery.test.js
git commit -m "feat(core): add confirmed segmented delivery ledgers"
```

---

### Task 5: Implement supersession, revert repair, and retention tombstones

**Files:**

- Modify: `packages/core/src/job-board/job-board.js`
- Modify: `packages/core/src/storage/schema.js`
- Test: `packages/core/test/candidate-delivery.test.js`
- Test: `packages/core/test/recovery.test.js`
- Test: `packages/core/test/migration-v2.test.js`

**Interfaces:**

- Produces: `reopenForRevert({ parentSessionId, eventIds?, ambiguous? }): Promise<DeliveryRecord[]>`; `ambiguous: true` reopens every potentially affected non-pruned parent delivery.
- Extends: aggregate acknowledgement marks earlier unresolved same-job events with a direct `supersededByEventId` reference to the greatest acknowledged later full event.
- Extends: `prune({ maxAcknowledged = 100 } = {})` to remove eligible acknowledged/superseded historical deliveries as well as acknowledged jobs, writes job retention tombstones only when a whole job is removed, and never removes an unsuperseded unresolved outcome. With `maxAcknowledged: 100`, an eligible old event can be pruned while its acknowledged job remains; with `maxAcknowledged: 0`, the same eligibility rules govern whole-job removal.

- [x] **Step 1: Write failing supersession tests**

Create launch E1, terminal E2, and backfill E3 for one job. Assert an unresolved E1 is not superseded by merely pending/injected E2. After E2 is acknowledged, assert E1 points to E2 without gaining `acknowledgedAt`; after E3 is acknowledged, assert references point directly to E3. Assert superseded events stop recovery and ignore late evidence.

Assert a terminal job with an old injected launch becomes pruning-eligible only after its latest complete outcome is acknowledged and every earlier retained event is acknowledged or validly superseded.

- [x] **Step 2: Write failing revert/retention tests**

Revert E2's acknowledgement with no E3 and assert one atomic transaction reopens E2 and clears E1's supersession. With surviving E3, assert E1 and reopened E2 point to E3 and no redundant recovery is selected. Assert pre-revert generations cannot ack.

Prune E1, then invalidate E2 and assert E1 is not recreated while reopened E2 retains the complete current observation. Prune a whole job and assert revert/reconciliation/native backfill cannot resurrect it. Assert parent high-water counters and tombstones survive and reused job/alias/host-task identities fail with `ERR_PRUNED_JOB_IDENTITY`.

- [x] **Step 3: Run the tests to verify they fail**

Run: `node --test packages/core/test/candidate-delivery.test.js packages/core/test/recovery.test.js packages/core/test/migration-v2.test.js`

Expected: FAIL on missing supersession/reopen/tombstone behavior.

- [x] **Step 4: Implement atomic revert and retention**

In the reopen transaction, invalidate affected attempts, increment generations, clear affected ack/injected proof, then compute surviving retained current-generation acknowledged full events per job. Re-point every earlier unresolved retained event directly to the greatest survivor or clear its reference before returning recovery work.

Apply supersession only after the later aggregate acknowledgement itself is durable. Keep administrative retention event-free. Preserve existing legacy acknowledged pruning eligibility while adding tombstones that prevent identity reuse and stale native reactivation.

- [x] **Step 5: Run Core tests**

Run: `npm test --workspace @omagents/core`

Expected: PASS.

- [x] **Step 6: Commit only with separate explicit authorization**

```bash
git add packages/core/src/job-board/job-board.js packages/core/src/storage/schema.js packages/core/test/candidate-delivery.test.js packages/core/test/recovery.test.js packages/core/test/migration-v2.test.js
git commit -m "feat(core): preserve delivery across revert and retention"
```

---

### Task 6: Add deterministic checkpoint construction and validation

**Files:**

- Create: `packages/core/src/job-board/checkpoint.js`
- Modify: `packages/core/src/job-board/job-board.js`
- Modify: `packages/core/src/storage/schema.js`
- Create: `packages/core/test/checkpoint.test.js`
- Modify: `packages/core/test/recovery.test.js`

**Interfaces:**

- Produces: `CHECKPOINT_MANIFEST_KEY = "omagents.job-board"`, `CHECKPOINT_ENCODING = "omagents-checkpoint-utf8-json-v1"`, and `CHECKPOINT_VALUE_BUDGET_BYTES = 245760`.
- Produces: `prepareCheckpoint(parentSessionId): Promise<{ record, manifestEntry, shardEntries }>`; it durably allocates a new checkpoint sequence but changes no job/semantic/delivery state. `manifestEntry` is `{ key: CHECKPOINT_MANIFEST_KEY, value: string }`; every shard entry is `{ key: checkpointShardKey(checkpointId, index), value: string }`, and both values are canonical JSON envelopes measured as UTF-8 bytes.
- Produces: `validateCheckpoint(manifestEntry, shardEntries): { ok: true, payload } | { ok: false, reason }`, consuming those exact entry shapes and requiring the complete ordered shard set selected by the manifest.
- Produces: deterministic `checkpointShardKey(checkpointId, index): string` under `omagents.job-board.`.

- [x] **Step 1: Write failing checkpoint-content tests**

Assert the payload contains every running/cancelling job and every unacknowledged terminal/backfill outcome with complete result/error details and revision identity. Assert its fixed text states that only the matching manifest selects the current checkpoint, old events are historical observations, and `parallel_status` is the authoritative fresh read. Assert acknowledged retention-eligible payloads, request candidates, elapsed ticking values, cache state, and credentials fields are absent. Assert repeated identical construction is byte-stable except for the explicitly allocated checkpoint sequence/ID when a new rebuild is requested.

Assert `prepareCheckpoint()` changes neither semantic revisions nor pending/injected/acknowledged states.

- [x] **Step 2: Write failing shard-boundary and validation tests**

Cover exact 240 KiB values, multibyte UTF-8, one result larger than 256 KiB, and very large shard counts. Reassemble and assert byte-identical canonical payload. Corrupt, remove, duplicate, reorder, or cross-parent shards and assert `{ ok: false }` without guessing job state. Assert the manifest remains bounded independently of shard count.

- [x] **Step 3: Run checkpoint tests to verify they fail**

Run: `node --test packages/core/test/checkpoint.test.js packages/core/test/recovery.test.js`

Expected: FAIL because the checkpoint module and operation are absent.

- [x] **Step 4: Implement the pure codec and Board metadata operation**

Build canonical JSON from current Board state, hash the complete payload, derive `checkpointId` from parent/sequence/payload, and split into UTF-8-safe ordered data chunks. Each shard envelope repeats checkpoint ID, parent, index, count, and shard hash; the fixed manifest contains only derivable shard identity plus the whole-payload hash.

`prepareCheckpoint()` durably increments the parent checkpoint sequence and stores the `CheckpointRecord`, but host instruction-entry writes and cleanup remain adapter responsibilities. Missing or invalid host fragments never authorize a notification transition.

- [x] **Step 5: Add checkpoint crash/property coverage**

In `recovery.test.js`, simulate crash before any shard, during shards before manifest, after manifest before cleanup, missing/corrupt fragments, and restart between every phase through a fault-injecting entry sink. Assert the old or new manifest-selected tree is the only logical checkpoint and Board reconciliation reconstructs missing states without ack.

Add deterministic randomized interleavings of completion, backfill, delivered, ack, revert, compaction preparation, and restart; assert terminal stickiness, parent isolation, no-proof-no-ack, and complete retained payload invariants after every reopen.

- [x] **Step 6: Run Core tests**

Run: `npm test --workspace @omagents/core`

Expected: PASS.

- [x] **Step 7: Commit only with separate explicit authorization**

```bash
git add packages/core/src/job-board/checkpoint.js packages/core/src/job-board/job-board.js packages/core/src/storage/schema.js packages/core/test/checkpoint.test.js packages/core/test/recovery.test.js
git commit -m "feat(core): add deterministic job checkpoints"
```

---

### Task 7: Preserve status/API compatibility and add explicit downgrade export

**Files:**

- Modify: `packages/core/src/index.js`
- Modify: `packages/core/src/job-board/presenters.js`
- Modify: `packages/core/src/job-board/job-board.js`
- Modify: `packages/core/package.json` only if its existing test glob does not discover the new suites
- Test: `packages/core/test/presenters.test.js`
- Test: `packages/core/test/migration-v2.test.js`
- Test: `tests/job-presenters.test.js`
- Test: `tests/package-assets.test.js`
- Test: `tests/workspace.test.js`

**Interfaces:**

- Exports: `JobBoard`, Task 2's payload/parser helpers, and Task 6's checkpoint codec/constants from `@omagents/core` without exporting storage internals accidentally.
- Produces: `exportLegacySnapshot(): { version: 1, revision, jobs }`, a side-effect-free explicit export that preserves current execution/result state and resets unproved candidate pending/injected outcomes to legacy `pending`.
- Preserves: `buildParallelStatus()`, `buildPsText()`, `buildJobBoardContext()`, and OpenCode legacy wrappers, including complete current results in `parallel_status` and existing `pendingOutcomes` meaning.

- [x] **Step 1: Write failing public-surface and status tests**

Assert status includes current semantic/outcome revisions and latest-outcome notification projection for retained jobs without changing Board revision or event counts. Assert launch/cancellation diagnostics do not redefine `pendingOutcomes`; add a separate non-acknowledged event count only as a new diagnostic field.

Assert complete large results remain available from status while legacy context previews retain their existing limits. Assert reads never mark injected or acknowledged.

- [x] **Step 2: Write failing downgrade/export tests**

Export a v2 Board containing active jobs and candidate pending, injected, and acknowledged outcomes. Assert the exported v1 snapshot validates with legacy schema semantics, contains no parent/delivery/checkpoint/tombstone records, strips every v2-only job field (`semanticRevision` and `outcomeRevision`), preserves acknowledged outcomes, and resets pending/injected candidate outcomes to `pending`. Assert export itself performs no save or mutation.

Add a compatibility fixture proving an older v1-only consumer would accept the exported shape, while documenting that opening a v2 file directly with older Core remains unsupported and must use this explicit path.

- [x] **Step 3: Run focused tests to verify they fail**

Run:

```bash
node --test packages/core/test/presenters.test.js packages/core/test/migration-v2.test.js tests/job-presenters.test.js tests/package-assets.test.js tests/workspace.test.js
```

Expected: FAIL on missing exports/projection/export behavior.

- [x] **Step 4: Implement exports, projections, and side-effect-free downgrade**

Expose only the host-neutral primitives needed by the OpenCode adapter. Keep legacy presentation functions compatible and derive candidate notification projection solely from the latest outcome aggregate. Implement `exportLegacySnapshot()` as a deep-cloned transformation with no automatic file downgrade.

Update package-asset assertions for every new public file. Do not advertise candidate mode as a production default or change dependency versions.

- [x] **Step 5: Run all shared-Core compatibility gates**

Run:

```bash
npm run format:check
npm test
npm run build --workspace @omagents/omagents-dsh
npm test --workspace @omagents/omagents-dsh
npm run pack:all
npm run test:packed
```

Expected: PASS with no V1, Codex, DSH, or legacy OpenCode notification changes. Do not run browser verification unless DSH/UI surfaces actually changed. Do not treat this as real OpenCode host-contract verification.

- [x] **Step 6: Review the final Core diff**

Confirm `git diff -- packages/core tests/job-presenters.test.js tests/package-assets.test.js tests/workspace.test.js` contains no cache-probe/research edits, no provider/host dependency, no generated DSH `dist` hand edit, and no default activation. Inspect all added snapshot fixtures for secrets and complete-result preservation.

- [x] **Step 7: Commit only with separate explicit authorization**

```bash
git add packages/core/src packages/core/test packages/core/package.json tests/job-presenters.test.js tests/package-assets.test.js tests/workspace.test.js
git commit -m "feat(core): complete durable board compatibility surface"
```

---

## Core Completion Boundary

This plan is complete only when all seven tasks and their offline/shared-host regression gates pass. It does **not** implement OpenCode synthetic admission, final-request proof, typed host errors, instruction-entry publication, fork/revert hooks, production activation, or the required real-host suite. Those belong to `docs/plans/2026-12-10-opencode-v2-durable-job-board-adapter.md`, and the production/default gate remains blocked by the unavailable released host and the separately authorized experiment requirement.
