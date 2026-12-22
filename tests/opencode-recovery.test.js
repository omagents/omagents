import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { importModule } from "./import-module.js"
import { removeTempProfile } from "./remove-temp-profile.js"

const ROOT = path.resolve(import.meta.dirname, "..")
const PARALLEL_PATH = path.join(ROOT, "packages", "opencode", "src", "parallel.js")
const SENTINEL = "SENTINEL: omagents-job-board-v1"
const BOOTSTRAP = "<OmAgents_Skill_Routing>"

function boardPart(message) {
  return message.content.find(
    (part) => part?.type === "text" && part.text?.startsWith("### Background Job Board")
  )
}

function useTemporaryStorage(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-opencode-recovery-"))
  const previousDataHome = process.env.XDG_DATA_HOME
  const previousShell = process.env.SHELL
  process.env.XDG_DATA_HOME = directory
  process.env.SHELL = "omagents-test-shell"
  t.after(async () => {
    if (previousDataHome === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previousDataHome
    if (previousShell === undefined) delete process.env.SHELL
    else process.env.SHELL = previousShell
    await removeTempProfile(directory)
  })
  return path.join(directory, "opencode", "storage", "omagents", "job-board.json")
}

function createEventChannel() {
  const queue = []
  const waiters = new Set()
  let finished = false
  let failure
  const notify = () => {
    for (const resolve of waiters) resolve()
    waiters.clear()
  }
  return {
    push(event) {
      queue.push(event)
      notify()
    },
    end() {
      finished = true
      notify()
    },
    fail(error) {
      failure = error
      finished = true
      notify()
    },
    subscribe({ signal } = {}) {
      signal?.addEventListener("abort", notify, { once: true })
      return {
        async *[Symbol.asyncIterator]() {
          while (true) {
            if (queue.length > 0) {
              yield queue.shift()
              continue
            }
            if (failure) throw failure
            if (finished || signal?.aborted) return
            await new Promise((resolve) => waiters.add(resolve))
          }
        },
      }
    },
  }
}

function makeV2Context(filePath, { getSession, interrupt, boardServiceClient } = {}) {
  const captured = { tools: new Map(), commands: [], toolHooks: {}, sessionHooks: {} }
  const events = createEventChannel()
  const interruptions = []
  const ctx = {
    omagents: {
      jobStorePath: filePath,
      ...(boardServiceClient ? { boardServiceClient } : {}),
    },
    tool: {
      transform: async (cb) => cb({ add: (tool) => captured.tools.set(tool.name, tool) }),
      hook: async (name, cb) => (captured.toolHooks[name] ||= []).push(cb),
    },
    session: {
      hook: async (name, cb) => (captured.sessionHooks[name] ||= []).push(cb),
      get: getSession || (async ({ sessionID }) => ({ id: sessionID, status: "running" })),
      interrupt: async (request) => {
        interruptions.push(request)
        if (interrupt) return await interrupt(request)
        return { interrupted: true }
      },
      prompt: async () => {},
    },
    command: {
      list: async () => [],
      transform: async (cb) => cb({ add: (command) => captured.commands.push(command) }),
    },
    event: { subscribe: events.subscribe },
  }
  return { ctx, captured, events, interruptions }
}

async function openServiceClient(filePath, host = "opencode-v2") {
  const core = await importModule(path.join(ROOT, "packages", "core", "src", "index.js"))
  const profileRoot = path.dirname(path.dirname(filePath))
  const profileId = core.resolveBoardServicePaths(profileRoot).profileId
  return core.createBoardServiceClient({ profileRoot, host, profileId })
}

async function launchV2(
  captured,
  {
    child,
    parent = "parent-v2",
    agent = "explore",
    description = child,
    followUp = false,
    status = "running",
    output,
  }
) {
  captured.lastParent = parent
  await captured.toolHooks["execute.before"][0]({
    tool: "subagent",
    sessionID: parent,
    id: `call-${child}`,
    input: {
      agent,
      description,
      prompt: description,
      ...(followUp ? { sessionID: child } : {}),
    },
  })
  await captured.toolHooks["execute.after"][0]({
    tool: "subagent",
    sessionID: parent,
    id: `call-${child}`,
    status: "completed",
    result: {
      metadata: { sessionID: child, status },
      ...(output === undefined ? {} : { output: { output } }),
    },
  })
}

async function statusV2(captured, sessionId = captured.lastParent ?? "parent-v2") {
  const result = await captured.tools
    .get("parallel_status")
    .execute({ session_id: sessionId }, { sessionID: sessionId })
  return JSON.parse(result.content)
}

async function contextV2(captured, sessionID, text, extraMessages = [], { requestKind } = {}) {
  const event = {
    sessionID,
    system: [],
    messages: [...extraMessages, { role: "user", content: [{ type: "text", text }] }],
    ...(requestKind === undefined ? {} : { requestKind }),
  }
  await captured.sessionHooks.context.at(-1)(event)
  return event
}

async function idleV2(captured, sessionID) {
  const hook = captured.sessionHooks["experimental.idle"]?.at(-1)
  assert.equal(typeof hook, "function", "normal parent pre-idle hook is registered")
  await hook({ sessionID, background: false })
}

async function drainV2Events() {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

function completionNotice(child, state = "completed", body = "done", { id, native = false } = {}) {
  return {
    ...(id ? { id } : {}),
    ...(native ? { origin: "native" } : {}),
    role: "user",
    content: [
      {
        type: "text",
        text: `<subagent sessionID="${child}" state="${state}" description="job">${body}</subagent>`,
      },
    ],
  }
}

function readStore(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"))
}

async function waitFor(predicate, message = "condition") {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = await predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(`Timed out waiting for ${message}`)
}

async function waitForStoreJobs(filePath, children) {
  return waitFor(
    () => {
      try {
        const snapshot = readStore(filePath)
        const jobs = Array.isArray(snapshot) ? snapshot : snapshot.jobs
        return children.every((child) =>
          jobs?.some((job) => (job.hostTaskId ?? job.taskID) === child)
        )
          ? snapshot
          : undefined
      } catch {
        return undefined
      }
    },
    `persisted jobs: ${children.join(", ")}`
  )
}

function jobByHostId(status, child) {
  return status.tasks.find(
    (job) => job.id === child || job.alias === child || job.description === child
  )
}

function makeV1Context(filePath, { getSession, boardServiceClient } = {}) {
  const aborts = []
  return {
    aborts,
    ctx: {
      omagents: {
        jobStorePath: filePath,
        ...(boardServiceClient ? { boardServiceClient } : {}),
      },
      client: {
        session: {
          abort: async (request) => aborts.push(request),
          get: getSession || (async ({ path: { id } }) => ({ data: { id, status: "running" } })),
        },
      },
    },
  }
}

async function launchV1(hooks, { child, parent = "parent-v1", state = "running" }) {
  await hooks["tool.execute.before"](
    { tool: "task", sessionID: parent, callID: `call-${child}` },
    { args: { subagent_type: "explore", description: child, background: true } }
  )
  await hooks["tool.execute.after"](
    { tool: "task", sessionID: parent, callID: `call-${child}` },
    { output: `<task id="${child}" state="${state}"></task>` }
  )
}

function v1Message(child, state, id, body = "done") {
  return {
    info: { id, role: "user", sessionID: "parent-v1" },
    parts: [
      {
        id: `part-${id}`,
        type: "text",
        synthetic: true,
        text: `<task id="${child}" state="${state}"><task_result>${body}</task_result></task>`,
      },
    ],
  }
}

async function transformV1(hooks, messages) {
  const output = { messages }
  await hooks["experimental.chat.messages.transform"]({ sessionID: "parent-v1" }, output)
  return output
}

async function statusV1(hooks) {
  return JSON.parse(await hooks.tool.parallel_status.execute({}, { sessionID: "parent-v1" }))
}

test("V2 cancellation waits for authoritative lifecycle settlement", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured, events, interruptions } = makeV2Context(filePath)
  const cleanup = await setupParallelV2(ctx)
  const child = "v2-cancel-child"
  try {
    await launchV2(captured, { child })
    const tuiPath = path.join(path.dirname(filePath), "tui-state.json")
    const runningTui = JSON.parse(fs.readFileSync(tuiPath, "utf8"))
    assert.equal(runningTui.running, 1)
    assert.equal(runningTui.jobs[0].state, "running")
    const launched = jobByHostId(await statusV2(captured), child)
    const accepted = await captured.tools
      .get("cancel_task")
      .execute({ task_id: launched.alias }, { sessionID: "parent-v2" })
    assert.match(accepted.content, /Cancellation requested/i)
    assert.equal(interruptions.length, 1)
    assert.equal(jobByHostId(await statusV2(captured), child).executionState, "cancelling")
    assert.equal(JSON.parse(fs.readFileSync(tuiPath, "utf8")).jobs[0].state, "cancelling")

    events.push({
      type: "session.execution.interrupted",
      data: { sessionID: child, reason: "user" },
    })
    await waitFor(
      async () => jobByHostId(await statusV2(captured), child)?.executionState === "cancelled"
    )
    assert.equal(jobByHostId(await statusV2(captured), child).executionState, "cancelled")
  } finally {
    await cleanup?.()
  }
  const persisted = readStore(filePath)
  assert.equal(persisted.jobs[0].executionState, "cancelled")
  assert.equal(persisted.jobs[0].notificationState, "pending")
})

test("V1 cancellation waits for authoritative lifecycle settlement", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { createParallelHooks } = await importModule(PARALLEL_PATH)
  const { ctx, aborts } = makeV1Context(filePath)
  const hooks = createParallelHooks(ctx)
  t.after(() => hooks.dispose?.().catch(() => {}))
  const child = "v1-cancel-child"
  await launchV1(hooks, { child })
  const accepted = await hooks.tool.cancel_task.execute(
    { task_id: child },
    { sessionID: "parent-v1" }
  )
  assert.match(accepted, /Cancellation requested/i)
  assert.equal(aborts.length, 1)
  assert.equal(jobByHostId(await statusV1(hooks), child).executionState, "cancelling")

  await hooks.event({
    event: { type: "session.execution.interrupted", properties: { sessionID: child } },
  })
  assert.equal(jobByHostId(await statusV1(hooks), child).executionState, "cancelled")
})

test("V1 duplicate completion notices inject one outcome", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { createParallelHooks } = await importModule(PARALLEL_PATH)
  const { ctx } = makeV1Context(filePath)
  const hooks = createParallelHooks(ctx)
  t.after(() => hooks.dispose?.().catch(() => {}))
  const child = "v1-duplicate-child"
  await launchV1(hooks, { child })
  const first = await transformV1(hooks, [
    v1Message(child, "completed", "message-1", "first result"),
  ])
  const second = await transformV1(hooks, [
    v1Message(child, "completed", "message-2", "duplicate result"),
  ])
  const count = (output) =>
    output.messages.at(-1).parts.filter((part) => part.text?.includes(SENTINEL)).length
  assert.equal(count(first), 1)
  assert.equal(count(second), 0)
  assert.equal(jobByHostId(await statusV1(hooks), child).resultPreview, "first result")
  await waitFor(() => {
    try {
      const snapshot = readStore(filePath)
      return (
        !Array.isArray(snapshot) &&
        snapshot.jobs.find((job) => job.hostTaskId === child)?.notificationState === "injected"
      )
    } catch {
      return false
    }
  }, "persisted V1 outcome")
})

test("V1 Board occupies its own part and stays byte-identical on replay", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { createParallelHooks } = await importModule(PARALLEL_PATH)
  const { ctx } = makeV1Context(filePath)
  const hooks = createParallelHooks(ctx)
  t.after(() => hooks.dispose?.().catch(() => {}))
  const child = "v1-independent-board-child"
  await launchV1(hooks, { child })

  const message = {
    info: { id: "independence-message", role: "user", sessionID: "parent-v1" },
    parts: [
      { id: "bootstrap-part", type: "text", text: `${BOOTSTRAP}\n\ncontroller body` },
      { id: "original-part", type: "text", text: "original instructions" },
    ],
  }

  await transformV1(hooks, [message])

  assert.ok(message.parts[0].text.startsWith("### Background Job Board"))
  assert.equal(message.parts[1].id, "bootstrap-part")
  assert.ok(message.parts[1].text.startsWith(BOOTSTRAP))
  assert.equal(message.parts[2].id, "original-part")
  assert.equal(message.parts[2].text, "original instructions")

  const bootstrapBefore = message.parts[1].text
  const originalBefore = message.parts[2].text
  await transformV1(hooks, [message])

  assert.equal(message.parts.length, 3)
  assert.equal(message.parts[1].text, bootstrapBefore)
  assert.equal(message.parts[2].text, originalBefore)
  assert.equal(
    message.parts.filter((part) => part.text?.includes(SENTINEL)).length,
    1,
    "exactly one V1 Board sentinel"
  )
  await waitForStoreJobs(filePath, [child])
})

test("legacy error and reconciled labels are adapter serializations", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { createParallelHooks } = await importModule(PARALLEL_PATH)
  const { ctx } = makeV1Context(filePath)
  const hooks = createParallelHooks(ctx)
  t.after(() => hooks.dispose?.().catch(() => {}))
  const child = "v1-error-child"
  await launchV1(hooks, { child })
  await transformV1(hooks, [v1Message(child, "error", "error-message", "host failure")])
  assert.equal(jobByHostId(await statusV1(hooks), child).executionState, "failed")

  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "parent-v1" } } })
  assert.equal(jobByHostId(await statusV1(hooks), child).notificationState, "acknowledged")
  await waitFor(() => {
    try {
      const snapshot = readStore(filePath)
      return (
        !Array.isArray(snapshot) &&
        snapshot.jobs.find((job) => job.hostTaskId === child)?.notificationState === "acknowledged"
      )
    } catch {
      return false
    }
  }, "acknowledged Core outcome")
  const persisted = readStore(filePath)
  const failed = persisted.jobs.find((job) => job.hostTaskId === child)
  assert.equal(failed.executionState, "failed")
  assert.equal(failed.notificationState, "acknowledged")
})

test("V2 duplicate completion notices retain one current outcome across primary contexts", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured } = makeV2Context(filePath)
  const cleanup = await setupParallelV2(ctx)
  const child = "v2-duplicate-child"
  try {
    await launchV2(captured, { child })
    const first = await contextV2(captured, "parent-v2", "first turn", [
      completionNotice(child, "completed", "first result"),
    ])
    const second = await contextV2(captured, "parent-v2", "second turn", [
      completionNotice(child, "completed", "duplicate result"),
    ])
    const count = (event) =>
      event.messages.at(-1).content.filter((part) => part.text?.includes(SENTINEL)).length
    assert.equal(count(first), 1)
    assert.equal(count(second), 1)
    assert.ok(boardPart(second.messages.at(-1)).text.includes("first result"))
    assert.equal(boardPart(second.messages.at(-1)).text.includes("duplicate result"), false)
    assert.equal(jobByHostId(await statusV2(captured), child).resultPreview, "first result")
  } finally {
    await cleanup?.()
  }
})

test("V2 follow-up rounds stay native-only and never regress the initial outcome", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured } = makeV2Context(filePath)
  const cleanup = await setupParallelV2(ctx)
  const child = "v2-follow-up-child"
  try {
    await launchV2(captured, { child })
    await contextV2(captured, "parent-v2", "first round", [
      completionNotice(child, "completed", "first result"),
    ])
    const initial = await statusV2(captured)
    assert.equal(jobByHostId(initial, child).resultPreview, "first result")

    await launchV2(captured, { child, followUp: true, description: "follow up" })
    await contextV2(captured, "parent-v2", "second round", [
      completionNotice(child, "completed", "first result"),
      completionNotice(child, "completed", "second result"),
    ])
    const current = await statusV2(captured)
    assert.equal(current.total, 1, "follow-ups must not duplicate the child job")
    assert.equal(
      current.scopeProjectionHash,
      initial.scopeProjectionHash,
      "native-only follow-ups must not rewrite the Board"
    )
    assert.equal(jobByHostId(current, child).executionState, "completed")
    assert.equal(jobByHostId(current, child).resultPreview, "first result")
  } finally {
    await cleanup?.()
  }
})

test("restart reconciles running records through host queries", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const activeChild = "v2-restart-active"
  const missingChild = "v2-restart-missing"
  const unreadableChild = "v2-restart-unreadable"
  const first = makeV2Context(filePath)
  const firstCleanup = await setupParallelV2(first.ctx)
  try {
    await launchV2(first.captured, { child: activeChild })
    await launchV2(first.captured, { child: missingChild })
    await launchV2(first.captured, { child: unreadableChild })
  } finally {
    await firstCleanup?.()
  }
  await waitForStoreJobs(filePath, [activeChild, missingChild, unreadableChild])

  const restarted = makeV2Context(filePath, {
    getSession: async ({ sessionID }) => {
      if (sessionID === activeChild) return { id: sessionID, status: "running" }
      if (sessionID === unreadableChild) throw new Error("host result permissions denied")
      return null
    },
  })
  const restartedCleanup = await setupParallelV2(restarted.ctx)
  try {
    const status = await statusV2(restarted.captured)
    assert.equal(jobByHostId(status, activeChild).executionState, "running")
    assert.equal(jobByHostId(status, missingChild).executionState, "interrupted")
    assert.equal(jobByHostId(status, missingChild).error.code, "HOST_MISSING")
    assert.equal(jobByHostId(status, unreadableChild).executionState, "interrupted")
    assert.equal(jobByHostId(status, unreadableChild).error.code, "HOST_UNREADABLE")
    const injected = await contextV2(restarted.captured, "parent-v2", "resume")
    assert.ok(boardPart(injected.messages.at(-1)).text.includes(SENTINEL))
    assert.match(boardPart(injected.messages.at(-1)).text, /interrupted/)
  } finally {
    await restartedCleanup?.()
  }
  const persisted = readStore(filePath)
  assert.equal(
    persisted.jobs.find((job) => job.hostTaskId === activeChild).executionState,
    "running"
  )
  assert.equal(
    persisted.jobs.find((job) => job.hostTaskId === missingChild).notificationState,
    "injected"
  )
  assert.equal(
    persisted.jobs.find((job) => job.hostTaskId === unreadableChild).notificationState,
    "injected"
  )
})

test("restart retains unacknowledged outcome results on every resumed context before idle", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const child = "v2-pending-restart"
  const first = makeV2Context(filePath)
  const firstCleanup = await setupParallelV2(first.ctx)
  try {
    await launchV2(first.captured, { child, status: "completed", output: "restart result" })
  } finally {
    await firstCleanup?.()
  }
  const persisted = await waitForStoreJobs(filePath, [child])
  if (!Array.isArray(persisted)) {
    assert.equal(
      persisted.jobs.find((job) => job.hostTaskId === child).notificationState,
      "pending"
    )
  }

  const restarted = makeV2Context(filePath)
  const restartedCleanup = await setupParallelV2(restarted.ctx)
  try {
    const firstContext = await contextV2(restarted.captured, "parent-v2", "first resumed turn")
    const secondContext = await contextV2(restarted.captured, "parent-v2", "second resumed turn")
    assert.ok(boardPart(firstContext.messages.at(-1)).text.includes("restart result"))
    const secondBoard = boardPart(secondContext.messages.at(-1))
    assert.ok(secondBoard, "second pre-idle context retains the unacknowledged outcome")
    assert.ok(secondBoard.text.includes("restart result"))
    restarted.events.push({ type: "session.idle", data: { sessionID: "parent-v2" } })
    await waitFor(
      async () =>
        jobByHostId(await statusV2(restarted.captured), child)?.notificationState === "acknowledged"
    )
  } finally {
    await restartedCleanup?.()
  }
})

test("crash after injected delivery restores and renders the unacknowledged outcome again", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const child = "v2-injected-crash-restart"
  const first = makeV2Context(filePath)
  const firstCleanup = await setupParallelV2(first.ctx)
  try {
    await launchV2(first.captured, { child })
    const presented = await contextV2(first.captured, "parent-v2", "present before crash", [
      completionNotice(child, "completed", "persisted injected result"),
    ])
    assert.ok(boardPart(presented.messages.at(-1)).text.includes("persisted injected result"))
    assert.equal(jobByHostId(await statusV2(first.captured), child).notificationState, "injected")
  } finally {
    // Deliberately no idle acknowledgement before this simulated process crash.
    await firstCleanup?.()
  }
  const persisted = await waitForStoreJobs(filePath, [child])
  assert.equal(persisted.jobs.find((job) => job.hostTaskId === child).notificationState, "injected")

  const restarted = makeV2Context(filePath)
  const restartedCleanup = await setupParallelV2(restarted.ctx)
  try {
    const resumed = await contextV2(restarted.captured, "parent-v2", "resume after crash")
    const restoredBoard = boardPart(resumed.messages.at(-1))
    assert.ok(restoredBoard, "restored injected outcome is presented again")
    assert.ok(restoredBoard.text.includes("persisted injected result"))
  } finally {
    await restartedCleanup?.()
  }
})

test("restart reads actual V2 outcomes and rejects ambiguous Host responses", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const children = {
    active: "v2-outcome-active",
    succeeded: "v2-outcome-succeeded",
    failed: "v2-outcome-failed",
    interrupted: "v2-outcome-interrupted",
    statusless: "v2-outcome-statusless",
    unknown: "v2-outcome-unknown",
  }
  const first = makeV2Context(filePath)
  const firstCleanup = await setupParallelV2(first.ctx)
  try {
    for (const child of Object.values(children)) await launchV2(first.captured, { child })
  } finally {
    await firstCleanup?.()
  }
  await waitForStoreJobs(filePath, Object.values(children))

  const restarted = makeV2Context(filePath, {
    getSession: async ({ sessionID }) => {
      if (sessionID === children.active) return { id: sessionID, status: "running" }
      if (sessionID === children.succeeded) {
        return { id: sessionID, outcome: "succeeded", result: "recovered result" }
      }
      if (sessionID === children.failed) {
        return { id: sessionID, outcome: "failed", error: { message: "recovered failure" } }
      }
      if (sessionID === children.interrupted) return { id: sessionID, outcome: "interrupted" }
      if (sessionID === children.unknown) return { id: sessionID, outcome: "future-outcome" }
      return { id: sessionID }
    },
  })
  const restartedCleanup = await setupParallelV2(restarted.ctx)
  try {
    const status = await statusV2(restarted.captured)
    assert.equal(jobByHostId(status, children.active).executionState, "running")
    assert.equal(jobByHostId(status, children.succeeded).executionState, "completed")
    assert.equal(jobByHostId(status, children.succeeded).resultPreview, "recovered result")
    assert.equal(jobByHostId(status, children.failed).executionState, "failed")
    assert.equal(jobByHostId(status, children.failed).error.message, "recovered failure")
    assert.equal(jobByHostId(status, children.interrupted).executionState, "cancelled")
    assert.equal(jobByHostId(status, children.statusless).executionState, "running")
    assert.equal(jobByHostId(status, children.statusless).error, undefined)
    assert.equal(jobByHostId(status, children.statusless).terminalAt, undefined)
    assert.equal(jobByHostId(status, children.statusless).notificationState, undefined)
    assert.equal(jobByHostId(status, children.unknown).executionState, "interrupted")
    assert.equal(jobByHostId(status, children.unknown).error.code, "HOST_UNREADABLE")
  } finally {
    await restartedCleanup?.()
  }
})

test("V2 declined interruption does not enter cancelling", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured, interruptions } = makeV2Context(filePath, {
    interrupt: async () => ({ interrupted: false }),
  })
  const cleanup = await setupParallelV2(ctx)
  const child = "v2-cancel-declined"
  try {
    await launchV2(captured, { child })
    const launched = jobByHostId(await statusV2(captured), child)
    const declined = await captured.tools
      .get("cancel_task")
      .execute({ task_id: launched.alias }, { sessionID: "parent-v2" })
    assert.match(declined.content, /not accept|declined/i)
    assert.equal(interruptions.length, 1)
    assert.equal(jobByHostId(await statusV2(captured), child).executionState, "running")
  } finally {
    await cleanup?.()
  }
})

test("independent Host contexts share one Board by storage identity", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const first = makeV2Context(filePath)
  const second = makeV2Context(filePath)
  const [firstCleanup, secondCleanup] = await Promise.all([
    setupParallelV2(first.ctx),
    setupParallelV2(second.ctx),
  ])
  try {
    await launchV2(first.captured, { child: "v2-shared-first" })
    await launchV2(second.captured, { child: "v2-shared-second" })
    const firstStatus = await statusV2(first.captured)
    const secondStatus = await statusV2(second.captured)
    for (const child of ["v2-shared-first", "v2-shared-second"]) {
      assert.ok(jobByHostId(firstStatus, child), `first context sees ${child}`)
      assert.ok(jobByHostId(secondStatus, child), `second context sees ${child}`)
    }
    assert.equal(
      jobByHostId(firstStatus, "v2-shared-first").id,
      jobByHostId(secondStatus, "v2-shared-first").id
    )

    await secondCleanup?.()
    await launchV2(first.captured, { child: "v2-shared-after-other-cleanup" })
    assert.ok(jobByHostId(await statusV2(first.captured), "v2-shared-after-other-cleanup"))
  } finally {
    await secondCleanup?.()
    await firstCleanup?.()
  }
  const persisted = readStore(filePath)
  assert.equal(persisted.jobs.length, 3)
  assert.equal(new Set(persisted.jobs.map((job) => job.id)).size, 3)
  assert.equal(new Set(persisted.jobs.map((job) => job.alias)).size, 3)
})

test("repeated setup reconciles once and reference-counts Board ownership", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const seed = makeV2Context(filePath)
  const seedCleanup = await setupParallelV2(seed.ctx)
  try {
    await launchV2(seed.captured, { child: "v2-repeated-seed" })
  } finally {
    await seedCleanup?.()
  }

  let queries = 0
  const repeated = makeV2Context(filePath, {
    getSession: async ({ sessionID }) => {
      queries += 1
      return { id: sessionID, status: "running" }
    },
  })
  const firstCleanup = await setupParallelV2(repeated.ctx)
  const secondCleanup = await setupParallelV2(repeated.ctx)
  try {
    assert.equal(queries, 1, "shared initialization reconciles only once")
    await secondCleanup?.()
    await launchV2(repeated.captured, { child: "v2-repeated-after-cleanup" })
    assert.ok(jobByHostId(await statusV2(repeated.captured), "v2-repeated-after-cleanup"))
  } finally {
    await secondCleanup?.()
    await firstCleanup?.()
  }
})

test("a new pending outcome replaces an old sentinel block before injection", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured } = makeV2Context(filePath)
  const cleanup = await setupParallelV2(ctx)
  const firstChild = "v2-sentinel-first"
  const secondChild = "v2-sentinel-second"
  try {
    await launchV2(captured, { child: firstChild })
    await launchV2(captured, { child: secondChild })
    const first = await contextV2(captured, "parent-v2", "original instructions", [
      completionNotice(firstChild, "completed", "first outcome"),
    ])
    const firstMessage = first.messages.at(-1)
    const firstBoard = boardPart(firstMessage)
    assert.ok(firstBoard.text.includes("first outcome"))
    assert.equal(
      firstMessage.content.filter((part) => part !== firstBoard)[0].text,
      "original instructions"
    )

    // Re-send the prior user message (with its owned Board part) as the next
    // turn's history. The owned part is updated in place, the old block is not
    // duplicated, and the instruction part is left byte-identical.
    const secondEvent = {
      sessionID: "parent-v2",
      system: [],
      messages: [completionNotice(secondChild, "completed", "second outcome"), firstMessage],
    }
    await captured.sessionHooks.context.at(-1)(secondEvent)
    const secondMessage = secondEvent.messages.at(-1)
    const updatedBoard = boardPart(secondMessage)
    assert.ok(updatedBoard.text.includes("second outcome"), "new outcome is present in context")
    assert.equal(
      secondMessage.content.filter((part) => part !== updatedBoard)[0].text,
      "original instructions",
      "original text is preserved"
    )
    assert.equal(
      secondMessage.content.filter((part) => part.text?.includes(SENTINEL)).length,
      1,
      "one current Board block"
    )
    assert.equal(jobByHostId(await statusV2(captured), secondChild).notificationState, "injected")
  } finally {
    await cleanup?.()
  }
})

test("legacy embedded board block with an end marker is extracted into its own part", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured } = makeV2Context(filePath)
  const cleanup = await setupParallelV2(ctx)
  try {
    await launchV2(captured, { child: "v2-legacy-marker-child" })

    const oldBoardBlock =
      "### Background Job Board\n" +
      "SENTINEL: omagents-job-board-v1\n" +
      "Do not poll running jobs. Wait for hook-driven completion notifications.\n" +
      "\n" +
      "#### Running\n" +
      "- exp-1 / stale-legacy-child / explore / running\n" +
      "  Objective: stale legacy child\n" +
      "\n" +
      "<!-- omagents-job-board-end -->"

    const event = {
      sessionID: "parent-v2",
      system: [],
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: `${oldBoardBlock}\n\noriginal instructions` }],
        },
      ],
    }
    await captured.sessionHooks.context.at(-1)(event)

    const message = event.messages.at(-1)
    const board = boardPart(message)
    assert.ok(board, "a standalone Board part exists")
    assert.ok(board.text.includes(SENTINEL))
    assert.equal(
      message.content.filter((part) => part !== board)[0].text,
      "original instructions",
      "the surrounding text survives exactly once"
    )
    assert.equal(
      message.content.filter((part) => part.text?.includes(SENTINEL)).length,
      1,
      "exactly one sentinel remains"
    )
  } finally {
    await cleanup?.()
  }
})

test("legacy markerless active-only board block is extracted into its own part", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured } = makeV2Context(filePath)
  const cleanup = await setupParallelV2(ctx)
  try {
    await launchV2(captured, { child: "v2-legacy-active-child" })

    const oldActiveOnlyBlock =
      "### Background Job Board\n" +
      "SENTINEL: omagents-job-board-v1\n" +
      "Do not poll running jobs. Wait for hook-driven completion notifications.\n" +
      "\n" +
      "#### Running\n" +
      "- exp-1 / stale-legacy-child / explore / running\n" +
      "  Objective: stale legacy child\n"

    const event = {
      sessionID: "parent-v2",
      system: [],
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: `${oldActiveOnlyBlock}\n\noriginal instructions` }],
        },
      ],
    }
    await captured.sessionHooks.context.at(-1)(event)

    const message = event.messages.at(-1)
    const board = boardPart(message)
    assert.ok(board, "a standalone Board part exists")
    assert.equal(
      message.content.filter((part) => part !== board)[0].text,
      "original instructions",
      "the surrounding text survives exactly once"
    )
    assert.equal(
      message.content.filter((part) => part.text?.includes("original instructions")).length,
      1,
      "the original instruction survives exactly once"
    )
  } finally {
    await cleanup?.()
  }
})

test("malformed legacy board block leaves parts untouched and outcome pending", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured, events } = makeV2Context(filePath)
  const cleanup = await setupParallelV2(ctx)
  const child = "v2-legacy-malformed-child"
  try {
    await launchV2(captured, { child })
    events.push({ type: "session.execution.succeeded", data: { sessionID: child } })
    await waitFor(
      async () => jobByHostId(await statusV2(captured), child)?.executionState === "completed"
    )

    const event = {
      sessionID: "parent-v2",
      system: [],
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text:
                "### Background Job Board\n" +
                "SENTINEL: omagents-job-board-v1\n" +
                "Do not poll running jobs. Wait for hook-driven completion notifications.",
            },
          ],
        },
      ],
    }
    const snapshot = structuredClone(event.messages)
    await captured.sessionHooks.context.at(-1)(event)

    assert.deepEqual(event.messages, snapshot, "malformed input leaves every part untouched")
    assert.equal(
      jobByHostId(await statusV2(captured), child).notificationState,
      "pending",
      "outcome stays pending when parsing fails closed"
    )
  } finally {
    await cleanup?.()
  }
})

test("V2 non-primary contexts leave messages and delivery state untouched", async (t) => {
  for (const requestKind of ["compaction", "generate"]) {
    await t.test(requestKind, async (t) => {
      const filePath = useTemporaryStorage(t)
      const { setupParallelV2 } = await importModule(PARALLEL_PATH)
      const client = await openServiceClient(filePath)
      const opened = { client, board: client.board }
      const { ctx, captured } = makeV2Context(filePath, { boardServiceClient: client })
      const cleanup = await setupParallelV2(ctx)
      const child = `v2-non-primary-${requestKind}`
      try {
        await launchV2(captured, { child, status: "completed" })
        const primary = await contextV2(captured, "parent-v2", "establish owned board")
        assert.ok(boardPart(primary.messages.at(-1)), "primary owns a Board part")

        let captureCalls = 0
        let flushCalls = 0
        let observationCalls = 0
        const originalCapture = opened.board.captureCurrentDelivery
        const originalFlush = opened.board.flush
        const originalObserve = opened.board.observePresentedOutcomes
        t.mock.method(opened.board, "captureCurrentDelivery", function (...args) {
          captureCalls += 1
          return originalCapture.apply(this, args)
        })
        t.mock.method(opened.board, "flush", function (...args) {
          flushCalls += 1
          return originalFlush.apply(this, args)
        })
        t.mock.method(opened.board, "observePresentedOutcomes", function (...args) {
          observationCalls += 1
          return originalObserve.apply(this, args)
        })

        const beforeStatus = await statusV2(captured)
        const beforeJob = jobByHostId(beforeStatus, child)
        const beforeState = {
          scopeProjectionHash: beforeStatus.scopeProjectionHash,
          notificationState: beforeJob.notificationState,
          resultPreview: beforeJob.resultPreview,
        }
        const extraMessages = [
          completionNotice(child, "completed", "copied non-primary result"),
          primary.messages.at(-1),
        ]
        const expectedMessages = structuredClone([
          ...extraMessages,
          {
            role: "user",
            content: [{ type: "text", text: `${requestKind} request` }],
          },
        ])

        const event = await contextV2(
          captured,
          "parent-v2",
          `${requestKind} request`,
          extraMessages,
          { requestKind }
        )

        assert.deepEqual(event.messages, expectedMessages)
        const afterStatus = await statusV2(captured)
        const afterJob = jobByHostId(afterStatus, child)
        assert.deepEqual(
          {
            scopeProjectionHash: afterStatus.scopeProjectionHash,
            notificationState: afterJob.notificationState,
            resultPreview: afterJob.resultPreview,
          },
          beforeState
        )
        assert.equal(captureCalls, 0, "non-primary work never captures a delivery")
        assert.equal(flushCalls, 0, "non-primary work never flushes for presentation")
        assert.equal(observationCalls, 0, "non-primary work never changes presentation evidence")
      } finally {
        await cleanup?.()
      }
    })
  }
})

test("legacy embedded board block injects the new pending outcome without duplicating text", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured } = makeV2Context(filePath)
  const cleanup = await setupParallelV2(ctx)
  const firstChild = "v2-legacy-inject-first"
  const secondChild = "v2-legacy-inject-second"
  try {
    await launchV2(captured, { child: firstChild })
    await launchV2(captured, { child: secondChild })
    const first = await contextV2(captured, "parent-v2", "original instructions", [
      completionNotice(firstChild, "completed", "first outcome"),
    ])
    const firstMessage = first.messages.at(-1)
    const firstBoard = boardPart(firstMessage)
    assert.ok(firstBoard.text.includes("first outcome"))

    // The legacy shape prepended the board block to the user text, and blocks
    // written before the end marker had no end marker at all.
    const legacyBoard = firstBoard.text.replace("\n<!-- omagents-job-board-end -->", "")
    const legacyText = `${legacyBoard}\n\noriginal instructions`

    const secondEvent = {
      sessionID: "parent-v2",
      system: [],
      messages: [
        completionNotice(secondChild, "completed", "second outcome"),
        { role: "user", content: [{ type: "text", text: legacyText }] },
      ],
    }
    await captured.sessionHooks.context.at(-1)(secondEvent)
    const secondMessage = secondEvent.messages.at(-1)
    const updatedBoard = boardPart(secondMessage)
    assert.ok(updatedBoard.text.includes("second outcome"), "new outcome is present")
    assert.ok(
      updatedBoard.text.includes("first outcome"),
      "unacknowledged first outcome remains visible"
    )
    assert.equal(
      secondMessage.content.filter((part) => part !== updatedBoard)[0].text,
      "original instructions",
      "original text survives exactly once"
    )
    assert.equal(
      secondMessage.content.filter((part) => part.text?.includes(SENTINEL)).length,
      1,
      "one current Board block"
    )
    assert.equal(jobByHostId(await statusV2(captured), secondChild).notificationState, "injected")
  } finally {
    await cleanup?.()
  }
})

test("empty board strips the legacy block and preserves surrounding text", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured } = makeV2Context(filePath)
  const cleanup = await setupParallelV2(ctx)
  try {
    const oldBoardBlock =
      "### Background Job Board\n" +
      "SENTINEL: omagents-job-board-v1\n" +
      "Do not poll running jobs. Wait for hook-driven completion notifications.\n" +
      "\n" +
      "#### Running\n" +
      "- exp-1 / stale-legacy-child / explore / running\n" +
      "  Objective: stale legacy child\n" +
      "\n" +
      "<!-- omagents-job-board-end -->"

    // Board is empty, so only the block is stripped; surrounding text stays.
    const event = {
      sessionID: "parent-v2",
      system: [],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "keep me byte-identical" },
            { type: "text", text: `${oldBoardBlock}\n\noriginal instructions` },
          ],
        },
      ],
    }
    await captured.sessionHooks.context.at(-1)(event)
    const content = event.messages.at(-1).content
    assert.equal(content.length, 2)
    assert.equal(content[0].text, "keep me byte-identical", "unrelated part stays untouched")
    assert.equal(content[1].text, "original instructions", "only the block is stripped")
    assert.equal(content.filter((part) => part.text?.includes(SENTINEL)).length, 0)

    // A legacy block that is the entire part is removed when nothing remains.
    const removalEvent = {
      sessionID: "parent-v2",
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: oldBoardBlock }] }],
    }
    await captured.sessionHooks.context.at(-1)(removalEvent)
    assert.equal(removalEvent.messages.at(-1).content.length, 0, "empty remainder removes the part")
  } finally {
    await cleanup?.()
  }
})

test("V2 an unusable Board Service fails closed instead of inventing an in-memory Board", async (t) => {
  const filePath = useTemporaryStorage(t)
  // A directory where the snapshot belongs makes the snapshot unreadable, so
  // the service is never started and the adapter must not manufacture a
  // durable-looking in-memory fallback.
  fs.mkdirSync(filePath, { recursive: true })
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured } = makeV2Context(filePath)
  let capabilities
  const cleanup = await setupParallelV2(ctx, {
    onCapabilities: (read) => {
      capabilities = read
    },
  })
  const child = "v2-storeless-fallback"
  try {
    await launchV2(captured, { child })
    const presented = await contextV2(captured, "parent-v2", "closed service turn", [
      completionNotice(child, "completed", "must not be presented"),
    ])

    assert.equal(boardPart(presented.messages.at(-1)), undefined, "no Board is fabricated")
    const status = await statusV2(captured)
    assert.deepEqual(status.tasks, [], "an unavailable service is never an empty durable Board")
    const diagnostics = status.diagnostics.filter(
      (diagnostic) => diagnostic.code === "ERR_OPENCODE_BOARD_NON_DURABLE"
    )
    assert.equal(diagnostics.length, 1)
    assert.match(diagnostics[0].message, /unreadable or corrupt/i)
    assert.match(diagnostics[0].message, /preserved/i)
    assert.equal(capabilities().board.status, "unsupported")
    assert.equal(capabilities().ownership, "not-owner")
    assert.equal(capabilities().capabilities["keyed-dispatch"].status, "unsupported")
  } finally {
    await cleanup?.()
  }
})

test("V2 flush failure preserves the prior Board part and leaves the new outcome pending", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const client = await openServiceClient(filePath)
  const opened = { client, board: client.board }
  const originalRequest = client.request
  let rejectNextSave = false
  client.request = async (method, params, options) => {
    if (rejectNextSave && method === "board.flush") {
      rejectNextSave = false
      const error = new Error("forced flush failure")
      error.code = "ERR_JOB_BOARD_PERSIST"
      throw error
    }
    return originalRequest(method, params, options)
  }

  const { ctx, captured } = makeV2Context(filePath, { boardServiceClient: client })
  const cleanup = await setupParallelV2(ctx)
  const firstChild = "v2-flush-first"
  const secondChild = "v2-flush-second"
  const runningChild = "v2-flush-running"
  try {
    await launchV2(captured, { child: firstChild })
    await launchV2(captured, { child: runningChild })
    const first = await contextV2(captured, "parent-v2", "successful board", [
      completionNotice(firstChild, "completed", "first durable result"),
    ])
    const firstMessage = first.messages.at(-1)
    const priorBoardText = boardPart(firstMessage).text
    assert.ok(priorBoardText.includes("first durable result"))

    let observationCalls = 0
    const originalObserve = opened.board.observePresentedOutcomes
    t.mock.method(opened.board, "observePresentedOutcomes", function (...args) {
      observationCalls += 1
      return originalObserve.apply(this, args)
    })
    await launchV2(captured, { child: secondChild })
    rejectNextSave = true
    const failedEvent = {
      sessionID: "parent-v2",
      system: [],
      messages: [completionNotice(secondChild, "completed", "new undurable result"), firstMessage],
    }
    await captured.sessionHooks.context.at(-1)(failedEvent)

    assert.equal(
      boardPart(failedEvent.messages.at(-1)).text,
      priorBoardText,
      "failed flush cannot mutate the previously presented Board bytes"
    )
    const status = await statusV2(captured)
    assert.equal(jobByHostId(status, secondChild).notificationState, "pending")
    assert.equal(jobByHostId(status, secondChild).resultPreview, "new undurable result")
    assert.equal(observationCalls, 0, "failed flush records no new presentation evidence")
    assert.ok(
      status.diagnostics.some(
        (diagnostic) =>
          diagnostic.code === "ERR_JOB_BOARD_PERSIST" || diagnostic.code === "ERR_JOB_STORE_WRITE"
      ),
      "sticky persistence diagnostics remain available"
    )

    const running = jobByHostId(await statusV2(captured), runningChild)
    const cancellation = await captured.tools
      .get("cancel_task")
      .execute({ task_id: running.alias }, { sessionID: "parent-v2" })
    assert.match(cancellation.content, /Cancellation requested/i)
    assert.equal(jobByHostId(await statusV2(captured), runningChild).executionState, "cancelling")
  } finally {
    await cleanup()
  }
})

test("V1 store initialization failure degrades context injection independently", async (t) => {
  const filePath = useTemporaryStorage(t)
  fs.mkdirSync(filePath, { recursive: true })
  const { createParallelHooks } = await importModule(PARALLEL_PATH)
  const { ctx } = makeV1Context(filePath)
  const hooks = createParallelHooks(ctx)
  t.after(() => hooks.dispose?.().catch(() => {}))
  const message = {
    info: { id: "init-failure-message", role: "user", sessionID: "parent-v1" },
    parts: [{ type: "text", text: "model request survives" }],
  }

  await assert.doesNotReject(() => transformV1(hooks, [message]))
  assert.equal(message.parts[0].text, "model request survives")
  const system = { system: [] }
  await assert.doesNotReject(() => hooks["experimental.chat.system.transform"]({}, system))
  assert.equal(system.system.length, 1)
})

test("a completion notice backfills a result after lifecycle settlement", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured, events } = makeV2Context(filePath)
  const cleanup = await setupParallelV2(ctx)
  const child = "v2-late-result"
  try {
    await launchV2(captured, { child })
    events.push({ type: "session.execution.succeeded", data: { sessionID: child } })
    await waitFor(
      async () => jobByHostId(await statusV2(captured), child)?.executionState === "completed"
    )
    assert.equal(jobByHostId(await statusV2(captured), child).resultPreview, "")

    const injected = await contextV2(captured, "parent-v2", "late result turn", [
      completionNotice(child, "completed", "late lifecycle result"),
    ])
    assert.equal(
      jobByHostId(await statusV2(captured), child).resultPreview,
      "late lifecycle result"
    )
    assert.ok(boardPart(injected.messages.at(-1)).text.includes("late lifecycle result"))
  } finally {
    await cleanup?.()
  }
})

test("V2 capture and backfill race rejects stale presentation evidence", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const client = await openServiceClient(filePath)
  const opened = { client, board: client.board }
  let deferNextFlush = false
  let flushStarted = false
  let releaseFlush
  const flushGate = new Promise((resolve) => {
    releaseFlush = resolve
  })
  const originalRequest = client.request
  client.request = async (method, params, options) => {
    if (deferNextFlush && method === "board.flush") {
      deferNextFlush = false
      flushStarted = true
      await flushGate
    }
    return originalRequest(method, params, options)
  }

  const { ctx, captured } = makeV2Context(filePath, { boardServiceClient: client })
  const cleanup = await setupParallelV2(ctx)
  const child = "v2-capture-backfill-race"
  let rendering
  try {
    await launchV2(captured, { child })
    let captureRequested = false
    let capturedDelivery
    const originalCapture = opened.board.captureCurrentDelivery
    t.mock.method(opened.board, "captureCurrentDelivery", async function (...args) {
      const capture = await originalCapture.apply(this, args)
      if (captureRequested) {
        captureRequested = false
        capturedDelivery = capture
      }
      return capture
    })
    const observations = []
    const originalObserve = opened.board.observePresentedOutcomes
    t.mock.method(opened.board, "observePresentedOutcomes", async function (...args) {
      const presented = await originalObserve.apply(this, args)
      observations.push({
        entries: structuredClone(args[1]),
        presented: structuredClone(presented),
      })
      return presented
    })

    captureRequested = true
    deferNextFlush = true
    rendering = contextV2(captured, "parent-v2", "render stale capture", [
      completionNotice(child, "completed", ""),
    ])
    await waitFor(() => capturedDelivery, "immutable delivery capture")
    await waitFor(() => flushStarted, "deferred service flush")
    const staleFingerprint = capturedDelivery.outcomes[0].fingerprint

    const liveJob = opened.board
      .list({ parentSessionId: "parent-v2" })
      .find((job) => job.hostTaskId === child)
    await opened.board.markTerminal(liveJob.id, {
      state: "completed",
      resultSummary: "backfilled race result",
    })
    const backfilledFingerprint = (
      await opened.board.captureCurrentDelivery("parent-v2")
    ).outcomes.find(({ job }) => job.id === liveJob.id).fingerprint
    assert.notEqual(backfilledFingerprint, staleFingerprint)

    releaseFlush()
    const stalePresentation = await rendering
    rendering = undefined
    assert.equal(
      boardPart(stalePresentation.messages.at(-1)).text.includes("backfilled race result"),
      false,
      "the immutable capture does not absorb a later backfill"
    )
    assert.deepEqual(observations[0].presented, [], "stale fingerprint is not presented")
    const pendingStatus = await statusV2(captured)
    assert.equal(jobByHostId(pendingStatus, child).notificationState, "pending")
    assert.equal(jobByHostId(pendingStatus, child).resultPreview, "backfilled race result")

    const healthy = await contextV2(captured, "parent-v2", "healthy render after race")
    assert.ok(boardPart(healthy.messages.at(-1)).text.includes("backfilled race result"))
    const currentObservation = observations.at(-1)
    assert.ok(
      currentObservation.entries.some(
        (entry) => entry.jobId === liveJob.id && entry.fingerprint === backfilledFingerprint
      ),
      "the healthy primary observes the new fingerprint"
    )
    assert.ok(
      currentObservation.presented.some(
        (entry) => entry.jobId === liveJob.id && entry.fingerprint === backfilledFingerprint
      )
    )
    assert.equal(jobByHostId(await statusV2(captured), child).notificationState, "injected")
  } finally {
    releaseFlush?.()
    if (rendering) await rendering
    await cleanup?.()
  }
})

test("V2 heuristic idle retains outcomes across primaries and acknowledges only presented parent fingerprints", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured, events } = makeV2Context(filePath)
  const cleanup = await setupParallelV2(ctx)
  const parent = "heuristic-idle-parent"
  const firstChild = "heuristic-idle-first"
  const secondChild = "heuristic-idle-second"
  const otherChild = "heuristic-idle-other-parent"
  try {
    assert.equal(typeof captured.sessionHooks["experimental.idle"]?.at(-1), "function")
    await launchV2(captured, {
      child: firstChild,
      parent,
      status: "completed",
      output: "first presented result",
    })
    await launchV2(captured, {
      child: secondChild,
      parent,
      status: "completed",
      output: "second presented result",
    })
    await launchV2(captured, {
      child: otherChild,
      parent: "other-idle-parent",
      status: "completed",
      output: "other parent result",
    })

    events.push({ type: "session.execution.succeeded", data: { sessionID: parent } })
    await drainV2Events()
    await idleV2(captured, parent)
    let status = await statusV2(captured, parent)
    assert.equal(jobByHostId(status, firstChild).notificationState, "pending")
    assert.equal(jobByHostId(status, secondChild).notificationState, "pending")

    const first = await contextV2(captured, parent, "first primary")
    const second = await contextV2(captured, parent, "second primary")
    for (const event of [first, second]) {
      const board = boardPart(event.messages.at(-1))
      assert.ok(board.text.includes("first presented result"))
      assert.ok(board.text.includes("second presented result"))
    }
    status = await statusV2(captured, parent)
    assert.equal(jobByHostId(status, firstChild).notificationState, "injected")
    assert.equal(jobByHostId(status, secondChild).notificationState, "injected")

    events.push({ type: "session.execution.succeeded", data: { sessionID: parent } })
    await drainV2Events()
    status = await statusV2(captured, parent)
    assert.equal(jobByHostId(status, firstChild).notificationState, "injected")
    assert.equal(jobByHostId(status, secondChild).notificationState, "injected")

    await idleV2(captured, parent)
    status = await statusV2(captured, parent)
    assert.equal(jobByHostId(status, firstChild).notificationState, "acknowledged")
    assert.equal(jobByHostId(status, secondChild).notificationState, "acknowledged")
    assert.equal(
      jobByHostId(await statusV2(captured, "other-idle-parent"), otherChild).notificationState,
      "pending"
    )

    const acknowledgedHash = status.scopeProjectionHash
    await idleV2(captured, parent)
    assert.equal((await statusV2(captured, parent)).scopeProjectionHash, acknowledgedHash)
  } finally {
    await cleanup?.()
  }
})

test("deprecated session.idle cannot acknowledge restored injection before this runtime presents it", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const parent = "legacy-idle-restart-parent"
  const child = "legacy-idle-restart-child"
  const first = makeV2Context(filePath)
  const firstCleanup = await setupParallelV2(first.ctx)
  try {
    await launchV2(first.captured, {
      child,
      parent,
      status: "completed",
      output: "restored injected result",
    })
    await contextV2(first.captured, parent, "original runtime presentation")
    assert.equal(
      jobByHostId(await statusV2(first.captured, parent), child).notificationState,
      "injected"
    )
  } finally {
    await firstCleanup?.()
  }

  const restarted = makeV2Context(filePath)
  const restartedCleanup = await setupParallelV2(restarted.ctx)
  try {
    restarted.events.push({ type: "session.idle", data: { sessionID: parent } })
    await drainV2Events()
    assert.equal(
      jobByHostId(await statusV2(restarted.captured, parent), child).notificationState,
      "injected",
      "persisted injection is not presentation evidence for a new runtime"
    )

    await contextV2(restarted.captured, parent, "fresh runtime presentation")
    restarted.events.push({ type: "session.idle", data: { sessionID: parent } })
    await waitFor(
      async () =>
        jobByHostId(await statusV2(restarted.captured, parent), child)?.notificationState ===
        "acknowledged"
    )
  } finally {
    await restartedCleanup?.()
  }
})

test("genuine backfill invalidates an old legacy-idle fingerprint until a fresh primary", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const client = await openServiceClient(filePath)
  const opened = { client, board: client.board }
  const { ctx, captured, events } = makeV2Context(filePath, { boardServiceClient: client })
  const cleanup = await setupParallelV2(ctx)
  const parent = "stale-idle-fingerprint-parent"
  const child = "stale-idle-fingerprint-child"
  try {
    await launchV2(captured, { child, parent, status: "completed" })
    await contextV2(captured, parent, "present resultless outcome")
    assert.equal(jobByHostId(await statusV2(captured), child).notificationState, "injected")

    const live = opened.board
      .list({ parentSessionId: parent })
      .find((job) => job.hostTaskId === child)
    await opened.board.markTerminal(live.id, {
      state: "completed",
      resultSummary: "genuine late result",
    })
    // Model an independently persisted injection of the replacement outcome.
    // Only the old, resultless fingerprint was presented by this runtime.
    await opened.board.markInjected([live.id])
    assert.equal(jobByHostId(await statusV2(captured), child).notificationState, "injected")

    events.push({ type: "session.idle", data: { sessionID: parent } })
    await drainV2Events()
    assert.equal(
      jobByHostId(await statusV2(captured), child).notificationState,
      "injected",
      "the old fingerprint cannot retire the replacement outcome"
    )

    const fresh = await contextV2(captured, parent, "present replacement outcome")
    assert.ok(boardPart(fresh.messages.at(-1)).text.includes("genuine late result"))
    assert.equal(jobByHostId(await statusV2(captured), child).notificationState, "injected")
    events.push({ type: "session.idle", data: { sessionID: parent } })
    await waitFor(
      async () => jobByHostId(await statusV2(captured), child)?.notificationState === "acknowledged"
    )
  } finally {
    await cleanup?.()
  }
})

test("backfill after acknowledgement is rendered before a later idle can retire it", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const client = await openServiceClient(filePath)
  const opened = { client, board: client.board }
  const { ctx, captured } = makeV2Context(filePath, { boardServiceClient: client })
  const cleanup = await setupParallelV2(ctx)
  const parent = "post-ack-backfill-parent"
  const child = "post-ack-backfill-child"
  try {
    await launchV2(captured, { child, parent, status: "completed" })
    await contextV2(captured, parent, "acknowledge resultless outcome")
    await idleV2(captured, parent)
    assert.equal(jobByHostId(await statusV2(captured), child).notificationState, "acknowledged")

    const live = opened.board
      .list({ parentSessionId: parent })
      .find((job) => job.hostTaskId === child)
    await opened.board.markTerminal(live.id, {
      state: "completed",
      resultSummary: "result arriving after acknowledgement",
    })
    await idleV2(captured, parent)
    assert.equal(
      jobByHostId(await statusV2(captured), child).notificationState,
      "pending",
      "a repeated idle has no evidence for the new outcome"
    )

    const reopened = await contextV2(captured, parent, "present post-acknowledgement backfill")
    assert.ok(
      boardPart(reopened.messages.at(-1)).text.includes("result arriving after acknowledgement")
    )
    assert.equal(jobByHostId(await statusV2(captured), child).notificationState, "injected")
    await idleV2(captured, parent)
    assert.equal(jobByHostId(await statusV2(captured), child).notificationState, "acknowledged")
  } finally {
    await cleanup?.()
  }
})

test("parent failed and interrupted turns invalidate only that parent's presentation evidence", async (t) => {
  for (const type of ["session.execution.failed", "session.execution.interrupted"]) {
    await t.test(type, async (t) => {
      const filePath = useTemporaryStorage(t)
      const { setupParallelV2 } = await importModule(PARALLEL_PATH)
      const { ctx, captured, events } = makeV2Context(filePath)
      const cleanup = await setupParallelV2(ctx)
      const parent = `parent-boundary-${type}`
      const completed = `completed-${type}`
      const running = `running-${type}`
      try {
        await launchV2(captured, {
          child: completed,
          parent,
          status: "completed",
          output: "outcome survives parent turn failure",
        })
        await launchV2(captured, { child: running, parent: "independent-parent" })
        await contextV2(captured, parent, "present before failed parent turn")
        events.push({ type, data: { sessionID: parent } })
        await drainV2Events()

        await idleV2(captured, parent)
        let status = await statusV2(captured, parent)
        assert.equal(jobByHostId(status, completed).notificationState, "injected")
        assert.equal(
          jobByHostId(await statusV2(captured, "independent-parent"), running).executionState,
          "running"
        )

        const recovered = await contextV2(captured, parent, "fresh primary after parent failure")
        assert.ok(
          boardPart(recovered.messages.at(-1)).text.includes("outcome survives parent turn failure")
        )
        await idleV2(captured, parent)
        status = await statusV2(captured, parent)
        assert.equal(jobByHostId(status, completed).notificationState, "acknowledged")
        assert.equal(
          jobByHostId(await statusV2(captured, "independent-parent"), running).executionState,
          "running"
        )
      } finally {
        await cleanup?.()
      }
    })
  }
})

test("event subscription termination invalidates presentation until another primary", async (t) => {
  for (const termination of ["end", "error"]) {
    await t.test(termination, async (t) => {
      const filePath = useTemporaryStorage(t)
      const { setupParallelV2 } = await importModule(PARALLEL_PATH)
      const { ctx, captured, events } = makeV2Context(filePath)
      const cleanup = await setupParallelV2(ctx)
      const parent = `stream-${termination}-parent`
      const child = `stream-${termination}-child`
      try {
        await launchV2(captured, {
          child,
          parent,
          status: "completed",
          output: "stream recovery result",
        })
        await contextV2(captured, parent, "present before stream termination")
        if (termination === "end") events.end()
        else events.fail(new Error("forced subscription failure"))
        await drainV2Events()

        await idleV2(captured, parent)
        assert.equal(
          jobByHostId(await statusV2(captured), child).notificationState,
          "injected",
          "terminated event streams leave no acknowledgement evidence"
        )

        await contextV2(captured, parent, "fresh presentation after stream termination")
        await idleV2(captured, parent)
        assert.equal(jobByHostId(await statusV2(captured), child).notificationState, "acknowledged")
      } finally {
        await cleanup?.()
      }
    })
  }
})

test("legacy child interruption reasons map to cancellation, interruption, or restart continuity", async (t) => {
  const cases = [
    { reason: "user", expected: "cancelled" },
    { reason: "superseded", expected: "interrupted" },
    { reason: "inactivity", expected: "interrupted" },
    { reason: undefined, expected: "interrupted" },
    { reason: "unknown-future-reason", expected: "interrupted" },
    { reason: "shutdown", expected: "running" },
  ]
  for (const { reason, expected } of cases) {
    await t.test(`${reason ?? "missing"} -> ${expected}`, async (t) => {
      const filePath = useTemporaryStorage(t)
      const { setupParallelV2 } = await importModule(PARALLEL_PATH)
      const { ctx, captured, events } = makeV2Context(filePath)
      const cleanup = await setupParallelV2(ctx)
      const child = `interruption-${reason ?? "missing"}`
      try {
        await launchV2(captured, { child })
        events.push({
          type: "session.execution.interrupted",
          data: { sessionID: child, ...(reason === undefined ? {} : { reason }) },
        })
        await drainV2Events()
        if (expected !== "running") {
          await waitFor(
            async () => jobByHostId(await statusV2(captured), child)?.executionState === expected
          )
        }
        const job = jobByHostId(await statusV2(captured), child)
        assert.equal(job.executionState, expected)
        if (expected === "running") {
          assert.equal(job.resultPreview, "")
          assert.equal(job.notificationState, undefined)
        }
      } finally {
        await cleanup?.()
      }
      if (expected === "running") {
        const persisted = readStore(filePath).jobs.find((job) => job.hostTaskId === child)
        assert.equal(persisted.executionState, "running")
        assert.equal(persisted.terminalAt, undefined)
        assert.equal(persisted.notificationState, undefined)
      }
    })
  }
})

test("statusless shutdown restart stays active until a later completed result is readable", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const parent = "shutdown-recovery-parent"
  const child = "shutdown-recovery-child"
  const first = makeV2Context(filePath)
  const firstCleanup = await setupParallelV2(first.ctx)
  try {
    await launchV2(first.captured, { child, parent })
    first.events.push({
      type: "session.execution.interrupted",
      data: { sessionID: child, reason: "shutdown" },
    })
    await drainV2Events()
    assert.equal(
      jobByHostId(await statusV2(first.captured, parent), child).executionState,
      "running"
    )
  } finally {
    await firstCleanup?.()
  }

  const statuslessRestart = makeV2Context(filePath, {
    getSession: async ({ sessionID }) => ({ data: { id: sessionID } }),
  })
  const statuslessCleanup = await setupParallelV2(statuslessRestart.ctx)
  try {
    const status = await statusV2(statuslessRestart.captured, parent)
    const active = jobByHostId(status, child)
    assert.equal(active.executionState, "running")
    assert.equal(active.resultPreview, "")
    assert.equal(active.terminalAt, undefined)
    assert.equal(active.notificationState, undefined)
    assert.equal(status.pendingOutcomes, 0)
    const persisted = readStore(filePath).jobs.find((job) => job.hostTaskId === child)
    assert.equal(persisted.executionState, "running")
    assert.equal(persisted.terminalAt, undefined)
    assert.equal(persisted.notificationState, undefined)
  } finally {
    await statuslessCleanup?.()
  }

  const completedRestart = makeV2Context(filePath, {
    getSession: async ({ sessionID }) => ({
      data: { id: sessionID, status: "completed", result: "recovered shutdown result" },
    }),
  })
  const completedCleanup = await setupParallelV2(completedRestart.ctx)
  try {
    const recovered = jobByHostId(await statusV2(completedRestart.captured, parent), child)
    assert.equal(recovered.executionState, "completed")
    assert.equal(recovered.resultPreview, "recovered shutdown result")
    assert.equal(recovered.notificationState, "pending")
    const presented = await contextV2(
      completedRestart.captured,
      parent,
      "present shutdown recovery"
    )
    assert.ok(boardPart(presented.messages.at(-1)).text.includes("recovered shutdown result"))
  } finally {
    await completedCleanup?.()
  }
})

test("compaction and revert events invalidate presentation without rolling back execution", async (t) => {
  const cases = [
    ["session.compaction.ended", { reason: "completed" }],
    ["session.compaction.failed", { reason: "error", error: { message: "compaction failed" } }],
    ["session.revert.staged", { revert: { messageID: "staged-message" } }],
    ["session.revert.cleared", {}],
    ["session.revert.committed", { to: "retained-message" }],
  ]
  for (const [type, payload] of cases) {
    await t.test(type, async (t) => {
      const filePath = useTemporaryStorage(t)
      const { setupParallelV2 } = await importModule(PARALLEL_PATH)
      const { ctx, captured, events } = makeV2Context(filePath)
      const cleanup = await setupParallelV2(ctx)
      const parent = `lifecycle-${type}`
      const retired = `retired-${type}`
      const deliverable = `deliverable-${type}`
      const running = `running-${type}`
      try {
        await launchV2(captured, {
          child: retired,
          parent,
          status: "completed",
          output: "already acknowledged result",
        })
        await contextV2(captured, parent, "retire old outcome")
        await idleV2(captured, parent)
        assert.equal(
          jobByHostId(await statusV2(captured), retired).notificationState,
          "acknowledged"
        )

        await launchV2(captured, {
          child: deliverable,
          parent,
          status: "completed",
          output: "unacknowledged lifecycle result",
        })
        await launchV2(captured, { child: running, parent })
        await contextV2(captured, parent, "present before lifecycle boundary")
        assert.equal(
          jobByHostId(await statusV2(captured), deliverable).notificationState,
          "injected"
        )

        events.push({ type, data: { sessionID: parent, ...payload } })
        await drainV2Events()
        await idleV2(captured, parent)
        let status = await statusV2(captured)
        assert.equal(
          jobByHostId(status, deliverable).notificationState,
          "injected",
          "artificial idle has no evidence after the lifecycle boundary"
        )
        assert.equal(jobByHostId(status, retired).notificationState, "acknowledged")
        assert.equal(jobByHostId(status, running).executionState, "running")

        const rebuilt = await contextV2(captured, parent, "rebuild after lifecycle boundary")
        const board = boardPart(rebuilt.messages.at(-1))
        assert.ok(board.text.includes("unacknowledged lifecycle result"))
        assert.ok(board.text.includes(running))
        assert.equal(board.text.includes("already acknowledged result"), false)
        status = await statusV2(captured)
        assert.equal(jobByHostId(status, deliverable).executionState, "completed")
        assert.equal(jobByHostId(status, retired).notificationState, "acknowledged")
        assert.equal(jobByHostId(status, running).executionState, "running")
      } finally {
        await cleanup?.()
      }
    })
  }
})

test("fork event, hook, and session-info signals isolate copied history and new jobs", async (t) => {
  for (const signal of ["event", "hook", "session-info"]) {
    await t.test(signal, async (t) => {
      const filePath = useTemporaryStorage(t)
      const { setupParallelV2 } = await importModule(PARALLEL_PATH)
      const source = `fork-source-${signal}`
      const fork = `fork-child-scope-${signal}`
      const boundary = "copied-legacy-board"
      const { ctx, captured, events } = makeV2Context(filePath, {
        getSession: async ({ sessionID }) => {
          if (signal !== "event" && sessionID === fork) {
            return {
              data: {
                id: sessionID,
                parentID: source,
                fork: { sessionID: source, boundary },
              },
            }
          }
          return { id: sessionID, status: "running" }
        },
      })
      const cleanup = await setupParallelV2(ctx)
      const sourceChild = `copied-source-job-${signal}`
      const sourceOutcome = `source-outcome-${signal}`
      const firstForkJob = `new-fork-job-before-primary-${signal}`
      const secondForkJob = `new-fork-job-after-primary-${signal}`
      try {
        await launchV2(captured, { child: sourceChild, parent: source })
        const sourcePrimary = await contextV2(captured, source, "source instructions")
        const sourceMessage = sourcePrimary.messages.at(-1)
        sourceMessage.id = "copied-owned-board"
        const copiedOwned = structuredClone(sourceMessage)
        const copiedOwnedReplay = structuredClone(copiedOwned)
        const sourceBoard = boardPart(sourceMessage).text
        const copiedLegacy = {
          id: boundary,
          role: "user",
          content: [
            {
              type: "text",
              text: `${sourceBoard.replace("\n<!-- omagents-job-board-end -->", "")}\n\nlegacy surrounding`,
            },
          ],
        }

        // This source outcome has never been presented by the source runtime.
        await launchV2(captured, {
          child: sourceOutcome,
          parent: source,
          status: "completed",
          output: "source-only pending result",
        })
        await launchV2(captured, { child: firstForkJob, parent: fork })

        if (signal === "event") {
          events.push({
            type: "session.forked",
            data: { sessionID: fork, parentID: source, boundary },
          })
          await drainV2Events()
        } else if (signal === "hook") {
          const hook = captured.sessionHooks.fork?.at(-1)
          assert.equal(typeof hook, "function", "released fork session hook is registered")
          await hook({ sessionID: fork })
        }

        const copiedCompletion = completionNotice(
          sourceChild,
          "completed",
          "copied completion must not backfill",
          { id: "copied-completion", native: true }
        )
        const first = await contextV2(captured, fork, "fork current request", [
          completionNotice(sourceChild, "completed", "idless copied completion", { native: true }),
          copiedCompletion,
          copiedOwned,
          copiedLegacy,
          completionNotice(firstForkJob, "completed", "first new fork result", {
            id: "new-fork-completion",
            native: true,
          }),
        ])

        const sourceStatus = await statusV2(captured, source)
        assert.equal(jobByHostId(sourceStatus, sourceChild).executionState, "running")
        assert.equal(jobByHostId(sourceStatus, sourceChild).resultPreview, "")
        assert.equal(jobByHostId(sourceStatus, sourceOutcome).notificationState, "pending")
        let status = await statusV2(captured, fork)
        assert.equal(jobByHostId(status, firstForkJob).executionState, "completed")
        assert.equal(jobByHostId(status, firstForkJob).resultPreview, "first new fork result")

        const firstBoard = boardPart(first.messages.at(-1))
        assert.ok(firstBoard.text.includes("first new fork result"))
        assert.equal(firstBoard.text.includes(sourceChild), false)
        assert.equal(firstBoard.text.includes(sourceOutcome), false)
        const ownedAfter = first.messages.find((message) => message.id === "copied-owned-board")
        assert.equal(
          ownedAfter.content.some((part) => part.text?.includes(SENTINEL)),
          false,
          "copied owned Board part is removed"
        )
        assert.equal(ownedAfter.content.at(-1).text, "source instructions")
        const legacyAfter = first.messages.find((message) => message.id === boundary)
        assert.deepEqual(legacyAfter.content, [{ type: "text", text: "legacy surrounding" }])

        await launchV2(captured, { child: secondForkJob, parent: fork })
        const second = await contextV2(captured, fork, "later fork primary", [
          completionNotice(sourceChild, "completed", "replayed copied completion", {
            id: "copied-completion",
            native: true,
          }),
          completionNotice(sourceChild, "completed", "later idless copied completion", {
            native: true,
          }),
          copiedOwnedReplay,
          completionNotice(secondForkJob, "completed", "second new fork result", {
            id: "second-new-fork-completion",
            native: true,
          }),
        ])
        assert.equal(
          jobByHostId(await statusV2(captured, source), sourceChild).executionState,
          "running"
        )
        status = await statusV2(captured, fork)
        assert.equal(jobByHostId(status, secondForkJob).executionState, "completed")
        assert.equal(jobByHostId(status, secondForkJob).resultPreview, "second new fork result")
        const secondBoard = boardPart(second.messages.at(-1))
        assert.ok(secondBoard.text.includes("first new fork result"))
        assert.ok(secondBoard.text.includes("second new fork result"))
        assert.equal(secondBoard.text.includes(sourceChild), false)
        assert.equal(
          second.messages
            .find((message) => message.id === "copied-owned-board")
            .content.some((part) => part.text?.includes(SENTINEL)),
          false,
          "later copied owned Boards are removed too"
        )

        await idleV2(captured, fork)
        status = await statusV2(captured, fork)
        assert.equal(jobByHostId(status, firstForkJob).notificationState, "acknowledged")
        assert.equal(jobByHostId(status, secondForkJob).notificationState, "acknowledged")
        assert.equal(
          jobByHostId(await statusV2(captured, source), sourceOutcome).notificationState,
          "pending"
        )
        events.push({ type: "session.idle", data: { sessionID: source } })
        await drainV2Events()
        const finalSource = await statusV2(captured, source)
        assert.equal(jobByHostId(finalSource, sourceOutcome).notificationState, "pending")
        assert.equal(jobByHostId(finalSource, sourceChild).executionState, "running")
      } finally {
        await cleanup?.()
      }
    })
  }
})

test("idless copied Boards are removed with exact surrounding user text", async (t) => {
  for (const kind of ["owned", "embedded legacy"]) {
    await t.test(kind, async (t) => {
      const filePath = useTemporaryStorage(t)
      const { setupParallelV2 } = await importModule(PARALLEL_PATH)
      const source = `idless-${kind}-source`
      const fork = `idless-${kind}-fork`
      const boundary = `idless-${kind}-boundary`
      const sourceChild = `idless-${kind}-source-child`
      const { ctx, captured } = makeV2Context(filePath, {
        getSession: async ({ sessionID }) =>
          sessionID === fork
            ? { fork: { sessionID: source, boundary }, parentID: source }
            : { id: sessionID, status: "running" },
      })
      const cleanup = await setupParallelV2(ctx)
      try {
        await launchV2(captured, { child: sourceChild, parent: source })
        const sourcePrimary = await contextV2(captured, source, "source request")
        const copiedBoard = structuredClone(boardPart(sourcePrimary.messages.at(-1)))
        assert.ok(copiedBoard.text.includes(sourceChild))
        const copiedMessage =
          kind === "owned"
            ? {
                role: "user",
                content: [
                  { type: "text", text: "owned before" },
                  copiedBoard,
                  { type: "text", text: "owned after" },
                ],
              }
            : {
                role: "user",
                content: [
                  {
                    type: "text",
                    text: `legacy before\n\n${copiedBoard.text}\n\nlegacy after`,
                  },
                ],
              }

        await contextV2(captured, fork, "fork request", [
          {
            id: boundary,
            role: "user",
            content: [{ type: "text", text: "copied boundary" }],
          },
          copiedMessage,
        ])

        assert.equal(
          jobByHostId(await statusV2(captured, source), sourceChild).executionState,
          "running"
        )
        if (kind === "owned") {
          assert.deepEqual(copiedMessage.content, [
            { type: "text", text: "owned before" },
            { type: "text", text: "owned after" },
          ])
        } else {
          assert.deepEqual(copiedMessage.content, [
            { type: "text", text: "legacy before\n\nlegacy after" },
          ])
        }
      } finally {
        await cleanup?.()
      }
    })
  }
})

test("fork lookup failure skips native scanning and retries detection on the next primary", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const source = "fork-lookup-source"
  const fork = "fork-lookup-target"
  let lookups = 0
  const { ctx, captured } = makeV2Context(filePath, {
    getSession: async ({ sessionID }) => {
      if (sessionID !== fork) return { id: sessionID, status: "running" }
      lookups += 1
      if (lookups === 1) throw new Error("temporary fork metadata failure")
      return { fork: { sessionID: source, boundary: "copied-lookup" }, parentID: source }
    },
  })
  const cleanup = await setupParallelV2(ctx)
  const sourceChild = "fork-lookup-source-child"
  const forkChild = "fork-lookup-new-child"
  try {
    await launchV2(captured, { child: sourceChild, parent: source })
    await launchV2(captured, { child: forkChild, parent: fork })
    const hook = captured.sessionHooks.fork?.at(-1)
    assert.equal(typeof hook, "function")
    await hook({ sessionID: fork })
    const messages = [
      completionNotice(sourceChild, "completed", "lookup copied source result", {
        id: "copied-lookup",
        native: true,
      }),
      completionNotice(forkChild, "completed", "lookup new fork result", {
        id: "new-after-lookup",
        native: true,
      }),
    ]

    await contextV2(captured, fork, "first lookup failure", messages)
    assert.equal(
      jobByHostId(await statusV2(captured, source), sourceChild).executionState,
      "running"
    )
    assert.equal(jobByHostId(await statusV2(captured, fork), forkChild).executionState, "running")

    const retry = await contextV2(captured, fork, "retry lookup", messages)
    assert.equal(lookups, 2)
    assert.equal(
      jobByHostId(await statusV2(captured, source), sourceChild).executionState,
      "running"
    )
    assert.equal(jobByHostId(await statusV2(captured, fork), forkChild).executionState, "completed")
    assert.ok(boardPart(retry.messages.at(-1)).text.includes("lookup new fork result"))
  } finally {
    await cleanup?.()
  }
})

test("known fork boundary missing from truncated history retries without permanently copying new IDs", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const source = "fork-truncated-source"
  const fork = "fork-truncated-target"
  const boundary = "fork-truncated-boundary"
  const sourceChild = "fork-truncated-source-child"
  const sourceOutcome = "fork-truncated-source-outcome"
  const forkChild = "fork-truncated-new-child"
  const { ctx, captured } = makeV2Context(filePath, {
    getSession: async ({ sessionID }) =>
      sessionID === fork
        ? { fork: { sessionID: source, boundary }, parentID: source }
        : { id: sessionID, status: "running" },
  })
  const cleanup = await setupParallelV2(ctx)
  try {
    await launchV2(captured, { child: sourceChild, parent: source })
    await launchV2(captured, {
      child: sourceOutcome,
      parent: source,
      status: "completed",
      output: "source-only truncated result",
    })
    await launchV2(captured, { child: forkChild, parent: fork })
    const copiedCompletion = completionNotice(
      sourceChild,
      "completed",
      "copied pre-boundary result",
      { id: "fork-truncated-copied-completion", native: true }
    )
    const newCompletion = completionNotice(
      forkChild,
      "completed",
      "new post-boundary fork result",
      {
        id: "fork-truncated-new-completion",
        native: true,
      }
    )
    const boundaryMessage = {
      id: boundary,
      role: "user",
      content: [{ type: "text", text: "ordered copied boundary" }],
    }

    const truncated = await contextV2(captured, fork, "truncated fork history", [
      copiedCompletion,
      newCompletion,
    ])
    const sourceStatus = await statusV2(captured, source)
    assert.equal(jobByHostId(sourceStatus, sourceChild).executionState, "running")
    assert.equal(jobByHostId(sourceStatus, sourceOutcome).notificationState, "pending")
    assert.equal(
      jobByHostId(await statusV2(captured, fork), forkChild).executionState,
      "running",
      "an unavailable known boundary fails closed for this pass"
    )
    assert.equal(boardPart(truncated.messages.at(-1)).text.includes(sourceChild), false)
    assert.equal(boardPart(truncated.messages.at(-1)).text.includes(sourceOutcome), false)

    const ordered = await contextV2(captured, fork, "ordered fork history", [
      copiedCompletion,
      boundaryMessage,
      newCompletion,
    ])
    const orderedSource = await statusV2(captured, source)
    assert.equal(jobByHostId(orderedSource, sourceChild).executionState, "running")
    assert.equal(jobByHostId(orderedSource, sourceChild).resultPreview, "")
    assert.equal(jobByHostId(orderedSource, sourceOutcome).notificationState, "pending")
    const orderedFork = await statusV2(captured, fork)
    assert.equal(jobByHostId(orderedFork, forkChild).executionState, "completed")
    assert.equal(jobByHostId(orderedFork, forkChild).resultPreview, "new post-boundary fork result")
    const forkBoard = boardPart(ordered.messages.at(-1)).text
    assert.ok(forkBoard.includes("new post-boundary fork result"))
    assert.equal(forkBoard.includes(sourceChild), false)
    assert.equal(forkBoard.includes(sourceOutcome), false)
  } finally {
    await cleanup?.()
  }
})

test("fork without a boundary conservatively copies only initially visible message IDs", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const source = "fork-no-boundary-source"
  const fork = "fork-no-boundary-target"
  const { ctx, captured } = makeV2Context(filePath, {
    getSession: async ({ sessionID }) =>
      sessionID === fork
        ? { fork: { sessionID: source }, parentID: source }
        : { id: sessionID, status: "running" },
  })
  const cleanup = await setupParallelV2(ctx)
  const sourceChild = "fork-no-boundary-source-child"
  const initialForkChild = "fork-no-boundary-initial-child"
  const laterForkChild = "fork-no-boundary-later-child"
  try {
    await launchV2(captured, { child: sourceChild, parent: source })
    await launchV2(captured, { child: initialForkChild, parent: fork })
    await contextV2(captured, fork, "initialize without boundary", [
      completionNotice(sourceChild, "completed", "unknown-boundary source result", {
        id: "unknown-boundary-copied",
        native: true,
      }),
      completionNotice(initialForkChild, "completed", "conservatively copied fork result", {
        id: "unknown-boundary-initial",
        native: true,
      }),
    ])
    assert.equal(
      jobByHostId(await statusV2(captured, source), sourceChild).executionState,
      "running"
    )
    assert.equal(
      jobByHostId(await statusV2(captured, fork), initialForkChild).executionState,
      "running"
    )

    await launchV2(captured, { child: laterForkChild, parent: fork })
    const later = await contextV2(captured, fork, "new ID after initialization", [
      completionNotice(sourceChild, "completed", "replayed unknown-boundary source result", {
        id: "unknown-boundary-copied",
        native: true,
      }),
      completionNotice(laterForkChild, "completed", "genuinely later fork result", {
        id: "unknown-boundary-later",
        native: true,
      }),
    ])
    assert.equal(
      jobByHostId(await statusV2(captured, source), sourceChild).executionState,
      "running"
    )
    const laterForkStatus = await statusV2(captured, fork)
    assert.equal(jobByHostId(laterForkStatus, initialForkChild).executionState, "running")
    assert.equal(jobByHostId(laterForkStatus, laterForkChild).executionState, "completed")
    assert.ok(boardPart(later.messages.at(-1)).text.includes("genuinely later fork result"))
  } finally {
    await cleanup?.()
  }
})

test("setup overlapping final close waits before reopening the storage identity", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const firstClient = await openServiceClient(filePath)
  const originalDispose = firstClient.dispose
  let releaseClose
  let notifyCloseStarted
  const closeStarted = new Promise((resolve) => {
    notifyCloseStarted = resolve
  })
  firstClient.dispose = async () => {
    if (releaseClose === undefined) {
      notifyCloseStarted()
      await new Promise((resolve) => {
        releaseClose = resolve
      })
    }
    return originalDispose()
  }

  const first = makeV2Context(filePath, { boardServiceClient: firstClient })
  const firstCleanup = await setupParallelV2(first.ctx)
  await launchV2(first.captured, { child: "v2-close-race-first" })
  const second = makeV2Context(filePath)
  let firstCleanupPromise
  let secondSetupPromise
  let secondCleanup
  try {
    firstCleanupPromise = firstCleanup()
    await closeStarted

    let secondSettled = false
    secondSetupPromise = setupParallelV2(second.ctx).then((cleanup) => {
      secondSettled = true
      secondCleanup = cleanup
      return cleanup
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(secondSettled, false, "setup waits for close settlement")

    releaseClose()
    secondCleanup = await secondSetupPromise
    assert.equal(secondSettled, true, "a fresh service connection opens only after close settles")
    await launchV2(second.captured, { child: "v2-close-race-second" })
    assert.ok(jobByHostId(await statusV2(second.captured), "v2-close-race-second"))
    assert.ok(jobByHostId(await statusV2(second.captured), "v2-close-race-first"))
  } finally {
    releaseClose?.()
    await firstCleanupPromise
    if (secondSetupPromise) secondCleanup = await secondSetupPromise
    await secondCleanup?.()
  }

  const persisted = readStore(filePath)
  assert.deepEqual(persisted.jobs.map((job) => job.hostTaskId).sort(), [
    "v2-close-race-first",
    "v2-close-race-second",
  ])
})

test("corrupt stores are preserved and exposed through host diagnostics", async (t) => {
  const filePath = useTemporaryStorage(t)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const corruptBytes = "{ definitely not json"
  fs.writeFileSync(filePath, corruptBytes)
  t.mock.method(console, "warn", () => {})
  const previousWindow = process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW
  process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW = "1"
  t.after(() => {
    if (previousWindow === undefined) delete process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW
    else process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW = previousWindow
  })
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured } = makeV2Context(filePath)
  const cleanup = await setupParallelV2(ctx)
  try {
    const status = await statusV2(captured)
    assert.ok(
      status.diagnostics.some(
        (entry) =>
          entry.code === "ERR_JOB_STORE_CORRUPT" ||
          (entry.code === "ERR_OPENCODE_BOARD_NON_DURABLE" &&
            /unreadable or corrupt/i.test(entry.message))
      ),
      "a corrupt snapshot is surfaced as a persistence diagnostic"
    )
    assert.equal(fs.readFileSync(filePath, "utf8"), corruptBytes, "corrupt bytes are preserved")
    const directory = path.dirname(filePath)
    assert.equal(fs.existsSync(path.join(directory, "profile-tenure")), false)
    assert.equal(fs.existsSync(path.join(directory, "artifacts")), false)
    assert.equal(fs.existsSync(path.join(directory, "profile-writer.json")), false)
  } finally {
    await cleanup?.()
  }
})

test("twenty fresh candidate setup/delivery/no-ack cycles bound attempts and reject stale evidence", async (t) => {
  const filePath = useTemporaryStorage(t)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const parentSessionId = "candidate-restart-parent"
  const job = {
    id: "candidate-restart-job",
    host: "host-a",
    hostTaskId: "candidate-restart-child",
    parentSessionId,
    childName: "candidate-restart-child",
    alias: "exp-restart",
    agent: "explore",
    description: "Exercise durable candidate restart recovery",
    executionState: "completed",
    notificationState: "pending",
    resultSummary: "complete restart result",
    launchedAt: 1_000,
    updatedAt: 2_000,
    terminalAt: 2_000,
    revision: 1,
  }
  fs.writeFileSync(
    filePath,
    `${JSON.stringify({ version: 1, revision: 1, jobs: [job] }, null, 2)}\n`,
    "utf8"
  )

  const { JobBoard, JsonJobStore, parseEventSegment } = await importModule(
    path.join(ROOT, "packages", "core", "src", "index.js")
  )
  const { createDurableV2Controller } = await importModule(
    path.join(ROOT, "packages", "opencode", "src", "durable-v2", "controller.js")
  )
  let nextAttempt = 0
  const staleEvidence = []

  for (let cycle = 0; cycle < 20; cycle += 1) {
    const store = new JsonJobStore({ filePath, clock: () => 9_000 + cycle })
    const board = await JobBoard.open({
      store,
      clock: () => 9_000 + cycle,
      idGenerator: () => "unused-job-id",
    })
    const calls = []
    const host = {
      hostVersion: "host-a",
      capabilities: {
        successfulPrimaryHash: "opencode-request-message-sha256-v1",
        typedCapacityErrors: true,
      },
      getModelRef: () => "model-a",
      getCompactionEpoch: () => "epoch-a",
      synthetic: async (input) => {
        calls.push(input)
        return { messageId: `restart-message-${cycle}` }
      },
    }
    const controller = createDurableV2Controller({
      board,
      host,
      storageDurable: true,
      idGenerator: () => String(++nextAttempt).padStart(36, "0"),
    })

    await controller.activate(parentSessionId)
    assert.equal(calls.length, 1)
    const currentEvent = board.listSemanticEvents(parentSessionId)[0]
    const currentSegment = currentEvent.segments[0]
    const currentAttempt = currentSegment.attempts[0]
    const envelope = parseEventSegment(calls[0].text)
    assert.equal(envelope.semanticRevision, 1)
    assert.equal(envelope.attemptId, currentAttempt.attemptId)
    assert.equal(
      envelope.redeliveryOf,
      cycle === 0 ? null : staleEvidence.at(-1).envelope.attemptId
    )

    for (const stale of staleEvidence) {
      assert.equal(
        await controller.handleInboxDelivered({
          type: "session.inbox.delivered",
          sessionID: parentSessionId,
          message: {
            id: stale.messageId,
            role: "user",
            parts: [{ type: "text", text: stale.text }],
          },
        }),
        false,
        `stale attempt ${stale.envelope.attemptId} at cycle ${cycle}`
      )
    }

    const messageId = `restart-message-${cycle}`
    assert.equal(
      await controller.handleInboxDelivered({
        type: "session.inbox.delivered",
        sessionID: parentSessionId,
        message: {
          id: messageId,
          role: "user",
          parts: [{ type: "text", text: calls[0].text }],
        },
      }),
      true
    )
    const delivered = board.listSemanticEvents(parentSessionId)[0]
    assert.equal(delivered.state, "injected")
    assert.equal(delivered.semanticRevision, 1)
    assert.equal(delivered.segments.length, 1)
    assert.equal(delivered.segments[0].attempts.length, 1)
    assert.equal(delivered.segments[0].attempts[0].acknowledgedAt, undefined)
    assert.equal(delivered.segments[0].currentAttemptId, currentAttempt.attemptId)
    assert.equal(board.getParentProtocol(parentSessionId).nextSemanticRevision, 2)
    assert.equal(board.get(job.id).executionState, "completed")
    assert.equal(board.get(job.id).notificationState, "injected")

    staleEvidence.push({ text: calls[0].text, messageId, envelope })
    await controller.dispose()
    await board.close()
  }

  assert.equal(nextAttempt, 20)
  const persisted = JSON.parse(fs.readFileSync(filePath, "utf8"))
  assert.equal(persisted.deliveries.length, 1)
  assert.equal(persisted.deliveries[0].segments[0].attempts.length, 1)
  assert.equal(persisted.deliveries[0].segments[0].attempts[0].acknowledgedAt, undefined)
  assert.equal(persisted.parents[0].nextSemanticRevision, 2)
})

test("the Board Service adopts a legacy snapshot and still gates an incompatible writer protocol", async (t) => {
  const filePath = useTemporaryStorage(t)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      version: 2,
      revision: 0,
      jobs: [],
      parents: [],
      deliveries: [],
      checkpoints: [],
      tombstones: [],
    }),
    "utf8"
  )
  const previous = process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW
  delete process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW
  t.after(() => {
    if (previous === undefined) delete process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW
    else process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW = previous
  })
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)

  // A legacy Board without a writer marker is adopted by the service as the
  // profile's single durable writer; the host no longer owns a local writer.
  const legacy = makeV2Context(filePath)
  const legacyCleanup = await setupParallelV2(legacy.ctx)
  try {
    await launchV2(legacy.captured, { child: "legacy-adopted-child" })
    await waitFor(
      () => readStore(filePath).jobs.some((job) => job.hostTaskId === "legacy-adopted-child"),
      "legacy Board adoption persists through the service"
    )
  } finally {
    await legacyCleanup?.()
  }
  const core = await importModule(path.join(ROOT, "packages", "core", "src", "index.js"))
  await core.stopBoardService({ profileRoot: path.dirname(path.dirname(filePath)) })

  // A different writer protocol is a downgrade/mixed-version boundary: the
  // service refuses to start without an externally confirmed maintenance
  // window and never rewrites the existing bytes.
  const markerPath = path.join(path.dirname(filePath), "profile-writer.json")
  fs.writeFileSync(
    markerPath,
    `${JSON.stringify({ schemaVersion: 1, protocol: "omagents-profile-tenure-v0", host: "opencode" })}\n`,
    "utf8"
  )
  const protectedBytes = fs.readFileSync(filePath, "utf8")
  const blocked = makeV2Context(filePath)
  let blockedCapabilities
  const blockedCleanup = await setupParallelV2(blocked.ctx, {
    onCapabilities: (read) => {
      blockedCapabilities = read
    },
  })
  try {
    await launchV2(blocked.captured, { child: "blocked-window-child" })
    assert.equal(
      fs.readFileSync(filePath, "utf8"),
      protectedBytes,
      "legacy bytes are never rewritten"
    )
    assert.equal(blockedCapabilities().board.status, "unsupported")
  } finally {
    await blockedCleanup?.()
  }

  process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW = "1"
  const second = makeV2Context(filePath)
  const confirmedCleanup = await setupParallelV2(second.ctx)
  try {
    await launchV2(second.captured, { child: "confirmed-window-child" })
    await waitFor(
      () => readStore(filePath).jobs.some((job) => job.hostTaskId === "confirmed-window-child"),
      "confirmed window enables the durable service writer"
    )
  } finally {
    await confirmedCleanup?.()
  }
})

test("read_artifact requires a real session and cancellation authorizes before interrupting", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured, interruptions } = makeV2Context(filePath)
  const cleanup = await setupParallelV2(ctx)
  try {
    const read = captured.tools.get("read_artifact")
    const withoutSession = await read.execute({ artifactId: "a".repeat(64) })
    assert.match(withoutSession.content, /session-scoped invocation/i)

    const unknown = await read.execute({ artifactId: "a".repeat(64) }, { sessionID: "parent-v2" })
    assert.match(unknown.content, /No artifact exists/i)

    await launchV2(captured, { child: "cancel-auth-child" })
    const status = await statusV2(captured, "parent-v2")
    const job = status.tasks.find((entry) => entry.description === "cancel-auth-child")
    assert.ok(job)

    const foreignCancellation = await captured.tools
      .get("cancel_task")
      .execute({ task_id: job.alias }, { sessionID: "foreign-parent" })
    assert.match(foreignCancellation.content, /No background task found/i)
    assert.equal(interruptions.length, 0, "authorization must precede the host interrupt")

    const accepted = await captured.tools
      .get("cancel_task")
      .execute({ task_id: job.alias }, { sessionID: "parent-v2" })
    assert.match(accepted.content, /Cancellation requested/i)
    assert.equal(interruptions.length, 1)
  } finally {
    await cleanup?.()
  }
})

test("a replaced profile tenure fences OpenCode saves, presentation, and acknowledgement", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured } = makeV2Context(filePath)
  const cleanup = await setupParallelV2(ctx)
  const child = "v2-tenure-child"
  const tenurePath = path.join(path.dirname(filePath), "profile-tenure", "owner.json")
  try {
    await launchV2(captured, { child })
    const persisted = await waitForStoreJobs(filePath, [child])
    assert.ok(persisted, "the first runtime is a durable writer")
    const durableBytes = fs.readFileSync(filePath, "utf8")

    // Simulate a replaced tenure: another writer's valid owner record now holds
    // the profile. No takeover happens here; the old runtime must lose custody.
    const owner = JSON.parse(fs.readFileSync(tenurePath, "utf8"))
    fs.writeFileSync(
      tenurePath,
      `${JSON.stringify({ ...owner, token: "replacement-owner-token", pid: owner.pid + 1 })}\n`
    )

    const event = await contextV2(captured, "parent-v2", "turn after tenure loss", [
      completionNotice(child, "completed", "unpersisted tenure result"),
    ])
    // Presentation requires a confirmed durable flush; the outcome stays pending.
    assert.equal(
      event.messages.at(-1).content.some((part) => part.text?.includes(SENTINEL)),
      false,
      "a lost tenure cannot present a new Board"
    )
    // The fenced save fails asynchronously after the tenure is replaced, so the
    // diagnostic arrives shortly after the context call rather than during it.
    const tenureLostCodes = new Set([
      "ERR_OPENCODE_PROFILE_TENURE_LOST",
      "ERR_JOB_BOARD_PERSIST",
      "ERR_JOB_STORE_WRITE",
    ])
    await waitFor(
      async () =>
        (await statusV2(captured)).diagnostics.some((diagnostic) =>
          tenureLostCodes.has(diagnostic.code)
        ),
      "tenure-loss diagnostic"
    )
    let status = await statusV2(captured)
    const job = jobByHostId(status, child)
    assert.equal(job.executionState, "completed", "the in-memory Board keeps the observation")
    assert.equal(job.notificationState, "pending")
    for (const diagnostic of status.diagnostics) {
      assert.equal(diagnostic.message.includes("replacement-owner-token"), false)
      assert.equal(JSON.stringify(diagnostic).includes(filePath), false)
    }

    // Heuristic idle acknowledgement is withheld while durability is unproven.
    await idleV2(captured, "parent-v2")
    status = await statusV2(captured)
    assert.equal(jobByHostId(status, child).notificationState, "pending")

    // Capture/acknowledgement paths never rewrote the owner's file.
    assert.equal(fs.readFileSync(filePath, "utf8"), durableBytes)

    // Under the shared service a second runtime is a client of the same
    // durable Board, not a second in-memory writer. The fenced service refuses
    // further writes after tenure loss, so the second runtime also cannot add a
    // new job and the owner's bytes stay untouched.
    const { pathToFileURL } = await import("node:url")
    const isolated = await import(`${pathToFileURL(PARALLEL_PATH).href}?tenure-isolated=1`)
    const second = makeV2Context(filePath)
    const secondCleanup = await isolated.setupParallelV2(second.ctx)
    try {
      const seen = JSON.parse(
        (await second.captured.tools.get("parallel_status").execute({}, { sessionID: "parent-v2" }))
          .content
      )
      assert.equal(seen.total, 1, "the second runtime shares the durable service Board")
      await launchV2(second.captured, { child: "second-writer-child" })
      assert.equal(fs.readFileSync(filePath, "utf8"), durableBytes)
      const persistedJob = readStore(filePath).jobs.find((job) => job.hostTaskId === child)
      assert.equal(
        persistedJob.executionState,
        "running",
        "the owner's file never received the fenced terminal write"
      )
      assert.equal(persistedJob.notificationState, undefined)
      assert.equal(
        readStore(filePath).jobs.some((job) => job.hostTaskId === "second-writer-child"),
        false,
        "a second client cannot write after tenure loss"
      )
    } finally {
      await secondCleanup?.().catch(() => {})
    }
  } finally {
    // Custody loss makes the close path fail loudly instead of claiming durable
    // state; this is the expected fail-closed outcome.
    await cleanup?.().catch(() => {})
  }
})

test("direct idle after a tenure replacement can never publish an acknowledged outcome", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured } = makeV2Context(filePath)
  const cleanup = await setupParallelV2(ctx)
  const child = "v2-tenure-ack-child"
  const tenurePath = path.join(path.dirname(filePath), "profile-tenure", "owner.json")
  try {
    await launchV2(captured, { child })
    await waitForStoreJobs(filePath, [child])
    const presented = await contextV2(captured, "parent-v2", "present once", [
      completionNotice(child, "completed", "durable result"),
    ])
    assert.ok(boardPart(presented.messages.at(-1))?.text.includes("durable result"))
    let status = await statusV2(captured)
    assert.equal(jobByHostId(status, child).notificationState, "injected")
    await waitFor(
      () =>
        readStore(filePath).jobs.find((job) => job.hostTaskId === child).notificationState ===
        "injected",
      "durable presentation evidence"
    )
    const durableBytes = fs.readFileSync(filePath, "utf8")

    // Replace the tenure and go straight to idle: no intervening operation has a
    // chance to observe or pre-mark the loss.
    const owner = JSON.parse(fs.readFileSync(tenurePath, "utf8"))
    fs.writeFileSync(
      tenurePath,
      `${JSON.stringify({ ...owner, token: "replacement-owner-token", pid: owner.pid + 1 })}\n`
    )

    await idleV2(captured, "parent-v2")

    // The fenced store records the tenure loss only when the next admitted
    // save re-verifies ownership, and the pending notification save may settle
    // before the replacement on a fast filesystem. One more context request
    // deterministically drives a post-replacement save so the loss is observed.
    await contextV2(captured, "parent-v2", "observe the tenure loss", [])

    status = await statusV2(captured)
    const job = jobByHostId(status, child)
    assert.notEqual(job.notificationState, "acknowledged")
    assert.equal(job.notificationState, "injected", "the unconfirmed acknowledgement is retained")
    assert.equal(fs.readFileSync(filePath, "utf8"), durableBytes)
    assert.equal(
      readStore(filePath).jobs.find((entry) => entry.hostTaskId === child).notificationState,
      "injected",
      "no durable acknowledgement was claimed"
    )
    assert.ok(
      status.diagnostics.some(
        (diagnostic) =>
          diagnostic.code === "ERR_OPENCODE_PROFILE_TENURE_LOST" ||
          diagnostic.code === "ERR_JOB_BOARD_PERSIST" ||
          diagnostic.code === "ERR_JOB_STORE_WRITE"
      )
    )
  } finally {
    await cleanup?.().catch(() => {})
  }
})

test("a failed durable acknowledgement restores injected state and clears presentation", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const client = await openServiceClient(filePath)
  const originalRequest = client.request
  let failNextSave = false
  client.request = async (method, params, options) => {
    if (failNextSave && method === "board.acknowledgePresentedOutcomes") {
      failNextSave = false
      const error = new Error("forced acknowledgement save failure")
      error.code = "ERR_JOB_BOARD_PERSIST"
      throw error
    }
    return originalRequest(method, params, options)
  }

  const { ctx, captured } = makeV2Context(filePath, { boardServiceClient: client })
  const cleanup = await setupParallelV2(ctx)
  const child = "v2-ack-save-child"
  try {
    await launchV2(captured, { child })
    await waitForStoreJobs(filePath, [child])
    const presented = await contextV2(captured, "parent-v2", "present once", [
      completionNotice(child, "completed", "restored result"),
    ])
    assert.ok(boardPart(presented.messages.at(-1))?.text.includes("restored result"))
    const status = await statusV2(captured)
    assert.equal(jobByHostId(status, child).notificationState, "injected")
    await waitFor(
      () =>
        readStore(filePath).jobs.find((entry) => entry.hostTaskId === child).notificationState ===
        "injected",
      "durable presentation evidence"
    )

    // The acknowledgement's own durable write is rejected.
    failNextSave = true
    await idleV2(captured, "parent-v2")

    const failedStatus = await statusV2(captured)
    const job = jobByHostId(failedStatus, child)
    assert.notEqual(job.notificationState, "acknowledged")
    assert.equal(job.notificationState, "injected", "the failed ack is rolled back")
    assert.equal(
      readStore(filePath).jobs.find((entry) => entry.hostTaskId === child).notificationState,
      "injected",
      "no durable acknowledgement was claimed"
    )
    assert.ok(
      failedStatus.diagnostics.some(
        (diagnostic) =>
          diagnostic.code === "ERR_OPENCODE_PROFILE_TENURE_LOST" ||
          diagnostic.code === "ERR_JOB_BOARD_PERSIST" ||
          diagnostic.code === "ERR_JOB_STORE_WRITE"
      )
    )

    // A second idle cannot resurrect the acknowledgement from the failed write.
    await idleV2(captured, "parent-v2")
    assert.equal(jobByHostId(await statusV2(captured), child).notificationState, "injected")
  } finally {
    await cleanup?.().catch(() => {})
  }
})

test("a failed acknowledgement clears presented evidence so a later idle cannot resurrect it", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const client = await openServiceClient(filePath)
  const originalRequest = client.request
  let failNextAcknowledgement = true
  client.request = async (method, params, options) => {
    if (failNextAcknowledgement && method === "board.acknowledgePresentedOutcomes") {
      failNextAcknowledgement = false
      const error = new Error("forced acknowledgement failure")
      error.code = "ERR_JOB_BOARD_PERSIST"
      throw error
    }
    return originalRequest(method, params, options)
  }

  const { ctx, captured } = makeV2Context(filePath, { boardServiceClient: client })
  const cleanup = await setupParallelV2(ctx)
  const child = "v2-ack-evidence-child"
  try {
    await launchV2(captured, { child })
    await waitForStoreJobs(filePath, [child])
    const presented = await contextV2(captured, "parent-v2", "present once", [
      completionNotice(child, "completed", "evidence result"),
    ])
    assert.ok(boardPart(presented.messages.at(-1))?.text.includes("evidence result"))
    assert.equal(jobByHostId(await statusV2(captured), child).notificationState, "injected")

    // The first acknowledgement attempt fails before any Core mutation; the
    // runtime-presented evidence must not survive it.
    await idleV2(captured, "parent-v2")
    assert.equal(jobByHostId(await statusV2(captured), child).notificationState, "injected")

    // The second idle has healthy persistence and no presented evidence, so it
    // cannot acknowledge the outcome the failed attempt tried to retire.
    await idleV2(captured, "parent-v2")
    assert.equal(
      jobByHostId(await statusV2(captured), child).notificationState,
      "injected",
      "failed evidence was cleared instead of being replayed"
    )
    assert.equal(
      readStore(filePath).jobs.find((entry) => entry.hostTaskId === child).notificationState,
      "injected"
    )

    // A genuinely new presentation restores evidence, and a healthy idle then
    // acknowledges exactly that evidence.
    const again = await contextV2(captured, "parent-v2", "present again")
    assert.ok(boardPart(again.messages.at(-1))?.text.includes("evidence result"))
    await idleV2(captured, "parent-v2")
    assert.equal(jobByHostId(await statusV2(captured), child).notificationState, "acknowledged")
  } finally {
    await cleanup?.().catch(() => {})
  }
})
