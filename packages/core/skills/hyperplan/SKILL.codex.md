---
name: hyperplan
description: "Use when the user asks for plan critique, hyperplan, or adversarial design review; routine small reviews stay inline and explicit reviews select 0-3 risk-justified Codex-native reviewers."
---

# Hyperplan on Codex: Risk-Adaptive Review

## Select the Depth

Keep ordinary, short, or localized plan reviews inline. For an explicit adversarial review, build a risk map first and select **0-3 useful reviewers**, not a fixed panel. Zero is valid: complete the review in the parent when no independent lens would add fresh evidence.

Delegate only when a concrete risk and independent fresh-context value both exist. Do not maintain a task queue, retry ledger, or second job board; Codex-native child outcomes are the only delegation state.

## 1. Freeze Inputs and Map Risks

Canonicalize the approved plan at an absolute path and compute its SHA-256. Identify every relevant source needed to check the plan and freeze each one as `{ "path": "<absolute-source-path>", "sha256": "<64-hex>" }` using its exact raw bytes. Use `.omagents/hyperplan/<review-id>/` for `findings/<lens>.json` and `adjudication.md`; store `plan.md` there only if no canonical plan file already exists. Write `risk-map.json` with the frozen plan record, a top-level `sources` array containing every frozen source record, and risks citing those records by path.

Map plausible risks to evidence before choosing reviewers:

- **Security:** trust boundaries, validation, authorization, injection, secrets, abuse.
- **Data:** privacy, migrations, integrity, retention, loss, recovery.
- **Architecture:** boundaries, coupling, ownership, evolution, testability.
- **Concurrency:** races, ordering, locking, idempotency, retry interaction.
- **Operability:** deployment, observability, timeouts, rollback, capacity.
- **Compatibility:** APIs, schemas, platforms, dependencies, upgrades.
- **Edge cases:** empty/boundary inputs, partial failures, unusual valid states.

For each selected lens, record the risk, affected plan/source paths, why the parent context would bias or duplicate the work, and the distinct evidence expected. Combine related risks and leave the remainder inline. Do not select a lens merely to increase coverage.

## 2. Spawn Only Selected Reviewers

Codex multi-agent support must be enabled; the actual session tool list and schemas are authoritative. Start selected independent reviewers together with native `spawn_agent`: use `fork_context: false` on V1 or `fork_turns: "none"` on V2, matching the exposed schema. Do not mix schema generations.

Each prompt contains only the reviewer packet: lens and selection rationale, frozen plan record, relevant frozen **source records** (`path` + `sha256`, absolute paths), review ID, and output artifact path. The child reads the plan and sources directly; never repeat the plan inline in multiple prompts or reduce sources to path-only lists. Require each reviewer to verify the plan SHA-256 and each assigned source SHA-256 before reviewing. Any mismatch or unreadable input stops review with `stale-input`; the child must not review changed bytes or emit findings against them.

Each completed reviewer writes `.omagents/hyperplan/<review-id>/findings/<lens>.json` (or returns equivalent JSON for the parent to write unchanged) with the exact frozen plan and assigned source records:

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
      "id": "DATA-001",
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

A claim without a scenario and checkable evidence is a question, not a blocker. No findings is valid when examined risks and limitations are explicit. Continue parent-side verification while children run. Codex delivers completion mail; when only waiting remains, use `wait_agent` in bounded five-to-ten-minute stretches rather than short polls.

## 3. Parent Verification and Adjudication

1. Validate artifact review ID, lens, frozen plan record, and exact assigned source records. Record mismatches are malformed coverage.
2. The parent must recompute the plan and every frozen source hash at adjudication. Reject any artifact with a changed or mismatched source and reject findings or conclusions relying on changed sources. A changed plan or source needs a new review ID and fresh review, never silent rehashing or reuse.
3. Inspect cited evidence and perform the proposed verification where practical. Confident reviewer wording is not proof.
4. Deduplicate findings and resolve conflicts. Record each proposed blocker as `confirmed`, `rejected`, `downgraded`, or `unresolved`, with parent evidence and rationale.
5. Only confirmed blockers require a plan change or explicit user risk acceptance. Keep unresolved potential blockers visible.
6. Write `adjudication.md` with the risk-map summary, selected lenses (including zero-selection rationale), confirmed blockers, other findings, rejected/downgraded claims, and coverage gaps.

Missing, malformed, stale-input, failed, or cancelled outputs do not count as coverage. For an active child, V1 uses `send_input` for follow-up, `resume_agent` only for an evicted still-active child, and `close_agent` after settlement; V2 uses `followup_task` and `list_agents`. Use the actual exposed management schema for a user-requested cancellation or necessary follow-up, without treating cancellation admission as settlement. None of these operations converts a failed or cancelled reviewer into a retry.

## Failure and Cancellation

Failure or cancellation is terminal for this review: never convert it into a retry, resume, replacement queue entry, or success. If the user later requests another attempt, use a new review ID and fresh risk selection. Never infer completion from inactivity.
