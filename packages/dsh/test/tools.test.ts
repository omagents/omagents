import { test } from "node:test"
import assert from "node:assert/strict"

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { Context } from "@deepseek-ai/cordis"
import CommandRuntime from "@deepseek-ai/dsh-commands"
import { validateJsonSchemaValue } from "@deepseek-ai/dsh-tools"
import {
  createArtifactStore,
  createTrustedResultWriter,
  fingerprintCurrentOutcome,
  JobBoard,
} from "@omagents/core"

import { createHealthRecords, setDshCapabilityDiagnostics } from "../dist/host/health.js"
import { registerDshCommands } from "../dist/host/register-commands.js"
import { registerDshTools } from "../dist/host/register-tools.js"

function createBoard() {
  let now = 1_000
  let nextId = 0
  const board = new JobBoard({
    profileId: "default",
    clock: () => now,
    idGenerator: () => `dsh-job-${++nextId}`,
  })
  return {
    board,
    setNow(value) {
      now = value
    },
  }
}

function launch(overrides = {}) {
  return {
    host: "dsh",
    hostTaskId: "child-1",
    parentSessionId: "parent-1",
    childName: "child-one",
    agent: "explore",
    description: "Inspect the current project",
    ...overrides,
  }
}

function healthyRecords() {
  return createHealthRecords(() => [])
}

function createToolRegistry(activated) {
  const definitions = new Map()
  return {
    definitions,
    register(definition) {
      definitions.set(definition.name, definition)
      activated?.resolve()
      return () => definitions.delete(definition.name)
    },
  }
}

function createCommandRegistry(activated) {
  const definitions = new Map()
  return {
    definitions,
    register(definition) {
      definitions.set(definition.name, definition)
      activated?.resolve()
      return () => definitions.delete(definition.name)
    },
    find(_agent, name) {
      return definitions.get(name)
    },
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

async function within(promise, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), 2_000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

test("parallel_status returns canonical read-only Core JSON alongside cancellation", async () => {
  const { board, setNow } = createBoard()
  const running = board.registerLaunch(launch())
  const finished = board.registerLaunch(
    launch({ hostTaskId: "child-2", description: "Completed research", agent: "plan" })
  )
  board.registerLaunch(launch({ hostTaskId: "child-3", parentSessionId: "parent-2" }))
  setNow(3_000)
  board.markTerminal(finished.id, { state: "completed", resultSummary: "done" })
  setNow(6_000)
  const registry = createToolRegistry()
  const health = healthyRecords()
  const dispose = registerDshTools({ tools: registry }, board, undefined, health)
  setDshCapabilityDiagnostics(health, "mcp", [
    {
      code: "ERR_DSH_MCP_REGISTRATION",
      message: "The native MCP registry rejected the route.",
      remediation: "Correct the MCP route and reload native registration.",
    },
  ])

  assert.deepEqual(
    [...registry.definitions.keys()],
    ["parallel_status", "read_artifact", "cancel_task", "research_dispatch"]
  )
  const research = await registry.definitions
    .get("research_dispatch")
    .execute({ run_id: "run-1", dispatch_id: "dispatch-1" }, {})
  assert.equal(research.status, "unsupported")
  assert.equal(research.host, "dsh")
  assert.equal(research.code, "ERR_RESEARCH_NATIVE_ENTRY_UNSUPPORTED")
  assert.match(research.reason, /durable pre-start research lease barrier/)
  assert.equal(registry.definitions.has("cancel_task"), true)
  const cancel = registry.definitions.get("cancel_task")
  assert.ok(cancel)
  // Local interruption and external one-shot termination stay distinct; neither
  // is described as resumable.
  assert.match(
    cancel.description,
    /Local interruption stops the current turn while descendants continue/
  )
  assert.match(cancel.description, /external one-shot runs terminate without resume/)
  assert.doesNotMatch(cancel.description, /resume the (?:child|subagent|run)/i)
  const definition = registry.definitions.get("parallel_status")
  assert.equal(definition.isConcurrencySafe({}), true)
  assert.doesNotMatch(definition.description, /\btask\s*\(|background\s*:/)

  const revision = board.revision
  const scoped = await definition.execute({ session_id: "parent-1" }, {})
  assert.equal(scoped.schemaVersion, 1)
  assert.match(scoped.scopeProjectionHash, /^[0-9a-f]{64}$/)
  assert.equal(scoped.tasks[0].hostTaskId, undefined)
  assert.equal(scoped.tasks[0].revision, undefined)
  assert.equal(scoped.total, 2)
  assert.equal(scoped.running, 1)
  assert.equal(scoped.completed, 1)
  assert.equal(scoped.pendingOutcomes, 1)
  assert.equal(scoped.health.mcp.status, "degraded")
  assert.deepEqual(scoped.health.mcp.diagnostics, [
    {
      code: "ERR_DSH_MCP_REGISTRATION",
      reason: "The native MCP registry rejected the route.",
      remediation: "Correct the MCP route and reload native registration.",
    },
  ])
  assert.equal(scoped.tasks.find((job) => job.id === running.id).elapsedSeconds, 5)
  assert.equal(scoped.tasks.find((job) => job.id === finished.id).resultPreview, "done")
  assert.deepEqual(validateJsonSchemaValue(definition.output.schema, scoped), [])

  const unscoped = await definition.execute({}, {})
  assert.equal(unscoped.total, 3)
  const rendered = definition.output.render({ session_id: "parent-1" }, scoped)
  assert.deepEqual(rendered, [{ type: "text", text: JSON.stringify(scoped, null, 2) }])
  assert.equal(board.revision, revision)
  assert.equal(finished.notificationState, "pending")
  assert.deepEqual(board.listPendingOutcomes("parent-1"), [finished])
  assert.equal(health.tools.status, "ready")
  assert.equal(health.host.status, "ready")

  dispose()
  dispose()
  assert.equal(registry.definitions.size, 0)
})

test("DSH validates parallel_status arguments before reading the Board", async () => {
  const { board } = createBoard()
  const registry = createToolRegistry()
  registerDshTools({ tools: registry }, board, undefined, healthyRecords())
  const definition = registry.definitions.get("parallel_status")

  for (const args of [null, [], { session_id: 42 }, { session_id: null }]) {
    await assert.rejects(definition.execute(args, {}), (error) => {
      assert.equal(error.code, "INVALID_ARGS")
      assert.match(error.message, /invalid arguments/)
      return true
    })
  }
  assert.equal((await definition.execute({}, {})).total, 0)
})

test("/ps reads the calling session's Board directly without creating a model message", async (t) => {
  const { board } = createBoard()
  const current = board.registerLaunch(launch({ description: "Current session work" }))
  board.registerLaunch(
    launch({ hostTaskId: "child-2", parentSessionId: "parent-2", description: "Other session" })
  )
  const root = new Context()
  await root.plugin(CommandRuntime)
  t.after(() => root.fiber.dispose())
  const health = healthyRecords()
  const dispose = registerDshCommands(root, board, health)
  setDshCapabilityDiagnostics(health, "mcp", [
    {
      code: "ERR_DSH_MCP_REGISTRATION",
      message: "The native MCP registry rejected the route.",
      remediation: "Correct the MCP route and reload native registration.",
    },
  ])
  const agent = { id: "parent-1", session: { id: "parent-1" }, promptCalls: [] }
  const revision = board.revision

  const command = root.commands.find(agent, "ps")
  assert.ok(command)
  const result = await command.handler({ agent, rawInput: "" })
  assert.equal(result.kind, "success")
  assert.match(result.text, /Alias \| Agent \| Status \| Elapsed \| Description/)
  assert.match(result.text, new RegExp(current.alias))
  assert.match(result.text, /Current session work/)
  assert.doesNotMatch(result.text, /Other session/)
  assert.match(result.text, /mcp ERR_DSH_MCP_REGISTRATION/)
  assert.match(result.text, /The native MCP registry rejected the route/)
  assert.match(result.text, /Remediation: Correct the MCP route and reload native registration/)
  assert.equal(agent.promptCalls.length, 0)
  assert.equal(board.revision, revision)
  assert.equal(current.notificationState, undefined)
  assert.equal(health.commands.status, "ready")
  assert.equal(health.host.status, "ready")

  dispose()
  assert.equal(root.commands.find(agent, "ps"), undefined)
})

test("tool and command registrars activate late services and compose repeat-safe cleanup", async (t) => {
  const { board } = createBoard()
  const health = healthyRecords()
  const root = new Context()
  t.after(() => root.fiber.dispose())
  const disposeTools = registerDshTools(root, board, undefined, health)
  const disposeCommands = registerDshCommands(root, board, health)

  const firstToolActivation = deferred()
  const firstCommandActivation = deferred()
  const firstTools = createToolRegistry(firstToolActivation)
  const firstCommands = createCommandRegistry(firstCommandActivation)
  const removeTools = root.provide("tools", firstTools)
  const removeCommands = root.provide("commands", firstCommands)
  await within(
    Promise.all([firstToolActivation.promise, firstCommandActivation.promise]),
    "initial tool and command activation"
  )
  assert.equal(firstTools.definitions.size, 4)
  assert.equal(firstCommands.definitions.size, 1)

  await removeTools()
  await removeCommands()
  assert.equal(firstTools.definitions.size, 0)
  assert.equal(firstCommands.definitions.size, 0)

  const secondToolActivation = deferred()
  const secondCommandActivation = deferred()
  const secondTools = createToolRegistry(secondToolActivation)
  const secondCommands = createCommandRegistry(secondCommandActivation)
  const removeSecondTools = root.provide("tools", secondTools)
  const removeSecondCommands = root.provide("commands", secondCommands)
  await within(
    Promise.all([secondToolActivation.promise, secondCommandActivation.promise]),
    "tool and command reactivation"
  )

  disposeTools()
  disposeTools()
  disposeCommands()
  disposeCommands()
  assert.equal(secondTools.definitions.size, 0)
  assert.equal(secondCommands.definitions.size, 0)
  await removeSecondTools()
  await removeSecondCommands()

  const lateTools = createToolRegistry()
  const lateCommands = createCommandRegistry()
  root.provide("tools", lateTools)
  root.provide("commands", lateCommands)
  await new Promise((resolveTurn) => setImmediate(resolveTurn))
  assert.equal(lateTools.definitions.size, 0)
  assert.equal(lateCommands.definitions.size, 0)
  assert.equal(health.host.status, "ready")
})

test("native read_artifact authorizes each read, bounds bytes, and accepts nullable sourceBytes", async (t) => {
  const { board } = createBoard()
  const parentJob = board.registerLaunch(launch({ parentSessionId: "parent-1" }))
  const foreignJob = board.registerLaunch(
    launch({ hostTaskId: "child-2", parentSessionId: "parent-2" })
  )
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-dsh-artifacts-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const ownership = { assertOwned() {}, async close() {} }
  t.after(() => ownership.close())
  const store = createArtifactStore({
    root: path.join(root, "artifacts"),
    ownership,
    authorize: { job: (owner) => board.get(owner.jobId) },
  })
  const first = await store.writeArtifact(
    {
      kind: "job",
      host: "dsh",
      profileId: "default",
      parentSessionId: "parent-1",
      jobId: parentJob.id,
    },
    { jobId: parentJob.id, artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "0123456789" }
  )
  const writer = store.createArtifactWriter(
    {
      kind: "job",
      host: "dsh",
      profileId: "default",
      parentSessionId: "parent-2",
      jobId: foreignJob.id,
    },
    { jobId: foreignJob.id, artifactKind: "stdout" },
    { mediaType: "text/plain", sourceBytes: null }
  )
  await writer.start()
  await writer.write("partial")
  const foreign = await writer.finalize({ complete: false, sourceBytes: null })
  await store.markReferenced([first.id, foreign.id])
  const resultWriter = createTrustedResultWriter({ host: "dsh", profileId: "default" })
  await board.recordResult(
    foreignJob.id,
    { summary: "partial", artifacts: [foreign] },
    {
      writer: resultWriter,
    }
  )

  const registry = createToolRegistry()
  const dispose = registerDshTools({ tools: registry }, board, undefined, healthyRecords(), store)
  t.after(() => dispose())
  const read = registry.definitions.get("read_artifact")
  const exec = { agent: { id: "parent-1", session: { header: {} } } }

  const value = await read.execute({ artifactId: first.id, offsetBytes: 2, maxBytes: 3 }, exec)
  assert.equal(value.text, "234")
  assert.equal(value.offsetBytes, 2)
  assert.equal(value.nextOffsetBytes, 5)
  assert.equal(value.eof, false)

  // Invisible and unknown artifacts share one bounded failure.
  const invisible = await read.execute({ artifactId: foreign.id, maxBytes: 3 }, exec).then(
    () => undefined,
    (error) => error
  )
  const unknown = await read.execute({ artifactId: "f".repeat(64), maxBytes: 3 }, exec).then(
    () => undefined,
    (error) => error
  )
  assert.ok(invisible && unknown)
  assert.equal(invisible.message, unknown.message)

  // A valid incomplete stream with sourceBytes:null passes the native schema.
  const status = await registry.definitions
    .get("parallel_status")
    .execute({}, { agent: { id: "parent-2", session: { header: {} } } })
  const task = status.tasks.find((entry: any) => entry.id === foreignJob.id)
  assert.equal(task.artifacts[0].sourceBytes, null)
  assert.deepEqual(
    validateJsonSchemaValue(registry.definitions.get("parallel_status").output.schema, status),
    []
  )
})

test("native read_artifact without an artifact source reports the canonical not-found", async () => {
  const { board } = createBoard()
  const registry = createToolRegistry()
  const dispose = registerDshTools({ tools: registry }, board, undefined, healthyRecords())
  const read = registry.definitions.get("read_artifact")

  for (const artifactId of ["missing", "f".repeat(64)]) {
    await assert.rejects(read.execute({ artifactId }, {}), {
      message: "No authorized artifact exists for the supplied identity",
    })
  }
  dispose()
})

test("a model-driven parallel_status call cannot widen its scope with session_id", async () => {
  const { board } = createBoard()
  const own = board.registerLaunch(launch())
  const foreign = board.registerLaunch(
    launch({ hostTaskId: "child-2", parentSessionId: "parent-2", description: "other work" })
  )
  const registry = createToolRegistry()
  registerDshTools({ tools: registry }, board, undefined, healthyRecords())
  const definition = registry.definitions.get("parallel_status")
  const modelExec = { agent: { id: "parent-1", session: { header: {} } } }
  // The model-facing contract states the real boundary instead of promising a
  // cross-session read that the adapter never grants.
  assert.match(definition.description, /only the calling session's jobs/i)
  assert.match(definition.description, /host-local dispatch/i)

  // A model-driven call is scoped by its own Agent invocation: the omitted
  // selector reads only that parent, and an explicit foreign selector cannot
  // widen the read.
  const scoped = await definition.execute({}, modelExec)
  assert.deepEqual(
    scoped.tasks.map((job: any) => job.id),
    [own.id]
  )
  const widened = await definition.execute({ session_id: "parent-2" }, modelExec)
  assert.deepEqual(
    widened.tasks.map((job: any) => job.id),
    [own.id]
  )
  assert.equal(widened.total, 1)

  // A subagent principal is bound to the child session it actually drives.
  const subagentExec = {
    agent: {
      id: "child-9",
      session: { header: { origin: "subagent", parentSession: "parent-1" } },
    },
  }
  const subagent = await definition.execute({}, subagentExec)
  assert.equal(subagent.total, 0)

  // Only a host-local dispatch without an Agent may select an explicit session.
  const hostLocal = await definition.execute({ session_id: "parent-2" }, {})
  assert.deepEqual(
    hostLocal.tasks.map((job: any) => job.id),
    [foreign.id]
  )
})

test("native cancellation never falls back to a pre-side-effect DTO after the await", async () => {
  const { board } = createBoard()
  const job = board.registerLaunch(launch())
  const tracker = {
    async query() {
      return { kind: "active" as const }
    },
    async cancel(target: { id: string; parentSessionId: string }) {
      // The native side effect settles and the outcome is collected and pruned
      // before the awaited call returns.
      board.markTerminal(target.id, { state: "cancelled" })
      board.observePresentedOutcomes(target.parentSessionId, [
        { jobId: target.id, fingerprint: fingerprintCurrentOutcome(board.get(target.id)) },
      ])
      board.acknowledgeInjected(target.parentSessionId)
      board.prune({ maxAcknowledged: 0 })
    },
  }
  const registry = createToolRegistry()
  const dispose = registerDshTools(
    { tools: registry },
    board,
    tracker as unknown as any,
    healthyRecords()
  )
  try {
    const cancel = registry.definitions.get("cancel_task")
    assert.ok(cancel)
    const exec = { agent: { id: "parent-1", session: { header: {} } } }
    const result = await cancel.execute({ task_id: job.alias }, exec)
    assert.equal(result.found, false, "a vanished job is reported as not found")
    assert.equal(result.job, undefined, "the pre-side-effect DTO is never returned")
    assert.match(result.message, /No background task found/)
    assert.equal(board.get(job.id), undefined)
  } finally {
    dispose()
  }
})
