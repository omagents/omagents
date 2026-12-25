---
name: remove-deadcode
description: "Use when removing code proven unreachable through static and dynamic reachability evidence, with explicit approval for risky removals. Not for general behavior-preserving restructuring (refactor), style cleanup (remove-ai-slops), or read-only audits (tech-debt-audit)."
---

# Remove Dead Code

A missing textual match is a lead, not proof. Removal requires reachability evidence and a typed risk decision. Preserve user work and never remove code solely because it is old, unfamiliar, or AI-generated. Use `refactor` for general restructuring, `remove-ai-slops` for evidence-backed generated-code cleanup, and `tech-debt-audit` for read-only assessment.

## Required evidence

Every candidate must include all four evidence types, each with a concrete search scope and `supportsFinding`:

- `static-reachability`: imports, references, call graph, templates, CSS consumers, and relevant tests.
- `dynamic-reachability`: dynamic imports, reflection, registries, dependency injection, routes, serialization, hooks, and string-based lookup.
- `public-api`: package exports, documented interfaces, downstream plugins, CLI commands, and compatibility promises.
- `entry-point`: framework conventions, scripts, workers, event handlers, configuration, and generated entry points.

Set `risk.publicApi`, `risk.dynamicReferences`, and `risk.entryPoint` to `yes`, `no`, or `unknown`; unknown is never safe. Contradictory evidence rejects the candidate instead of becoming a successful removal.

## Lifecycle

1. **Inspect and type.** Record candidates in `findings.json` using `schemaVersion: 1`, `kind: "code-maintenance-findings"`, and `mode: "remove-deadcode"`. Include `id`, `type`, `path`, `summary`, all required `evidence`, `action`, `changeClass`, and complete `risk`: `level`, `behavior`, and the tri-state fields `publicApi`, `dynamicReferences`, `entryPoint`, and `externalWrite`. Retain ordered exact execution `{findingId, name, argv}` arrays in `executionCommands` and checks in `commands`. For a deliberately unchanged reviewed batch, omit executions and set source-level `noOp: true`.
2. **Plan and gate.**

   ```bash
   node "<omagents-core>/skills/_shared/scripts/code_maintenance_runner.js" validate .omagents/code-maintenance/findings.json
   node "<omagents-core>/skills/_shared/scripts/code_maintenance_runner.js" plan .omagents/code-maintenance/findings.json .omagents/code-maintenance/plan.json
   ```

   Validation rejects missing reachability dimensions. Only low-risk, behavior-preserving, internal candidates with supporting evidence can be ready. Dynamic/public/entry-point uncertainty, elevated risk, and every whole-file deletion need explicit user approval. Add `--approve <finding-id>` only after that approval; approved risky local work is still never auto-applied. The runner treats approval/review as declarative, not independently authenticated. Approved external writes become manual-only and require separate external evidence rather than verified project results. `manual-only` and `rejected` entries stay untouched.
3. **Execute and verify once per coherent batch.** Keep related declarations and references together, review the exact removals, and use focused checks during evidence gathering plus the relevant project suite once per coherent batch—not the full suite once per candidate. Do not commit automatically, generate edits implicitly, or discard unrelated changes.

   ```bash
   node "<omagents-core>/skills/_shared/scripts/code_maintenance_runner.js" run-and-record .omagents/code-maintenance/plan.json .omagents/code-maintenance/verification-<batch>-<attempt>.json .omagents/code-maintenance/result-<batch>-<attempt>.json
   ```

   Only this same-operation path can return `verified`: it rebuilds the validated plan and its exact command order before execution, preallocates unique logs, runs exact argv with `shell:false`, and re-snapshots final disk bytes immediately before recording. New no-clobber destinations are mandatory per attempt. The CLI cannot substitute commands, claim executed IDs or no-op status, or reduce artifact scope. Offline `record-result` intake is `self-reported` at best, including for hand-written reports.

   Observation always includes the root and every executed target, with only `.git`, `node_modules`, and exact predetermined evidence files ignored. Each executed command must make a substantive scoped target change; no-op/same-byte writes fail. Unexpected root changes, unreported hardlink/symlink mutations, external symlink targets, and final-byte/identity mismatches fail. Process-tree settlement follows every leader close with bounded graceful then forced cleanup; surviving descendants and deadlines fail, and This version cannot produce verified results on Windows: every executed command fails closed because reliable post-leader tree-lifetime proof is unavailable. If a batch fails, preserve the report and bisect only that batch.
4. **Report accurately.** Distinguish removed, rejected-as-reachable, approved, and still-uncertain candidates. State which checks ran and never equate a passing lint run with coverage, reachability, or semantic behavior-preservation proof. Evidence covers observed artifacts only; without OS confinement it cannot prove absence of every escaped-process, filesystem, network, or remote side effect. Restore only the failed operation's own hunks after reviewing the evidence.

## Durable campaigns only when large

Small removals do not initialize `loop_engine`. When `plan.campaign.required` is true, queue coherent batches under `remove-deadcode` and bind them to the exact plan with `ensure ... --plan .omagents/code-maintenance/plan.json --max-attempts <reviewed-attempt-budget> --max-tasks <reviewed-task-budget>`. `ensure` resumes rather than rediscovering or resetting completed work; `init` is only for a new queue and `reset` only for an intentionally different campaign.

Use one coordinator for `next`, which reads but never claims a row. Parallelize independent reachability searches through explicit disjoint task-ID partitions, but serialize every trusted mutation per project root because root-wide observation rejects concurrent changes.

Use `fail ... --failure '{"kind":"transient","message":"<error>","key":"<check>:<exit-code>:<finalArtifactsSha256>","evidence":"<result-json>"}'` instead of blindly retrying. Only transient failures with a new hypothesis or evidence requeue. An identical key blocks repeated no-progress work; permanent, interrupted, and cancelled outcomes do not automatically retry. Preserve blocked history and add a revised batch with a new `task_id` plus `supersedes`; never reset attempts. Stop for user review before raising an exhausted budget with `budget ... --reason '<review>'`; the reason records the decision but does not authenticate a human approval.

Persist completion with `complete ... --evidence <result-json>`, requiring exact plan identity, matching result bytes, `status: "verified"`, and `trust.execution: "same-operation"`. A failed or self-reported result cannot complete a row. Completed independent removals survive another batch's failure, but dependent work stops and the campaign remains partial. `status --json` must show `allRowsVerified: true` before reporting success: `next = null`, an empty queue, or `noPending: true` alone is not verification.
