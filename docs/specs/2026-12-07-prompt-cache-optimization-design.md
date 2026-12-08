# Prompt Injection Correctness and OpenCode Cache Validation Design

Date: 2026-12-07

Status: Proposed for implementation planning. This document does not authorize product changes, provider spending, releases, or Git mutations.

## Purpose

Turn the completed prompt-injection and cache audit into three independently reversible changes:

1. Fix DSH recovered-outcome delivery at the real AgentLoop commit boundary.
2. Make OpenCode's Job Board an independent text part without changing the Superpowers bootstrap or the user's text.
3. Separately probe and measure OpenCode V2 prompt caching before deciding whether any cache-specific implementation is justified.

The first two changes are correctness fixes. Neither is allowed to claim a cache improvement. The third is a disposable experiment, not a commitment to manual cache hints, Board relocation, persistent snapshots, or provider-specific Core APIs.

## Audit Facts and Remaining Unknowns

### Established from source and focused tests

- OpenCode V1 runs the merged message transform in the order Superpowers bootstrap, then OmAgents Board. V2 registers Superpowers' `context` hook before the parallel engine's `context` hook.
- `injectBoardIntoParts()` currently prepends the Board to the first text part of the last user message. On a first turn this can produce `Board -> Superpowers bootstrap -> original text` in one part.
- Superpowers detects an existing bootstrap with `text.startsWith(BOOTSTRAP_MARKER)`. Prepending the Board to that same part defeats the guard when an already-transformed array is replayed, so a duplicate bootstrap is possible. This is a composition defect with direct source evidence; it is not yet claimed as a reproduced end-user failure in a released OpenCode process.
- DSH static instructions use `systemPrompt.section`; dynamic state uses a required `systemPrompt.context` contribution. DSH sends a complete structured runtime snapshot when the assembled sections change rather than appending only a small Board delta on every request.
- DSH's AgentLoop calls `systemPrompt.assemble()` during `preStep()`, then `systemPrompt.refreshContext()` before request construction. `RuntimeContextProjection.project()` creates candidates without committing them. The final candidate is committed with `session.append("user/message", ...)`.
- `buildDshStatePreservationContext()` currently calls `board.markInjected()` while rendering. A pending-only outcome can therefore be marked `injected` during `preStep()`, disappear from the refreshed Board text, and be replaced by a final snapshot that no longer contains the outcome.
- A committed DSH runtime snapshot is identifiable without parsing its reminder envelope: `message.source.kind === "runtime-context"`, `message.source.form === "snapshot"`, and `message.source.sections[]` contains the exact named contributions and text.
- Native DSH subagent settlement already delivers a result directly and marks its notification `injected`. Showing that outcome again through the generic recovered-pending Board would duplicate delivery.
- Core's Board presenter contains active jobs and pending outcomes, but no current time, elapsed ticking value, or snapshot revision. Codex generates static skills/configuration at installation time and has no per-turn OmAgents prompt hook.
- The existing focused Core and OpenCode recovery tests passed during the audit. Those tests do not prove cache behavior or cover the complete DSH AgentLoop admission path.

### Still unproven

- Whether the installed OpenCode session-hook schema preserves a part-level `cache: { type: "ephemeral", ttl? }` field all the way to `@opencode/ai` and the provider wire request.
- Whether a manual hint adds anything beyond OpenCode's automatic cache breakpoints for a real provider and workload.
- Whether moving a transient Board behind stable user content improves measured cache usage once later assistant/tool messages are appended.
- Whether any cache variant reduces total cost after cache-write premiums, or improves/does not materially regress TTFT.

No implementation may convert these unknowns into claims based only on equal string prefixes or passing unit tests.

## Goals

1. Guarantee that a recovered DSH outcome becomes `injected` only after its ID and details are present in the runtime snapshot committed to the owning parent session.
2. Preserve DSH parent isolation, direct native-settlement semantics, compaction recovery, independent health reporting, and `agent/turn-stopping` acknowledgement.
3. Guarantee that OpenCode Board injection never rewrites the Superpowers bootstrap or original user text, remains replay-safe, and emits at most one current Board block.
4. Add tests at the actual composition boundaries, not only isolated helper tests.
5. Measure real provider cache usage and cost for explicit OpenCode cache hypotheses, with a stop/discard path.
6. Keep every change set independently reviewable and revertible.

## Non-Goals

- No dynamic Board content in the static system prompt.
- No provider-specific `cache_control`, `prompt_cache`, TTL, or pricing logic in Core.
- No Codex per-turn cache work.
- No DSH prompt reordering or splitting of the fixed state-preservation note and Board solely for caching.
- No Deep Research or Hyperplan child-prompt rewrite in this round.
- No persistent historical Board snapshot implementation in the first three change sets.
- No expansion of OpenCode Board injection into V2 `compaction` or `generate` hooks.
- No new public cache configuration option unless a measured, approved follow-up requires one.
- No release, version bump, npm publication, or host dependency-range change.

## Change Set Boundaries

| Change                                 | Product scope                                                                                       | Required evidence                                                                            | May land independently?                                    |
| -------------------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| A. DSH notification commit correctness | `packages/dsh/src/host/prompt.ts`, `register-context.ts`, DSH tests and notification-semantics docs | Pure rendering plus real AgentLoop final-request/commit tests                                | Yes                                                        |
| B. OpenCode independent Board part     | `packages/opencode/src/parallel.js`, OpenCode composition/recovery tests and relevant internal docs | Full Superpowers + OmAgents hook composition, original-text fidelity, replay, V1/V2 recovery | Yes, after or before A                                     |
| C. OpenCode V2 cache experiment        | Disposable probe/replay harness; product code only in a later explicitly accepted candidate         | Wire-level field probe plus real usage/cost/latency measurements                             | No product candidate lands without passing the gates below |

A and B must not share a product-code diff. C must not be used to sneak prompt reordering into B. If C fails, A and B remain valid and C's product patch is discarded.

## Alternatives Considered

### DSH

**Chosen:** make rendering pure and observe the final committed runtime snapshot to advance notification state.

**Rejected:** continue marking during `preStep()`; the refreshed candidate can omit the outcome. Also rejected: keep an already directly delivered native outcome in the generic pending Board; that creates a second notification path. Turning off `refreshContext()` or changing DSH's runtime projection is host-layer surgery and is not available to this plugin.

### OpenCode structure

**Chosen:** manage a dedicated Board text part and never concatenate the Board into an existing text part.

**Rejected:** move the Board into system context (mixes transient state into the stable instruction layer and changes provider behavior), make Superpowers' guard more permissive (requires modifying a pinned dependency), or only reorder V1 hooks (does not fix V2 and still merges dynamic content into a host-owned part).

### Cache

**Chosen:** host probe first, then controlled A/B measurements, then a merge decision.

**Rejected:** add `cache` fields speculatively, equate matching prefixes with a provider hit, add provider-specific fields to Core, or introduce a persistent Board snapshot before a transient design is measured. A persistent snapshot has different history-token and supersession costs and requires a separate design if ever proposed.

## Change A: DSH Commit-Confirmed Notification Delivery

### A1. Pure rendering

`buildDshStatePreservationContext(board, parentSessionId)` remains the single text builder for the state-preservation note plus the parent-scoped Board, but it no longer calls `listPendingOutcomes()` for mutation or `markInjected()`.

It may read pending state only as part of the existing Board presenter. In particular:

- repeated `assemble()` calls with unchanged Board state return the same text and do not change Board revision or notification state;
- `refreshContext()` is also side-effect free;
- a rendering failure still returns `DSH_STATE_PRESERVATION_NOTE`, reports context health, and never marks an outcome;
- active-job rendering and pending-outcome wording stay unchanged.

This is deliberately not an OpenCode-style "rendered means injected" rule. DSH has a later authoritative commit seam and must use it.

### A2. Committed-snapshot observer

`registerDshContext()` registers a `session/event` listener with the same lifecycle and disposal ownership as its other registrations. The listener handles only `user/message` events satisfying all of these conditions:

1. the event's session is the owning parent session;
2. `event.data.source.kind === "runtime-context"`;
3. `event.data.source.form === "snapshot"`;
4. `source.sections` contains the section named `DSH_JOB_BOARD_CONTEXT_NAME` (`omagents:job-board-state`);
5. that section contains the OmAgents Board sentinel and at least one complete pending-outcome block for a currently pending outcome belonging to that parent.

DSH consumes Core's presenter directly, so its row identity is `- <alias> / <Core job.id> /`, not OpenCode's rewritten `hostTaskId` row. For each currently pending outcome, the observer must also verify the complete block: its exact row, `Objective`, and applicable `Result` and/or `Error` detail lines. Only jobs whose complete blocks are present are passed to `board.markInjected()`.

To avoid duplicating Core's result truncation and error formatting in the DSH adapter, derive each expected block from a fresh, pure `buildJobBoardContext(board, parentSessionId)` rendering at commit time. Locate the pending row by the exact Core `job.id`, take its following detail lines through the next pending row or pending-section terminator, and require that complete block in the committed section. A concurrent active-job change does not invalidate an otherwise identical pending block; changed or missing outcome details fail closed and leave the outcome `pending` for a later snapshot.

Arbitrary user text, a row without its details, a rendered `<system-reminder>` string, another producer's runtime section, another parent's session, and an uncommitted candidate cannot advance notification state. Matching is performed against the structured section text after the session append. It does not require adding new identifiers to model-visible content or changing `ContextSnapshotSection`. OpenCode retains its separate `hostTaskId` convention.

The listener is fail-contained: malformed events or a Board mutation failure are reported through DSH context health with a commit-specific diagnostic and do not reject the AgentLoop request. Listener disposal is repeat-safe through the existing context cleanup.

### A3. State machine after the change

```text
recovered terminal outcome
  pending
    |
    | one or more pure assemble/refresh calls: still pending
    |
    | final runtime snapshot containing the outcome is appended to parent Session
    v
  injected
    |
    | owning parent's native agent/turn-stopping
    v
  acknowledged
```

Direct native settlement remains `injected` immediately because it already has its own delivery path. The commit observer must not regress it to `pending` or require a second Board rendering. `agent/turn-stopping` continues to acknowledge that parent's injected outcomes; it does not acknowledge another parent's outcomes and is not a human read receipt.

A committed snapshot is the delivery boundary even if a later provider attempt fails. The snapshot remains in the durable parent session history and can participate in a later request. The plugin must not invent a provider-acknowledgement signal that DSH does not expose.

### A4. DSH tests

Existing tests that currently expect the first `assemble()` to mark an outcome must be rewritten to assert purity. Add the following coverage:

| Scenario                                                            | Required assertion                                                                                         |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Repeated assemble + refresh with pending outcome                    | Text still contains the outcome each time; notification remains `pending`; Board revision does not advance |
| Ordinary/non-runtime user message                                   | No notification transition                                                                                 |
| Runtime snapshot for another parent or without the OmAgents section | No notification transition                                                                                 |
| Committed matching snapshot whose Core ID differs from host task ID | The observer matches Core `job.id`; only complete outcome blocks actually present become `injected`        |
| Snapshot missing `Objective` or an applicable `Result`/`Error` line | The incomplete outcome remains `pending`                                                                   |
| Snapshot with active jobs but no pending outcome                    | No notification mutation                                                                                   |
| Turn-stopping                                                       | Only that parent's injected outcomes become `acknowledged`                                                 |
| Native direct settlement                                            | Existing direct `injected` behavior and no duplicate generic Board outcome remain unchanged                |
| Disposal/repeated cleanup                                           | No late commit observer mutation or duplicate listener                                                     |

Add a real `@deepseek-ai/dsh-agent-loop` boundary test using the pinned DSH 0.2.2-rc.5 line, in-memory/session services, and a local fake LLM stream. It must not call an external model and must not replace the existing real Loader smoke tests with direct `apply()` calls.

The AgentLoop regression must reproduce the former pending-only sequence:

1. seed a recovered pending outcome before the parent request;
2. allow `preStep()` and `refreshContext()` both to run;
3. capture the actual final request passed to the fake LLM stream;
4. assert that the latest committed runtime snapshot contains the recovered outcome;
5. record notification state at stream entry, after session commit but before turn-stopping, and assert `injected`;
6. finish the turn and assert parent-scoped acknowledgement;
7. run another turn and inspect the latest structured snapshot, rather than naively searching all retained history, to prove there is no new pending-outcome delivery.

If importing AgentLoop directly in the test requires a new dev-only declaration, add the exact aligned `0.2.2-rc.5` devDependency and update the lockfile; do not broaden `engines.dsh` or change runtime dependency pins.

## Change B: OpenCode Independent Board Part

### B1. Part ownership and placement

Refactor `injectBoardIntoParts()` so a new Board is inserted as its own text part at the front of the last user message's part list. This retains the existing semantic placement for the correctness change while ensuring the next part still starts with the untouched bootstrap or original text.

For a V1 message with an existing text part, follow the already-used Superpowers construction pattern for host-compatible part metadata (`{ ...referencePart, type: "text", text: block }`) without modifying the reference part. With no usable text-part reference, use the adapter's existing minimal `{ type: "text", text: block }` fallback. V2 requires the text part itself and must not receive provider cache metadata in this change.

The injector owns only a confidently recognized Board block:

- a standalone Board part is updated in place when Board content changes and removed when the Board becomes empty;
- a legacy embedded Board is extracted with the existing marked/markerless parsing rules, the surrounding bootstrap/user text is retained, and the current Board is written to one standalone part;
- malformed or ambiguous sentinel text fails closed without deleting user content or marking new outcomes;
- replaying the same message array produces one Board part, one bootstrap at most, and byte-identical original text;
- non-Board text parts and non-text parts are never rewritten.

Notification IDs are computed from the final owned Board part, not from arbitrary text elsewhere in the user message. Existing pending-to-injected and idle-to-acknowledged timing remains unchanged for OpenCode.

### B2. Hook scope and ordering

Keep V1's merged transform order (Superpowers, then Board) and V2's registration order. Do not modify the pinned Superpowers package.

The parallel engine continues to register its Board logic only for V1 `experimental.chat.messages.transform` and V2 `context`. V2 `compaction` keeps the OmAgents state-preservation note; `compaction` and `generate` retain the upstream Superpowers bootstrap behavior, but do not gain Board injection.

Tests must dispatch every listener registered for a hook in registration order. Selecting only the last `context` listener is not a valid composition test because it skips Superpowers.

### B3. OpenCode tests

Add or update tests at both the parallel adapter and full plugin composition levels:

| Scenario                                                           | Required assertion                                                                                                        |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| V1 first user with bootstrap + pending Board                       | Board is standalone; bootstrap still starts with its marker; original text is byte-identical                              |
| V2 normal `context`, all hooks in order                            | Same part independence and exactly one system parallel prompt                                                             |
| Re-run the same transformed V1/V2 event                            | No duplicate bootstrap or Board; no further rewrite of original text                                                      |
| Existing standalone Board + changed outcome                        | Only the Board part changes                                                                                               |
| Legacy embedded Board with end marker                              | Surrounding text survives and current Board becomes standalone                                                            |
| Legacy markerless Board forms supported today                      | Surrounding text survives; no duplicate sentinel                                                                          |
| Empty Board on replay                                              | Owned Board part is removed; other parts remain unchanged                                                                 |
| User text that merely mentions the marker or has a malformed block | No destructive deletion or false notification transition                                                                  |
| V2 `compaction` and `generate`, all hooks                          | Superpowers bootstrap parity is retained; compaction note remains idempotent; no new Board scope is introduced            |
| Recovery, duplicate completion, pending restart, result backfill   | Existing behavior passes with assertions based on finding the Board part rather than assuming `content[0]` is merged text |

Where current tests derive a new user message by stripping the Board from `content[0].text`, update the fixture to remove only the owned Board part. Tests must continue to verify the original user instruction survives.

## Change C: OpenCode V2 Cache Probe and Experiment

### C1. No product assumption

OpenCode's captured AI documentation says automatic caching is enabled by default, with automatic breakpoints for tools/system/messages, and that inline `{ type: "ephemeral", ttl? }` hints are supported by `@opencode/ai`. That documentation does not prove the OpenCode session-hook transport preserves an unknown plugin-supplied field. C must test that exact path first.

The experiment uses synthetic prompts and an isolated configuration/home. It must not read real user sessions, print credentials, or send repository/user content to a provider. Live provider calls and their budget require explicit authorization at execution time.

C is V2-only. Its candidate uses V2 `session.hook` and Code Mode-era request shapes; no V1 cache behavior or `experimental.chat.messages.transform` cache field is inferred from it. A future V1 candidate would require a separate V1 host-path probe and measurement, and is outside this design.

### C2. Gate 1: installed-host and wire probe

Record the actual `opencode --version` and the exact installed AI package version. Use a small disposable plugin and a local Anthropic-compatible loopback endpoint to capture the request without a live model:

1. register the same relevant session hook (`context`, then `compaction`/`generate` if those shapes are probed);
2. add a uniquely marked text part carrying `cache: { type: "ephemeral" }`;
3. capture the post-hook model input and local HTTP wire body;
4. verify the marked part's position, text integrity, and whether a corresponding provider `cache_control` marker is emitted;
5. repeat once to detect duplicate parts and confirm which hook/request shapes preserve the field.

A direct call to `@opencode/ai` is useful as a control, but is not a substitute for this full host-path probe.

Outcomes:

- **Hint preserved and translated:** manual-hint candidates may proceed to measurement.
- **Hint stripped or ignored by the host path:** stop the manual-hint branch. Do not add Core provider overlays or patch OpenCode.
- **Wire translation works but usage is unavailable later:** the probe is evidence of field transport only, never evidence of a cache hit or a mergeable optimization.

Keep request/response fixtures synthetic and redacted. Any reusable probe harness is test-only; no runtime dependency is added for it.

### C3. Gate 2: fixed request sequences and variants

Capture deterministic request sequences from the real V2 composition path. Replay the same semantic sequence against one explicitly authorized provider/model at a time. Fix the model, provider route, tool definitions and order, stable prompt payload, Board rows, message boundaries, request count, and output controls. The stable prefix must exceed that model's documented cacheable minimum; do not infer a hit below it.

Every measured variant must pass through the exact installed `@opencode/ai` request path after the V2 session hooks, so the control retains the host's real automatic marker placement. An equivalent alternative is to replay provider wire bodies emitted by that exact host/AI path separately for each variant, preserving the translated automatic or manual markers. Never POST hook-level message JSON directly: that bypasses the AI translation being measured. Record the final model-input order and translated wire structure for every arm.

Compare these variants separately:

| Variant           | Board placement                                  | Cache policy                                                                                     |
| ----------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| A: control        | Standalone Board at the front, as in Change B    | Existing host `auto` behavior; no plugin hint                                                    |
| B: transient tail | Standalone Board after the existing stable parts | Existing host `auto` behavior; no plugin hint                                                    |
| C: tail + hint    | Same as B                                        | One manual hint on the last stable text part immediately before the Board, only if Gate 1 passes |

A front-Board-plus-hint variant is not a primary candidate: changing content before a prefix breakpoint cannot be repaired by placing that breakpoint later. Do not change TTL in the initial experiment. OpenAI/Gemini-style implicit caching and Anthropic-style explicit markers must be reported separately; a result from one protocol is not generalized to another.

Measure at least these sequences:

1. **No-Board control:** an ordinary stable multi-step request, checking that a candidate does not regress normal traffic.
2. **Board update:** the stable prefix remains fixed while the Board gains/changes a pending outcome.
3. **Board removal/acknowledgement:** the next request no longer renders the pending outcome.
4. **Tool-loop append:** assistant/tool messages are appended after the prior request, exposing whether a transient tail breakpoint is actually reusable.
5. **Fresh parent turn:** a new user message follows prior history, checking both prefix reuse and Board disappearance from older transient arrays.

Prefer deterministic replay of captured request envelopes over asking a live model to recreate a tool loop, so model output variability cannot change the measured input.

### C4. Sampling and metrics

Use at least five paired fresh runs per arm for the primary Board-update and tool-loop sequences, interleaved rather than warming one arm and then the other. Pair arms by payload template and execution order. Every arm run gets its own unique synthetic run identifier in a dedicated slot at the beginning of the first stable text part, before the bootstrap and every candidate message breakpoint; shared tool/system prefixes before that slot are not counted as evidence for the candidate. This prevents one arm from warming the relevant prefix of another.

The run-ID slot has a fixed width and token-safe alphabet, but string width alone is not considered sufficient. Use the provider/model tokenizer where available to verify equal stable-prefix token counts and that normalized token sequences differ only in the run-ID slot. If that tokenizer is unavailable, require a calibration request to report equal input-token counts across compared arms; otherwise the pair is invalid. Warm-up requests are labeled separately from measured requests.

Record per request:

- provider, exact model, route/protocol, host/AI versions, variant, sequence, run and attempt;
- total input/output tokens;
- normalized cache-read and cache-write tokens where available;
- native usage fields: OpenAI `cached_tokens`; Anthropic `cache_read_input_tokens` and `cache_creation_input_tokens`; DeepSeek `prompt_cache_hit_tokens` and `prompt_cache_miss_tokens`; preserve equivalent provider fields rather than renaming away information;
- uncached input tokens using the provider's accounting semantics;
- TTFT and total request latency;
- cache-write count/TTL where exposed;
- estimated cost using the provider's current input, cached-read, cache-write and output prices, with the pricing source/date recorded;
- raw request-content hashes plus normalized structural comparisons that replace the declared run-ID slot with a placeholder and otherwise permit only the intended Board placement/content and cache-field differences.

Aggregate before applying thresholds. For each arm, sequence, and run, sum uncached input tokens and cost over the fixed set of measured requests, excluding warm-ups; never pool individual requests across a sequence. Compute TTFT as the median of the measured requests within that run. Apply medians and paired-direction comparisons to those per-run uncached-token totals, cost totals, and per-run TTFT medians. Also retain whole-run cost including warm-up cache writes as a separate guard against hiding setup cost.

Store local raw experiment output only beneath ignored `.omagents/cache-experiments/`, with synthetic content and no authorization headers. A missing usage field is reported as missing, never converted to a zero-valued hit.

### C5. Merge and stop criteria

A product candidate is eligible for a separate implementation change only when all of the following hold on the primary invalidation sequences:

1. The provider reports real cache reads attributable to the intended stable prefix, not merely equal prefix strings or emitted markers.
2. Against Variant A, the candidate reduces the median per-run uncached-input total for each primary sequence by at least 20%, with the direction of improvement present in at least four of five paired runs.
3. Using recorded provider pricing, the median per-run measured-sequence cost falls by at least 10% after measured cache-write charges, and median whole-run cost including warm-ups does not increase; a usage-only improvement is not sufficient.
4. The median of per-run TTFT medians does not regress by more than 10%, and no correctness, request-shape, Board-delivery, or bootstrap-fidelity regression appears.
5. Applying the same per-run aggregation, the no-Board control does not incur a material cost or latency regression.

If the sample is too noisy, collect one additional five-pair confirmation batch once, within the authorized budget. Do not keep sampling until a desired result appears.

Stop and discard the cache product patch when:

- Gate 1 fails for the manual-hint candidate;
- provider usage cannot substantiate the claimed hit;
- the thresholds are not met;
- the benefit occurs only in an artificial first request but disappears after assistant/tool append;
- cache writes erase the cost benefit;
- the candidate changes notification semantics or damages prompt fidelity.

Failure of C does not roll back A or B. It also does not trigger a persistent Board snapshot automatically. Such a snapshot would require a new design covering retained-history token cost, compaction/supersession, and stale outcome presentation.

### C6. If an experiment passes

Present the actual measurements and minimal diff for approval before merging. A passing tail-only result does not justify a manual hint; a passing hint on one provider does not justify provider-specific Core behavior. Add focused regression tests for the selected mechanism, update user/internal documentation only to describe behavior actually shipped, and run the normal full OpenCode/Core/packed gates. The experiment flag or local patch itself is not a supported public feature.

## Core, Codex, and Delegated-Task Prompts

No product change is planned for these areas:

- **Core:** retain host-neutral presenters and notification state machine. Commit-observation plumbing belongs in the DSH adapter; OpenCode part construction belongs in the OpenCode adapter.
- **Codex:** installation-time skill/config generation and SessionStart environment setup do not create a per-turn OmAgents prompt segment to optimize.
- **DSH prompt order:** leave static sections and the combined runtime note/Board contribution in their current order. The correctness fix is sufficient.
- **Deep Research/Hyperplan:** leave child-prompt ordering unchanged. Any hypothetical reuse is across distinct child sessions, parallel first waves can be cold simultaneously, and no cross-session provider-cache evidence has been collected.

## Documentation Impact

Change A updates the places that currently define `injected` as merely "rendered":

- `packages/dsh/README.md`;
- `packages/dsh/docs/job-board.md`;
- the DSH notification paragraph in root `AGENTS.md`;
- the corresponding rule in `packages/dsh/AGENTS.md`.

The wording must say "present in the runtime snapshot committed to the owning parent session," while retaining direct native-settlement and turn-stopping semantics.

Change B updates relevant internal OpenCode architecture notes if they describe concatenated injection. No skill count, installation command, host compatibility range, or user workflow changes. The root five-language README set is therefore not expected to require edits; if implementation exposes a new user-facing behavior or option, all five language versions must be synchronized in that same change.

Each landed correctness change adds its own `CHANGELOG.md` entry without inventing a version number. A discarded experiment needs no changelog. A merged cache candidate documents only measured, shipped behavior and must not promise a provider-wide hit rate.

## Verification and Rollback

### Change A focused/full gates

```sh
npm run typecheck --workspace @omagents/omagents-dsh
npm run build --workspace @omagents/omagents-dsh && npm test --workspace @omagents/omagents-dsh
node --test tests/documentation.test.js
npm test
npm run pack:all
npm run test:packed
npm run test:browser
```

The browser gate remains local/model-key-free and checks that Host/Board/Web behavior was not disturbed.

### Change B focused/full gates

```sh
node --check packages/opencode/src/index.js
node --check packages/opencode/src/parallel.js
node --test tests/plugin.test.js tests/plugin-v2.test.js tests/opencode-cli.test.js tests/opencode-recovery.test.js
node --test tests/documentation.test.js
npm test
npm run pack:all
npm run test:packed
```

### Rollback isolation

- Reverting A restores DSH rendering/notification files and their tests/docs without touching OpenCode.
- Reverting B restores OpenCode part injection without touching DSH or Core.
- C is discarded or reverted independently; neither correctness fix depends on a cache field or experimental script.

No rollback may delete the user's existing untracked review documents or any durable Board/store file.

## Acceptance for Moving to an Implementation Plan

Before product implementation, this design receives an independent builder check for API feasibility, test realism, scope separation, and missing failure cases. After the resulting design revisions, the user approves the design. Only then does `writing-plans` produce the task-by-task plan with exact files, failing-test-first steps, commands, independent acceptance criteria, and stop points.

The implementation plan must preserve the central rule: **fix DSH delivery and OpenCode composition because they are correct; adopt cache machinery only after measured provider evidence justifies it.**
