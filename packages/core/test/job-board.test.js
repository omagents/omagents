import { test } from "node:test"
import assert from "node:assert/strict"

import { createTrustedResultWriter, JobBoard } from "../src/index.js"

class MemoryStore {
  constructor() {
    this.snapshot = undefined
    this.saveCalls = []
    this.flushCount = 0
  }

  save(snapshot) {
    this.saveCalls.push(structuredClone(snapshot))
    this.snapshot = structuredClone(snapshot)
    return Promise.resolve()
  }

  async flush() {
    this.flushCount += 1
  }

  async close() {}
}

function createHarness({ store } = {}) {
  let now = 1_000
  let nextId = 0
  const board = new JobBoard({
    clock: () => now,
    idGenerator: () => `job-${++nextId}`,
    store,
  })

  return {
    board,
    setNow(value) {
      now = value
    },
    idCalls() {
      return nextId
    },
  }
}

function launch(overrides = {}) {
  return {
    host: "host-a",
    hostTaskId: "host-task-1",
    parentSessionId: "parent-1",
    childName: "child-one",
    agent: "explore",
    description: "Research the state machine",
    ...overrides,
  }
}

test("registerLaunch creates a running record indexed by Core ID and alias", () => {
  const { board } = createHarness()

  const job = board.registerLaunch(launch())

  assert.equal(job.id, "job-1")
  assert.equal(job.host, "host-a")
  assert.equal(job.hostTaskId, "host-task-1")
  assert.equal(job.parentSessionId, "parent-1")
  assert.equal(job.childName, "child-one")
  assert.equal(job.alias, "exp-1")
  assert.equal(job.agent, "explore")
  assert.equal(job.description, "Research the state machine")
  assert.equal(job.executionState, "running")
  assert.equal(job.notificationState, undefined)
  assert.equal(job.launchedAt, 1_000)
  assert.equal(job.updatedAt, 1_000)
  assert.equal(job.terminalAt, undefined)
  assert.equal(job.revision, 1)
  assert.equal(board.revision, 1)
  assert.strictEqual(board.get(job.id), job)
  assert.strictEqual(board.get(job.alias), job)
  assert.deepEqual(board.list(), [job])
  assert.deepEqual(board.list({ parentSessionId: "parent-1" }), [job])
  assert.deepEqual(board.list({ parentSessionId: "another-parent" }), [])
})

test("duplicate launches are idempotent and the host task index is host-scoped", () => {
  const { board, setNow, idCalls } = createHarness()
  const original = board.registerLaunch(launch())

  setNow(2_000)
  const duplicate = board.registerLaunch(
    launch({ childName: "changed", description: "A duplicate must not replace metadata" })
  )

  assert.strictEqual(duplicate, original)
  assert.equal(duplicate.childName, "child-one")
  assert.equal(duplicate.description, "Research the state machine")
  assert.equal(duplicate.updatedAt, 1_000)
  assert.equal(board.revision, 1)
  assert.equal(idCalls(), 1)

  const otherHost = board.registerLaunch(launch({ host: "host-b" }))
  assert.notStrictEqual(otherHost, original)
  assert.equal(otherHost.id, "job-2")
  assert.equal(otherHost.alias, "exp-2")
  assert.equal(board.list().length, 2)
  assert.equal(board.revision, 2)
})

test("an injected Core ID cannot collide with an existing alias", () => {
  const generatedIds = ["job-1", "exp-1", "exp-1", "job-2"]
  const board = new JobBoard({
    clock: () => 1_000,
    idGenerator: () => generatedIds.shift(),
  })
  const first = board.registerLaunch(launch())
  const secondLaunch = launch({ hostTaskId: "host-task-2", childName: "child-two" })

  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.throws(() => board.registerLaunch(secondLaunch), {
      name: "Error",
      message: "Duplicate job ID: exp-1",
    })
  }

  assert.equal(first.alias, "exp-1")
  assert.strictEqual(board.get("exp-1"), first)
  assert.equal(board.list().length, 1)
  assert.equal(board.revision, 1)

  const second = board.registerLaunch(secondLaunch)
  assert.equal(second.id, "job-2")
  assert.equal(second.alias, "exp-2", "rejected launches must not consume aliases")
  assert.strictEqual(board.get(second.id), second)
  assert.strictEqual(board.get(first.alias), first)

  board.requestCancellation(second.id)
  assert.equal(second.executionState, "cancelling")
  assert.equal(first.executionState, "running")

  board.markTerminal(second.id, { state: "cancelled" })
  assert.equal(second.executionState, "cancelled")
  assert.equal(second.notificationState, "pending")
  assert.equal(first.executionState, "running")
  assert.equal(first.notificationState, undefined)

  board.markTerminal(first.id, { state: "completed", resultSummary: "first done" })
  assert.equal(first.executionState, "completed")
  assert.equal(first.resultSummary, "first done")
  assert.equal(second.executionState, "cancelled")
})

test("repeated injected Core IDs fail deterministically before insertion", () => {
  const generatedIds = ["job-1", "job-1", "job-1", "job-2"]
  const board = new JobBoard({
    clock: () => 1_000,
    idGenerator: () => generatedIds.shift(),
  })
  const first = board.registerLaunch(launch())
  const secondLaunch = launch({ hostTaskId: "host-task-2" })

  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.throws(() => board.registerLaunch(secondLaunch), {
      name: "Error",
      message: "Duplicate job ID: job-1",
    })
  }

  assert.strictEqual(board.registerLaunch(launch()), first)
  assert.equal(generatedIds.length, 1, "idempotent host launches do not consume IDs")
  assert.equal(board.list().length, 1)
  assert.equal(board.revision, 1)

  const second = board.registerLaunch(secondLaunch)
  assert.equal(second.id, "job-2")
  assert.equal(second.alias, "exp-2", "rejected launches must not consume aliases")
  assert.strictEqual(board.get(first.id), first)
  assert.strictEqual(board.get(second.id), second)
})

test("accepted cancellation is not confirmed cancellation", () => {
  const { board, setNow } = createHarness()
  const job = board.registerLaunch(launch())

  setNow(1_500)
  const accepted = board.requestCancellation(job.alias)

  assert.strictEqual(accepted, job)
  assert.equal(job.executionState, "cancelling")
  assert.equal(job.notificationState, undefined)
  assert.equal(job.cancelRequestedAt, 1_500)
  assert.equal(job.updatedAt, 1_500)
  assert.equal(job.terminalAt, undefined)
  assert.equal(job.revision, 2)

  setNow(2_000)
  board.requestCancellation(job.id)
  assert.equal(job.executionState, "cancelling")
  assert.equal(job.cancelRequestedAt, 1_500)
  assert.equal(job.updatedAt, 1_500)
  assert.equal(board.revision, 2)
})

test("terminal outcomes are sticky and independently delivered", () => {
  const { board, setNow } = createHarness()
  const job = board.registerLaunch(launch())

  setNow(2_000)
  board.markTerminal(job.id, { state: "completed", resultSummary: "done" })
  assert.equal(job.executionState, "completed")
  assert.equal(job.notificationState, "pending")
  assert.equal(job.resultSummary, "done")
  assert.equal(job.terminalAt, 2_000)
  assert.equal(job.updatedAt, 2_000)
  assert.deepEqual(board.listPendingOutcomes(job.parentSessionId), [job])

  setNow(3_000)
  board.markTerminal(job.id, { state: "failed", error: "late failure" })
  assert.equal(job.executionState, "completed")
  assert.equal(job.resultSummary, "done")
  assert.equal(job.error, undefined)
  assert.equal(job.terminalAt, 2_000)
  assert.equal(job.updatedAt, 2_000)
  assert.equal(board.revision, 2)

  board.markInjected([job.id])
  assert.equal(job.executionState, "completed")
  assert.equal(job.notificationState, "injected")
  assert.deepEqual(board.listPendingOutcomes(job.parentSessionId), [])

  board.acknowledgeInjected(job.parentSessionId)
  assert.equal(job.executionState, "completed")
  assert.equal(job.notificationState, "acknowledged")
  assert.equal(job.resultSummary, "done")
  assert.equal(board.revision, 4)
})

test("equivalent terminal outcomes backfill only missing details", () => {
  const { board, setNow } = createHarness()
  const completed = board.registerLaunch(launch())
  const failed = board.registerLaunch(launch({ hostTaskId: "host-task-2" }))

  board.markTerminal(completed.id, { state: "completed" })
  board.markTerminal(failed.id, { state: "failed" })
  const terminalRevision = board.revision
  const terminalAt = completed.terminalAt
  setNow(3_000)

  board.markTerminal(completed.id, { state: "completed", resultSummary: "late result" })
  board.markTerminal(failed.id, {
    state: "failed",
    resultSummary: "failure output",
    error: { message: "late failure" },
  })
  assert.equal(completed.resultSummary, "late result")
  assert.equal(completed.terminalAt, terminalAt)
  assert.equal(completed.executionState, "completed")
  assert.equal(failed.resultSummary, "failure output")
  assert.deepEqual(failed.error, { message: "late failure" })
  assert.equal(board.revision, terminalRevision + 2)

  board.markTerminal(completed.id, { state: "completed", resultSummary: "replacement" })
  board.markTerminal(completed.id, { state: "failed", error: "regression" })
  board.markTerminal(failed.id, { state: "failed", error: { message: "replacement" } })
  assert.equal(completed.resultSummary, "late result")
  assert.equal(completed.error, undefined)
  assert.deepEqual(failed.error, { message: "late failure" })
  assert.equal(board.revision, terminalRevision + 2)
})

test("running and cancelling jobs accept every authoritative outcome state", () => {
  const states = ["completed", "failed", "cancelled", "interrupted"]

  for (const state of states) {
    for (const initialState of ["running", "cancelling"]) {
      const { board } = createHarness()
      const job = board.registerLaunch(launch())
      if (initialState === "cancelling") board.requestCancellation(job.id)

      board.markTerminal(job.id, {
        state,
        resultSummary: state === "completed" ? "finished" : undefined,
        error: state === "completed" ? undefined : { reason: state },
      })

      assert.equal(job.executionState, state)
      assert.equal(job.notificationState, "pending")
      assert.equal(job.terminalAt, 1_000)
      assert.equal(job.resultSummary, state === "completed" ? "finished" : undefined)
      assert.deepEqual(job.error, state === "completed" ? undefined : { reason: state })
    }
  }
})

test("unknown IDs and invalid transitions cannot corrupt the board", () => {
  const { board } = createHarness()

  assert.equal(board.get("missing"), undefined)
  assert.equal(board.requestCancellation("missing"), undefined)
  assert.equal(board.markTerminal("missing", { state: "completed" }), undefined)
  board.markInjected(["missing"])
  board.acknowledgeInjected("missing")
  assert.equal(board.revision, 0)

  const job = board.registerLaunch(launch())
  assert.throws(() => board.markTerminal(job.id, { state: "running" }), /Invalid terminal state/)
  assert.throws(() => board.markTerminal(job.id, { state: "error" }), /Invalid terminal state/)
  assert.equal(job.executionState, "running")
  assert.equal(job.notificationState, undefined)
  assert.equal(board.revision, 1)

  board.markInjected([job.id])
  board.acknowledgeInjected(job.parentSessionId)
  assert.equal(job.notificationState, undefined)
  assert.equal(board.revision, 1)

  board.markTerminal(job.id, { state: "cancelled" })
  const terminalRevision = board.revision
  board.requestCancellation(job.id)
  board.markTerminal(job.id, { state: "interrupted", error: "late interruption" })
  assert.equal(job.executionState, "cancelled")
  assert.equal(job.notificationState, "pending")
  assert.equal(job.cancelRequestedAt, undefined)
  assert.equal(board.revision, terminalRevision)
})

test("notification delivery is ordered, scoped, and idempotent", () => {
  const { board } = createHarness()
  const first = board.registerLaunch(launch())
  const second = board.registerLaunch(launch({ hostTaskId: "host-task-2", childName: "child-two" }))
  const otherParent = board.registerLaunch(
    launch({ hostTaskId: "host-task-3", parentSessionId: "parent-2" })
  )

  for (const job of [first, second, otherParent]) {
    board.markTerminal(job.id, { state: "failed", error: "failed" })
  }
  const beforeInjection = board.revision

  board.markInjected([first.id, "missing", first.id, second.id])
  assert.equal(first.notificationState, "injected")
  assert.equal(second.notificationState, "injected")
  assert.equal(otherParent.notificationState, "pending")
  assert.equal(board.revision, beforeInjection + 2)

  board.acknowledgeInjected(first.parentSessionId)
  assert.equal(first.notificationState, "acknowledged")
  assert.equal(second.notificationState, "acknowledged")
  assert.equal(otherParent.notificationState, "pending")
  assert.equal(board.revision, beforeInjection + 4)

  const acknowledgedRevision = board.revision
  board.markInjected([first.id, second.id])
  board.acknowledgeInjected(first.parentSessionId)
  assert.equal(board.revision, acknowledgedRevision)
  assert.deepEqual(board.listPendingOutcomes("parent-2"), [otherParent])
})

test("acknowledgement cannot skip the injected notification state", () => {
  const { board } = createHarness()
  const job = board.registerLaunch(launch())
  board.markTerminal(job.id, { state: "interrupted", error: "host disappeared" })
  const revision = board.revision

  board.acknowledgeInjected(job.parentSessionId)

  assert.equal(job.notificationState, "pending")
  assert.equal(board.revision, revision)
})

test("subscriptions are synchronous, ordered, revisioned, and disposable", () => {
  const { board } = createHarness()
  const events = []
  const disposeFirst = board.subscribe(({ revision, jobId }) => {
    events.push(`first:${revision}:${jobId}`)
  })
  board.subscribe(({ revision, jobId }) => {
    events.push(`second:${revision}:${jobId}`)
  })

  const job = board.registerLaunch(launch())
  assert.deepEqual(events, ["first:1:job-1", "second:1:job-1"])

  disposeFirst()
  disposeFirst()
  board.requestCancellation(job.id)
  assert.deepEqual(events, ["first:1:job-1", "second:1:job-1", "second:2:job-1"])
  assert.equal(job.revision, 2)
  assert.equal(board.revision, 2)
})

test("storeless candidate activation and launches reject without blocking legacy operations", async () => {
  const { board, idCalls } = createHarness()
  const before = board.snapshot()
  const listeners = []
  board.subscribe((event) => listeners.push(event))
  const durableStoreError = { code: "ERR_DURABLE_STORE_REQUIRED" }

  await assert.rejects(board.activateCandidateParent("parent-1"), durableStoreError)
  await assert.rejects(
    board.appendSemanticEvent({ type: "launch", launch: launch() }),
    durableStoreError
  )

  assert.deepEqual(board.snapshot(), before)
  assert.equal(board.getParentProtocol("parent-1"), undefined)
  assert.deepEqual(board.listSemanticEvents("parent-1"), [])
  assert.deepEqual(listeners, [])
  assert.equal(idCalls(), 0)

  const legacyJob = board.registerLaunch(launch())
  assert.equal(legacyJob.executionState, "running")
  assert.equal(legacyJob.semanticRevision, 0)
  assert.deepEqual(board.getParentProtocol("parent-1"), {
    parentSessionId: "parent-1",
    mode: "legacy",
    nextSemanticRevision: 1,
    checkpointSequence: 0,
  })
  assert.equal(board.revision, 1)
  assert.equal(listeners.length, 1)
  assert.deepEqual(board.listSemanticEvents("parent-1"), [])
})

test("candidate launches require both durable store methods before changing state", async (t) => {
  for (const missingMethod of ["save", "flush"]) {
    await t.test(`missing ${missingMethod}`, async () => {
      const store = new MemoryStore()
      const { board, idCalls } = createHarness({ store })
      await board.activateCandidateParent("parent-1")
      const before = board.snapshot()
      const saveCount = store.saveCalls.length
      const flushCount = store.flushCount
      const listeners = []
      board.subscribe((event) => listeners.push(event))
      store[missingMethod] = undefined

      await assert.rejects(board.appendSemanticEvent({ type: "launch", launch: launch() }), {
        code: "ERR_DURABLE_STORE_REQUIRED",
      })

      assert.deepEqual(board.snapshot(), before)
      assert.deepEqual(board.listSemanticEvents("parent-1"), [])
      assert.deepEqual(listeners, [])
      assert.equal(idCalls(), 0)
      assert.equal(store.saveCalls.length, saveCount)
      assert.equal(store.flushCount, flushCount)
    })
  }
})

test("candidate semantic operations durably append only genuine full-state changes", async () => {
  const store = new MemoryStore()
  const { board, setNow } = createHarness({ store })

  assert.deepEqual(await board.activateCandidateParent("parent-1"), [])
  assert.equal(board.revision, 1)
  assert.equal(store.saveCalls.length, 1)

  setNow(2_000)
  const launched = await board.appendSemanticEvent({ type: "launch", launch: launch() })
  const job = launched.job
  assert.equal(job.executionState, "running")
  assert.equal(job.semanticRevision, 1)
  assert.equal(job.outcomeRevision, undefined)
  assert.equal(job.launchedAt, 2_000)
  assert.equal(job.updatedAt, 2_000)
  assert.equal(job.revision, 2)
  assert.equal(launched.event.eventId, "job-1:1")
  assert.equal(launched.event.kind, "launched")
  assert.equal(launched.event.semanticRevision, 1)
  assert.equal(launched.event.state, "pending")
  assert.equal(launched.event.generation, 0)
  assert.equal(launched.event.segments.length, 1)
  assert.deepEqual(launched.event.segments[0].attempts, [])
  assert.equal(launched.event.segments[0].state, "pending")
  assert.deepEqual(JSON.parse(launched.event.payloadText).job, {
    alias: "exp-1",
    agent: "explore",
    description: "Research the state machine",
    executionState: "running",
  })

  const duplicateLaunch = await board.appendSemanticEvent({
    type: "launch",
    launch: launch({ description: "duplicate metadata cannot replace the launch" }),
  })
  assert.strictEqual(duplicateLaunch.job, job)
  assert.equal(duplicateLaunch.event, undefined)
  assert.equal(board.revision, 2)
  assert.equal(store.saveCalls.length, 2)

  setNow(3_000)
  const cancellation = await board.appendSemanticEvent({
    type: "cancellation",
    idOrAlias: job.alias,
  })
  assert.strictEqual(cancellation.job, job)
  assert.equal(job.executionState, "cancelling")
  assert.equal(job.cancelRequestedAt, 3_000)
  assert.equal(job.semanticRevision, 2)
  assert.equal(job.outcomeRevision, undefined)
  assert.equal(job.notificationState, undefined)
  assert.equal(cancellation.event.kind, "cancelling")
  assert.equal(cancellation.event.semanticRevision, 2)

  assert.equal(
    (await board.appendSemanticEvent({ type: "cancellation", idOrAlias: job.id })).event,
    undefined
  )
  assert.equal(job.cancelRequestedAt, 3_000)
  assert.equal(board.revision, 3)

  setNow(4_000)
  const terminal = await board.appendSemanticEvent({
    type: "terminal",
    idOrAlias: job.id,
    state: "interrupted",
  })
  assert.equal(terminal.event.kind, "terminal")
  assert.equal(terminal.event.semanticRevision, 3)
  assert.equal(job.executionState, "interrupted")
  assert.equal(job.notificationState, "pending")
  assert.equal(job.semanticRevision, 3)
  assert.equal(job.outcomeRevision, 3)
  assert.equal(job.terminalAt, 4_000)

  const conflicting = await board.appendSemanticEvent({
    type: "terminal",
    idOrAlias: job.id,
    state: "completed",
    resultSummary: "late success cannot replace interruption",
  })
  assert.strictEqual(conflicting.job, job)
  assert.equal(conflicting.event, undefined)
  assert.equal(job.executionState, "interrupted")
  assert.equal(job.resultSummary, undefined)
  assert.equal(board.revision, 4)

  setNow(5_000)
  const errorBackfill = await board.appendSemanticEvent({
    type: "terminal",
    idOrAlias: job.id,
    state: "interrupted",
    error: { code: "HOST_MISSING", message: "child session disappeared" },
  })
  assert.equal(errorBackfill.event.kind, "result-backfill")
  assert.equal(errorBackfill.event.semanticRevision, 4)
  assert.equal(job.outcomeRevision, 4)
  assert.deepEqual(job.error, { code: "HOST_MISSING", message: "child session disappeared" })
  assert.equal(job.terminalAt, 4_000)
  assert.equal(job.updatedAt, 5_000)

  const completeResult = "complete result\n".repeat(100)
  setNow(6_000)
  const resultBackfill = await board.appendSemanticEvent({
    type: "terminal",
    idOrAlias: job.id,
    state: "interrupted",
    resultSummary: completeResult,
    error: { message: "replacement error is ignored" },
  })
  assert.equal(resultBackfill.event.kind, "result-backfill")
  assert.equal(resultBackfill.event.semanticRevision, 5)
  assert.equal(job.outcomeRevision, 5)
  assert.equal(job.resultSummary, completeResult)
  assert.deepEqual(job.error, { code: "HOST_MISSING", message: "child session disappeared" })
  assert.equal(JSON.parse(resultBackfill.event.payloadText).job.resultSummary, completeResult)
  assert.equal(job.terminalAt, 4_000)

  const beforeNoOps = board.snapshot()
  const savesBeforeNoOps = store.saveCalls.length
  assert.equal(
    (
      await board.appendSemanticEvent({
        type: "terminal",
        idOrAlias: job.id,
        state: "interrupted",
        resultSummary: "equivalent observations and replacements are both no-ops",
        error: { code: "HOST_MISSING", message: "child session disappeared" },
      })
    ).event,
    undefined
  )
  board.listPendingOutcomes("parent-1")
  board.listSemanticEvents("parent-1")
  board.getParentProtocol("parent-1")
  board.snapshot()
  assert.deepEqual(board.snapshot(), beforeNoOps)
  assert.equal(store.saveCalls.length, savesBeforeNoOps)

  assert.equal(board.revision, 6)
  assert.equal(job.revision, 6)
  assert.deepEqual(
    board
      .listSemanticEvents("parent-1")
      .map((event) => [event.semanticRevision, event.kind, event.state]),
    [
      [1, "launched", "pending"],
      [2, "cancelling", "pending"],
      [3, "terminal", "pending"],
      [4, "result-backfill", "pending"],
      [5, "result-backfill", "pending"],
    ]
  )
  assert.deepEqual(board.getParentProtocol("parent-1"), {
    parentSessionId: "parent-1",
    mode: "candidate",
    nextSemanticRevision: 6,
    checkpointSequence: 0,
    activatedAt: 1_000,
  })
  assert.equal(store.saveCalls.length, 6)
  assert.equal(store.flushCount, 6)

  launched.event.payloadText = "caller mutation"
  assert.notEqual(board.listSemanticEvents("parent-1")[0].payloadText, "caller mutation")
  await board.close()
})

test("candidate parents reject every legacy mutation without partial mixed-parent changes", async () => {
  const store = new MemoryStore()
  const { board } = createHarness({ store })
  const candidateJob = board.registerLaunch(launch())
  const legacyActive = board.registerLaunch(
    launch({ hostTaskId: "legacy-active", parentSessionId: "parent-2" })
  )
  const legacyTerminal = board.registerLaunch(
    launch({ hostTaskId: "legacy-terminal", parentSessionId: "parent-2" })
  )
  board.markTerminal(legacyTerminal.id, { state: "completed" })

  await board.activateCandidateParent("parent-1")
  assert.strictEqual(board.requestCancellation(legacyActive.id), legacyActive)
  assert.strictEqual(board.markTerminal(legacyActive.id, { state: "cancelled" }), legacyActive)
  assert.strictEqual(board.get(legacyActive.id), legacyActive)
  assert.deepEqual(board.listSemanticEvents("parent-2"), [])

  const before = board.snapshot()
  const saveCount = store.saveCalls.length
  const protocolError = { code: "ERR_CANDIDATE_PROTOCOL_REQUIRED" }
  assert.throws(
    () => board.registerLaunch(launch({ hostTaskId: "another-candidate" })),
    protocolError
  )
  assert.throws(() => board.requestCancellation(candidateJob.id), protocolError)
  assert.throws(() => board.markTerminal(candidateJob.id, { state: "completed" }), protocolError)
  assert.throws(() => board.markInjected([legacyTerminal.id, candidateJob.id]), protocolError)
  assert.throws(() => board.acknowledgeInjected("parent-1"), protocolError)
  await assert.rejects(
    board.appendSemanticEvent({ type: "cancellation", idOrAlias: legacyTerminal.id }),
    protocolError
  )

  assert.equal(legacyTerminal.notificationState, "pending")
  assert.deepEqual(board.snapshot(), before)
  assert.equal(store.saveCalls.length, saveCount)

  board.markInjected([legacyTerminal.id])
  board.acknowledgeInjected("parent-2")
  assert.equal(legacyTerminal.notificationState, "acknowledged")
  assert.strictEqual(board.get(legacyTerminal.id), legacyTerminal)
  assert.deepEqual(board.listSemanticEvents("parent-2"), [])
  await board.close()
})

test("rejects unserializable semantic observations atomically", async () => {
  const store = new MemoryStore()
  const { board } = createHarness({ store })
  await board.activateCandidateParent("parent-1")
  const { job } = await board.appendSemanticEvent({ type: "launch", launch: launch() })
  const listeners = []
  board.subscribe((event) => listeners.push(event))
  const before = board.snapshot()
  const saveCount = store.saveCalls.length
  const circular = { details: {} }
  circular.details.self = circular

  const observations = [
    { state: "completed", resultSummary: 1n },
    { state: "failed", error: { details: [1n] } },
    { state: "failed", error: circular },
  ]
  for (const observation of observations) {
    await assert.rejects(
      board.appendSemanticEvent({ type: "terminal", idOrAlias: job.id, ...observation }),
      TypeError
    )
    assert.deepEqual(board.snapshot(), before)
    assert.equal(store.saveCalls.length, saveCount)
    assert.deepEqual(listeners, [])
  }

  await assert.rejects(
    board.appendSemanticEvent({
      type: "launch",
      launch: launch({ hostTaskId: "invalid-launch", description: 1n }),
    }),
    TypeError
  )
  assert.deepEqual(board.snapshot(), before)
  assert.equal(store.saveCalls.length, saveCount)
  assert.deepEqual(listeners, [])

  const second = await board.appendSemanticEvent({
    type: "launch",
    launch: launch({ hostTaskId: "valid-after-rejection" }),
  })
  assert.equal(second.job.alias, "exp-2", "rejected launches must not consume aliases")
  const settled = await board.appendSemanticEvent({
    type: "terminal",
    idOrAlias: job.id,
    state: "failed",
    error: { message: "durable failure" },
  })
  assert.equal(settled.event.kind, "terminal")
  assert.equal(listeners.length, 2)
  await board.close()
})

test("Core package has the aligned version and no host runtime dependencies", async () => {
  const { readFile } = await import("node:fs/promises")
  const packageJson = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8")
  )
  const rootPackageJson = JSON.parse(
    await readFile(new URL("../../../package.json", import.meta.url), "utf8")
  )

  assert.equal(packageJson.name, "@omagents/core")
  assert.equal(packageJson.version, rootPackageJson.version)
  assert.equal(packageJson.type, "module")
  assert.equal(packageJson.main, "src/index.js")
  for (const dependency of Object.keys(packageJson.dependencies || {})) {
    assert.doesNotMatch(dependency, /opencode|codex|dsh|cordis|react/i)
  }
})

test("markTerminal refreshes legacy projection execution state without a result summary", async () => {
  const board = new JobBoard({
    profileId: "profile-a",
    clock: () => 1_000,
    idGenerator: () => "job-projection",
  })
  const job = board.registerLaunch({
    host: "host-a",
    hostTaskId: "host-task-1",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "record result before terminal",
  })
  const writer = createTrustedResultWriter({ host: "host-a", profileId: "profile-a" })
  await board.recordResult(job.id, { summary: "typed summary" }, { writer })
  await board.markTerminal(job.id, { state: "failed", error: { code: "CHILD_EXIT", message: "1" } })
  const stored = board.get(job.id)
  assert.equal(stored.executionState, "failed")
  assert.equal(stored.result.legacyProjection.executionState, "failed")
  assert.equal(stored.result.summary, "typed summary")
  assert.equal(stored.notificationState, "pending")
})
