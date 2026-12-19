import { test } from "node:test"
import assert from "node:assert/strict"

import { JobBoard } from "../src/index.js"
import * as schema from "../src/storage/schema.js"

const HASH_A = "a".repeat(64)
const HASH_B = "b".repeat(64)
const HASH_C = "c".repeat(64)
const HASH_D = "d".repeat(64)
const HASHES = [HASH_A, HASH_B, HASH_C, HASH_D]

function clone(value) {
  return structuredClone(value)
}

function createJob(id, overrides = {}) {
  const number = id.match(/\d+$/)?.[0] || "1"
  return {
    id,
    host: "host-a",
    hostTaskId: `host-task-${number}`,
    parentSessionId: "parent-1",
    alias: `exp-${number}`,
    agent: "explore",
    description: `Job ${number}`,
    executionState: "running",
    launchedAt: Number(number) * 100,
    updatedAt: Number(number) * 100,
    revision: Number(number),
    ...overrides,
  }
}

function createV1Snapshot() {
  return {
    version: 1,
    revision: 50,
    jobs: [
      createJob("job-1"),
      createJob("job-2", {
        executionState: "completed",
        notificationState: "pending",
        resultSummary: "pending result",
        terminalAt: 200,
        updatedAt: 200,
      }),
      createJob("job-3", {
        executionState: "failed",
        notificationState: "injected",
        error: { message: "injected failure" },
        terminalAt: 300,
        updatedAt: 300,
      }),
      createJob("job-4", {
        executionState: "completed",
        notificationState: "acknowledged",
        resultSummary: "acknowledged result",
        terminalAt: 400,
        updatedAt: 400,
      }),
      createJob("job-5"),
    ],
  }
}

function createDelivery(revision, { kind = "launched", state = "acknowledged" } = {}) {
  const attemptId = `attempt-${revision}`
  return {
    eventId: `job-1:${revision}`,
    parentSessionId: "parent-1",
    jobId: "job-1",
    semanticRevision: revision,
    kind,
    payloadText: JSON.stringify({ schemaVersion: 1, semanticRevision: revision }),
    semanticHash: HASHES[revision - 1],
    state,
    generation: 0,
    segments: [
      {
        index: 0,
        count: 1,
        state,
        currentAttemptId: attemptId,
        attempts: [
          {
            attemptId,
            segmentIndex: 0,
            messageId: `message-${revision}`,
            payloadHash: HASHES[revision - 1],
            admission: "admitted",
            deliveredAt: 1_000 + revision,
            acknowledgedAt: 2_000 + revision,
          },
        ],
      },
    ],
  }
}

function createCandidateSnapshot() {
  return {
    version: 2,
    revision: 20,
    jobs: [
      createJob("job-1", {
        executionState: "completed",
        notificationState: "acknowledged",
        resultSummary: "complete result",
        terminalAt: 500,
        updatedAt: 500,
        revision: 5,
        semanticRevision: 3,
        outcomeRevision: 3,
      }),
    ],
    parents: [
      {
        parentSessionId: "parent-1",
        mode: "candidate",
        nextSemanticRevision: 4,
        checkpointSequence: 1,
        activatedAt: 100,
      },
    ],
    deliveries: [
      createDelivery(2, { kind: "terminal" }),
      createDelivery(1),
      createDelivery(3, { kind: "result-backfill" }),
    ],
    checkpoints: [
      {
        parentSessionId: "parent-1",
        checkpointId: "checkpoint-1",
        checkpointSequence: 1,
        boardRevision: 20,
        parentSemanticHighWater: 3,
        payloadHash: HASH_D,
        shardCount: 2,
        encoding: "omagents-checkpoint-utf8-json-v1",
        createdAt: 3_000,
      },
    ],
    tombstones: [],
  }
}

function createEmptyV2Snapshot() {
  return {
    version: 2,
    revision: 0,
    jobs: [],
    parents: [],
    deliveries: [],
    checkpoints: [],
    tombstones: [],
  }
}

function createLegacyTombstoneSnapshot() {
  return {
    ...createEmptyV2Snapshot(),
    revision: 2,
    parents: [
      {
        parentSessionId: "parent-1",
        mode: "legacy",
        nextSemanticRevision: 1,
        checkpointSequence: 0,
      },
    ],
    tombstones: [
      {
        jobId: "old-job",
        alias: "old-alias",
        host: "host-a",
        hostTaskId: "old-host-task",
        parentSessionId: "parent-1",
        terminalSemanticRevision: 0,
        prunedAt: 4_000,
      },
    ],
  }
}

class MemoryStore {
  constructor(snapshot) {
    this.snapshot = clone(snapshot)
    this.saveCalls = []
  }

  async load() {
    return clone(this.snapshot)
  }

  save(snapshot) {
    this.saveCalls.push(clone(snapshot))
    this.snapshot = clone(snapshot)
    return Promise.resolve()
  }

  async flush() {}

  async close() {}
}

async function transitionOutcome(board, jobId, number, { acknowledge = false } = {}) {
  const job = board.get(jobId)
  const event = board
    .listSemanticEvents(job.parentSessionId)
    .find((delivery) => delivery.semanticRevision === job.outcomeRevision)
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
  const attempt = current.segments[0].attempts.find((entry) => entry.attemptId === attemptId)
  const identity = {
    parentSessionId: current.parentSessionId,
    eventId: current.eventId,
    semanticRevision: current.semanticRevision,
    semanticHash: current.semanticHash,
    segmentIndex: 0,
    segmentCount: current.segments[0].count,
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

async function createDowngradeFixture() {
  const completeResult = "exported-λ-result\n".repeat(500)
  const acknowledgedResult = "acknowledged result with complete details"
  const fixture = createV1Snapshot()
  fixture.jobs[1].resultSummary = completeResult
  fixture.jobs[2] = createJob("job-3", {
    executionState: "failed",
    notificationState: "pending",
    error: {
      code: "HOST_EXPORT_TEST",
      details: { nested: { retained: true }, values: ["alpha", { beta: 2 }] },
    },
    terminalAt: 300,
    updatedAt: 300,
  })
  fixture.jobs[3] = createJob("job-4", {
    executionState: "completed",
    notificationState: "pending",
    resultSummary: acknowledgedResult,
    terminalAt: 400,
    updatedAt: 400,
    revision: 4,
  })
  const store = new MemoryStore(fixture)
  const board = await JobBoard.open({ store, clock: () => 5_000 })
  await board.activateCandidateParent("parent-1")
  await transitionOutcome(board, "job-3", 1)
  await transitionOutcome(board, "job-4", 2, { acknowledge: true })
  return { board, store, completeResult, acknowledgedResult }
}

// An older v1-only consumer cannot open the real v2 file. It must receive the
// explicit export instead; this fixture deliberately rejects every v2 marker.
function assertV1OnlyConsumerAccepts(snapshot) {
  assert.equal(snapshot.version, 1, "older Core accepts only snapshot version 1")
  assert.deepEqual(Object.keys(snapshot).sort(), ["jobs", "revision", "version"])
  assert.ok(Number.isInteger(snapshot.revision))
  assert.ok(Array.isArray(snapshot.jobs))
  for (const job of snapshot.jobs) {
    assert.equal("semanticRevision" in job, false)
    assert.equal("outcomeRevision" in job, false)
    for (const field of [
      "id",
      "host",
      "hostTaskId",
      "parentSessionId",
      "alias",
      "agent",
      "description",
      "executionState",
    ]) {
      assert.equal(typeof job[field], "string")
    }
  }
}

function assertValid(snapshot) {
  assert.doesNotThrow(() => schema.validateJobSnapshot(snapshot))
}

function makeOrdinaryBarrierSnapshot() {
  const snapshot = createCandidateSnapshot()
  const delivery = snapshot.deliveries.find((entry) => entry.semanticRevision === 3)
  const segment = delivery.segments[0]
  const attempt = segment.attempts[0]
  delivery.state = "injected"
  segment.state = "injected"
  delete attempt.acknowledgedAt
  segment.retryBarrier = {
    kind: "ordinary-failure",
    failedAttemptId: attempt.attemptId,
    payloadHash: attempt.payloadHash,
  }
  snapshot.jobs[0].notificationState = "injected"
  return snapshot
}

function makeActiveCandidateSnapshot(executionState = "running") {
  const snapshot = createCandidateSnapshot()
  const job = snapshot.jobs[0]
  job.executionState = executionState
  delete job.notificationState
  delete job.terminalAt
  delete job.outcomeRevision
  snapshot.deliveries.find((entry) => entry.semanticRevision === 2).kind = "launched"
  snapshot.deliveries.find((entry) => entry.semanticRevision === 3).kind =
    executionState === "cancelling" ? "cancelling" : "launched"
  return snapshot
}

function makeDeliveryPending(delivery) {
  delivery.state = "pending"
  delete delivery.supersededByEventId
  for (const segment of delivery.segments) {
    segment.state = "pending"
    delete segment.currentAttemptId
    delete segment.retryBarrier
    segment.attempts = []
  }
}

function makeCapacityBarrierSnapshot() {
  const snapshot = createCandidateSnapshot()
  const delivery = snapshot.deliveries.find((entry) => entry.semanticRevision === 3)
  const segment = delivery.segments[0]
  const attempt = segment.attempts[0]
  delivery.state = "pending"
  segment.state = "pending"
  attempt.admission = "failed"
  delete attempt.messageId
  delete attempt.deliveredAt
  delete attempt.acknowledgedAt
  segment.retryBarrier = {
    kind: "capacity",
    failedAttemptId: attempt.attemptId,
    payloadHash: attempt.payloadHash,
    modelRef: "provider/model",
    hostVersion: "2.4.5",
    compactionEpoch: "epoch-1",
  }
  snapshot.jobs[0].notificationState = "pending"
  return snapshot
}

test("empty snapshots and pure upgrades produce the complete v2 shape without mutating v1", () => {
  assert.deepEqual(schema.emptyJobSnapshot(), createEmptyV2Snapshot())

  const original = createV1Snapshot()
  const before = clone(original)
  const upgraded = schema.upgradeJobSnapshot(original)

  assert.deepEqual(original, before)
  assert.equal(upgraded.version, 2)
  assert.equal(upgraded.revision, 50)
  assert.deepEqual(upgraded.deliveries, [])
  assert.deepEqual(upgraded.checkpoints, [])
  assert.deepEqual(upgraded.tombstones, [])
  assert.deepEqual(upgraded.parents, [
    {
      parentSessionId: "parent-1",
      mode: "legacy",
      nextSemanticRevision: 1,
      checkpointSequence: 0,
    },
  ])
  assert.ok(upgraded.jobs.every((job) => job.semanticRevision === 0))
  assert.ok(upgraded.jobs.every((job) => job.outcomeRevision === undefined))
  assert.deepEqual(
    upgraded.jobs.map((job) => job.notificationState),
    [undefined, "pending", "injected", "acknowledged", undefined]
  )
  assertValid(upgraded)

  const upgradedAgain = schema.upgradeJobSnapshot(upgraded)
  assert.deepEqual(upgradedAgain, upgraded)
  assert.notStrictEqual(upgradedAgain, upgraded)
})

function captureThrow(operation) {
  try {
    operation()
  } catch (error) {
    return error
  }
  assert.fail("expected the operation to throw")
}

test("future snapshot versions raise the specialized unsupported-version error", () => {
  for (const version of [3, 99, 108, Number.MAX_SAFE_INTEGER]) {
    const error = captureThrow(() => schema.validateJobSnapshot({ version, revision: 0, jobs: [] }))
    assert.ok(error instanceof TypeError)
    assert.equal(error.name, "UnsupportedJobSnapshotVersionError")
    assert.equal(error.code, "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION")
    assert.equal(error.version, version)
    assert.deepEqual(error.supportedVersions, [1, 2])
    assert.match(error.message, /unsupported version/)
  }

  const upgradeFailure = captureThrow(() =>
    schema.upgradeJobSnapshot({ version: 3, revision: 0, jobs: [] })
  )
  assert.equal(upgradeFailure.code, "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION")
  assert.equal(upgradeFailure.version, 3)
})

test("malformed known snapshot versions remain plain schema failures", () => {
  const cases = [
    ["zero", 0],
    ["negative", -1],
    ["string", "3"],
    ["null", null],
    ["fractional", 1.5],
    ["missing", undefined],
  ]

  for (const [name, version] of cases) {
    const snapshot = { revision: 0, jobs: [] }
    if (version !== undefined) snapshot.version = version
    const error = captureThrow(() => schema.validateJobSnapshot(snapshot))
    assert.ok(error instanceof TypeError, name)
    assert.equal(error.code, undefined, name)
    assert.match(error.message, /unsupported version/, name)
  }

  const nonObject = captureThrow(() => schema.validateJobSnapshot(null))
  assert.equal(nonObject.code, undefined)
  assert.match(nonObject.message, /must be an object/)
})

test("unknown root fields stay tolerated for v2 and are still dropped by the v1 upgrade", () => {
  const v2 = { ...createEmptyV2Snapshot(), unknownRootField: { kept: true } }
  assert.doesNotThrow(() => schema.validateJobSnapshot(v2))
  assert.deepEqual(schema.upgradeJobSnapshot(v2), v2)
  assert.notStrictEqual(schema.upgradeJobSnapshot(v2), v2)

  const v1 = { ...clone(createV1Snapshot()), unknownRootField: "dropped by upgrade" }
  const upgraded = schema.upgradeJobSnapshot(v1)
  assert.equal(upgraded.version, 2)
  assert.equal("unknownRootField" in upgraded, false)
  assert.deepEqual(upgraded, schema.upgradeJobSnapshot(createV1Snapshot()))
})

test("upgrades v1 without saving or changing notification states and keeps legacy operations event-free", async () => {
  const store = new MemoryStore(createV1Snapshot())
  const board = await JobBoard.open({ store, clock: () => 5_000, idGenerator: () => "job-6" })

  assert.equal(board.snapshot().version, 2)
  assert.equal(board.revision, 50)
  assert.equal(store.saveCalls.length, 0)
  assert.equal(board.get("job-2").notificationState, "pending")
  assert.equal(board.get("job-3").notificationState, "injected")
  const legacyAcknowledged = board.get("job-4")
  assert.equal(legacyAcknowledged.notificationState, "acknowledged")
  assert.equal(legacyAcknowledged.semanticRevision, 0)
  assert.equal(legacyAcknowledged.outcomeRevision, undefined)
  assert.deepEqual(board.listSemanticEvents("parent-1"), [])
  assert.deepEqual(board.getParentProtocol("parent-1"), {
    parentSessionId: "parent-1",
    mode: "legacy",
    nextSemanticRevision: 1,
    checkpointSequence: 0,
  })

  board.requestCancellation("job-5")
  assert.equal(board.get("job-5").executionState, "cancelling")
  board.markTerminal("job-1", { state: "completed", resultSummary: "new terminal" })
  board.markInjected(["job-1", "job-2", "job-3", "job-4"])
  assert.equal(board.get("job-1").notificationState, "injected")
  assert.equal(board.get("job-2").notificationState, "injected")
  assert.equal(board.get("job-3").notificationState, "injected")
  assert.equal(board.get("job-4").notificationState, "acknowledged")
  assert.equal(board.acknowledgeInjected("parent-1"), undefined)
  assert.equal(board.get("job-1").notificationState, "acknowledged")
  assert.equal(board.get("job-2").notificationState, "acknowledged")
  assert.equal(board.get("job-3").notificationState, "acknowledged")
  assert.equal(board.get("job-4").notificationState, "acknowledged")

  const launched = board.registerLaunch({
    host: "host-b",
    hostTaskId: "host-task-6",
    parentSessionId: "parent-2",
    agent: "explore",
    description: "new legacy job",
  })
  assert.equal(launched.semanticRevision, 0)
  assert.equal(launched.outcomeRevision, undefined)
  assert.equal(board.getParentProtocol("parent-2").mode, "legacy")

  const removed = await board.prune({ maxAcknowledged: 0 })
  assert.deepEqual(removed.map((job) => job.id).sort(), ["job-1", "job-2", "job-3", "job-4"])
  assert.deepEqual(board.listSemanticEvents("parent-1"), [])
  assert.deepEqual(board.listSemanticEvents("parent-2"), [])
  assert.ok(store.saveCalls.every((snapshot) => snapshot.version === 2))
  assert.ok(store.saveCalls.every((snapshot) => snapshot.deliveries.length === 0))
  await board.close()
})

test("legacy export preserves current results and acknowledged outcomes without mutation or saves", async () => {
  const { board, store, completeResult, acknowledgedResult } = await createDowngradeFixture()
  const before = board.snapshot()
  const persistedBefore = clone(store.snapshot)
  const saveCount = store.saveCalls.length

  const exported = board.exportLegacySnapshot()

  assert.deepEqual(Object.keys(exported).sort(), ["jobs", "revision", "version"])
  assert.equal(exported.version, 1)
  assert.equal(exported.revision, before.revision)
  assert.equal(exported.jobs.length, before.jobs.length)
  assertValid(exported)
  assert.deepEqual(
    exported.jobs.map((job) => job.executionState),
    before.jobs.map((job) => job.executionState)
  )
  assert.deepEqual(
    exported.jobs.map((job) => job.notificationState),
    [undefined, "pending", "pending", "acknowledged", undefined]
  )
  assert.equal(exported.jobs[1].resultSummary, completeResult)
  assert.equal(exported.jobs[3].resultSummary, acknowledgedResult)
  assert.deepEqual(exported.jobs[2].error, before.jobs[2].error)
  for (const job of exported.jobs) {
    assert.equal("semanticRevision" in job, false)
    assert.equal("outcomeRevision" in job, false)
  }
  assert.deepEqual(board.snapshot(), before)
  assert.deepEqual(store.snapshot, persistedBefore)
  assert.equal(store.saveCalls.length, saveCount)

  exported.jobs[0].description = "mutated export only"
  exported.jobs[2].error.details.nested.retained = false
  exported.jobs[2].error.details.values[1].beta = 99
  assert.equal(board.get("job-1").description, before.jobs[0].description)
  assert.deepEqual(board.get("job-3").error, before.jobs[2].error)
  const secondExport = board.exportLegacySnapshot()
  assert.notStrictEqual(secondExport, exported)
  assert.notStrictEqual(secondExport.jobs, exported.jobs)
  assert.notStrictEqual(secondExport.jobs[2].error, exported.jobs[2].error)
  assert.deepEqual(secondExport.jobs[2].error, before.jobs[2].error)
  assert.deepEqual(board.snapshot(), before)
  assert.deepEqual(store.snapshot, persistedBefore)
  assert.equal(store.saveCalls.length, saveCount)
  await board.close()
})

test("legacy export preserves event-free native Errors through JSON round trips", () => {
  const board = new JobBoard({
    clock: () => 5_000,
    idGenerator: () => "job-native-legacy-export",
  })
  const job = board.registerLaunch({
    host: "host-a",
    hostTaskId: "host-task-native-legacy-export",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "event-free native export",
  })
  const nativeError = new TypeError("event-free native export failure")
  nativeError.code = "HOST_NATIVE_LEGACY_EXPORT"
  nativeError.details = { nested: { retained: true }, values: ["alpha", { beta: 2 }] }
  board.markTerminal(job.id, { state: "failed", error: nativeError })
  const revision = board.revision

  const exported = board.exportLegacySnapshot()

  assert.deepEqual(exported.jobs[0].error, {
    code: "HOST_NATIVE_LEGACY_EXPORT",
    details: { nested: { retained: true }, values: ["alpha", { beta: 2 }] },
    name: "TypeError",
    message: "event-free native export failure",
  })
  assert.equal(exported.jobs[0].error instanceof Error, false)
  assert.deepEqual(JSON.parse(JSON.stringify(exported)), exported)
  assert.strictEqual(job.error, nativeError)
  assert.equal(nativeError.code, "HOST_NATIVE_LEGACY_EXPORT")
  assert.deepEqual(nativeError.details.nested, { retained: true })
  exported.jobs[0].error.details.nested.retained = false
  exported.jobs[0].error.details.values[1].beta = 99
  assert.deepEqual(nativeError.details, {
    nested: { retained: true },
    values: ["alpha", { beta: 2 }],
  })
  assert.equal(board.revision, revision)
})

test("legacy export preserves a live native Error on a candidate job without mutation or saves", async () => {
  const store = new MemoryStore(createEmptyV2Snapshot())
  const board = new JobBoard({
    store,
    clock: () => 5_000,
    idGenerator: () => "job-native-candidate-export",
  })
  const job = board.registerLaunch({
    host: "host-a",
    hostTaskId: "host-task-native-candidate-export",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "candidate native export",
  })
  board.markTerminal(job.id, {
    state: "failed",
    error: { code: "ORIGINAL_FAILURE", message: "original candidate failure" },
  })
  await board.activateCandidateParent("parent-1")
  const nativeError = new RangeError("candidate live native failure")
  nativeError.code = "HOST_NATIVE_CANDIDATE_EXPORT"
  nativeError.details = { reason: "disappeared", history: [3, { recovered: true }] }
  // Job reads are live: model a host-native error arriving after candidate activation.
  job.error = nativeError
  const revision = board.revision
  const persistedBefore = clone(store.snapshot)
  const saveCount = store.saveCalls.length

  const exported = board.exportLegacySnapshot()

  assert.deepEqual(exported.jobs[0].error, {
    code: "HOST_NATIVE_CANDIDATE_EXPORT",
    details: { reason: "disappeared", history: [3, { recovered: true }] },
    name: "RangeError",
    message: "candidate live native failure",
  })
  assert.equal(exported.jobs[0].notificationState, "pending")
  assert.equal("semanticRevision" in exported.jobs[0], false)
  assert.equal("outcomeRevision" in exported.jobs[0], false)
  assert.deepEqual(JSON.parse(JSON.stringify(exported)), exported)
  assert.strictEqual(job.error, nativeError)
  assert.equal(nativeError.code, "HOST_NATIVE_CANDIDATE_EXPORT")
  exported.jobs[0].error.details.history[1].recovered = false
  assert.deepEqual(nativeError.details, {
    reason: "disappeared",
    history: [3, { recovered: true }],
  })
  assert.equal(board.revision, revision)
  assert.deepEqual(store.snapshot, persistedBefore)
  assert.equal(store.saveCalls.length, saveCount)
  await board.close()
})

test("legacy export rejects non-JSON-safe native Error details instead of discarding them", () => {
  const board = new JobBoard({
    clock: () => 5_000,
    idGenerator: () => "job-lossy-native-export",
  })
  const job = board.registerLaunch({
    host: "host-a",
    hostTaskId: "host-task-lossy-native-export",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "lossy native export",
  })
  const nativeError = new Error("lossy native export failure")
  nativeError.code = "HOST_LOSSY_NATIVE_EXPORT"
  nativeError.details = { values: [1n] }
  board.markTerminal(job.id, { state: "failed", error: nativeError })

  assert.throws(() => board.exportLegacySnapshot(), /BigInt/)
  assert.strictEqual(job.error, nativeError)
  assert.equal(nativeError.code, "HOST_LOSSY_NATIVE_EXPORT")
  assert.deepEqual(nativeError.details, { values: [1n] })
})

test("the explicit export is accepted by a v1-only consumer that rejects the real v2 snapshot", async () => {
  const { board } = await createDowngradeFixture()

  assert.throws(() => assertV1OnlyConsumerAccepts(board.snapshot()), /only snapshot version 1/)
  const exported = board.exportLegacySnapshot()
  assert.doesNotThrow(() => assertV1OnlyConsumerAccepts(exported))
  assertValid(exported)
  await board.close()
})

test("prune keeps event-free acknowledged legacy history eligible after candidate activation", async () => {
  const fixture = createV1Snapshot()
  for (const job of fixture.jobs) {
    if (job.id !== "job-4") job.parentSessionId = "parent-2"
  }
  const store = new MemoryStore(fixture)
  const board = await JobBoard.open({ store, clock: () => 5_000 })
  const acknowledged = board.get("job-4")

  assert.deepEqual(await board.activateCandidateParent("parent-1"), [])
  assert.equal(acknowledged.semanticRevision, 0)
  assert.equal(acknowledged.outcomeRevision, undefined)
  assert.equal(acknowledged.notificationState, "acknowledged")
  assert.deepEqual(board.listSemanticEvents("parent-1"), [])
  assert.deepEqual(board.listSemanticEvents("parent-2"), [])

  const activatedRevision = board.revision
  const activationSaveCount = store.saveCalls.length
  const listeners = []
  board.subscribe((event) => listeners.push(event))
  const removed = await board.prune({ maxAcknowledged: 0 })

  assert.deepEqual(
    removed.map((job) => job.id),
    ["job-4"]
  )
  assert.strictEqual(removed[0], acknowledged)
  assert.deepEqual(
    board.list().map((job) => job.id),
    ["job-1", "job-2", "job-3", "job-5"]
  )
  assert.equal(board.get("job-4"), undefined)
  assert.equal(board.get("exp-4"), undefined)
  assert.equal(board.revision, activatedRevision + 1)
  assert.deepEqual(board.listSemanticEvents("parent-1"), [])
  assert.deepEqual(board.listSemanticEvents("parent-2"), [])
  assert.equal(store.saveCalls.length, activationSaveCount + 1)
  assert.deepEqual(listeners, [{ revision: activatedRevision + 1 }])

  const saved = store.saveCalls.at(-1)
  assert.equal(saved.version, 2)
  assertValid(saved)
  assert.deepEqual(saved, board.snapshot())
  const expectedAfterReopen = board.snapshot()
  await board.close()

  const reopened = await JobBoard.open({ store })
  assert.deepEqual(reopened.snapshot(), expectedAfterReopen)
  assert.equal(reopened.get("job-4"), undefined)
  assert.deepEqual(reopened.listSemanticEvents("parent-1"), [])
  assert.deepEqual(reopened.listSemanticEvents("parent-2"), [])
  await reopened.close()
})

test("prune removes event-free legacy history from candidate and legacy parents together", async () => {
  const fixture = createV1Snapshot()
  fixture.jobs = fixture.jobs.filter((job) => job.id === "job-4")
  fixture.jobs.push(
    createJob("job-6", {
      parentSessionId: "parent-2",
      executionState: "completed",
      notificationState: "acknowledged",
      resultSummary: "other legacy result",
      terminalAt: 600,
      updatedAt: 600,
      revision: 6,
    })
  )
  const store = new MemoryStore(fixture)
  const board = await JobBoard.open({ store, clock: () => 5_000 })

  assert.deepEqual(await board.activateCandidateParent("parent-1"), [])
  const activatedRevision = board.revision
  const activationSaveCount = store.saveCalls.length
  const removed = await board.prune({ maxAcknowledged: 0 })

  assert.deepEqual(removed.map((job) => job.id).sort(), ["job-4", "job-6"])
  assert.deepEqual(board.list(), [])
  assert.equal(board.getParentProtocol("parent-1").mode, "candidate")
  assert.equal(board.getParentProtocol("parent-2").mode, "legacy")
  assert.equal(board.revision, activatedRevision + 1)
  assert.deepEqual(board.listSemanticEvents("parent-1"), [])
  assert.deepEqual(board.listSemanticEvents("parent-2"), [])
  assert.equal(store.saveCalls.length, activationSaveCount + 1)
  assertValid(store.saveCalls.at(-1))
  assert.deepEqual(store.saveCalls.at(-1), board.snapshot())
  await board.close()
})

test("prune durably removes acknowledged candidate history with a whole-job tombstone", async () => {
  const fixture = createCandidateSnapshot()
  const store = new MemoryStore(fixture)
  const board = await JobBoard.open({ store, clock: () => 5_000 })
  const liveJob = board.get("job-1")
  const listeners = []
  board.subscribe((event) => listeners.push(event))

  const removed = await board.prune({ maxAcknowledged: 0 })

  assert.deepEqual(removed, [liveJob])
  assert.equal(board.get("job-1"), undefined)
  assert.equal(board.get("exp-1"), undefined)
  assert.deepEqual(board.listSemanticEvents("parent-1"), [])
  assert.equal(store.saveCalls.length, 1)
  assert.deepEqual(listeners, [{ revision: fixture.revision + 1 }])
  assert.deepEqual(board.snapshot().tombstones, [
    {
      jobId: "job-1",
      alias: "exp-1",
      host: "host-a",
      hostTaskId: "host-task-1",
      parentSessionId: "parent-1",
      terminalSemanticRevision: 3,
      outcomeEventId: "job-1:3",
      prunedAt: 5_000,
    },
  ])
  assertValid(store.saveCalls.at(-1))
  assert.deepEqual(store.snapshot, board.snapshot())
  await board.close()
})

test("prune atomically removes mixed candidate and legacy history while retaining parent high-water", async () => {
  const fixture = createCandidateSnapshot()
  fixture.jobs.push(
    createJob("job-4", {
      executionState: "completed",
      notificationState: "acknowledged",
      resultSummary: "event-free candidate-parent legacy result",
      terminalAt: 400,
      updatedAt: 400,
      revision: 4,
      semanticRevision: 0,
    }),
    createJob("job-6", {
      parentSessionId: "parent-2",
      executionState: "completed",
      notificationState: "acknowledged",
      resultSummary: "legacy result",
      launchedAt: 100,
      terminalAt: 400,
      updatedAt: 400,
      revision: 6,
      semanticRevision: 0,
    })
  )
  fixture.parents.push({
    parentSessionId: "parent-2",
    mode: "legacy",
    nextSemanticRevision: 1,
    checkpointSequence: 0,
  })
  const store = new MemoryStore(fixture)
  const board = await JobBoard.open({ store })
  const candidateJob = board.get("job-1")
  const candidateParentLegacyJob = board.get("job-4")
  const legacyJob = board.get("job-6")
  const listeners = []
  board.subscribe((event) => listeners.push(event))

  const removed = await board.prune({ maxAcknowledged: 0 })

  assert.deepEqual(new Set(removed), new Set([candidateJob, candidateParentLegacyJob, legacyJob]))
  assert.deepEqual(board.list(), [])
  assert.deepEqual(board.listSemanticEvents("parent-1"), [])
  assert.deepEqual(board.getParentProtocol("parent-1").nextSemanticRevision, 4)
  assert.deepEqual(board.getParentProtocol("parent-2"), {
    parentSessionId: "parent-2",
    mode: "legacy",
    nextSemanticRevision: 1,
    checkpointSequence: 0,
  })
  assert.equal(store.saveCalls.length, 1)
  assert.equal(board.snapshot().tombstones.length, 3)
  assertValid(store.saveCalls.at(-1))
  assert.deepEqual(store.snapshot, board.snapshot())
  assert.deepEqual(listeners, [{ revision: fixture.revision + 1 }])
  await board.close()
})

test("candidate activation preflights whole-snapshot serialization before installing state", async () => {
  const fixture = createV1Snapshot()
  fixture.jobs = fixture.jobs.filter((job) => job.id === "job-4")
  fixture.jobs[0].error = { details: [1n] }
  const store = new MemoryStore(fixture)
  const board = await JobBoard.open({ store, clock: () => 5_000 })
  const liveJobs = board.list()
  const before = board.snapshot()
  const listeners = []
  board.subscribe((event) => listeners.push(event))
  const originalSave = store.save.bind(store)
  let saveAttempts = 0
  store.save = (snapshot) => {
    saveAttempts += 1
    JSON.stringify(snapshot)
    return originalSave(snapshot)
  }

  await assert.rejects(board.activateCandidateParent("parent-1"), TypeError)

  assert.deepEqual(board.snapshot(), before)
  assert.deepEqual(board.getParentProtocol("parent-1"), {
    parentSessionId: "parent-1",
    mode: "legacy",
    nextSemanticRevision: 1,
    checkpointSequence: 0,
  })
  for (const liveJob of liveJobs) assert.strictEqual(board.get(liveJob.id), liveJob)
  assert.equal(saveAttempts, 0, "serialization must fail before calling store.save")
  assert.equal(store.saveCalls.length, 0)
  assert.deepEqual(store.snapshot, fixture)
  assert.deepEqual(listeners, [])
  assert.deepEqual(board.diagnostics, [])

  const [pruned] = await board.prune({ maxAcknowledged: 0 })
  assert.strictEqual(pruned, liveJobs[0])
  assert.equal(saveAttempts, 1)
  assert.equal(store.saveCalls.length, 1)
  assert.equal(listeners.length, 1)

  const legacyJob = board.registerLaunch({
    host: "host-b",
    hostTaskId: "legacy-after-rejection",
    parentSessionId: "parent-2",
    agent: "explore",
    description: "legacy operations remain available",
  })
  assert.equal(legacyJob.executionState, "running")
  assert.equal(legacyJob.semanticRevision, 0)
  assert.equal(saveAttempts, 2)
  assert.equal(store.saveCalls.length, 2)
  assert.equal(listeners.length, 2)
  assert.deepEqual(board.listSemanticEvents("parent-1"), [])
  assert.deepEqual(board.listSemanticEvents("parent-2"), [])
  await board.close()
})

test("candidate activation preserves complete pending native Errors across payload, live state, save, and reopen", async () => {
  const store = new MemoryStore(createEmptyV2Snapshot())
  const board = new JobBoard({
    store,
    clock: () => 5_000,
    idGenerator: () => "job-native-pending",
  })
  const liveJob = board.registerLaunch({
    host: "host-a",
    hostTaskId: "host-task-native-pending",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "pending native failure",
  })
  const nativeError = new TypeError("pending native failure")
  nativeError.code = "HOST_NATIVE_PENDING"
  nativeError.details = { attempt: 2, values: ["alpha", { nested: true }] }
  nativeError.additional = { category: "host", retryable: false }
  board.markTerminal(liveJob.id, { state: "failed", error: nativeError })
  const expectedError = {
    code: "HOST_NATIVE_PENDING",
    details: { attempt: 2, values: ["alpha", { nested: true }] },
    additional: { category: "host", retryable: false },
    name: "TypeError",
    message: "pending native failure",
  }
  const saveCount = store.saveCalls.length

  const activated = await board.activateCandidateParent("parent-1")

  assert.equal(activated.length, 1)
  assert.equal(activated[0].kind, "terminal")
  assert.deepEqual(JSON.parse(activated[0].payloadText).job.error, expectedError)
  assert.strictEqual(board.get(liveJob.id), liveJob)
  assert.deepEqual(liveJob.error, expectedError)
  assert.equal(store.saveCalls.length, saveCount + 1)
  assert.deepEqual(store.saveCalls.at(-1).jobs[0].error, expectedError)
  assert.deepEqual(store.snapshot.jobs[0].error, expectedError)
  await board.close()

  const reopened = await JobBoard.open({ store, clock: () => 6_000 })
  assert.deepEqual(reopened.get(liveJob.id).error, expectedError)
  assert.deepEqual(
    JSON.parse(reopened.listSemanticEvents("parent-1")[0].payloadText).job.error,
    expectedError
  )
  await reopened.close()
})

test("candidate activation preserves acknowledged native Errors and later backfill payloads", async () => {
  const store = new MemoryStore(createEmptyV2Snapshot())
  const board = new JobBoard({
    store,
    clock: () => 5_000,
    idGenerator: () => "job-native-acknowledged",
  })
  const liveJob = board.registerLaunch({
    host: "host-a",
    hostTaskId: "host-task-native-acknowledged",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "acknowledged native failure",
  })
  const nativeError = new RangeError("acknowledged native failure")
  nativeError.code = "HOST_NATIVE_ACKNOWLEDGED"
  nativeError.details = { reason: "disappeared", history: [3, { recovered: true }] }
  nativeError.additional = { requestId: "request-7", retryable: true }
  board.markTerminal(liveJob.id, { state: "failed", error: nativeError })
  board.markInjected([liveJob.id])
  board.acknowledgeInjected("parent-1")
  const expectedError = {
    code: "HOST_NATIVE_ACKNOWLEDGED",
    details: { reason: "disappeared", history: [3, { recovered: true }] },
    additional: { requestId: "request-7", retryable: true },
    name: "RangeError",
    message: "acknowledged native failure",
  }
  const saveCount = store.saveCalls.length

  assert.deepEqual(await board.activateCandidateParent("parent-1"), [])

  assert.strictEqual(board.get(liveJob.id), liveJob)
  assert.deepEqual(liveJob.error, expectedError)
  assert.equal(store.saveCalls.length, saveCount + 1)
  assert.deepEqual(store.saveCalls.at(-1).jobs[0].error, expectedError)
  assert.deepEqual(store.snapshot.jobs[0].error, expectedError)

  const backfilled = await board.appendSemanticEvent({
    type: "terminal",
    idOrAlias: liveJob.id,
    state: "failed",
    resultSummary: "late native failure output",
  })
  assert.equal(backfilled.event.kind, "result-backfill")
  assert.deepEqual(JSON.parse(backfilled.event.payloadText).job.error, expectedError)
  assert.deepEqual(liveJob.error, expectedError)
  assert.equal(store.saveCalls.length, saveCount + 2)
  assert.deepEqual(store.saveCalls.at(-1).jobs[0].error, expectedError)
  await board.close()

  const reopened = await JobBoard.open({ store, clock: () => 6_000 })
  assert.deepEqual(reopened.get(liveJob.id).error, expectedError)
  assert.deepEqual(
    JSON.parse(reopened.listSemanticEvents("parent-1")[0].payloadText).job.error,
    expectedError
  )
  await reopened.close()
})

test("candidate activation rejects lossy plain-object errors in unrelated legacy history atomically", async () => {
  const store = new MemoryStore(createEmptyV2Snapshot())
  const generatedIds = ["job-target", "job-lossy"]
  const board = new JobBoard({
    store,
    clock: () => 5_000,
    idGenerator: () => generatedIds.shift(),
  })
  const target = board.registerLaunch({
    host: "host-a",
    hostTaskId: "host-task-target",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "valid activation target",
  })
  const lossy = board.registerLaunch({
    host: "host-a",
    hostTaskId: "host-task-lossy",
    parentSessionId: "parent-2",
    agent: "explore",
    description: "unrelated lossy legacy failure",
  })
  board.markTerminal(lossy.id, {
    state: "failed",
    error: {
      message: "lossy legacy failure",
      details: [undefined, Number.NaN],
      omitted: undefined,
    },
  })
  board.markInjected([lossy.id])
  board.acknowledgeInjected("parent-2")
  const liveJobs = board.list()
  const before = board.snapshot()
  const persistedBefore = clone(store.snapshot)
  const saveCount = store.saveCalls.length
  const listeners = []
  board.subscribe((event) => listeners.push(event))

  await assert.rejects(board.activateCandidateParent("parent-1"), TypeError)

  assert.deepEqual(board.snapshot(), before)
  assert.strictEqual(board.get(target.id), target)
  assert.strictEqual(board.get(lossy.id), lossy)
  for (const liveJob of liveJobs) assert.strictEqual(board.get(liveJob.id), liveJob)
  assert.deepEqual(lossy.error, {
    message: "lossy legacy failure",
    details: [undefined, Number.NaN],
    omitted: undefined,
  })
  assert.ok(Object.hasOwn(lossy.error, "omitted"))
  assert.deepEqual(board.getParentProtocol("parent-1"), {
    parentSessionId: "parent-1",
    mode: "legacy",
    nextSemanticRevision: 1,
    checkpointSequence: 0,
  })
  assert.deepEqual(board.listSemanticEvents("parent-1"), [])
  assert.equal(store.saveCalls.length, saveCount)
  assert.deepEqual(store.snapshot, persistedBefore)
  assert.deepEqual(listeners, [])
  assert.deepEqual(board.diagnostics, [])
  await board.close()
})

test("candidate activation rejects unrelated native Errors instead of cloning their fields away", async () => {
  const store = new MemoryStore(createEmptyV2Snapshot())
  const generatedIds = ["job-target", "job-unrelated-native"]
  const board = new JobBoard({
    store,
    clock: () => 5_000,
    idGenerator: () => generatedIds.shift(),
  })
  const target = board.registerLaunch({
    host: "host-a",
    hostTaskId: "host-task-target",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "valid activation target",
  })
  const unrelated = board.registerLaunch({
    host: "host-a",
    hostTaskId: "host-task-unrelated-native",
    parentSessionId: "parent-2",
    agent: "explore",
    description: "unrelated native failure",
  })
  const nativeError = new Error("unrelated native failure")
  nativeError.code = "HOST_UNRELATED"
  nativeError.details = { retained: true }
  board.markTerminal(unrelated.id, { state: "failed", error: nativeError })
  board.markInjected([unrelated.id])
  board.acknowledgeInjected("parent-2")
  const before = board.snapshot()
  const persistedBefore = clone(store.snapshot)
  const saveCount = store.saveCalls.length
  const listeners = []
  board.subscribe((event) => listeners.push(event))

  await assert.rejects(board.activateCandidateParent("parent-1"), TypeError)

  assert.deepEqual(board.snapshot(), before)
  assert.strictEqual(board.get(target.id), target)
  assert.strictEqual(board.get(unrelated.id), unrelated)
  assert.strictEqual(unrelated.error, nativeError)
  assert.equal(nativeError.code, "HOST_UNRELATED")
  assert.deepEqual(nativeError.details, { retained: true })
  assert.equal(store.saveCalls.length, saveCount)
  assert.deepEqual(store.snapshot, persistedBefore)
  assert.deepEqual(listeners, [])
  assert.deepEqual(board.diagnostics, [])
  await board.close()
})

test("candidate activation projects ordered current legacy state once and isolates parent sequences", async () => {
  const completeResult = "pending result\n".repeat(100)
  const fixture = createV1Snapshot()
  fixture.jobs = [
    createJob("job-1", {
      executionState: "completed",
      notificationState: "pending",
      resultSummary: completeResult,
      launchedAt: 300,
      terminalAt: 400,
      updatedAt: 400,
    }),
    createJob("job-4", {
      executionState: "completed",
      notificationState: "acknowledged",
      resultSummary: "acknowledged result",
      launchedAt: 50,
      terminalAt: 400,
      updatedAt: 400,
    }),
    createJob("job-3", {
      executionState: "failed",
      notificationState: "injected",
      error: { code: "HOST_FAILURE", message: "injected failure" },
      launchedAt: 200,
      terminalAt: 300,
      updatedAt: 300,
    }),
    createJob("job-5", {
      executionState: "cancelling",
      cancelRequestedAt: 450,
      launchedAt: 100,
      updatedAt: 450,
    }),
    createJob("job-2", { launchedAt: 100 }),
  ]
  const store = new MemoryStore(fixture)
  const board = await JobBoard.open({ store, clock: () => 5_000, idGenerator: () => "job-6" })
  const liveAcknowledged = board.get("job-4")

  const activated = await board.activateCandidateParent("parent-1")

  assert.deepEqual(
    activated.map((event) => [event.jobId, event.semanticRevision, event.kind]),
    [
      ["job-2", 1, "launched"],
      ["job-5", 2, "cancelling"],
      ["job-3", 3, "terminal"],
      ["job-1", 4, "terminal"],
    ]
  )
  assert.equal(board.revision, 51)
  assert.equal(store.saveCalls.length, 1)
  assert.deepEqual(board.getParentProtocol("parent-1"), {
    parentSessionId: "parent-1",
    mode: "candidate",
    nextSemanticRevision: 5,
    checkpointSequence: 0,
    activatedAt: 5_000,
  })
  for (const event of activated) {
    const payload = JSON.parse(event.payloadText)
    assert.equal(payload.eventId, event.eventId)
    assert.equal(payload.parentSessionId, "parent-1")
    assert.equal(payload.semanticRevision, event.semanticRevision)
    assert.equal(payload.occurredAt, 5_000)
    assert.equal(event.state, "pending")
    assert.equal(event.generation, 0)
    assert.ok(event.segments.length >= 1)
    for (const [index, segment] of event.segments.entries()) {
      assert.equal(segment.index, index)
      assert.equal(segment.count, event.segments.length)
      assert.equal(segment.state, "pending")
      assert.deepEqual(segment.attempts, [])
    }
  }
  assert.equal(JSON.parse(activated[3].payloadText).job.resultSummary, completeResult)
  assert.deepEqual(JSON.parse(activated[2].payloadText).job.error, {
    code: "HOST_FAILURE",
    message: "injected failure",
  })
  assert.equal(board.get("job-2").semanticRevision, 1)
  assert.equal(board.get("job-5").semanticRevision, 2)
  assert.equal(board.get("job-3").semanticRevision, 3)
  assert.equal(board.get("job-3").outcomeRevision, 3)
  assert.equal(board.get("job-3").notificationState, "pending")
  assert.equal(board.get("job-1").semanticRevision, 4)
  assert.equal(board.get("job-1").outcomeRevision, 4)
  assert.equal(board.get("job-1").notificationState, "pending")
  assert.strictEqual(board.get("job-4"), liveAcknowledged)
  assert.equal(liveAcknowledged.semanticRevision, 0)
  assert.equal(liveAcknowledged.outcomeRevision, undefined)
  assert.equal(liveAcknowledged.notificationState, "acknowledged")
  assert.equal(liveAcknowledged.revision, 4)
  assert.equal(liveAcknowledged.updatedAt, 400)

  const activatedRevision = board.revision
  await board.activateCandidateParent("parent-1")
  assert.equal(board.revision, activatedRevision)
  assert.equal(board.getParentProtocol("parent-1").nextSemanticRevision, 5)
  assert.equal(board.listSemanticEvents("parent-1").length, 4)
  assert.equal(store.saveCalls.length, 1)

  const otherParent = board.registerLaunch({
    host: "host-b",
    hostTaskId: "host-task-6",
    parentSessionId: "parent-2",
    agent: "explore",
    description: "independent parent",
  })
  const otherActivation = await board.activateCandidateParent("parent-2")
  assert.equal(otherActivation.length, 1)
  assert.equal(otherActivation[0].semanticRevision, 1)
  assert.equal(otherActivation[0].jobId, otherParent.id)
  assert.equal(board.getParentProtocol("parent-2").nextSemanticRevision, 2)
  assert.equal(board.getParentProtocol("parent-1").nextSemanticRevision, 5)
  assert.equal(store.saveCalls.length, 3)
  const beforeReopen = board.snapshot()
  await board.close()

  const reopened = await JobBoard.open({ store, clock: () => 6_000 })
  await reopened.activateCandidateParent("parent-1")
  await reopened.activateCandidateParent("parent-2")
  assert.deepEqual(reopened.snapshot(), beforeReopen)
  assert.equal(store.saveCalls.length, 3)
  await reopened.close()
})

test("acknowledged legacy history gains an outcome only for genuine candidate backfill", async () => {
  const store = new MemoryStore(createV1Snapshot())
  const board = await JobBoard.open({ store, clock: () => 5_000 })
  await board.activateCandidateParent("parent-1")
  const acknowledged = board.get("job-4")
  assert.equal(acknowledged.notificationState, "acknowledged")
  assert.equal(acknowledged.semanticRevision, 0)
  assert.equal(acknowledged.outcomeRevision, undefined)
  assert.equal(
    board.listSemanticEvents("parent-1").some((event) => event.jobId === acknowledged.id),
    false
  )

  const backfilled = await board.appendSemanticEvent({
    type: "terminal",
    idOrAlias: acknowledged.id,
    state: "completed",
    error: { code: "LATE_DETAIL", message: "late diagnostic" },
  })
  assert.equal(backfilled.event.kind, "result-backfill")
  assert.equal(backfilled.event.semanticRevision, 5)
  assert.equal(acknowledged.semanticRevision, 5)
  assert.equal(acknowledged.outcomeRevision, 5)
  assert.equal(acknowledged.notificationState, "pending")
  assert.equal(acknowledged.resultSummary, "acknowledged result")
  assert.deepEqual(acknowledged.error, { code: "LATE_DETAIL", message: "late diagnostic" })
  assert.equal(JSON.parse(backfilled.event.payloadText).job.resultSummary, "acknowledged result")

  const revision = board.revision
  const duplicate = await board.appendSemanticEvent({
    type: "terminal",
    idOrAlias: acknowledged.id,
    state: "completed",
    resultSummary: "replacement cannot overwrite retained history",
    error: { code: "LATE_DETAIL", message: "late diagnostic" },
  })
  assert.strictEqual(duplicate.job, acknowledged)
  assert.equal(duplicate.event, undefined)
  assert.equal(board.revision, revision)
  assert.equal(board.listSemanticEvents("parent-1").length, 5)
  await board.close()
})

test("snapshot, protocol, and semantic delivery reads are deep clones while job reads stay live", async () => {
  const fixture = createCandidateSnapshot()
  const store = new MemoryStore(fixture)
  const board = await JobBoard.open({ store })
  const liveJob = board.get("job-1")
  const revision = board.revision

  assert.strictEqual(board.get("job-1"), liveJob)
  assert.strictEqual(board.list()[0], liveJob)
  assert.deepEqual(board.snapshot(), fixture)
  assert.equal(board.getParentProtocol("missing-parent"), undefined)
  assert.deepEqual(
    board.listSemanticEvents("parent-1").map((delivery) => delivery.semanticRevision),
    [1, 2, 3]
  )

  const protocol = board.getParentProtocol("parent-1")
  protocol.nextSemanticRevision = 99
  assert.equal(board.getParentProtocol("parent-1").nextSemanticRevision, 4)

  const deliveries = board.listSemanticEvents("parent-1")
  deliveries[0].segments[0].attempts[0].payloadHash = "changed"
  deliveries[0].payloadText = "changed"
  assert.equal(board.listSemanticEvents("parent-1")[0].segments[0].attempts[0].payloadHash, HASH_A)
  assert.equal(
    board.listSemanticEvents("parent-1")[0].payloadText,
    JSON.stringify({ schemaVersion: 1, semanticRevision: 1 })
  )

  const snapshot = board.snapshot()
  snapshot.jobs[0].resultSummary = "changed result"
  snapshot.parents[0].mode = "legacy"
  snapshot.deliveries[0].segments[0].state = "pending"
  snapshot.checkpoints[0].shardCount = 99
  assert.equal(board.get("job-1").resultSummary, "complete result")
  assert.equal(board.getParentProtocol("parent-1").mode, "candidate")
  assert.equal(
    board.listSemanticEvents("parent-1").find((delivery) => delivery.semanticRevision === 2)
      .segments[0].state,
    "acknowledged"
  )
  assert.equal(board.snapshot().checkpoints[0].shardCount, 2)
  assert.equal(board.revision, revision)
  assert.equal(store.saveCalls.length, 0)
  await board.close()
})

test("candidate active jobs accept matching launched and cancelling heads without outcomes", () => {
  assertValid(makeActiveCandidateSnapshot("running"))
  assertValid(makeActiveCandidateSnapshot("cancelling"))
})

test("ordinary and capacity retry barriers accept their specified current-attempt states", () => {
  assertValid(makeOrdinaryBarrierSnapshot())
  assertValid(makeCapacityBarrierSnapshot())
})

test("retention supersession accepts only the greatest later acknowledged full event", async (t) => {
  const valid = createCandidateSnapshot()
  const delivery = valid.deliveries.find((entry) => entry.semanticRevision === 1)
  const attempt = delivery.segments[0].attempts[0]
  delivery.state = "pending"
  delivery.segments[0].state = "pending"
  delivery.supersededByEventId = "job-1:3"
  attempt.admission = "prepared"
  delete attempt.messageId
  delete attempt.deliveredAt
  delete attempt.acknowledgedAt
  assertValid(valid)

  for (const [name, eventId] of [
    ["missing target", "job-1:99"],
    ["event itself", "job-1:1"],
    ["not the greatest acknowledged later event", "job-1:2"],
  ]) {
    await t.test(name, () => {
      const snapshot = clone(valid)
      snapshot.deliveries.find((entry) => entry.semanticRevision === 1).supersededByEventId =
        eventId
      assert.throws(() => schema.validateJobSnapshot(snapshot), TypeError)
    })
  }
})

test("every earlier unresolved retained event requires direct greatest later acknowledged supersession", async (t) => {
  await t.test("a missing reference is rejected", () => {
    const snapshot = createCandidateSnapshot()
    const earlier = snapshot.deliveries.filter((delivery) => delivery.semanticRevision < 3)
    for (const delivery of earlier) {
      makeDeliveryPending(delivery)
      delivery.supersededByEventId = "job-1:3"
    }
    assertValid(snapshot)

    delete earlier[0].supersededByEventId
    assert.throws(() => schema.validateJobSnapshot(snapshot), TypeError)
  })

  await t.test("already acknowledged history needs no reference", () => {
    assertValid(createCandidateSnapshot())
  })

  await t.test("cleared references remain valid when no later acknowledgement survives", () => {
    const snapshot = createCandidateSnapshot()
    for (const delivery of snapshot.deliveries) makeDeliveryPending(delivery)
    snapshot.jobs[0].notificationState = "pending"
    assertValid(snapshot)
  })
})

test("non-current unacknowledged attempts require explicit replacement or invalidation", async (t) => {
  const createReplacementSnapshot = () => {
    const snapshot = createCandidateSnapshot()
    const delivery = snapshot.deliveries.find((entry) => entry.semanticRevision === 3)
    const segment = delivery.segments[0]
    const previous = clone(segment.attempts[0])
    previous.attemptId = "attempt-old"
    previous.messageId = "message-old"
    delete previous.acknowledgedAt
    const current = {
      attemptId: "attempt-new",
      segmentIndex: 0,
      payloadHash: HASH_D,
      admission: "prepared",
    }
    delivery.state = "pending"
    delivery.generation = 1
    segment.state = "pending"
    segment.currentAttemptId = current.attemptId
    segment.attempts = [previous, current]
    snapshot.jobs[0].notificationState = "pending"
    return snapshot
  }

  await t.test("an explicitly replaced old attempt is valid", () => {
    const snapshot = createReplacementSnapshot()
    snapshot.deliveries[2].segments[0].attempts[0].replacedByAttemptId = "attempt-new"
    assertValid(snapshot)
  })

  await t.test("a delivered old attempt without replacement or invalidation is rejected", () => {
    const snapshot = createReplacementSnapshot()
    assert.throws(() => schema.validateJobSnapshot(snapshot), TypeError)
  })

  await t.test("acknowledged historical metadata remains valid", () => {
    const snapshot = createReplacementSnapshot()
    snapshot.deliveries[2].segments[0].attempts[0].acknowledgedAt = 2_500
    assertValid(snapshot)
  })

  await t.test("revert-invalidated metadata remains valid", () => {
    const snapshot = createReplacementSnapshot()
    snapshot.deliveries[2].segments[0].attempts[0].invalidatedAt = 2_500
    assertValid(snapshot)
  })
})

test("parent semantic counter preserves the exact allocated high-water across pruning", async (t) => {
  await t.test("an inflated counter is rejected", () => {
    const snapshot = createCandidateSnapshot()
    snapshot.parents[0].nextSemanticRevision = 5
    assert.throws(() => schema.validateJobSnapshot(snapshot), TypeError)
  })

  await t.test("event pruning can leave gaps without lowering the counter", () => {
    const snapshot = createCandidateSnapshot()
    snapshot.deliveries = snapshot.deliveries.filter((delivery) => delivery.semanticRevision === 3)
    assertValid(snapshot)
  })

  await t.test("a tombstone preserves the high-water after whole-job pruning", () => {
    const snapshot = createCandidateSnapshot()
    snapshot.jobs = []
    snapshot.deliveries = []
    snapshot.parents[0].nextSemanticRevision = 7
    snapshot.tombstones = [
      {
        jobId: "old-job",
        alias: "old-alias",
        host: "host-a",
        hostTaskId: "old-host-task",
        parentSessionId: "parent-1",
        terminalSemanticRevision: 6,
        outcomeEventId: "old-job:6",
        prunedAt: 4_000,
      },
    ]
    assertValid(snapshot)
  })

  await t.test("a parent with no retained semantic identities starts at one", () => {
    const snapshot = createEmptyV2Snapshot()
    snapshot.parents = [
      {
        parentSessionId: "parent-1",
        mode: "candidate",
        nextSemanticRevision: 1,
        checkpointSequence: 0,
        activatedAt: 100,
      },
    ]
    assertValid(snapshot)
  })
})

test("parent checkpoint counter equals the greatest retained checkpoint sequence", async (t) => {
  await t.test("an inflated counter is rejected", () => {
    const snapshot = createCandidateSnapshot()
    snapshot.parents[0].checkpointSequence = 2
    assert.throws(() => schema.validateJobSnapshot(snapshot), TypeError)
  })

  await t.test("the greatest retained sequence remains the high-water", () => {
    const snapshot = createCandidateSnapshot()
    snapshot.parents[0].checkpointSequence = 4
    snapshot.checkpoints[0].checkpointId = "checkpoint-4"
    snapshot.checkpoints[0].checkpointSequence = 4
    assertValid(snapshot)
  })

  await t.test("no retained checkpoints requires zero", () => {
    const snapshot = createCandidateSnapshot()
    snapshot.parents[0].checkpointSequence = 0
    snapshot.checkpoints = []
    assertValid(snapshot)
  })
})

test("v2 protocol counters, generations, and sequences reject unsafe integers", async (t) => {
  const unsafe = Number.MAX_SAFE_INTEGER + 1
  const cases = [
    ["delivery generation", (snapshot) => (snapshot.deliveries[0].generation = unsafe)],
    [
      "parent semantic counter",
      (snapshot) => {
        snapshot.jobs = []
        snapshot.deliveries = []
        snapshot.checkpoints = []
        snapshot.parents[0].nextSemanticRevision = unsafe
        snapshot.parents[0].checkpointSequence = 0
        snapshot.tombstones = [
          {
            jobId: "old-job",
            alias: "old-alias",
            host: "host-a",
            hostTaskId: "old-host-task",
            parentSessionId: "parent-1",
            terminalSemanticRevision: Number.MAX_SAFE_INTEGER,
            outcomeEventId: `old-job:${Number.MAX_SAFE_INTEGER}`,
            prunedAt: 4_000,
          },
        ]
      },
    ],
    [
      "checkpoint sequence",
      (snapshot) => {
        snapshot.parents[0].checkpointSequence = unsafe
        snapshot.checkpoints[0].checkpointSequence = unsafe
      },
    ],
    [
      "checkpoint Board revision",
      (snapshot) => {
        snapshot.revision = unsafe
        snapshot.checkpoints[0].boardRevision = unsafe
      },
    ],
    ["checkpoint shard count", (snapshot) => (snapshot.checkpoints[0].shardCount = unsafe)],
  ]

  for (const [name, mutate] of cases) {
    await t.test(name, () => {
      const snapshot = createCandidateSnapshot()
      mutate(snapshot)
      assert.throws(() => schema.validateJobSnapshot(snapshot), /safe integer/)
    })
  }

  await t.test("the maximum safe generation remains valid", () => {
    const snapshot = createCandidateSnapshot()
    snapshot.deliveries[0].generation = Number.MAX_SAFE_INTEGER
    assertValid(snapshot)
  })
})

test("v2 validation enforces record shapes and cross-record invariants", async (t) => {
  const cases = [
    ["duplicate parent IDs", (snapshot) => snapshot.parents.push(clone(snapshot.parents[0]))],
    ["invalid parent mode", (snapshot) => (snapshot.parents[0].mode = "draft")],
    [
      "candidate parent missing activation time",
      (snapshot) => delete snapshot.parents[0].activatedAt,
    ],
    [
      "parent semantic counter does not exceed retained history",
      (snapshot) => (snapshot.parents[0].nextSemanticRevision = 3),
    ],
    ["job without its owning parent", (snapshot) => (snapshot.parents = [])],
    [
      "duplicate logical event ID",
      (snapshot) => snapshot.deliveries.push(clone(snapshot.deliveries[0])),
    ],
    [
      "event ID does not match job and semantic revision",
      (snapshot) => (snapshot.deliveries[0].eventId = "job-1:99"),
    ],
    [
      "delivery references an unknown job",
      (snapshot) => (snapshot.deliveries[0].jobId = "missing"),
    ],
    [
      "job latest semantic revision lacks its delivery",
      (snapshot) =>
        (snapshot.deliveries = snapshot.deliveries.filter((entry) => entry.semanticRevision !== 3)),
    ],
    ["outcome revision references a launch", (snapshot) => (snapshot.jobs[0].outcomeRevision = 1)],
    [
      "latest outcome notification projection differs from aggregate state",
      (snapshot) => (snapshot.jobs[0].notificationState = "pending"),
    ],
    [
      "active job has an outcome event as its latest semantic observation",
      (snapshot) => {
        const job = snapshot.jobs[0]
        job.executionState = "running"
        delete job.notificationState
        delete job.terminalAt
        delete job.outcomeRevision
      },
    ],
    [
      "active job retains an older outcome event",
      (snapshot) => {
        const active = makeActiveCandidateSnapshot("running")
        snapshot.jobs = active.jobs
        snapshot.deliveries = active.deliveries
        snapshot.deliveries.find((entry) => entry.semanticRevision === 2).kind = "terminal"
      },
    ],
    [
      "active job head does not match its execution state",
      (snapshot) => {
        const active = makeActiveCandidateSnapshot("running")
        snapshot.jobs = active.jobs
        snapshot.deliveries = active.deliveries
        snapshot.deliveries.find((entry) => entry.semanticRevision === 3).kind = "cancelling"
      },
    ],
    [
      "outcome revision is not the latest outcome",
      (snapshot) => (snapshot.jobs[0].outcomeRevision = 2),
    ],
    [
      "terminal job latest semantic observation is not an outcome",
      (snapshot) => {
        snapshot.jobs[0].outcomeRevision = 2
        snapshot.deliveries.find((entry) => entry.semanticRevision === 3).kind = "launched"
      },
    ],
    [
      "candidate parent contains an unprojected active legacy job",
      (snapshot) => {
        const job = snapshot.jobs[0]
        job.executionState = "running"
        job.semanticRevision = 0
        delete job.notificationState
        delete job.terminalAt
        delete job.outcomeRevision
        snapshot.deliveries = []
      },
    ],
    [
      "candidate parent contains an unprojected pending terminal job",
      (snapshot) => {
        const job = snapshot.jobs[0]
        job.semanticRevision = 0
        job.notificationState = "pending"
        delete job.outcomeRevision
        snapshot.deliveries = []
      },
    ],
    [
      "tombstone and retained delivery reuse a parent semantic revision",
      (snapshot) => {
        snapshot.tombstones.push({
          jobId: "old-job",
          alias: "old-alias",
          host: "host-a",
          hostTaskId: "old-host-task",
          parentSessionId: "parent-1",
          terminalSemanticRevision: 1,
          outcomeEventId: "old-job:1",
          prunedAt: 4_000,
        })
      },
    ],
    [
      "segment indexes are not contiguous from zero",
      (snapshot) => (snapshot.deliveries[0].segments[0].index = 1),
    ],
    [
      "segment count differs from ledger length",
      (snapshot) => (snapshot.deliveries[0].segments[0].count = 2),
    ],
    [
      "aggregate state differs from segment states",
      (snapshot) => (snapshot.deliveries[0].state = "pending"),
    ],
    [
      "attempt segment index differs from its segment",
      (snapshot) => (snapshot.deliveries[0].segments[0].attempts[0].segmentIndex = 1),
    ],
    [
      "duplicate attempt IDs within one segment",
      (snapshot) => {
        const attempts = snapshot.deliveries[0].segments[0].attempts
        const duplicate = clone(attempts[0])
        duplicate.messageId = "another-message"
        attempts.push(duplicate)
      },
    ],
    [
      "current attempt is absent from the segment",
      (snapshot) => (snapshot.deliveries[0].segments[0].currentAttemptId = "missing"),
    ],
    [
      "replacement target is absent from the segment",
      (snapshot) => {
        const segment = snapshot.deliveries[0].segments[0]
        const previous = clone(segment.attempts[0])
        previous.attemptId = "previous-attempt"
        previous.replacedByAttemptId = "missing"
        segment.attempts.unshift(previous)
      },
    ],
    [
      "replacement target is the attempt itself",
      (snapshot) => {
        const segment = snapshot.deliveries[0].segments[0]
        const previous = clone(segment.attempts[0])
        previous.attemptId = "previous-attempt"
        previous.replacedByAttemptId = previous.attemptId
        segment.attempts.unshift(previous)
      },
    ],
    [
      "current attempt has been replaced",
      (snapshot) => {
        const segment = snapshot.deliveries[0].segments[0]
        const replacement = clone(segment.attempts[0])
        replacement.attemptId = "replacement-attempt"
        segment.attempts[0].replacedByAttemptId = replacement.attemptId
        segment.attempts.push(replacement)
      },
    ],
    [
      "duplicate checkpoint ID",
      (snapshot) => {
        const checkpoint = clone(snapshot.checkpoints[0])
        checkpoint.checkpointSequence = 2
        snapshot.checkpoints.push(checkpoint)
        snapshot.parents[0].checkpointSequence = 2
      },
    ],
    [
      "duplicate checkpoint sequence within a parent",
      (snapshot) => {
        const checkpoint = clone(snapshot.checkpoints[0])
        checkpoint.checkpointId = "checkpoint-2"
        snapshot.checkpoints.push(checkpoint)
      },
    ],
    [
      "checkpoint sequence exceeds the parent counter",
      (snapshot) => (snapshot.checkpoints[0].checkpointSequence = 2),
    ],
    [
      "checkpoint Board high-water exceeds the snapshot revision",
      (snapshot) => (snapshot.checkpoints[0].boardRevision = 21),
    ],
    [
      "checkpoint semantic high-water exceeds the parent counter",
      (snapshot) => (snapshot.checkpoints[0].parentSemanticHighWater = 4),
    ],
    [
      "checkpoint encoding is unsupported",
      (snapshot) => (snapshot.checkpoints[0].encoding = "unknown"),
    ],
    ["checkpoint has no shards", (snapshot) => (snapshot.checkpoints[0].shardCount = 0)],
  ]

  for (const [name, mutate] of cases) {
    await t.test(name, () => {
      const valid = createCandidateSnapshot()
      assertValid(valid)
      mutate(valid)
      assert.throws(() => schema.validateJobSnapshot(valid), TypeError)
    })
  }

  await t.test("duplicate semantic revisions within one parent", () => {
    const snapshot = createCandidateSnapshot()
    assertValid(snapshot)
    snapshot.jobs.push(
      createJob("job-2", {
        executionState: "completed",
        notificationState: "acknowledged",
        terminalAt: 600,
        updatedAt: 600,
        semanticRevision: 2,
        outcomeRevision: 2,
      })
    )
    const duplicateRevision = clone(snapshot.deliveries[0])
    duplicateRevision.eventId = "job-2:2"
    duplicateRevision.jobId = "job-2"
    duplicateRevision.segments[0].attempts[0].attemptId = "job-2-attempt"
    duplicateRevision.segments[0].currentAttemptId = "job-2-attempt"
    snapshot.deliveries.push(duplicateRevision)
    assert.throws(() => schema.validateJobSnapshot(snapshot), TypeError)
  })
})

test("retry barriers require the current attempt, its exact hash, and complete capacity context", async (t) => {
  const cases = [
    [
      "ordinary barrier names a non-current attempt",
      makeOrdinaryBarrierSnapshot,
      (snapshot) => (snapshot.deliveries[2].segments[0].retryBarrier.failedAttemptId = "missing"),
    ],
    [
      "ordinary barrier hash differs from the current attempt",
      makeOrdinaryBarrierSnapshot,
      (snapshot) => (snapshot.deliveries[2].segments[0].retryBarrier.payloadHash = HASH_D),
    ],
    [
      "retry barrier references an attempt that has not left preparation",
      makeCapacityBarrierSnapshot,
      (snapshot) => {
        snapshot.deliveries[2].segments[0].attempts[0].admission = "prepared"
      },
    ],
    [
      "capacity barrier omits modelRef",
      makeCapacityBarrierSnapshot,
      (snapshot) => delete snapshot.deliveries[2].segments[0].retryBarrier.modelRef,
    ],
    [
      "capacity barrier omits hostVersion",
      makeCapacityBarrierSnapshot,
      (snapshot) => delete snapshot.deliveries[2].segments[0].retryBarrier.hostVersion,
    ],
    [
      "capacity barrier omits compactionEpoch",
      makeCapacityBarrierSnapshot,
      (snapshot) => delete snapshot.deliveries[2].segments[0].retryBarrier.compactionEpoch,
    ],
  ]

  for (const [name, createValid, mutate] of cases) {
    await t.test(name, () => {
      const snapshot = createValid()
      assertValid(snapshot)
      mutate(snapshot)
      assert.throws(() => schema.validateJobSnapshot(snapshot), TypeError)
    })
  }
})

test("legacy pruning preserves synchronous return timing and rejects every tombstoned identity", async () => {
  const fixture = {
    version: 1,
    revision: 4,
    jobs: [
      createJob("job-1", {
        executionState: "completed",
        notificationState: "acknowledged",
        terminalAt: 200,
        updatedAt: 200,
      }),
    ],
  }
  let generatedId = "fresh-job"
  const store = new MemoryStore(fixture)
  const board = await JobBoard.open({ store, clock: () => 5_000, idGenerator: () => generatedId })
  const removed = board.prune({ maxAcknowledged: 0 })
  assert.equal(typeof removed.then, "undefined")
  assert.deepEqual(
    removed.map((job) => job.id),
    ["job-1"]
  )
  const beforeRejectedLaunches = board.snapshot()

  const launch = () => ({
    host: "host-b",
    hostTaskId: "new-host-task",
    parentSessionId: "parent-1",
    agent: "explore",
  })
  assert.throws(
    () => board.registerLaunch({ ...launch(), host: "host-a", hostTaskId: "host-task-1" }),
    {
      code: "ERR_PRUNED_JOB_IDENTITY",
    }
  )
  generatedId = "job-1"
  assert.throws(() => board.registerLaunch(launch()), { code: "ERR_PRUNED_JOB_IDENTITY" })
  generatedId = "exp-1"
  assert.throws(() => board.registerLaunch(launch()), { code: "ERR_PRUNED_JOB_IDENTITY" })
  generatedId = "fresh-job"
  assert.throws(() => board.registerLaunch(launch()), { code: "ERR_PRUNED_JOB_IDENTITY" })
  assert.deepEqual(board.snapshot(), beforeRejectedLaunches)

  const fresh = board.registerLaunch(launch())
  assert.equal(fresh.alias, "exp-2")
  assert.strictEqual(board.registerLaunch(launch()), fresh)
  assert.equal(board.listSemanticEvents("parent-1").length, 0)
  await board.close()

  const reopened = await JobBoard.open({ store, idGenerator: () => "another-job" })
  assert.deepEqual(reopened.snapshot().tombstones, beforeRejectedLaunches.tombstones)
  assert.throws(
    () => reopened.registerLaunch({ ...launch(), host: "host-a", hostTaskId: "host-task-1" }),
    {
      code: "ERR_PRUNED_JOB_IDENTITY",
    }
  )
  await reopened.close()
})

test("candidate pruning rejects stale identities and keeps duplicate live host launches idempotent", async () => {
  const fixture = createCandidateSnapshot()
  let generatedId = "fresh-job"
  const store = new MemoryStore(fixture)
  const board = await JobBoard.open({ store, clock: () => 5_000, idGenerator: () => generatedId })
  await board.prune({ maxAcknowledged: 0 })
  const beforeRejectedLaunches = board.snapshot()
  const launch = () => ({
    host: "host-b",
    hostTaskId: "new-host-task",
    parentSessionId: "parent-1",
    agent: "explore",
  })

  await assert.rejects(
    board.appendSemanticEvent({
      type: "launch",
      launch: { ...launch(), host: "host-a", hostTaskId: "host-task-1" },
    }),
    { code: "ERR_PRUNED_JOB_IDENTITY" }
  )
  generatedId = "job-1"
  await assert.rejects(board.appendSemanticEvent({ type: "launch", launch: launch() }), {
    code: "ERR_PRUNED_JOB_IDENTITY",
  })
  generatedId = "exp-1"
  await assert.rejects(board.appendSemanticEvent({ type: "launch", launch: launch() }), {
    code: "ERR_PRUNED_JOB_IDENTITY",
  })
  generatedId = "fresh-job"
  await assert.rejects(board.appendSemanticEvent({ type: "launch", launch: launch() }), {
    code: "ERR_PRUNED_JOB_IDENTITY",
  })
  assert.deepEqual(board.snapshot(), beforeRejectedLaunches)

  const first = await board.appendSemanticEvent({ type: "launch", launch: launch() })
  assert.equal(first.job.alias, "exp-2")
  assert.equal(first.event.semanticRevision, 4)
  const duplicate = await board.appendSemanticEvent({ type: "launch", launch: launch() })
  assert.strictEqual(duplicate.job, first.job)
  assert.equal(duplicate.event, undefined)
  assert.equal(board.getParentProtocol("parent-1").nextSemanticRevision, 5)
  assert.equal(board.listSemanticEvents("parent-1").length, 1)
  await board.close()
})

test("tombstone identities cannot collide with live jobs, host tasks, or other tombstones", async (t) => {
  assertValid(createLegacyTombstoneSnapshot())

  const candidateTombstone = {
    ...createEmptyV2Snapshot(),
    revision: 2,
    parents: [
      {
        parentSessionId: "parent-1",
        mode: "candidate",
        nextSemanticRevision: 2,
        checkpointSequence: 0,
        activatedAt: 100,
      },
    ],
    tombstones: [
      {
        jobId: "old-job",
        alias: "old-alias",
        host: "host-a",
        hostTaskId: "old-host-task",
        parentSessionId: "parent-1",
        terminalSemanticRevision: 1,
        outcomeEventId: "old-job:1",
        prunedAt: 4_000,
      },
    ],
  }
  assertValid(candidateTombstone)

  const cases = [
    [
      "live job ID collision",
      createCandidateSnapshot,
      (snapshot) => {
        snapshot.tombstones.push(clone(createLegacyTombstoneSnapshot().tombstones[0]))
        snapshot.tombstones[0].jobId = "job-1"
      },
    ],
    [
      "live alias collision",
      createCandidateSnapshot,
      (snapshot) => {
        snapshot.tombstones.push(clone(createLegacyTombstoneSnapshot().tombstones[0]))
        snapshot.tombstones[0].alias = "exp-1"
      },
    ],
    [
      "live host task collision",
      createCandidateSnapshot,
      (snapshot) => {
        snapshot.tombstones.push(clone(createLegacyTombstoneSnapshot().tombstones[0]))
        snapshot.tombstones[0].hostTaskId = "host-task-1"
      },
    ],
    [
      "duplicate tombstone identity",
      createLegacyTombstoneSnapshot,
      (snapshot) => snapshot.tombstones.push(clone(snapshot.tombstones[0])),
    ],
    [
      "tombstone outcome identity mismatch",
      createLegacyTombstoneSnapshot,
      (snapshot) => (snapshot.tombstones[0].outcomeEventId = "old-job:0"),
    ],
    [
      "tombstone terminal revision exceeds parent high-water",
      createLegacyTombstoneSnapshot,
      (snapshot) => (snapshot.tombstones[0].terminalSemanticRevision = 1),
    ],
  ]

  for (const [name, createValid, mutate] of cases) {
    await t.test(name, () => {
      const snapshot = createValid()
      assertValid(snapshot)
      mutate(snapshot)
      assert.throws(() => schema.validateJobSnapshot(snapshot), TypeError)
    })
  }
})

// ─── Task 2: typed results, adoption, and artifact tombstones ────────────────

function task2Artifact(overrides = {}) {
  return {
    schemaVersion: 1,
    id: "e".repeat(64),
    mediaType: "text/plain",
    sha256: "f".repeat(64),
    sourceBytes: 4,
    storedBytes: 4,
    complete: true,
    ...overrides,
  }
}

async function task2Board({ profileId = "profile-a", clock = () => 1_000 } = {}) {
  const store = new MemoryStore({
    version: 2,
    revision: 0,
    jobs: [],
    parents: [],
    deliveries: [],
    checkpoints: [],
    tombstones: [],
  })
  const board = await JobBoard.open({ store, profileId, clock })
  return { board, store }
}

function task2Launch(board, overrides = {}) {
  return board.registerLaunch({
    host: "host-a",
    hostTaskId: "host-task-1",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "Task 2 job",
    ...overrides,
  })
}

test("typed results require a matching contentHash and preserve future sub-versions opaquely", async () => {
  const { board } = await task2Board()
  const job = task2Launch(board)
  const writer = (await import("../src/authorization.js")).createTrustedResultWriter({
    host: "host-a",
    profileId: "profile-a",
  })

  const computed = await board.recordResult(job.id, { summary: "no hash" }, { writer })
  assert.match(computed.result.contentHash, /^[0-9a-f]{64}$/)
  await assert.rejects(
    board.recordResult(job.id, { summary: "bad hash", contentHash: HASH_A }, { writer }),
    /contentHash does not match/
  )
  await assert.rejects(
    board.recordResult(
      job.id,
      { summary: "bad artifact", artifacts: [{ ...task2Artifact(), id: "nope" }] },
      { writer }
    ),
    TypeError
  )

  const snapshot = board.snapshot()
  snapshot.jobs[0].result = { schemaVersion: 2, futureOpaque: { nested: true } }
  assert.doesNotThrow(() => schema.validateJobSnapshot(snapshot))
  const reopened = await JobBoard.open({
    profileId: "profile-a",
    store: new MemoryStore(snapshot),
  })
  assert.deepEqual(reopened.get(job.id).result, {
    schemaVersion: 2,
    futureOpaque: { nested: true },
  })
  await assert.rejects(
    reopened.recordResult(job.id, { summary: "change" }, { writer }),
    (error) => error.code === "ERR_RESULT_UNSUPPORTED_VERSION"
  )
  assert.deepEqual(reopened.snapshot().jobs[0].result, {
    schemaVersion: 2,
    futureOpaque: { nested: true },
  })
})

test("contentHash covers typed fields only, so legacy projections cannot change typed identity", async () => {
  const { computeResultContentHash, buildJobResult } = await import("../src/job-board/result.js")
  const base = {
    schemaVersion: 1,
    summary: "typed",
    artifacts: [task2Artifact()],
  }
  const left = buildJobResult(base, {
    legacyProjection: { resultSummary: "old", executionState: "completed" },
  })
  const right = buildJobResult(base, {
    legacyProjection: { resultSummary: "new", executionState: "failed" },
  })
  assert.equal(left.contentHash, right.contentHash)
  assert.notEqual(left.contentHash, computeResultContentHash({ ...base, summary: "different" }))

  const { board } = await task2Board()
  const job = task2Launch(board)
  const { createTrustedResultWriter } = await import("../src/authorization.js")
  const writer = createTrustedResultWriter({ host: "host-a", profileId: "profile-a" })
  board.markTerminal(job.id, { state: "completed", resultSummary: "legacy one" })
  await board.recordResult(job.id, base, { writer })
  const first = board.get(job.id).result
  // Repeating the same typed content is idempotent, even with a different
  // legacy projection.
  await board.recordResult(job.id, base, { writer })
  assert.equal(board.get(job.id).result.contentHash, first.contentHash)
  assert.equal(board.get(job.id).result.legacyProjection.resultSummary, "legacy one")
})

test("trusted recordResult fills missing fields, rejects conflicts, and never imports legacy summaries", async () => {
  const { createTrustedResultWriter } = await import("../src/authorization.js")
  const { board } = await task2Board()
  const job = task2Launch(board)
  const writer = createTrustedResultWriter({ host: "host-a", profileId: "profile-a" })
  board.markTerminal(job.id, { state: "completed", resultSummary: "legacy summary" })

  const created = await board.recordResult(
    job.id,
    { summary: "typed summary", artifacts: [task2Artifact()] },
    { writer }
  )
  assert.equal(created.executionState, "completed")
  assert.equal(created.notificationState, "pending")
  assert.deepEqual(created.result.artifacts, [task2Artifact()])

  // A legacy writer cannot modify typed fields, even on terminal backfill.
  board.markTerminal(job.id, { state: "completed", resultSummary: "late legacy summary" })
  assert.equal(board.get(job.id).result.summary, "typed summary")
  assert.deepEqual(board.get(job.id).result.artifacts, [task2Artifact()])
  assert.equal(board.get(job.id).result.legacyProjection.resultSummary, "late legacy summary")
  // The legacy reader keeps its first-wins field; only the projection records
  // the disagreement, so typed content is never rewritten.
  assert.equal(board.get(job.id).resultSummary, "legacy summary")

  // Missing fields may be filled by a later trusted observation.
  const filled = await board.recordResult(
    job.id,
    { tasks: [{ taskId: "task-1", outcome: "completed" }] },
    { writer }
  )
  assert.deepEqual(filled.result.tasks, [{ taskId: "task-1", outcome: "completed" }])
  assert.equal(filled.result.summary, "typed summary")

  // A present field with a different value is a conflict, not an overwrite.
  await assert.rejects(
    board.recordResult(job.id, { summary: "conflicting" }, { writer }),
    (error) => error.code === "ERR_RESULT_CONFLICT"
  )
  assert.equal(board.get(job.id).result.summary, "typed summary")

  // Only a branded writer is accepted.
  await assert.rejects(
    board.recordResult(
      job.id,
      { summary: "forged" },
      { writer: { host: "host-a", profileId: "profile-a" } }
    ),
    /trusted host result writer/
  )
})

test("legacy v2 adoption binds exactly one physical profile and keeps prior jobs usable", async () => {
  const store = new MemoryStore({
    version: 2,
    revision: 0,
    jobs: [],
    parents: [],
    deliveries: [],
    checkpoints: [],
    tombstones: [],
  })
  const first = await JobBoard.open({ store })
  const job = task2Launch(first)
  assert.equal(job.profileId, undefined)

  const adopted = await first.adoptLegacyJobs({ profileId: "profile-a" })
  assert.deepEqual(adopted, [job.id])
  assert.equal(first.get(job.id).profileId, "profile-a")
  assert.deepEqual(await first.adoptLegacyJobs({ profileId: "profile-a" }), [])
  assert.equal(first.get(job.id).result, undefined, "adoption never invents artifacts")

  // Reopening with a profile id does not silently re-adopt: adoption is an
  // explicit trusted operation, and unadopted jobs stay scoped-invisible.
  const unadoptedStore = new MemoryStore(store.snapshot)
  unadoptedStore.snapshot.jobs[0].profileId = undefined
  const unadopted = await JobBoard.open({ store: unadoptedStore, profileId: "profile-a" })
  assert.equal(unadopted.get(job.id).profileId, undefined)
  assert.equal(unadopted.get(job.id).parentSessionId, "parent-1")

  // Adopted legacy jobs support the normal terminal and cancellation paths.
  const { createInvocationContext } = await import("../src/authorization.js")
  const invocation = createInvocationContext({
    principal: { host: "host-a", profileId: "profile-a", sessionId: "parent-1", kind: "local" },
    scope: { host: "host-a", profileId: "profile-a", parentSessionId: "parent-1" },
  })
  const { isJobAuthorized } = await import("../src/authorization.js")
  assert.equal(isJobAuthorized(first.get(job.id), invocation), true)
  assert.equal(first.requestCancellation(job.id).executionState, "cancelling")
  assert.equal(first.markTerminal(job.id, { state: "cancelled" }).executionState, "cancelled")
})

test("prune tombstones keep artifact IDs across restart and validate as identifiers", async () => {
  const { createTrustedResultWriter } = await import("../src/authorization.js")
  const { board, store } = await task2Board()
  const job = task2Launch(board)
  const writer = createTrustedResultWriter({ host: "host-a", profileId: "profile-a" })
  await board.recordResult(job.id, { summary: "done", artifacts: [task2Artifact()] }, { writer })
  board.markTerminal(job.id, { state: "completed" })
  board.markInjected([job.id])
  board.acknowledgeInjected("parent-1")

  const removed = await board.prune({ maxAcknowledged: 0 })
  assert.deepEqual(
    removed.map((entry) => entry.id),
    [job.id]
  )
  assert.deepEqual(store.snapshot.tombstones[0].artifactIds, ["e".repeat(64)])

  const restarted = await JobBoard.open({ store, profileId: "profile-a" })
  assert.deepEqual(restarted.snapshot().tombstones[0].artifactIds, ["e".repeat(64)])
  const invalid = restarted.snapshot()
  invalid.tombstones[0].artifactIds = ["e".repeat(64), "e".repeat(64)]
  assert.throws(() => schema.validateJobSnapshot(invalid), /duplicate identifier/)
  invalid.tombstones[0].artifactIds = ["not-a-hash"]
  assert.throws(() => schema.validateJobSnapshot(invalid), /lowercase SHA-256/)
})

test("legacy prune returns synchronously before its queued persistence settles", async () => {
  let releaseSave
  const saveGate = new Promise((resolve) => {
    releaseSave = resolve
  })
  let saveStarted = false
  const store = {
    snapshot: null,
    async load() {
      return {
        version: 2,
        revision: 1,
        jobs: [
          createJob("job-1", {
            executionState: "completed",
            notificationState: "acknowledged",
            terminalAt: 200,
            updatedAt: 200,
            semanticRevision: 0,
          }),
        ],
        parents: [
          {
            parentSessionId: "parent-1",
            mode: "legacy",
            nextSemanticRevision: 1,
            checkpointSequence: 0,
          },
        ],
        deliveries: [],
        checkpoints: [],
        tombstones: [],
      }
    },
    save(snapshot) {
      saveStarted = true
      this.snapshot = snapshot
      return saveGate
    },
    async flush() {
      await saveGate
    },
    async close() {},
  }
  const board = await JobBoard.open({ store, clock: () => 5_000 })

  const removed = board.prune({ maxAcknowledged: 0 })
  assert.equal(removed instanceof Promise, false)
  assert.equal(typeof removed.then, "undefined")
  assert.deepEqual(
    removed.map((job) => job.id),
    ["job-1"]
  )
  assert.equal(board.get("job-1"), undefined, "the removal is installed before return")
  assert.equal(saveStarted, true, "persistence was handed to the serialized store tail")
  assert.ok(store.snapshot.tombstones.some((tombstone) => tombstone.jobId === "job-1"))
  releaseSave()
  await board.flush()
  await board.close()
})
