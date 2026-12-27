import { test } from "node:test"
import assert from "node:assert/strict"

import { Context } from "@deepseek-ai/cordis"
import { scopeTarget } from "@deepseek-ai/dsh-scope"
import { SessionId } from "@deepseek-ai/dsh-session"
import { SubagentRunId } from "@deepseek-ai/dsh-subagent"
import { validateJsonSchemaValue } from "@deepseek-ai/dsh-tools"
import { JobBoard } from "@omagents/core"

import { createHealthRecords } from "../dist/host/health.js"
import { registerDshTools } from "../dist/host/register-tools.js"
import { createSubagentTracker } from "../dist/host/subagent-tracker.js"

function createBoard() {
  let now = 1_000
  let nextId = 0
  return {
    board: new JobBoard({
      profileId: "default",
      clock: () => now,
      idGenerator: () => `dsh-subagent-job-${++nextId}`,
    }),
    setNow(value) {
      now = value
    },
  }
}

function parent(id = "parent-1") {
  return { id: SessionId(id), session: { id: SessionId(id) }, status: "idle" }
}

function toolRegistry() {
  const definitions = new Map()
  return {
    definitions,
    register(definition) {
      definitions.set(definition.name, definition)
      return () => definitions.delete(definition.name)
    },
    guard(fn) {
      return (exec) => fn(exec)
    },
  }
}

function subagentService() {
  const interrupts = []
  const names = new Map()
  return {
    interrupts,
    names,
    interrupt(targetSessionId, authority) {
      interrupts.push({ targetSessionId, authority })
    },
    async resolveName(_caller, name) {
      const childId = names.get(name)
      if (!childId) throw new Error(`unknown subagent name "${name}"`)
      return SessionId(childId)
    },
  }
}

async function setup(t, { withTools = false } = {}) {
  const root = new Context()
  const tools = toolRegistry()
  const subagents = subagentService()
  root.provide("tools", tools)
  root.provide("subagents", subagents)
  t.after(() => root.fiber.dispose())
  const { board, setNow } = createBoard()
  const tracker = createSubagentTracker(root, board)
  t.after(() => tracker.dispose())
  await new Promise((resolve) => setImmediate(resolve))
  if (withTools)
    registerDshTools(
      root,
      board,
      tracker,
      createHealthRecords(() => [])
    )
  return { root, board, setNow, tracker, tools, subagents }
}

function emitStart(root, owner, { id, runId = `run-${id}`, local = true, provider = "spawn" }) {
  const info = {
    runId: SubagentRunId(runId),
    provider,
    parentSessionId: SessionId(owner.session.id),
    id: SessionId(id),
    local,
  }
  root.emit(scopeTarget(root.subagents, owner), "subagent/start", info)
  return info
}

function emitResult(root, owner, id, description = `Work on ${id}`, toolName = "subagent") {
  const exec = {
    callId: `call-${id}`,
    rootCallId: `call-${id}`,
    name: toolName,
    arguments: { description, prompt: `Complete ${description}` },
    agent: owner,
    signal: new AbortController().signal,
    token: Symbol(id),
  }
  // DSH 0.3 activation results carry the model-facing name only.
  const name = `worker-${id}`
  root.get("subagents").names.set(name, id)
  const result = {
    isError: false,
    value: { kind: "activation", name },
    content: [{ type: "text", text: `started subagent ${name}` }],
  }
  root.emit(scopeTarget(root.tools, owner), "tools/result", exec, result)
  // Child-name resolution is asynchronous, like the native catalog lookup.
  return new Promise((resolveTurn) => setImmediate(resolveTurn))
}

function emitEnd(root, owner, start, stopReason, lastAssistantMessage) {
  root.emit(scopeTarget(root.subagents, owner), "subagent/end", {
    ...start,
    stopReason,
    ...(lastAssistantMessage === undefined ? {} : { lastAssistantMessage }),
  })
}

test("native result/start correlation records the native child and maps completed output once", async (t) => {
  const { root, board } = await setup(t)
  const owner = parent()
  const start = emitStart(root, owner, { id: "child-complete" })
  await emitResult(root, owner, "child-complete", "Inspect lifecycle")

  const [job] = board.list()
  assert.ok(job)
  assert.equal(job.host, "dsh")
  assert.equal(job.hostTaskId, "child-complete")
  assert.equal(job.parentSessionId, "parent-1")
  assert.equal(job.childName, "child-complete")
  assert.equal(job.agent, "spawn")
  assert.equal(job.description, "Inspect lifecycle")
  assert.equal(job.executionState, "running")
  assert.equal(job.launch.admission, "admitted")
  assert.equal(job.launch.binding, "host-assigned")
  assert.equal(job.launch.hostAttemptId, "child-complete")

  emitEnd(root, owner, start, "completed", [{ type: "text", text: "Lifecycle verified" }])
  assert.equal(job.executionState, "completed")
  assert.equal(job.resultSummary, "Lifecycle verified")
  assert.equal(job.notificationState, "injected")
  assert.deepEqual(board.listPendingOutcomes("parent-1"), [])

  board.acknowledgeInjected("parent-1")
  const revision = board.revision
  emitEnd(root, owner, start, "completed", [{ type: "text", text: "Late detail" }])
  emitEnd(root, owner, start, "completed", [{ type: "text", text: "Late detail" }])
  assert.equal(job.executionState, "completed")
  assert.equal(job.resultSummary, "Lifecycle verified")
  assert.equal(job.notificationState, "acknowledged")
  assert.equal(board.revision, revision)

  emitEnd(root, owner, start, "error")
  assert.equal(job.executionState, "completed", "a different terminal state cannot regress")
})

test("an end with a missed start reconciles its in-memory job and backfills without reinjection", async (t) => {
  const { root, board } = await setup(t)
  const owner = parent()
  const job = board.registerLaunch({
    host: "dsh",
    hostTaskId: "missed-start",
    parentSessionId: "parent-1",
    childName: "missed-start",
    agent: "spawn",
    description: "Recover an already observed native end",
  })
  const end = {
    runId: SubagentRunId("missed-start-run"),
    provider: "spawn",
    id: SessionId("missed-start"),
    local: true,
  }
  emitEnd(root, owner, end, "completed")
  assert.equal(job.executionState, "completed")
  assert.equal(job.notificationState, "injected")

  emitEnd(root, owner, end, "completed", [{ type: "text", text: "Late native output" }])
  assert.equal(job.resultSummary, "Late native output")
  assert.equal(job.notificationState, "injected")
  const revision = board.revision
  emitEnd(root, owner, end, "completed", [{ type: "text", text: "Late native output" }])
  assert.equal(board.revision, revision)
})

test("a missed start followed by end-before-result creates exactly one terminal job", async (t) => {
  const { root, board } = await setup(t)
  const owner = parent()
  const end = {
    runId: SubagentRunId("orphan-end-run"),
    provider: "external",
    parentSessionId: SessionId(owner.session.id),
    id: SessionId("orphan-end-child"),
    local: false,
  }

  emitEnd(root, owner, end, "completed", [{ type: "text", text: "Orphan result" }])
  assert.equal(board.list().length, 0)
  await emitResult(root, owner, "orphan-end-child", "Correlate an orphan end")

  assert.equal(board.list().length, 1)
  const [job] = board.list()
  assert.equal(job.hostTaskId, "orphan-end-child")
  assert.equal(job.description, "Correlate an orphan end")
  assert.equal(job.executionState, "completed")
  assert.equal(job.resultSummary, "Orphan result")
  assert.equal(job.notificationState, "injected")

  const revision = board.revision
  await emitResult(root, owner, "orphan-end-child", "Duplicate activation result")
  emitEnd(root, owner, end, "completed", [{ type: "text", text: "Orphan result" }])
  assert.equal(board.list().length, 1)
  assert.equal(board.revision, revision)
  assert.equal(job.notificationState, "injected")
})

test("result-first correlation is parent-scoped and error/aborted outcomes stay authoritative", async (t) => {
  const { root, board } = await setup(t)
  const firstParent = parent("parent-a")
  const secondParent = parent("parent-b")
  await emitResult(root, firstParent, "first-child", "First parent's work")
  await emitResult(root, secondParent, "second-child", "Second parent's work")
  assert.equal(board.list().length, 0, "activation results wait for their matching lifecycle start")

  const second = emitStart(root, secondParent, {
    id: "second-child",
    runId: "run-second",
    local: false,
    provider: "external",
  })
  const first = emitStart(root, firstParent, { id: "first-child", runId: "run-first" })
  assert.equal(board.list().length, 2)
  const firstJob = board.get("dsh-subagent-job-2")
  const secondJob = board.get("dsh-subagent-job-1")
  assert.equal(firstJob.parentSessionId, "parent-a")
  assert.equal(secondJob.parentSessionId, "parent-b")
  assert.equal(secondJob.agent, "external")

  emitEnd(root, firstParent, first, "error", [{ type: "text", text: "Partial answer" }])
  emitEnd(root, secondParent, second, "aborted")
  assert.equal(firstJob.executionState, "failed")
  assert.equal(firstJob.resultSummary, "Partial answer")
  assert.equal(firstJob.error.code, "SUBAGENT_ERROR")
  assert.equal(secondJob.executionState, "cancelled")
  assert.equal(secondJob.notificationState, "injected")
})

test("accepted interruption enters cancelling, repeated tool calls do not interrupt twice, and settlement cancels", async (t) => {
  const { root, board, tools, subagents, tracker } = await setup(t, { withTools: true })
  const owner = parent()
  const start = emitStart(root, owner, { id: "child-cancel", local: false })
  await emitResult(root, owner, "child-cancel")
  const [job] = board.list()
  const cancel = tools.definitions.get("cancel_task")

  const first = await cancel.execute({ task_id: job.alias }, {})
  assert.equal(first.job.executionState, "cancelling")
  assert.equal(job.executionState, "cancelling")
  assert.equal(job.terminalAt, undefined)
  assert.deepEqual(subagents.interrupts, [
    {
      targetSessionId: "child-cancel",
      authority: { kind: "user" },
    },
  ])
  assert.deepEqual(validateJsonSchemaValue(cancel.output.schema, first), [])

  const revision = board.revision
  const repeated = await cancel.execute({ task_id: job.id }, {})
  assert.equal(repeated.job.executionState, "cancelling")
  assert.equal(board.revision, revision)
  assert.equal(subagents.interrupts.length, 1)

  emitEnd(root, owner, start, "aborted")
  assert.equal(job.executionState, "cancelled")
  const terminalRevision = board.revision
  const terminal = await cancel.execute({ task_id: job.alias }, {})
  assert.equal(terminal.job.executionState, "cancelled")
  assert.equal(board.revision, terminalRevision)
  assert.equal(subagents.interrupts.length, 1)

  const unknown = await cancel.execute({ task_id: "not-a-job" }, {})
  assert.equal(unknown.found, false)
  assert.equal(unknown.job, undefined)
  assert.equal(subagents.interrupts.length, 1)
  assert.deepEqual(validateJsonSchemaValue(cancel.output.schema, unknown), [])

  await tracker.cancel(job)
  assert.equal(subagents.interrupts.length, 1, "direct repeated cancellation is idempotent too")
})

test("a rejected Host interruption leaves the job running", async (t) => {
  const { root, board, subagents, tracker } = await setup(t)
  subagents.interrupt = () => {
    throw new Error("unauthorized parent")
  }
  const owner = parent()
  emitStart(root, owner, { id: "child-rejected" })
  await emitResult(root, owner, "child-rejected")
  const [job] = board.list()

  await assert.rejects(tracker.cancel(job), /unauthorized parent/)
  assert.equal(job.executionState, "running")
  assert.equal(job.cancelRequestedAt, undefined)
})

test("local interruption does not cancel descendants and query waits for their settlement", async (t) => {
  const { root, board, tracker, subagents } = await setup(t)
  const owner = parent()
  const local = emitStart(root, owner, { id: "local-parent", local: true })
  await emitResult(root, owner, "local-parent")
  const [job] = board.list()
  const childParent = parent("local-parent")
  const descendant = emitStart(root, childParent, { id: "local-grandchild", local: true })
  await emitResult(root, childParent, "local-grandchild")

  await tracker.cancel(job)
  assert.equal(job.executionState, "cancelling")
  assert.equal(subagents.interrupts.length, 1)
  assert.deepEqual((await tracker.query(job)).kind, "active")
  assert.equal(board.get("dsh-subagent-job-2").executionState, "running")

  emitEnd(root, childParent, descendant, "completed")
  assert.equal(job.executionState, "cancelling")
  emitEnd(root, owner, local, "aborted")
  assert.equal(job.executionState, "cancelled")
  assert.equal(board.get("dsh-subagent-job-2").executionState, "completed")
})

test("external one-shot cancellation settles only on subagent/end and cannot be resumed by recovery", async (t) => {
  const { root, board, tracker } = await setup(t)
  const owner = parent()
  const start = emitStart(root, owner, { id: "external-one-shot", local: false })
  await emitResult(root, owner, "external-one-shot")
  const [job] = board.list()
  await tracker.cancel(job)
  assert.equal(job.executionState, "cancelling")
  emitEnd(root, owner, start, "aborted")
  assert.equal(job.executionState, "cancelled")

  root.provide("agents", { get() {} })
  root.provide("sessionQuery", {
    async readSession(id) {
      const error = new Error(`session "${id}" not found`)
      error.code = "SESSION_QUERY_SESSION_NOT_FOUND"
      throw error
    },
  })
  const missing = board.registerLaunch({
    host: "dsh",
    hostTaskId: "external-missing",
    parentSessionId: "parent-1",
    agent: "external",
    description: "Unreadable external result",
  })
  assert.deepEqual(await tracker.query(missing), {
    kind: "missing",
    reason: 'session "external-missing" not found',
  })
})

test("subagent_fork activation is tracked and settled with its native outcome", async (t) => {
  const { root, board } = await setup(t)
  const owner = parent()
  const start = emitStart(root, owner, { id: "fork-child" })
  await emitResult(root, owner, "fork-child", "Fork a completed parent turn", "subagent_fork")
  const [job] = board.list()
  assert.equal(job.description, "Fork a completed parent turn")
  assert.equal(job.executionState, "running")
  emitEnd(root, owner, start, "completed", [{ type: "text", text: "fork result" }])
  assert.equal(job.executionState, "completed")
  assert.equal(job.resultSummary, "fork result")
})

test("workflow metadata correlates once and workflow/agent-end alone settles nothing", async (t) => {
  const { root, board } = await setup(t)
  const owner = parent()
  const start = emitStart(root, owner, { id: "workflow-child" })
  emitEnd(root, owner, start, "completed", [{ type: "text", text: "workflow result" }])
  root.emit(
    scopeTarget(root.subagents, owner),
    "workflow/agent-start",
    { id: "workflow-run" },
    { seq: 1, label: "Audit workflow", childId: "workflow-child" }
  )
  await new Promise((resolve) => setImmediate(resolve))
  const [job] = board.list()
  assert.equal(job.description, "Audit workflow")
  assert.equal(job.executionState, "completed")
  assert.equal(job.resultSummary, "workflow result")
  assert.equal(board.list().length, 1)

  root.emit(
    scopeTarget(root.subagents, owner),
    "workflow/agent-end",
    { id: "workflow-run-2" },
    { seq: 2, outcome: "completed", childId: "untracked-child" }
  )
  assert.equal(board.list().length, 1)
})

test("workflow metadata arriving before native start or end retains the parent scope", async (t) => {
  const { root, board } = await setup(t)
  const owner = parent()
  root.emit(
    scopeTarget(root.subagents, owner),
    "workflow/agent-start",
    { id: "workflow-early" },
    { seq: 1, label: "Early workflow", childId: "early-child" }
  )
  const start = emitStart(root, owner, { id: "early-child" })
  await new Promise((resolve) => setImmediate(resolve))
  const [job] = board.list()
  assert.equal(job.description, "Early workflow")
  assert.equal(job.parentSessionId, owner.session.id)
  assert.equal(job.executionState, "running")
  emitEnd(root, owner, start, "completed", [{ type: "text", text: "early result" }])
  assert.equal(job.executionState, "completed")

  root.emit(
    scopeTarget(root.subagents, owner),
    "workflow/agent-start",
    { id: "workflow-missed" },
    { seq: 2, label: "Missed start workflow", childId: "missed-child" }
  )
  emitEnd(
    root,
    owner,
    {
      id: "missed-child",
      runId: "missed-run",
      parentSessionId: owner.session.id,
      provider: "spawn",
      local: true,
    },
    "completed",
    [{ type: "text", text: "missed result" }]
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(board.list().length, 2)
  assert.equal(
    board.list().find((entry) => entry.hostTaskId === "missed-child").description,
    "Missed start workflow"
  )
  assert.equal(
    board.list().find((entry) => entry.hostTaskId === "missed-child").executionState,
    "completed"
  )
})

test("delayed capabilities activate once and disposal drops pending correlation without losing in-memory jobs", async (t) => {
  const root = new Context()
  t.after(() => root.fiber.dispose())
  const { board } = createBoard()
  const tracker = createSubagentTracker(root, board)
  const owner = parent()
  const tools = toolRegistry()
  const subagents = subagentService()
  root.provide("tools", tools)
  root.provide("subagents", subagents)
  await new Promise((resolve) => setImmediate(resolve))

  const start = emitStart(root, owner, { id: "pending-at-disposal" })
  tracker.dispose()
  tracker.dispose()
  await emitResult(root, owner, "pending-at-disposal")
  assert.equal(board.list().length, 0)
  emitEnd(root, owner, start, "completed")
  assert.equal(board.list().length, 0)

  const existing = board.registerLaunch({
    host: "dsh",
    hostTaskId: "existing-after-disposal",
    parentSessionId: "parent-1",
    agent: "spawn",
    description: "In-memory state survives listener cleanup",
  })
  const revision = board.revision
  emitStart(root, owner, { id: "existing-after-disposal" })
  emitEnd(root, owner, { id: "existing-after-disposal", runId: "late" }, "error")
  assert.equal(existing.executionState, "running")
  assert.equal(board.revision, revision)
  await assert.rejects(tracker.cancel(existing), /disposed/)
})
