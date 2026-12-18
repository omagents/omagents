---
name: hyperplan
description: "Use when the user asks for plan critique, hyperplan, or adversarial design review; routine small reviews stay inline and explicit reviews select 0-3 risk-justified native DSH reviewers."
---

# Hyperplan on DSH: Risk-Adaptive Review

## Select the Depth

Keep ordinary, short, or localized plan reviews inline. For an explicit adversarial review, build a risk map first and select **0-3 useful reviewers**, not a fixed panel. Select zero when no independent lens would add fresh evidence and finish the review in the parent.

Use native `subagent` only when a concrete risk and independent fresh-context value both exist. Do not create a task queue, retry ledger, or second job board. Native asynchronous completion and lifecycle state are the only delegation tracking; inactivity is never an outcome.

## 1. Freeze Inputs and Map Risks

Canonicalize the approved plan at an absolute path and compute its SHA-256. Identify every relevant source needed to test its assumptions and freeze each as `{ "path": "<absolute-source-path>", "sha256": "<64-hex>" }` using exact raw bytes. Use `.omagents/hyperplan/<review-id>/` for `findings/<lens>.json` and `adjudication.md`; create `plan.md` there only when no canonical plan file exists. Write `risk-map.json` with the frozen plan record, a top-level `sources` array containing every frozen source record, and risks citing those records by path.

Build the risk map before selecting reviewers:

| Lens | Evidence to investigate |
|------|--------------------------|
| Security | Trust boundaries, validation, authn/authz, injection, secrets, abuse |
| Data | Privacy, schema/migration, integrity, retention, loss, recovery |
| Architecture | Boundaries, coupling, ownership, evolution, testability |
| Concurrency | Races, ordering, locking, idempotency, shared resources |
| Operability | Deployment, observability, timeouts, rollback, capacity |
| Compatibility | APIs, schemas, platforms, dependencies, upgrades |
| Edge cases | Empty/boundary input, partial failure, unusual valid states |

For each selected lens, record the concrete risk, affected plan/source paths, why the parent would duplicate or bias the work, and the distinct evidence expected. Combine related risks and leave the rest inline. Do not select reviewers to fill a quota.

## 2. Start Only Selected Native Reviewers

Start independent selected `subagent` calls together. DSH 0.3 has no `cwd` argument and no launch-mode argument; children start in the caller's workspace, so all paths in the packet must be absolute.

Each prompt is a small reviewer packet containing lens and rationale, frozen plan record, relevant frozen **source records** (`path` + `sha256`, absolute paths), review ID, and output path. The reviewer reads the plan and sources itself. Never paste the plan into multiple prompts or reduce sources to path-only lists. Require each reviewer to verify the plan SHA-256 and each assigned source SHA-256 before reviewing. Any mismatch or unreadable input stops review with `stale-input`; never review changed bytes or emit findings against them.

Each completed reviewer writes `findings/<lens>.json`, or returns equivalent JSON for the parent to write unchanged, preserving the exact frozen plan and assigned source records:

```json
{
  "schema_version": 1,
  "review_id": "<review-id>",
  "lens": "<selected-lens>",
  "plan": { "path": "<absolute-plan-path>", "sha256": "<64-hex>" },
  "sources": [ { "path": "<absolute-source-path>", "sha256": "<64-hex>" } ],
  "status": "completed",
  "findings": [
    {
      "id": "OPS-001",
      "title": "Concrete defect",
      "severity": "BLOCKER|HIGH|MEDIUM|LOW",
      "confidence": "high|medium|low",
      "scenario": "Concrete failure scenario",
      "evidence": [
        {
          "plan_section": "<section>",
          "path": "<source-path>",
          "lines": "<start-end>",
          "observation": "What the source actually proves"
        }
      ],
      "recommendation": "Smallest effective plan change",
      "verification": "How the parent can confirm or falsify it"
    }
  ],
  "limitations": ["Assumptions, unreadable inputs, or untested scenarios"]
}
```

A claim without a concrete scenario and checkable evidence is a question, not a blocker. No findings is valid when examined risks and limitations are explicit. Continue useful parent-side verification while children run; do not poll.

## 3. Parent Verification and Adjudication

1. Validate artifact review ID, lens, frozen plan record, and exact assigned source records. Record mismatches are malformed coverage.
2. The parent must recompute the plan and every frozen source hash at adjudication. Reject any artifact with a changed or mismatched source and reject findings or conclusions relying on changed sources. A changed plan or source needs a new review ID and fresh review, never silent rehashing or reused findings.
3. Read the cited plan/source evidence and perform the proposed verification where practical.
4. Deduplicate overlaps and resolve disagreements. Mark each proposed blocker `confirmed`, `rejected`, `downgraded`, or `unresolved`, with parent evidence and rationale.
5. Only confirmed blockers require a plan change or explicit user risk acceptance. Do not silently waive unresolved risks.
6. Write `adjudication.md` with the risk-map summary, selected lenses (including zero-selection rationale), confirmed blockers, other findings, rejected/downgraded claims, and coverage gaps.

Missing, malformed, stale-input, failed, or cancelled reviews do not count as coverage. If the user requests cancellation, call native `cancel_task` once with the existing child ID and wait for authoritative settlement; cancellation admission alone is not a terminal outcome.

## Failure and Cancellation

Failure or cancellation is terminal for this review. Never turn it into a retry, resume, queued replacement, or successful coverage. Local interruption preserves descendants; external one-shot children cannot resume. A later user-requested attempt is a new review ID with fresh risk selection, not a cancelled row becoming pending again.
