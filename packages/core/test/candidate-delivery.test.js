import { test } from "node:test"

import assert from "node:assert/strict"

import { JobBoard } from "../src/index.js"

const PARENT = "parent-1"
const CONTEXT_A = { modelRef: "model-a", hostVersion: "host-a", compactionEpoch: "epoch-a" }
const PROOF = { hashAlgorithm: "sha256", requestHash: "f".repeat(64) }

function clone(value) {
  return structuredClone(value)
}

class MemoryStore {
  constructor(snapshot = { version: 1, revision: 0, jobs: [] }) {
    this.snapshot = clone(snapshot)
    this.saves = []
    this.flushCount = 0
  }

  async load() {
    return clone(this.snapshot)
  }

  save(snapshot) {
    this.snapshot = clone(snapshot)
    this.saves.push(clone(snapshot))
    return Promise.resolve()
  }

  async flush() {
    this.flushCount += 1
  }

  async close() {
    await this.flush()
  }
}

function attemptId(number) {
  return String(number).padStart(36, "0")
}

function makeJob(id = "job-1", overrides = {}) {
  return {
    id,
    host: "host-a",
    hostTaskId: `host-task-${id}`,
    parentSessionId: PARENT,
    childName: `child-${id}`,
    alias: `exp-${id}`,
    agent: "explore",
    description: `Complete ${id}`,
    executionState: "running",
    launchedAt: 1_000,
    updatedAt: 1_000,
    revision: 1,
    ...overrides,
  }
}

function completedJob(overrides = {}) {
  return makeJob("job-1", {
    executionState: "completed",
    notificationState: "pending",
    resultSummary: "complete result",
    terminalAt: 2_000,
    updatedAt: 2_000,
    ...overrides,
  })
}

async function openBoard(store, clock = () => 5_000) {
  return JobBoard.open({ store, clock, idGenerator: () => "generated-job" })
}

async function setupCandidate(jobs = [makeJob()], parentSessionId = PARENT) {
  const store = new MemoryStore({ version: 1, revision: 20, jobs })
  const board = await openBoard(store)
  await board.activateCandidateParent(parentSessionId)
  return { board, store, event: board.listSemanticEvents(parentSessionId)[0] }
}

async function reopen(store) {
  const nextStore = new MemoryStore(store.snapshot)
  const board = await openBoard(nextStore)
  return { board, store: nextStore }
}

function currentIdentity(board, eventId, segmentIndex = 0, overrides = {}) {
  const delivery = board.listSemanticEvents(PARENT).find((event) => event.eventId === eventId)
  const segment = delivery.segments[segmentIndex]
  const attempt = segment.attempts.find((entry) => entry.attemptId === segment.currentAttemptId)
  return {
    parentSessionId: delivery.parentSessionId,
    eventId: delivery.eventId,
    semanticRevision: delivery.semanticRevision,
    semanticHash: delivery.semanticHash,
    segmentIndex,
    segmentCount: segment.count,
    generation: delivery.generation,
    attemptId: attempt.attemptId,
    messageId: attempt.messageId ?? null,
    payloadHash: attempt.payloadHash,
    ...overrides,
  }
}

function withProof(identity) {
  return { ...identity, proof: clone(PROOF) }
}

async function prepareAndAdmit(board, eventId, number, segmentIndex = 0) {
  const prepared = await board.prepareAttempt({
    parentSessionId: PARENT,
    eventId,
    segmentIndex,
    attemptId: attemptId(number),
  })
  assert.ok(prepared)
  const messageId = `message-${number}`
  await board.recordAdmission({
    parentSessionId: PARENT,
    eventId,
    segmentIndex,
    attemptId: attemptId(number),
    outcome: { status: "admitted", messageId },
  })
  return { prepared, identity: currentIdentity(board, eventId, segmentIndex), messageId }
}

async function acknowledgeCurrent(board, eventId, segmentIndex = 0) {
  return board.acknowledgeSegmentAttempt(withProof(currentIdentity(board, eventId, segmentIndex)))
}

async function appendOutcome(board, jobId, resultSummary) {
  return (
    await board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: jobId,
      state: "completed",
      ...(resultSummary === undefined ? {} : { resultSummary }),
    })
  ).event
}

async function deliverAndAcknowledge(board, eventId, number) {
  const { identity } = await prepareAndAdmit(board, eventId, number)
  assert.equal(await board.markSegmentDelivered(identity), true)
  assert.equal(await acknowledgeCurrent(board, eventId), true)
  return identity
}

function assertSemanticStateUnchanged(board, event, executionState = "running") {
  const current = board.listSemanticEvents(PARENT).find((entry) => entry.eventId === event.eventId)
  const job = board.get(event.jobId)
  assert.equal(current.semanticRevision, event.semanticRevision)
  assert.equal(current.semanticHash, event.semanticHash)
  assert.equal(current.generation, event.generation)
  assert.equal(job.semanticRevision, event.semanticRevision)
  assert.equal(job.executionState, executionState)
  assert.equal(
    board.getParentProtocol(event.parentSessionId).nextSemanticRevision,
    event.semanticRevision + 1
  )
}

test("a segment becomes injected only after delivery and acknowledged only after exact proof", async () => {
  const { board, store, event } = await setupCandidate([completedJob()])
  const { prepared, identity } = await prepareAndAdmit(board, event.eventId, 1)
  assert.ok(prepared.text.startsWith("OMAGENTS_DURABLE_EVENT_V1\n"))
  assert.match(prepared.payloadHash, /^[0-9a-f]{64}$/)
  assert.equal(prepared.generation, 0)
  assert.equal(board.get(event.jobId).notificationState, "pending")

  assert.equal(await board.acknowledgeSegmentAttempt(withProof(identity)), false)
  assert.equal(board.listSemanticEvents(PARENT)[0].state, "pending")

  assert.equal(await board.markSegmentDelivered(identity), true)
  let current = board.listSemanticEvents(PARENT)[0]
  assert.equal(current.state, "injected")
  assert.equal(current.segments[0].state, "injected")
  assert.equal(board.get(event.jobId).notificationState, "injected")

  const revision = board.revision
  const saves = store.saves.length
  assert.equal(await board.markSegmentDelivered(identity), true)
  assert.equal(board.revision, revision)
  assert.equal(store.saves.length, saves)

  assert.equal(await acknowledgeCurrent(board, event.eventId), true)
  current = board.listSemanticEvents(PARENT)[0]
  assert.equal(current.state, "acknowledged")
  assert.equal(current.segments[0].state, "acknowledged")
  assert.equal(current.segments[0].attempts.length, 1)
  assert.equal(board.get(event.jobId).notificationState, "acknowledged")
  assert.equal(JSON.stringify(store.snapshot).includes(PROOF.requestHash), false)
  assert.equal(JSON.stringify(store.snapshot).includes(PROOF.hashAlgorithm), false)

  const acknowledgedSnapshot = board.snapshot()
  assert.equal(await board.markSegmentDelivered(identity), false)
  assert.equal(await acknowledgeCurrent(board, event.eventId), false)
  assert.equal(
    await board.prepareAttempt({
      parentSessionId: PARENT,
      eventId: event.eventId,
      segmentIndex: 0,
      attemptId: attemptId(2),
    }),
    null
  )
  assert.deepEqual(board.snapshot(), acknowledgedSnapshot)
  assertSemanticStateUnchanged(board, event, "completed")
})

test("delivered evidence requires every immutable identity field and makes no stale transition", async () => {
  const { board, store, event } = await setupCandidate()
  const { identity } = await prepareAndAdmit(board, event.eventId, 1)
  const before = board.snapshot()
  const saves = store.saves.length
  const otherHash = "0".repeat(64)
  const mismatches = [
    ["parentSessionId", "parent-2"],
    ["eventId", "job-1:99"],
    ["semanticRevision", 99],
    ["semanticHash", otherHash],
    ["segmentIndex", 1],
    ["segmentCount", 2],
    ["generation", 1],
    ["attemptId", attemptId(99)],
    ["messageId", "message-other"],
    ["payloadHash", otherHash],
  ]

  for (const [field, value] of mismatches) {
    assert.equal(await board.markSegmentDelivered({ ...identity, [field]: value }), false, field)
    assert.deepEqual(board.snapshot(), before, field)
  }
  for (const field of Object.keys(identity)) {
    const incomplete = { ...identity }
    delete incomplete[field]
    assert.equal(await board.markSegmentDelivered(incomplete), false, `missing ${field}`)
    assert.deepEqual(board.snapshot(), before, `missing ${field}`)
  }
  assert.equal(store.saves.length, saves)
})

test("acknowledgement rejects every identity or proof mismatch without a durable transition", async () => {
  const { board, store, event } = await setupCandidate()
  const { identity } = await prepareAndAdmit(board, event.eventId, 1)
  assert.equal(await board.markSegmentDelivered(identity), true)
  const before = board.snapshot()
  const saves = store.saves.length
  const otherHash = "0".repeat(64)
  const mismatches = [
    ["parentSessionId", "parent-2"],
    ["eventId", "job-1:99"],
    ["semanticRevision", 99],
    ["semanticHash", otherHash],
    ["segmentIndex", 1],
    ["segmentCount", 2],
    ["generation", 1],
    ["attemptId", attemptId(99)],
    ["messageId", "message-other"],
    ["payloadHash", otherHash],
  ]

  for (const [field, value] of mismatches) {
    assert.equal(
      await board.acknowledgeSegmentAttempt({ ...withProof(identity), [field]: value }),
      false,
      field
    )
    assert.deepEqual(board.snapshot(), before, field)
  }
  for (const proof of [
    undefined,
    null,
    {},
    { hashAlgorithm: "", requestHash: PROOF.requestHash },
    { hashAlgorithm: PROOF.hashAlgorithm, requestHash: "" },
    { hashAlgorithm: 42, requestHash: PROOF.requestHash },
    { hashAlgorithm: PROOF.hashAlgorithm, requestHash: 42 },
  ]) {
    assert.equal(await board.acknowledgeSegmentAttempt({ ...identity, proof }), false)
    assert.deepEqual(board.snapshot(), before)
  }
  assert.equal(store.saves.length, saves)
})

test("multi-segment events enforce preceding acknowledgement and aggregate delivery states", async () => {
  const resultSummary = "λ".repeat(40_000)
  const { board, store, event } = await setupCandidate([completedJob({ resultSummary })])
  assert.equal(event.segments.length, 3)
  assert.equal(event.state, "pending")
  assert.equal(event.segments[0].state, "pending")
  assert.equal(board.get(event.jobId).notificationState, "pending")
  assert.equal(
    await board.prepareAttempt({
      parentSessionId: PARENT,
      eventId: event.eventId,
      segmentIndex: 1,
      attemptId: attemptId(99),
    }),
    null
  )

  assert.deepEqual(await board.beginRecoveryPass(PARENT, { trigger: "setup", ...CONTEXT_A }), [
    { eventId: event.eventId, segmentIndex: 0, generation: 0 },
  ])
  const first = await prepareAndAdmit(board, event.eventId, 1, 0)
  assert.equal(await board.markSegmentDelivered(first.identity), true)
  assert.equal(board.listSemanticEvents(PARENT)[0].state, "pending")
  assert.equal(board.listSemanticEvents(PARENT)[0].segments[0].state, "injected")
  assert.equal(board.get(event.jobId).notificationState, "pending")
  assert.equal(await acknowledgeCurrent(board, event.eventId, 0), true)
  assert.equal(board.listSemanticEvents(PARENT)[0].state, "pending")

  const restarted = await reopen(store)
  const recoveryWork = await restarted.board.beginRecoveryPass(PARENT, {
    trigger: "setup",
    ...CONTEXT_A,
  })
  assert.equal(recoveryWork.length, 1)
  assert.equal(recoveryWork[0].segmentIndex, 1)
  assert.equal(recoveryWork[0].eventId, event.eventId)

  for (let index = 1; index < event.segments.length; index += 1) {
    const before = restarted.board.listSemanticEvents(PARENT)[0]
    assert.equal(before.state, "pending")
    assert.equal(before.segments[index].state, "pending")
    assert.ok(before.segments.slice(0, index).every((segment) => segment.state === "acknowledged"))
    assert.equal(restarted.board.get(event.jobId).notificationState, "pending")

    const next = await prepareAndAdmit(restarted.board, event.eventId, index + 1, index)
    assert.equal(await restarted.board.markSegmentDelivered(next.identity), true)
    const delivered = restarted.board.listSemanticEvents(PARENT)[0]
    assert.equal(delivered.segments[index].state, "injected")
    assert.ok(
      delivered.segments.slice(0, index).every((segment) => segment.state === "acknowledged")
    )
    if (index === event.segments.length - 1) {
      assert.equal(delivered.state, "injected")
      assert.equal(restarted.board.get(event.jobId).notificationState, "injected")
    } else {
      assert.equal(delivered.state, "pending")
      assert.equal(restarted.board.get(event.jobId).notificationState, "pending")
    }

    assert.equal(await acknowledgeCurrent(restarted.board, event.eventId, index), true)
    if (index < event.segments.length - 1) {
      assert.equal(restarted.board.listSemanticEvents(PARENT)[0].state, "pending")
      assert.equal(restarted.board.get(event.jobId).notificationState, "pending")
    }
  }

  const current = restarted.board.listSemanticEvents(PARENT)[0]
  assert.equal(current.state, "acknowledged")
  assert.equal(restarted.board.get(event.jobId).notificationState, "acknowledged")
  assert.ok(current.segments.every((segment) => segment.state === "acknowledged"))
  assert.ok(current.segments.every((segment) => segment.attempts.length === 1))
  assert.deepEqual(
    await restarted.board.beginRecoveryPass(PARENT, { trigger: "setup", ...CONTEXT_A }),
    []
  )
  assertSemanticStateUnchanged(restarted.board, event, "completed")
})

test("only the latest outcome aggregate updates the job notification projection", async () => {
  const { board, event: launch } = await setupCandidate()
  const cancellation = (
    await board.appendSemanticEvent({ type: "cancellation", idOrAlias: launch.jobId })
  ).event
  const terminal = (
    await board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: launch.jobId,
      state: "completed",
    })
  ).event
  const backfill = (
    await board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: launch.jobId,
      state: "completed",
      resultSummary: "late complete result",
    })
  ).event
  assert.equal(board.get(launch.jobId).outcomeRevision, backfill.semanticRevision)
  assert.equal(board.get(launch.jobId).notificationState, "pending")

  for (const [index, event] of [launch, cancellation, terminal].entries()) {
    const { identity } = await prepareAndAdmit(board, event.eventId, index + 1)
    assert.equal(await board.markSegmentDelivered(identity), true)
    assert.equal(board.get(launch.jobId).notificationState, "pending")
    assert.equal(await acknowledgeCurrent(board, event.eventId), true)
    assert.equal(board.get(launch.jobId).notificationState, "pending")
  }

  const latest = await prepareAndAdmit(board, backfill.eventId, 10)
  assert.equal(await board.markSegmentDelivered(latest.identity), true)
  assert.equal(board.get(launch.jobId).notificationState, "injected")
  assert.equal(await acknowledgeCurrent(board, backfill.eventId), true)
  assert.equal(board.get(launch.jobId).notificationState, "acknowledged")
  assert.equal(board.getParentProtocol(PARENT).nextSemanticRevision, 5)
})

test("twenty fresh recovery cycles retain one current attempt and reject all late evidence", async () => {
  let { store, event } = await setupCandidate()
  let previousIdentity
  let board
  const originalSemanticRevision = event.semanticRevision
  const originalSemanticHash = event.semanticHash

  for (let cycle = 0; cycle < 20; cycle += 1) {
    ;({ board, store } = await reopen(store))
    assert.deepEqual(await board.beginRecoveryPass(PARENT, { trigger: "setup", ...CONTEXT_A }), [
      { eventId: event.eventId, segmentIndex: 0, generation: 0 },
    ])
    const prepared = await board.prepareAttempt({
      parentSessionId: PARENT,
      eventId: event.eventId,
      segmentIndex: 0,
      attemptId: attemptId(cycle + 1),
      ...(previousIdentity ? { redeliveryOf: previousIdentity.attemptId } : {}),
    })
    assert.ok(prepared)

    let current = board.listSemanticEvents(PARENT)[0]
    assert.equal(current.segments[0].attempts.length, 1)
    assert.equal(current.segments[0].currentAttemptId, attemptId(cycle + 1))
    assert.equal(current.segments[0].state, "pending")
    assert.equal(current.state, "pending")
    if (previousIdentity) {
      const beforeLateEvidence = board.snapshot()
      assert.equal(await board.markSegmentDelivered(previousIdentity), false)
      assert.equal(await board.acknowledgeSegmentAttempt(withProof(previousIdentity)), false)
      assert.deepEqual(board.snapshot(), beforeLateEvidence)
    }

    const messageId = `cycle-message-${cycle}`
    await board.recordAdmission({
      parentSessionId: PARENT,
      eventId: event.eventId,
      segmentIndex: 0,
      attemptId: attemptId(cycle + 1),
      outcome: { status: "admitted", messageId },
    })
    previousIdentity = currentIdentity(board, event.eventId)
    assert.equal(await board.markSegmentDelivered(previousIdentity), true)
    current = board.listSemanticEvents(PARENT)[0]
    assert.equal(current.semanticRevision, originalSemanticRevision)
    assert.equal(current.semanticHash, originalSemanticHash)
    assert.equal(board.getParentProtocol(PARENT).nextSemanticRevision, 2)
    assert.equal(board.get(event.jobId).executionState, "running")
  }

  const segment = board.listSemanticEvents(PARENT)[0].segments[0]
  assert.equal(segment.attempts.length, 1)
  assert.equal(segment.currentAttemptId, attemptId(20))
  assert.equal(segment.state, "injected")
  assert.equal(segment.attempts[0].acknowledgedAt, undefined)
})

test("unknown admission accepts only exact current delivered correlation and may save its message ID", async () => {
  const { board, event } = await setupCandidate()
  const prepared = await board.prepareAttempt({
    parentSessionId: PARENT,
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId: attemptId(1),
  })
  assert.ok(prepared)
  await board.recordAdmission({
    parentSessionId: PARENT,
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId: attemptId(1),
    outcome: { status: "unknown" },
  })
  const identity = currentIdentity(board, event.eventId, 0, { messageId: "unknown-message" })
  const before = board.snapshot()
  assert.equal(
    await board.markSegmentDelivered({ ...identity, payloadHash: "0".repeat(64) }),
    false
  )
  assert.deepEqual(board.snapshot(), before)

  assert.equal(await board.markSegmentDelivered(identity), true)
  const attempt = board.listSemanticEvents(PARENT)[0].segments[0].attempts[0]
  assert.equal(attempt.admission, "unknown")
  assert.equal(attempt.messageId, "unknown-message")
  assert.equal(attempt.deliveredAt, 5_000)
  assert.equal(await acknowledgeCurrent(board, event.eventId), true)
})

test("invalidated and superseded attempts cannot accept delivered or idle evidence", async () => {
  const { board, event } = await setupCandidate()
  const old = await prepareAndAdmit(board, event.eventId, 1)
  const oldAttempt = clone(board.listSemanticEvents(PARENT)[0].segments[0].attempts[0])
  await prepareAndAdmit(board, event.eventId, 2)
  const invalidatedSnapshot = board.snapshot()
  oldAttempt.invalidatedAt = 6_000
  invalidatedSnapshot.deliveries[0].segments[0].attempts.unshift(oldAttempt)
  const invalidatedStore = new MemoryStore(invalidatedSnapshot)
  const invalidatedBoard = await openBoard(invalidatedStore)
  const beforeInvalidated = invalidatedBoard.snapshot()
  assert.equal(await invalidatedBoard.markSegmentDelivered(old.identity), false)
  assert.equal(await invalidatedBoard.acknowledgeSegmentAttempt(withProof(old.identity)), false)
  assert.deepEqual(invalidatedBoard.snapshot(), beforeInvalidated)

  const terminal = (
    await board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: event.jobId,
      state: "completed",
    })
  ).event
  const backfill = (
    await board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: event.jobId,
      state: "completed",
      resultSummary: "newest result",
    })
  ).event
  const oldOutcome = await prepareAndAdmit(board, terminal.eventId, 3)
  const latest = await prepareAndAdmit(board, backfill.eventId, 4)
  assert.equal(await board.markSegmentDelivered(latest.identity), true)
  const supersededSnapshot = board.snapshot()
  const superseded = supersededSnapshot.deliveries.find(
    (delivery) => delivery.eventId === terminal.eventId
  )
  const acknowledged = supersededSnapshot.deliveries.find(
    (delivery) => delivery.eventId === backfill.eventId
  )
  for (const delivery of supersededSnapshot.deliveries) {
    if (delivery.eventId !== backfill.eventId) delivery.supersededByEventId = backfill.eventId
  }
  superseded.segments[0].state = "pending"
  acknowledged.state = "acknowledged"
  acknowledged.segments[0].state = "acknowledged"
  acknowledged.segments[0].attempts[0].acknowledgedAt = 7_000
  supersededSnapshot.jobs[0].notificationState = "acknowledged"
  const supersededBoard = await openBoard(new MemoryStore(supersededSnapshot))
  const beforeSuperseded = supersededBoard.snapshot()
  assert.equal(await supersededBoard.markSegmentDelivered(oldOutcome.identity), false)
  assert.equal(
    await supersededBoard.acknowledgeSegmentAttempt(withProof(oldOutcome.identity)),
    false
  )
  assert.deepEqual(supersededBoard.snapshot(), beforeSuperseded)
})

test("ordinary failure barriers clear only for valid recovery triggers", async () => {
  const nonTriggers = [
    "context",
    "delivered",
    "idle",
    "status",
    "cancellation-read",
    "native-noop",
    "step",
    "http",
    "websocket",
    "cache",
    "failure",
  ]
  const validTriggers = [
    "setup",
    "semantic-commit",
    "human-message",
    "compaction",
    "revert",
    "segment-ack",
    "capacity-context-change",
  ]
  const { board, event } = await setupCandidate()

  for (let cycle = 0; cycle < validTriggers.length + 1; cycle += 1) {
    if (cycle > 0) {
      assert.deepEqual(
        await board.beginRecoveryPass(PARENT, {
          trigger: validTriggers[cycle - 1],
          ...CONTEXT_A,
        }),
        [{ eventId: event.eventId, segmentIndex: 0, generation: 0 }]
      )
    }
    await board.prepareAttempt({
      parentSessionId: PARENT,
      eventId: event.eventId,
      segmentIndex: 0,
      attemptId: attemptId(cycle + 1),
    })
    await board.recordAdmission({
      parentSessionId: PARENT,
      eventId: event.eventId,
      segmentIndex: 0,
      attemptId: attemptId(cycle + 1),
      outcome: { status: "failed" },
    })
    let segment = board.listSemanticEvents(PARENT)[0].segments[0]
    assert.equal(segment.retryBarrier.kind, "ordinary-failure")
    assert.equal(segment.retryBarrier.failedAttemptId, attemptId(cycle + 1))
    assert.equal(
      board.diagnostics.some((entry) => entry.code === "ERR_EVENT_CAPACITY"),
      false
    )

    if (cycle === 0) {
      for (const trigger of nonTriggers) {
        const before = board.snapshot()
        assert.deepEqual(await board.beginRecoveryPass(PARENT, { trigger, ...CONTEXT_A }), [])
        assert.deepEqual(board.snapshot(), before)
      }
    }
  }
  assert.equal(board.getParentProtocol(PARENT).nextSemanticRevision, 2)
})

test("capacity barriers survive ordinary recovery and clear once for each exact context change", async () => {
  const { board, store, event } = await setupCandidate([
    makeJob("job-1", { description: "credential-should-not-leak" }),
  ])
  const contexts = [
    CONTEXT_A,
    { ...CONTEXT_A, modelRef: "model-b" },
    { ...CONTEXT_A, modelRef: "model-b", hostVersion: "host-b" },
    { ...CONTEXT_A, modelRef: "model-b", hostVersion: "host-b", compactionEpoch: "epoch-b" },
  ]

  for (let cycle = 0; cycle < contexts.length; cycle += 1) {
    if (cycle > 0) {
      const trigger = cycle === 3 ? "compaction" : "capacity-context-change"
      assert.deepEqual(await board.beginRecoveryPass(PARENT, { trigger, ...contexts[cycle] }), [
        { eventId: event.eventId, segmentIndex: 0, generation: 0 },
      ])
    }
    await board.prepareAttempt({
      parentSessionId: PARENT,
      eventId: event.eventId,
      segmentIndex: 0,
      attemptId: attemptId(cycle + 1),
    })
    await board.recordAdmission({
      parentSessionId: PARENT,
      eventId: event.eventId,
      segmentIndex: 0,
      attemptId: attemptId(cycle + 1),
      outcome: { status: "failed" },
    })
    await board.blockCurrentAttempt(currentIdentity(board, event.eventId), {
      kind: "capacity",
      ...contexts[cycle],
    })
    const barrier = board.listSemanticEvents(PARENT)[0].segments[0].retryBarrier
    assert.equal(barrier.kind, "capacity")
    assert.equal(barrier.failedAttemptId, attemptId(cycle + 1))
    assert.equal(barrier.modelRef, contexts[cycle].modelRef)

    if (cycle === 0) {
      for (const trigger of [
        "setup",
        "semantic-commit",
        "human-message",
        "compaction",
        "revert",
        "segment-ack",
        "capacity-context-change",
      ]) {
        assert.deepEqual(await board.beginRecoveryPass(PARENT, { trigger, ...CONTEXT_A }), [])
      }
      const restarted = await reopen(store)
      assert.deepEqual(
        await restarted.board.beginRecoveryPass(PARENT, { trigger: "setup", ...CONTEXT_A }),
        []
      )
      assert.equal(
        restarted.board.listSemanticEvents(PARENT)[0].segments[0].retryBarrier.kind,
        "capacity"
      )
    }
  }

  const diagnostics = board.diagnostics.filter((entry) => entry.code === "ERR_EVENT_CAPACITY")
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0].occurrences, contexts.length)
  assert.equal(JSON.stringify(diagnostics).includes("credential-should-not-leak"), false)
  assert.equal(JSON.stringify(diagnostics).includes("requestHash"), false)
  assert.equal(board.getParentProtocol(PARENT).nextSemanticRevision, 2)
})

test("late admission results cannot clear an installed recovery barrier", async () => {
  const { board, store, event } = await setupCandidate()
  await board.prepareAttempt({
    parentSessionId: PARENT,
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId: attemptId(1),
  })
  await board.recordAdmission({
    parentSessionId: PARENT,
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId: attemptId(1),
    outcome: { status: "unknown" },
  })
  await board.blockCurrentAttempt(currentIdentity(board, event.eventId), {
    kind: "capacity",
    ...CONTEXT_A,
  })
  const installedBarrier = clone(board.listSemanticEvents(PARENT)[0].segments[0].retryBarrier)

  await board.recordAdmission({
    parentSessionId: PARENT,
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId: attemptId(1),
    outcome: { status: "admitted", messageId: "late-message" },
  })
  const current = board.listSemanticEvents(PARENT)[0].segments[0]
  assert.equal(current.attempts[0].admission, "admitted")
  assert.equal(current.attempts[0].messageId, "late-message")
  assert.deepEqual(current.retryBarrier, installedBarrier)
  assert.deepEqual(await board.beginRecoveryPass(PARENT, { trigger: "setup", ...CONTEXT_A }), [])

  const restarted = await reopen(store)
  assert.deepEqual(
    restarted.board.listSemanticEvents(PARENT)[0].segments[0].retryBarrier,
    installedBarrier
  )
})

test("ordinary failure evidence cannot downgrade capacity or block a fresh recovered attempt", async () => {
  const { board, store, event } = await setupCandidate()
  await board.prepareAttempt({
    parentSessionId: PARENT,
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId: attemptId(1),
  })
  await board.recordAdmission({
    parentSessionId: PARENT,
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId: attemptId(1),
    outcome: { status: "unknown" },
  })
  await board.blockCurrentAttempt(currentIdentity(board, event.eventId), {
    kind: "capacity",
    ...CONTEXT_A,
  })

  const before = board.snapshot()
  const persistedBefore = clone(store.snapshot)
  const saveCount = store.saves.length
  const capacityDiagnosticsBefore = board.diagnostics.filter(
    (entry) => entry.code === "ERR_EVENT_CAPACITY"
  )
  await board.blockCurrentAttempt(currentIdentity(board, event.eventId), {
    kind: "ordinary-failure",
  })

  const current = board.listSemanticEvents(PARENT)[0].segments[0]
  assert.equal(current.retryBarrier.kind, "capacity")
  assert.deepEqual(board.snapshot(), before)
  assert.equal(board.revision, before.revision)
  assert.equal(store.saves.length, saveCount)
  assert.deepEqual(store.snapshot, persistedBefore)
  assert.deepEqual(
    board.diagnostics.filter((entry) => entry.code === "ERR_EVENT_CAPACITY"),
    capacityDiagnosticsBefore
  )
  assert.deepEqual(await board.beginRecoveryPass(PARENT, { trigger: "setup", ...CONTEXT_A }), [])
  assert.deepEqual(
    await board.beginRecoveryPass(PARENT, { trigger: "human-message", ...CONTEXT_A }),
    []
  )
  await board.close()

  const restarted = await reopen(store)
  assert.deepEqual(restarted.board.snapshot(), before)
  const changedContext = { ...CONTEXT_A, hostVersion: "host-b" }
  assert.deepEqual(
    await restarted.board.beginRecoveryPass(PARENT, {
      trigger: "capacity-context-change",
      ...changedContext,
    }),
    [{ eventId: event.eventId, segmentIndex: 0, generation: 0 }]
  )
  await restarted.board.prepareAttempt({
    parentSessionId: PARENT,
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId: attemptId(2),
  })
  await restarted.board.recordAdmission({
    parentSessionId: PARENT,
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId: attemptId(2),
    outcome: { status: "unknown" },
  })
  await restarted.board.blockCurrentAttempt(currentIdentity(restarted.board, event.eventId), {
    kind: "ordinary-failure",
  })
  const newAttemptBarrier = restarted.board.listSemanticEvents(PARENT)[0].segments[0].retryBarrier
  assert.equal(newAttemptBarrier.kind, "ordinary-failure")
  assert.equal(newAttemptBarrier.failedAttemptId, attemptId(2))
})

test("recovery skips unresolved memory-only attempts and replaces them after a fresh reopen", async () => {
  const { board, store } = await setupCandidate([
    makeJob("job-1", { launchedAt: 1_000 }),
    makeJob("job-2", { launchedAt: 2_000, revision: 2 }),
  ])
  const [first, second] = board.listSemanticEvents(PARENT)
  await prepareAndAdmit(board, first.eventId, 1)
  const revision = board.revision

  assert.deepEqual(
    await board.beginRecoveryPass(PARENT, {
      trigger: "semantic-commit",
      ...CONTEXT_A,
      unresolvedAttemptIds: [attemptId(1)],
    }),
    [{ eventId: second.eventId, segmentIndex: 0, generation: 0 }]
  )
  assert.equal(board.revision, revision)
  assert.equal(JSON.stringify(store.snapshot).includes("unresolvedAttemptIds"), false)

  const restarted = await reopen(store)
  const work = await restarted.board.beginRecoveryPass(PARENT, {
    trigger: "setup",
    ...CONTEXT_A,
    unresolvedAttemptIds: [],
  })
  assert.deepEqual(work, [
    { eventId: first.eventId, segmentIndex: 0, generation: 0 },
    { eventId: second.eventId, segmentIndex: 0, generation: 0 },
  ])
  assert.equal(restarted.board.getParentProtocol(PARENT).nextSemanticRevision, 3)
})

test("aggregate acknowledgement durably supersedes earlier unresolved events without forging ack", async () => {
  const { board, store, event: launch } = await setupCandidate()
  const oldLaunch = await prepareAndAdmit(board, launch.eventId, 1)
  assert.equal(await board.markSegmentDelivered(oldLaunch.identity), true)
  const terminal = await appendOutcome(board, launch.jobId)
  const backfill = await appendOutcome(board, launch.jobId, "complete backfill")
  const pendingTerminal = await prepareAndAdmit(board, terminal.eventId, 2)
  assert.equal(await board.markSegmentDelivered(pendingTerminal.identity), true)

  let events = board.listSemanticEvents(PARENT)
  assert.equal(
    events.find((event) => event.eventId === launch.eventId).supersededByEventId,
    undefined
  )
  assert.equal(await acknowledgeCurrent(board, terminal.eventId), true)
  events = board.listSemanticEvents(PARENT)
  const supersededLaunch = events.find((event) => event.eventId === launch.eventId)
  assert.equal(supersededLaunch.state, "injected")
  assert.equal(supersededLaunch.supersededByEventId, terminal.eventId)
  assert.ok(
    supersededLaunch.segments[0].attempts.every((attempt) => attempt.acknowledgedAt === undefined)
  )
  assert.equal(
    events.find((event) => event.eventId === terminal.eventId).supersededByEventId,
    undefined
  )
  assert.deepEqual(
    store.snapshot.deliveries.find((event) => event.eventId === launch.eventId),
    supersededLaunch
  )

  const beforeLateEvidence = board.snapshot()
  assert.equal(await board.markSegmentDelivered(oldLaunch.identity), false)
  assert.equal(await board.acknowledgeSegmentAttempt(withProof(oldLaunch.identity)), false)
  assert.deepEqual(board.snapshot(), beforeLateEvidence)
  assert.deepEqual(await board.beginRecoveryPass(PARENT, { trigger: "setup", ...CONTEXT_A }), [
    { eventId: backfill.eventId, segmentIndex: 0, generation: 0 },
  ])

  await deliverAndAcknowledge(board, backfill.eventId, 3)
  events = board.listSemanticEvents(PARENT)
  assert.equal(
    events.find((event) => event.eventId === launch.eventId).supersededByEventId,
    backfill.eventId
  )
  assert.equal(
    events.find((event) => event.eventId === terminal.eventId).supersededByEventId,
    undefined
  )
  assert.equal(
    store.snapshot.deliveries.find((event) => event.eventId === launch.eventId).supersededByEventId,
    backfill.eventId
  )
  assert.equal(board.getParentProtocol(PARENT).nextSemanticRevision, 4)
})

test("revert without a surviving later acknowledgement reopens the anchor and clears supersession atomically", async () => {
  const { board, store, event: launch } = await setupCandidate()
  const terminal = await appendOutcome(board, launch.jobId, "complete result")
  const oldTerminalIdentity = await deliverAndAcknowledge(board, terminal.eventId, 1)
  const executionFacts = clone(board.get(launch.jobId))
  const saveCount = store.saves.length

  const reopened = await board.reopenForRevert({
    parentSessionId: PARENT,
    eventIds: [terminal.eventId],
  })

  assert.deepEqual(
    reopened.map((event) => [event.eventId, event.generation]),
    [[terminal.eventId, 1]]
  )
  const events = board.listSemanticEvents(PARENT)
  assert.equal(
    events.find((event) => event.eventId === launch.eventId).supersededByEventId,
    undefined
  )
  const currentTerminal = events.find((event) => event.eventId === terminal.eventId)
  assert.equal(currentTerminal.state, "pending")
  assert.equal(currentTerminal.generation, 1)
  assert.equal(currentTerminal.supersededByEventId, undefined)
  assert.equal(currentTerminal.semanticRevision, terminal.semanticRevision)
  assert.equal(currentTerminal.semanticHash, terminal.semanticHash)
  assert.equal(store.saves.length, saveCount + 1)
  assert.deepEqual(store.snapshot, board.snapshot())
  assert.equal(board.getParentProtocol(PARENT).nextSemanticRevision, 3)
  assert.deepEqual(
    { ...board.get(launch.jobId), notificationState: "pending", revision: executionFacts.revision },
    { ...executionFacts, notificationState: "pending" }
  )
  assert.deepEqual(await board.beginRecoveryPass(PARENT, { trigger: "revert", ...CONTEXT_A }), [
    { eventId: launch.eventId, segmentIndex: 0, generation: 0 },
    { eventId: terminal.eventId, segmentIndex: 0, generation: 1 },
  ])

  const beforeLateEvidence = board.snapshot()
  assert.equal(await board.markSegmentDelivered(oldTerminalIdentity), false)
  assert.equal(await board.acknowledgeSegmentAttempt(withProof(oldTerminalIdentity)), false)
  assert.deepEqual(board.snapshot(), beforeLateEvidence)
})

test("revert with a surviving later acknowledgement re-points history and avoids redundant recovery", async () => {
  const { board, event: launch } = await setupCandidate()
  const terminal = await appendOutcome(board, launch.jobId)
  const backfill = await appendOutcome(board, launch.jobId, "latest complete result")
  const oldTerminalIdentity = await deliverAndAcknowledge(board, terminal.eventId, 1)
  await deliverAndAcknowledge(board, backfill.eventId, 2)

  const [reopened] = await board.reopenForRevert({
    parentSessionId: PARENT,
    eventIds: [terminal.eventId],
  })

  assert.equal(reopened.eventId, terminal.eventId)
  assert.equal(reopened.generation, 1)
  assert.equal(reopened.state, "pending")
  assert.equal(reopened.supersededByEventId, backfill.eventId)
  const events = board.listSemanticEvents(PARENT)
  assert.equal(
    events.find((event) => event.eventId === launch.eventId).supersededByEventId,
    backfill.eventId
  )
  assert.equal(events.find((event) => event.eventId === backfill.eventId).state, "acknowledged")
  assert.equal(events.find((event) => event.eventId === backfill.eventId).generation, 0)
  assert.equal(board.get(launch.jobId).notificationState, "acknowledged")
  assert.deepEqual(await board.beginRecoveryPass(PARENT, { trigger: "revert", ...CONTEXT_A }), [])
  const beforeLateEvidence = board.snapshot()
  assert.equal(await board.markSegmentDelivered(oldTerminalIdentity), false)
  assert.equal(await board.acknowledgeSegmentAttempt(withProof(oldTerminalIdentity)), false)
  assert.deepEqual(board.snapshot(), beforeLateEvidence)
})

test("precise and ambiguous revert affect only retained deliveries in the requested parent", async () => {
  const {
    board,
    store,
    event: launch,
  } = await setupCandidate([makeJob("job-1"), makeJob("job-2", { parentSessionId: "parent-2" })])
  await board.activateCandidateParent("parent-2")
  const terminal = await appendOutcome(board, launch.jobId, "complete result")
  await deliverAndAcknowledge(board, terminal.eventId, 1)
  const beforeMiss = board.snapshot()
  assert.deepEqual(
    await board.reopenForRevert({ parentSessionId: PARENT, eventIds: ["job-1:99"] }),
    []
  )
  assert.deepEqual(board.snapshot(), beforeMiss)
  assert.equal(store.saves.at(-1).revision, beforeMiss.revision)

  const reopened = await board.reopenForRevert({ parentSessionId: PARENT, ambiguous: true })

  assert.deepEqual(
    reopened.map((event) => event.eventId),
    [launch.eventId, terminal.eventId]
  )
  assert.ok(reopened.every((event) => event.generation === 1 && event.state === "pending"))
  assert.ok(reopened.every((event) => event.supersededByEventId === undefined))
  assert.equal(board.get(launch.jobId).executionState, "completed")
  assert.equal(board.get(launch.jobId).resultSummary, "complete result")
  assert.equal(board.getParentProtocol(PARENT).nextSemanticRevision, 3)
  const other = board.listSemanticEvents("parent-2")
  assert.equal(other.length, 1)
  assert.equal(other[0].generation, 0)
  assert.equal(other[0].state, "pending")
})

test("event retention precedes revert without recreating pruned history or allocating revisions", async () => {
  const { board, event: launch } = await setupCandidate()
  const terminal = await appendOutcome(board, launch.jobId, "complete retained observation")
  await deliverAndAcknowledge(board, terminal.eventId, 1)

  assert.deepEqual(await board.prune(), [])
  assert.deepEqual(
    board.listSemanticEvents(PARENT).map((event) => event.eventId),
    [terminal.eventId]
  )
  assert.deepEqual(board.snapshot().tombstones, [])
  assert.equal(board.getParentProtocol(PARENT).nextSemanticRevision, 3)

  const [reopened] = await board.reopenForRevert({
    parentSessionId: PARENT,
    eventIds: [terminal.eventId],
  })
  assert.equal(reopened.eventId, terminal.eventId)
  assert.equal(reopened.generation, 1)
  assert.equal(reopened.supersededByEventId, undefined)
  assert.equal(reopened.payloadText, terminal.payloadText)
  assert.match(reopened.payloadText, /complete retained observation/)
  assert.deepEqual(
    board.listSemanticEvents(PARENT).map((event) => event.eventId),
    [terminal.eventId]
  )
  assert.equal(board.getParentProtocol(PARENT).nextSemanticRevision, 3)
  assert.deepEqual(await board.beginRecoveryPass(PARENT, { trigger: "revert", ...CONTEXT_A }), [
    { eventId: terminal.eventId, segmentIndex: 0, generation: 1 },
  ])
})

test("an old injected launch becomes whole-job retention eligible only after latest outcome ack", async () => {
  const { board, event: launch } = await setupCandidate()
  const oldLaunch = await prepareAndAdmit(board, launch.eventId, 1)
  assert.equal(await board.markSegmentDelivered(oldLaunch.identity), true)
  const terminal = await appendOutcome(board, launch.jobId, "complete result")
  const beforePendingPrune = board.snapshot()
  assert.deepEqual(await board.prune({ maxAcknowledged: 0 }), [])
  assert.deepEqual(board.snapshot(), beforePendingPrune)

  const current = await prepareAndAdmit(board, terminal.eventId, 2)
  assert.equal(await board.markSegmentDelivered(current.identity), true)
  assert.deepEqual(await board.prune({ maxAcknowledged: 0 }), [])
  assert.equal(board.get(launch.jobId).notificationState, "injected")
  assert.equal(await acknowledgeCurrent(board, terminal.eventId), true)

  const removed = await board.prune({ maxAcknowledged: 0 })
  assert.deepEqual(
    removed.map((job) => job.id),
    [launch.jobId]
  )
  assert.equal(board.get(launch.jobId), undefined)
  assert.deepEqual(board.listSemanticEvents(PARENT), [])
  assert.equal(board.getParentProtocol(PARENT).nextSemanticRevision, 3)
  assert.deepEqual(board.snapshot().tombstones, [
    {
      jobId: launch.jobId,
      alias: "exp-job-1",
      host: "host-a",
      hostTaskId: "host-task-job-1",
      parentSessionId: PARENT,
      terminalSemanticRevision: 2,
      outcomeEventId: terminal.eventId,
      prunedAt: 5_000,
    },
  ])
  const beforeStaleEvidence = board.snapshot()
  assert.deepEqual(
    await board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: launch.jobId,
      state: "completed",
      resultSummary: "stale",
    }),
    { job: undefined }
  )
  assert.deepEqual(await board.reopenForRevert({ parentSessionId: PARENT, ambiguous: true }), [])
  assert.deepEqual(board.snapshot(), beforeStaleEvidence)
})
