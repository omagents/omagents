# DSH Commit-Confirmed Notification Delivery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Advance a recovered DSH outcome from `pending` to `injected` only after its complete block is present in the runtime snapshot committed to the owning parent session.

**Architecture:** Make DSH Board rendering pure, then observe the host's committed `user/message` runtime snapshot through `session/event`. The observer matches complete pending-outcome blocks against a fresh pure Board rendering and updates only Core notification state. Native direct settlement and `agent/turn-stopping` acknowledgement keep their current semantics.

**Tech Stack:** TypeScript, Cordis events, `@deepseek-ai/dsh-*` 0.2.2-rc.5, `node:test` via `tsx`.

**Spec:** `docs/specs/2026-12-07-prompt-cache-optimization-design.md`

## Global Constraints

- Do not change Core notification semantics, OpenCode adapter code, or any host dependency version.
- Keep `engines.dsh` at `>=0.2.2-rc.5 <0.2.3-0`; do not broaden it.
- New DSH dev dependencies must be exactly `0.2.2-rc.5` and locked by `npm install`.
- Tests must not require a model API key or make a public network call.
- Do not replace the real Cordis Loader smoke tests with direct `apply()` calls.
- Git commits require explicit user authorization.
- Never overwrite `docs/plans/2026-12-04-review-fixes.md` or `docs/specs/2026-12-04-review-fixes-design.md`.

## Review Focus

- A snapshot that contains only the outcome row, not `Objective`/`Result`/`Error`, must leave the outcome `pending`.
- A committed snapshot for another parent or another producer must never advance notification state.
- Repeated `assemble()` and `refreshContext()` calls must be byte-stable and revision-stable.
- Native direct settlement must stay `injected` without requiring a second Board rendering.
- Disposal must prevent late `session/event` delivery from mutating the Board.

---

### Task 1: Make DSH state-preservation rendering pure

**Files:**

- Modify: `packages/dsh/src/host/prompt.ts:93-110`
- Test: `packages/dsh/test/context.test.ts:93-163`, `packages/dsh/test/context.test.ts:283-364`

**Interfaces:**

- Consumes: `buildJobBoardContext(board, parentSessionId)` from `@omagents/core`.
- Produces: `buildDshStatePreservationContext(board: DshJobBoard, parentSessionId?: string): string` with no Board mutation.

- [ ] **Step 1: Rewrite the existing assertions to expect pure rendering**

In `packages/dsh/test/context.test.ts`, replace the immediate-`injected` expectations. Immediately before the first `assemble()` call, record `const initialRevision = board.revision`, then after `renderContextSnapshot(first)` assert:

```ts
assert.equal(finished.notificationState, "pending")
assert.equal(board.revision, initialRevision)
```

After the second `assemble()` and the `refreshContext(first, assemblyContext)` call, assert:

```ts
assert.equal(finished.notificationState, "pending")
assert.equal(board.revision, initialRevision)
assert.match(renderContextSnapshot(first), /Result: Useful result/)
assert.match(renderContextSnapshot(second), /Result: Useful result/)
assert.match(renderContextSnapshot(refreshed), /Result: Useful result/)
```

In the recovery test, replace `assert.equal(restored.notificationState, "injected")` after the first assembly with `assert.equal(restored.notificationState, "pending")`.

Also remove the old `assert.doesNotMatch(secondContext, /Result: Useful result/)`, the `injectedRevision` capture, and the `assert.deepEqual(board.listPendingOutcomes("parent-1"), [])` assertion. Replace the last one with:

```ts
assert.deepEqual(
  board.listPendingOutcomes("parent-1").map((job) => job.id),
  [finished.id]
)
```

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `npm run build --workspace @omagents/omagents-dsh && npm test --workspace @omagents/omagents-dsh -- context`

Expected: FAIL; the first assembly reports `injected` and the second snapshot no longer contains `Result: Useful result`.

- [ ] **Step 3: Remove mutation from `buildDshStatePreservationContext`**

Delete the `pending` lookup and the `board.markInjected(...)` block. The function becomes:

```ts
export function buildDshStatePreservationContext(
  board: DshJobBoard,
  parentSessionId?: string
): string {
  const boardContext =
    parentSessionId === undefined ? "" : buildJobBoardContext(board, parentSessionId)
  return boardContext
    ? `${DSH_STATE_PRESERVATION_NOTE}\n\n${boardContext}`
    : DSH_STATE_PRESERVATION_NOTE
}
```

Remove any now-unused import. Do not change `buildJobBoardContext`, the note text, or active-job rendering.

- [ ] **Step 4: Run the focused test to verify it passes**

Run: `npm test --workspace @omagents/omagents-dsh -- context`

Expected: PASS for the pure-rendering assertions; the recovery test now fails later because nothing marks the outcome injected. That remaining failure is addressed in Task 2.

- [ ] **Step 5: Commit (only with explicit user authorization)**

```bash
git add packages/dsh/src/host/prompt.ts packages/dsh/test/context.test.ts
git commit -m "fix(dsh): make job-board prompt rendering side-effect free"
```

---

### Task 2: Advance notification state from the committed runtime snapshot

**Files:**

- Modify: `packages/dsh/src/host/prompt.ts`
- Modify: `packages/dsh/src/host/register-context.ts:75-168`
- Test: `packages/dsh/test/context.test.ts`

**Interfaces:**

- Produces: `matchCommittedOutcomeIds(board: DshJobBoard, parentSessionId: string, sectionText: string): string[]`.
- Consumes: Cordis `session/event` payload `(session: Session, event: SessionEvent)`; only `event.type === "user/message"`.
- `registerDshContext(ctx, board, health?)` signature is unchanged.

- [ ] **Step 1: Write failing helper tests**

Add to `packages/dsh/test/context.test.ts`:

```ts
import { buildDshStatePreservationContext, matchCommittedOutcomeIds } from "../dist/host/prompt.js"
```

Create one board with a running job, one completed pending outcome (`description: "Recovered objective"`, `resultSummary: "Recovered result"`), and one outcome owned by `parent-2`. Assert:

```ts
const text = buildDshStatePreservationContext(board, "parent-1")
assert.deepEqual(matchCommittedOutcomeIds(board, "parent-1", text), [recovered.id])
assert.deepEqual(
  matchCommittedOutcomeIds(board, "parent-1", text.replace("  Result: Recovered result", "")),
  []
)
assert.deepEqual(matchCommittedOutcomeIds(board, "parent-2", text), [])
assert.deepEqual(matchCommittedOutcomeIds(board, "parent-1", "SENTINEL: omagents-job-board-v1"), [])
assert.deepEqual(
  matchCommittedOutcomeIds(board, "parent-1", text.replace(/Objective: Recovered objective/, "")),
  []
)
```

Assert active-only text returns `[]`. Assert a Core `job.id` that differs from `hostTaskId` still matches, because DSH renders Core IDs.

- [ ] **Step 2: Run the helper test to verify it fails**

Run: `npm test --workspace @omagents/omagents-dsh -- context`

Expected: FAIL with `matchCommittedOutcomeIds is not a function`.

- [ ] **Step 3: Implement `matchCommittedOutcomeIds`**

Add to `packages/dsh/src/host/prompt.ts`:

```ts
export function matchCommittedOutcomeIds(
  board: DshJobBoard,
  parentSessionId: string,
  sectionText: string
): string[] {
  if (!sectionText.includes("SENTINEL: omagents-job-board-v1")) return []
  const pending = board.listPendingOutcomes(parentSessionId)
  if (pending.length === 0) return []

  const expected = buildJobBoardContext(board, parentSessionId)
  const sectionStart = expected.indexOf("#### Pending outcomes")
  if (sectionStart < 0) return []
  const pendingSection = expected.slice(sectionStart)
  const rows = pending.map(
    (job) => `- ${job.alias} / ${job.id} / ${job.agent} / ${job.executionState}`
  )
  const matched: string[] = []

  for (const job of pending) {
    const row = `- ${job.alias} / ${job.id} / ${job.agent} / ${job.executionState}`
    const start = pendingSection.indexOf(row)
    if (start < 0) continue
    const laterRows = rows
      .map((candidate) => pendingSection.indexOf(candidate))
      .filter((index) => index > start)
    const trailer = pendingSection.indexOf(
      "Acknowledge completed jobs before your final response.",
      start
    )
    const endCandidates = [...laterRows, ...(trailer < 0 ? [] : [trailer]), pendingSection.length]
    const end = Math.min(...endCandidates)
    const block = pendingSection.slice(start, end).trimEnd()
    if (block.length > 0 && sectionText.includes(block)) matched.push(job.id)
  }
  return matched
}
```

The complete block is the row plus its `Objective` and applicable `Result`/`Error` lines. Do not classify a row-only match.

- [ ] **Step 4: Run the helper test to verify it passes**

Run: `npm test --workspace @omagents/omagents-dsh -- context`

Expected: PASS for all new helper assertions.

- [ ] **Step 5: Write failing observer tests**

In `packages/dsh/test/context.test.ts`, add a helper that dispatches a committed snapshot:

```ts
function committedSnapshotEvent(sectionText: string, parentSessionId = "parent-1") {
  return {
    type: "user/message" as const,
    seq: 1 as never,
    time: 1_000,
    data: {
      id: "snapshot-message" as never,
      role: "user" as const,
      content: [{ type: "text" as const, text: sectionText }],
      source: {
        kind: "runtime-context" as const,
        form: "snapshot" as const,
        sections: [{ name: DSH_JOB_BOARD_CONTEXT_NAME, text: sectionText }],
      },
    },
  }
}
```

Use `root.emit("session/event", Session.create(SessionId("parent-1")), committedSnapshotEvent(text))`. Assert:

- matching committed snapshot marks the outcome `injected`;
- `Objective` removal leaves it `pending`;
- another parent and a snapshot without `omagents:job-board-state` cause no transition;
- an ordinary `{ kind: "user" }` source causes no transition;
- live load, health reports `ready`.

- [ ] **Step 6: Run the observer test to verify it fails**

Run: `npm test --workspace @omagents/omagents-dsh -- context`

Expected: FAIL; no listener advances the outcome.

- [ ] **Step 7: Register the commit observer**

In `register-context.ts`, inside `activate(inner)` after the `systemPrompt.context` registration, push a disposer:

```ts
disposers.push(
  inner.on("session/event", (session, event) => {
    if (event?.type !== "user/message") return
    const data = event.data as {
      source?: { kind?: string; form?: string; sections?: Array<{ name?: string; text?: unknown }> }
    }
    if (data?.source?.kind !== "runtime-context" || data.source.form !== "snapshot") return
    const section = data.source.sections?.find(
      (entry) => entry?.name === DSH_JOB_BOARD_CONTEXT_NAME && typeof entry.text === "string"
    )
    if (!section) return
    try {
      const ids = matchCommittedOutcomeIds(board, session.id, section.text as string)
      if (ids.length > 0) board.markInjected(ids)
      clearCommitFailure()
    } catch (error) {
      reportCommitFailure(error)
    }
  })
)
```

Add `ERR_DSH_CONTEXT_COMMIT` diagnostics with the same fail-contained pattern as `ERR_DSH_CONTEXT_ASSEMBLY`. `clearCommitFailure()` removes only that code; a later successful matching snapshot clears it. Never reject the AgentLoop request.

- [ ] **Step 8: Update the recovery test to commit a snapshot**

In the recovery test, after the first assembly and before the turn boundary, dispatch the committed snapshot built with `buildDshStatePreservationContext(board, "parent-1")`. Assert `injected` only after that dispatch, `acknowledged` after `agent/turn-stopping`, and no pending outcome on the next assembly.

- [ ] **Step 9: Run the focused suite to verify it passes**

Run: `npm run build --workspace @omagents/omagents-dsh && npm test --workspace @omagents/omagents-dsh -- context`

Expected: PASS, including disposal coverage. After `dispose()`, dispatching another matching snapshot must not change notification state.

Then run the existing lifecycle suite to prove native direct settlement is unchanged:

Run: `npm test --workspace @omagents/omagents-dsh -- subagent-lifecycle`

Expected: PASS; direct settlement still enters `injected` without a Board commit event.

- [ ] **Step 10: Commit (only with explicit user authorization)**

```bash
git add packages/dsh/src/host/prompt.ts packages/dsh/src/host/register-context.ts packages/dsh/test/context.test.ts
git commit -m "fix(dsh): confirm recovered outcomes at runtime snapshot commit"
```

---

### Task 3: Add the real AgentLoop boundary regression

**Files:**

- Create: `packages/dsh/test/agent-loop-boundary.test.ts`
- Modify: `packages/dsh/test/run.js:4-22`
- Modify: `packages/dsh/package.json` devDependencies

**Interfaces:**

- Consumes: `AgentLoop` (default export), `AgentRegistry` (`@deepseek-ai/dsh-agent`), `SessionStore` (`@deepseek-ai/dsh-session`), `SessionProjectionRegistry`, `LlmRuntime`, `ToolsService`, `SystemPrompt`.
- Produces: a deterministic fake `LlmAdapter` that captures every `GenerateOptions` without external I/O.

- [ ] **Step 1: Add aligned dev dependencies**

```bash
npm install --workspace @omagents/omagents-dsh --save-dev \
  @deepseek-ai/dsh-agent-loop@0.2.2-rc.5 \
  @deepseek-ai/dsh-llm@0.2.2-rc.5 \
  @deepseek-ai/dsh-session-projection@0.2.2-rc.5 \
  @deepseek-ai/dsh-tools@0.2.2-rc.5
```

Add `"agent-loop-boundary.test.ts"` to the `files` array in `packages/dsh/test/run.js` immediately after `"context.test.ts"`.

- [ ] **Step 2: Write the failing boundary test**

Create `packages/dsh/test/agent-loop-boundary.test.ts` that builds the real core stack on one `Context`:

```ts
await root.plugin(SessionProjectionRegistry)
await root.plugin(AgentRegistry)
await root.plugin(SessionStore)
await root.plugin(LlmRuntime)
await root.plugin(SystemPrompt, { includeHarnessIdentity: false })
await root.plugin(ToolsService)
await root.plugin(AgentLoop, {
  agents: { main: { provider: "fake", model: "fake-model" } },
})
```

Seed a durable Board with one completed pending outcome exactly as `context.test.ts` does, open it, call `registerDshContext(root, board, health)`, and register a fake adapter:

```ts
class FakeAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  async *stream(options: GenerateOptions) {
    this.requests.push(options)
    yield { type: "block-start", index: 0, blockType: "text" }
    yield { type: "text-delta", index: 0, text: "done" }
    yield { type: "block-end", index: 0, block: { type: "text", text: "done" } }
    yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } }
    yield { type: "finish", reason: { kind: "stop" } }
  }
}
root.llm.registerAdapter(["fake"], adapter)
```

Create the agent with `root.agents.createAgent(root, { sessionId: SessionId("agent-loop-parent"), agentOptions: { provider: "fake", model: "fake-model" } })`, then drive one turn with `createUserMessage({ content: [{ type: "text", text: "run" }], source: { kind: "user" } })` through the live `followup()` face and await `whenIdle()`.

Assert, in this order:

```ts
const recovered = board.get(seeded.id)
assert.equal(recovered.notificationState, "injected") // at stream entry, before turn-stopping
assert.match(latestRuntimeSnapshot(adapter.requests.at(-1)), /Recovered parent outcome/)
assert.match(latestRuntimeSnapshot(adapter.requests.at(-1)), /Result: Recovered result/)
assert.equal(recovered.notificationState, "acknowledged") // after whenIdle
```

`latestRuntimeSnapshot` scans `options.messages` for the last message whose `source.kind === "runtime-context"` and `source.form === "snapshot"`, then reads only the `omagents:job-board-state` section.

Run a second turn and assert the latest snapshot has no `#### Pending outcomes` and no recovered description, while the state stays `acknowledged`.

- [ ] **Step 3: Run the boundary test to verify it fails against the old behavior**

Temporarily confirm the regression by checking the test against the pre-Task-2 implementation only if the branch contains it; otherwise confirm the test fails by removing the observer registration in a scratch edit and restoring it. Expected failure: the final committed snapshot no longer contains the recovered outcome because `preStep()` consumed it before `refreshContext()`.

- [ ] **Step 4: Run the boundary test against the fixed implementation**

Run: `npm run build --workspace @omagents/omagents-dsh && npm test --workspace @omagents/omagents-dsh -- agent-loop-boundary`

Expected: PASS with no API key. The test must not print credentials or call a provider.

- [ ] **Step 5: Commit (only with explicit user authorization)**

```bash
git add packages/dsh/package.json package-lock.json packages/dsh/test/run.js packages/dsh/test/agent-loop-boundary.test.ts
git commit -m "test(dsh): prove recovered outcomes survive the real AgentLoop"
```

---

### Task 4: Update documentation and run the full gate

**Files:**

- Modify: `packages/dsh/README.md:70`
- Modify: `packages/dsh/docs/job-board.md:23-25`
- Modify: `packages/dsh/AGENTS.md:25`
- Modify: `AGENTS.md:145`
- Modify: `CHANGELOG.md` (new entry under `Unreleased` or the next section created by the release owner)

**Interfaces:**

- No code interface.

- [ ] **Step 1: Replace the delivery wording**

Use this contract consistently:

> A recovered pending outcome becomes `injected` only when its complete ID and detail block are present in the runtime snapshot committed to the owning parent segment. The parent's native `agent/turn-stopping` boundary then acknowledges it. Direct native settlement retains its existing `injected` semantics.

Do not claim provider acknowledgement or a human read receipt. Keep the existing parent-isolation sentence.

- [ ] **Step 2: Add the changelog entry**

Under `### Fixed`, add:

```markdown
- **DSH recovered notification delivery:** a recovered outcome now becomes `injected` only after its complete block is present in the runtime snapshot committed to the owning parent session. Previously the first assembly marked it injected before the final refreshed snapshot, so a two-pass AgentLoop request could omit the notification entirely.
```

- [ ] **Step 3: Run documentation and focused tests**

```bash
node --test tests/documentation.test.js
npm run typecheck --workspace @omagents/omagents-dsh
npm run build --workspace @omagents/omagents-dsh && npm test --workspace @omagents/omagents-dsh
```

Expected: all PASS.

- [ ] **Step 4: Run the full repository gate**

```bash
npm test
npm run pack:all
npm run test:packed
npm run test:browser
```

Expected: all PASS. The browser gate remains local and model-key-free.

- [ ] **Step 5: Commit (only with explicit user authorization)**

```bash
git add AGENTS.md CHANGELOG.md packages/dsh/AGENTS.md packages/dsh/README.md packages/dsh/docs/job-board.md
git commit -m "docs(dsh): document commit-confirmed notification delivery"
```

---

## Rollback

Revert only the DSH adapter, test, package, and documentation files listed above. This change has no Core, OpenCode, or Codex dependency. Rollback must not delete a durable `job-board.json`.
