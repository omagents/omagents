# OpenCode V2 Durable Append-Only Job Board Design

Date: 2026-12-10

Status: Independent builder review completed with "nothing important left". The user approved local implementation with "开始实现" on 2026-12-10. Provider spending, upstream submissions, releases, and Git mutations remain unauthorized.

## 1. Decision

Use a **durable Board plus revisioned synthetic events plus a compaction checkpoint**, supported by a small, general-purpose OpenCode successful-request proof and a typed capacity-error contract. Do not ship a minimal-event intermediate design and do not treat a transient request-draft mutation as a durable commit.

The host addition belongs to `experimental.idle`. It identifies the messages in the final post-`context`-hook primary request whose successful completion led to that idle event. It must include both message identity and a hash of each final request message:

```ts
interface ExperimentalIdleEvent {
  sessionID: Session.ID
  lastSuccessfulPrimary?: {
    hashAlgorithm: "opencode-request-message-sha256-v1"
    messageIDs: SessionMessage.ID[]
    messageHashes: Record<SessionMessage.ID, string>
  }
}
```

`messageIDs` makes membership simple. `messageHashes` is also required: an ID-only contract cannot distinguish the original notification from a later hook's in-place rewrite that preserves its ID. If upstream accepts only IDs, this design remains blocked rather than silently weakening its correctness guarantee.

The existing front/in-place Board remains the production baseline. The failed Board-tail R2 experiment is neither evidence for this architecture nor permission to change the default. A future default change requires a complete, separately authorized validation report whose complete `gate.passed === true`; failed scenarios, thresholds, controls, or samples may not be removed or relaxed to obtain that result.

## 2. Evidence and Scope

### 2.1 Source baseline

The source audit used local `opencode v2.4.5` and upstream commit `891bb1ba27226896e237752663fa4d9e5067ed1d`. Relevant established behavior is:

- `ctx.session.synthetic()` admits a durable user message through the Session inbox. `session.inbox.delivered` is the durable visible-history boundary; it is not proof that a request was sent or that a model understood the content.
- Session inbox admission is first-admission-wins for an existing ID. Delivery and pending-input consumption are host-owned and durable.
- `context` hooks run in registration order over a shared mutable request event. The request sent onward is the final draft after all hooks, not the draft observed by OmAgents.
- A later hook can therefore remove an OmAgents notification, rewrite its text while retaining its message ID, reorder its content, or add content. An OmAgents-side candidate record alone cannot prove final-request delivery.
- Retries can run multiple primary attempts. Only the final successful attempt is safe to use for automatic acknowledgement. Compaction, title, and generate requests are not parent primary-turn acknowledgement evidence.
- `experimental.idle` runs after successful model work reaches the BetweenTurns/idle boundary with no pending input. Failure, interruption, and control-only work do not provide the required proof.
- HTTP, WebSocket, and Step hooks do not share a suitable request/attempt identity and would require provider-specific body parsing. They are not a portable replacement for the host field.
- Instruction entries are durable but a single value is limited to 256 KiB. Instruction state has epochs, compaction advancement, fork copying, and revert rewind behavior.

These facts support an architecture design. They are not results from an implemented fault-injection suite or a production rollout.

### 2.2 Current product baseline

The current V2 adapter:

- scans native synthetic `<subagent>` completion notices and lifecycle events to update Core's Board;
- prepends or updates a transient Board part in the last user message during `context`;
- marks matching pending outcomes `injected` while constructing that draft; and
- acknowledges every injected outcome for a parent on `session.idle`.

Core currently has one authoritative JSON Board, global snapshot/job mutation revisions, terminal execution states, and job-level `pending | injected | acknowledged` outcome state. `acknowledgeInjected(parentSessionId)` is intentionally retained for existing hosts but is too coarse for the new V2 protocol.

### 2.3 Experiment boundary

The authoritative R2 report is `.omagents/cache-experiments/board-tail-20261209-v4-pro-0813-numeric-12-v1-r2/report.json`:

- 203 successful requests and 25 verified pairs;
- `gate.passed === false` and `passingArms === []`;
- recorded proxy/lower-bound cost `$0.358588032`, approximately `¥2.58` at the recorded explanatory rate of `1 USD = ¥7.20`, not a claim about the actual bill.

R2 tested a transient Board-tail candidate. It did not test this durable protocol, restart, acknowledgement, compaction, fork, or revert. No R2 sample may be supplemented and relabeled as a confirmation, and no failed gate may be rescued by deleting scenarios.

## 3. Goals

1. Keep system instructions, tool schemas, and previously committed history stable when only delivery bookkeeping changes.
2. Allocate monotonically increasing semantic revisions within each owning parent session.
3. Append a complete, durable synthetic event for every actual execution/result semantic change, including launch, cancellation admission, terminal settlement, and result/error backfill.
4. Preserve full result/error details in semantic events. The existing presenter's 500-character preview and legacy status preview are not the durable event format.
5. Mark a logical event `injected` only after a complete, matching synthetic attempt reaches `session.inbox.delivered`.
6. Mark it `acknowledged` only when that same attempt, parent, semantic revision, generation, and final request hash are proved by the successful parent's `experimental.idle`.
7. Permit duplicate visible attempts after uncertain failures, while never silently losing a semantic event or acknowledging an unproved attempt.
8. Rebuild exactly one logical current checkpoint after completed compaction, containing active jobs and every unacknowledged outcome.
9. Preserve parent isolation across concurrent parents, forks, reverts, restarts, late events, and retries.
10. Keep `parallel_status` as the authoritative complete fresh read and `cancel_task` as the cancellation command. Neither is replaced by prompt text or checkpoint data.
11. Keep V1, Codex, and DSH behavior outside this V2 candidate except for host-neutral Core primitives and compatibility tests.

## 4. Non-Goals and Explicit Rejections

- No minimal-events-only production transition.
- No second task database, model-owned state, or provider-owned source of truth.
- No physical append-only file requirement. Core may continue atomic whole-snapshot JSON persistence; **append-only refers to logical semantic events and committed model-visible history**.
- No event sourcing rewrite of `parallel_status`; it reads current Board job records, not a model transcript.
- No acknowledgement from cache hits, request construction, HTTP dispatch, Step events, ordinary `session.idle`, execution settlement, a checkpoint write, or human inactivity.
- No provider-specific HTTP/WebSocket response parsing for notification correctness.
- No claim that acknowledgement means model comprehension, correct action, or human reading. It means only that the exact notification message was in the final successful post-hook primary request.
- No automatic inheritance of task-notification ownership by a fork.
- No rollback of execution state when conversation history is reverted.
- No deletion or rewriting of pre-revert/pre-compaction committed history to make it look append-only.
- No new ticking clock, elapsed-time update, dynamic tool schema, or per-job tool.
- No manual cache marker, provider-specific cache logic, or new provider API in this design.
- No live experiment, credential inspection, upstream PR, host fork, release, version bump, or Git mutation under this document.

## 5. Terms and Invariants

| Term                     | Meaning                                                                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Board                    | Core's single authoritative durable aggregate for jobs, semantic event records, delivery ledgers, and checkpoint metadata         |
| Board mutation revision  | Existing global storage/API revision; may advance for administrative or delivery persistence and is never a notification identity |
| Semantic revision        | Per-parent, monotonically increasing integer allocated only for a real execution/result change                                    |
| Logical event            | Immutable semantic content identified by parent, job, and semantic revision                                                       |
| Attempt                  | One synthetic admission of a logical event; redelivery creates a new attempt but retains the logical event and semantic revision  |
| Delivery generation      | Per-logical-event guard incremented when revert/reopen invalidates earlier attempts                                               |
| Candidate                | An in-memory observation by OmAgents' own `context` hook that a known attempt still has its exact event payload                   |
| Successful-primary proof | Host-supplied final message IDs and hashes for only the attempt that led to successful idle                                       |
| Checkpoint               | Derived post-compaction instruction-entry projection; never authoritative over the Board and never independent ack evidence       |

The invariants are:

1. **Execution and delivery are independent.** `injected`, `acknowledged`, retries, checkpoint rebuilds, and reads never allocate a semantic revision.
2. **Terminal execution is sticky.** Late native notices cannot turn `failed`, `cancelled`, or `interrupted` into success, and cancellation admission alone is not `cancelled`.
3. **A logical event is immutable.** Its semantic payload and hash never change. New information receives a new semantic revision.
4. **A retry is not a new semantic event.** It receives a new attempt ID and may repeat visible text.
5. **No proof, no ack.** Unknown, missing, malformed, stale-generation, wrong-parent, wrong-revision, or wrong-hash evidence fails closed.
6. **Latest semantic state wins; history remains history.** A redelivery can physically appear after a newer event, so ordering instructions use the explicit semantic revision rather than physical position alone.
7. **No-op changes emit nothing.** Duplicate completion, repeated rendering, repeated status reads, and unchanged checkpoint input do not create semantic events.
8. **The Board is authoritative.** A missing/corrupt checkpoint or ambiguous host event causes rebuild or redelivery, never invention of task state.

## 6. Architecture

```text
native subagent result / lifecycle / reconciliation
                         |
                         v
              Core atomic semantic commit
        job + parent sequence + immutable event
              + pending delivery ledger
                         |
                  await durable flush
                         |
                         v
          OpenCode per-parent attempt dispatcher
             ctx.session.synthetic(...)
                         |
             session.inbox.delivered
                         |
                         v
                 durable `injected`
                         |
        OmAgents context candidate for exact attempt
                         |
       later hooks may delete or mutate the request
                         |
      final successful primary request, then idle with
       final message IDs + final request-message hashes
                         |
                         v
       revision/attempt/generation/hash-specific ack
```

There is no per-request mutable Board in candidate mode. The current transient front/in-place Board and the candidate protocol are mutually exclusive for a V2 parent; enabling both would create two notification paths and ambiguous state transitions.

After completed compaction:

```text
Board current state
  -> deterministic active + unacknowledged-outcome checkpoint
  -> fixed instruction manifest + deterministic shards
  -> old checkpoint cleanup

Unacknowledged logical events
  -> new synthetic attempt, same semantic revision
  -> normal delivered/candidate/successful-idle ack path
```

A checkpoint alone never advances notification state.

## 7. Required OpenCode Host Contract

### 7.1 Capture point

For every primary model attempt, OpenCode captures the request messages **after every registered `context` hook has completed** and at the point where that final draft becomes the primary model request. The capture includes all final message IDs and their hashes, not only user or synthetic messages.

The hash algorithm `opencode-request-message-sha256-v1` is:

1. Take the provider-neutral final `SessionRequestMessage` after all `context` hooks.
2. Exclude `metadata`, which the host contract defines as stored-only and not sent to the model.
3. Include the role and every model-visible content/part field in array order. Do not discard unknown model-visible fields.
4. Serialize as canonical JSON: object keys lexicographically sorted, arrays order-preserved, no insignificant whitespace, and UTF-8 encoding.
5. Hash the bytes with SHA-256 and encode as lowercase hexadecimal.

The host and plugin share fixtures for this algorithm. A plugin never reinterprets an HTTP provider body to reconstruct it. If the host adds fields that affect model input, the canonical serializer includes them by construction rather than using a hardcoded allowlist.

### 7.2 Successful-attempt semantics

`lastSuccessfulPrimary` on `experimental.idle` must satisfy all of the following:

- it belongs to the same parent `sessionID` as the idle event;
- it describes only the final successful primary request attempt that led to this BetweenTurns/idle event;
- failed attempts are discarded, never unioned into the proof;
- when several successful primary steps occur in one drain, only the last successful primary request is reported;
- compaction, title, generate, control-only, and other non-primary requests are excluded;
- a notification present only in an earlier step is not acknowledged by a later idle that omits it;
- a message removed by a later `context` hook is absent from `messageIDs`;
- a message rewritten in place by a later hook has a different final hash;
- the field is a snapshot, not a mutable reference subsequently changed by another request.

Absence, an unknown hash algorithm, a missing hash for a listed ID, duplicate/conflicting entries, or malformed IDs is **no proof**. It is not interpreted as an empty successful request.

### 7.3 Compatibility and upstream dependency

OpenCode 2.4.5 does not provide this field or the typed capacity-error surface in §7.4. The implementation must target an actual released host containing both contracts and pin offline integration tests to that exact version. No monkey patch, provider shim, or bundled host fork is permitted.

Until such a host is the supported minimum, candidate code may exist only as internal experimental coverage and cannot become the default. Before activation, an unsupported host remains on the legacy production path; it must not run an unannounced half-protocol in which events accumulate without the possibility of acknowledgement. Activation is the explicit per-parent transition in §13.3.

### 7.4 Typed capacity errors without provider parsing

The supported host integration also exposes a provider-neutral, nonretryable capacity error as structured data, not an error-message string:

```ts
interface SessionCapacityError extends Error {
  code: "SESSION_INPUT_TOO_LARGE"
  retryable: false
  sessionID: string
  scope: "synthetic-admission" | "primary-request"
  requestKind?: "primary" // required for primary-request scope
  attemptMessageID?: SessionMessage.ID
  modelRef: string
  compactionEpoch: string
}
```

For `synthetic-admission`, the rejected `ctx.session.synthetic()` Promise identifies the OmAgents attempt directly. For `primary-request`, the plugin may classify a capacity failure only when the structured error identifies the exact admitted `attemptMessageID` of a current candidate and `requestKind === "primary"`; a session-level failure without that identity remains an ordinary unknown/transient failure.

Only this typed host signal may produce `ERR_EVENT_CAPACITY`. The plugin never parses provider error bodies/messages or infers capacity from an HTTP status. A host/provider that cannot classify the error simply uses the ordinary failure barrier and event-driven recovery below. This conservative fallback may retry an unclassified failure on a later explicit recovery trigger, but never in an automatic same-turn loop and never with a false capacity diagnosis.

A capacity block is durably stored on the exact event segment and keyed by its rendered payload hash, observed `modelRef`, host version, and `compactionEpoch`. Restart does not clear it. A completed compaction with a new epoch, a changed exact model reference, or a changed host version clears the block and permits exactly one new attempt; a repeated rejection writes a fresh block. Ordinary parent turns, status reads, and plugin restart do not clear it. This gives deterministic capacity failures a bounded retry opportunity only when the relevant capacity context changes.

If an individual host/provider failure carries no qualifying typed capacity signal, no permanent capacity block is created: the ordinary failure barrier persists until a valid recovery-pass trigger in §10.4. Thus transient or unclassifiable failures are not stranded forever, while recognized deterministic failures do not retry on every restart or user turn. The host capability itself remains an activation prerequisite even though individual errors may be unclassifiable.

## 8. Core Data Model

### 8.1 Separate mutation, semantic, and delivery state

The next Core snapshot schema is versioned and validated as a whole. Conceptually it contains:

```ts
interface JobSnapshotV2 {
  version: 2
  revision: number // existing global Board mutation revision
  jobs: JobRecordV2[]
  parents: ParentProtocolRecord[]
  deliveries: DeliveryRecord[]
  checkpoints: CheckpointRecord[]
  tombstones: RetentionTombstone[] // survive pruning so job/host identities are never reused
}

interface JobRecordV2 extends JobRecordV1 {
  semanticRevision: number // latest candidate semantic revision; 0 means legacy-only history
  outcomeRevision?: number // latest candidate terminal/backfill revision
  notificationState?: "pending" | "injected" | "acknowledged" // stored legacy value/latest-outcome projection
}

interface ParentProtocolRecord {
  parentSessionId: string
  mode: "legacy" | "candidate" // candidate activation is one-way for this parent
  nextSemanticRevision: number // next unused value; starts at 1 and never decreases
  checkpointSequence: number // increments only for a real checkpoint rebuild
  activatedAt?: number
}

interface CheckpointRecord {
  parentSessionId: string
  checkpointId: string
  checkpointSequence: number
  boardRevision: number
  parentSemanticHighWater: number
  payloadHash: string
  shardCount: number
  encoding: "omagents-checkpoint-utf8-json-v1"
  createdAt: number
}

interface RetentionTombstone {
  jobId: string
  alias: string
  host: string
  hostTaskId: string
  parentSessionId: string
  terminalSemanticRevision: number
  outcomeEventId?: string
  prunedAt: number
}

interface DeliveryRecord {
  eventId: string // stable logical ID, derived from job ID + semantic revision
  parentSessionId: string
  jobId: string
  semanticRevision: number
  kind: "launched" | "cancelling" | "terminal" | "result-backfill"
  payloadText: string // immutable complete semantic payload before generation/per-attempt/segment envelope fields
  semanticHash: string // hash of that complete semantic content
  state: "pending" | "injected" | "acknowledged" // aggregate over segments, defined in §9.5
  generation: number
  supersededByEventId?: string // retention-only coverage by a later acknowledged full event
  segments: SegmentRecord[]
}

interface SegmentRecord {
  index: number
  count: number
  state: "pending" | "injected" | "acknowledged"
  currentAttemptId?: string // sole attempt eligible for new delivered/idle evidence
  retryBarrier?: {
    kind: "ordinary-failure" | "capacity"
    failedAttemptId: string
    payloadHash: string
    modelRef?: string
    hostVersion?: string
    compactionEpoch?: string
  }
  attempts: AttemptRecord[] // bounded by replacement/eviction in §10.1
}

interface AttemptRecord {
  attemptId: string // plugin-generated identity for this segment admission
  segmentIndex: number
  messageId?: string // host message ID once admission returns it
  payloadHash: string // exact deterministic rendered segment text, including attempt identity
  admission: "prepared" | "admitted" | "unknown" | "failed"
  deliveredAt?: number
  acknowledgedAt?: number
  invalidatedAt?: number
  replacedByAttemptId?: string // makes all late evidence for this attempt ineligible
}
```

This is one Board store and one atomic snapshot, not a second task database. The complete semantic `payloadText` is retained once; segment descriptors and deterministic rendering reproduce the exact attempt text without storing another full result copy per attempt. The same logical event can therefore be redelivered exactly even after the job gains newer semantic revisions. Pruning rules are defined below.

A legacy parent continues to store and mutate `job.notificationState` exactly as before, with no logical deliveries. In candidate mode Core maintains that field as the stored projection of the latest outcome delivery. In particular, a legacy acknowledged job has no synthetic event but retains `notificationState: "acknowledged"`, `outcomeRevision` absent, and normal legacy pruning eligibility until it receives a new candidate backfill revision.

`candidateRequestHash` is deliberately **in memory only**. If the process dies between `context` and idle, the candidate is lost and no ack occurs. Restart uses a new attempt.

### 8.2 Semantic event allocation

For a candidate parent, a single Core semantic operation atomically persists:

1. the job's execution/result change;
2. the parent sequence increment;
3. the immutable logical event and exact full payload; and
4. its initial `pending` segment deliveries at the current generation.

For a legacy parent, existing launch/cancellation/terminal/notification methods change only the job and Board mutation revision; they do not allocate semantic revisions or create deliveries. Candidate activation later projects the then-current legacy state as described in §13.3.

The adapter does not dispatch candidate synthetic content until the corresponding durable write has completed successfully. Existing sticky persistence failures remain visible; a failed write is not treated as committed.

Semantic revisions are consecutive within a candidate parent for allocated semantic changes. Legacy-only jobs retain `semanticRevision: 0` until activation. Board mutation revisions may have gaps and may advance for delivery changes; they are never substituted. Parent counters are never decremented by restart, compaction, revert, fork, pruning, or temporary disabling of new candidate activations.

Semantic events are full per-job observations rather than deltas. Consequently, an event never requires a missing base event to reconstruct that job's result. Parent-level ordering and supersession use semantic revision and event identity.

### 8.3 Event payload

The exact text has a versioned sentinel and canonical JSON body. At minimum it contains:

```json
{
  "schemaVersion": 1,
  "eventId": "<job-id>:<semantic-revision>",
  "parentSessionId": "<owning-parent>",
  "jobId": "<core-job-id>",
  "hostTaskId": "<native-child-session-id>",
  "semanticRevision": 3,
  "kind": "terminal",
  "occurredAt": 1780000000000,
  "generation": 0,
  "attemptId": "<unique-per-admission>",
  "redeliveryOf": "<prior-attempt-id-or-null>",
  "semanticHash": "<stable-logical-event-hash>",
  "job": {
    "alias": "exp-1",
    "agent": "explore",
    "description": "<complete objective>",
    "executionState": "completed",
    "resultSummary": "<complete untruncated result when present>",
    "error": "<complete normalized structured error when present>"
  },
  "authority": "parallel_status",
  "supersession": "For this job, the greatest semanticRevision is current; this event is a historical observation."
}
```

`semanticHash` covers the versioned semantic content including parent, event, job, revision, kind, fixed occurrence time, and complete job observation, but excludes `generation`, `attemptId`, `redeliveryOf`, segment position, and delivery state. Therefore it remains stable across redelivery while the complete request-message hash can differ by attempt.

Core stores the complete semantic payload without per-attempt fields. A deterministic, versioned renderer adds attempt and segment fields, so an attempt's `payloadHash` covers the exact synthetic text actually admitted. The segment text carries the complete-payload hash but **does not embed its own `payloadHash`**: that would be self-referential. Core computes the segment `payloadHash` from the final rendered UTF-8 text and stores it out of band in the attempt ledger; delivered/context correlation recomputes it from the exact received text. Event payload contains no computed elapsed seconds, current rendering time, cache metadata, or provider options. All JSON values are validated before commit. Errors are normalized without silently truncating their message/code/details; an unserializable value fails the semantic operation rather than being replaced with an empty success.

### 8.4 Core operations

The new protocol uses event-specific operations conceptually equivalent to:

- `appendSemanticEvent(...)` — for a candidate parent, atomically changes execution/result state and creates the logical event;
- `activateCandidateParent(parentSessionId, ...)` — performs the one-way current-state projection in §13.3;
- `prepareAttempt(eventId, segmentIndex, ...)` / `recordAdmission(...)` — atomically replaces the segment's prior unresolved attempt, records the new sole-current attempt, and recomputes delivery state without changing semantic revision;
- `markSegmentDelivered({ parentSessionId, eventId, semanticRevision, semanticHash, segmentIndex, attemptId, generation })` — performs pending-to-injected for only that segment;
- `acknowledgeSegmentAttempt({ parentSessionId, eventId, semanticRevision, semanticHash, segmentIndex, attemptId, generation, requestHashProof })` — performs injected-to-acknowledged for only that proved segment attempt;
- `reopenForRevert(...)` — invalidates old attempts, increments generation, reopens affected logical events, and atomically revalidates their job's supersession references as defined in §12.2.

The existing parent-wide `acknowledgeInjected()` remains for V1/DSH and legacy V2 compatibility and is never called for a candidate parent.

For candidate API compatibility, job-level `notificationState` is stored as a projection of the **latest outcome revision** (`terminal` or `result-backfill`):

- no candidate outcome revision on an active job: absent;
- latest outcome aggregate delivery pending: `pending`;
- latest outcome aggregate delivery injected: `injected`;
- latest outcome aggregate delivery acknowledged: `acknowledged`.

A legacy terminal job without a candidate outcome keeps its stored legacy state, including `acknowledged`, rather than being projected as absent. Delivery transitions for launch/cancellation or an older outcome never overwrite the latest outcome projection. `parallel_status.pendingOutcomes` retains its job-level meaning; an additional diagnostic may count non-acknowledged non-outcome events without redefining that field.

## 9. Delivery and Acknowledgement Protocol

### 9.1 Admission

A per-parent asynchronous dispatcher admits logical events in semantic-revision order for their first admission. It serializes admissions for that parent so host history cannot accidentally reverse concurrently created events. Different parents have independent dispatch queues and cannot block or acknowledge one another. Explicitly superseded events are not scheduled.

For each segment attempt:

1. Require the logical event to be non-acknowledged and non-superseded, its generation to remain current, no clearing-free retry barrier, and no already-unresolved current attempt in this process.
2. Before calling the host, atomically persist the new attempt as `currentAttemptId` and mark every older unacknowledged attempt for that segment `replacedByAttemptId`, including delivered attempts. If the segment was injected but unacknowledged, return it to pending and recompute the aggregate. Attempt preparation never changes semantic revision or execution state.
3. Call `ctx.session.synthetic()` with the exact rendered segment text and parent session.
4. Persist the returned host message ID and admission result.
5. Coalesce to one unresolved in-process attempt per event segment. Repeated lifecycle notifications and context renders do not append duplicates while that attempt is progressing.

A single-segment event therefore has the same behavior as the original unsegmented sketch. Multi-segment ordering and backpressure are defined in §9.5.

If admission definitely fails, record the failure and wait for an event-driven recovery opportunity. If the result is uncertain, mark admission `unknown`; recovery uses a new attempt with the same semantic revision and segment index. There is no tight transport retry loop and no automatic provider retry after a failed parent model request. Native host pending-input behavior may wake the parent; plugin policy must not spin on persistent failure.

A late `session.inbox.delivered` for an attempt whose returned message ID was never recorded may be correlated only by the exact versioned envelope, attempt ID, owning parent, semantic revision, segment index/count, generation, semantic hash, and rendered payload hash. If that cannot be proved, ignore it for state transition and rely on the new attempt.

### 9.2 Delivered-to-injected

A delivered event advances one segment delivery only when all of these match:

- delivered message belongs to the owning parent;
- it is a complete OmAgents synthetic event segment, not a native `<subagent>` notice or user lookalike;
- attempt ID/message ID resolves to the segment's persisted `currentAttemptId`, and that attempt is not replaced or compacted;
- event ID, semantic revision, segment index/count, semantic hash, and rendered payload hash match that immutable delivery;
- the attempt generation is current and not invalidated;
- the segment and logical delivery are not already acknowledged or superseded.

Then persist that segment's `injected` state and recompute the aggregate before considering the transition durable. A crash before that write is recovered conservatively by redelivery. A late duplicate delivered event is idempotent and never regresses acknowledgement. Aggregate `injected` requires every segment to have delivered, as defined in §9.5.

### 9.3 Context candidate

The OmAgents V2 `context` hook continues to install the fixed parallel instructions and to scan native completion notices. For candidate acknowledgement it additionally:

1. locates only message IDs belonging to each segment's persisted, unreplaced `currentAttemptId` in the current parent request;
2. requires the owned event text to equal the deterministic rendered segment text exactly, including its event/segment/attempt identity, and recomputes the out-of-band rendered `payloadHash` from that exact text;
3. recomputes the canonical request-message hash for the message as observed by OmAgents; and
4. stores an in-memory candidate keyed by parent, message ID, attempt ID, event ID, semantic revision, segment index/count, generation, semantic hash, rendered payload hash, and candidate request hash.

A candidate alone changes no durable notification state. Replays are idempotent. A candidate for compaction/title/generate or another parent is not eligible.

If an earlier hook has modified the owned event, exact-payload validation fails. If a later hook modifies any model-visible part of that message, the host's final hash differs from the candidate hash. Both cases fail closed.

### 9.4 Successful-idle acknowledgement

On `experimental.idle`, ignore ordinary `session.idle` and require a valid `lastSuccessfulPrimary`. For each candidate, acknowledge only when:

1. idle `sessionID` equals the owning parent;
2. the attempt message ID is in `messageIDs`;
3. `messageHashes[messageID]` equals the OmAgents candidate request hash using the declared algorithm;
4. the attempt is still the segment's sole `currentAttemptId`, is not replaced or compacted, and has the same event ID, semantic revision, segment index/count, semantic hash, rendered payload hash, and current generation;
5. the exact segment attempt has durable `injected` state; and
6. the segment and logical delivery are still eligible, not reopened, invalidated, superseded, pruned, or acknowledged.

Persist those segment/attempt-specific acknowledgements and await their durable completion before reporting success internally. A segment becomes acknowledged in the same successful parent turn that proved that segment. The aggregate logical event becomes acknowledged only after every segment is acknowledged; one segment's proof never acknowledges another segment, another event, another revision, or a newer result backfill.

Failure, interruption, an earlier successful step, a later request without the message, a same-ID rewrite, and an idle without the new field all leave the candidate segment unacknowledged.

### 9.5 Oversized events and segment aggregation

A result can be valid JSON and below the Board/instruction-entry storage limits yet still exceed one model request's remaining context or a host message limit. The synthetic channel must therefore segment large events rather than requiring one impossible message or silently truncating the result.

- Core creates an immutable complete semantic payload first, then deterministically divides its canonical UTF-8 representation into ordered segments. Each segment envelope repeats event ID, parent, semantic revision, semantic hash, generation, segment index/count, complete-payload hash, and attempt identity. The concatenation of segment data is the complete semantic payload.
- The initial implementation uses a fixed conservative **32 KiB maximum rendered synthetic text per segment**, including its envelope, with exact UTF-8 byte measurement. This is an internal protocol constant, not a per-task tool or user-tunable cache knob. A change requires versioned fixtures and a new protocol review.
- A small event has exactly one segment. No special second acknowledgement protocol is needed for the common case.
- First admission is in parent semantic order and segment-index order. For a multi-segment event, admit only the oldest non-acknowledged segment; admit the next segment only after the preceding segment is acknowledged. This prevents the whole oversized result from being admitted into one already-full request.
- Each segment independently follows pending → injected → acknowledged using its own delivered event and final-successful-primary proof. Segments can therefore be acknowledged across different successful parent turns and on either side of compaction.
- Aggregate delivery state is `pending` until every segment is at least injected, then `injected` until every segment is acknowledged, and finally `acknowledged`. An early segment may already be acknowledged while the aggregate remains pending. Only the aggregate acknowledged state completes the logical event.
- Restart redelivers only the oldest non-acknowledged, non-superseded segment of an event. Acknowledged segments are not repeated unless revert invalidates their generation. Reopen of any ambiguously affected segment invalidates all segments in that logical event's old generation and conservatively reopens the aggregate; precisely unaffected acknowledged segments may be retained only when the revert boundary proves they survived.
- Segment payload/hash mismatch, missing index, changed count, or generation mismatch fails closed. The model is instructed that segments are ordered historical transport fragments, not independent task states.

If the typed host contract in §7.4 rejects even one 32 KiB segment, the current segment remains unacknowledged and a durable, bounded `ERR_EVENT_CAPACITY` retry barrier is exposed. Do not truncate, mark delivered, or retry merely because the process restarted or another ordinary parent turn occurred. Only a changed compaction epoch, exact model reference, or host version clears that barrier for one new attempt. The Board and `parallel_status` still retain the complete result. An unclassified request/provider failure uses the ordinary recovery barrier instead and is never mislabeled as capacity. Both cases are fail-closed limitations, not successful delivery.

### 9.6 Native completion notices

Native `<subagent>` messages remain execution/result evidence. They can settle a job or backfill a result, which then creates the corresponding OmAgents semantic event. They do not carry OmAgents parent semantic revisions and therefore never act as acknowledgement evidence for that event.

This can make native result text and a revisioned OmAgents result event both visible. That is intentional: suppressing or rewriting native durable history is outside the plugin's authority, while pretending the native notice has an OmAgents revision would corrupt the protocol.

## 10. Restart, Concurrency, and Late Events

### 10.1 Restart

After opening and validating the Board:

1. reconcile active execution records through the existing host query path;
2. commit any genuinely new terminal/backfill semantic changes first for candidate parents;
3. discard all in-memory request candidates;
4. for every non-acknowledged, non-superseded logical event that requires recovery and has no surviving retry barrier, create at most one **new attempt for its oldest eligible segment, with the same semantic revision and semantic hash**; and
5. use normal delivered and successful-idle proof for the new sole-current attempt.

Do not infer acknowledgement from a pre-restart candidate, cached request, durable delivery alone, or the fact that an old message might remain in active context. Duplicate visible attempts are accepted.

“Bounded administrative attempts” means **per recovery pass**, not a fixed lifetime total: one plugin setup/recovery pass creates at most one new attempt for each eligible event segment selected by the ordering rule, and repeated setup/reconciliation within the same pass coalesces without another append. There is deliberately no fixed total across N genuine process restarts, because exhausting such a total would silently strand a notification forever. N restarts can therefore create N visible duplicates; the protocol chooses safe duplication over loss.

Attempt **ledger** storage remains bounded independently of immutable host history. Preparing a replacement atomically makes **every older unacknowledged attempt for that segment ineligible**, including an older delivered/current-generation attempt, and sets `replacedByAttemptId`. It also clears the old in-memory candidate and returns an unacknowledged injected segment to pending until the replacement is delivered. Late delivered or idle evidence for any replaced/compacted attempt fails closed, even when its parent, revision, generation, and hash still match.

After the replacement preparation is durable, Core may evict all older unacknowledged attempt records for that segment. It retains only the sole-current unacknowledged attempt, or the one acknowledged attempt for an acknowledged segment, plus compact barrier/tombstone identity needed to reject late evidence. A revert reopen invalidates and permits eviction of the prior generation's acknowledged proof after the new generation is durable. Thus N restart/delivery/no-ack cycles cannot leave N ack-eligible attempts or N retained attempt records. Already committed synthetic host messages are not deleted.

If multiple historical revisions of one job require recovery, preserve their explicit revision/generation identities unless retention supersession applies. A later physical redelivery never changes current execution state. Instructions and checkpoint text tell the model to use the greatest semantic revision per job and `parallel_status` for fresh state.

### 10.2 Concurrent semantic updates and parent isolation

- Per-parent sequence allocation and first admission are serialized.
- Board persistence remains globally serialized; parent protocol queues do not create independent stores.
- A parent A idle cannot acknowledge parent B even if message IDs or hashes were copied.
- Terminal settlement followed by result backfill creates two immutable revisions. The backfill contains the complete current result and becomes the latest outcome projection.
- Repeated equivalent terminal/result observations create no revision. Conflicting terminal states do not regress or reactivate a terminal job.
- A `sessionID` follow-up to a native child remains native-only and cannot reactivate an old terminal Board record.

### 10.3 Late and reordered evidence

| Evidence                                                                                                   | Allowed effect                                                                                                  |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Late native completion for an already terminal job                                                         | Only genuinely missing result/error backfill; otherwise none                                                    |
| Late delivered for a current unacknowledged segment attempt                                                | Idempotently mark that segment injected and recompute its event aggregate                                       |
| Late delivered for an invalidated generation, superseded/acknowledged event, or replaced/compacted attempt | No delivery state change                                                                                        |
| Late idle containing an old segment attempt                                                                | Ack only if it is still the sole-current, unreplaced attempt and all other proof matches; otherwise fail closed |
| Idle after a revert invalidated that attempt                                                               | No ack; generation mismatch                                                                                     |
| Step/HTTP/WebSocket event                                                                                  | No ack                                                                                                          |
| Cache usage or route affinity                                                                              | No notification effect                                                                                          |
| Forked copy of an attempt                                                                                  | No effect on the original parent's delivery                                                                     |

### 10.4 Recovery-pass triggers, barriers, and coalescing

A recovery pass is an in-memory, per-parent queue drain identified by a monotonically increasing adapter-local pass ID. It is not a timer and does not require durable pass IDs. Durable attempts, current-attempt pointers, generations, and retry barriers provide the crash boundary.

Only these events may start a pass for a candidate parent:

1. plugin setup/reopen, once per already candidate parent after Board reconciliation;
2. a durable semantic-event commit for that parent;
3. delivery of a new **human-authored, non-synthetic** parent user message, excluding OmAgents events and native `<subagent>` notices;
4. completed compaction, after checkpoint reconciliation;
5. a committed revert/reopen transaction;
6. successful acknowledgement of a multi-segment event's preceding segment, to admit the next segment; or
7. observation of a changed exact model reference or host version during an explicit human turn, which permits reevaluation of a capacity barrier.

Ordinary `context` assembly alone, native completion without a semantic change, delivered events, idle without a new acknowledgement, `/ps`/`parallel_status`, cancellation reads, Step/HTTP/WebSocket events, cache events, and admission/model failure do **not** start a pass. In particular, failure never directly retriggering a pass prevents a same-turn provider-cost loop.

Admission failure records a durable `ordinary-failure` barrier for that segment. Parent primary failure/interruption, or successful idle that did not prove a current candidate, records an ordinary barrier for the affected current candidate attempts and makes them replaceable. Any valid later recovery-pass trigger clears an ordinary barrier. Restart therefore retries an ordinary failure once, while a typed capacity barrier survives restart and clears only under §7.4's changed-capacity conditions.

Each pass:

- snapshots the parent's eligible semantic high-water mark, event generations, and selected oldest eligible segment per event;
- skips acknowledged, superseded, capacity-blocked, or already-unresolved current attempts;
- creates at most one replacement attempt for each selected segment, in parent semantic/segment order; and
- ends when that selected work is admitted or the queue encounters an unresolved attempt or barrier.

Per-parent serialization coalesces triggers arriving during an active pass into one pending-reason set, not one future attempt per trigger. After the pass, exactly one follow-up pass is allowed if that set contains a valid trigger and eligible work still lacks an unresolved current attempt. Repeated human messages, compaction notifications, or semantic hooks therefore cannot create duplicate admissions for the same in-flight segment. Segment acknowledgement uses rule 6 as a fresh continuation pass; an idle with no acknowledgement starts nothing.

## 11. Compaction Checkpoint

### 11.1 Timing and content

Rebuild the checkpoint only after the host's completed compaction event, not during every Board mutation or `context` rendering. Startup/reconciliation may rebuild a missing or invalid checkpoint when host state shows compaction has already occurred; until then, conservative synthetic redelivery remains the recovery path.

The checkpoint contains:

- schema and parent identity;
- checkpoint sequence and content hash;
- Board mutation high-water mark and parent semantic high-water mark;
- every current `running` or `cancelling` job with its stable identity/objective/state;
- every unacknowledged terminal/backfill outcome with its complete result/error details and delivery revision identity;
- explicit supersession language: the checkpoint is current only for its matching manifest, old events are historical observations, and `parallel_status` is the authoritative fresh read.

It excludes elapsed ticking values, request candidates, cache state, credentials, and acknowledged outcome payloads that are eligible for ordinary retention.

A checkpoint write is derived persistence only. It allocates no semantic revision and does not mark any outcome injected or acknowledged. After compaction, every unacknowledged outcome still needs a new synthetic attempt and the normal ack proof.

### 11.2 Fixed manifest and deterministic shards

Each session has one fixed manifest instruction key, `omagents.job-board`. Its value is bounded independently of shard count:

```json
{
  "schemaVersion": 1,
  "checkpointId": "<hash-of-parent-sequence-and-payload>",
  "parentSessionId": "<owning-parent>",
  "checkpointSequence": 4,
  "boardRevision": 91,
  "parentSemanticHighWater": 12,
  "payloadHash": "<sha256-of-complete-canonical-payload>",
  "shardCount": 3,
  "encoding": "omagents-checkpoint-utf8-json-v1"
}
```

Shard keys are deterministic from `checkpointId` and numeric shard index under the owned `omagents.job-board.` namespace. Every shard envelope repeats `checkpointId`, parent, index, count, and its own hash. The complete canonical checkpoint JSON is split into ordered UTF-8-safe chunks without truncating any result/error content.

Every manifest and shard value must remain below the host's 256 KiB limit with a tested envelope margin. The implementation uses a fixed conservative byte budget and measures actual UTF-8 JSON bytes, not JavaScript string length. A single large result is split across as many shards as necessary; it is not replaced by a preview or an external model-invisible reference.

The manifest stays fixed-size because shard identities are derivable from `checkpointId + index`, while the whole payload hash validates the reassembled content. Corrupt, missing, duplicated, or wrongly ordered shards invalidate the checkpoint and trigger Board rebuild; they never fabricate acknowledgement.

### 11.3 Non-atomic write and cleanup

The write order is:

1. write and verify all new shards;
2. write the new fixed manifest last, switching the logical current checkpoint;
3. delete shards belonging only to the superseded checkpoint and unreferenced owned orphans.

Board state and host compaction are not atomic with these operations. Therefore:

- crash before the manifest leaves the old logical checkpoint current and possibly orphan shards;
- crash after the manifest leaves the new checkpoint current and possibly old shards awaiting cleanup;
- unreferenced fragments are inert historical data, never a second current checkpoint;
- startup/reconciliation removes owned orphans and rebuilds from the Board when no valid current tree exists;
- no crash path advances notification state merely because a shard or manifest exists.

“Exactly one current checkpoint” means exactly one valid manifest-selected logical checkpoint after reconciliation, not an impossible atomic multi-entry filesystem/host transaction. Compaction may remove older model-visible history according to host semantics; the plugin never rewrites that history itself.

## 12. Fork and Revert

### 12.1 Fork

A fork does not inherit ownership of jobs or notification deliveries:

- Board `parentSessionId` remains the original parent.
- Copied synthetic messages are inert historical observations in the fork. Their original attempt IDs cannot ack the original delivery because idle parent scope differs.
- The fork gets no copied parent semantic sequence or checkpoint sequence in Core.
- Copied OmAgents instruction entries are removed from the fork when the host exposes the fork, or at the latest on the fork's first OmAgents context/reconciliation. A copied checkpoint whose embedded parent differs from the fork is never treated as current.
- If the fork later launches its own jobs, those jobs receive new Core IDs and an independent parent revision sequence.

The plugin does not erase copied synthetic history. Static instructions explain that parent-mismatched copies are not live task ownership.

### 12.2 Revert

Revert affects conversation visibility, not execution facts:

- running jobs are not restarted and terminal states are not rolled back;
- parent semantic counters never rewind or reuse revisions;
- OmAgents-owned instruction entries follow host rewind behavior, after which reconciliation validates/rebuilds the checkpoint from the Board;
- if revert removes an event attempt or its successful acknowledgement turn, invalidate affected prior attempts, increment that delivery's generation, clear its ack/injected proof as necessary, and redeliver the same semantic revision with a new attempt;
- late events from invalidated generations cannot restore the old acknowledgement.

Use the host revert boundary to identify affected attempt/message IDs when available. If the boundary or retained-message set is ambiguous, conservatively reopen every potentially affected non-pruned delivery for that parent rather than risking silent loss. Duplicate outcomes are preferable to an unproved ack.

Reopening an acknowledgement anchor and repairing retention supersession are **one atomic Core transaction**. For every affected job:

1. compute the set of later full events that remain acknowledged, retained, and at their current generation after the revert;
2. point every earlier unresolved retained event directly to the greatest such surviving semantic revision, or clear `supersededByEventId` when none survives;
3. when the reopened event itself has a surviving later acknowledged full event, mark it superseded by that event instead of scheduling redundant recovery; otherwise leave it reopened and recovery-eligible; and
4. only then run the normal recovery-pass selection. A cleared reference restores the earlier event's ordinary current-attempt, delivered, idle, and redelivery rules; it neither fabricates an ack nor allocates a semantic revision.

A direct reference to the greatest surviving acknowledged full event avoids mutable multi-event supersession chains. For example, if E1 was superseded by acknowledged terminal E2 and revert invalidates E2's acknowledgement, the same transaction reopens E2 and either moves E1's reference to surviving acknowledged E3 or clears it. E1 therefore cannot remain stranded behind an unacknowledged anchor. Late evidence from any pre-revert generation remains ineligible.

Retention is the explicit boundary of reconstruction. An already pruned historical event is not recreated; if its job and a later full event remain, that reopened full event still contains the complete current observation. An already pruned job is not resurrected by conversation revert. Parent high-water counters and retention tombstones remain, so IDs/revisions are never reused and this administrative removal is not mistaken for live task state.

An unaffected acknowledged event stays acknowledged. Reopening an older event does not change current execution state or allocate a semantic revision.

## 13. Retention, Migration, and Rollback

### 13.1 Retention and explicit supersession

`parallel_status` remains complete for every retained job and includes current execution/result details, semantic/outcome revisions, and notification projection. Reads never mutate delivery state.

Later full per-job observations make earlier observations eligible for **retention supersession**, not acknowledgement:

- When a later logical event for the same job becomes acknowledged, Core marks every earlier unresolved event with `supersededByEventId` pointing directly to the greatest acknowledged later full-event revision. The earlier event's pending/injected state and any existing host history remain unchanged; no `acknowledgedAt` is fabricated.
- A superseded event is no longer scheduled for recovery, and late evidence for it has no delivery effect. Its earlier state has been replaced for current-state purposes by a complete later observation that was actually acknowledged.
- An unresolved event without a later acknowledged full event is never superseded and remains eligible for delivery. A newer pending/injected event alone does not suppress the older recovery path. Revert atomically revalidates or clears the reference under §12.2, so an invalidated acknowledgement anchor cannot strand an earlier event.
- A terminal job may be pruned only when its latest outcome is acknowledged and every earlier retained logical event is either acknowledged or has a validated direct `supersededByEventId` reference to that acknowledged later event. Thus an old injected launch does not permanently block pruning after an acknowledged complete terminal event.
- This is the deliberate exception to “never remove pending/injected attempts”: only attempts of an explicitly superseded historical event may be removed. No pending/injected attempt of the latest, non-superseded outcome may be removed.

Pruning is an administrative retention operation and emits no semantic event, which avoids an endless “job pruned” notification cycle. Legacy acknowledged jobs without logical events retain their existing pruning eligibility.

Checkpoint cleanup may remove acknowledged or explicitly superseded historical details only when retention rules permit and the manifest no longer references them. Parent high-water counters remain after job pruning so IDs are never reused. Existing bounded acknowledged-job retention may be retained, but capacity limits never justify deleting the latest unacknowledged outcome or an unsuperseded active-job event.

### 13.2 Schema upgrade and continued legacy operation

Opening a store with new Core performs a **non-dispatching schema upgrade**, regardless of whether its consumer is V1, DSH, or OpenCode V2:

- validate the old snapshot fully, then construct the v2 in-memory representation;
- preserve all jobs, host task IDs, parent ownership, terminal states, results/errors, legacy notification states, and the global Board mutation revision;
- initialize missing parent records in `mode: "legacy"`, set `nextSemanticRevision` to 1, and set legacy jobs' `semanticRevision` to 0;
- do not create semantic events, synthetic messages, checkpoints, or candidate deliveries merely because the store was opened;
- persist the upgraded schema on the next ordinary durable Board mutation, not through an unannounced open-time rewrite.

While a parent remains legacy, existing Core methods update `job.notificationState` and execution state exactly as before. New legacy jobs also have `semanticRevision: 0` and no deliveries. Legacy OpenCode V2 continues its front/in-place draft transitions; V1 and DSH continue their existing commit/ack semantics. No candidate-only write is required for those operations.

Consequently, turning candidate support off after a schema upgrade does not strand status or pruning. Legacy terminal jobs can continue pending → injected → acknowledged without events, and a legacy acknowledged job remains acknowledged with `outcomeRevision` absent.

### 13.3 One-way candidate activation and reactivation

Candidate activation is explicit, atomic, and **per parent**, not an implicit side effect of opening Core or changing a global flag. Activation requires the exact supported host capability and the separately approved candidate configuration/gate.

On first activation of a legacy parent, one Core operation sets `mode: "candidate"`, records `activatedAt`, and deterministically projects the **current** legacy state in job `(launchedAt, id)` order:

- each active job receives one current-state `launched` or `cancelling` logical event in pending state;
- each terminal job whose legacy state is pending or injected receives one full `terminal` logical event in pending state, because a legacy transient draft is not new-protocol proof;
- each legacy acknowledged terminal job receives no historical event, keeps `notificationState: "acknowledged"`, and remains retention-eligible;
- no operation attempts to reconstruct semantic events for historical transitions that the legacy schema never recorded.

Jobs created or changed while the parent was legacy are therefore included by their current state even if new Core previously opened or saved the v2 store. Enabling candidate support later performs this scan then; re-enabling it before activation performs the same scan against the latest legacy state.

Once a parent is candidate, it never returns to legacy within the new software. Disabling an experimental switch prevents **new parent activations only**; already candidate parents continue their durable protocol, so their partially delivered event history is never combined with draft-based ack. Reopening/restarting an already candidate parent performs recovery from its existing deliveries and does not rerun the legacy projection or duplicate activation events.

If host support disappears after activation, pause candidate dispatch, retain pending/injected state, and expose a bounded capability diagnostic. Do not fall back to the legacy injector for that parent. V1 and DSH never invoke candidate activation.

Native history and old transient Board text are not rewritten during schema upgrade or activation. A later result/backfill for a legacy acknowledged job that has since activated receives a new candidate semantic revision and starts pending normally.

### 13.4 Rollback

Rollback of the **new software's candidate rollout switch** stops new parent activations; it does not turn an already candidate parent back into legacy and does not rewrite committed host history. Candidate-aware software must continue serving existing candidate parents during such a rollback.

A v2 snapshot is not automatically downgraded into an older package that only accepts v1. Reverting to such an older package requires an explicit, tested downgrade/export path that preserves current jobs and resets unproved new deliveries to legacy pending; no automatic destructive migration is allowed. The implementation plan must include this compatibility test before candidate mode can be released.

If either required host contract is unavailable or validation fails **before activation**, that parent remains on the existing front/in-place implementation. There is no silent runtime fallback from a partially delivered durable event stream to draft-based acknowledgement.

## 14. Crash and Recovery Matrix

Every row requires deterministic fault injection at the actual adapter/Core boundary, followed by a fresh Board open and, where relevant, a fresh plugin setup.

| Crash/failure point                                                         | Required durable/recovery result                                                                                                                                    |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Before atomic semantic Board commit                                         | No synthetic dispatch or ack claim; existing launch/reconciliation behavior is not represented as exactly-once execution                                            |
| After semantic commit, before synthetic preparation                         | Logical event reloads pending; new attempt, same revision                                                                                                           |
| After attempt preparation, before admission                                 | Prepared attempt has no proof; recovery creates a new attempt without a new semantic revision                                                                       |
| During admission with unknown host result                                   | Attempt is `unknown`; restart/new recovery attempt is allowed; ambiguous late delivery cannot ack without exact correlation                                         |
| After admission, before message-ID persistence                              | New recovery attempt; old attempt can transition only through exact full-envelope correlation                                                                       |
| After admission, before delivered                                           | Remains pending; restart redelivers with a new attempt                                                                                                              |
| Replacement prepared after an older attempt was delivered                   | Older attempt is atomically replaced/ineligible, segment returns to pending until replacement delivery; old late idle cannot ack                                    |
| After a segment delivered, before injected flush                            | Reload may leave that segment pending; redelivery is allowed; no ack from memory                                                                                    |
| All segments not yet delivered                                              | Aggregate remains pending even if an earlier segment is already acknowledged                                                                                        |
| Injected, before any primary context                                        | No ack; event/segment remains eligible for recovery                                                                                                                 |
| OmAgents candidate recorded, later hook deletes message                     | Final ID absent; no ack                                                                                                                                             |
| OmAgents candidate recorded, later hook rewrites same-ID message            | Final hash differs; no ack                                                                                                                                          |
| Earlier/later hook adds or reorders model-visible content                   | Exact payload and final hash decide; ambiguity fails closed                                                                                                         |
| Primary transport/provider failure                                          | No `lastSuccessfulPrimary` ack; wait for event-driven recovery, no automatic spend loop                                                                             |
| Failed attempt followed by successful retry                                 | Only retry's final messages/hashes are eligible                                                                                                                     |
| Notification in earlier successful step but absent from last                | No ack                                                                                                                                                              |
| Successful response, crash before idle handling                             | Unacknowledged after restart; new attempt, same revision                                                                                                            |
| Idle handled, crash before ack flush                                        | Unacknowledged after restart; duplicate allowed                                                                                                                     |
| Ack flushed, late duplicate delivered/idle                                  | Idempotent; no semantic revision and no regression                                                                                                                  |
| Two parents finish concurrently                                             | Only exact owning parent/event attempts acknowledge                                                                                                                 |
| Terminal then result backfill                                               | New full semantic revision; old ack never acknowledges backfill                                                                                                     |
| Later full event acknowledged while an older launch is injected             | Older event becomes explicitly superseded, not acknowledged; it stops recovery and may later be pruned                                                              |
| Legacy store changes while candidate support is off                         | Legacy transitions remain event-free; first per-parent activation projects the latest current state                                                                 |
| Already candidate parent with rollout switch disabled                       | Continue candidate recovery; never resume legacy draft injection/ack                                                                                                |
| Result exceeds one synthetic message                                        | Ordered 32 KiB-max segments; each segment requires its own delivered and successful-primary proof                                                                   |
| Typed host capacity rejection for one current segment                       | Persist a capacity barrier keyed to payload/model/host/compaction epoch; restart and ordinary turns do not retry; only changed capacity context permits one attempt |
| Untyped transport/provider rejection                                        | Record an ordinary failure barrier, never infer capacity; only a later valid recovery-pass trigger permits replacement                                              |
| Compaction completes, crash before any checkpoint shard                     | Board rebuild; unacknowledged outcomes get new synthetic segment attempts; no checkpoint-based ack                                                                  |
| Crash during shard write before manifest                                    | Old logical checkpoint remains current; orphan cleanup/rebuild on reconciliation                                                                                    |
| Crash after manifest before old-shard cleanup                               | New logical checkpoint current; old fragments are inert and cleaned; no delivery transition                                                                         |
| Missing/corrupt shard or hash mismatch                                      | Ignore checkpoint, rebuild from Board, never guess job/result state                                                                                                 |
| Fork copies delivered/acked attempt and checkpoint                          | No original-parent state change; copied checkpoint invalidated in fork                                                                                              |
| Revert removes notification but not execution                               | Reopen affected delivery, new generation/attempt, same semantic revision                                                                                            |
| Revert removes ack turn                                                     | Old ack does not survive ambiguous visibility; conservative reopen and redelivery                                                                                   |
| Revert invalidates an acknowledgement anchor with earlier superseded events | In the same transaction, re-point retained events to the greatest surviving acknowledged full event or clear supersession; no stranded recovery                     |
| Late pre-revert idle after reopen                                           | Generation mismatch; no ack                                                                                                                                         |
| Persistence write/flush failure during injected/ack                         | Transition is not reported durable; sticky diagnostic remains visible and recovery is conservative                                                                  |

## 15. Presentation, Privacy, and Cost Controls

### 15.1 Stable model surface

- Parallel system instructions are constant and registered once.
- `parallel_status` and `cancel_task` schemas are stable and eager; no task is encoded into a tool definition.
- Old committed events are never edited to update elapsed time or notification state.
- `parallel_status` computes elapsed values only when queried and returns the current complete Board.
- Event/checkpoint text explicitly distinguishes historical observations, latest semantic state, and the authoritative status tool.
- Candidate mode never simultaneously injects the old transient Board.

Launch and cancellation events can cause additional parent input and therefore real model cost. Oversized results can require one successful parent turn per segment. These are explicit consequences of requiring complete durable events, not something to hide in benchmarks. No-op suppression, sequential segment backpressure, explicit supersession, and one unresolved attempt per selected segment limit duplicate work without dropping the latest semantic state. Repeated genuine restarts may still add visible duplicates; there is no unsafe lifetime attempt cap.

### 15.2 Data handling

The Board already stores objectives and results; this design retains immutable event payloads and hashes under the same storage permissions and parent isolation. It does not add credentials, provider headers, API keys, wire URLs, or raw provider error stacks to prompts. Host hashes are opaque proofs and are not treated as a privacy boundary for the underlying text.

Logs and diagnostics redact secrets and avoid dumping complete event payloads by default. Tests use synthetic content only and must not read real user sessions or credentials.

### 15.3 Cost/default gate

This document authorizes **no online run**. Any future experiment requires fresh explicit authorization and a pre-registered provider, exact model, attempt count, pair/control matrix, native usage accounting, cost conversion/budget accounting, and stop rules. The total authorized ceiling may not exceed `¥50`; the ceiling is not permission to spend.

A future default rollout requires all of the following:

1. both required host contracts are present in the exact supported OpenCode release;
2. every offline correctness, migration, capacity, composition, and crash test passes;
3. the separately authorized complete experiment/control matrix finishes without invalid telemetry or missing controls;
4. its complete report has `gate.passed === true` under thresholds fixed before execution; and
5. no correctness gate is traded for a cache/cost improvement.

A partial improvement, a passing subset of arms, equal string prefixes, a cache-hit claim, or an offline mock cannot change the default. Failure stops the candidate; it does not authorize more R2 samples, changed thresholds, or a renamed confirmation run.

## 16. Acceptance Coverage Before Implementation Is Complete

### 16.1 Core state-machine and migration tests

- Per-parent semantic sequences are monotonic and independent; global Board revision is never used as event identity.
- Launch, cancellation admission, terminal settlement, and actual result/error backfill each append one full immutable event.
- Duplicate/no-op completion and repeated rendering/status reads emit nothing.
- Injected, acknowledged, redelivery, checkpoint, and pruning operations allocate no semantic revision.
- Latest-outcome projection is correct when older outcome deliveries change.
- Full large results and structured errors survive persistence without preview truncation.
- Opening/upgrading v1 stores for V1, DSH, and legacy V2 creates no events; continued legacy terminal/injected/acknowledged transitions and pruning retain their exact states.
- First candidate activation projects the latest legacy active/pending/injected state, preserves acknowledged outcomes without events, and is idempotent across restart; already candidate parents never return to legacy when new activations are disabled.
- v2 validation rejects inconsistent counters, duplicate event/segment IDs, wrong parent ownership, invalid generations, invalid aggregate states, and missing payloads.
- A later acknowledged full event explicitly supersedes an earlier pending/injected event without forging its ack; only then may the earlier event and a terminal job become pruning-eligible. Reverting the anchor atomically re-points references to a surviving later acknowledgement or clears them, including cases where an earlier historical event was already pruned.
- Sticky terminal/cancellation semantics and existing V1/DSH tests remain intact.

### 16.2 Real host contract and plugin-composition tests

Use the exact future host release with a local fake model transport, never an external provider:

- final capture occurs after all `context` hooks;
- a later deleting hook removes the ID from successful proof;
- a later same-ID rewriting hook changes the final hash;
- an earlier rewriting hook fails OmAgents' exact-payload candidate validation;
- retries report only the last successful primary attempt;
- multi-step drains report only the last successful primary request;
- compaction/title/generate/control-only work never produces primary acknowledgement proof;
- native `<subagent>` settlement creates/backfills OmAgents events but cannot acknowledge them;
- ordinary `session.idle`, execution success, Step, HTTP, and cache events cannot acknowledge;
- parent A proof cannot ack parent B, including copied/forked message IDs;
- only the structured host capacity error with exact attempt correlation creates a capacity barrier; provider-like strings/statuses and uncorrelated session failures remain ordinary failures;
- capacity barriers survive restart and ordinary turns, and clear only for a new compaction epoch, changed exact model reference, or changed host version.

Tests dispatch **all** hooks in registration order. Testing only OmAgents' hook or a mocked final field is insufficient for the real host composition gate.

### 16.3 Restart/revert/compaction/property tests

- Fault-inject every matrix row, including unknown admission and segment/aggregate ack-flush failure.
- One recovery pass creates at most one new attempt for the selected eligible segment of each event; repeated setup in that pass adds none. Twenty genuine restarts may create twenty visible redeliveries, but Core attempt metadata remains bounded and no lifetime cap silently stops recovery.
- Twenty delivered-but-unacknowledged attempts followed by replacements leave only one sole-current ack-eligible attempt and bounded metadata. Late delivered/idle evidence for every replaced or evicted attempt fails closed, even with matching revision, generation, and hashes.
- Each allowed recovery-pass trigger and each forbidden non-trigger is exercised; concurrent triggers coalesce to at most one follow-up pass, and failure never directly starts another pass. Ordinary barriers clear on a later valid trigger, while capacity barriers follow their narrower changed-context rule.
- Multi-segment tests cover ordered backpressure, per-segment ack across different turns, aggregate pending/injected/acknowledged transitions, restart after partial segment ack, compaction between segments, and revert generation invalidation.
- A typed deterministic capacity rejection for one segment emits one bounded diagnostic and no repeated automatic provider attempts; the full result remains in Board/status and notification state is not advanced. An untyped rejection never receives that diagnosis.
- Random interleavings of completion, backfill, delivered, context, retry, idle, revert, compaction, and restart preserve terminal stickiness, parent isolation, and no-proof-no-ack.
- First admissions per parent preserve semantic/segment order; redeliveries retain identity and cannot regress current state.
- Checkpoint cases cover exact byte boundaries, multibyte UTF-8, one result larger than 256 KiB, very large shard counts, corrupt/missing/reordered shards, orphan cleanup, repeated compaction, and restart between every write phase.
- After reconciliation there is one valid logical current checkpoint, containing all active and unacknowledged outcomes and no stale manifest-selected state.
- Fork and ambiguous revert tests prove no copied ownership and no generation-bypass ack.

### 16.4 Repository and packaging gates

When implementation is later authorized, run the complete relevant repository gates rather than only new focused tests: syntax/type checks as applicable, `npm test`, aligned DSH build/tests if shared code requires them, `npm run pack:all`, and `npm run test:packed`. Browser verification is required if DSH/UI surfaces change. Packed probes use the actual supported host and remain offline unless a separate live experiment is explicitly authorized.

User-facing configuration, architecture, or default changes require synchronized updates to all five README languages and relevant package guides in the same change. This design-document-only round does not change those user instructions.

## 17. Module Boundaries

The design preserves existing layering:

- **Core:** versioned Board schema, semantic event/delivery primitives, deterministic full-event payload support, retention, migration, and host-neutral tests. Core imports no host SDK and contains no OpenCode idle special case.
- **OpenCode adapter:** native event reconciliation, per-parent synthetic dispatcher, request-candidate/hash handling, delivered/idle correlation, checkpoint instruction-entry adapter, fork/revert integration, and V1/V2 mode separation.
- **OpenCode host upstream:** only the generic final-successful-primary ID/hash proof, the typed attempt-correlated capacity error, and their host-side tests. No Board or OmAgents terminology is needed in either host capability.
- **DSH/Codex/V1:** no migration to this protocol. Existing Core-compatible behavior and tests are preserved.

The exact file-by-file implementation sequence belongs to the later implementation plan, after this design passes independent builder review and receives explicit user approval.

## 18. Alternatives Considered

### Pure plugin `context + experimental.idle`

Rejected as a general architecture. It works only under an extra assumption that no later hook deletes or rewrites the notification. IDs alone fix deletion but not same-ID mutation. OmAgents cannot make plugin ordering a hidden correctness requirement.

### Wire-body or provider-response parsing

Rejected. It couples correctness to provider protocols, lacks a shared request identity across hooks, duplicates host translation logic, and still would not provide a clean parent turn-ack boundary.

### Native `<subagent>` notices as the revisioned event stream

Rejected. Native notices remain useful execution evidence but do not carry OmAgents semantic revisions or attempt/generation identity. Claiming otherwise would make late notices, backfill, restart, and revert ambiguous.

### Minimal events plus on-demand status

Rejected as the requested final product architecture. It may reduce prompt bytes, but without the complete durable revision/delivery/checkpoint protocol it does not meet the correctness and recovery goals.

### Full Board snapshots on every request or durable delta chain

Rejected. Repeated full-parent snapshots waste retained tokens, while deltas require base availability and complicate compaction. This design uses full **per-job semantic events**, one authoritative Board, and a post-compaction current checkpoint.

### Checkpoint as acknowledgement evidence

Rejected. Instruction entries are not primary request messages covered by `lastSuccessfulPrimary`, and their multi-entry writes are non-atomic. They are derived recovery state only.

## 19. Approval and Stop Conditions

Before implementation planning, an independent builder must review this document for unanswered decisions that could materially change the build. Material findings must be resolved in the document and presented to the user.

Implementation remains stopped until the user explicitly approves the revised design. Upstream work, product changes, Git mutations, releases, and live provider spending each retain their own required authorization. The default remains the current front/in-place V2 Board while R2 is failed and no future complete gate has passed.

## 20. Addendum — Reduced Near-Term Default (2026-12-16)

The approved [reduced current-record recovery profile](2026-12-16-opencode-v2-default-board-recovery-design.md) supersedes only the rejection of a minimal intermediate **as the near-term default product decision**. It does not activate the full durable candidate, satisfy the candidate's host-contract prerequisites, or prove released-host candidate compatibility.

Both full-candidate blockers remain: (1) final successful-primary message IDs and hashes after all context hooks and (2) typed, attempt-correlated capacity errors. The reduced profile satisfies neither requirement and does not prove released-host candidate compatibility.

The reduced profile retains the existing Board path and schema and the existing front/in-place formatter. It adds no rollout switch and provides only heuristic best-effort acknowledgement; it does not add final-request proof or an exactly-once delivery guarantee. The Board-tail/cache-layout R2 gate is unchanged and remains applicable to any future Board-tail/cache-layout proposal; this addendum neither approves nor changes that layout.
