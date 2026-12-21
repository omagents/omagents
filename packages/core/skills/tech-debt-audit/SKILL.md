---
name: tech-debt-audit
description: "Use when performing a read-only technical-debt assessment with independent collectors and versioned findings evidence. Not for modifying code (refactor, remove-deadcode, or remove-ai-slops)."
---

# Tech Debt Audit

Assess without fixing. Source edits, dependency updates, formatting, automatic issue creation, and external writes are outside this mode. The durable deliverable is validated `findings.json` with collector provenance; the other maintenance modes can consume its findings after applying their own evidence and approval gates. Route behavior-preserving edits to `refactor`, reachability-proven deletion to `remove-deadcode`, and generated-code quality cleanup to `remove-ai-slops`.

## Collector rules

- Run independent collectors in parallel only when that adds value, such as dependency metadata alongside source inspection. A small single-category audit stays inline; no subagent fan-out by default.
- TODO/FIXME findings need exact locations, context, and an actionable consequence. Use history only as supporting evidence.
- Duplication requires matching normalized AST/token blocks with exact locations and sizes. Never invent a repeated-pattern metric from a search phrase.
- Complexity requires a parser or project tool that reports a real metric and symbol location. Declaration counts and nearby-line searches are not complexity measurements.
- Dependency findings need actual tool output, current/requested versions, and security/support evidence where claimed. Do not install or update anything.
- Test coverage comes only from executed tests or a coverage tool. Source/test filename comparisons and declaration counts do not establish missing tests; when no executed evidence exists, report `coverage-not-measured`, not a coverage percentage or a missing-test count.
- Collector failure or an unavailable tool is explicit `failed`/`not-available`, never zero findings or silent success.

## Lifecycle

1. **Inspect read-only.** Define scope and select only useful collectors. Record exact argv and unique stdout/stderr log paths for every CLI collector; host search/read tools may supply leads but cannot become same-operation verified collector evidence.
2. **Execute collectors, not fixes.** Gather independent evidence concurrently where safe, before typing findings from it. Keep reads within the approved scope and do not run commands that mutate lockfiles, sources, services, or remote systems. Retain each log's SHA-256 and record collector failure or unavailability instead of inventing successful evidence.
3. **Produce typed findings and the exact plan input.** Use `schemaVersion: 1`, `kind: "code-maintenance-findings"`, `mode: "tech-debt-audit"`, `findings`, a non-empty `collectors` array, no `executionCommands`, and ordered read-only `commands` for final checks. Each collector has `id`, `required`, `status` (`completed`, `failed`, or `not-available`), exact `argv`, and `detail` when not completed. A completed collector also retains `logs: {stdout, stderr, stdoutSha256, stderrSha256}` with unique paths relative to the findings document. Each finding has `id`, `type`, `path`, `summary`, non-empty `evidence`, a proposed `action`, `changeClass`, and complete `risk`. Use critical severity only for demonstrated security/data impact; do not manufacture an overall health score.
4. **Validate and plan.**

   ```bash
   node "<omagents-core>/skills/_shared/scripts/code_maintenance_runner.js" validate .omagents/code-maintenance/findings.json
   node "<omagents-core>/skills/_shared/scripts/code_maintenance_runner.js" plan .omagents/code-maintenance/findings.json .omagents/code-maintenance/plan.json
   ```

   Audit plan entries are always `report-only`. The plan retains every required collector ID, exact argv, declared status, and log/hash evidence; rebuilding rejects swapped commands or missing evidence. Declarative statuses and review/approval labels are not independently authenticated.
5. **Run collectors, checks, and recording in one trusted operation.**

   ```bash
   node "<omagents-core>/skills/_shared/scripts/code_maintenance_runner.js" run-and-record .omagents/code-maintenance/plan.json .omagents/code-maintenance/verification-<attempt>.json .omagents/code-maintenance/result-<attempt>.json
   ```

   The runner rebuilds the plan, preallocates fresh unique logs, reexecutes each exact collector argv before the ordered checks, and requires fresh stdout/stderr hashes to match the retained collector evidence. Every required collector must be declared and actually completed with matching evidence; failed, unavailable, unrun, swapped, or missing-log collectors make the audit `partial` or otherwise non-successful, never `verified`. Any project artifact mutation by an audit fails. Final disk state is re-snapshotted immediately before recording. Use a new no-clobber destination per attempt. Offline `record-result` intake remains `self-reported` at best and cannot verify hand-written JSON.

   Root-wide observation is mandatory with only `.git`, `node_modules`, and exact predetermined evidence files ignored. Logs, final bytes, symlink targets, and supported file identities are validated. Every leader close triggers bounded process-tree inspection and graceful/forced cleanup before snapshots; surviving descendants and deadline failures are non-success, and This version cannot produce verified results on Windows: every executed command fails closed because reliable post-leader tree-lifetime proof is unavailable.
6. **Report and hand off.** Prioritize by demonstrated impact and confidence, with paths/lines and remediation hypotheses clearly labeled as proposals. Label an audit partial whenever any required collector is incomplete. Observed checks and hashes are not semantic proof; without OS confinement they describe observed artifacts only, not every process, network, remote, or filesystem side effect. To feed another mode, copy selected findings, change `mode`, revalidate, and gather any additional required evidence. Dead-code handoff still needs all four reachability dimensions, and audit findings never become automatic edits.

Small audits do not initialize `loop_engine`. Large read-only scans should checkpoint collector outputs and findings rather than create an execution queue. A follow-up mutation campaign is appropriate only when its own `plan.campaign.required` is true and the work is genuinely large and multi-target.
