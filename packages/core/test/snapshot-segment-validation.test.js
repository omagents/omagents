/**
 * Characterization tests for durable event-segment validation.
 *
 * Every rule is pinned through `validateJobSnapshot` with its exact error
 * message so the validator can be decomposed into focused phase helpers without
 * changing a single fail-closed boundary or its evaluation order.
 *
 * The base snapshots are produced by the real Board: a pending segment with a
 * prepared attempt, an injected segment, and an acknowledged segment. Each test
 * mutates one field of a valid snapshot and asserts exactly one rejection.
 */

import assert from "node:assert/strict"
import { test } from "node:test"

import { JobBoard } from "../src/index.js"
import { validateJobSnapshot } from "../src/storage/schema.js"

const PARENT = "parent-1"
const PROOF = { hashAlgorithm: "sha256", requestHash: "f".repeat(64) }

function clone(value) {
  return structuredClone(value)
}

class MemoryStore {
  constructor(snapshot = { version: 1, revision: 0, jobs: [] }) {
    this.snapshot = clone(snapshot)
  }

  async load() {
    return clone(this.snapshot)
  }

  save(snapshot) {
    this.snapshot = clone(snapshot)
    return Promise.resolve()
  }

  async flush() {}

  async close() {}
}

function attemptId(number) {
  return String(number).padStart(36, "0")
}

function completedJob(id = "job-1") {
  return {
    id,
    host: "host-a",
    hostTaskId: `host-task-${id}`,
    parentSessionId: PARENT,
    childName: `child-${id}`,
    alias: `exp-${id}`,
    agent: "explore",
    description: `Complete ${id}`,
    executionState: "completed",
    notificationState: "pending",
    resultSummary: "complete result",
    launchedAt: 1_000,
    terminalAt: 2_000,
    updatedAt: 2_000,
    revision: 1,
  }
}

async function candidateBoard() {
  const store = new MemoryStore({ version: 1, revision: 20, jobs: [completedJob()] })
  const board = await JobBoard.open({ store, clock: () => 5_000, idGenerator: () => "generated" })
  await board.activateCandidateParent(PARENT)
  const [event] = board.listSemanticEvents(PARENT)
  return { board, event }
}

function identityFor(board, attemptNumber) {
  const delivery = board.listSemanticEvents(PARENT)[0]
  const segment = delivery.segments[0]
  const attempt = segment.attempts.find((entry) => entry.attemptId === attemptId(attemptNumber))
  return {
    parentSessionId: delivery.parentSessionId,
    eventId: delivery.eventId,
    semanticRevision: delivery.semanticRevision,
    semanticHash: delivery.semanticHash,
    segmentIndex: 0,
    segmentCount: segment.count,
    generation: delivery.generation,
    attemptId: attempt.attemptId,
    messageId: attempt.messageId ?? null,
    payloadHash: attempt.payloadHash,
    proof: clone(PROOF),
  }
}

async function pendingSnapshot() {
  const { board, event } = await candidateBoard()
  await board.prepareAttempt({
    parentSessionId: PARENT,
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId: attemptId(1),
  })
  return board.snapshot()
}

async function injectedSnapshot() {
  const { board, event } = await candidateBoard()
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
    outcome: { status: "admitted", messageId: "message-1" },
  })
  assert.equal(await board.markSegmentDelivered(identityFor(board, 1)), true)
  return board.snapshot()
}

async function acknowledgedSnapshot() {
  const { board, event } = await candidateBoard()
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
    outcome: { status: "admitted", messageId: "message-1" },
  })
  assert.equal(await board.markSegmentDelivered(identityFor(board, 1)), true)
  assert.equal(await board.acknowledgeSegmentAttempt(identityFor(board, 1)), true)
  return board.snapshot()
}

function rejectMessage(message) {
  return (error) => {
    // `invalid()` prefixes every snapshot rejection with one fixed marker.
    assert.equal(error?.message, `Invalid job snapshot: ${message}`)
    return true
  }
}

function assertInvalid(snapshot, message) {
  assert.throws(() => validateJobSnapshot(clone(snapshot)), rejectMessage(message))
}

test("the three base snapshots validate without error", async () => {
  for (const snapshot of [
    await pendingSnapshot(),
    await injectedSnapshot(),
    await acknowledgedSnapshot(),
  ]) {
    assert.doesNotThrow(() => validateJobSnapshot(clone(snapshot)))
    assert.equal(snapshot.version, 2)
  }
})

test("segment index, count, state, and attempts shape are validated first", async () => {
  const snapshot = await pendingSnapshot()
  const cases = [
    ["index", (segment) => (segment.index = 3), "deliveries[0].segments[0].index must equal 0"],
    ["count", (segment) => (segment.count = 4), "deliveries[0].segments[0].count must equal 1"],
    [
      "state",
      (segment) => (segment.state = "unknown"),
      "deliveries[0].segments[0].state is invalid",
    ],
    [
      "attempts",
      (segment) => (segment.attempts = {}),
      "deliveries[0].segments[0].attempts must be an array",
    ],
    [
      "currentAttemptId",
      (segment) => (segment.currentAttemptId = 7),
      "deliveries[0].segments[0].currentAttemptId must be a non-empty string",
    ],
  ]
  for (const [name, mutate, message] of cases) {
    const mutated = clone(snapshot)
    mutate(mutated.deliveries[0].segments[0])
    assertInvalid(mutated, message)
    assert.doesNotThrow(() => validateJobSnapshot(clone(snapshot)), name)
  }
})

test("a non-current attempt must be acknowledged, replaced, or invalidated", async () => {
  const snapshot = await acknowledgedSnapshot()
  const segment = snapshot.deliveries[0].segments[0]
  const current = segment.attempts[0]
  const stale = {
    ...clone(current),
    attemptId: attemptId(9),
  }
  delete stale.acknowledgedAt
  delete stale.replacedByAttemptId
  delete stale.invalidatedAt
  segment.attempts.unshift(stale)
  assertInvalid(
    snapshot,
    "deliveries[0].segments[0].attempts[0] must be acknowledged, replaced, or invalidated when non-current"
  )

  // Any one of the three proofs is enough.
  const acknowledgedStale = clone(snapshot)
  acknowledgedStale.deliveries[0].segments[0].attempts[0].acknowledgedAt = 7_000
  assert.doesNotThrow(() => validateJobSnapshot(acknowledgedStale))
})

test("replacement links must reference a later retained attempt", async () => {
  const snapshot = await acknowledgedSnapshot()
  const segment = snapshot.deliveries[0].segments[0]
  const current = segment.attempts[0]
  const replaced = {
    ...clone(current),
    attemptId: attemptId(9),
    acknowledgedAt: 7_000,
    replacedByAttemptId: attemptId(9),
  }
  segment.attempts.unshift(replaced)
  assertInvalid(
    snapshot,
    "deliveries[0].segments[0].attempts[0].replacedByAttemptId must reference a later attempt"
  )

  const missing = clone(snapshot)
  missing.deliveries[0].segments[0].attempts[0].replacedByAttemptId = attemptId(8)
  assertInvalid(
    missing,
    "deliveries[0].segments[0].attempts[0].replacedByAttemptId must reference a later attempt"
  )

  const later = clone(snapshot)
  later.deliveries[0].segments[0].attempts[0].replacedByAttemptId = earlierAttemptId(later)
  assert.doesNotThrow(() => validateJobSnapshot(later))
})

function earlierAttemptId(snapshot) {
  return snapshot.deliveries[0].segments[0].attempts[1].attemptId
}

test("the current attempt must exist, be eligible, and match the segment state", async () => {
  const pending = await pendingSnapshot()
  const missingCurrent = clone(pending)
  missingCurrent.deliveries[0].segments[0].attempts = []
  assertInvalid(
    missingCurrent,
    "deliveries[0].segments[0].currentAttemptId must reference a segment attempt"
  )

  const replacedCurrent = clone(pending)
  const replacedSegment = replacedCurrent.deliveries[0].segments[0]
  replacedSegment.attempts[0].replacedByAttemptId = attemptId(9)
  replacedSegment.attempts.push({
    ...clone(replacedSegment.attempts[0]),
    attemptId: attemptId(9),
    invalidatedAt: 7_000,
  })
  delete replacedSegment.attempts[1].replacedByAttemptId
  assertInvalid(
    replacedCurrent,
    "deliveries[0].segments[0].currentAttemptId must reference an eligible attempt"
  )

  const invalidatedCurrent = clone(pending)
  invalidatedCurrent.deliveries[0].segments[0].attempts[0].invalidatedAt = 7_000
  assertInvalid(
    invalidatedCurrent,
    "deliveries[0].segments[0].currentAttemptId must reference an eligible attempt"
  )
})

test("acknowledged and injected segment states require their matching attempt evidence", async () => {
  const injected = await injectedSnapshot()
  const acknowledgedWithoutProof = clone(injected)
  acknowledgedWithoutProof.deliveries[0].segments[0].state = "acknowledged"
  acknowledgedWithoutProof.deliveries[0].state = "acknowledged"
  assertInvalid(
    acknowledgedWithoutProof,
    "deliveries[0].segments[0].acknowledged state requires a current acknowledged attempt"
  )

  const acknowledged = await acknowledgedSnapshot()
  const pendingWithProof = clone(acknowledged)
  pendingWithProof.deliveries[0].segments[0].state = "pending"
  pendingWithProof.deliveries[0].state = "pending"
  assertInvalid(
    pendingWithProof,
    "deliveries[0].segments[0].acknowledged attempt requires acknowledged segment state"
  )

  const pending = await pendingSnapshot()
  const injectedWithoutDelivery = clone(pending)
  injectedWithoutDelivery.deliveries[0].segments[0].state = "injected"
  injectedWithoutDelivery.deliveries[0].state = "injected"
  assertInvalid(
    injectedWithoutDelivery,
    "deliveries[0].segments[0].injected state requires a current delivered attempt"
  )

  const deliveredButPending = clone(injected)
  deliveredButPending.deliveries[0].segments[0].state = "pending"
  deliveredButPending.deliveries[0].state = "pending"
  assertInvalid(
    deliveredButPending,
    "deliveries[0].segments[0].pending state cannot have a delivered current attempt"
  )
})

test("an acknowledged segment cannot retain a retry barrier", async () => {
  const acknowledged = await acknowledgedSnapshot()
  acknowledged.deliveries[0].segments[0].retryBarrier = {
    schemaVersion: 1,
    kind: "ordinary-failure",
    failedAttemptId: acknowledged.deliveries[0].segments[0].currentAttemptId,
    payloadHash: acknowledged.deliveries[0].segments[0].attempts[0].payloadHash,
    createdAt: 7_000,
  }
  assertInvalid(
    acknowledged,
    "deliveries[0].segments[0].retryBarrier is invalid for an acknowledged segment"
  )
})

test("the delivery aggregate state must match its segments", async () => {
  const injected = await injectedSnapshot()
  injected.deliveries[0].state = "acknowledged"
  assertInvalid(injected, "deliveries[0].state must aggregate its segment states")
})
