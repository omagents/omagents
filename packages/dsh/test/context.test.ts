import { after, test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Context } from "@deepseek-ai/cordis"
import { SUBAGENT_DESCRIPTOR_VERSION } from "@deepseek-ai/dsh-subagent"
import PersistedSessionDataService from "@deepseek-ai/dsh-session-data-persisted"
import { renderContextSnapshot, renderPrompt } from "@deepseek-ai/dsh-system-prompt"
import { getCorePaths, JobBoard, JsonJobStore, resolveHostCapabilities } from "@omagents/core"

import { createHealthRecords } from "../dist/host/health.js"
import {
  buildDshStatePreservationContext,
  buildDshTopLevelInstructions,
  DSH_JOB_BOARD_CONTEXT_NAME,
  DSH_PARALLEL_SECTION_NAME,
  matchCommittedOutcomeIds,
} from "../dist/host/prompt.js"
import {
  DSH_REQUEST_CONTRACT_VERSION,
  readDshRequestManifest,
  registerDshContext,
  type DshRequestManifest,
} from "../dist/host/register-context.js"
import type { DshRuntime } from "../dist/host/runtime.js"
import { createSubagentTracker } from "../dist/host/subagent-tracker.js"
import { detachedSession, mountPromptStack, sessionWithEvents } from "./session-fixtures.js"

const sessionDataRoot = new Context()
await sessionDataRoot.plugin(PersistedSessionDataService)
const sessionDataService = sessionDataRoot.sessionData
after(() => sessionDataRoot.fiber.dispose())

function createBoard() {
  let nextId = 0
  return new JobBoard({
    profileId: "default",
    clock: () => 1_000,
    idGenerator: () => `context-job-${++nextId}`,
  })
}

function launch(overrides = {}) {
  return {
    host: "dsh",
    hostTaskId: "context-child-1",
    parentSessionId: "parent-1",
    childName: "context-child",
    agent: "explore",
    description: "Running objective",
    ...overrides,
  }
}

function healthyRecords() {
  return createHealthRecords(() => [])
}

function dshCapabilities() {
  return resolveHostCapabilities({
    host: "dsh",
    hostVersion: "0.3.0",
    evidence: {
      ownership: "owned",
      board: { status: "durable", writable: true, artifacts: true },
      hooks: { "subagents.interrupt": true },
    },
  })
}

function provideRuntime(root: Context) {
  root.provide("omagents", { capabilities: dshCapabilities() } as unknown as DshRuntime)
}

function provedManifest(root: Context, sessionId: string): DshRequestManifest {
  const manifest = readDshRequestManifest(root, sessionId)
  assert.ok(manifest, `missing request manifest for ${sessionId}`)
  return manifest
}

function boardPartOf(manifest: DshRequestManifest) {
  assert.notEqual(manifest.parts.board, "unknown")
  return manifest.parts.board as { placement: string; injected: boolean; hash: string }
}

function sha256(text: string) {
  return createHash("sha256").update(text).digest("hex")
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

function createPromptRegistry(activated) {
  const sections = new Map()
  const contexts = new Map()
  return {
    sections,
    contexts,
    getSectionOrder(name) {
      return name === "TOOL_SUBAGENT" ? 2_800 : 0
    },
    getContextOrder(name) {
      return name === "SUBAGENT_DELEGATION" ? 120 : 0
    },
    section(section) {
      sections.set(section.name, section)
      return () => sections.delete(section.name)
    },
    context(context) {
      contexts.set(context.name, context)
      activated?.resolve()
      return () => contexts.delete(context.name)
    },
  }
}

function occurrences(text, needle) {
  return text.split(needle).length - 1
}

function committedSnapshotEvent(sectionText: string) {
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

test("matchCommittedOutcomeIds returns only complete parent-scoped pending blocks", () => {
  const board = createBoard()
  board.registerLaunch(launch({ description: "Running objective" }))
  const recovered = board.registerLaunch(
    launch({ hostTaskId: "context-child-2", description: "Recovered objective" })
  )
  board.markTerminal(recovered.id, { state: "completed", resultSummary: "Recovered result" })
  const otherParent = board.registerLaunch(
    launch({
      hostTaskId: "context-child-3",
      parentSessionId: "parent-2",
      description: "Other parent objective",
    })
  )
  board.markTerminal(otherParent.id, { state: "completed", resultSummary: "Other result" })

  // DSH renders Core `job.id`, which differs from OpenCode's hostTaskId.
  assert.notEqual(recovered.id, recovered.hostTaskId)

  const text = buildDshStatePreservationContext(board, "parent-1")
  assert.deepEqual(matchCommittedOutcomeIds(board, "parent-1", text), [recovered.id])
  assert.deepEqual(
    matchCommittedOutcomeIds(board, "parent-1", text.replace("  Result: Recovered result", "")),
    []
  )
  assert.deepEqual(matchCommittedOutcomeIds(board, "parent-2", text), [])
  assert.deepEqual(
    matchCommittedOutcomeIds(board, "parent-1", "SENTINEL: omagents-job-board-v1"),
    []
  )
  assert.deepEqual(
    matchCommittedOutcomeIds(board, "parent-1", text.replace(/Objective: Recovered objective/, "")),
    []
  )

  // Active-only text has no pending outcome to match.
  const activeOnly = createBoard()
  activeOnly.registerLaunch(launch({ description: "Only running" }))
  assert.deepEqual(
    matchCommittedOutcomeIds(
      activeOnly,
      "parent-1",
      buildDshStatePreservationContext(activeOnly, "parent-1")
    ),
    []
  )
})

test("matchCommittedOutcomeIds confirms a backfilled outcome only after a fresh snapshot", () => {
  const board = createBoard()
  const recovered = board.registerLaunch(
    launch({ hostTaskId: "context-child-2", description: "Recovered objective" })
  )
  // Terminate without details, then commit the snapshot the parent actually saw.
  board.markTerminal(recovered.id, { state: "completed" })
  const staleSnapshot = buildDshStatePreservationContext(board, "parent-1")
  assert.deepEqual(matchCommittedOutcomeIds(board, "parent-1", staleSnapshot), [recovered.id])

  // A late `resultSummary` backfill rewrites the freshly rendered block, so the
  // already-committed snapshot no longer matches on this pass (one-turn delay,
  // never a lost notification).
  board.markTerminal(recovered.id, { state: "completed", resultSummary: "Late result" })
  assert.deepEqual(matchCommittedOutcomeIds(board, "parent-1", staleSnapshot), [])

  // The next assembly renders and commits the backfilled block, which matches.
  const freshSnapshot = buildDshStatePreservationContext(board, "parent-1")
  assert.deepEqual(matchCommittedOutcomeIds(board, "parent-1", freshSnapshot), [recovered.id])
})

test("committed runtime snapshot confirms only complete parent-owned outcomes", async (t) => {
  const board = createBoard()
  board.registerLaunch(launch({ description: "Active job" }))
  const recovered = board.registerLaunch(
    launch({ hostTaskId: "context-child-2", description: "Recovered objective" })
  )
  board.markTerminal(recovered.id, { state: "completed", resultSummary: "Recovered result" })
  const otherParent = board.registerLaunch(
    launch({
      hostTaskId: "context-child-3",
      parentSessionId: "parent-2",
      description: "Other parent objective",
    })
  )
  board.markTerminal(otherParent.id, { state: "completed", resultSummary: "Other result" })

  const root = new Context()
  await mountPromptStack(root)
  t.after(() => root.fiber.dispose())
  const health = healthyRecords()
  registerDshContext(root, board, health)

  // A live load leaves the recovered outcome pending and context health ready.
  assert.equal(recovered.notificationState, "pending")
  assert.equal(health.context.status, "ready")

  const text = buildDshStatePreservationContext(board, "parent-1")
  root.emit(
    "session/event",
    detachedSession(sessionDataService, "parent-1"),
    committedSnapshotEvent(text)
  )
  assert.equal(recovered.notificationState, "injected")
  assert.equal(otherParent.notificationState, "pending")
  assert.equal(health.context.status, "ready")
  assert.equal(
    health.context.diagnostics.some((diagnostic) => diagnostic.code === "ERR_DSH_CONTEXT_COMMIT"),
    false
  )
})

test("commit observer ignores incomplete, foreign, and non-runtime snapshots", async (t) => {
  const board = createBoard()
  board.registerLaunch(launch({ description: "Active job" }))
  const job = board.registerLaunch(
    launch({ hostTaskId: "context-child-2", description: "Recovered objective" })
  )
  board.markTerminal(job.id, { state: "completed", resultSummary: "Recovered result" })

  const root = new Context()
  await mountPromptStack(root)
  t.after(() => root.fiber.dispose())
  registerDshContext(root, board, healthyRecords())

  const text = buildDshStatePreservationContext(board, "parent-1")

  // Objective removal leaves it pending.
  root.emit(
    "session/event",
    detachedSession(sessionDataService, "parent-1"),
    committedSnapshotEvent(text.replace(/Objective: Recovered objective/, ""))
  )
  assert.equal(job.notificationState, "pending")

  // A committed snapshot for another parent session does not advance it.
  root.emit(
    "session/event",
    detachedSession(sessionDataService, "parent-2"),
    committedSnapshotEvent(text)
  )
  assert.equal(job.notificationState, "pending")

  // A runtime snapshot without the OmAgents section does not advance it.
  root.emit("session/event", detachedSession(sessionDataService, "parent-1"), {
    type: "user/message" as const,
    seq: 1 as never,
    time: 1_000,
    data: {
      id: "snapshot-message" as never,
      role: "user" as const,
      content: [{ type: "text" as const, text }],
      source: {
        kind: "runtime-context" as const,
        form: "snapshot" as const,
        sections: [{ name: "some:other-section", text }],
      },
    },
  })
  assert.equal(job.notificationState, "pending")

  // An ordinary user message does not advance it.
  root.emit("session/event", detachedSession(sessionDataService, "parent-1"), {
    type: "user/message" as const,
    seq: 2 as never,
    time: 2_000,
    data: {
      id: "user-message" as never,
      role: "user" as const,
      content: [{ type: "text" as const, text }],
      source: { kind: "user" as const },
    },
  })
  assert.equal(job.notificationState, "pending")

  // The complete committed snapshot does advance it, proving the observer is live.
  root.emit(
    "session/event",
    detachedSession(sessionDataService, "parent-1"),
    committedSnapshotEvent(text)
  )
  assert.equal(job.notificationState, "injected")
})

test("commit observer is removed with context disposal", async (t) => {
  const board = createBoard()
  board.registerLaunch(launch({ description: "Active job" }))
  const job = board.registerLaunch(
    launch({ hostTaskId: "context-child-2", description: "Recovered objective" })
  )
  board.markTerminal(job.id, { state: "completed", resultSummary: "Recovered result" })

  const root = new Context()
  await mountPromptStack(root)
  t.after(() => root.fiber.dispose())
  const dispose = registerDshContext(root, board, healthyRecords())

  const text = buildDshStatePreservationContext(board, "parent-1")
  dispose()
  root.emit(
    "session/event",
    detachedSession(sessionDataService, "parent-1"),
    committedSnapshotEvent(text)
  )
  assert.equal(job.notificationState, "pending")
})

test("commit observer failures degrade only context health and clear on success", async (t) => {
  let fail = true
  const board = {
    list() {
      return []
    },
    listPendingOutcomes() {
      if (fail) throw new Error("Board outcome scan exploded")
      return []
    },
  }
  const root = new Context()
  await mountPromptStack(root)
  t.after(() => root.fiber.dispose())
  const health = healthyRecords()
  registerDshContext(root, board, health)

  root.emit(
    "session/event",
    detachedSession(sessionDataService, "parent-1"),
    committedSnapshotEvent("SENTINEL: omagents-job-board-v1")
  )
  assert.equal(health.context.status, "degraded")
  assert.equal(health.context.diagnostics[0].code, "ERR_DSH_CONTEXT_COMMIT")
  assert.match(health.context.diagnostics[0].message, /Board outcome scan exploded/)

  fail = false
  root.emit(
    "session/event",
    detachedSession(sessionDataService, "parent-1"),
    committedSnapshotEvent("SENTINEL: omagents-job-board-v1")
  )
  assert.equal(health.context.status, "ready")
})

test("DSH prompt has native instructions and one dynamic running/pending Board snapshot", async (t) => {
  const board = createBoard()
  const running = board.registerLaunch(launch())
  const finished = board.registerLaunch(
    launch({
      hostTaskId: "context-child-2",
      agent: "plan",
      description: "Finished objective",
    })
  )
  board.registerLaunch(
    launch({
      hostTaskId: "context-child-3",
      parentSessionId: "parent-2",
      description: "Other parent objective",
    })
  )
  board.markTerminal(finished.id, { state: "completed", resultSummary: "Useful result" })
  const root = new Context()
  await mountPromptStack(root)
  t.after(() => root.fiber.dispose())
  const health = healthyRecords()
  const dispose = registerDshContext(root, board, health)
  const agent = { id: "parent-1", session: { id: "parent-1" } }
  const assemblyContext = { agent, scope: agent }
  const initialRevision = board.revision
  const first = await root.systemPrompt.assemble(assemblyContext)
  const firstPrompt = renderPrompt(first)
  const firstContext = renderContextSnapshot(first)
  assert.equal(occurrences(firstPrompt, "<Parallel_Execution>"), 1)
  assert.match(firstPrompt, /native DSH.*subagent|native `subagent`/)
  assert.match(firstPrompt, /parallel_status/)
  assert.doesNotMatch(firstPrompt, /\btask\s*\(\s*background|background\s*:/)
  assert.equal(occurrences(firstContext, "OmAgents State Preservation"), 1)
  assert.equal(occurrences(firstContext, "### Background Job Board"), 1)
  assert.match(firstContext, /#### Running/)
  assert.match(firstContext, new RegExp(`${running.alias}.*running`))
  assert.match(firstContext, /Objective: Running objective/)
  assert.match(firstContext, /#### Pending outcomes/)
  assert.match(firstContext, new RegExp(`${finished.alias}.*completed`))
  assert.match(firstContext, /Result: Useful result/)
  assert.doesNotMatch(firstContext, /Other parent objective/)
  assert.equal(finished.notificationState, "pending")
  assert.equal(board.revision, initialRevision)

  const second = await root.systemPrompt.assemble(assemblyContext)
  const secondContext = renderContextSnapshot(second)
  assert.equal(occurrences(renderPrompt(second), "<Parallel_Execution>"), 1)
  assert.equal(occurrences(secondContext, "### Background Job Board"), 1)
  assert.match(secondContext, /#### Running/)
  assert.match(secondContext, /Objective: Running objective/)
  assert.match(secondContext, /#### Pending outcomes/)
  assert.doesNotMatch(secondContext, /Other parent objective/)

  const refreshed = root.systemPrompt.refreshContext(first, assemblyContext)
  assert.equal(
    refreshed.contexts.filter((entry) => entry.name === first.contexts[0].name).length,
    1
  )
  assert.equal(occurrences(renderContextSnapshot(refreshed), "### Background Job Board"), 1)
  assert.equal(finished.notificationState, "pending")
  assert.equal(board.revision, initialRevision)
  assert.match(renderContextSnapshot(first), /Result: Useful result/)
  assert.match(renderContextSnapshot(second), /Result: Useful result/)
  assert.match(renderContextSnapshot(refreshed), /Result: Useful result/)
  assert.deepEqual(
    board.listPendingOutcomes("parent-1").map((job) => job.id),
    [finished.id]
  )
  assert.equal(health.context.status, "ready")
  assert.equal(health.host.status, "ready")

  dispose()
  const afterDisposal = await root.systemPrompt.assemble(assemblyContext)
  assert.doesNotMatch(renderPrompt(afterDisposal), /<Parallel_Execution>/)
  assert.doesNotMatch(renderContextSnapshot(afterDisposal), /OmAgents State Preservation/)
})

test("required state-preservation context is restored after compactable history is removed", async (t) => {
  const board = createBoard()
  board.registerLaunch(launch({ description: "Survives compaction" }))
  const root = new Context()
  await mountPromptStack(root)
  t.after(() => root.fiber.dispose())
  registerDshContext(root, board, healthyRecords())
  const agent = { id: "parent-1", session: { id: "parent-1" } }
  const assemblyContext = { agent, scope: agent }
  const accepted = await root.systemPrompt.assemble(assemblyContext)

  const compacted = root.systemPrompt.refreshContext({ ...accepted, contexts: [] }, assemblyContext)
  const compactedText = renderContextSnapshot(compacted)
  assert.match(compactedText, /OmAgents State Preservation/)
  assert.match(compactedText, /Survives compaction/)
  assert.match(compactedText, /loop_engine\.py status <skill>/)
  const loopEngine = join(getCorePaths().skillsDir, "_shared", "scripts", "loop_engine.py")
  assert.ok(compactedText.includes(`${loopEngine} status <skill>`))
  assert.doesNotMatch(compactedText, /(?:^|\n)\s*loop_engine\.py\s+/)
  assert.match(compactedText, /parallel_status/)
  assert.equal(compacted.contexts.length, 1)
  assert.equal(compacted.contexts[0].interpolate, false)

  const suppressOptional = root.systemPrompt.suppressRuntimeContext()
  const suppressed = await root.systemPrompt.assemble(assemblyContext)
  assert.match(renderContextSnapshot(suppressed), /Survives compaction/)
  assert.match(renderPrompt(suppressed), /<Parallel_Execution>/)
  suppressOptional()
})

test("context projection failures degrade only context health and never reject model assembly", async (t) => {
  let fail = true
  const board = {
    profileId: "default",
    list() {
      if (fail) throw new Error("Board projection exploded")
      return []
    },
    listPendingOutcomes() {
      return []
    },
  }
  const root = new Context()
  await mountPromptStack(root)
  t.after(() => root.fiber.dispose())
  const health = healthyRecords()
  registerDshContext(root, board, health)
  const agent = { id: "parent-1", session: { id: "parent-1" } }

  const failed = await root.systemPrompt.assemble({ agent, scope: agent })
  assert.match(renderContextSnapshot(failed), /OmAgents State Preservation/)
  assert.doesNotMatch(renderContextSnapshot(failed), /Background Job Board/)
  assert.equal(
    readDshRequestManifest(root, "parent-1"),
    undefined,
    "a failed assembly never leaves stale evidence behind"
  )
  assert.equal(health.context.status, "degraded")
  assert.equal(health.context.diagnostics[0].code, "ERR_DSH_CONTEXT_ASSEMBLY")
  assert.match(health.context.diagnostics[0].message, /Board projection exploded/)
  assert.equal(health.host.status, "ready")
  assert.equal(health.persistence.status, "ready")
  assert.equal(health.skills.status, "ready")
  assert.equal(health.mcp.status, "ready")
  assert.equal(health.python.status, "ready")

  fail = false
  const recovered = await root.systemPrompt.assemble({ agent, scope: agent })
  assert.match(renderContextSnapshot(recovered), /OmAgents State Preservation/)
  assert.equal(health.context.status, "ready")
  assert.ok(readDshRequestManifest(root, "parent-1"), "a successful assembly republishes evidence")
})

test("context registrar activates late prompt service and never leaks registrations", async (t) => {
  const board = createBoard()
  const health = healthyRecords()
  const root = new Context()
  t.after(() => root.fiber.dispose())
  const dispose = registerDshContext(root, board, health)

  const firstActivation = deferred()
  const first = createPromptRegistry(firstActivation)
  const removeFirst = root.provide("systemPrompt", first)
  await within(firstActivation.promise, "initial context activation")
  assert.equal(first.sections.size, 1)
  assert.equal(first.contexts.size, 1)
  await removeFirst()
  assert.equal(first.sections.size, 0)
  assert.equal(first.contexts.size, 0)

  const secondActivation = deferred()
  const second = createPromptRegistry(secondActivation)
  const removeSecond = root.provide("systemPrompt", second)
  await within(secondActivation.promise, "context reactivation")
  assert.equal(second.sections.size, 1)
  assert.equal(second.contexts.size, 1)

  dispose()
  dispose()
  assert.equal(second.sections.size, 0)
  assert.equal(second.contexts.size, 0)
  await removeSecond()

  const late = createPromptRegistry()
  root.provide("systemPrompt", late)
  await new Promise((resolveTurn) => setImmediate(resolveTurn))
  assert.equal(late.sections.size, 0)
  assert.equal(late.contexts.size, 0)
  assert.equal(health.host.status, "ready")
})

function completedSession(id) {
  return sessionWithEvents(sessionDataService, id, (session) => {
    session.append("subagent/descriptor", {
      version: SUBAGENT_DESCRIPTOR_VERSION,
      mode: "continuable",
      provider: "spawn",
      label: `Recovered ${id}`,
    })
    session.append("turn/start", { turn: 1 })
    session.append("step/start", { turn: 1, step: 1 })
    session.append("turn/end", { turn: 1, reason: { kind: "completed" } })
  })
}

test("a recovered outcome is injected once and acknowledged at the real parent turn boundary", async (t) => {
  const temporaryDirectory = await fs.mkdtemp(join(tmpdir(), "omagents-dsh-context-recovery-"))
  const filePath = join(temporaryDirectory, "job-board.json")
  const seed = createBoard()
  const recovered = seed.registerLaunch(launch({ description: "Recovered parent outcome" }))
  const otherParent = seed.registerLaunch(
    launch({
      hostTaskId: "context-child-other",
      parentSessionId: "parent-2",
      description: "Other recovered parent outcome",
    })
  )
  const seedStore = new JsonJobStore({ filePath })
  await seedStore.save({ version: 1, revision: seed.revision, jobs: seed.list() })
  await seedStore.close()

  const board = await JobBoard.open({
    store: new JsonJobStore({ filePath }),
    profileId: "default",
  })
  const sessions = new Map([
    [recovered.hostTaskId, completedSession(recovered.hostTaskId)],
    [otherParent.hostTaskId, completedSession(otherParent.hostTaskId)],
  ])
  const root = new Context()
  root.provide("tools", {})
  root.provide("subagents", { interrupt() {} })
  root.provide("agents", { get() {} })
  root.provide("sessionQuery", {
    async readSession(id) {
      const session = sessions.get(id)
      assert.ok(session, `missing recovered Session ${id}`)
      return { session: session.header, events: session.snapshotEvents() }
    },
  })
  await mountPromptStack(root)
  const tracker = createSubagentTracker(root, board)
  const disposeContext = registerDshContext(root, board, healthyRecords())
  t.after(async () => {
    disposeContext()
    tracker.dispose()
    await board.close()
    await root.fiber.dispose()
    await fs.rm(temporaryDirectory, { recursive: true, force: true })
  })
  await new Promise((resolveTurn) => setImmediate(resolveTurn))
  await new Promise((resolveTurn) => setImmediate(resolveTurn))

  const restored = board.get(recovered.id)
  const isolated = board.get(otherParent.id)
  assert.equal(restored.executionState, "completed")
  assert.equal(restored.notificationState, "pending")
  assert.equal(isolated.executionState, "completed")
  assert.equal(isolated.notificationState, "pending")

  const parent = { id: "parent-1", session: { id: "parent-1" } }
  const first = await root.systemPrompt.assemble({ agent: parent, scope: parent })
  const firstText = renderContextSnapshot(first)
  assert.match(firstText, /#### Pending outcomes/)
  assert.match(firstText, /Recovered parent outcome/)
  assert.doesNotMatch(firstText, /Other recovered parent outcome/)
  assert.equal(restored.notificationState, "pending")
  assert.equal(isolated.notificationState, "pending")

  // The committed runtime snapshot, not assembly, is the delivery boundary.
  root.emit(
    "session/event",
    detachedSession(sessionDataService, "parent-1"),
    committedSnapshotEvent(buildDshStatePreservationContext(board, "parent-1"))
  )
  assert.equal(restored.notificationState, "injected")
  assert.equal(isolated.notificationState, "pending")

  await root.serial("agent/turn-stopping", {
    agent: parent,
    turn: 1,
    signal: new AbortController().signal,
  })
  assert.equal(restored.notificationState, "acknowledged")
  assert.equal(isolated.notificationState, "pending")

  const second = await root.systemPrompt.assemble({ agent: parent, scope: parent })
  const secondText = renderContextSnapshot(second)
  assert.doesNotMatch(secondText, /#### Pending outcomes/)
  assert.doesNotMatch(secondText, /Recovered parent outcome/)
  assert.equal(restored.notificationState, "acknowledged")
  assert.equal(isolated.notificationState, "pending")

  const other = { id: "parent-2", session: { id: "parent-2" } }
  const otherAssembly = await root.systemPrompt.assemble({ agent: other, scope: other })
  assert.match(renderContextSnapshot(otherAssembly), /Other recovered parent outcome/)
  assert.equal(isolated.notificationState, "pending")

  // Parent-2's outcome confirms only against parent-2's own committed snapshot.
  root.emit(
    "session/event",
    detachedSession(sessionDataService, "parent-2"),
    committedSnapshotEvent(buildDshStatePreservationContext(board, "parent-2"))
  )
  assert.equal(isolated.notificationState, "injected")
  assert.equal(restored.notificationState, "acknowledged")
})

test("DSH versions the system-context request manifest and preserves the snapshot prefix", async (t) => {
  const board = createBoard()
  board.registerLaunch(launch({ description: "Running objective" }))
  const root = new Context()
  await mountPromptStack(root)
  t.after(() => root.fiber.dispose())
  provideRuntime(root)
  registerDshContext(root, board, healthyRecords())
  const agent = {
    id: "parent-1",
    session: {
      id: "parent-1",
      header: { cwd: "/tmp/dsh-request-manifest" },
    },
  }
  const first = await root.systemPrompt.assemble({ agent, scope: agent })
  const firstManifest = provedManifest(root, "parent-1")

  assert.equal(firstManifest.schemaVersion, 1)
  assert.match(firstManifest.hash, /^[0-9a-f]{64}$/)
  assert.equal(firstManifest.parts.host, "dsh")
  assert.equal(firstManifest.parts.hostVersion, "0.3.0")
  assert.equal(firstManifest.parts.lifecycle.cancel, "supported")
  assert.equal(firstManifest.parts.lifecycle.continuation, "unsupported")
  assert.equal(firstManifest.parts.lifecycle.input, "unsupported")

  const boardPart = boardPartOf(firstManifest)
  assert.equal(boardPart.placement, "system-context")
  assert.equal(boardPart.injected, true)
  assert.equal(boardPart.messageIndex, "unknown")
  assert.equal(boardPart.atTail, false)

  const contractPart = firstManifest.parts.contract
  assert.notEqual(contractPart, "unknown")
  const provedContract = contractPart as { marker: string; version: number; hash: string }
  assert.equal(provedContract.marker, DSH_PARALLEL_SECTION_NAME)
  assert.equal(DSH_PARALLEL_SECTION_NAME, "omagents:parallel-execution")
  assert.equal(DSH_JOB_BOARD_CONTEXT_NAME, "omagents:job-board-state")
  assert.equal(provedContract.version, DSH_REQUEST_CONTRACT_VERSION)
  assert.equal(DSH_REQUEST_CONTRACT_VERSION, 1)
  assert.equal(provedContract.hash, sha256(buildDshTopLevelInstructions(false)))

  const workspacePart = firstManifest.parts.workspace
  assert.notEqual(workspacePart, "unknown")
  assert.match((workspacePart as { identity: string }).identity, /^[0-9a-f]{64}$/)
  assert.ok(
    !JSON.stringify(firstManifest).includes("/tmp/dsh-request-manifest"),
    "the physical cwd never enters the manifest"
  )

  const firstContext = renderContextSnapshot(first)
  const firstPrefix = firstContext.split("### Background Job Board")[0]
  assert.match(firstPrefix, /OmAgents State Preservation/)

  // A Board update only rewrites the required snapshot; the stable preservation
  // prefix and the resident contract never move.
  board.registerLaunch(launch({ hostTaskId: "context-child-manifest", description: "Second" }))
  const second = await root.systemPrompt.assemble({ agent, scope: agent })
  const secondManifest = provedManifest(root, "parent-1")
  assert.notEqual(boardPartOf(secondManifest).hash, boardPart.hash)
  assert.equal(
    renderContextSnapshot(second).split("### Background Job Board")[0],
    firstPrefix,
    "the state-preservation prefix survives a Board update"
  )
  assert.deepEqual(secondManifest.parts.contract, contractPart)

  // Compaction drops compactable history but the regenerated required context
  // keeps the same manifest placement and contract identity.
  const compacted = root.systemPrompt.refreshContext(
    { ...second, contexts: [] },
    { agent, scope: agent }
  )
  assert.match(renderContextSnapshot(compacted), /Second/)
  const compactedManifest = provedManifest(root, "parent-1")
  assert.deepEqual(compactedManifest.parts.contract, contractPart)
  assert.deepEqual(compactedManifest.parts.lifecycle, firstManifest.parts.lifecycle)
})

test("DSH child sessions hash only their own resident contract", async (t) => {
  const board = createBoard()
  const root = new Context()
  await mountPromptStack(root)
  t.after(() => root.fiber.dispose())
  provideRuntime(root)
  registerDshContext(root, board, healthyRecords())
  const child = {
    id: "child-1",
    session: { id: "child-1", header: { origin: "subagent", cwd: "/tmp/dsh-child-work" } },
  }
  await root.systemPrompt.assemble({ agent: child, scope: child })
  const childManifest = provedManifest(root, "child-1")
  const contractPart = childManifest.parts.contract
  assert.notEqual(contractPart, "unknown")
  assert.equal(
    (contractPart as { hash: string }).hash,
    sha256(buildDshTopLevelInstructions(true)),
    "a child request hashes only the child resident contract"
  )
  assert.notEqual(
    (contractPart as { hash: string }).hash,
    sha256(buildDshTopLevelInstructions(false))
  )
})

test("DSH request evidence is session-scoped and cleared on disposal", async (t) => {
  const board = createBoard()
  board.registerLaunch(launch({ description: "Parent objective" }))
  board.registerLaunch(
    launch({
      hostTaskId: "context-child-other",
      parentSessionId: "parent-2",
      description: "Other objective",
    })
  )
  const root = new Context()
  await mountPromptStack(root)
  t.after(() => root.fiber.dispose())
  provideRuntime(root)
  const dispose = registerDshContext(root, board, healthyRecords())
  const parent = { id: "parent-1", session: { id: "parent-1" } }
  const other = { id: "parent-2", session: { id: "parent-2" } }

  await root.systemPrompt.assemble({ agent: parent, scope: parent })
  const parentManifest = provedManifest(root, "parent-1")
  assert.equal(
    readDshRequestManifest(root, "parent-2"),
    undefined,
    "another session never inherits this session's evidence"
  )

  await root.systemPrompt.assemble({ agent: other, scope: other })
  const otherManifest = provedManifest(root, "parent-2")
  assert.notEqual(boardPartOf(otherManifest).hash, boardPartOf(parentManifest).hash)
  assert.deepEqual(
    provedManifest(root, "parent-1").parts,
    parentManifest.parts,
    "interleaved sessions keep independent evidence"
  )

  // A Board update for one parent leaves the other session's evidence untouched.
  board.registerLaunch(launch({ hostTaskId: "context-child-parent", description: "Parent extra" }))
  await root.systemPrompt.assemble({ agent: parent, scope: parent })
  assert.notEqual(
    boardPartOf(provedManifest(root, "parent-1")).hash,
    boardPartOf(parentManifest).hash
  )
  assert.deepEqual(provedManifest(root, "parent-2").parts, otherManifest.parts)

  dispose()
  assert.equal(readDshRequestManifest(root, "parent-1"), undefined)
  assert.equal(readDshRequestManifest(root, "parent-2"), undefined)
})

test("DSH independent restarts keep request identity and real cwd evidence", async (t) => {
  const runInstance = async (cwd: string) => {
    const board = createBoard()
    board.registerLaunch(launch({ description: "Running objective" }))
    const root = new Context()
    await mountPromptStack(root)
    root.provide("omagents", { capabilities: dshCapabilities() } as unknown as DshRuntime)
    const dispose = registerDshContext(root, board, healthyRecords())
    const agent = { id: "parent-1", session: { id: "parent-1", header: { cwd } } }
    const assembly = await root.systemPrompt.assemble({ agent, scope: agent })
    return {
      manifest: provedManifest(root, "parent-1"),
      text: renderContextSnapshot(assembly),
      close: async () => {
        dispose()
        await root.fiber.dispose()
      },
    }
  }

  const first = await runInstance("/tmp/dsh-restart-work")
  const firstManifest = first.manifest
  await first.close()

  const second = await runInstance("/tmp/dsh-restart-work")
  try {
    assert.deepEqual(second.manifest.parts, firstManifest.parts)
    assert.equal(second.manifest.hash, firstManifest.hash)
    assert.equal(second.text, first.text)
  } finally {
    await second.close()
  }

  const elsewhere = await runInstance("/tmp/dsh-restart-other")
  try {
    assert.notEqual(
      (elsewhere.manifest.parts.workspace as { identity: string }).identity,
      (firstManifest.parts.workspace as { identity: string }).identity
    )
    assert.deepEqual(elsewhere.manifest.parts.contract, firstManifest.parts.contract)
    assert.deepEqual(elsewhere.manifest.parts.lifecycle, firstManifest.parts.lifecycle)
  } finally {
    await elsewhere.close()
  }
})
