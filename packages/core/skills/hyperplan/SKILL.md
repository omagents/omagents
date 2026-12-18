---
name: hyperplan
description: "Use when the user asks for hyperplan, plan critique, or adversarial design analysis; keep routine small reviews inline and select 0-3 risk-justified independent reviewers for explicit adversarial review."
---

# Hyperplan: Risk-Adaptive Plan Review

Match the review depth to the request. More reviewers are not inherently better.

## Choose the Review Depth

- **Normal or small review:** review inline in the parent context. This is the default for a short plan, a localized change, or an ordinary "review this plan" request. Do not create artifacts or delegates merely to perform a routine review.
- **Explicit adversarial review:** use the workflow below when the user asks for `hyperplan`, an adversarial critique, or independent stress-testing. Start with a risk map and select **0-3 reviewers**, not a fixed panel.
- Use a native subagent only when a reviewer has both a concrete risk to investigate and independent fresh-context value. If no lens clears that bar, select zero reviewers, complete the risk-based review inline, and explain why no delegation was useful.

Do not create a task queue, retry ledger, or second job board. Native child lifecycle and completion delivery are the only delegation tracking. Do not infer an outcome from inactivity.

## 1. Freeze the Inputs and Build a Risk Map

Identify the approved plan and every relevant source needed to evaluate it. If the plan exists only in conversation, write one canonical copy in the review output location before delegating. Freeze the plan and every relevant source as `{ "path": "<absolute-path>", "sha256": "<64-hex>" }`, hashing the exact raw bytes before building the risk map.

Use `.omagents/hyperplan/<review-id>/` for review artifacts:

- `plan.md` only when a canonical plan file did not already exist;
- `risk-map.json` containing the frozen plan record, a top-level `sources` array with every frozen source record, and risks that cite those records by path;
- `findings/<lens>.json`, one per selected reviewer;
- `adjudication.md` for the parent's final decision.

Record the risk map before selecting reviewers. For each plausible risk, cite plan sections and frozen source paths rather than speculation:

| Lens | Questions to investigate |
|------|---------------------------|
| Security | Trust boundaries, validation, authn/authz, injection, secrets, abuse |
| Data | Privacy, retention, schema/migration, integrity, loss, recovery |
| Architecture | Boundaries, coupling, ownership, evolution, testability, complexity |
| Concurrency | Races, ordering, idempotency, locking, retries, resource sharing |
| Operability | Deployment, observability, timeouts, rollback, capacity, failure response |
| Compatibility | API/schema compatibility, upgrades, platforms, dependencies, migrations |
| Edge cases | Empty/boundary input, partial failure, unusual but valid states |

Select the smallest useful set of **0-3 reviewers**. Combine related risks into one lens where that preserves focus. Leave other risks for the parent. A reviewer is justified only when the risk map records:

1. the risk and affected plan/source paths;
2. why the parent's current context would bias or duplicate the review; and
3. the distinct evidence the reviewer can produce.

Do not delegate just to cover every category, and do not paste three copies of the plan into prompts.

## 2. Delegate Only the Selected Lenses

Every reviewer packet contains the lens and rationale, the frozen plan record, only the relevant frozen **source records** (`path` + `sha256`, with absolute paths), the review ID, and the reviewer's output path. The reviewer reads the plan and sources itself. Do not inline the plan or source documents in each prompt and do not degrade a source record to a path-only list.

Use the current host's native delegation form:

- OpenCode V1: `task(background=true, description="<lens> plan reviewer", prompt="<reviewer packet>")`.
- OpenCode V2: `subagent(agent="general", description="<lens> plan reviewer", prompt="<reviewer packet>")`.

Start independent selected reviewers together. Continue useful parent-side verification while they run; do not poll.

Require each reviewer to verify the plan SHA-256 and each assigned source SHA-256 before reviewing. On any mismatch or unreadable input, stop before review and report `stale-input`; never review the changed bytes or emit findings against them. A completed reviewer writes this structured artifact (or returns equivalent JSON for the parent to write unchanged), preserving the exact frozen plan and assigned source records:

```json
{
  "schema_version": 1,
  "review_id": "<review-id>",
  "lens": "security|data|architecture|concurrency|operability|compatibility|edge-cases",
  "plan": { "path": "<absolute-plan-path>", "sha256": "<64-hex>" },
  "sources": [ { "path": "<absolute-source-path>", "sha256": "<64-hex>" } ],
  "status": "completed",
  "findings": [
    {
      "id": "SEC-001",
      "title": "Concise defect statement",
      "severity": "BLOCKER|HIGH|MEDIUM|LOW",
      "confidence": "high|medium|low",
      "scenario": "Concrete failure or attack scenario",
      "evidence": [
        {
          "plan_section": "<section>",
          "path": "<source-path>",
          "lines": "<start-end>",
          "observation": "What the artifact actually shows"
        }
      ],
      "recommendation": "Smallest effective plan change",
      "verification": "How the parent can confirm or falsify this finding"
    }
  ],
  "limitations": ["Unreadable files, assumptions, or untested scenarios"]
}
```

A finding without a concrete scenario and checkable evidence is a question, not a blocker. "No findings" is valid when the examined risks and limitations are recorded.

## 3. Verify and Adjudicate in the Parent

The parent owns the conclusion; reviewer severity is advisory.

1. Confirm every artifact has the expected review ID, lens, frozen plan record, and exact assigned source records. A record mismatch is malformed coverage, not a successful review.
2. The parent must recompute the plan and every frozen source hash at adjudication. Reject any artifact whose source is changed or mismatched, and reject findings or conclusions that rely on changed sources. A changed plan or source requires a new review ID and fresh review, never silent rehashing or reuse of findings.
3. Read the cited plan/source evidence and perform the proposed verification where practical. Reproduce a failure or inspect the exact control rather than accepting a confident assertion.
4. Deduplicate overlapping findings, resolve disagreements, and record why each proposed blocker is `confirmed`, `rejected`, `downgraded`, or `unresolved`. Include evidence and the parent verification performed.
5. A **confirmed blocker** must be removed by a plan change or explicitly accepted by the user as a risk before implementation. An unresolved potential blocker remains open; do not silently waive it.
6. Report reviewer coverage and limitations. Missing, malformed, stale-input, failed, or cancelled reviews never count as successful coverage.

Write `adjudication.md` with the risk map summary, selected lenses (including a zero-selection rationale when applicable), confirmed blockers, other findings, rejected/downgraded claims, unresolved questions, and residual coverage gaps.

## Failure and Cancellation

A failed or cancelled reviewer is terminal for that review. Never turn cancellation into a retry, resume, queued replacement, or completed result. Use native cancellation only when the user asks, and preserve the native outcome. If the user later requests another attempt, create a new review ID with fresh inputs and explicit selection rationale.

## Rules

- Routine small reviews stay inline; explicit adversarial review still selects only 0-3 useful reviewers.
- The risk map precedes delegation and justifies every selected lens.
- Prompts carry frozen plan and source `path` + `sha256` records, not duplicated plan copies or path-only sources.
- Findings live in structured artifacts; the parent verifies evidence and adjudicates blockers.
- Never maintain a separate queue or job ledger for critics.
- Never auto-retry failure or cancellation, and never claim incomplete coverage is complete.
