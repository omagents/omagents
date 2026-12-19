import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  canonicalJson,
  JobBoard,
  JsonJobStore,
  parseEventSegment,
  renderEventSegment,
} from "@omagents/core"
import { createDurableV2Controller } from "../packages/opencode/src/durable-v2/controller.js"
import { hashRequestMessage } from "../packages/opencode/src/durable-v2/request-proof.js"

const PARENT = "parent-1"
const OTHER_PARENT = "parent-2"
const EVENT_PREFIX = "OMAGENTS_DURABLE_EVENT_V1\n"
const VALID_TRIGGERS = [
  "setup",
  "semantic-commit",
  "human-message",
  "compaction",
  "revert",
  "segment-ack",
  "capacity-context-change",
]
const NON_TRIGGERS = [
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
const PROOF = { hashAlgorithm: "sha256", requestHash: "a".repeat(64) }

function clone(value) {
  return structuredClone(value)
}

function attemptId(number) {
  return String(number).padStart(36, "0")
}

function ids() {
  let next = 0
  return () => attemptId(++next)
}

function makeJob(id = "job-1", parentSessionId = PARENT, overrides = {}) {
  const number = Number(id.match(/\d+$/)?.[0] ?? 1)
  return {
    id,
    host: "host-a",
    hostTaskId: `host-task-${id}`,
    parentSessionId,
    childName: `child-${id}`,
    alias: `exp-${id}`,
    agent: "explore",
    description: `Complete ${id}`,
    executionState: "running",
    launchedAt: 1_000 + number,
    updatedAt: 1_000 + number,
    revision: number,
    ...overrides,
  }
}

function completedJob(id = "job-1", parentSessionId = PARENT, overrides = {}) {
  return makeJob(id, parentSessionId, {
    executionState: "completed",
    notificationState: "pending",
    resultSummary: `complete ${id}`,
    terminalAt: 2_000,
    updatedAt: 2_000,
    ...overrides,
  })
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

function createHost(onSynthetic) {
  const calls = []
  const context = { modelRef: "model-a", compactionEpoch: "epoch-a" }
  const host = {
    hostVersion: "host-a",
    capabilities: {
      successfulPrimaryHash: "opencode-request-message-sha256-v1",
      typedCapacityErrors: true,
    },
    getModelRef: () => context.modelRef,
    getCompactionEpoch: () => context.compactionEpoch,
    synthetic: async (input) => {
      calls.push(clone(input))
      if (onSynthetic) return onSynthetic(input, calls.length)
      return { messageId: `message-${calls.length}` }
    },
  }
  return { host, calls, context }
}

async function openBoard(filePath) {
  const store = new JsonJobStore({ filePath, clock: () => 8_000 })
  const board = await JobBoard.open({
    store,
    clock: () => 8_000,
    idGenerator: () => "generated-job",
  })
  return { board, store }
}

async function fixture(
  t,
  { jobs = [makeJob()], parentSessionId = PARENT, host: suppliedHost, storageDurable = true } = {}
) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-candidate-controller-"))
  const filePath = path.join(directory, "job-board.json")
  fs.writeFileSync(
    filePath,
    `${JSON.stringify({ version: 1, revision: 20, jobs }, null, 2)}\n`,
    "utf8"
  )
  const { board, store } = await openBoard(filePath)
  const fakeHost = suppliedHost ?? createHost()
  const diagnostics = []
  const controller = createDurableV2Controller({
    board,
    host: fakeHost.host,
    storageDurable,
    idGenerator: ids(),
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  })
  t.after(async () => {
    await controller.dispose()
    await board.close().catch(() => {})
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return {
    board,
    store,
    filePath,
    controller,
    host: fakeHost.host,
    calls: fakeHost.calls,
    context: fakeHost.context,
    diagnostics,
    parentSessionId,
  }
}

function eventFor(board, parentSessionId, eventId) {
  const event = board
    .listSemanticEvents(parentSessionId)
    .find((delivery) => delivery.eventId === eventId)
  assert.ok(event, `missing event ${eventId}`)
  return event
}

function currentIdentity(board, parentSessionId, eventId, segmentIndex = 0, overrides = {}) {
  const event = eventFor(board, parentSessionId, eventId)
  const segment = event.segments[segmentIndex]
  const attempt = segment.attempts.find((entry) => entry.attemptId === segment.currentAttemptId)
  assert.ok(attempt, `missing current attempt for ${eventId}/${segmentIndex}`)
  return {
    parentSessionId: event.parentSessionId,
    eventId: event.eventId,
    semanticRevision: event.semanticRevision,
    semanticHash: event.semanticHash,
    segmentIndex,
    segmentCount: segment.count,
    generation: event.generation,
    attemptId: attempt.attemptId,
    messageId: attempt.messageId ?? null,
    payloadHash: attempt.payloadHash,
    ...overrides,
  }
}

function withProof(identity) {
  return { ...identity, proof: clone(PROOF) }
}

function deliveredEvent(identity, text, overrides = {}) {
  return {
    type: "session.inbox.delivered",
    sessionID: identity.parentSessionId,
    message: {
      id: identity.messageId,
      role: "user",
      parts: [{ type: "text", text }],
    },
    ...overrides,
  }
}

function mutateEnvelope(text, changes) {
  const envelope = JSON.parse(text.slice(EVENT_PREFIX.length))
  Object.assign(envelope, changes)
  return `${EVENT_PREFIX}${canonicalJson(envelope)}`
}

async function acknowledge(board, parentSessionId, eventId, segmentIndex = 0) {
  return board.acknowledgeSegmentAttempt(
    withProof(currentIdentity(board, parentSessionId, eventId, segmentIndex))
  )
}

function capacityError(parentSessionId, context, hostVersion = "host-a") {
  return Object.assign(new Error("provider-like 413 detail must not be persisted"), {
    code: "SESSION_INPUT_TOO_LARGE",
    retryable: false,
    sessionID: parentSessionId,
    scope: "synthetic-admission",
    requestKind: "synthetic-admission",
    modelRef: context.modelRef,
    compactionEpoch: context.compactionEpoch,
    hostVersion,
  })
}

test("activation requires durable storage and the complete supported port before projection", async (t) => {
  for (const mode of ["storage", "host"]) {
    const fakeHost = createHost()
    if (mode === "host") fakeHost.host.capabilities.typedCapacityErrors = false
    const current = await fixture(t, {
      host: fakeHost,
      storageDurable: mode !== "storage",
    })
    await assert.rejects(
      current.controller.activate(PARENT),
      mode === "storage" ? /durable storage/i : /typed capacity/i
    )
    assert.equal(current.board.getParentProtocol(PARENT)?.mode, "legacy")
    assert.deepEqual(current.board.listSemanticEvents(PARENT), [])
    assert.equal(current.calls.length, 0)
    assert.equal(JSON.parse(fs.readFileSync(current.filePath, "utf8")).version, 1)
  }
})

test("activation projects current legacy state once and persists preparation before synthetic", async (t) => {
  const acknowledged = completedJob("job-3", PARENT, {
    notificationState: "acknowledged",
    launchedAt: 900,
  })
  const fakeHost = createHost()
  const current = await fixture(t, {
    jobs: [
      completedJob("job-2", PARENT, {
        notificationState: "injected",
        launchedAt: 1_100,
      }),
      makeJob("job-1", PARENT, { launchedAt: 1_000 }),
      acknowledged,
    ],
    host: fakeHost,
  })
  const syntheticObservations = []
  fakeHost.host.synthetic = async (input) => {
    fakeHost.calls.push(clone(input))
    const persisted = JSON.parse(fs.readFileSync(current.filePath, "utf8"))
    const delivered = persisted.deliveries.find(
      (delivery) => delivery.eventId === parseEventSegment(input.text).eventId
    )
    syntheticObservations.push({
      eventId: delivered.eventId,
      admission: delivered.segments[0].attempts[0].admission,
      attemptId: delivered.segments[0].currentAttemptId,
      envelopeAttemptId: parseEventSegment(input.text).attemptId,
    })
    return { messageId: `projected-message-${fakeHost.calls.length}` }
  }

  await current.controller.activate(PARENT)
  const events = current.board.listSemanticEvents(PARENT)
  assert.deepEqual(
    events.map((event) => [event.jobId, event.kind, event.semanticRevision]),
    [
      ["job-1", "launched", 1],
      ["job-2", "terminal", 2],
    ]
  )
  assert.equal(current.board.getParentProtocol(PARENT).mode, "candidate")
  assert.equal(current.board.get("job-3").notificationState, "acknowledged")
  assert.equal(current.board.get("job-3").outcomeRevision, undefined)
  assert.deepEqual(syntheticObservations, [
    {
      eventId: "job-1:1",
      admission: "prepared",
      attemptId: attemptId(1),
      envelopeAttemptId: attemptId(1),
    },
    {
      eventId: "job-2:2",
      admission: "prepared",
      attemptId: attemptId(2),
      envelopeAttemptId: attemptId(2),
    },
  ])
  const expectedFirstText = renderEventSegment({
    delivery: eventFor(current.board, PARENT, "job-1:1"),
    segmentIndex: 0,
    attemptId: attemptId(1),
    redeliveryOf: null,
  }).text
  assert.deepEqual(fakeHost.calls[0], { parentSessionId: PARENT, text: expectedFirstText })
  assert.equal(currentIdentity(current.board, PARENT, "job-1:1").messageId, "projected-message-1")

  const eventCount = events.length
  const highWater = current.board.getParentProtocol(PARENT).nextSemanticRevision
  await current.controller.activate(PARENT)
  assert.equal(current.board.listSemanticEvents(PARENT).length, eventCount)
  assert.equal(current.board.getParentProtocol(PARENT).nextSemanticRevision, highWater)
  assert.equal(fakeHost.calls.length, 2)
})

test("a blocked parent neither reverses its admissions nor blocks another parent", async (t) => {
  const blocked = deferred()
  let firstParentCalls = 0
  const fakeHost = createHost((input) => {
    if (input.parentSessionId === OTHER_PARENT) return { messageId: "other-message-1" }
    firstParentCalls += 1
    if (firstParentCalls === 1) return blocked.promise
    return { messageId: `first-message-${firstParentCalls}` }
  })
  const current = await fixture(t, {
    jobs: [makeJob("job-1"), makeJob("job-2"), makeJob("job-9", OTHER_PARENT)],
    host: fakeHost,
  })

  const firstActivation = current.controller.activate(PARENT)
  while (current.calls.length === 0) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(current.calls[0].parentSessionId, PARENT)
  assert.equal(parseEventSegment(current.calls[0].text).eventId, "job-1:1")

  await current.controller.activate(OTHER_PARENT)
  assert.equal(current.calls.length, 2)
  assert.equal(current.calls[1].parentSessionId, OTHER_PARENT)
  assert.equal(currentIdentity(current.board, OTHER_PARENT, "job-9:1").messageId, "other-message-1")
  const persisted = JSON.parse(fs.readFileSync(current.filePath, "utf8"))
  const persistedOther = persisted.deliveries.find((event) => event.eventId === "job-9:1")
  assert.equal(persistedOther.segments[0].attempts[0].admission, "admitted")
  assert.equal(persistedOther.segments[0].attempts[0].messageId, "other-message-1")
  assert.equal(firstParentCalls, 1, "the blocked parent remains at its first admission")
  assert.equal(eventFor(current.board, PARENT, "job-2:2").segments[0].attempts.length, 0)

  blocked.resolve({ messageId: "first-message-1" })
  await firstActivation
  const firstParentTexts = current.calls
    .filter((call) => call.parentSessionId === PARENT)
    .map((call) => parseEventSegment(call.text).eventId)
  assert.deepEqual(firstParentTexts, ["job-1:1", "job-2:2"])
  assert.deepEqual(
    current.board
      .listSemanticEvents(PARENT)
      .map((event) => event.segments[0].attempts[0].messageId),
    ["first-message-1", "first-message-2"]
  )
  assert.equal(currentIdentity(current.board, OTHER_PARENT, "job-9:1").messageId, "other-message-1")
})

test("admitted, failed, and unknown outcomes persist distinct recovery state without retry loops", async (t) => {
  const admitted = await fixture(t)
  await admitted.controller.activate(PARENT)
  const admittedAttempt = eventFor(admitted.board, PARENT, "job-1:1").segments[0].attempts[0]
  assert.equal(admittedAttempt.admission, "admitted")
  assert.equal(admittedAttempt.messageId, "message-1")
  assert.equal(admittedAttempt.payloadHash.length, 64)

  const failedHost = createHost(() => {
    throw Object.assign(new Error("HTTP 413 provider text"), { status: 413 })
  })
  const failed = await fixture(t, { host: failedHost })
  await failed.controller.activate(PARENT)
  let segment = eventFor(failed.board, PARENT, "job-1:1").segments[0]
  assert.equal(segment.attempts[0].admission, "failed")
  assert.equal(segment.retryBarrier.kind, "ordinary-failure")
  assert.equal(
    failed.board.diagnostics.some((entry) => entry.code === "ERR_EVENT_CAPACITY"),
    false
  )
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(failedHost.calls.length, 1, "failure never schedules an automatic retry")

  const unknownHost = createHost(() => ({}))
  const unknown = await fixture(t, { host: unknownHost })
  await unknown.controller.activate(PARENT)
  segment = eventFor(unknown.board, PARENT, "job-1:1").segments[0]
  assert.equal(segment.attempts[0].admission, "unknown")
  assert.equal(segment.attempts[0].messageId, undefined)
  assert.equal(segment.retryBarrier, undefined)
  const staleText = unknownHost.calls[0].text
  assert.equal(
    await unknown.controller.handleInboxDelivered(
      deliveredEvent(
        { ...currentIdentity(unknown.board, PARENT, "job-1:1"), messageId: "uncertain" },
        staleText
      )
    ),
    true,
    "the exact current envelope can resolve an unknown admission"
  )
})

test("a throwing fulfilled messageId accessor persists unknown and a later trigger recovers", async (t) => {
  let reads = 0
  const malformed = Object.defineProperty({}, "messageId", {
    get() {
      reads += 1
      throw new Error("malformed fulfilled accessor")
    },
  })
  const fakeHost = createHost((input, count) =>
    count === 1 ? malformed : { messageId: `recovered-after-malformed-${count}` }
  )
  const current = await fixture(t, { host: fakeHost })

  await current.controller.activate(PARENT)
  assert.equal(reads, 1)
  const failed = eventFor(current.board, PARENT, "job-1:1").segments[0]
  assert.equal(failed.attempts[0].admission, "unknown")
  assert.equal(failed.retryBarrier, undefined)
  const unknownAttemptId = failed.currentAttemptId

  await current.controller.trigger(PARENT, "human-message")
  const recovered = eventFor(current.board, PARENT, "job-1:1").segments[0]
  assert.equal(fakeHost.calls.length, 2)
  assert.notEqual(recovered.currentAttemptId, unknownAttemptId)
  assert.equal(recovered.attempts.length, 1)
  assert.equal(recovered.attempts[0].admission, "admitted")
  assert.equal(recovered.attempts[0].messageId, "recovered-after-malformed-2")
})

test("a usable fulfilled messageId is read once and its immutable snapshot drives bookkeeping", async (t) => {
  let reads = 0
  const changing = Object.defineProperty({}, "messageId", {
    get() {
      reads += 1
      if (reads > 1) throw new Error("messageId changed after its snapshot")
      return "immutable-snapshot-message"
    },
  })
  const fakeHost = createHost((input, count) =>
    count === 1 ? changing : { messageId: `unexpected-${count}` }
  )
  const current = await fixture(t, { host: fakeHost })

  await current.controller.activate(PARENT)
  assert.equal(reads, 1)
  const identity = currentIdentity(current.board, PARENT, "job-1:1")
  assert.equal(identity.messageId, "immutable-snapshot-message")
  await current.controller.trigger(PARENT, "human-message")
  assert.equal(fakeHost.calls.length, 1, "the admitted attempt stays unresolved locally")
  assert.equal(
    await current.controller.handleInboxDelivered(deliveredEvent(identity, fakeHost.calls[0].text)),
    true
  )
  await current.controller.trigger(PARENT, "segment-ack")
  assert.equal(fakeHost.calls.length, 1)
})

test("only fully correlated typed capacity errors install a persistent capacity barrier", async (t) => {
  const fakeHost = createHost()
  const current = await fixture(t, { host: fakeHost })
  fakeHost.host.synthetic = async (input) => {
    fakeHost.calls.push(clone(input))
    if (fakeHost.calls.length === 1) throw capacityError(PARENT, fakeHost.context)
    return { messageId: `capacity-message-${fakeHost.calls.length}` }
  }

  await current.controller.activate(PARENT)
  let segment = eventFor(current.board, PARENT, "job-1:1").segments[0]
  assert.equal(segment.retryBarrier.kind, "capacity")
  assert.equal(segment.retryBarrier.modelRef, "model-a")
  assert.equal(segment.retryBarrier.hostVersion, "host-a")
  assert.equal(segment.retryBarrier.compactionEpoch, "epoch-a")
  assert.equal(
    current.board.diagnostics.filter((entry) => entry.code === "ERR_EVENT_CAPACITY").length,
    1
  )
  const persisted = clone(current.board.snapshot())
  for (const trigger of VALID_TRIGGERS) {
    await current.controller.trigger(PARENT, trigger)
  }
  assert.equal(fakeHost.calls.length, 1)
  assert.deepEqual(current.board.snapshot(), persisted)
  assert.equal(JSON.stringify(current.board.diagnostics).includes("provider-like 413"), false)

  fakeHost.context.modelRef = "model-b"
  await current.controller.trigger(PARENT, "capacity-context-change")
  assert.equal(fakeHost.calls.length, 2)
  assert.equal(eventFor(current.board, PARENT, "job-1:1").segments[0].retryBarrier, undefined)
})

test("delivered correlation rejects every changed identity, lookalike, replacement, and revert", async (t) => {
  const current = await fixture(t)
  await current.controller.activate(PARENT)
  const identity = currentIdentity(current.board, PARENT, "job-1:1")
  const text = current.calls[0].text
  const before = clone(current.board.snapshot())

  const mismatches = [
    ["parent", { parentSessionId: OTHER_PARENT }],
    ["event", { eventId: "job-1:99" }],
    ["revision", { semanticRevision: 99 }],
    ["segment", { segmentIndex: 1 }],
    ["count", { segmentCount: 2 }],
    ["generation", { generation: 1 }],
    ["semantic hash", { semanticHash: "0".repeat(64), completePayloadHash: "0".repeat(64) }],
    ["attempt", { attemptId: attemptId(99) }],
  ]
  for (const [name, changes] of mismatches) {
    const changedText = mutateEnvelope(text, changes)
    const changedIdentity = { ...identity, ...changes, messageId: identity.messageId }
    assert.equal(
      await current.controller.handleInboxDelivered(deliveredEvent(changedIdentity, changedText)),
      false,
      name
    )
    assert.deepEqual(current.board.snapshot(), before, name)
  }
  assert.equal(
    await current.controller.handleInboxDelivered(
      deliveredEvent(identity, text, { sessionID: OTHER_PARENT })
    ),
    false,
    "outer parent"
  )
  assert.equal(
    await current.controller.handleInboxDelivered(
      deliveredEvent({ ...identity, messageId: "wrong-message" }, text)
    ),
    false,
    "message"
  )
  assert.equal(
    await current.controller.handleInboxDelivered(
      deliveredEvent(
        identity,
        mutateEnvelope(text, { data: `${JSON.parse(text.slice(EVENT_PREFIX.length)).data} ` })
      )
    ),
    false,
    "rendered payload"
  )
  for (const lookalike of [
    '<subagent sessionID="child" state="completed">complete</subagent>',
    "OMAGENTS_DURABLE_EVENT_V1\nnot json",
    text.slice(1),
    `${text}\n`,
  ]) {
    assert.equal(
      await current.controller.handleInboxDelivered(deliveredEvent(identity, lookalike)),
      false
    )
  }
  assert.deepEqual(current.board.snapshot(), before)

  assert.equal(await current.controller.handleInboxDelivered(deliveredEvent(identity, text)), true)
  const injected = clone(current.board.snapshot())
  assert.equal(await current.controller.handleInboxDelivered(deliveredEvent(identity, text)), true)
  assert.deepEqual(current.board.snapshot(), injected, "duplicate delivery performs no write")
  assert.equal(await acknowledge(current.board, PARENT, identity.eventId), true)
  const acknowledged = clone(current.board.snapshot())
  assert.equal(await current.controller.handleInboxDelivered(deliveredEvent(identity, text)), false)
  assert.deepEqual(
    current.board.snapshot(),
    acknowledged,
    "late delivery cannot regress acknowledgement"
  )

  const replacedFixture = await fixture(t, { jobs: [makeJob("job-4")] })
  await replacedFixture.controller.activate(PARENT)
  const oldIdentity = currentIdentity(replacedFixture.board, PARENT, "job-4:1")
  const oldText = replacedFixture.calls[0].text
  const replacement = await replacedFixture.board.prepareAttempt({
    parentSessionId: PARENT,
    eventId: oldIdentity.eventId,
    segmentIndex: 0,
    attemptId: attemptId(80),
    redeliveryOf: oldIdentity.attemptId,
  })
  assert.ok(replacement)
  assert.equal(
    await replacedFixture.controller.handleInboxDelivered(deliveredEvent(oldIdentity, oldText)),
    false,
    "replaced attempt"
  )

  const revertedFixture = await fixture(t, { jobs: [makeJob("job-5")] })
  await revertedFixture.controller.activate(PARENT)
  const compactedIdentity = currentIdentity(revertedFixture.board, PARENT, "job-5:1")
  const compactedText = revertedFixture.calls[0].text
  await revertedFixture.board.reopenForRevert({
    parentSessionId: PARENT,
    eventIds: [compactedIdentity.eventId],
  })
  assert.equal(
    await revertedFixture.controller.handleInboxDelivered(
      deliveredEvent(compactedIdentity, compactedText)
    ),
    false,
    "compacted/reverted attempt"
  )
})

test("delivered before admission persistence accepts only the exact current full envelope", async (t) => {
  const current = await fixture(t)
  const admissionStarted = deferred()
  const releaseAdmission = deferred()
  const originalRecord = current.board.recordAdmission.bind(current.board)
  let intercepted = false
  current.board.recordAdmission = async (input) => {
    if (!intercepted) {
      intercepted = true
      admissionStarted.resolve()
      await releaseAdmission.promise
    }
    return originalRecord(input)
  }

  const activation = current.controller.activate(PARENT)
  await admissionStarted.promise
  const prepared = currentIdentity(current.board, PARENT, "job-1:1", 0, {
    messageId: "message-1",
  })
  const text = current.calls[0].text
  assert.equal(prepared.messageId, "message-1")
  assert.equal(
    eventFor(current.board, PARENT, "job-1:1").segments[0].attempts[0].messageId,
    undefined
  )

  const wrongAttemptText = mutateEnvelope(text, { attemptId: attemptId(99) })
  assert.equal(
    await current.controller.handleInboxDelivered(
      deliveredEvent({ ...prepared, attemptId: attemptId(99) }, wrongAttemptText)
    ),
    false
  )
  assert.equal(
    await current.controller.handleInboxDelivered(deliveredEvent(prepared, text)),
    true,
    "before a message ID is durable, the exact envelope establishes the delivered message ID"
  )
  releaseAdmission.resolve()
  await activation
  const segment = eventFor(current.board, PARENT, "job-1:1").segments[0]
  assert.equal(segment.state, "injected")
  assert.equal(segment.attempts[0].messageId, "message-1")
  assert.equal(segment.attempts[0].admission, "admitted")
})

function pauseAdmissionSettlement(current, status, ordering) {
  const reached = deferred()
  const release = deferred()
  const originalRecord = current.board.recordAdmission.bind(current.board)
  let intercepted = false
  current.board.recordAdmission = async (input) => {
    if (intercepted || input.outcome.status !== status) return originalRecord(input)
    intercepted = true
    if (ordering === "before") {
      reached.resolve()
      await release.promise
      return originalRecord(input)
    }
    const result = await originalRecord(input)
    reached.resolve()
    await release.promise
    return result
  }
  return { reached, release }
}

async function assertDeliveryWinsLateSettlement(current, activation, settlement, messageId) {
  await settlement.reached.promise
  const identity = currentIdentity(current.board, PARENT, "job-1:1", 0, { messageId })
  assert.equal(
    await current.controller.handleInboxDelivered(deliveredEvent(identity, current.calls[0].text)),
    true
  )
  const attemptId = identity.attemptId
  settlement.release.resolve()
  await activation

  for (const trigger of [
    "setup",
    "semantic-commit",
    "human-message",
    "segment-ack",
    "capacity-context-change",
  ]) {
    await current.controller.trigger(PARENT, trigger)
    const segment = eventFor(current.board, PARENT, "job-1:1").segments[0]
    assert.equal(current.calls.length, 1, `${trigger} must not replace accepted delivery`)
    assert.equal(segment.currentAttemptId, attemptId, trigger)
    assert.equal(segment.state, "injected", trigger)
    assert.equal(segment.retryBarrier, undefined, trigger)
    assert.equal(segment.attempts[0].messageId, messageId, trigger)
  }
}

for (const ordering of ["before", "after"]) {
  test(`accepted delivery survives unknown admission settlement ${ordering} recordAdmission`, async (t) => {
    const fakeHost = createHost((input, count) =>
      count === 1 ? {} : { messageId: `unexpected-redelivery-${count}` }
    )
    const current = await fixture(t, { host: fakeHost })
    const settlement = pauseAdmissionSettlement(current, "unknown", ordering)
    const activation = current.controller.activate(PARENT)
    await assertDeliveryWinsLateSettlement(
      current,
      activation,
      settlement,
      `delivered-unknown-${ordering}`
    )
  })
}

for (const outcome of ["ordinary", "capacity"]) {
  test(`accepted delivery wins before late ${outcome} rejection settlement`, async (t) => {
    const fakeHost = createHost((input, count) => {
      if (count > 1) return { messageId: `unexpected-redelivery-${count}` }
      if (outcome === "capacity") throw capacityError(PARENT, fakeHost.context)
      throw new Error("definitely rejected after delivery")
    })
    const current = await fixture(t, { host: fakeHost })
    let capacityBlocks = 0
    const originalBlock = current.board.blockCurrentAttempt.bind(current.board)
    current.board.blockCurrentAttempt = async (...args) => {
      capacityBlocks += 1
      return originalBlock(...args)
    }
    const settlement = pauseAdmissionSettlement(current, "failed", "before")
    const activation = current.controller.activate(PARENT)
    await assertDeliveryWinsLateSettlement(
      current,
      activation,
      settlement,
      `delivered-before-${outcome}-failure`
    )
    assert.equal(capacityBlocks, 0, "delivery must suppress every stale capacity action")
    assert.equal(
      current.diagnostics.some((entry) => entry.code === "ERR_CANDIDATE_ADMISSION"),
      false,
      "delivery must suppress stale ordinary-failure reporting"
    )
    assert.equal(
      current.board.diagnostics.some((entry) => entry.code === "ERR_EVENT_CAPACITY"),
      false
    )
  })

  test(`delivery after durable ${outcome} rejection stays failed and recovers on a later trigger`, async (t) => {
    const fakeHost = createHost((input, count) => {
      if (count > 1) return { messageId: `recovered-${outcome}-${count}` }
      if (outcome === "capacity") throw capacityError(PARENT, fakeHost.context)
      throw new Error("definitely rejected before delivery")
    })
    const current = await fixture(t, { host: fakeHost })
    const settlement = pauseAdmissionSettlement(current, "failed", "after")
    const activation = current.controller.activate(PARENT)
    await settlement.reached.promise
    const identity = currentIdentity(current.board, PARENT, "job-1:1", 0, {
      messageId: `too-late-${outcome}`,
    })
    assert.equal(
      await current.controller.handleInboxDelivered(
        deliveredEvent(identity, current.calls[0].text)
      ),
      false
    )
    settlement.release.resolve()
    await activation
    assert.equal(eventFor(current.board, PARENT, "job-1:1").segments[0].state, "pending")

    if (outcome === "capacity") {
      fakeHost.context.modelRef = "model-b"
      await current.controller.trigger(PARENT, "capacity-context-change")
    } else {
      await current.controller.trigger(PARENT, "human-message")
    }
    const segment = eventFor(current.board, PARENT, "job-1:1").segments[0]
    assert.equal(current.calls.length, 2)
    assert.notEqual(segment.currentAttemptId, identity.attemptId)
    assert.equal(segment.attempts[0].admission, "admitted")
    assert.equal(segment.retryBarrier, undefined)
  })
}

test("multi-segment admission waits for exact preceding acknowledgement and skips terminal work", async (t) => {
  const large = completedJob("job-1", PARENT, { resultSummary: "λ".repeat(40_000) })
  const current = await fixture(t, { jobs: [large] })
  await current.board.activateCandidateParent(PARENT)
  await current.controller.activate(PARENT)
  const event = eventFor(current.board, PARENT, "job-1:1")
  assert.equal(event.segments.length, 3)
  assert.equal(current.calls.length, 1)
  assert.equal(parseEventSegment(current.calls[0].text).segmentIndex, 0)

  await current.controller.trigger(PARENT, "human-message")
  assert.equal(current.calls.length, 1, "an unresolved current segment is not replaced")
  const firstIdentity = currentIdentity(current.board, PARENT, event.eventId)
  assert.equal(
    await current.controller.handleInboxDelivered(
      deliveredEvent(firstIdentity, current.calls[0].text)
    ),
    true
  )
  assert.equal(eventFor(current.board, PARENT, event.eventId).state, "pending")
  await current.controller.trigger(PARENT, "segment-ack")
  assert.equal(current.calls.length, 1, "delivery alone cannot admit the next segment")

  assert.equal(await acknowledge(current.board, PARENT, event.eventId), true)
  await current.controller.trigger(PARENT, "segment-ack")
  assert.equal(current.calls.length, 2)
  assert.equal(parseEventSegment(current.calls[1].text).segmentIndex, 1)
  assert.equal(eventFor(current.board, PARENT, event.eventId).segments[0].attempts.length, 1)

  const secondIdentity = currentIdentity(current.board, PARENT, event.eventId, 1)
  assert.equal(
    await current.controller.handleInboxDelivered(
      deliveredEvent(secondIdentity, current.calls[1].text)
    ),
    true
  )
  assert.equal(await acknowledge(current.board, PARENT, event.eventId, 1), true)
  await current.controller.trigger(PARENT, "segment-ack")
  assert.equal(current.calls.length, 3)
  assert.equal(parseEventSegment(current.calls[2].text).segmentIndex, 2)
  const thirdIdentity = currentIdentity(current.board, PARENT, event.eventId, 2)
  assert.equal(
    await current.controller.handleInboxDelivered(
      deliveredEvent(thirdIdentity, current.calls[2].text)
    ),
    true
  )
  assert.equal(await acknowledge(current.board, PARENT, event.eventId, 2), true)
  const acknowledged = clone(current.board.snapshot())
  for (const trigger of VALID_TRIGGERS) await current.controller.trigger(PARENT, trigger)
  assert.equal(current.calls.length, 3)
  assert.deepEqual(current.board.snapshot(), acknowledged)
})

test("superseded, acknowledged, and capacity-blocked work is never admitted", async (t) => {
  const current = await fixture(t, {
    jobs: [makeJob("job-1"), makeJob("job-2"), makeJob("job-3")],
  })
  await current.board.activateCandidateParent(PARENT)
  const [launch, second, third] = current.board.listSemanticEvents(PARENT)

  const terminal = (
    await current.board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: launch.jobId,
      state: "completed",
      resultSummary: "complete",
    })
  ).event
  for (const event of [terminal, second]) {
    const prepared = await current.board.prepareAttempt({
      parentSessionId: PARENT,
      eventId: event.eventId,
      segmentIndex: 0,
      attemptId: attemptId(event.semanticRevision),
    })
    assert.ok(prepared)
    await current.board.recordAdmission({
      parentSessionId: PARENT,
      eventId: event.eventId,
      segmentIndex: 0,
      attemptId: attemptId(event.semanticRevision),
      outcome: { status: "admitted", messageId: `message-${event.semanticRevision}` },
    })
    const identity = currentIdentity(current.board, PARENT, event.eventId)
    assert.equal(await current.board.markSegmentDelivered(identity), true)
    assert.equal(await current.board.acknowledgeSegmentAttempt(withProof(identity)), true)
  }
  assert.equal(
    eventFor(current.board, PARENT, launch.eventId).supersededByEventId,
    terminal.eventId
  )

  await current.board.prepareAttempt({
    parentSessionId: PARENT,
    eventId: third.eventId,
    segmentIndex: 0,
    attemptId: attemptId(10),
  })
  await current.board.recordAdmission({
    parentSessionId: PARENT,
    eventId: third.eventId,
    segmentIndex: 0,
    attemptId: attemptId(10),
    outcome: { status: "failed" },
  })
  await current.board.blockCurrentAttempt(currentIdentity(current.board, PARENT, third.eventId), {
    kind: "capacity",
    modelRef: "model-a",
    hostVersion: "host-a",
    compactionEpoch: "epoch-a",
  })

  await current.controller.activate(PARENT)
  assert.equal(current.calls.length, 0)
})

test("only the seven valid triggers recover ordinary failure and none retries automatically", async (t) => {
  for (let index = 0; index < VALID_TRIGGERS.length; index += 1) {
    const fakeHost = createHost(() => {
      if (fakeHost.calls.length === 1) throw new Error("definitely not admitted")
      return { messageId: `recovered-${fakeHost.calls.length}` }
    })
    const current = await fixture(t, { jobs: [makeJob(`job-${index + 1}`)], host: fakeHost })
    await current.controller.activate(PARENT)
    assert.equal(fakeHost.calls.length, 1)
    const failed = clone(current.board.snapshot())

    for (const trigger of NON_TRIGGERS) {
      await current.controller.trigger(PARENT, trigger)
      assert.equal(fakeHost.calls.length, 1, trigger)
      assert.deepEqual(current.board.snapshot(), failed, trigger)
    }
    if (index === 0) {
      for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve))
      assert.equal(fakeHost.calls.length, 1, "no timer retry")
    }

    const trigger = VALID_TRIGGERS[index]
    if (trigger === "revert") {
      await current.board.reopenForRevert({
        parentSessionId: PARENT,
        eventIds: [`job-${index + 1}:1`],
      })
    }
    await current.controller.trigger(PARENT, trigger)
    assert.equal(fakeHost.calls.length, 2, trigger)
    const segment = current.board.listSemanticEvents(PARENT)[0].segments[0]
    assert.equal(segment.attempts.length, 1)
    assert.equal(segment.attempts[0].admission, "admitted")
    assert.equal(segment.retryBarrier, undefined)
  }
})

test("concurrent triggers coalesce into one follow-up pass and one attempt per eligible segment", async (t) => {
  const blocked = deferred()
  const fakeHost = createHost((input, count) => {
    if (count === 1) return blocked.promise
    return { messageId: `coalesced-message-${count}` }
  })
  const current = await fixture(t, { host: fakeHost })
  const passTriggers = []
  const originalBegin = current.board.beginRecoveryPass.bind(current.board)
  current.board.beginRecoveryPass = async (parentSessionId, options) => {
    passTriggers.push(options.trigger)
    return originalBegin(parentSessionId, options)
  }

  const activation = current.controller.activate(PARENT)
  while (fakeHost.calls.length === 0) await new Promise((resolve) => setImmediate(resolve))
  const terminal = (
    await current.board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: "job-1",
      state: "completed",
      resultSummary: "complete during blocked admission",
    })
  ).event
  assert.ok(terminal)
  const triggers = []
  for (let repeat = 0; repeat < 3; repeat += 1) {
    for (const trigger of [...VALID_TRIGGERS, ...NON_TRIGGERS]) {
      triggers.push(current.controller.trigger(PARENT, trigger))
    }
  }
  blocked.resolve({ messageId: "coalesced-message-1" })
  await Promise.all([activation, ...triggers])

  assert.deepEqual(
    passTriggers,
    ["setup", ...VALID_TRIGGERS],
    "one aggregate follow-up forwards each coalesced reason to Core exactly once"
  )
  assert.equal(fakeHost.calls.length, 3)
  assert.deepEqual(
    fakeHost.calls.map((call) => parseEventSegment(call.text).eventId),
    ["job-1:1", "job-1:1", terminal.eventId],
    "compaction/revert cause one replacement in the aggregate pass, not one per reason"
  )
  assert.notEqual(
    parseEventSegment(fakeHost.calls[0].text).attemptId,
    parseEventSegment(fakeHost.calls[1].text).attemptId
  )
  const attempts = current.board
    .listSemanticEvents(PARENT)
    .flatMap((event) => event.segments.flatMap((segment) => segment.attempts))
  assert.equal(attempts.length, 2)
  assert.equal(new Set(attempts.map((attempt) => attempt.attemptId)).size, 2)
})

for (const reasons of [
  ["human-message", "capacity-context-change"],
  ["capacity-context-change", "human-message"],
]) {
  test(`coalesced reasons preserve every Core effect: ${reasons.join(" then ")}`, async (t) => {
    const blocked = deferred()
    const fakeHost = createHost((input, count) =>
      count === 1 ? blocked.promise : { messageId: `sibling-recovery-${count}` }
    )
    const current = await fixture(t, {
      jobs: [makeJob("job-1"), makeJob("job-2")],
      host: fakeHost,
    })
    await current.board.activateCandidateParent(PARENT)
    const sibling = eventFor(current.board, PARENT, "job-2:2")
    assert.ok(
      await current.board.prepareAttempt({
        parentSessionId: PARENT,
        eventId: sibling.eventId,
        segmentIndex: 0,
        attemptId: attemptId(70),
      })
    )
    await current.board.recordAdmission({
      parentSessionId: PARENT,
      eventId: sibling.eventId,
      segmentIndex: 0,
      attemptId: attemptId(70),
      outcome: { status: "admitted", messageId: "sibling-original" },
    })
    await current.board.blockCurrentAttempt(
      currentIdentity(current.board, PARENT, sibling.eventId),
      {
        kind: "capacity",
        modelRef: "model-a",
        hostVersion: "host-a",
        compactionEpoch: "epoch-a",
      }
    )
    assert.equal(
      eventFor(current.board, PARENT, sibling.eventId).segments[0].retryBarrier.kind,
      "capacity"
    )

    const passTriggers = []
    const originalBegin = current.board.beginRecoveryPass.bind(current.board)
    current.board.beginRecoveryPass = async (parentSessionId, options) => {
      passTriggers.push(options.trigger)
      return originalBegin(parentSessionId, options)
    }
    const activation = current.controller.activate(PARENT)
    while (current.calls.length === 0) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(parseEventSegment(current.calls[0].text).eventId, "job-1:1")
    assert.equal(current.calls.length, 1, "the capacity-barred sibling is not initially admitted")

    fakeHost.context.modelRef = "model-b"
    const triggers = reasons.map((reason) => current.controller.trigger(PARENT, reason))
    blocked.resolve({ messageId: "first-admitted" })
    await Promise.all([activation, ...triggers])

    assert.equal(current.calls.length, 2, "the aggregate follow-up admits the sibling once")
    assert.equal(parseEventSegment(current.calls[1].text).eventId, sibling.eventId)
    assert.deepEqual(passTriggers, ["setup", ...reasons])
    const recovered = eventFor(current.board, PARENT, sibling.eventId).segments[0]
    assert.equal(recovered.retryBarrier, undefined)
    assert.equal(recovered.attempts.length, 1)
    assert.equal(recovered.attempts[0].admission, "admitted")
    assert.equal(recovered.attempts[0].messageId, "sibling-recovery-2")
  })
}

test("dispose drains an admitted delivered Core write before returning", async (t) => {
  const current = await fixture(t)
  await current.controller.activate(PARENT)
  const identity = currentIdentity(current.board, PARENT, "job-1:1")
  const started = deferred()
  const release = deferred()
  let marks = 0
  const originalMark = current.board.markSegmentDelivered.bind(current.board)
  current.board.markSegmentDelivered = async (input) => {
    marks += 1
    started.resolve()
    await release.promise
    return originalMark(input)
  }

  const delivery = current.controller.handleInboxDelivered(
    deliveredEvent(identity, current.calls[0].text)
  )
  await started.promise
  let disposed = false
  let stateAtDispose
  const disposal = current.controller.dispose().then(() => {
    disposed = true
    stateAtDispose = eventFor(current.board, PARENT, "job-1:1").segments[0].state
  })
  try {
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(disposed, false, "dispose must wait for the admitted Core delivery")
  } finally {
    release.resolve()
    await Promise.allSettled([disposal, delivery])
  }
  await disposal
  assert.equal(await delivery, true)
  assert.equal(stateAtDispose, "injected")
  assert.equal(
    await current.controller.handleInboxDelivered(deliveredEvent(identity, current.calls[0].text)),
    false,
    "disposal prevents a new delivered write"
  )
  await current.controller.trigger(PARENT, "human-message")
  assert.equal(marks, 1)
  assert.equal(current.calls.length, 1)
})

test("dispose drains an admitted admission-result Core write before returning", async (t) => {
  const current = await fixture(t)
  const started = deferred()
  const release = deferred()
  const originalRecord = current.board.recordAdmission.bind(current.board)
  current.board.recordAdmission = async (input) => {
    started.resolve()
    await release.promise
    return originalRecord(input)
  }

  const activation = current.controller.activate(PARENT)
  await started.promise
  let disposed = false
  let admissionAtDispose
  const disposal = current.controller.dispose().then(() => {
    disposed = true
    admissionAtDispose = eventFor(current.board, PARENT, "job-1:1").segments[0].attempts[0]
      .admission
  })
  try {
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(disposed, false, "dispose must wait for the admitted result write")
  } finally {
    release.resolve()
    await Promise.allSettled([disposal, activation])
  }
  await disposal
  await activation
  assert.equal(admissionAtDispose, "admitted")
  assert.equal(current.calls.length, 1)
})

test("dispose safely observes rejection of an admitted delivered Core write", async (t) => {
  const current = await fixture(t)
  await current.controller.activate(PARENT)
  const identity = currentIdentity(current.board, PARENT, "job-1:1")
  const started = deferred()
  const release = deferred()
  current.board.markSegmentDelivered = async () => {
    started.resolve()
    await release.promise
    throw new Error("injected delivered-write failure")
  }

  const delivery = current.controller.handleInboxDelivered(
    deliveredEvent(identity, current.calls[0].text)
  )
  await started.promise
  let disposed = false
  const disposal = current.controller.dispose().then(() => {
    disposed = true
  })
  try {
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(disposed, false, "dispose must observe the rejected Core operation")
  } finally {
    release.resolve()
    await Promise.allSettled([disposal, delivery])
  }
  await disposal
  assert.equal(await delivery, false)
  assert.equal(eventFor(current.board, PARENT, "job-1:1").segments[0].state, "pending")
  assert.ok(current.diagnostics.some((entry) => entry.code === "ERR_CANDIDATE_DELIVERY"))
})

test("disposal during pending admission prevents all late host-completion writes", async (t) => {
  const blocked = deferred()
  const fakeHost = createHost(() => blocked.promise)
  const current = await fixture(t, { host: fakeHost })
  let admissions = 0
  const originalRecord = current.board.recordAdmission.bind(current.board)
  current.board.recordAdmission = async (...args) => {
    admissions += 1
    return originalRecord(...args)
  }

  const activation = current.controller.activate(PARENT)
  while (fakeHost.calls.length === 0) await new Promise((resolve) => setImmediate(resolve))
  const prepared = clone(current.board.snapshot())
  await current.controller.dispose()
  await current.board.close()
  blocked.resolve({ messageId: "late-after-dispose" })
  await activation

  assert.equal(admissions, 0)
  assert.deepEqual(JSON.parse(fs.readFileSync(current.filePath, "utf8")), prepared)
  assert.equal(await current.controller.trigger(PARENT, "human-message"), undefined)
  assert.equal(
    await current.controller.handleInboxDelivered(
      deliveredEvent(currentIdentityFromSnapshot(prepared), fakeHost.calls[0].text)
    ),
    false
  )
  assert.equal(fakeHost.calls.length, 1)
})

function currentIdentityFromSnapshot(snapshot) {
  const event = snapshot.deliveries[0]
  const segment = event.segments[0]
  return {
    parentSessionId: event.parentSessionId,
    eventId: event.eventId,
    semanticRevision: event.semanticRevision,
    semanticHash: event.semanticHash,
    segmentIndex: 0,
    segmentCount: segment.count,
    generation: event.generation,
    attemptId: segment.currentAttemptId,
    messageId: "late-after-dispose",
    payloadHash: segment.attempts[0].payloadHash,
  }
}

const REQUEST_HASH_ALGORITHM = "opencode-request-message-sha256-v1"

function primaryMessage(identity, text, overrides = {}) {
  return {
    id: identity.messageId,
    role: "user",
    parts: [{ type: "text", text }],
    ...overrides,
  }
}

function ordinaryPrimaryMessage(id = "ordinary-primary") {
  return { id, role: "user", parts: [{ type: "text", text: `primary ${id}` }] }
}

function successfulPrimaryIdle(parentSessionId, messages) {
  return {
    type: "experimental.idle",
    sessionID: parentSessionId,
    lastSuccessfulPrimary: {
      hashAlgorithm: REQUEST_HASH_ALGORITHM,
      messageIDs: messages.map((message) => message.id),
      messageHashes: Object.fromEntries(
        messages.map((message) => [message.id, hashRequestMessage(message)])
      ),
    },
  }
}

function syntheticCallFor(current, identity) {
  const call = current.calls.find((input) => {
    if (input.parentSessionId !== identity.parentSessionId) return false
    const envelope = parseEventSegment(input.text)
    return envelope?.attemptId === identity.attemptId
  })
  assert.ok(call, `missing synthetic call for ${identity.eventId}/${identity.segmentIndex}`)
  return call.text
}

async function injectCurrent(current, eventId = "job-1:1", segmentIndex = 0) {
  const identity = currentIdentity(current.board, PARENT, eventId, segmentIndex)
  const text = syntheticCallFor(current, identity)
  assert.equal(await current.controller.handleInboxDelivered(deliveredEvent(identity, text)), true)
  return { identity, text, message: primaryMessage(identity, text) }
}

async function restartController(t, current) {
  await current.controller.dispose()
  await current.board.close().catch(() => {})
  const { board, store } = await openBoard(current.filePath)
  const fakeHost = createHost((input, count) => ({
    messageId: `restart-${input.parentSessionId}-${count}`,
  }))
  const diagnostics = []
  const controller = createDurableV2Controller({
    board,
    host: fakeHost.host,
    storageDurable: true,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  })
  t.after(async () => {
    await controller.dispose()
    await board.close().catch(() => {})
  })
  return {
    ...current,
    board,
    store,
    controller,
    host: fakeHost.host,
    calls: fakeHost.calls,
    context: fakeHost.context,
    diagnostics,
  }
}

function primaryCapacityError(current, identity, overrides = {}) {
  return Object.assign(new Error("typed primary capacity"), {
    code: "SESSION_INPUT_TOO_LARGE",
    retryable: false,
    sessionID: PARENT,
    scope: "primary-request",
    requestKind: "primary",
    attemptMessageID: identity.messageId,
    modelRef: current.context.modelRef,
    compactionEpoch: current.context.compactionEpoch,
    ...overrides,
  })
}

test("exact primary context observation is memory-only and successful idle durably acknowledges", async (t) => {
  const current = await fixture(t)
  await current.controller.activate(PARENT)
  const { identity, message } = await injectCurrent(current)
  const before = clone(current.board.snapshot())

  current.controller.observeContext({
    parentSessionId: PARENT,
    requestKind: "primary",
    messages: [ordinaryPrimaryMessage(), message],
  })
  assert.deepEqual(current.board.snapshot(), before, "context assembly performs no Board write")

  assert.deepEqual(
    await current.controller.handleExperimentalIdle(successfulPrimaryIdle(PARENT, [message])),
    [`${identity.eventId}/${identity.segmentIndex}`]
  )
  assert.equal(eventFor(current.board, PARENT, identity.eventId).state, "acknowledged")
  const persisted = JSON.parse(fs.readFileSync(current.filePath, "utf8"))
  assert.equal(
    persisted.deliveries.find((event) => event.eventId === identity.eventId).state,
    "acknowledged",
    "the returned identity is already durable"
  )
})

test("wrong, missing, changed, non-primary, and replaced context messages create no ack candidate", async (t) => {
  const cases = [
    ["wrong parent", { parentSessionId: OTHER_PARENT }],
    ["compaction", { requestKind: "compaction" }],
    ["title", { requestKind: "title" }],
    ["generate", { requestKind: "generate" }],
    ["control-only", { requestKind: "control-only" }],
    ["changed segment text", { changeText: (text) => `${text}\n` }],
    ["malformed envelope", { changeText: () => `${EVENT_PREFIX}not json` }],
    ["missing message", { omit: true }],
    ["replaced attempt", { replace: true }],
  ]

  for (const [name, options] of cases) {
    const current = await fixture(t)
    await current.controller.activate(PARENT)
    const { identity, text, message } = await injectCurrent(current)
    const observedMessage = options.changeText
      ? primaryMessage(identity, options.changeText(text))
      : message
    if (options.replace) {
      assert.ok(
        await current.board.prepareAttempt({
          parentSessionId: PARENT,
          eventId: identity.eventId,
          segmentIndex: 0,
          attemptId: attemptId(90),
          redeliveryOf: identity.attemptId,
        })
      )
    }

    current.controller.observeContext({
      parentSessionId: options.parentSessionId ?? PARENT,
      requestKind: options.requestKind ?? "primary",
      messages: options.omit
        ? [ordinaryPrimaryMessage()]
        : [ordinaryPrimaryMessage(), observedMessage],
    })
    const before = clone(current.board.snapshot())
    assert.deepEqual(
      await current.controller.handleExperimentalIdle(
        successfulPrimaryIdle(PARENT, [observedMessage])
      ),
      [],
      name
    )
    assert.deepEqual(current.board.snapshot(), before, name)
  }
})

test("only durable injected sole-current attempts can acknowledge", async (t) => {
  const current = await fixture(t)
  await current.controller.activate(PARENT)
  const identity = currentIdentity(current.board, PARENT, "job-1:1")
  const text = syntheticCallFor(current, identity)
  const message = primaryMessage(identity, text)
  current.controller.observeContext({
    parentSessionId: PARENT,
    requestKind: "primary",
    messages: [message],
  })
  const admitted = clone(current.board.snapshot())
  assert.deepEqual(
    await current.controller.handleExperimentalIdle(successfulPrimaryIdle(PARENT, [message])),
    []
  )
  assert.deepEqual(
    current.board.snapshot(),
    admitted,
    "admitted alone is not acknowledgement proof"
  )

  assert.equal(await current.controller.handleInboxDelivered(deliveredEvent(identity, text)), true)
  current.controller.observeContext({
    parentSessionId: PARENT,
    requestKind: "primary",
    messages: [message],
  })
  assert.deepEqual(
    await current.controller.handleExperimentalIdle(successfulPrimaryIdle(PARENT, [message])),
    [`${identity.eventId}/0`]
  )
})

test("every non-proof event and omitted or wrong final hash leaves the segment unacknowledged", async (t) => {
  const cases = [
    ["ordinary idle", (event) => ({ ...event, type: "session.idle" })],
    ["missing proof", () => ({ type: "experimental.idle", sessionID: PARENT })],
    ["wrong parent", (event) => ({ ...event, sessionID: OTHER_PARENT })],
    ["later omission", (_event, _message, ordinary) => successfulPrimaryIdle(PARENT, [ordinary])],
    [
      "same-ID wrong hash",
      (event) => {
        event.lastSuccessfulPrimary.messageHashes[event.lastSuccessfulPrimary.messageIDs[0]] =
          "f".repeat(64)
        return event
      },
    ],
    ["execution success", (event) => ({ ...event, type: "session.execution.succeeded" })],
    ["Step", (event) => ({ ...event, type: "session.step" })],
    ["HTTP", (event) => ({ ...event, type: "http.response" })],
    ["WebSocket", (event) => ({ ...event, type: "websocket.message" })],
    ["cache", (event) => ({ ...event, type: "cache.read" })],
    [
      "native completion notice",
      () => ({
        type: "message.updated",
        sessionID: PARENT,
        text: '<subagent sessionID="child" state="completed">complete</subagent>',
      }),
    ],
  ]

  for (const [name, change] of cases) {
    const current = await fixture(t)
    await current.controller.activate(PARENT)
    const { message } = await injectCurrent(current)
    const ordinary = ordinaryPrimaryMessage()
    current.controller.observeContext({
      parentSessionId: PARENT,
      requestKind: "primary",
      messages: [ordinary, message],
    })
    const before = clone(current.board.snapshot())
    const valid = successfulPrimaryIdle(PARENT, [message])
    const event = change(valid, message, ordinary)
    assert.deepEqual(await current.controller.handleExperimentalIdle(event), [], name)
    assert.deepEqual(current.board.snapshot(), before, name)
    assert.equal(eventFor(current.board, PARENT, "job-1:1").state, "injected", name)
  }
})

test("a failed primary attempt is ordinary-barred and only the successful retry proof can ack", async (t) => {
  const current = await fixture(t)
  await current.controller.activate(PARENT)
  const failed = await injectCurrent(current)
  current.controller.observeContext({
    parentSessionId: PARENT,
    requestKind: "primary",
    messages: [failed.message],
  })

  await current.controller.handlePrimaryFailure(new Error("interrupted primary"), PARENT)
  assert.equal(current.calls.length, 1, "failure never retries immediately")
  assert.equal(
    eventFor(current.board, PARENT, failed.identity.eventId).segments[0].retryBarrier.kind,
    "ordinary-failure"
  )
  assert.deepEqual(
    await current.controller.handleExperimentalIdle(
      successfulPrimaryIdle(PARENT, [failed.message])
    ),
    [],
    "failed attempt proof is discarded"
  )

  await current.controller.trigger(PARENT, "human-message")
  assert.equal(current.calls.length, 2)
  const retry = await injectCurrent(current)
  assert.notEqual(retry.identity.attemptId, failed.identity.attemptId)
  current.controller.observeContext({
    parentSessionId: PARENT,
    requestKind: "primary",
    messages: [failed.message, retry.message],
  })
  assert.deepEqual(
    await current.controller.handleExperimentalIdle(successfulPrimaryIdle(PARENT, [retry.message])),
    [`${retry.identity.eventId}/0`]
  )
  assert.equal(eventFor(current.board, PARENT, retry.identity.eventId).state, "acknowledged")
})

test("a later primary request that omits the notification clears the earlier step candidate", async (t) => {
  const current = await fixture(t)
  await current.controller.activate(PARENT)
  const { message } = await injectCurrent(current)
  current.controller.observeContext({
    parentSessionId: PARENT,
    requestKind: "primary",
    messages: [message],
  })
  const ordinary = ordinaryPrimaryMessage("last-step-only")
  current.controller.observeContext({
    parentSessionId: PARENT,
    requestKind: "primary",
    messages: [ordinary],
  })
  const before = clone(current.board.snapshot())
  assert.deepEqual(
    await current.controller.handleExperimentalIdle(successfulPrimaryIdle(PARENT, [ordinary])),
    []
  )
  assert.deepEqual(current.board.snapshot(), before)
})

test("crash before idle requires a new same-revision attempt and later exact proof", async (t) => {
  const original = await fixture(t)
  await original.controller.activate(PARENT)
  const old = await injectCurrent(original)
  original.controller.observeContext({
    parentSessionId: PARENT,
    requestKind: "primary",
    messages: [old.message],
  })

  const restarted = await restartController(t, original)
  await restarted.controller.activate(PARENT)
  assert.equal(restarted.calls.length, 1)
  const replacement = currentIdentity(restarted.board, PARENT, old.identity.eventId)
  assert.notEqual(replacement.attemptId, old.identity.attemptId)
  assert.equal(replacement.semanticRevision, old.identity.semanticRevision)
  assert.deepEqual(
    await restarted.controller.handleExperimentalIdle(successfulPrimaryIdle(PARENT, [old.message])),
    [],
    "pre-restart candidates and cached requests never acknowledge"
  )

  const current = await injectCurrent(restarted)
  restarted.controller.observeContext({
    parentSessionId: PARENT,
    requestKind: "primary",
    messages: [current.message],
  })
  assert.deepEqual(
    await restarted.controller.handleExperimentalIdle(
      successfulPrimaryIdle(PARENT, [current.message])
    ),
    [`${current.identity.eventId}/0`]
  )
})

test("ack flush failure stays unacknowledged and restart uses a replacement attempt", async (t) => {
  const original = await fixture(t)
  await original.controller.activate(PARENT)
  const old = await injectCurrent(original)
  original.controller.observeContext({
    parentSessionId: PARENT,
    requestKind: "primary",
    messages: [old.message],
  })
  original.board.acknowledgeSegmentAttempt = async () => {
    throw new Error("injected ack flush failure")
  }
  await assert.rejects(
    original.controller.handleExperimentalIdle(successfulPrimaryIdle(PARENT, [old.message])),
    /injected ack flush failure/
  )
  assert.equal(eventFor(original.board, PARENT, old.identity.eventId).state, "injected")

  const restarted = await restartController(t, original)
  await restarted.controller.activate(PARENT)
  assert.equal(restarted.calls.length, 1)
  const replacement = currentIdentity(restarted.board, PARENT, old.identity.eventId)
  assert.notEqual(replacement.attemptId, old.identity.attemptId)
  assert.equal(replacement.semanticRevision, old.identity.semanticRevision)
  assert.equal(eventFor(restarted.board, PARENT, old.identity.eventId).state, "pending")
})

test("multi-segment idle proofs preserve aggregates and trigger exactly one continuation each", async (t) => {
  const large = completedJob("job-1", PARENT, { resultSummary: "λ".repeat(40_000) })
  const current = await fixture(t, { jobs: [large] })
  await current.controller.activate(PARENT)
  assert.equal(eventFor(current.board, PARENT, "job-1:1").segments.length, 3)

  for (const expected of [
    { beforeAck: "pending", afterAck: "pending" },
    { beforeAck: "pending", afterAck: "pending" },
    { beforeAck: "injected", afterAck: "acknowledged" },
  ]) {
    const index = current.calls.length - 1
    const segment = await injectCurrent(current, "job-1:1", index)
    assert.equal(eventFor(current.board, PARENT, "job-1:1").state, expected.beforeAck)
    current.controller.observeContext({
      parentSessionId: PARENT,
      requestKind: "primary",
      messages: [segment.message],
    })
    assert.deepEqual(
      await current.controller.handleExperimentalIdle(
        successfulPrimaryIdle(PARENT, [segment.message])
      ),
      [`job-1:1/${index}`]
    )
    assert.equal(eventFor(current.board, PARENT, "job-1:1").state, expected.afterAck)
    assert.equal(
      current.calls.length,
      index < 2 ? index + 2 : 3,
      "one preceding-segment ack admits one next segment"
    )
  }

  assert.equal(current.calls.length, 3)
  const acknowledged = clone(current.board.snapshot())
  assert.deepEqual(
    await current.controller.handleExperimentalIdle(
      successfulPrimaryIdle(PARENT, [
        primaryMessage(currentIdentity(current.board, PARENT, "job-1:1", 2), current.calls[2].text),
      ])
    ),
    []
  )
  assert.deepEqual(current.board.snapshot(), acknowledged)
  assert.equal(current.calls.length, 3, "idle without a new ack starts no continuation")
})

test("typed primary capacity survives ordinary turns and restart until model context changes", async (t) => {
  const original = await fixture(t)
  await original.controller.activate(PARENT)
  const current = await injectCurrent(original)
  original.controller.observeContext({
    parentSessionId: PARENT,
    requestKind: "primary",
    messages: [current.message],
  })
  await original.controller.handlePrimaryFailure(
    primaryCapacityError(original, current.identity),
    PARENT
  )
  const barrier = eventFor(original.board, PARENT, current.identity.eventId).segments[0]
    .retryBarrier
  assert.deepEqual(barrier, {
    kind: "capacity",
    failedAttemptId: current.identity.attemptId,
    payloadHash: current.identity.payloadHash,
    modelRef: "model-a",
    hostVersion: "host-a",
    compactionEpoch: "epoch-a",
  })
  assert.equal(original.calls.length, 1)
  const blocked = clone(original.board.snapshot())
  for (const trigger of ["human-message", "semantic-commit", "segment-ack"]) {
    await original.controller.trigger(PARENT, trigger)
    assert.equal(original.calls.length, 1, trigger)
    assert.deepEqual(original.board.snapshot(), blocked, trigger)
  }

  const restarted = await restartController(t, original)
  await restarted.controller.activate(PARENT)
  assert.equal(restarted.calls.length, 0, "restart does not clear capacity")
  assert.equal(
    eventFor(restarted.board, PARENT, current.identity.eventId).segments[0].retryBarrier.kind,
    "capacity"
  )
  restarted.context.modelRef = "model-b"
  await restarted.controller.trigger(PARENT, "capacity-context-change")
  assert.equal(restarted.calls.length, 1, "changed model permits exactly one replacement")
  const replacement = currentIdentity(restarted.board, PARENT, current.identity.eventId)
  assert.notEqual(replacement.attemptId, current.identity.attemptId)
  assert.equal(
    eventFor(restarted.board, PARENT, current.identity.eventId).segments[0].retryBarrier,
    undefined
  )
})

test("changed compaction epoch or host version permits one capacity recovery attempt", async (t) => {
  for (const field of ["compactionEpoch", "hostVersion"]) {
    const current = await fixture(t)
    await current.controller.activate(PARENT)
    const injected = await injectCurrent(current)
    current.controller.observeContext({
      parentSessionId: PARENT,
      requestKind: "primary",
      messages: [injected.message],
    })
    await current.controller.handlePrimaryFailure(
      primaryCapacityError(current, injected.identity),
      PARENT
    )
    assert.equal(current.calls.length, 1)

    if (field === "hostVersion") current.host.hostVersion = "host-b"
    else current.context.compactionEpoch = "epoch-b"
    await current.controller.trigger(
      PARENT,
      field === "compactionEpoch" ? "compaction" : "capacity-context-change"
    )
    assert.equal(current.calls.length, 2, field)
    const replacement = currentIdentity(current.board, PARENT, injected.identity.eventId)
    assert.notEqual(replacement.attemptId, injected.identity.attemptId, field)
    assert.equal(
      eventFor(current.board, PARENT, injected.identity.eventId).segments[0].retryBarrier,
      undefined
    )
  }
})

test("uncorrelated, session-level, provider-string, and interruption failures stay ordinary", async (t) => {
  const cases = [
    ["provider string", () => new Error("provider input too large")],
    ["HTTP status", () => Object.assign(new Error("413"), { status: 413 })],
    ["interruption", () => null],
    [
      "session-level typed failure",
      (current, identity) => {
        const error = primaryCapacityError(current, identity)
        delete error.attemptMessageID
        return error
      },
    ],
    [
      "wrong attempt correlation",
      (current, identity) =>
        primaryCapacityError(current, identity, { attemptMessageID: "different-message" }),
    ],
    [
      "wrong parent correlation",
      (current, identity) => primaryCapacityError(current, identity, { sessionID: OTHER_PARENT }),
    ],
  ]

  for (const [name, makeError] of cases) {
    const current = await fixture(t)
    await current.controller.activate(PARENT)
    const injected = await injectCurrent(current)
    current.controller.observeContext({
      parentSessionId: PARENT,
      requestKind: "primary",
      messages: [injected.message],
    })
    await current.controller.handlePrimaryFailure(makeError(current, injected.identity), PARENT)
    assert.equal(current.calls.length, 1, `${name}: no immediate retry`)
    assert.equal(
      eventFor(current.board, PARENT, injected.identity.eventId).segments[0].retryBarrier.kind,
      "ordinary-failure",
      name
    )
    assert.equal(
      current.board.diagnostics.some((entry) => entry.code === "ERR_EVENT_CAPACITY"),
      false,
      name
    )
    await current.controller.trigger(PARENT, "human-message")
    assert.equal(current.calls.length, 2, `${name}: only a later valid trigger recovers`)
  }
})

test("unproved successful idle makes an injected-before-context attempt replaceable only later", async (t) => {
  const current = await fixture(t)
  await current.controller.activate(PARENT)
  const injected = await injectCurrent(current)
  await current.controller.handleUnprovedSuccessfulIdle(PARENT)
  assert.equal(current.calls.length, 1, "unproved idle never retries immediately")
  assert.equal(
    eventFor(current.board, PARENT, injected.identity.eventId).segments[0].retryBarrier.kind,
    "ordinary-failure"
  )
  const before = clone(current.board.snapshot())
  for (const reason of NON_TRIGGERS) {
    await current.controller.trigger(PARENT, reason)
    assert.deepEqual(current.board.snapshot(), before, reason)
  }
  await current.controller.trigger(PARENT, "semantic-commit")
  assert.equal(current.calls.length, 2)
  assert.notEqual(
    currentIdentity(current.board, PARENT, injected.identity.eventId).attemptId,
    injected.identity.attemptId
  )
})

test("dispose drains an admitted successful-idle acknowledgement", async (t) => {
  const current = await fixture(t)
  await current.controller.activate(PARENT)
  const injected = await injectCurrent(current)
  current.controller.observeContext({
    parentSessionId: PARENT,
    requestKind: "primary",
    messages: [injected.message],
  })
  const started = deferred()
  const release = deferred()
  const originalAck = current.board.acknowledgeSegmentAttempt.bind(current.board)
  current.board.acknowledgeSegmentAttempt = async (identity) => {
    started.resolve()
    await release.promise
    return originalAck(identity)
  }

  const idle = current.controller.handleExperimentalIdle(
    successfulPrimaryIdle(PARENT, [injected.message])
  )
  await started.promise
  let disposed = false
  const disposal = current.controller.dispose().then(() => {
    disposed = true
  })
  try {
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(disposed, false, "dispose waits for the admitted ack flush")
  } finally {
    release.resolve()
    await Promise.allSettled([idle, disposal])
  }
  assert.deepEqual(await idle, [`${injected.identity.eventId}/0`])
  await disposal
  assert.equal(eventFor(current.board, PARENT, injected.identity.eventId).state, "acknowledged")
  assert.equal(current.calls.length, 1)
})

test("dispose drains an admitted ordinary barrier write", async (t) => {
  const current = await fixture(t)
  await current.controller.activate(PARENT)
  const injected = await injectCurrent(current)
  current.controller.observeContext({
    parentSessionId: PARENT,
    requestKind: "primary",
    messages: [injected.message],
  })
  const started = deferred()
  const release = deferred()
  const originalBlock = current.board.blockCurrentAttempt.bind(current.board)
  current.board.blockCurrentAttempt = async (identity, barrier) => {
    started.resolve()
    await release.promise
    return originalBlock(identity, barrier)
  }

  const failure = current.controller.handleUnprovedSuccessfulIdle(PARENT)
  await started.promise
  let disposed = false
  const disposal = current.controller.dispose().then(() => {
    disposed = true
  })
  try {
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(disposed, false, "dispose waits for the admitted barrier flush")
  } finally {
    release.resolve()
    await Promise.allSettled([failure, disposal])
  }
  await failure
  await disposal
  assert.equal(
    eventFor(current.board, PARENT, injected.identity.eventId).segments[0].retryBarrier.kind,
    "ordinary-failure"
  )
  assert.equal(current.calls.length, 1)
})

async function provePrimaryMessage(current, message) {
  current.controller.observeContext({
    parentSessionId: PARENT,
    requestKind: "primary",
    messages: [message],
  })
  return current.controller.handleExperimentalIdle(successfulPrimaryIdle(PARENT, [message]))
}

async function assertOnlyTriggeredReplacementCanAcknowledge(current, original, barrierKind) {
  assert.deepEqual(
    await provePrimaryMessage(current, original.message),
    [],
    "the failed original must not acknowledge while barred"
  )
  assert.equal(current.calls.length, 1, "failure handling must not schedule an immediate retry")

  if (barrierKind === "capacity") {
    current.context.modelRef = "model-b"
    await current.controller.trigger(PARENT, "capacity-context-change")
  } else {
    await current.controller.trigger(PARENT, "human-message")
  }

  assert.deepEqual(
    await provePrimaryMessage(current, original.message),
    [],
    "clearing the durable barrier must not revive the failed original"
  )
  assert.equal(current.calls.length, 2, "the valid trigger must prepare a replacement")
  const replacementIdentity = currentIdentity(current.board, PARENT, original.identity.eventId)
  assert.notEqual(replacementIdentity.attemptId, original.identity.attemptId)

  const replacement = await injectCurrent(current, original.identity.eventId)
  assert.deepEqual(
    await provePrimaryMessage(current, replacement.message),
    [`${replacement.identity.eventId}/0`],
    "only the later-triggered replacement can acknowledge"
  )
}

const postFailureDeliveryModes = [
  {
    name: "primary ordinary failure",
    barrierKind: "ordinary-failure",
    fail: (current, original) =>
      current.controller.handlePrimaryFailure(new Error("primary failed"), PARENT),
  },
  {
    name: "primary capacity failure",
    barrierKind: "capacity",
    fail: (current, original) =>
      current.controller.handlePrimaryFailure(
        primaryCapacityError(current, original.identity),
        PARENT
      ),
  },
  {
    name: "unproved successful idle",
    barrierKind: "ordinary-failure",
    fail: (current) => current.controller.handleUnprovedSuccessfulIdle(PARENT),
  },
]

for (const failure of postFailureDeliveryModes) {
  for (const deliveryMode of ["late", "duplicate"]) {
    test(`${deliveryMode} delivery after ${failure.name} cannot revive its barred attempt`, async (t) => {
      const current = await fixture(t)
      await current.controller.activate(PARENT)
      const original =
        deliveryMode === "duplicate"
          ? await injectCurrent(current)
          : (() => {
              const identity = currentIdentity(current.board, PARENT, "job-1:1")
              const text = syntheticCallFor(current, identity)
              return { identity, text, message: primaryMessage(identity, text) }
            })()

      current.controller.observeContext({
        parentSessionId: PARENT,
        requestKind: "primary",
        messages: [original.message],
      })
      await failure.fail(current, original)
      assert.equal(
        eventFor(current.board, PARENT, original.identity.eventId).segments[0].retryBarrier.kind,
        failure.barrierKind
      )
      assert.equal(current.calls.length, 1, "failure never retries immediately")

      assert.equal(
        await current.controller.handleInboxDelivered(
          deliveredEvent(original.identity, original.text)
        ),
        true,
        `${deliveryMode} exact delivery must exercise Core's accepted/idempotent delivery path`
      )
      await assertOnlyTriggeredReplacementCanAcknowledge(current, original, failure.barrierKind)
    })
  }
}

for (const failure of postFailureDeliveryModes.filter(
  (entry) => entry.name !== "primary capacity failure"
)) {
  test(`deferred admission retains ${failure.name} and bars the original after settlement`, async (t) => {
    const admission = deferred()
    const fakeHost = createHost((input, count) =>
      count === 1 ? admission.promise : { messageId: `replacement-${count}` }
    )
    const current = await fixture(t, { host: fakeHost })
    const activation = current.controller.activate(PARENT)
    while (current.calls.length === 0) await new Promise((resolve) => setImmediate(resolve))

    const preparedIdentity = currentIdentity(current.board, PARENT, "job-1:1")
    const original = {
      identity: { ...preparedIdentity, messageId: `prepared-${failure.barrierKind}` },
      text: current.calls[0].text,
    }
    original.message = primaryMessage(original.identity, original.text)
    assert.equal(
      eventFor(current.board, PARENT, original.identity.eventId).segments[0].attempts[0].admission,
      "prepared"
    )

    await failure.fail(current, original)
    assert.equal(
      eventFor(current.board, PARENT, original.identity.eventId).segments[0].retryBarrier,
      undefined,
      "Core cannot durably block a still-prepared admission"
    )
    admission.resolve({ messageId: original.identity.messageId })
    await activation

    const settled = eventFor(current.board, PARENT, original.identity.eventId).segments[0]
    assert.equal(settled.attempts[0].admission, "admitted")
    assert.equal(
      settled.retryBarrier?.kind,
      failure.barrierKind,
      "late admission settlement must finish the forgotten durable barrier"
    )
    assert.equal(current.calls.length, 1, "settlement must not immediately schedule recovery")
    assert.equal(
      await current.controller.handleInboxDelivered(
        deliveredEvent(original.identity, original.text)
      ),
      true
    )
    await assertOnlyTriggeredReplacementCanAcknowledge(current, original, failure.barrierKind)
  })
}

test("deferred admission retains typed capacity failure after delivered admission settles", async (t) => {
  const admission = deferred()
  const fakeHost = createHost((input, count) =>
    count === 1 ? admission.promise : { messageId: `replacement-${count}` }
  )
  const current = await fixture(t, { host: fakeHost })
  const activation = current.controller.activate(PARENT)
  while (current.calls.length === 0) await new Promise((resolve) => setImmediate(resolve))

  const preparedIdentity = currentIdentity(current.board, PARENT, "job-1:1")
  const original = {
    identity: { ...preparedIdentity, messageId: "prepared-capacity" },
    text: current.calls[0].text,
  }
  original.message = primaryMessage(original.identity, original.text)
  assert.equal(
    await current.controller.handleInboxDelivered(deliveredEvent(original.identity, original.text)),
    true,
    "exact delivery makes the in-flight prepared admission durable and candidate-eligible"
  )
  current.controller.observeContext({
    parentSessionId: PARENT,
    requestKind: "primary",
    messages: [original.message],
  })
  await current.controller.handlePrimaryFailure(
    primaryCapacityError(current, original.identity),
    PARENT
  )
  assert.equal(
    eventFor(current.board, PARENT, original.identity.eventId).segments[0].retryBarrier.kind,
    "capacity"
  )

  admission.resolve({ messageId: original.identity.messageId })
  await activation
  assert.equal(
    eventFor(current.board, PARENT, original.identity.eventId).segments[0].retryBarrier.kind,
    "capacity",
    "late admission settlement must preserve the capacity barrier"
  )
  assert.equal(current.calls.length, 1, "settlement must not immediately schedule recovery")
  assert.equal(
    await current.controller.handleInboxDelivered(deliveredEvent(original.identity, original.text)),
    true,
    "duplicate delivery exercises idempotent delivery after settlement"
  )
  await assertOnlyTriggeredReplacementCanAcknowledge(current, original, "capacity")
})

test("OpenCode candidate launches record only a host-assigned admitted attempt", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-candidate-launch-"))
  const filePath = path.join(directory, "job-board.json")
  const { board } = await openBoard(filePath)
  t.after(async () => {
    await board.close().catch(() => {})
    fs.rmSync(directory, { recursive: true, force: true })
  })

  await board.activateCandidateParent(PARENT)
  const launch = {
    host: "opencode",
    hostTaskId: "ses-child-admitted",
    parentSessionId: PARENT,
    agent: "explore",
    description: "Admitted candidate child",
  }
  const first = await board.appendSemanticEvent({ type: "launch", launch })
  const duplicate = await board.appendSemanticEvent({ type: "launch", launch })
  assert.equal(duplicate.job.id, first.job.id)
  assert.equal(board.list().length, 1)
  assert.equal(first.job.launch.admission, "admitted")
  assert.equal(first.job.launch.binding, "host-assigned")
  assert.equal(first.job.launch.hostAttemptId, "ses-child-admitted")
  assert.equal(first.job.launch.launchKey, undefined)
})
