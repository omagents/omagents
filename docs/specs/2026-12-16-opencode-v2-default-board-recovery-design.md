# OpenCode V2 Default Durable Board Recovery Design

Date: 2026-12-16

Status: Approach A selected by the user on 2026-12-16. Independent builder review and released OpenCode 2.5.1 contract audit completed; their implementation-boundary findings are resolved in §5.4, §5.5, and §§9–11. The user approved the full design with “批准设计” on 2026-12-16. Implementation planning is authorized; product implementation awaits plan review and execution-method selection. No product implementation, Git mutation, release, upstream work, or live-provider spending is authorized by this document.

## 1. Decision

Make the existing OpenCode V2 legacy Board the default reliable **current-record** implementation. Harden its notification and restart behavior directly; do not activate the inactive durable-V2 candidate and do not wait for new OpenCode host contracts.

The production contract becomes:

- one authoritative durable Board containing current job records;
- active jobs and every unacknowledged current outcome rendered through the existing owned front/in-place Board part on every eligible primary context;
- conditional `injected` and `acknowledged` transitions protected by an in-memory fingerprint of the outcome that was actually rendered;
- restart, compaction, revert, and failed/interrupted-turn recovery based on rebuilding from current Board state rather than reconstructing an event history;
- heuristic parent-idle reconciliation, explicitly **not** exact final-request acknowledgement.

This is a reduced production profile, not activation or completion of the append-only candidate protocol in `docs/specs/2026-12-10-opencode-v2-durable-job-board-design.md`.

## 2. Intent and Evidence

The user wants the background-task Board and completion recovery to ship by default rather than remain blocked behind the full candidate protocol.

The current V2 production path already persists current job records, but four behaviors weaken recovery:

1. Only `pending` outcomes are rendered. A crash after an outcome becomes `injected` can therefore suppress it on the next process.
2. A genuine result/error backfill does not reopen `injected` or `acknowledged` notification state.
3. `session.idle` acknowledges every historically injected outcome for a parent, including outcomes not presented in the current turn or replaced by a newer backfill.
4. A notification appears only in the first mutable draft before idle, so later primary steps need not retain it.

Released OpenCode 2.4.5 and 2.5.1, plus the inspected current `dev` revision, do not expose the final successful-primary ID/hash proof or typed attempt-correlated capacity errors required by the full candidate. Those missing contracts prevent exact acknowledgement; they do not prevent the reduced current-record design in this document.

The released 2.5.1 audit also established the actual integration boundaries used below: `context` is a primary-only session hook; normal pre-idle uses `ctx.session.hook("experimental.idle")`; compaction emits `session.compaction.ended|failed`; revert emits `session.revert.staged|cleared|committed`; and fork emits `session.forked` plus a `"fork"` session hook. The inactive candidate's assumptions (`session.compaction.completed`, `session.fork`, generic `session.revert`, and event-subscribed `experimental.idle`) are not released-host evidence and must not be copied into this reduced adapter path.

## 3. Goals

1. Enable the hardened behavior automatically for every normal OpenCode V2 legacy parent, without a configuration flag.
2. When file-backed storage is available, flush current job and outcome records before presenting a newly captured outcome; when storage initialization has already failed, preserve an explicitly diagnosed in-memory best-effort fallback.
3. Treat persisted `injected` as unacknowledged and eligible for every later primary presentation.
4. Reopen notification whenever genuine terminal result/error backfill changes the current outcome, including after acknowledgement.
5. Never acknowledge an outcome fingerprint that was not presented by this plugin runtime, and never let an old presentation acknowledge a newer outcome.
6. Preserve active-job visibility and current-result previews without creating semantic-event, attempt, segment, checkpoint, or capacity-barrier ledgers.
7. Preserve native subagent execution, terminal stickiness, cancellation, result recovery, `/ps`, `parallel_status`, `cancel_task`, TUI state, and the established Board storage path.
8. Keep parent and fork isolation. Reverting conversation history must not roll back execution state.
9. Preserve V1, Codex, DSH, and candidate protocol boundaries except for the explicitly shared host-neutral backfill correction and compatibility coverage.
10. Ship without live-provider experiments or changes to the failed Board-tail cache layout.

## 4. Non-Goals and Anti-Goals

### Non-goals

- Exact final-post-hook successful-primary acknowledgement.
- Detection of every later-hook deletion, same-ID rewrite, reorder, retry, or last-step omission.
- Exactly-once model-visible delivery or a strict no-silent-notification-loss guarantee under arbitrary plugin composition.
- Durable immutable launch/cancel/terminal/backfill history.
- Independent delivery of every intermediate transition; current-state coalescing is intentional.
- Ordered oversized-result segmentation, typed capacity diagnosis, or capacity barriers.
- Exact checkpoint, fork, revert, or compaction delivery generations.
- Candidate activation, a new default Board path, a new user-facing rollout switch, or a claimed released-host candidate integration.
- Board-tail placement, prompt-cache optimization, or reopening the R2 experiment.

### Anti-goals

A technically passing implementation is still a failure if it:

- describes ordinary idle as exact acknowledgement or model comprehension;
- adds a second task database or makes prompt text authoritative over Core;
- silently migrates candidate parents back to legacy behavior;
- changes terminal execution state when recovering notification state;
- requires users to opt in, change configuration, or move their Board file;
- introduces provider-specific error parsing as a correctness dependency;
- mixes the excluded cache-probe/research working-tree changes into the product change.

## 5. Constraints and Compatibility

### 5.1 Host and package scope

Production `setupV2(ctx)` continues to call `setupParallelV2(ctx)` without a candidate port. Consequently, normal production parents remain legacy and receive this design automatically. The existing production-inactivity guard remains valid.

The internal candidate modules remain internal/offline. A parent explicitly marked candidate in an internal test continues through the candidate controller and never uses this design's legacy presentation or idle acknowledgement. Missing candidate host support continues to produce the existing bounded diagnostic and paused candidate behavior.

V1 and DSH retain their current render/inject/ack APIs and host lifecycle. The Core rule that genuine backfill reopens notification is host-neutral and applies to their legacy jobs too; their delivery algorithms do not change. Candidate jobs do not use `markTerminal()` and are unaffected by that rule.

### 5.2 Storage and downgrade

There is **no schema version change and no new persisted job field**. Existing version-1/version-2 stores, parent records, candidate deliveries, checkpoints, tombstones, and retention behavior remain valid.

Fingerprints and presented-outcome sets are process-local recovery/delivery bookkeeping only. The persisted enum remains `pending | injected | acknowledged`; older packages can read every state written by this design. Downgrade requires no file conversion.

The existing atomic JSON store and its sticky persistence diagnostics remain authoritative. This design does not add DSH-style degraded-store semantics to OpenCode or Core.

### 5.3 Prompt and status compatibility

The existing Board heading, sentinel, end marker, front/in-place position, active-job wording, 500-character result preview, error rendering, and acknowledgement instruction remain unchanged.

The deliberate lifecycle difference is that an unacknowledged outcome remains eligible on every later primary context instead of disappearing after its first `injected` draft. Duplicate presentation after uncertain delivery is accepted.

`parallel_status` remains the complete authoritative retained-record read. Its existing public `reconciled` projection for acknowledged jobs remains unchanged. Viewing `/ps`, TUI state, or status output never acknowledges an outcome.

### 5.4 Storeless fallback — builder-review resolution

Retain the existing storeless fallback after store initialization failure rather than suppressing all background-task presentation. In this mode the adapter may render and transition the in-memory Board without a flush, but it must not describe those records as durable. Expose a bounded adapter diagnostic through the existing `parallel_status.diagnostics` surface and retain the debug warning; no automatic repair, deletion, or claim of restart recovery is allowed.

When `entry.storageDurable === true`, the flush-before-presentation rule and sticky flush-failure behavior are mandatory. Explicitly injected in-memory test Boards and the initialization-failure fallback use the diagnosed best-effort path. This is a design call made during builder review, not a claim that the fallback provides durability.

### 5.5 Non-primary contexts — builder/host-review resolution

Released OpenCode 2.5.1 invokes `ctx.session.hook("context")` only for `kind: "primary"`; compaction, generate, and title have separate hooks. The reduced adapter therefore registers Board delivery only through the primary context hook and leaves those separate hooks unchanged. It does not add Board injection to compaction/title/generate/control-only processing.

Retain a defensive request-kind guard for alternate/older host shapes: when a supplied `requestKind` is present and is not `primary`, leave messages and Board state untouched rather than capturing, flushing for presentation, adding/removing an owned Board part, transitioning `injected`, or adding presented evidence. An absent `requestKind` retains the existing primary-compatible behavior.

Non-primary work alone never acknowledges an outcome or clears primary presentation evidence. The applicable parent failure/compaction/revert lifecycle boundary performs conservative invalidation instead.

## 6. Approaches Considered

### A. Hardened current-record legacy Board — selected

Use current Core records, render pending and injected outcomes, and guard presentation/acknowledgement with outcome fingerprints. This ships the default improvement on released OpenCode without upstream changes. It deliberately gives up exact acknowledgement and immutable semantic history.

### B. Full durable-V2 candidate activation

Keep the append-only event, exact-proof, capacity, checkpoint, and generation design. This preserves stronger guarantees but requires OpenCode to release both missing host contracts and then requires a real host adapter and full composition validation. It does not meet the user's priority of shipping the default now.

### C. Reduced native synthetic/outbox integration

Use stable synthetic caller IDs and native inbox/outbox recovery while retaining best-effort acknowledgement. This can improve visible-history recovery, but it introduces another delivery path and more host-specific failure handling without providing exact acknowledgement. It is unnecessary for the smaller default improvement and may be reconsidered later as a separate design.

## 7. Current-Outcome Fingerprint

Core computes a deterministic fingerprint for a terminal job's current outcome. The fingerprint input includes at least:

- job ID and parent session ID;
- execution state and terminal timestamp;
- presence and complete value of `resultSummary`;
- presence and canonical value of `error`.

Identity fields that cannot change may be included for domain separation. `notificationState`, global/job mutation revision, `updatedAt`, and presentation timestamps are excluded because injection and acknowledgement must not change the semantic fingerprint.

Canonical serialization preserves array order, sorts object keys, distinguishes absent fields from present empty values, and hashes the complete values rather than the 500/200-character display previews. SHA-256 is sufficient; the fingerprint is not a security boundary.

The fingerprint is calculated at capture and checked again by Core during presentation and acknowledgement transitions. Exact helper names are left to the builder.

## 8. Default Delivery Transaction

For each eligible non-candidate OpenCode V2 primary context:

1. Complete the existing authenticated native `<subagent>` scan and lifecycle updates first.
2. Capture an immutable view of that parent's current active jobs and all terminal jobs whose notification state is `pending` **or `injected`**, with a fingerprint for each outcome. Jobs created or changed after capture are left for a later context.
3. When file-backed storage is active, await `board.flush()` so every outcome in the capture is durable before its first presentation in that capture. The explicitly diagnosed storeless fallback in §5.4 skips this await and remains best-effort.
4. Render the captured records through the existing front/in-place Board formatter. New outcomes not in the capture are not added after the flush/capture boundary.
5. After the owned Board part has actually been inserted or updated, ask Core to observe presentation for each captured outcome whose complete identifying outcome line and detail block are present.
6. Core compares the expected fingerprint with the live job:
   - a matching `pending` outcome becomes `injected` and is returned as presented;
   - a matching already-`injected` outcome remains `injected` and is returned as presented without another semantic write;
   - a mismatched, newly acknowledged, missing, or pruned outcome is not returned as presented and is not acknowledged later on the strength of this capture.
7. Record the returned `{jobId, fingerprint}` entries in the parent-scoped process-local presented set. Multiple concurrent captures may add entries; an old fingerprint never overwrites a newer one.

If a file-backed flush fails, leave the request's existing Board part unchanged, clear that parent's presented set, retain all in-memory records, and expose the existing persistence diagnostic. Do not mark the new capture injected or allow idle to acknowledge it. Native host completion and `/ps` remain available; recovery requires a later healthy runtime/reopen rather than automatic deletion or repair of the store. This failed-flush rule is distinct from the explicitly storeless best-effort fallback in §5.4.

The builder may implement the immutable capture as a Core delivery view or as presenter inputs. It must not deep-copy the entire delivery history or introduce a second mutable Board.

## 9. Heuristic Idle Acknowledgement

The released-OpenCode 2.5.1 acknowledgement boundary is the normal parent `ctx.session.hook("experimental.idle")` callback with `{sessionID, background}`. OmAgents does not admit input from this hook. Stock `background` entries and the hook boundary are not final-request proof, and the hook carries no `lastSuccessfulPrimary` field.

For a non-candidate parent at that boundary:

- acknowledge only entries in that parent's presented set whose live state is still `injected` and whose fingerprint still matches;
- commit each acknowledged current record through the existing Board mutation path;
- leave pending, replaced, missing, or differently fingerprinted outcomes untouched;
- clear the parent's presented set afterwards so a later idle cannot reuse stale presentation evidence.

Keep the existing deprecated `session.idle` event only as a compatibility fallback for older/alternate V2 hosts that actually emit it. Apply the same conditional rules. Released 2.5.1 support must not depend on that ephemeral event. Repeated boundaries are harmless because the first clears the presented set and later empty sets acknowledge nothing.

`session.execution.succeeded` never acknowledges an outcome: it describes a whole busy period, may include control-only work, and has no final-request identity. A successful parent execution without an idle hook simply leaves the outcomes unacknowledged; the next primary context presents them again. Child lifecycle events retain their execution meaning and never become parent presentation evidence.

An idle with an empty presented set acknowledges nothing. Candidate parents do not use this reduced legacy hook path.

This is heuristic retirement of a current notification. It means only that OmAgents placed the same current outcome into an owned mutable primary draft and later observed a normal parent pre-idle/legacy-idle boundary. It does not prove post-hook inclusion, provider success for a particular attempt, model comprehension, or human reading.

A crash after idle but before the acknowledgement write flushes can cause a later duplicate presentation. That is an accepted and preferable failure mode to suppressing an unproved outcome.

## 10. Backfill and Execution Semantics

The existing terminal-state rules remain:

- terminal states never regress;
- a conflicting later terminal state does not rewrite the first terminal state;
- cancellation admission enters `cancelling`, not `cancelled`;
- missing/unreadable recovery does not fabricate success;
- native follow-up rounds do not reactivate the original terminal Board record.

For a known child `session.execution.interrupted` event, use the released `reason` rather than mapping every interruption to cancellation: `user` settles `cancelled`; `superseded` and `inactivity` settle `interrupted`; `shutdown` is restart continuity and leaves the job active for later reconciliation rather than fabricating a terminal outcome. Missing/unknown reasons use conservative `interrupted`, never success. Parent interruption never changes independent child execution state.

When an equivalent terminal observation supplies a genuinely missing result and/or error field:

- update only the previously missing fields;
- set `notificationState = "pending"` even if it was `injected` or `acknowledged`;
- commit the changed current record so it receives a new fingerprint and becomes deliverable again.

Repeated observations that add no missing field do not change notification state or create a new presentation version. The full result/error remains in Core; the existing Board and status previews remain intentionally bounded.

## 11. Recovery and Host Boundaries

### 11.1 Restart

No migration rewrite is required. Restored `injected` outcomes are included by the new deliverable-outcome selection and therefore logically requeued on the next primary context. Restored `pending` outcomes behave as before. Restored `acknowledged` outcomes stay retired unless genuine backfill reopens them.

The existing startup reconciliation runs before notification and may settle active jobs or backfill terminal details through the same current-record rules.

### 11.2 Parent execution boundaries

Distinguish parent sessions from known child jobs through the Board's durable `hostTaskId`. Execution payloads are `{sessionID}`, `{sessionID, error}`, or `{sessionID, reason}`; they describe a whole busy period rather than one provider request.

For parent `session.execution.failed` or `.interrupted`, clear that parent's presented set. No `experimental.idle` follows those outcomes. Pending and injected current outcomes remain unacknowledged and are automatically included in the next primary capture. Do not change independent child execution state and do not immediately redeliver in the failed turn.

For parent `session.execution.succeeded`, do not acknowledge or alter notification state. The normal `experimental.idle` hook performs only the conditional heuristic acknowledgement in §9. Control-only success has no such acknowledgement opportunity.

### 11.3 Compaction and revert

Subscribe to the actual released event names:

- `session.compaction.ended` (`{sessionID, reason, ...}`): successful compaction; clear the parent's presented set and rebuild from current records at the next primary context. The compaction text/native record is not acknowledgement evidence.
- `session.compaction.failed` (`{sessionID, reason, error, ...}`): failed/interrupted compaction; preserve execution state and unresolved outcomes, and conservatively clear presented evidence without treating it as successful compaction or a child terminal event.
- `session.revert.staged` (`{sessionID, revert}`): files may be restored but messages are not truncated; clear presented evidence as a conservative hint without rewinding jobs.
- `session.revert.cleared` (`{sessionID}`): staged history truncation did not commit; clear any staged hint and preserve current execution state.
- `session.revert.committed` (`{sessionID, to}`): history was truncated; clear presented evidence and rebuild at the next primary context without rolling back running or terminal execution facts.

Already `acknowledged` current outcomes remain acknowledged after compaction/revert unless genuine backfill reopens them. This reduced profile stores no durable acknowledgement message anchor and does not attempt to reconstruct which retired outcome belonged to a reverted turn; exact revert-generation recovery remains outside its contract. Pending and injected outcomes remain deliverable regardless of event precision.

If an event is coalesced or ambiguous, clearing presentation evidence is always safe: it can cause a duplicate, never execution rollback. Because injected outcomes remain deliverable even without an event, notification recovery ultimately depends on the next primary context rather than on a fragile event payload or checkpoint. Subscription termination, overflow, restart, or suspected missed events likewise defers acknowledgement and relies on that rebuild.

No instruction-entry checkpoint, compaction epoch, delivery generation, or event-ID mapping is added.

### 11.4 Fork

Released `session.forked` carries `{sessionID, parentID, boundary}`, where `sessionID` is the new fork and `parentID` is the source. The separate `ctx.session.hook("fork")` receives the new fork's `{sessionID}`. Use those signals, with a first-primary `ctx.session.get()`/`Session.Info.fork` check when needed, to make fork handling repeatable even if one signal is missed.

Task ownership and presented sets remain scoped to the original parent. A fork inherits neither OmAgents acknowledgement nor a presented set. On the fork's first primary context, suppress scanning of copied historical native `<subagent>` notices, remove any copied OmAgents-owned Board part when no fork-scoped Board content exists, and establish an independent fork scope. Later native lifecycle/reconciliation remains execution evidence; copied text alone cannot backfill or acknowledge the source parent's Board.

Later jobs launched in the fork receive the fork's parent scope. A fork event alone does not reopen or retire the source parent's outcomes.

### 11.5 Unsupported or ambiguous host behavior

The implementation uses only the released context/event APIs needed for this reduced profile. It does not invent `lastSuccessfulPrimary`, typed capacity errors, or candidate event names. Where a lifecycle boundary is unavailable, the safe behavior is to defer acknowledgement and rebuild on the next primary context rather than infer success.

## 12. Documentation and Prior-Design Boundary

Add an addendum to the 2026-12-10 full candidate design stating that this reduced production profile supersedes only its rejection of a minimal intermediate **as the near-term default product decision**. It does not satisfy or activate the full candidate and does not prove released-host candidate compatibility.

The R2/cache gate remains applicable to any future Board-tail/cache-layout proposal. It is not a correctness gate for this unchanged front/in-place formatter and current-record recovery fix, and no new live R2 run is required.

During implementation, update in the same change:

- the relevant root, Core, and OpenCode guides with default current-record recovery and best-effort acknowledgement semantics;
- DSH documentation only to the extent its shared backfill behavior is described;
- all five README language versions with the same concise user-visible behavior and `parallel_status` authority;
- `CHANGELOG.md` under the appropriate unreleased/next-release section without inventing a version;
- documentation-contract tests that currently pin the old default wording while retaining guards against candidate rollout claims or switches.

No package version, tag, publication, Git commit/push, or GitHub Release is implied.

## 13. Verification

### 13.1 Core focused tests

Cover at least:

- deterministic fingerprints across object-key order and injection/acknowledgement bookkeeping;
- absent versus empty result/error fields and complete-value sensitivity;
- pending/injected deliverable selection with acknowledged exclusion and parent isolation;
- conditional presentation returning only matching live outcomes;
- old presentation/fingerprint unable to acknowledge a backfilled outcome;
- idle acknowledgement limited to the supplied presented set;
- genuine backfill reopening pending/injected/acknowledged legacy outcomes without execution regression;
- idempotent no-op backfill;
- restored injected outcomes becoming deliverable without schema migration;
- candidate protocol/state and downgrade fixtures remaining valid.

### 13.2 OpenCode V2 integration and regression tests

Use real Core storage with the V2 adapter to cover:

- crash/reopen after injected, followed by a later primary presentation;
- pending and injected outcomes retained across multiple primary steps until heuristic idle acknowledgement;
- the real `experimental.idle` session hook acknowledging only presented current fingerprints, with deprecated `session.idle` retained only as an idempotent compatibility fallback;
- `session.execution.succeeded`, failed/interrupted parent turns, and idle with no presented set performing no acknowledgement;
- child interruption reasons mapping to cancelled/interrupted/restart-reconciliation as specified, without parent/child confusion;
- backfill after acknowledgement producing a new notification;
- failed/interrupted parent turns deferring acknowledgement and redelivering only on a later primary context;
- exact compaction/revert event names clearing presentation evidence without execution rollback or fabricated success;
- forked contexts inheriting no Board ownership, copied-notice scan, backfill, or acknowledgement;
- concurrent capture/backfill races failing closed through fingerprint checks;
- file-backed flush failure preventing new injection/acknowledgement while preserving records and diagnostics;
- storeless fallback retaining best-effort presentation with a bounded non-durable diagnostic;
- non-primary request kinds leaving messages and Board/presentation state untouched, while released 2.5.1 uses its separate compaction/title/generate hooks;
- V1, DSH, and candidate compatibility suites;
- unchanged Board anchors, primary placement, wording, and bounded previews.

Update the existing restart test that requires the second pre-idle context to remove the Board: the new approved contract deliberately retains unacknowledged outcomes until idle.

### 13.3 Released-host composition

Exercise the production adapter on released OpenCode 2.5.1 with a local fake model transport and no external provider credential. Verify actual primary-only context-hook placement, primary multi-step retention, the `experimental.idle` session-hook boundary, execution success/failure/interruption ordering, exact compaction/revert/fork event mapping, restart, and another context hook removing or rewriting the owned part. Include child `shutdown` interruption and copied fork history. Assert that no test waits for the inactive candidate's nonexistent `lastSuccessfulPrimary` or the deprecated compatibility idle event.

The last case documents the reduced profile honestly: exact detection is not required, but the plugin must not claim that its own draft observation proves the mutation did not happen.

### 13.4 Repository gates

Run formatting/syntax checks, root and workspace tests, DSH build/tests because Core legacy backfill semantics are shared, aligned packing, offline packed-install verification, and browser verification because that shared backfill correction can alter the DSH notification surface. No live cache/provider experiment is part of this design.

## 14. Rollout and Rollback

The hardened legacy behavior is the default for all normal OpenCode V2 parents. There is no per-parent one-way activation and no candidate migration.

Rollback can revert the product change and reuse the same Board file. Any already persisted `pending`, `injected`, or `acknowledged` value remains readable by the previous package. Older packages lose the strengthened recovery semantics but do not encounter a new schema or one-way protocol state.

Publication remains a separate aligned four-package release decision requiring explicit user authorization and the normal complete release gate.

## 15. Builder Discretion

The builder may choose:

- exact Core helper names and immutable capture representation;
- how the existing presenter consumes captured current records without duplicating formatting;
- process-local presented-set data structures and concurrency mechanics that preserve the fingerprint rules;
- focused fixture organization and repeatable first-fork detection across the documented event, hook, and session-info signals;
- whether to keep the reduced-profile implementation in existing modules or add small host-neutral/adapter helpers.

These choices must not change the product contract, add persisted schema, broaden candidate activation, or weaken another host's established behavior.

## 16. Approval Gate

An independent fresh builder must review this document before it is presented for approval. Material questions must be resolved here first.

Product implementation remains stopped until the user explicitly approves this design document. After approval, the next step is the implementation plan, followed by test-driven implementation in an isolated clean workspace that excludes the existing cache-probe/research experiments.
