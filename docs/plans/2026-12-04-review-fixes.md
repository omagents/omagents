# Review Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix stale clean-room accumulation, unbounded persistence diagnostics, and incomplete JSONC parsing.

**Architecture:** Keep each fix inside its current ownership boundary: temporary environment lifecycle in `scripts/packed-harness.js`, Core diagnostic retention in its store/board, and OpenCode config parsing in its installer. Add focused regression tests before each implementation.

**Tech Stack:** Node.js ESM, `node:test`, filesystem APIs, no new dependencies.

**Spec:** `docs/specs/2026-12-04-review-fixes-design.md`

## Global Constraints

- Do not alter `parallel_status` legacy/canonical counts.
- Do not alter search-provider validation, redaction, tool-name rendering, frontmatter parsing, or completion-notice parsing.
- No new runtime dependency.
- Preserve Linux, macOS, and Windows behavior.
- Do not commit or otherwise mutate Git without explicit user authorization.
- Use `TMPDIR=/home/duanhongyi/.cache/omagents-review-tmp` for verification while `/tmp` is near capacity.
- Final diff review must use the `doopai/kimi` model.

## Review Focus

- A clean-room owned by a live process must never be deleted, even when old.
- Symlinks and unrelated temporary entries must never be followed or removed.
- JSONC comment markers inside strings and escaped quotes must survive parsing.
- Repeated equal failures must stay visible through `occurrences` without growing the list.
- A corrupt-store diagnostic must survive write-failure trimming.

---

### Task 1: Prune stale clean rooms safely

**Files:**
- Modify: `scripts/packed-harness.js:1-35`, `scripts/packed-harness.js:341-349`
- Create: `tests/clean-room-cleanup.test.js`

**Interfaces:**
- Consumes: `os.tmpdir()`, `fs.mkdtempSync`, `fs.readdirSync`.
- Produces:
  - `export const CLEAN_ROOM_PREFIX = "omagents-clean-room-"`
  - `export const CLEAN_ROOM_OWNER_FILE = ".omagents-owner.json"`
  - `export const DEFAULT_CLEAN_ROOM_MAX_AGE_MS = 6 * 60 * 60 * 1000`
  - `export function createCleanRoomRoot({ base, prefix, pid, now } = {}): string`
  - `export function pruneStaleCleanRooms({ base, keep, now, maxAgeMs, isProcessAlive, warn } = {}): string[]`
  - `prepareCleanRoom()` uses `createCleanRoomRoot()` and calls `pruneStaleCleanRooms()` before packing.

- [ ] **Step 1: Write the failing test**

Create `tests/clean-room-cleanup.test.js` with:

```js
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import {
  CLEAN_ROOM_OWNER_FILE,
  CLEAN_ROOM_PREFIX,
  createCleanRoomRoot,
  pruneStaleCleanRooms,
} from "../scripts/packed-harness.js"

function tempBase(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-prune-test-"))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  return base
}

function makeDirectory(base, name, mtimeMs) {
  const directory = path.join(base, name)
  fs.mkdirSync(directory)
  fs.utimesSync(directory, mtimeMs / 1000, mtimeMs / 1000)
  return directory
}

test("clean-room pruning keeps live owners, kept roots, recent roots, and unrelated entries", (t) => {
  const base = tempBase(t)
  const now = 10_000_000
  const old = now - 10_000
  const stale = makeDirectory(base, `${CLEAN_ROOM_PREFIX}stale`, old)
  const live = makeDirectory(base, `${CLEAN_ROOM_PREFIX}live`, old)
  const kept = makeDirectory(base, `${CLEAN_ROOM_PREFIX}kept`, old)
  const recent = makeDirectory(base, `${CLEAN_ROOM_PREFIX}recent`, now)
  const unrelated = makeDirectory(base, "unrelated", old)
  const target = makeDirectory(base, "symlink-target", old)
  fs.writeFileSync(
    path.join(live, CLEAN_ROOM_OWNER_FILE),
    JSON.stringify({ pid: 4242, startedAt: old })
  )
  const link = path.join(base, `${CLEAN_ROOM_PREFIX}link`)
  let linked = true
  try {
    fs.symlinkSync(target, link, "dir")
  } catch (error) {
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error
    linked = false
  }

  const removed = pruneStaleCleanRooms({
    base,
    keep: [kept],
    now: () => now,
    maxAgeMs: 5_000,
    isProcessAlive: (pid) => pid === 4242,
    warn: () => {},
  })

  assert.deepEqual(removed, [stale])
  assert.equal(fs.existsSync(stale), false)
  for (const preserved of [live, kept, recent, unrelated, target]) {
    assert.equal(fs.existsSync(preserved), true, `${preserved} must be preserved`)
  }
  if (linked) assert.equal(fs.existsSync(link), true, "symlink entries must not be followed or removed")
})

test("clean-room roots record their owner", (t) => {
  const base = tempBase(t)
  const cleanRoot = createCleanRoomRoot({
    base,
    pid: 1234,
    now: () => 5_000,
  })
  assert.equal(fs.existsSync(cleanRoot), true)
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(cleanRoot, CLEAN_ROOM_OWNER_FILE), "utf8")),
    { pid: 1234, startedAt: 5_000 }
  )
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `TMPDIR=/home/duanhongyi/.cache/omagents-review-tmp node --test tests/clean-room-cleanup.test.js`

Expected: FAIL because the exported helpers do not exist.

- [ ] **Step 3: Implement the helpers and wire `prepareCleanRoom()`**

In `scripts/packed-harness.js`:

- Add the exported constants and helpers listed in Interfaces.
- `createCleanRoomRoot()` creates a real directory under `base` with `mkdtempSync`, writes the owner marker, and returns the directory.
- `pruneStaleCleanRooms()` scans only direct entries whose names start with the prefix; skips `keep`; preserves live owners; preserves entries whose effective timestamp is within `maxAgeMs`; removes stale real directories; warns and continues on removal errors.
- Effective timestamp is `owner.startedAt` when valid, otherwise directory `mtimeMs`.
- Compare keep entries with `path.resolve()`.
- Replace the old `temporaryRoot("omagents-clean-room-")` call with `createCleanRoomRoot()`.
- At the start of `prepareCleanRoom()`, read the previous summary root when possible and call `pruneStaleCleanRooms({ keep: [previousRoot] })`.

- [ ] **Step 4: Run the test to verify it passes**

Run: `TMPDIR=/home/duanhongyi/.cache/omagents-review-tmp node --test tests/clean-room-cleanup.test.js`

Expected: PASS.

---

### Task 2: Bound and coalesce store diagnostics

**Files:**
- Modify: `packages/core/src/storage/json-job-store.js:19-42`, `packages/core/src/storage/json-job-store.js:44-68`, `packages/core/src/storage/json-job-store.js:110-120`
- Test: `packages/core/test/json-job-store.test.js`

**Interfaces:**
- Consumes: existing `#diagnostics`, `#clock`, `#recordWriteFailure()`.
- Produces: diagnostics with optional `occurrences` and `lastAt`; store diagnostics length never exceeds 100; corrupt-store diagnostics survive write-failure trimming.

- [ ] **Step 1: Write the failing tests**

Append to `packages/core/test/json-job-store.test.js`:

```js
test("equivalent write failures coalesce into one bounded diagnostic", async (t) => {
  const directory = await createTempDirectory(t)
  const blocker = join(directory, "blocker")
  await fs.writeFile(blocker, "not a directory")
  const store = new JsonJobStore({
    filePath: join(blocker, "jobs.json"),
    clock: () => 1_000,
  })

  for (let revision = 1; revision <= 5; revision += 1) {
    await assert.rejects(store.save(createSnapshot({ revision })))
  }

  assert.equal(store.diagnostics.length, 1)
  assert.equal(store.diagnostics[0].code, "ERR_JOB_STORE_WRITE")
  assert.equal(store.diagnostics[0].occurrences, 5)
  assert.equal(store.diagnostics[0].lastAt, 1_000)
})

test("store diagnostics cap write failures but retain corrupt-store diagnostics", async (t) => {
  const directory = await createTempDirectory(t)
  const filePath = join(directory, "jobs.json")
  await fs.writeFile(filePath, "{invalid")
  const store = new JsonJobStore({ filePath, clock: () => 2_000 })
  await store.load()

  for (let version = 2; version <= 106; version += 1) {
    await assert.rejects(store.save({ version, revision: version, jobs: [] }))
  }

  assert.equal(store.diagnostics.length, 100)
  assert.ok(store.diagnostics.some((entry) => entry.code === "ERR_JOB_STORE_CORRUPT"))
  assert.ok(store.diagnostics.every((entry) => entry.occurrences >= 1))
})
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `TMPDIR=/home/duanhongyi/.cache/omagents-review-tmp node --test packages/core/test/json-job-store.test.js`

Expected: FAIL because equivalent failures are appended and `occurrences`/`lastAt` are absent.

- [ ] **Step 3: Implement coalescing and capping**

In `JsonJobStore`:

- Introduce an internal 100-entry limit.
- Add a private append helper used by corrupt-load and write-failure paths.
- Coalesce on `code + operation + phase + message`, updating `occurrences` and `lastAt` while retaining the first `cause`.
- When trimming, remove the oldest non-`ERR_JOB_STORE_CORRUPT` entry first.
- Keep `#writeFailure` sticky semantics unchanged.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `TMPDIR=/home/duanhongyi/.cache/omagents-review-tmp node --test packages/core/test/json-job-store.test.js`

Expected: PASS.

---

### Task 3: Bound and coalesce job-board diagnostics

**Files:**
- Modify: `packages/core/src/job-board/job-board.js:60-68`, `packages/core/src/job-board/job-board.js:330-344`
- Modify: `packages/opencode/src/job-presenters.js:9-17`
- Test: `packages/core/test/recovery.test.js`
- Create: `tests/job-presenters.test.js`

**Interfaces:**
- Consumes: Task 2 diagnostic fields.
- Produces: board-owned diagnostics with `occurrences` and `lastAt`; board list capped at 100; OpenCode serialization includes both fields when present.

- [ ] **Step 1: Write the failing board tests**

Append to `packages/core/test/recovery.test.js`:

```js
test("equivalent board persistence failures coalesce into one diagnostic", async () => {
  const store = new MemoryStore()
  let nextId = 0
  const board = await JobBoard.open({
    store,
    clock: () => 9_000,
    idGenerator: () => `coalesced-${nextId++}`,
  })
  store.save = () => Promise.reject(new Error("persistent write failure"))

  for (let index = 0; index < 5; index += 1) {
    board.registerLaunch({
      host: "host-a",
      hostTaskId: `coalesced-${index}`,
      parentSessionId: "parent-1",
      agent: "explore",
    })
    await assert.rejects(board.flush(), /persistent write failure/)
  }

  const diagnostics = board.diagnostics.filter(
    (entry) => entry.code === "ERR_JOB_BOARD_PERSIST"
  )
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0].occurrences, 5)
  assert.equal(diagnostics[0].lastAt, 9_000)
})

test("board persistence diagnostics stay capped", async () => {
  const store = new MemoryStore()
  let nextId = 0
  let nextFailure = 0
  const board = await JobBoard.open({
    store,
    clock: () => 9_000,
    idGenerator: () => `capped-${nextId++}`,
  })
  store.save = () => Promise.reject(new Error(`distinct failure ${nextFailure++}`))

  for (let index = 0; index < 105; index += 1) {
    board.registerLaunch({
      host: "host-a",
      hostTaskId: `capped-${index}`,
      parentSessionId: "parent-1",
      agent: "explore",
    })
    await assert.rejects(board.flush(), /distinct failure/)
  }

  assert.equal(board.diagnostics.length, 100)
})
```

Create `tests/job-presenters.test.js` with:

```js
import assert from "node:assert/strict"
import { test } from "node:test"

import { buildLegacyParallelStatus } from "../packages/opencode/src/job-presenters.js"

test("OpenCode diagnostics serialization exposes coalesced counts", () => {
  const board = {
    revision: 1,
    now: () => 1_000,
    list: () => [],
    diagnostics: [
      {
        code: "ERR_JOB_BOARD_PERSIST",
        operation: "save",
        message: "persistent write failure",
        occurrences: 3,
        lastAt: 900,
      },
    ],
  }

  const status = buildLegacyParallelStatus(board)
  assert.deepEqual(status.diagnostics, [
    {
      code: "ERR_JOB_BOARD_PERSIST",
      message: "persistent write failure",
      operation: "save",
      occurrences: 3,
      lastAt: 900,
    },
  ])
})
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `TMPDIR=/home/duanhongyi/.cache/omagents-review-tmp node --test packages/core/test/recovery.test.js tests/job-presenters.test.js`

Expected: FAIL because board failures are appended and serialization omits the new fields.

- [ ] **Step 3: Implement board coalescing, capping, and serialization**

In `JobBoard`:

- Coalesce on `code + operation + message`, updating `occurrences` and `lastAt`.
- Retain the first `cause`.
- Cap board-owned diagnostics at 100 by removing the oldest entry.
- Preserve the existing merged view and store-cause suppression.

In `serializeDiagnostic()`:

- Add `occurrences` and `lastAt` only when each is present.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `TMPDIR=/home/duanhongyi/.cache/omagents-review-tmp node --test packages/core/test/recovery.test.js tests/job-presenters.test.js`

Expected: PASS.

---

### Task 4: Parse JSONC safely in the OpenCode installer

**Files:**
- Modify: `packages/opencode/bin/install.js:38-57`
- Test: `tests/opencode-cli.test.js`

**Interfaces:**
- Consumes: existing `setupOpencode()` flow and config discovery.
- Produces: internal `parseJsonc(raw): unknown`; valid JSONC installs successfully; invalid input leaves the original file unchanged.

- [ ] **Step 1: Write the failing CLI tests**

Append to `tests/opencode-cli.test.js`:

```js
test("OpenCode CLI accepts comments, trailing commas, BOM, and comment markers in strings", (t) => {
  const tempProject = makeTempDir(t, "omagents-opencode-project-")
  const tempHome = makeTempDir(t, "omagents-opencode-home-")
  const configPath = path.join(tempProject, "opencode.jsonc")
  fs.writeFileSync(
    configPath,
    `\uFEFF{
  // full-line comment
  "plugin": ["@omagents/omagents"], /* block comment */
  "settings": {
    "url": "https://example.test/a//b",
    "literal": "/* keep this */",
    "escaped": "quote: \\" // not a comment",
  },
  "list": [1, 2,],
}
`,
    "utf8"
  )

  const result = runCli([], { cwd: tempProject, home: tempHome })
  assertSuccess(result)

  const config = JSON.parse(fs.readFileSync(configPath, "utf8"))
  assert.deepEqual(config.plugin, ["@omagents/omagents"])
  assert.equal(config.websearch, false)
  assert.deepEqual(config.settings, {
    url: "https://example.test/a//b",
    literal: "/* keep this */",
    escaped: 'quote: " // not a comment',
  })
  assert.deepEqual(config.list, [1, 2])
})

test("OpenCode CLI leaves invalid JSONC unchanged", (t) => {
  const tempProject = makeTempDir(t, "omagents-opencode-project-")
  const tempHome = makeTempDir(t, "omagents-opencode-home-")
  const configPath = path.join(tempProject, "opencode.jsonc")
  const invalid = '{\n  "plugin": [\n}\n'
  fs.writeFileSync(configPath, invalid, "utf8")

  const result = runCli([], { cwd: tempProject, home: tempHome })
  assert.notEqual(result.status, 0)
  assert.equal(fs.readFileSync(configPath, "utf8"), invalid)
})
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `TMPDIR=/home/duanhongyi/.cache/omagents-review-tmp node --test tests/opencode-cli.test.js`

Expected: FAIL on trailing/block comments and trailing commas; invalid file preservation already passes.

- [ ] **Step 3: Implement `parseJsonc()` and use it**

In `packages/opencode/bin/install.js`:

- Strip one leading BOM.
- First pass removes `//` and `/* ... */` comments only outside strings, preserving newlines.
- Respect backslash escapes inside strings.
- Second pass removes commas followed only by whitespace before `}` or `]`, outside strings.
- Parse the result with `JSON.parse`.
- Use `parseJsonc(raw)` as the fallback after the direct `JSON.parse(raw)` attempt.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `TMPDIR=/home/duanhongyi/.cache/omagents-review-tmp node --test tests/opencode-cli.test.js`

Expected: PASS.

---

### Task 5: Full verification and Kimi review

**Files:**
- No product changes expected.

- [ ] **Step 1: Run targeted suites**

Run:

```bash
TMPDIR=/home/duanhongyi/.cache/omagents-review-tmp node --test \
  tests/clean-room-cleanup.test.js \
  tests/job-presenters.test.js \
  tests/opencode-cli.test.js \
  packages/core/test/json-job-store.test.js \
  packages/core/test/recovery.test.js
```

Expected: all tests pass.

- [ ] **Step 2: Run the full unit gate**

Run: `TMPDIR=/home/duanhongyi/.cache/omagents-review-tmp npm test`

Expected: exit 0, no failing suites.

- [ ] **Step 3: Check formatting**

Run: `npm run format:check`

Expected: all matched files use Prettier style.

- [ ] **Step 4: Run packed verification**

Run:

```bash
TMPDIR=/home/duanhongyi/.cache/omagents-review-tmp npm run pack:all
TMPDIR=/home/duanhongyi/.cache/omagents-review-tmp npm run test:packed
```

Expected: both exit 0; packed probes pass.

- [ ] **Step 5: Request final review from Kimi**

Dispatch a fresh `general` subagent with model `doopai/kimi` and a review-only prompt covering:

- The complete `git diff`.
- The spec and this plan.
- Clean-room deletion safety and cross-platform behavior.
- Diagnostic coalescing/cap invariants.
- JSONC parser string/comment/trailing-comma edge cases.
- Test adequacy and any missed regression.

The Kimi reviewer must not modify files. Address valid findings, rerun affected tests, then report the final result.