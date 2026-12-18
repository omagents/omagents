---
name: github-triage
description: "Use when the user asks to triage, classify, or organize GitHub issues with a read-only plan, explicitly selected mutations, stale-row protection, and verified readback."
---

# GitHub Issue Triage: Plan, Approve, Apply

Classification and mutation are separate operations. A triage request authorizes reading and proposing a plan; it does not authorize a label, comment, close, or reopen until the user selects that exact action.

## 1. Establish Repository Scope and Capabilities

Confirm the actual `owner` and `repo`, the requested issue set, and the repository's existing label vocabulary. Discover the GitHub tools exposed by the current host and follow their actual schemas. Read the full body, state, labels, and `updated_at` of every target issue; titles alone are insufficient.

Use `github_list_issues` with pagination for broad repository inventory and `github_issue_read` for full target/candidate details. Do not assume a default repository, a fixed page size, or that listing output includes complete bodies.

Classification is read-only and uses no queue or subagents.

## 2. Build One Repository Duplicate-Candidate Index

Before classifying duplicates, paginate the repository's issue inventory (open and closed, excluding pull requests) once. Build a local candidate index keyed by normalized title tokens, distinctive body terms, component/label, and explicit issue references. Include closed issues because the canonical issue may already be closed.

For each target, compare only plausible candidates from this index and read the small number of full candidate bodies needed to confirm or reject the match. Do **not** issue one `github_search_issues` request per target. A lexical match is only a duplicate candidate: record the proposed canonical issue, overlapping evidence, meaningful differences, and confidence. Never close solely from title similarity.

Reuse the index for the whole plan. Refresh it only when the user requests a new plan or repository changes invalidate the snapshot.

## 3. Produce a Read-Only Classification Plan

Assign a stable `plan_id` and an `action_id` to every proposed mutation. Capture a row fingerprint from the observed issue number, `updated_at`, title, body, state/state reason, and sorted labels. Present this table before any write:

| Issue | Classification | Proposed action IDs | Exact effect | Duplicate evidence | Observed version |
|-------|----------------|---------------------|--------------|--------------------|------------------|
| #42 | bug / high / medium | `42-label`, `42-comment` | Add `bug`, `priority:high`; show exact comment body | #31, same regression and reproduction | `updated_at`, short fingerprint |

Classification suggestions may use type, priority, and effort, but must follow labels that actually exist or separately approved label creation. Reserve critical priority for demonstrated blockers.

Decompose actions so approval cannot be ambiguous:

- `labels.add`: the exact labels to add;
- `labels.remove`: only the exact managed labels to remove;
- `comment.create`: the exact body, including its idempotency marker;
- `state.close`: the exact state reason and, for a duplicate, the exact canonical issue;
- `state.reopen`: the exact reason, when requested.

**Preserve unrelated labels.** Compute the proposed final set as current labels plus approved additions minus only explicitly approved removals. Never replace an issue's labels with just the classification labels. Existing unrelated, human, team, and routing labels stay intact. Labeling does not imply a comment, and a duplicate classification implies neither a comment nor a close.

An already well-classified issue needs no action. A plan with no selected mutations is a valid final result.

## 4. Obtain User-Selected Approval

Ask the user to select rows and action IDs. Bind approval to `plan_id`, each issue's row fingerprint, and the exact action payloads shown.

- Approval for one row does not approve another row.
- Approval for labels does not approve a comment or close.
- Approval for a duplicate comment does not approve closing; approval for a close does not approve a comment.
- New body text, a different canonical issue, a new state reason, or additional label removals requires amended approval.

Small approved batches can proceed from the in-memory plan. A large **approved** batch may use `.omagents/github-triage/<plan-id>.json` as a durable execution manifest containing the plan fingerprint, approved action payloads, per-row observed versions, and per-action `pending`, `applied`, `already_satisfied`, `stale`, `failed`, or `verified` state. This manifest is not a classification queue: do not create it for classification alone and do not turn failures into automatic retries.

## 5. Revalidate, Apply Idempotently, and Read Back

Process only approved action IDs. Maintain one expected complete row fingerprint per row. Reread the full issue and compare its complete row fingerprint **before every individual mutation**, not merely before the row's first mutation or before a label write.

- The expected value is initially the approved snapshot. The first comparison covers every fingerprint field, not just `updated_at` or labels.
- After every mutation, read the issue and its relevant comments/state back. A mutation response alone is not verification. A post-mutation readback must not automatically become the next approved fingerprint: require it to match the immediately preceding fingerprint plus exactly the approved action effects, allowing only server-generated `updated_at` advancement. Only that exact expected post-action row advances the expected value; record its complete fingerprint as the last successful same-plan readback.
- Before every later label, comment, close, or reopen mutation, compare the newly reread complete fingerprint with that last successful same-plan readback. Never compare only the fields the next action will change.
- During every pre-mutation comparison, any difference or drift in issue number, `updated_at`, title, body, state/`state_reason`, sorted labels, or any other fingerprint field must mark the row **stale** and skip every remaining action for that row. Unexpected title, body, state/`state_reason`, labels, or other field drift in a post-mutation readback has the same result before baseline advancement, even when the approved effect itself is visible. Do not merge the new state into old approval, infer that it came from this plan, or continue with an `already_satisfied` shortcut. Present a new plan for approval.

**Required post-mutation readback regression:** suppose the approved label write itself succeeds, but the title changes before the label readback. Even if that readback shows exactly the approved final labels and a server-advanced `updated_at`, the unexpected title does not match the immediately preceding fingerprint. Mark the row **stale** and skip all remaining actions before advancing the expected fingerprint or baseline; in particular, the next approved comment is blocked. Never bless the unrelated title change as a new approved baseline merely because the label write succeeded.

**Required stale-row regression:** suppose an approved label action succeeds and its readback verifies the labels. Save the complete fingerprint from the successful label readback. Before the next approved comment, close, or reopen, reread the issue and compare every field with that fingerprint. If the title, body, state/state reason, `updated_at`, or labels drift after the label success—even while the newly added labels remain correct—mark the row **stale** and skip all remaining actions. A later comment/close/reopen must never rely on the label readback without this fresh comparison.

Make each approved action idempotent only after its complete-fingerprint comparison succeeds:

- **Labels:** use the just-reread current labels. Add only approved additions and remove only approved removals, while preserving every unrelated current label. Skip an addition already present or a removal already absent. Read back the complete final set and complete row fingerprint to prove unrelated labels survived; establish the next expected fingerprint only through the exact post-action comparison above.
- **Comments:** include `<!-- omagents-triage:<plan_id>:<action_id> -->` in the exact approved body. After the full-row comparison, list/read comments and skip when that marker already exists in the approved execution record's same-plan readback. After any ambiguous failure, reread the full row and comments before deciding whether posting is safe. Never blindly repost after a timeout.
- **Closes/reopens:** perform only the approved transition and exact approved `state_reason`. If the current complete fingerprint equals the expected same-plan readback and that readback already proves the desired state, report `already_satisfied`; otherwise unexpected state drift is stale, not success.

On permission or validation failure, record the affected action as failed and leave unrelated approved actions independent. Never retry a deterministic failure as an LLM queue task. After an ambiguous transport result, read the complete row first and compare it with the expected fingerprint; resume only when the actual remote state proves the action absent and the row is not stale.

## 6. Report Verified Results

Summarize classifications separately from mutations. For each row report `verified`, `already_satisfied`, `stale`, `not approved`, or `failed`, including actual labels/state/comment marker from readback. Explicitly report partial rows and preserved unrelated labels. Never report a proposed, skipped, or merely submitted action as applied.
