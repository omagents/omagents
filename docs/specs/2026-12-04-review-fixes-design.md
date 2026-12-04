# Review Fixes: Clean-Room Pruning, Bounded Diagnostics, JSONC Parsing

Date: 2026-12-04

## Intent

Fix the three concrete issues confirmed by the repository review:

1. Stale packed/browser clean rooms are never pruned and can exhaust the system
   temporary filesystem.
2. Persistence diagnostics grow without a bound while the job store keeps
   failing to write.
3. The OpenCode installer rejects valid JSONC containing trailing comments,
   block comments, or trailing commas.

The implementation is performed on DeepSeek Flash. The completed diff is
reviewed independently by the Kimi (`doopai/kimi`) model before handoff.

## Goals

- Bound clean-room disk usage without deleting a clean room owned by a live
  process.
- Bound both store and job-board diagnostic lists while retaining a count of
  repeated failures.
- Parse the JSONC forms OpenCode users commonly write without adding a runtime
  dependency.
- Add regression tests for every fixed behavior.

## Non-Goals

- No changes to `parallel_status` legacy/canonical counting.
- No changes to search-provider validation, redaction, tool-name rendering,
  frontmatter parsing, or completion-notice parsing.
- No migration of existing job-board snapshots or configuration files.
- No new npm dependency.

## Approaches

### 1. Clean-room pruning

Chosen: keep the system temporary root, write an owner marker into each new
clean room, and prune same-prefix sibling directories before preparing a new
one. A directory is preserved when its owner PID is alive, or when an ownerless
directory is newer than the age limit (6 hours by default). Only real
directories directly under the configured temporary root are considered;
symlinks and unrelated names are never followed or removed. Pruning is
best-effort and never blocks a build.

Rejected: moving clean rooms into the repository (breaks source isolation), or
deleting only the previous summary (cannot clean orphaned roots).

### 2. Diagnostic bounding

Chosen: coalesce repeated failures with the same `operation`, `phase`, and
`message` into one diagnostic carrying `occurrences` and `lastAt`. Each list is
hard-capped at 100 entries. Existing `cause`, `code`, `message`, `backupPath`,
and phase behavior is preserved; the first cause remains the sticky failure.
The OpenCode serializer exposes the new count fields additively.

Rejected: cap-only (still churns through equivalent failures), or first-failure
only (loses distinct phase information).

### 3. JSONC parsing

Chosen: a self-contained two-pass scanner in the OpenCode installer. The first
pass removes `//` and `/* ... */` comments only outside strings, preserving
newlines. The second removes trailing commas only outside strings. The input
BOM is stripped. The resulting JSON is parsed with `JSON.parse`; a malformed
document still exits non-zero without rewriting the original config.

Rejected: adding `jsonc-parser` (dependency and lockfile cost for one config
read), or improving only the error message (does not accept valid JSONC).

## Design Details

### `scripts/packed-harness.js`

- Export `pruneStaleCleanRooms({ base, keep, now, maxAgeMs, isProcessAlive })`
  for direct tests.
- Default `base` remains `OMAGENTS_TEST_TMP ?? os.tmpdir()`.
- Default maximum age is six hours.
- New clean rooms contain `.omagents-owner.json` with `{ pid, startedAt }`.
- `prepareCleanRoom()` prunes before packing and passes the currently recorded
  summary root (when readable) as a keep entry.
- A live owner always wins over age. An unreadable/missing marker falls back to
  directory mtime. Failed per-directory removal emits a warning and continues.

### `packages/core/src/storage/json-job-store.js`

- Repeated identical write failures update the existing diagnostic rather than
  appending.
- Store diagnostics are capped at 100; a corrupt-store diagnostic is retained
  preferentially when trimming is required.
- Coalesced diagnostics gain `occurrences` and `lastAt`.

### `packages/core/src/job-board/job-board.js`

- Persistence failures use the same signature-based coalescing.
- Board-owned diagnostics are capped at 100.
- `diagnostics` continues to merge store and board diagnostics and to suppress
  a board duplicate whose cause was already recorded by the store.

### `packages/opencode/src/job-presenters.js`

- Include `occurrences` and `lastAt` in serialized diagnostics when present.

### `packages/opencode/bin/install.js`

- Add internal `parseJsonc()` with string-aware comment and trailing-comma
  removal plus BOM handling.
- Replace the current full-line-comment fallback with `parseJsonc()`.

## Verification

- New root test: stale clean-room pruning, live-owner preservation, unrelated
  entries untouched, symlinks untouched.
- New Core tests: repeated failure coalescing and hard caps in both store and
  board; corrupt diagnostics retained.
- Extended OpenCode CLI tests: whole-line comments, trailing comments, block
  comments, trailing commas, comment markers inside strings, escaped strings,
  and BOM. Verify invalid JSON leaves the file unchanged.
- Run targeted suites, then `npm test`, formatting, `npm run pack:all`, and
  `npm run test:packed` because the harness changes affect packed verification.
- Final diff review uses `doopai/kimi`.