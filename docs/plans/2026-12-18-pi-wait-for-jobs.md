# Pi Blocking Job Wait Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Pi-only explicit job waiting with live, token-free TUI progress plus lightweight wake-on-idle so background research needs neither `sleep` polling nor mandatory turn blocking.

**Architecture:** A focused wait module reads the existing Core Board, subscribes to revisions, emits partial tool results for Pi's fallback renderer, and returns one compact outcome. A second focused controller observes native `agent_start`/`agent_settled` and sends a small control message only for an idle TUI parent with pending outcomes; the Board note remains the only result-body channel.

**Tech Stack:** Node.js ESM, Typebox, Core `JobBoard.subscribe()`, Pi `registerTool()`/`onUpdate`, `node:test`.

**Spec:** `docs/specs/2026-12-18-pi-wait-for-jobs-design.md`

## Global Constraints

- Pi only: do not change OpenCode, Codex, DSH, or Core Board behavior.
- Never import Pi host packages or `pi-tui`; use the fallback text renderer, maximum 10 lines.
- Partial results must never contain result bodies and must not replace the Board note delivery path.
- Default timeout `120000` ms; clamp explicit values to `[1000, 900000]` ms. Refresh on revisions, a 15-second heartbeat, and at most once per 500 ms.
- Abort stops only the wait; never cancel children or infer success from inactivity.
- Default selection is the calling parent's current running/cancelling jobs, captured once. Explicit IDs must belong to that parent.
- No `mode` or `statusRefreshMs` parameter. Wake only an idle TUI parent through native `agent_settled`/`sendMessage`; never push full result bodies or wake on startup/non-TUI.
- All code, comments, logs, tool descriptions, and agent-facing prompts are English; conversational responses follow the user's input language.
- Update every README language in the same change. Do not commit without explicit user authorization.

## Review Focus

- No active jobs: return `no-active` with any pending outcomes and a next action, never spin (Task 1, Step 1).
- Abort and timeout: clean every timer/subscription and leave jobs running (Tasks 1–2).
- Revision bursts: coalesce partial output without delaying final settlement (Task 1, Step 1).
- More than eight jobs: preserve a self-sufficient first line within 10 total lines (Task 1, Step 1).
- Unknown, cross-parent, or isolated-Board jobs: fail clearly or disclose isolation (Task 1, Step 1).

---

### Task 1: Deterministic Wait Engine

**Files:**
- Create: `packages/pi/src/wait.js`
- Test: `packages/pi/test/wait.test.js`

**Interfaces:**
- Consumes: Core `buildParallelStatus(board, { parentSessionId })`, Core `board.get/list/subscribe`, and the Pi board adapter's `.board` and `.persistence`.
- Produces:
  ```js
  export async function waitForJobs({
    core, board, parentSessionId, jobIds, timeoutMs,
    signal, onUpdate, timers = globalThis,
  }) // -> { text, details, isError? }

  // details: {
  //   reason: "settled" | "timeout" | "aborted" | "no-active",
  //   persistence: "durable" | "isolated",
  //   jobs: [{ alias, executionState, elapsedSeconds }],
  //   stillRunning: string[], pendingOutcomes: string[]
  // }
  ```
  `timers` may supply `now`, `setTimeout`, `clearTimeout`, `setInterval`, and `clearInterval`; omitted functions use platform defaults.

- [ ] **Step 1: Write failing engine tests**

  Use a real Core `JobBoard` and a manual scheduler, never wall-clock sleeps. Cover:
  1. A Board with no active jobs resolves immediately as `no-active`; a terminal pending outcome is named together with the next workflow action, and no timer starts.
  2. A running job emits an initial partial result, resolves `settled` after `markTerminal()`, emits another partial result, and excludes its result body.
  3. Advancing the manual deadline returns `timeout`, lists the alias in `stillRunning`, says timeout is not failure, and leaves the job running.
  4. `AbortController` returns `aborted`, leaves the job running, and clears all manual timers/subscriptions.
  5. Unknown and cross-parent IDs reject with the offending IDs; already-terminal explicit IDs return `settled` immediately.
  6. An isolated adapter reports `persistence: "isolated"` and explains process-local visibility.
  7. Nine jobs produce no partial text over 10 lines; the first line contains active/terminal counts, and overflow uses `+N more`.
  8. A synchronous revision burst coalesces intermediate partials but still emits final settlement; advancing 15 seconds emits a heartbeat, while byte-identical payloads are skipped.
  9. Omitting `timeoutMs` uses 120000; `0` clamps to 1000 and a value above 900000 clamps to 900000.

- [ ] **Step 2: Run tests to verify they fail**

  Run: `node --test packages/pi/test/wait.test.js`
  Expected: FAIL because `../src/wait.js` does not exist.

- [ ] **Step 3: Implement `waitForJobs()` in `packages/pi/src/wait.js`**

  Subscribe before the first read, snapshot selected job IDs, and re-read authoritative Core state on each notification. Stream `{ content: [{ type: "text", text }], details }` through `onUpdate`; use one header plus at most eight job rows and one overflow row. Return final text through the same formatter with reason-specific guidance. Clear timers and unsubscribe in `finally`; `unref()` intervals where supported. Throw validation errors for unknown/cross-parent IDs rather than waiting.

- [ ] **Step 4: Run the engine and existing Pi tests**

  Run: `node --test packages/pi/test/wait.test.js && npm test --workspace @omagents/omagents-pi`
  Expected: all tests pass; no test hangs from leaked timers.

- [ ] **Step 5: Commit only if explicitly authorized**

  Proposed commit: `feat(pi): add deterministic background job waiting`.

### Task 2: Pi Tool Registration and Wait-Only Turn Guidance

**Files:**
- Modify: `packages/pi/src/tools.js`
- Modify: `packages/pi/src/extension.js`
- Modify: `packages/pi/src/board.js`
- Modify: `packages/pi/src/contract.js`
- Test: `packages/pi/test/extension.test.js`
- Test: `packages/pi/test/contract.test.js`

**Interfaces:**
- Consumes: Task 1 `waitForJobs()` and its `{ text, details }` result.
- Produces: registered `wait_for_jobs({ jobIds?: string[], timeoutMs?: number })`; `registerPiTools()` additionally accepts optional `waitTimers` passed from extension `options.waitTimers` for tests.

- [ ] **Step 1: Write failing registration and integration tests**

  Update the expected parent tools to `cancel_task`, `parallel_status`, `subagent`, `wait_for_jobs`; child-role sessions still have none. Test:
  1. Launch through `subagent`, start `wait_for_jobs`, then fake-runner exit resolves `settled` and emits at least two partial results.
  2. Aborting the tool signal returns `aborted` and leaves `runner.last.cancelled === 0`.
  3. Unknown/cross-parent IDs return `isError: true` instead of throwing out of the tool.
  4. `subagent` description/result, Board context text, and `buildPiContract()` all require `wait_for_jobs` before ending a wait-only turn and prohibit `sleep` polling; `parallel_status` remains authoritative.

- [ ] **Step 2: Run tests to verify they fail**

  Run: `node --test packages/pi/test/extension.test.js packages/pi/test/contract.test.js`
  Expected: FAIL on the missing fourth tool and missing guidance.

- [ ] **Step 3: Register the tool and update guidance**

  In `tools.js`, add Typebox parameters, resolve the parent exactly as existing tools do, call `waitForJobs()` with `timers: waitTimers`, and convert validation failures to an error tool result. Pass `options.waitTimers` through `extension.js`. Update `subagent` launch text, `board.js` `contextBlock()`, and the Pi contract with the same no-other-work rule; do not change notification states or message injection.

- [ ] **Step 4: Run Pi tests**

  Run: `npm test --workspace @omagents/omagents-pi`
  Expected: all Pi tests pass, including the original Board/context/cancellation suite.

- [ ] **Step 5: Commit only if explicitly authorized**

  Proposed commit: `feat(pi): guide wait-only turns through wait_for_jobs`.

### Task 3: Wake-on-Idle, Pi Skills, Packed Surface, and Documentation

**Files:**
- Create: `packages/pi/src/wake.js`
- Modify: `packages/pi/src/extension.js`, `packages/pi/src/board.js`
- Test: `packages/pi/test/extension.test.js`, `packages/pi/test/board.test.js`, `packages/pi/test/contract.test.js`
- Modify: `packages/core/skills/deep-research/SKILL.pi.md`
- Modify: `packages/core/skills/hyperplan/SKILL.pi.md`
- Modify: `scripts/test-packed-installs.js`
- Modify: `AGENTS.md`, `packages/pi/AGENTS.md`, `packages/pi/README.md`
- Modify: `README.md`, `README.zh-cn.md`, `README.ja.md`, `README.ko.md`, `README.tr.md`
- Modify: `CHANGELOG.md`
- Test: `tests/skills.test.js`, `tests/documentation.test.js`

**Interfaces:**
- Consumes: Task 2 public tool name and behavior.
- Produces: a wake-on-idle controller, synchronized user/agent guidance, and a packed-install assertion for the four-tool Pi surface.

- [ ] **Step 1: Write failing skill and documentation assertions**

  Assert both Pi skill overrides offer `wait_for_jobs` for joins, allow a TUI turn to end with wake-on-idle, and reject `sleep` polling. Assert deep-research `no-active` means continue the workflow. Add lifecycle tests for busy/no-wake, idle single-wake, pending-set coalescing, non-TUI disablement, send failure fallback, and no startup wake. Extend documentation guards for all README languages, Pi agent guides, and the English-code/user-language-response rule. Change the packed tool list expectation to include `wait_for_jobs`.

- [ ] **Step 2: Run assertions to verify they fail**

  Run: `node --test packages/pi/test/extension.test.js packages/pi/test/board.test.js packages/pi/test/contract.test.js tests/skills.test.js tests/documentation.test.js`
  Expected: FAIL on missing wake behavior and final Pi guidance.

- [ ] **Step 3: Update skills and documentation**

  Implement `createPiWake()` and a terminal callback from `createPiBoard()`, then wire native `agent_start`, `agent_settled`, `context`, and shutdown through the extension. Send one lightweight `omagents-board-wakeup` only for an idle TUI parent with pending outcomes; dedupe in-flight wakes and degrade to passive delivery on failure. Update skills to offer joins or safe TUI turn exit while prohibiting `sleep`. Document the four reasons, 120-second default, live updates, abort-without-cancel, wake scope, and language rule without cache-hit/token-saving claims. Add an `[Unreleased]` changelog entry and preserve unrelated cache-probe edits.

- [ ] **Step 4: Run focused and full unit verification**

  Run: `node --test packages/pi/test/extension.test.js packages/pi/test/board.test.js packages/pi/test/contract.test.js tests/skills.test.js tests/documentation.test.js && npm test`
  Expected: focused tests pass. Full suite has no new failures; on the current checkout, only the four pre-existing cache-probe replay failures caused by OpenCode 2.5.1 versus `@opencode/ai` 2.4.5 may remain.

- [ ] **Step 5: Verify the real packed extension**

  Run: `npm run pack:all && npm run test:packed`
  Expected: all five aligned tarballs build and packed probes pass, including the Pi four-tool surface and 31 materialized skills.

- [ ] **Step 6: Review the final diff and commit only if explicitly authorized**

  Check `git diff --check`, confirm no cache-probe or other user files are included, and review README parity. Proposed commit: `docs: describe Pi blocking job waits`.
