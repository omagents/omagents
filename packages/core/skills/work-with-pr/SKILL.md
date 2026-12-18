---
name: work-with-pr
description: "Use for compound or mutating GitHub pull-request work such as creating, updating, reviewing, or merging; simple read-only PR queries should use the available GitHub tools directly without this runbook."
---

# Work With PR: Discovered, Narrow PR Operations

Use this runbook for a compound or mutating PR task. For a simple read-only request—show one PR, list PRs, inspect a diff, read comments, or fetch check status—call the appropriate read tool directly. Do not load the full lifecycle for a query.

A request authorizes only the named operation. Create, update, review, branch update, merge, tag, release, and publish are distinct authorities.

## 1. Discover Tools, Identity, Schemas, and Permissions

Before any mutation:

1. Inspect the tools actually available in this session. If the GitHub MCP catalog is deferred, invoke its `load_tools` operation and discover the required tool schemas. Do not invent parameters from another host or a remembered schema.
2. Call the GitHub server's `get_me` operation to establish the current identity. Confirm that identity matches the account the user intends to act as; never print tokens or authorization headers.
3. Read repository metadata and current permissions through the available repository/read operations. Establish the repository owner/name, default branch, viewer permission, allowed merge strategies where exposed, and branch protection/rule requirements. A permission check establishes capability, not user authority.
4. Use the actual schemas for subsequent `github_*` operations. If a required capability or permission is absent, report it and stop that operation instead of guessing or switching credentials.

## 2. Discover the Real Repository and PR State

For local work, inspect without modifying:

```bash
git status --short --branch
git branch --show-current
git remote -v
git rev-parse --verify HEAD
```

Discover the actual remotes, remote HEAD/default branch when available, upstream/tracking branch, current head SHA, and commits/diff relative to the selected base. Do not assume `origin`, `main`, a fork layout, or a clean working tree. Do not discard or commit unrelated user changes.

Determine the base in this order, as applicable:

1. an existing PR's actual base;
2. the user's explicit target;
3. repository metadata/default branch and the real remote, confirmed with the user when ambiguous.

Before creating a PR, search/list existing PRs using the actual head owner and branch, base, and repository. Reuse or update the existing PR when that is what the user requested; never create a duplicate after an ambiguous create result without reading back.

Read `CONTRIBUTING` guidance and the repository's actual PR template before drafting. Check `.github/PULL_REQUEST_TEMPLATE.md`, `.github/PULL_REQUEST_TEMPLATE/`, root/documentation template locations supported by the repository, and any template selected by the user. Preserve the selected template's sections and checkboxes; do not replace it with a universal Summary/Changes/Testing skeleton.

## 3. Execute Only the Requested Operation

### Create

Confirm the exact head owner/branch and base, the commits included, and the test evidence to be reported. A PR request does not implicitly authorize a commit, rebase, force-push, or push to a different remote. Fill the discovered template with verified information, use a draft when requested or clearly appropriate for incomplete work, and read back the created PR number, URL, head, and base.

### Update title, body, draft state, or branch

Read the PR immediately before updating and bind the request to its number, current `updated_at`, head SHA, and base. Apply only approved fields. If the relevant state changed, present the drift instead of overwriting it.

`github_update_pull_request_branch` is a mutation, not harmless refresh. Use it only when the user specifically approves that branch update and the repository's desired update method is known. Never automatically run a rebase, reset, force-push, or other branch rewrite to satisfy a checklist. No universal "branch must be up to date" rule overrides repository policy.

### Review

Read the current diff and head SHA. For line-specific review comments, use `github_pull_request_review_write(method="create")`, `github_add_comment_to_pending_review`, then `github_pull_request_review_write(method="submit_pending")` with their actual schemas. Anchor comments to the current diff and submit only the intended event (`COMMENT`, `APPROVE`, or `REQUEST_CHANGES`). A review request grants no merge or publish authority.

### Respond to review comments

Read the thread and current head before claiming a fix. Reply with evidence such as the actual commit/test result only when verified. Resolving a thread or replying to it is a separate mutation and does not authorize a merge.

## 4. Merge Only With Specific Authority and Fresh Evidence

Merging requires explicit authority for **this exact PR**. A general request to create, update, review, "ship", or publish a release is not by itself a merge instruction. If the merge method is not specified or unambiguously dictated by repository policy/user preference, ask; never default to squash.

Immediately before `github_merge_pull_request`:

1. Reread the PR and confirm it is open, non-draft unless explicitly allowed, has the expected base, and still has the head SHA for which authority and review evidence apply. If the head or requested scope changed, stop and obtain authority for the new state.
2. Confirm the current identity has merge permission and the repository allows the selected method. Honor branch protection, required reviews, and other repository rules.
3. Fetch the **latest** check runs and commit statuses for that exact head SHA, together with current review/decision state. Required checks must be complete and successful under repository policy; a green result for an older SHA is not evidence. Pending, failed, stale, or unreadable required evidence blocks the merge.
4. Recheck unresolved conversations or up-to-date requirements only according to repository policy and the user's instruction, not a universal checklist.
5. Merge once with the selected method and commit fields allowed by the actual schema. After an ambiguous result, read the PR before any further attempt.

Read back merged state, merge commit SHA, base, and final head. Report failures honestly; never claim merge from permission, check success, or a submitted request alone.

**Merge is not publish authorization.** Do not tag, create a release, change versions, run a publish command, or deploy after a merge without separate explicit authorization and the project's declared release gate.

## Rules

- Discover deferred tools, current identity, live schemas, permissions, repository metadata, remotes, existing PRs, and templates before mutation.
- Never assume `main`, `origin`, rebase, squash, or a universal PR body/checklist.
- Never rewrite a branch automatically; each mutation needs its own request.
- Bind updates and merges to current PR state, and bind merge evidence to the latest head SHA and checks.
- Treat create/review/merge/publish as separate authorities; merge never implies release or publication.
