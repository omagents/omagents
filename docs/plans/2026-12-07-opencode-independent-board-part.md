# OpenCode Independent Board Part Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the OpenCode Job Board an independently owned text part so bootstrap and user text are never rewritten, one Board block is emitted, and replay is idempotent.

**Architecture:** Replace part concatenation with an upsert/remove of a dedicated Board part at the front of the last user message. Legacy embedded blocks are extracted once through the existing parser. Notification IDs are derived only from the owned part. V1 and V2 share the injector but pass different part-construction options.

**Tech Stack:** Node.js ESM, `node:test`, OpenCode V1 `experimental.chat.messages.transform`, OpenCode V2 `ctx.session.hook("context")`.

**Spec:** `docs/specs/2026-12-07-prompt-cache-optimization-design.md`

## Global Constraints

- Do not modify the pinned Superpowers package or its bootstrap/guard code.
- Do not add Board injection to V2 `compaction` or `generate`.
- Do not change V1 merged-hook order or V2 registration order.
- Do not add provider cache fields or claim cache benefits in this change.
- Preserve existing pending/injected/acknowledged timing for OpenCode.
- Preserve the OpenCode storage location and all recovery behavior.
- Git commits require explicit user authorization.
- Never overwrite the user's untracked review documents.

## Review Focus

- Replaying an already-transformed V1/V2 event must not duplicate the bootstrap or the Board.
- A legacy block without an end marker must preserve all surrounding text when extracted.
- A malformed or ambiguous sentinel must fail closed without deleting user text or advancing notification state.
- An empty Board must remove only the owned part and leave every other part byte-identical.
- V2 `compaction` must keep Superpowers bootstrap parity and the existing OmAgents state note without gaining a Board.

---

### Task 1: Insert and maintain a standalone Board part

**Files:**

- Modify: `packages/opencode/src/parallel.js:417-496`
- Modify: `packages/opencode/src/parallel.js:581-583`, `packages/opencode/src/parallel.js:866-868`
- Test: `tests/opencode-recovery.test.js`

**Interfaces:**

- Consumes: `buildOpenCodeJobBoardContext(board, sessionID)`, `JOB_BOARD_HEADING`, `JOB_BOARD_END`, `formatJobBoardBlock(boardText)`.
- Produces: `injectBoardIntoParts(board, sessionID, parts, { cloneReferencePart = false } = {})` with unchanged external callers.

- [ ] **Step 1: Write failing V1 independence and replay tests**

Add to `tests/opencode-recovery.test.js`:

```js
const BOOTSTRAP = "<EXTREMELY_IMPORTANT>\nYou have superpowers."
```

Create a V1 first user message with two parts:

```js
const message = {
  info: { id: "independence-message", role: "user", sessionID: "parent-v1" },
  parts: [
    { id: "bootstrap-part", type: "text", text: `${BOOTSTRAP}\n\ncontroller body` },
    { id: "original-part", type: "text", text: "original instructions" },
  ],
}
```

Launch a child, transform, and assert:

```js
assert.ok(message.parts[0].text.startsWith("### Background Job Board"))
assert.equal(message.parts[1].id, "bootstrap-part")
assert.ok(message.parts[1].text.startsWith(BOOTSTRAP))
assert.equal(message.parts[2].id, "original-part")
assert.equal(message.parts[2].text, "original instructions")
```

Transform the same array again and assert the same part count, the same bootstrap text, the same original text, and exactly one `SENTINEL: omagents-job-board-v1`.

- [ ] **Step 2: Run the new test to verify it fails**

Run: `node --test tests/opencode-recovery.test.js`

Expected: FAIL because the Board is prepended inside `parts[0].text` and there is no standalone part.

- [ ] **Step 3: Add owned-part helpers and rewrite the injector**

In `packages/opencode/src/parallel.js`, add:

```js
function isOwnedBoardPart(part) {
  if (part?.type !== "text" || typeof part.text !== "string") return false
  return (
    part.text.startsWith(JOB_BOARD_HEADING) &&
    part.text.includes("SENTINEL: omagents-job-board-v1") &&
    part.text.trimEnd().endsWith(JOB_BOARD_END)
  )
}

function createBoardPart(parts, block, cloneReferencePart) {
  if (!cloneReferencePart) return { type: "text", text: block }
  const reference = parts.find((part) => part?.type === "text")
  return reference ? { ...reference, type: "text", text: block } : { type: "text", text: block }
}
```

Rewrite `injectBoardIntoParts`:

```js
function injectBoardIntoParts(board, sessionID, parts, { cloneReferencePart = false } = {}) {
  const boardText = buildOpenCodeJobBoardContext(board, sessionID)
  const owned = parts.find(isOwnedBoardPart)
  if (owned) {
    if (boardText) owned.text = formatJobBoardBlock(boardText)
    else parts.splice(parts.indexOf(owned), 1)
  } else if (boardText) {
    parts.unshift(createBoardPart(parts, formatJobBoardBlock(boardText), cloneReferencePart))
  }

  const ownedAfter = parts.find(isOwnedBoardPart)
  const contextText = ownedAfter ? ownedAfter.text : ""
  const injectedIds = board
    .listPendingOutcomes(sessionID)
    .filter((job) => contextText.includes(`- ${job.alias} / ${job.hostTaskId} /`))
    .map((job) => job.id)
  if (injectedIds.length > 0) board.markInjected(injectedIds)
}
```

Call sites: V1 passes `{ cloneReferencePart: true }`; V2 keeps the default. Do not change notification timing.

- [ ] **Step 4: Update existing assertions that assume `content[0]` is merged**

Find every `content[0].text.includes(SENTINEL)` and every fixture that strips a Board from `content[0]`. Replace them with a helper that finds the owned Board part:

```js
function boardPart(message) {
  return message.content.find(
    (part) => part?.type === "text" && part.text?.startsWith("### Background Job Board")
  )
}
```

Assertions that the original instruction survives must inspect the non-Board text part explicitly.

- [ ] **Step 5: Run the focused tests to verify they pass**

Run: `node --test tests/opencode-recovery.test.js`

Expected: PASS with one Board part per message and byte-identical bootstrap/original text.

- [ ] **Step 6: Commit (only with explicit user authorization)**

```bash
git add packages/opencode/src/parallel.js tests/opencode-recovery.test.js
git commit -m "fix(opencode): give the job board its own text part"
```

---

### Task 2: Extract legacy blocks, remove empty Boards, and fail closed

**Files:**

- Modify: `packages/opencode/src/parallel.js:421-496`
- Test: `tests/opencode-recovery.test.js:623-652` plus new cases

**Interfaces:**

- Consumes: `replaceExistingJobBoard(text, boardText)` unchanged.
- Produces: legacy extraction inside `injectBoardIntoParts`; no new exported symbol.

- [ ] **Step 1: Write failing tests for legacy, empty, and malformed cases**

Add three tests:

1. **Legacy embedded block with end marker:** a message part text equal to `"original instructions\n\n" + oldBoardBlock`, where `oldBoardBlock` starts with `### Background Job Board`, contains the Sentinel and ends with `<!-- omagents-job-board-end -->`. After transform, assert a standalone Board part exists, the remaining text part equals `"original instructions"`, and exactly one sentinel exists across all parts.

2. **Legacy markerless active-only block:** text shaped as `oldActiveOnlyBlock + "\n\n" + "original instructions"` (block ends with a blank line, no end marker). After transform, assert the standalone Board exists and `original instructions` survives exactly once.

3. **Malformed block:** text containing the heading and sentinel but no end marker, no acknowledgement line, and no triple-newline terminator. Snapshot the full `parts` array by deep-cloning it, transform, and assert deep equality with the clone and `notificationState === "pending"`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test tests/opencode-recovery.test.js`

Expected: FAIL for the two legacy cases because the current injector leaves the block merged into the original part. The malformed case may already pass; it is a guard that must keep passing.

- [ ] **Step 3: Implement legacy extraction and removal**

Extend the non-owned branch:

```js
let legacyIndex = -1
for (let index = 0; index < parts.length; index += 1) {
  const part = parts[index]
  if (part?.type !== "text" || typeof part.text !== "string") continue
  if (!part.text.includes("SENTINEL: omagents-job-board-v1")) continue
  legacyIndex = index
  break
}

if (legacyIndex >= 0) {
  const part = parts[legacyIndex]
  const replaced = replaceExistingJobBoard(part.text, boardText)
  if (replaced === undefined) return
  part.text = replaced
  if (part.text === "") parts.splice(legacyIndex, 1)
  if (boardText) {
    parts.unshift(createBoardPart(parts, formatJobBoardBlock(boardText), cloneReferencePart))
  }
} else if (boardText) {
  parts.unshift(createBoardPart(parts, formatJobBoardBlock(boardText), cloneReferencePart))
}
```

Keep the original `replaceExistingJobBoard` parsing rules. Do not scan a non-text part. Do not rewrite a part that does not contain the sentinel.

- [ ] **Step 4: Adapt the existing sentinel-replacement test**

In `tests/opencode-recovery.test.js:623-652`, read the owned Board part with `boardPart(first.messages.at(-1))` instead of `content[0]`. Build the legacy input from the original instruction plus that Board text with the end marker removed. Assert the new standalone part contains only `second outcome`, the original instruction survives exactly once, and the notification state is `injected`.

- [ ] **Step 5: Run the focused tests to verify they pass**

Run: `node --test tests/opencode-recovery.test.js`

Expected: PASS for legacy extraction, empty removal, replay, and malformed fail-closed behavior.

- [ ] **Step 6: Commit (only with explicit user authorization)**

```bash
git add packages/opencode/src/parallel.js tests/opencode-recovery.test.js
git commit -m "fix(opencode): extract legacy board blocks without rewriting user text"
```

---

### Task 3: Cover full V2 composition and keep compaction/generate unchanged

**Files:**

- Modify: `tests/plugin-v2.test.js:59-143`, `tests/plugin-v2.test.js:380-460`
- Test: `tests/plugin-v2.test.js`

**Interfaces:**

- Consumes: `captured.sessionHooks[name]` arrays populated by the real `setupV2` composition.
- Produces: `runSessionHook(captured, name, event): Promise<void>` test helper that awaits every listener in registration order.

- [ ] **Step 1: Add the ordered hook helper and a failing composition test**

```js
async function runSessionHook(captured, name, event) {
  for (const hook of captured.sessionHooks[name] || []) await hook(event)
}
```

Build a normal V2 `context` event with first user content `[{ type: "text", text: "original request" }]` and run all context hooks. Assert:

```js
const content = event.messages[0].content
assert.ok(content[0].text.startsWith("### Background Job Board"))
assert.ok(content[1].text.startsWith("<EXTREMELY_IMPORTANT>\nYou have superpowers."))
assert.equal(content[2].text, "original request")
assert.equal(content.filter((part) => part.text?.includes(SENTINEL)).length, 1)
```

Run the same hooks again and assert the same structure, one bootstrap, one Board, and unchanged original text.

Run all `compaction` hooks and assert the Superpowers bootstrap exists, the OmAgents state note exists exactly once, and no Board sentinel exists. Run all `generate` hooks and assert bootstrap parity and no Board.

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test tests/plugin-v2.test.js`

Expected: FAIL because the Board is merged into the bootstrap part and the current test only calls the last context hook.

- [ ] **Step 3: Replace last-hook dispatch in existing tests**

Replace `captured.sessionHooks["context"].at(-1)` with `runSessionHook(captured, "context", event)`. Update the job-board assertion to find the owned Board part. Do not change production registration order.

- [ ] **Step 4: Assert no accidental Board scope**

Add assertions that no `compaction` or `generate` hook result contains `SENTINEL: omagents-job-board-v1`, and that the parallel engine registered no `compaction` hook of its own beyond the OmAgents state note registered by `index.js`.

- [ ] **Step 5: Run the focused suite to verify it passes**

```bash
node --check packages/opencode/src/index.js
node --check packages/opencode/src/parallel.js
node --test tests/plugin.test.js tests/plugin-v2.test.js tests/opencode-cli.test.js tests/opencode-recovery.test.js
```

Expected: PASS.

- [ ] **Step 6: Commit (only with explicit user authorization)**

```bash
git add tests/plugin-v2.test.js
git commit -m "test(opencode): exercise the full V2 board/bootstrap composition"
```

---

### Task 4: Update internal documentation and run the full gate

**Files:**

- Modify: `packages/opencode/AGENTS.md` if it describes merged injection
- Modify: `CHANGELOG.md`
- Test: `tests/documentation.test.js`

**Interfaces:**

- No code interface.

- [ ] **Step 1: Update the internal architecture note**

If `packages/opencode/AGENTS.md` or a nearby internal document says the Board is concatenated into the first text part, replace it with:

> The Board is an independently owned text part placed before the Superpowers bootstrap part in the last user message. The bootstrap and original user text are never rewritten. A legacy embedded block is extracted once; an empty Board removes only the owned part; malformed sentinel text fails closed.

Do not add a user-facing option or change installation instructions.

- [ ] **Step 2: Add the changelog entry**

Under `### Fixed`:

```markdown
- **OpenCode Job Board injection:** the Board is now a dedicated text part instead of being concatenated into the Superpowers bootstrap or user text. Replaying a transformed request no longer risks a duplicate bootstrap, legacy blocks are extracted without losing surrounding text, and an empty Board removes only its own part. This is a composition correctness fix, not a cache claim.
```

- [ ] **Step 3: Run the focused and documentation gates**

```bash
node --test tests/documentation.test.js
npm test
```

Expected: PASS.

- [ ] **Step 4: Run packed verification**

```bash
npm run pack:all
npm run test:packed
```

Expected: PASS for OpenCode V1/V2 packed probes.

- [ ] **Step 5: Commit (only with explicit user authorization)**

```bash
git add packages/opencode/AGENTS.md CHANGELOG.md
git commit -m "docs(opencode): describe the independent board part"
```

---

## Rollback

Revert only `packages/opencode/src/parallel.js`, the two OpenCode test files, and the documentation files above. No Core, DSH, Codex, dependency, or storage-format change is involved. Rollback must not delete a durable `job-board.json` or the user's existing review documents.
