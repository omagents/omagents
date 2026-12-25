---
name: remove-ai-slops
description: "Use when cleaning evidence-backed redundancy or low-quality generated code without changing intended behavior or deleting user work on authorship alone. Not for reachability-based deletion (remove-deadcode), general restructuring (refactor), or read-only audits (tech-debt-audit)."
---

# Remove AI Slops

Remove concrete defects or redundancy, not merely code that looks AI-generated. Authorship, style dislike, or a declaration-only heuristic is never sufficient evidence. Preserve copyright/license headers, comments explaining why, domain terminology, and every pre-existing user change. Use `remove-deadcode` for reachability-proven deletion, `refactor` for general restructuring, and `tech-debt-audit` for read-only assessment.

## Cleanup classes

| `changeClass` | Appropriate findings | Execution boundary |
|---|---|---|
| `deterministic-autofix` | Parser/linter-proven unused imports or exact mechanical formatting with a known fix | May be `ready` only with low, preserved, local risk |
| `model-proposed` | Redundant narration, misleading names, needless wrappers, or error-handling simplification | Always inspect semantics and diff; never auto-apply |
| `manual-only` | Public API changes, dynamic behavior, uncertain types, or anything not proven behavior-preserving | Do not edit through this mode |

## Lifecycle

1. **Inspect.** Read the whole affected unit and its callers. Find a concrete pattern and its observable effect; do not queue files just because they were generated recently.
2. **Type findings and the exact run.** Use the versioned envelope `schemaVersion: 1`, `kind: "code-maintenance-findings"`, `mode: "remove-ai-slops"`. Every finding has `id`, `type`, `path`, `summary`, non-empty typed `evidence`, `action`, `changeClass`, and the complete `risk` object. Evidence containing only `ai-generated`, `authorship`, or `model-origin` is rejected. Put ordered `{findingId, name, argv}` mutations in `executionCommands` and ordered `{name, argv}` checks in `commands`; these exact arrays become part of the rebuilt plan. An intentional no-op has no executions and source-level `noOp: true`.
3. **Plan and approve.**

   ```bash
   node "<omagents-core>/skills/_shared/scripts/code_maintenance_runner.js" validate .omagents/code-maintenance/findings.json
   node "<omagents-core>/skills/_shared/scripts/code_maintenance_runner.js" plan .omagents/code-maintenance/findings.json .omagents/code-maintenance/plan.json
   ```

   Only safe deterministic findings become auto-executable. Review `model-proposed` edits before applying them. Risky local removals require explicit user approval before rerunning `plan` with `--approve <finding-id>`; approval still does not make them automatic. Approval/review declarations are not independently authenticated by the runner. Behavior risk is manual-only. Approved external writes are manual-only too and require separate external evidence, never a verified project-scoped result.
4. **Execute minimally and record in the same operation.** Prepare exact argv for only supported hunks and bind every execution to its finding ID. Do not rename public APIs, remove defensive checks, inline abstractions, or delete comments based on taste. Keep a small independent batch coherent and review its diff; the runner never generates source edits.

   ```bash
   node "<omagents-core>/skills/_shared/scripts/code_maintenance_runner.js" run-and-record .omagents/code-maintenance/plan.json .omagents/code-maintenance/verification-<batch>-<attempt>.json .omagents/code-maintenance/result-<batch>-<attempt>.json
   ```

   `run-and-record` rebuilds the plan before running, rejects fabricated/reordered commands, preallocates all unique logs, executes the exact plan order with `shell:false`, and re-snapshots final disk state immediately before recording. Use a new no-clobber destination per attempt. The trusted CLI does not accept replacement commands, executed IDs, no-op claims, or reduced artifact scopes. `record-result` is only schema-checked offline intake and returns `self-reported` at best, never `verified`.

   Root-wide and per-finding target coverage is mandatory. The only ignores are `.git`, `node_modules`, and exact predetermined evidence files. Final bytes, symlink targets, supported identity/inode/link-count data, and unexpected root changes are checked. No-op executions, unreported alias mutations, and unapproved external targets fail. Every leader close triggers bounded descendant inspection and graceful/forced cleanup before snapshots; deadline failure is non-success, and This version cannot produce verified results on Windows: every executed command fails closed because reliable post-leader tree-lifetime proof is unavailable. Preserve failed logs and restore only this operation's hunks.
5. **Report accurately.** List concrete fixes, reviewed non-changes, verification actually run, and any manual-only findings. Observed checks are not semantic behavior proof; lint alone does not prove behavior, so run relevant behavioral checks or report the gap. Without OS confinement this evidence covers observed artifacts only, not proof of all process, filesystem, network, or remote side effects. Never claim generated-looking code was deleted merely because it was generated.

## Durable campaigns only when large

Do not initialize `loop_engine` for a small file or a few findings. If `plan.campaign.required` is true, create one task per coherent batch and bind the queue to the exact plan:

```bash
loop_engine.py ensure remove-ai-slops '<one task per actionable batch>' --plan .omagents/code-maintenance/plan.json --max-attempts <reviewed-attempt-budget> --max-tasks <reviewed-task-budget>
```

`ensure` resumes identical definitions without resetting results; `init` is only for a new queue and `reset` only for an intentionally different campaign. Use one coordinator for `next`, which reads but never claims a row. Serialize trusted mutations per project root and avoid per-file full-suite loops; independent read-only classification through explicit disjoint task-ID partitions is the only default parallel work.

Record failures with `fail ... --failure '{"kind":"transient","message":"<error>","key":"<check>:<exit-code>:<finalArtifactsSha256>","evidence":"<result-json>"}'`. Only a transient failure with a new hypothesis or new evidence may requeue. An identical key blocks repeated no-progress work; permanent, interrupted, and cancelled outcomes do not automatically retry. A revised blocked batch gets a new `task_id` with `supersedes`, preserving the original history. Stop for user review before raising an exhausted budget through `budget ... --reason '<review>'`; the reason records the decision but does not authenticate a human approval.

Complete each batch with `complete ... --evidence <result-json>`, which requires the exact plan, matching bytes, `status: "verified"`, and `trust.execution: "same-operation"`. Failed or self-reported evidence is not completion. Use `status --json` before reporting: independent completed rows survive another row's failure, but any required blocked row or missing verified evidence makes the campaign partial; `next = null`, an empty queue, or `noPending: true` alone is not success. A successful campaign has `allRowsVerified: true`.
