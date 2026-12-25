---
name: refactor
description: "Use for behavior-preserving structural changes with typed findings, risk-aware approval, and fail-closed verification. Not for deleting unreachable code (remove-deadcode), cleaning generated-code quality issues (remove-ai-slops), or read-only audits (tech-debt-audit)."
---

# Refactor

Use this mode only for structural changes whose observable behavior, public contracts, and side effects stay unchanged. Bug fixes and features are not refactors. Use `remove-deadcode` for reachability-proven deletion, `remove-ai-slops` for evidence-backed generated-code cleanup, and `tech-debt-audit` for read-only assessment.

## Lifecycle

1. **Inspect.** Scope the target, read callers and existing diffs, and identify the project's declared checks. Preserve all pre-existing user work; never reset or overwrite it. Use a `tech-debt-audit` finding as input only after rechecking its evidence for this target.
2. **Type the findings and exact run.** Write versioned `findings.json` with `schemaVersion: 1`, `kind: "code-maintenance-findings"`, `mode: "refactor"`, and `findings`. Each finding needs `id`, `type`, `path`, `summary`, non-empty `evidence` (`type`, `detail`, `supportsFinding`), `action` (`type`, `description`), `changeClass`, and `risk`. Risk contains `level`, `behavior`, `publicApi`, `dynamicReferences`, `entryPoint`, and `externalWrite`; the last four use `yes`, `no`, or `unknown`.

   Retain the ordered mutation and check specifications in that source document as `executionCommands` and `commands`. Each execution is `{findingId, name, argv}` and each check is `{name, argv}`; every `argv` is an exact string array. The runner does not generate a patch, choose a source edit, discover a substitute check, or interpret a shell string. For an intentionally unchanged batch, use no executions and declare `noOp: true` in the source document.
3. **Plan and approve.** Validate and build the deterministic plan:

   ```bash
   node "<omagents-core>/skills/_shared/scripts/code_maintenance_runner.js" validate .omagents/code-maintenance/findings.json
   node "<omagents-core>/skills/_shared/scripts/code_maintenance_runner.js" plan .omagents/code-maintenance/findings.json .omagents/code-maintenance/plan.json
   ```

   `ready` deterministic edits can be applied. Review the exact diff and call sites for `review-required` model proposals. Obtain explicit user approval before adding `--approve <finding-id>` for risky local changes. Approval and review fields are declarative labels unless independently anchored elsewhere; the runner does not authenticate a human decision. `may-change` or `unknown` behavior is `manual-only`, not a refactor. Approved external writes are also `manual-only` and need separate external evidence; they cannot become verified project-scoped results.
4. **Run and record in one trusted operation.** Prepare one coherent change or a small independent batch, inspect its diff, then execute the retained plan:

   ```bash
   node "<omagents-core>/skills/_shared/scripts/code_maintenance_runner.js" run-and-record .omagents/code-maintenance/plan.json .omagents/code-maintenance/verification-<batch>-<attempt>.json .omagents/code-maintenance/result-<batch>-<attempt>.json
   ```

   This operation rebuilds and validates the plan before execution, rejects fabricated or reordered commands, preallocates every unique log destination, runs the exact ordered execution/check argv with `shell:false`, and re-snapshots final disk state immediately before recording. Use a new destination per attempt; reports, logs, and results are no-clobber. The trusted CLI has no `--execute`, `--argv`, `--artifact`, `--executed`, or `--no-op` override. `record-result` remains offline JSON intake only: a schema-valid hand-written or previously generated report is `self-reported`, never `verified`.

   Mandatory observation covers the project root plus every executed finding target; callers cannot reduce it. Only `.git`, `node_modules`, and the operation's exact predetermined evidence files are ignored. Per-finding target changes, final bytes, symlink targets, and supported file identity/inode/link-count records are revalidated. No-op executions, unexpected root changes, unreported hardlink/symlink changes, and unapproved external targets fail. Checks must not manufacture source diffs.

   After every leader close, the runner inspects and settles its spawned process tree before snapshots. Surviving descendants fail the command and receive bounded graceful then forced cleanup; failure to meet the settlement deadline fails closed. This version cannot produce verified results on Windows: every executed command fails closed because reliable post-leader tree-lifetime proof is unavailable. Do not commit automatically, mix in feature work, or revert unrelated hunks.
5. **Report evidence and residual limits.** Summarize changed contracts (which must be none), checks actually run, log/result paths, and remaining review items. Passing observed checks are not semantic behavior-preservation proof, and lint alone is not a behavioral check. Without OS confinement, hashes and diffs cover observed artifacts only, not proof of every side effect, escaped process, external hardlink alias, network request, or remote mutation. Add focused behavioral or characterization checks when existing tests do not exercise the changed contract. On failure, preserve evidence and restore only hunks owned by this operation after inspecting the diff.

## Durable campaigns only when large

A small edit or a few targets must not initialize `loop_engine`. Only when `plan.campaign.required` is true, create one queue task per coherent independent batch and bind the queue to the exact plan:

```bash
loop_engine.py ensure refactor '<one task per actionable batch>' --plan .omagents/code-maintenance/plan.json --max-attempts <reviewed-attempt-budget> --max-tasks <reviewed-task-budget>
```

`ensure` is a no-op for the same plan and task definitions, preserves additional superseding tasks, and rejects a different plan without mutation. `init` only creates a new queue; `reset` is required before intentionally starting a different campaign with the same key.

Use one coordinator for `next`: it reads but never claims a row and is not a parallel lease. Serialize every mutation `run-and-record` per project root because each trusted run observes the whole root. Parallelize only independent read-only analysis through explicit disjoint task-ID partitions. Use one trusted run per batch rather than the full suite once per candidate.

Classify every failure instead of blindly requeuing it:

```bash
loop_engine.py fail refactor <task-id> --failure '{"kind":"transient","message":"<error>","key":"<check>:<exit-code>:<finalArtifactsSha256>","evidence":"<result-json>"}'
```

Only `transient` can requeue. A repeated identical nonempty `key` blocks early as no-progress; derive it from stable failure and scoped artifact fields, never timestamps or unique log paths. A retry requires a new hypothesis or new evidence. Cancellation and interruption remain terminal until a revised batch is explicitly approved. Preserve the bounded failure history and result evidence.

Complete only through the trusted result:

```bash
loop_engine.py complete refactor <task-id> --evidence <result-json>
```

Evidence completion requires the queue's exact plan, matching result bytes, `status: "verified"`, and `trust.execution: "same-operation"`. A failed or self-reported result cannot complete a row. A revised blocked batch gets a new `task_id` with `supersedes`, never a reset of its history. If the queue reaches its budget, stop for user review before raising the limit with `budget ... --reason '<review>'`; the reason records the decision but does not authenticate a human approval.

A blocked batch does not cancel completed independent batches, but dependent work stops and the campaign remains partial. Before the final report, use `status --json`: `next = null` is not success, an empty queue is not complete, and a successful campaign requires `allRowsVerified: true` rather than merely `noPending: true`.
