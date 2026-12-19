import { test } from "node:test"
import assert from "node:assert/strict"

import {
  createInvocationContext,
  JobBoard,
  buildCapturedJobBoardContext,
  buildJobBoardContext,
  buildParallelStatus,
  buildPsText,
} from "../src/index.js"

function createHarness({ store } = {}) {
  let now = 1_000
  let nextId = 0
  const board = new JobBoard({
    clock: () => now,
    idGenerator: () => `job-${++nextId}`,
    profileId: "profile-a",
    store,
  })

  return {
    board,
    setNow(value) {
      now = value
    },
  }
}

function invocation(parentSessionId = "parent-1") {
  return createInvocationContext({
    principal: {
      host: "host-a",
      profileId: "profile-a",
      sessionId: "local",
      kind: "local",
    },
    scope: { host: "host-a", profileId: "profile-a", parentSessionId },
  })
}

function launch(overrides = {}) {
  return {
    host: "host-a",
    hostTaskId: "host-task-1",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "Research presenters",
    ...overrides,
  }
}

class MemoryStore {
  constructor() {
    this.snapshot = { version: 1, revision: 0, jobs: [] }
    this.saveCalls = []
  }

  async load() {
    return structuredClone(this.snapshot)
  }

  save(snapshot) {
    this.snapshot = structuredClone(snapshot)
    this.saveCalls.push(structuredClone(snapshot))
    return Promise.resolve()
  }

  async flush() {}

  async close() {}
}

async function deliverEvent(board, event, number, { acknowledge = false } = {}) {
  const attemptId = String(number).padStart(36, "0")
  const prepared = await board.prepareAttempt({
    parentSessionId: event.parentSessionId,
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId,
  })
  assert.ok(prepared)
  await board.recordAdmission({
    parentSessionId: event.parentSessionId,
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId,
    outcome: { status: "admitted", messageId: `message-${number}` },
  })
  const current = board
    .listSemanticEvents(event.parentSessionId)
    .find((delivery) => delivery.eventId === event.eventId)
  const segment = current.segments[0]
  const attempt = segment.attempts.find((entry) => entry.attemptId === attemptId)
  const identity = {
    parentSessionId: current.parentSessionId,
    eventId: current.eventId,
    semanticRevision: current.semanticRevision,
    semanticHash: current.semanticHash,
    segmentIndex: 0,
    segmentCount: segment.count,
    generation: current.generation,
    attemptId,
    messageId: attempt.messageId,
    payloadHash: attempt.payloadHash,
  }
  assert.equal(await board.markSegmentDelivered(identity), true)
  if (acknowledge) {
    assert.equal(
      await board.acknowledgeSegmentAttempt({
        ...identity,
        proof: { hashAlgorithm: "sha256", requestHash: "f".repeat(64) },
      }),
      true
    )
  }
}

test("empty presenters report no tasks without manufacturing context", () => {
  const { board } = createHarness()

  const status = buildParallelStatus(board, invocation())
  assert.equal(status.total, 0)
  assert.equal(status.message, "No background tasks found.")
  assert.deepEqual(status.tasks, [])
  assert.equal(buildPsText(board, invocation()), "No background tasks.")
  assert.equal(buildPsText(board, invocation("parent-1")), "No background tasks.")
  assert.equal(buildJobBoardContext(board, invocation("parent-1")), "")
})

test("parallel status serializes Core states, scope, revisions, and elapsed time", () => {
  const { board, setNow } = createHarness()
  const running = board.registerLaunch(launch())
  const completed = board.registerLaunch(
    launch({ hostTaskId: "host-task-2", agent: "plan", description: "Finished work" })
  )
  board.registerLaunch(
    launch({ hostTaskId: "host-task-3", parentSessionId: "parent-2", agent: "test" })
  )

  setNow(3_000)
  board.markTerminal(completed.id, { state: "completed", resultSummary: "done" })
  setNow(6_000)

  const status = buildParallelStatus(board, invocation("parent-1"))

  assert.match(status.scopeProjectionHash, /^[0-9a-f]{64}$/)
  assert.equal(status.total, 2)
  assert.equal(status.running, 1)
  assert.equal(status.cancelling, 0)
  assert.equal(status.completed, 1)
  assert.equal(status.failed, 0)
  assert.equal(status.cancelled, 0)
  assert.equal(status.interrupted, 0)
  assert.equal(status.pendingOutcomes, 1)
  assert.equal(status.tasks.length, 2)

  const runningStatus = status.tasks.find((task) => task.id === running.id)
  const completedStatus = status.tasks.find((task) => task.id === completed.id)
  assert.equal(runningStatus.host, "host-a")
  assert.equal(runningStatus.hostTaskId, undefined)
  assert.equal(runningStatus.parentSessionId, "parent-1")
  assert.equal(runningStatus.executionState, "running")
  assert.equal(runningStatus.elapsedSeconds, 5)
  assert.equal(runningStatus.state, undefined)
  assert.equal(runningStatus.task_id, undefined)
  assert.equal(runningStatus.result, undefined)
  assert.equal(completedStatus.executionState, "completed")
  assert.equal(completedStatus.notificationState, "pending")
  assert.equal(completedStatus.resultPreview, "done")
  assert.equal(completedStatus.elapsedSeconds, 2)

  assert.equal(buildParallelStatus(board, invocation("parent-2")).total, 1)
  assert.equal(buildParallelStatus(board, invocation("missing")).total, 0)
})

test("job context contains active work and pending outcomes only for their parent", () => {
  const { board } = createHarness()
  const running = board.registerLaunch(launch({ description: "Still running" }))
  const finished = board.registerLaunch(
    launch({ hostTaskId: "host-task-2", agent: "plan", description: "Finished objective" })
  )
  const otherParent = board.registerLaunch(
    launch({ hostTaskId: "host-task-3", parentSessionId: "parent-2" })
  )
  board.markTerminal(finished.id, { state: "completed", resultSummary: "Useful result" })
  board.markTerminal(otherParent.id, { state: "failed", error: "other failure" })

  const context = buildJobBoardContext(board, invocation("parent-1"))

  assert.match(context, /### Background Job Board/)
  assert.match(context, /SENTINEL: omagents-job-board-v1/)
  assert.match(context, /Do not poll running jobs/)
  assert.match(context, /#### Running/)
  assert.match(context, new RegExp(`${running.alias}.*running`))
  assert.match(context, /Objective: Still running/)
  assert.match(context, /#### Pending outcomes/)
  assert.match(context, new RegExp(`${finished.alias}.*completed`))
  assert.match(context, /Result: Useful result/)
  assert.doesNotMatch(context, /other failure/)
  assert.equal(finished.notificationState, "pending")
  assert.deepEqual(board.listPendingOutcomes("parent-1"), [finished])

  board.markInjected([finished.id])
  const injectedContext = buildJobBoardContext(board, invocation("parent-1"))
  assert.doesNotMatch(injectedContext, /Useful result/)
  assert.match(injectedContext, /Still running/)

  board.acknowledgeInjected("parent-1")
  board.requestCancellation(running.id)
  const cancellingContext = buildJobBoardContext(board, invocation("parent-1"))
  assert.match(cancellingContext, /cancelling/)

  board.markTerminal(running.id, { state: "cancelled" })
  board.markInjected([running.id])
  board.acknowledgeInjected("parent-1")
  assert.equal(buildJobBoardContext(board, invocation("parent-1")), "")
})

test("captured job context renders active plus pending and injected outcomes only", () => {
  const { board } = createHarness()
  const running = board.registerLaunch(launch({ description: "Captured running" }))
  const acknowledged = board.registerLaunch(
    launch({ hostTaskId: "host-task-2", description: "Captured acknowledged" })
  )
  board.markTerminal(acknowledged.id, { state: "completed", resultSummary: "retired result" })
  board.markInjected([acknowledged.id])
  board.acknowledgeInjected("parent-1")
  const pending = board.registerLaunch(
    launch({ hostTaskId: "host-task-3", description: "Captured pending" })
  )
  const longResult = "p".repeat(501)
  board.markTerminal(pending.id, { state: "completed", resultSummary: longResult })
  const injected = board.registerLaunch(
    launch({ hostTaskId: "host-task-4", description: "Captured injected" })
  )
  board.markTerminal(injected.id, { state: "failed", error: "injected failure" })
  board.markInjected([injected.id])
  const otherParent = board.registerLaunch(
    launch({ hostTaskId: "host-task-5", parentSessionId: "parent-2" })
  )
  board.markTerminal(otherParent.id, {
    state: "completed",
    resultSummary: "other parent result",
  })
  const revision = board.revision

  const legacyContext = buildJobBoardContext(board, invocation("parent-1"))
  assert.match(legacyContext, /Captured running/)
  assert.match(legacyContext, /Captured pending/)
  assert.doesNotMatch(legacyContext, /Captured injected|injected failure|retired result/)
  assert.doesNotMatch(legacyContext, /other parent result/)

  const context = buildCapturedJobBoardContext(
    board.captureCurrentDelivery("parent-1"),
    invocation()
  )

  assert.match(context, /### Background Job Board/)
  assert.match(context, /SENTINEL: omagents-job-board-v1/)
  assert.match(context, /Do not poll running jobs/)
  assert.match(context, /#### Running/)
  assert.match(context, new RegExp(`${running.alias}.*running`))
  assert.match(context, /#### Pending outcomes/)
  assert.match(context, /Captured pending/)
  assert.match(context, /Captured injected/)
  assert.match(context, /Error: injected failure/)
  assert.ok(context.includes(`  Result: ${longResult.slice(0, 500)}`))
  assert.equal(context.includes(longResult.slice(0, 501)), false)
  assert.doesNotMatch(context, /retired result|other parent result/)
  assert.equal(board.revision, revision)
  assert.equal(buildCapturedJobBoardContext({ active: [], outcomes: [] }, invocation()), "")
})

test("legacy job context retains its exact byte format", () => {
  const { board } = createHarness()
  const job = board.registerLaunch(launch({ description: "Byte stable" }))
  board.markTerminal(job.id, { state: "completed", resultSummary: "Exact result" })

  assert.equal(
    buildJobBoardContext(board, invocation("parent-1")),
    [
      "### Background Job Board",
      "SENTINEL: omagents-job-board-v1",
      "Do not poll running jobs. Wait for hook-driven completion notifications.",
      "",
      "#### Pending outcomes",
      `- ${job.alias} / ${job.id} / ${job.agent} / completed`,
      "  Objective: Byte stable",
      "  Result: Exact result",
      "",
      "Acknowledge completed jobs before your final response.",
    ].join("\n")
  )
})

test("job context renders structured errors without changing notification state", () => {
  const { board } = createHarness()
  const job = board.registerLaunch(launch())
  board.markTerminal(job.id, {
    state: "interrupted",
    error: { code: "HOST_MISSING", message: "Host session not found" },
  })
  const revision = board.revision

  const context = buildJobBoardContext(board, invocation("parent-1"))

  assert.match(context, /interrupted/)
  assert.match(context, /Error: Host session not found/)
  assert.doesNotMatch(context, /HOST_MISSING/)
  assert.equal(job.notificationState, "pending")
  assert.equal(board.revision, revision)
})

test("/ps renders a direct scoped table with stable elapsed time", () => {
  const { board, setNow } = createHarness()
  const active = board.registerLaunch(launch({ description: "Research | west\nThen summarize" }))
  const finished = board.registerLaunch(
    launch({ hostTaskId: "host-task-2", agent: "plan", description: "Done" })
  )
  board.registerLaunch(launch({ hostTaskId: "host-task-3", parentSessionId: "parent-2" }))

  setNow(3_250)
  board.markTerminal(finished.id, { state: "completed", resultSummary: "done" })
  setNow(6_500)

  const text = buildPsText(board, invocation("parent-1"))

  assert.match(text, /Alias \| Agent \| Status \| Elapsed \| Description/)
  assert.match(text, new RegExp(`${active.alias}.*explore.*running.*6s`))
  assert.match(text, /Research \\\| west Then summarize/)
  assert.match(text, new RegExp(`${finished.alias}.*plan.*completed.*2s`))
  assert.doesNotMatch(text, /job-3/)

  setNow(20_000)
  assert.match(buildPsText(board, invocation("parent-1")), /completed.*2s/)
})

test("all presenters are read-only with respect to pending model notifications", () => {
  const { board } = createHarness()
  const job = board.registerLaunch(launch())
  board.markTerminal(job.id, { state: "failed", error: "boom" })
  const revision = board.revision

  buildParallelStatus(board, invocation())
  buildPsText(board, invocation())
  buildJobBoardContext(board, invocation("parent-1"))

  assert.equal(job.notificationState, "pending")
  assert.equal(board.revision, revision)
  assert.deepEqual(board.listPendingOutcomes("parent-1"), [job])
})

test("candidate status preserves latest-outcome pendingOutcomes semantics across event history", async () => {
  const store = new MemoryStore()
  const { board } = createHarness({ store })
  const job = board.registerLaunch(launch())
  const [launchEvent] = await board.activateCandidateParent("parent-1")
  const cancellation = (
    await board.appendSemanticEvent({ type: "cancellation", idOrAlias: job.id })
  ).event
  const terminal = (
    await board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: job.id,
      state: "completed",
      resultSummary: "complete result",
    })
  ).event

  const beforeRead = board.snapshot()
  const saveCount = store.saveCalls.length
  let status = buildParallelStatus(board, invocation("parent-1"))
  assert.equal(status.pendingOutcomes, 1)
  assert.equal(status.tasks[0].notificationState, "pending")
  assert.deepEqual(board.snapshot(), beforeRead)
  assert.equal(store.saveCalls.length, saveCount)

  await deliverEvent(board, launchEvent, 1, { acknowledge: true })
  await deliverEvent(board, cancellation, 2, { acknowledge: true })
  status = buildParallelStatus(board, invocation("parent-1"))
  assert.equal(status.pendingOutcomes, 1)
  assert.equal(status.tasks[0].notificationState, "pending")

  await deliverEvent(board, terminal, 3)
  status = buildParallelStatus(board, invocation("parent-1"))
  assert.equal(status.pendingOutcomes, 0)
  assert.equal(status.tasks[0].notificationState, "injected")

  const injectedEvents = board.listSemanticEvents("parent-1")
  await board.acknowledgeSegmentAttempt({
    parentSessionId: terminal.parentSessionId,
    eventId: terminal.eventId,
    semanticRevision: terminal.semanticRevision,
    semanticHash: terminal.semanticHash,
    segmentIndex: 0,
    segmentCount: 1,
    generation: terminal.generation,
    attemptId: String(3).padStart(36, "0"),
    messageId: "message-3",
    payloadHash: injectedEvents.find((event) => event.eventId === terminal.eventId).segments[0]
      .attempts[0].payloadHash,
    proof: { hashAlgorithm: "sha256", requestHash: "f".repeat(64) },
  })
  status = buildParallelStatus(board, invocation("parent-1"))
  assert.equal(status.pendingOutcomes, 0)
  assert.equal(status.tasks[0].notificationState, "acknowledged")
  await board.close()
})

test("status retains a complete large result while context previews and reads stay bounded and inert", async () => {
  const store = new MemoryStore()
  const { board } = createHarness({ store })
  const resultSummary = "complete-λ-result\n".repeat(200)
  const job = board.registerLaunch(launch())
  board.markTerminal(job.id, { state: "completed", resultSummary })
  await board.activateCandidateParent("parent-1")
  const beforeRead = board.snapshot()
  const saveCount = store.saveCalls.length

  const status = buildParallelStatus(board, invocation("parent-1"))
  const context = buildJobBoardContext(board, invocation("parent-1"))
  const psText = buildPsText(board, invocation("parent-1"))

  assert.equal(status.tasks[0].resultPreview, resultSummary)
  assert.equal(status.tasks[0].notificationState, "pending")
  assert.equal(status.pendingOutcomes, 1)
  assert.ok(context.includes(`  Result: ${resultSummary.slice(0, 500)}`))
  assert.equal(context.includes(resultSummary.slice(0, 501)), false)
  assert.equal(context.includes(resultSummary), false)
  assert.match(psText, /completed/)
  assert.deepEqual(board.snapshot(), beforeRead)
  assert.equal(store.saveCalls.length, saveCount)
  assert.equal(board.get(job.id).notificationState, "pending")
  assert.equal(board.listSemanticEvents("parent-1")[0].state, "pending")
  await board.close()
})
