# Parallel Guidance and Durable Loop Optimization

## Intent

Improve parallel delegation decisions and durable campaign execution using the locally installed Antigravity resources as references, without copying its UI, message-board, or arbitrary-Python workflow runtime.

References inspected:

- `~/.gemini/antigravity-cli/builtin/skills/native_swarm_sizing/SKILL.md`
- `~/.gemini/antigravity-cli/builtin/skills/native_swarm_coordination/SKILL.md`
- `~/.gemini/antigravity-cli/builtin/skills/run-workflow/SKILL.md`
- `~/.gemini/antigravity-cli/builtin/skills/swarm_monitor/SKILL.md`

The useful ideas are ready-work sizing, complete owner briefs, avoidance of redundant scouting, risk-based verification, explicit budgets, typed outcomes, and deliberate continuation. Antigravity's fixed worker/verifier ratios, mandatory delegation, cancel-all fan-out, board mentions, and free-form workflow scripts are not adopted.

## Architecture decision

Three approaches were considered:

1. Add isolated prose and retry flags to the existing implementation. This has a small diff but leaves ambiguous initialization, status, evidence, and failure semantics.
2. Port a general scripted workflow engine. This duplicates host orchestration and Deep Research leases while adding a large security and migration surface.
3. **Chosen:** keep explicit ownership boundaries and complete the existing contracts:
   - Core host policy owns parallel sizing, briefing, verification, and host-lifecycle guidance.
   - The durable Loop Engine owns plan identity, resume, budgets, retry evidence, and completion evidence.
   - Native host Job Boards own actual parallel execution and lifecycle.
   - Deep Research keeps its separate run-scoped dispatch leases and research-specific evidence and budgets.

This is the simplest coherent architecture. It does not add a second scheduler, a generic DAG, token accounting that the queue cannot observe, or a parallel claim protocol that `next` cannot enforce.

A parallel-design principle was added to `AGENTS.md`: optimize for the simplest reliable and elegant correct architecture rather than the smallest diff, with explicit semantics migration when behavior changes.

## Parallel guidance changes

The resident Core policy now has these invariants:

- Fan out only useful, ready, genuinely independent problem domains, not files mechanically. Zero, one, or two lanes can be correct.
- Tightly coupled or unresolved shared-interface work stays together or inline. Parallel writes require non-conflicting file, build, and VCS scopes.
- Each author investigates its own scope. A separate scouting lane is used only when its findings are needed to choose the split; research requested as the deliverable is not redundant scouting.
- Tiny same-shape edits are batched. Warm-context inline work is allowed without bypassing a selected workflow's review gates.
- Every lane brief includes its goal, owned scope and exclusions, absolute paths, non-obvious context, acceptance and dependent checks, and expected output or report path. Large context moves through handoff files rather than accumulated history.
- Ad-hoc verification uses author-scoped checks plus coordinator integration checks. A read-only cross-lane verifier is risk-justified, not a fixed ratio; SDD task and final reviews remain mandatory.
- Pi children inherit the caller's model and thinking level and expose no per-lane model selection. Follow-up uses a new one-shot child with prior results and exact feedback.
- Pi joins happen at dependency or synthesis barriers. A wait timeout triggers `parallel_status` before another wait or cancellation; aborting a wait does not cancel children.

The sizing, scouting, inline-work, brief, and verification rules are shared constants consumed by both `section` and `declaration` renderers, so Codex receives the same decision contract instead of a reduced parallel policy.

The host-policy fixture changes are intentional rendered-contract updates, not test weakening. Prompt placement and cache invariants are unchanged: Pi still appends the policy once through its system-prompt marker, and Board notes remain request-tail content.

The pinned Superpowers bodies under `node_modules/superpowers` were not edited.

## Durable loop semantics migration

### Initialization and resume

- **Changed:** `init` now refuses to overwrite any existing queue. Previously, a valid repeated `init` silently reset attempts, results, and timestamps.
- `ensure` creates or resumes a queue. Identical plan and task definitions are a no-op; a different plan or definition fails without mutation. Additional superseding rows are retained.
- `ensure --plan <plan-json>` reads the plan inside the project, requires `kind: "code-maintenance-plan"` and a matching `mode`, and stores its normalized path and raw-byte SHA-256. Callers do not compute hashes manually.
- `reset` is the explicit boundary for starting a different campaign with the same skill key.

### Failure and retry

- Legacy string `fail` retains three total failures with two requeues.
- Structured `fail --failure` accepts only `kind`, `message`, `key`, and `evidence`.
- `transient` is the only kind eligible for requeue. `permanent`, `interrupted`, and `cancelled` block immediately.
- A second consecutive identical nonempty failure key blocks early as `repeated-failure`. The key must represent stable failure and scoped progress evidence, not timestamps or unique log paths.
- Structured attempts retain bounded `failure_history` and optional normalized result evidence. New fields are emitted only for structured calls, so legacy row shapes remain unchanged.

### Budgets

- `ensure` accepts optional `maxAttempts` and `maxTasks`.
- Attempt usage is cumulative across original and superseding rows. Revised blocked work gets a new `task_id` with `supersedes`; attempts are not reset.
- Attempt exhaustion produces `BUDGET_EXHAUSTED` on new selection, never a success-like `null`; `maxTasks` only rejects later additions. Completed rows remain intact and pending rows remain resumable.
- `budget ... --reason` is used only after user review and records bounded history. The reason is declarative evidence of the decision, not authentication of a human approval. The command cannot reduce limits or go below current usage.
- Token/agent accounting remains outside the queue, which cannot observe model usage. Command timeouts remain in the trusted runner.

### Evidence and status

- Legacy free-form `complete` remains supported for compatibility.
- `complete --evidence` requires a plan-bound queue, matching plan identity, matching result bytes, `status: "verified"`, `verified: true`, and `trust.execution: "same-operation"`. It is idempotent only for identical evidence.
- Wrong-plan, changed-byte, failed, self-reported, offline-intake, malformed, outside-project, and oversized evidence fail closed without queue mutation. Evidence is a verified record reference, not independent proof beyond the trusted runner's boundary.
- `status --json` separates `noPending`, `allRowsCompleted`, and `allRowsVerified`. An empty queue, blocked rows, or `next = null` is not campaign success.
- `next` remains a read, not a concurrent claim. Mutation batches remain serialized per project root; independent read-only analysis uses explicit disjoint task-ID partitions.

## Verification and changed tests

- `packages/core/test/tool-policy.test.js` adds the parallel sizing, briefing, verification, Pi model-inheritance, one-shot follow-up, and join-timeout contract. Its rendered fixture is updated for the intentional wording changes.
- `tests/loop_engine.test.js` adds behavior coverage for safe resume, init overwrite refusal, structured failures, repeated failure keys, budgets, JSON status, verified evidence, invalid evidence, malformed state, and the non-claim `next` contract. Existing legacy tests remain unchanged in meaning.
- `tests/skills.test.js` recognizes the new `ensure` and `budget` packaged commands.
- `tests/deep_research_redesign_test.py`'s `prepare_completed_run()` fixture now explicitly resets its queue before repeated fresh-campaign setup. This is the only Deep Research test adjustment: the production `init_loop_engine()` path and its queue/lease contracts remain unchanged, while the fixture no longer depends on the removed implicit-overwrite behavior.
- The three code-maintenance skills, root `AGENTS.md`, the Pi guide, and all five READMEs carry the new user-facing contract.

No controlled model-quality percentage is claimed from the baseline comparison. Behavioral improvement claims require fresh-session scenario traces with the active policy hash; deterministic tests establish the implementation contract, not model compliance.

## Non-goals

- No generic Python workflow runner, dependency DAG, shared message board, worker graph, or cancel-all fan-out.
- No generic parallel lease until a real parallel queue consumer requires one.
- No edits to Antigravity files or pinned Superpowers bodies.
- No migration or reinterpretation of Deep Research queues, leases, evidence, budgets, or requeue behavior.
