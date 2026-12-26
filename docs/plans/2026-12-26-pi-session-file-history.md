# Pi Session and Workspace File History Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the approved Pi opt-in file-history design so `/tree`, `/fork`, `/clone`, and `/resume` move conversation and worktree state together.

**Architecture:** A Pi-private module set under `packages/pi/src/file-history-*.js` captures worktree snapshots into a per-worktree private bare Git store, records versioned bindings as hidden Pi custom entries, and enforces confirmed joint transitions with durable journals and fail-closed recovery. A human-only CLI manages GC and recovery.

**Tech Stack:** Node.js ESM, Core `platformPath`/restricted environment/atomic-fs/profile-ownership, Git plumbing, Pi extension hooks, `node:test`.

**Spec:** `docs/specs/2026-12-26-pi-session-file-history-design.md`

## Global Constraints

- Feature is opt-in through `OMAGENTS_PI_FILE_HISTORY=1`.
- Never invoke Git through `pi.exec`; use direct `spawn` with sanitized environment.
- Never expose files-only restore or a model tool.
- Never modify the user's Git HEAD, index, refs, stash, or object database.
- Use `platformPath()` for every new path operation; no new `node:path` imports.
- Do not commit, push, tag, or publish.
- Preserve startup silence via diagnostics; no stderr output.
- Existing 31-skill and Board contracts remain unchanged.

## Review Focus

- `turn_start` cannot see a persisted user entry; binding must happen in `context` by cursor scan.
- Immutable bindings must survive branching away from the ledger entry; rebuild from `getEntries()`.
- Git object closure must not depend on user repository objects or unmanaged filters.
- Headless/non-TUI transitions must never mutate files without confirmation.
- GC must not delete snapshots for unreadable, ambiguous, or unknown session roots.

---

### Task 1: Process and private Git store

**Files:**

- Create: `packages/pi/src/file-history-process.js`
- Create: `packages/pi/src/file-history-git.js`
- Test: `packages/pi/test/file-history-git.test.js`

**Interfaces:**

- Produces: `runProcess(command, args, options)`, `buildGitEnvironment(env, platform)`, `hashSessionKey(sessionId)`, `openFileHistoryStore(options)`, store methods `capture()`, `diff()`, `restore()`, `pin()`, `listRefs()`, `deleteRef()`, `treeOf()`, `commitExists()`, `gc()`.

- [ ] Test sanitized process environment and raw stdin/Buffer output.
- [ ] Test full object closure after user repo objects/refs are removed, no user repo mutation, ignored/oversized exclusions, delete-before-write, symlink checks, session-key hashing.
- [ ] Implement process wrapper using `node:child_process.spawn` and Core `buildRestrictedEnv`.
- [ ] Implement private bare store and Git plumbing (`hash-object --no-filters`, `update-index -z --index-info`, `write-tree`, `commit-tree`, NUL-safe diffs).
- [ ] Run `node --test packages/pi/test/file-history-git.test.js`.

### Task 2: Session ledger and target resolution

**Files:**

- Create: `packages/pi/src/file-history-ledger.js`
- Test: `packages/pi/test/file-history-ledger.test.js`

**Interfaces:**

- Consumes: nothing from Task 1.
- Produces: ledger custom-type constants, `parseLedgerEntries(entries)`, `resolveTargetBinding(entries, request)`, `effectiveAnchor(entries)`, `findNewUserEntries(entries, cursorLeafId)`, `createBindingRecords(...)`.

- [ ] Test pre-prompt/pre-tools/current/alias kinds, metadata leaves, repeated current precedence, root/setup baseline, full-tree immutable lookup, branch-scoped current lookup, toolResult/bash rejection.
- [ ] Implement schema validation and resolution.
- [ ] Run `node --test packages/pi/test/file-history-ledger.test.js`.

### Task 3: Pi lifecycle controller and transitions

**Files:**

- Create: `packages/pi/src/file-history.js`
- Create: `packages/pi/src/file-history-transitions.js`
- Modify: `packages/pi/src/extension.js`, `packages/pi/src/diagnostics.js`, `packages/pi/bin/doctor.js`
- Test: `packages/pi/test/file-history.test.js`

**Interfaces:**

- Consumes: Task 1 store and Task 2 ledger.
- Produces: `registerPiFileHistory(pi, options)` returning `{ dispose() }`.

- [ ] Test fake Pi lifecycle: `before_agent_start`/`turn_start` optimistic capture, `context` cursor binding, first-tool pre-tools binding and blocking, `turn_end` zero-tool binding, `session_compact`, `/tree` equal/diff/headless/summary rejection, `/fork`/clone, `session_shutdown` child binding, fork inherited refs, resume, `/new`, startup parity, JSONL flush gating.
- [ ] Implement controller, durable journal, tenure, restore verification, confirmation, diagnostics.
- [ ] Wire into extension only when enabled and not child role.
- [ ] Run `node --test packages/pi/test/file-history.test.js packages/pi/test/extension.test.js`.

### Task 4: Maintenance CLI and recovery

**Files:**

- Create: `packages/pi/src/file-history-maintenance.js`
- Create: `packages/pi/bin/history.js`
- Modify: `packages/pi/package.json`
- Test: `packages/pi/test/file-history-maintenance.test.js`

**Interfaces:**

- Consumes: Task 1–3 store/journal types.
- Produces: `planGc`, `applyGc`, `forgetSession`, `inspectRecovery`, `applyRecovery`, CLI entry `omagents-pi-history`.

- [ ] Test dry-run GC, unknown-key blocker, orphan binding grace, forget, recovery inspect/accept/rollback, CLI argument validation.
- [ ] Implement maintenance planner and human-only CLI.
- [ ] Update package bin and tests/baseline.
- [ ] Run `node --test packages/pi/test/file-history-maintenance.test.js`.

### Task 5: Documentation and final verification

**Files:**

- Modify: `AGENTS.md`, `packages/pi/README.md`, `README.md`, `README.zh-cn.md`, `README.ja.md`, `README.ko.md`, `README.tr.md`, `CHANGELOG.md`
- Test: existing documentation/package/architecture tests.

- [ ] Document opt-in enablement, transitions, storage, sensitive data, CLI, limits, and recovery.
- [ ] Update architecture surface baseline for the new Pi bin.
- [ ] Run formatting, focused Pi tests, documentation test, package-surface test, architecture-governance test, platform-path hygiene test.
