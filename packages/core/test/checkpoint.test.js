import { test } from "node:test"

import assert from "node:assert/strict"

import { JobBoard } from "../src/index.js"
import {
  buildCheckpoint,
  CHECKPOINT_ENCODING,
  CHECKPOINT_MANIFEST_KEY,
  CHECKPOINT_VALUE_BUDGET_BYTES,
  checkpointShardKey,
  validateCheckpoint,
} from "../src/job-board/checkpoint.js"
import { canonicalJson } from "../src/job-board/event-payload.js"

const PARENT = "parent-1"
const PROOF = { hashAlgorithm: "sha256", requestHash: "a".repeat(64) }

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

function makeJob(id, overrides = {}) {
  const number = id.match(/\d+$/)?.[0] ?? id
  return {
    id: id.startsWith("job-") ? id : `job-${number}`,
    host: "host-a",
    hostTaskId: `host-task-${number}`,
    parentSessionId: PARENT,
    childName: `child-${number}`,
    alias: `exp-${number}`,
    agent: "explore",
    description: `Complete objective ${number}`,
    executionState: "running",
    launchedAt: 1_000 + Number(number),
    updatedAt: 1_000 + Number(number),
    revision: Number(number),
    ...overrides,
  }
}

function terminalJob(id, notificationState, overrides = {}) {
  return makeJob(id, {
    executionState: "completed",
    notificationState,
    terminalAt: 3_000,
    updatedAt: 3_000,
    ...overrides,
  })
}

async function openBoard(jobs, clock = () => 6_000) {
  const store = new MemoryStore({ version: 1, revision: 40, jobs })
  const board = await JobBoard.open({ store, clock, idGenerator: () => "generated-job" })
  await board.activateCandidateParent(PARENT)
  return { board, store }
}

function attemptId(number) {
  return String(number).padStart(36, "0")
}

function currentIdentity(board, eventId) {
  const event = board.listSemanticEvents(PARENT).find((entry) => entry.eventId === eventId)
  const segment = event.segments[0]
  const attempt = segment.attempts.find((entry) => entry.attemptId === segment.currentAttemptId)
  return {
    parentSessionId: PARENT,
    eventId,
    semanticRevision: event.semanticRevision,
    semanticHash: event.semanticHash,
    segmentIndex: 0,
    segmentCount: 1,
    generation: event.generation,
    attemptId: attempt.attemptId,
    messageId: attempt.messageId ?? null,
    payloadHash: attempt.payloadHash,
  }
}

async function deliverCurrent(board, eventId, number, { acknowledge = false } = {}) {
  const prepared = await board.prepareAttempt({
    parentSessionId: PARENT,
    eventId,
    segmentIndex: 0,
    attemptId: attemptId(number),
  })
  assert.ok(prepared)
  await board.recordAdmission({
    parentSessionId: PARENT,
    eventId,
    segmentIndex: 0,
    attemptId: attemptId(number),
    outcome: { status: "admitted", messageId: `message-${number}` },
  })
  const identity = currentIdentity(board, eventId)
  assert.equal(await board.markSegmentDelivered(identity), true)
  if (acknowledge) {
    assert.equal(await board.acknowledgeSegmentAttempt({ ...identity, proof: PROOF }), true)
  }
}

function payloadText(shardEntries) {
  return shardEntries.map((entry) => JSON.parse(entry.value).data).join("")
}

function protocolProjection(board) {
  const snapshot = board.snapshot()
  return {
    jobs: snapshot.jobs,
    deliveries: snapshot.deliveries,
    parents: snapshot.parents.map((parent) => ({
      parentSessionId: parent.parentSessionId,
      nextSemanticRevision: parent.nextSemanticRevision,
    })),
  }
}

test("checkpoint contains active and complete unacknowledged outcomes without delivery side effects", async () => {
  const jobs = [
    makeJob("1", {
      description: "running objective",
      elapsedSeconds: 999,
      candidateRequestHash: "request-secret",
      cacheState: { hit: true },
      credentials: { token: "credential-secret" },
    }),
    makeJob("2", {
      executionState: "cancelling",
      cancelRequestedAt: 2_000,
      description: "cancelling objective",
    }),
    terminalJob("3", "acknowledged", { resultSummary: "ACKNOWLEDGED_LEGACY_SECRET" }),
    terminalJob("4", "pending", { resultSummary: "pending complete result" }),
    makeJob("5", {
      executionState: "failed",
      notificationState: "injected",
      terminalAt: 3_000,
      updatedAt: 3_000,
      error: {
        name: "Failure",
        message: "complete failure",
        code: "E_COMPLETE",
        details: { command: "tool --all", exitCode: 17 },
      },
    }),
    terminalJob("6", "pending", { resultSummary: "ACKNOWLEDGED_CANDIDATE_SECRET" }),
  ]
  const { board, store } = await openBoard(jobs)
  const backfill = (
    await board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: "job-5",
      state: "failed",
      resultSummary: "backfilled complete result",
    })
  ).event
  await deliverCurrent(board, backfill.eventId, 1)
  const acknowledged = board
    .listSemanticEvents(PARENT)
    .find((event) => event.jobId === "job-6" && event.kind === "terminal")
  await deliverCurrent(board, acknowledged.eventId, 2, { acknowledge: true })

  const before = protocolProjection(board)
  const revisionBefore = board.revision
  const savesBefore = store.saves.length
  const flushesBefore = store.flushCount
  const prepared = await board.prepareCheckpoint(PARENT)

  assert.equal(prepared.manifestEntry.key, CHECKPOINT_MANIFEST_KEY)
  assert.equal(prepared.record.encoding, CHECKPOINT_ENCODING)
  assert.equal(prepared.record.checkpointSequence, 1)
  assert.equal(prepared.record.boardRevision, revisionBefore + 1)
  assert.equal(prepared.record.parentSemanticHighWater, before.parents[0].nextSemanticRevision - 1)
  assert.equal(prepared.record.shardCount, prepared.shardEntries.length)
  assert.equal(prepared.record.createdAt, 6_000)
  assert.equal(board.revision, revisionBefore + 1)
  assert.equal(store.saves.length, savesBefore + 1)
  assert.equal(store.flushCount, flushesBefore + 1)
  assert.deepEqual(protocolProjection(board), before)
  assert.deepEqual(store.snapshot.checkpoints, [prepared.record])

  const validated = validateCheckpoint(prepared.manifestEntry, prepared.shardEntries)
  assert.equal(validated.ok, true)
  const payload = validated.payload
  assert.equal(payload.schemaVersion, 1)
  assert.equal(payload.parentSessionId, PARENT)
  assert.equal(payload.checkpointSequence, 1)
  assert.equal(payload.boardRevision, revisionBefore + 1)
  assert.equal(payload.parentSemanticHighWater, before.parents[0].nextSemanticRevision - 1)
  assert.deepEqual(
    payload.activeJobs.map((job) => [job.jobId, job.executionState]),
    [
      ["job-1", "running"],
      ["job-2", "cancelling"],
    ]
  )
  assert.equal(payload.activeJobs[0].description, "running objective")
  assert.equal(payload.activeJobs[0].hostTaskId, "host-task-1")
  assert.equal(payload.activeJobs[1].description, "cancelling objective")

  const outcomeIdentities = payload.outcomes.map((outcome) => [
    outcome.jobId,
    outcome.kind,
    outcome.deliveryState,
  ])
  assert.deepEqual(outcomeIdentities, [
    ["job-4", "terminal", "pending"],
    ["job-5", "terminal", "pending"],
    ["job-5", "result-backfill", "injected"],
  ])
  const terminal = payload.outcomes.find(
    (outcome) => outcome.jobId === "job-5" && outcome.kind === "terminal"
  )
  const resultBackfill = payload.outcomes.find((outcome) => outcome.kind === "result-backfill")
  assert.equal(resultBackfill.job.resultSummary, "backfilled complete result")
  assert.deepEqual(resultBackfill.job.error, {
    name: "Failure",
    message: "complete failure",
    code: "E_COMPLETE",
    details: { command: "tool --all", exitCode: 17 },
  })
  assert.equal(resultBackfill.eventId, backfill.eventId)
  assert.equal(resultBackfill.semanticRevision, backfill.semanticRevision)
  assert.equal(resultBackfill.semanticHash, backfill.semanticHash)
  assert.equal(resultBackfill.generation, backfill.generation)
  assert.equal(terminal.job.error.details.exitCode, 17)

  const encoded = canonicalJson(payload)
  assert.match(payload.supersession, /matching manifest/)
  assert.match(payload.supersession, /old events are historical observations/)
  assert.match(payload.supersession, /parallel_status is the authoritative fresh read/)
  assert.equal(payload.authority, "parallel_status")
  assert.equal(encoded.includes("ACKNOWLEDGED_LEGACY_SECRET"), false)
  assert.equal(encoded.includes("ACKNOWLEDGED_CANDIDATE_SECRET"), false)
  for (const forbidden of [
    "elapsedSeconds",
    "candidateRequestHash",
    "requestCandidate",
    "cacheState",
    "credentials",
    "credential-secret",
    "request-secret",
  ]) {
    assert.equal(encoded.includes(forbidden), false, forbidden)
  }

  const second = await board.prepareCheckpoint(PARENT)
  assert.equal(second.record.checkpointSequence, 2)
  assert.notEqual(second.record.checkpointId, prepared.record.checkpointId)
  const secondPayload = validateCheckpoint(second.manifestEntry, second.shardEntries).payload
  assert.deepEqual(secondPayload.activeJobs, payload.activeJobs)
  assert.deepEqual(secondPayload.outcomes, payload.outcomes)
  assert.equal(secondPayload.parentSemanticHighWater, payload.parentSemanticHighWater)
  assert.deepEqual(protocolProjection(board), before)
  await board.close()

  const reopened = await JobBoard.open({ store: new MemoryStore(store.snapshot) })
  assert.equal(reopened.getParentProtocol(PARENT).checkpointSequence, 2)
  assert.deepEqual(
    reopened.snapshot().checkpoints.map((record) => record.checkpointId),
    [prepared.record.checkpointId, second.record.checkpointId]
  )
  assert.deepEqual(protocolProjection(reopened), before)
  await reopened.close()
})

test("checkpoint preparation preserves legacy acknowledged job errors byte-for-byte", async () => {
  const snapshot = {
    version: 2,
    revision: 40,
    jobs: [
      terminalJob("7", "acknowledged", {
        semanticRevision: 0,
        error: {
          name: "LegacyFailure",
          message: "retained historical failure",
          stack: "LegacyFailure: retained historical failure\n    at legacy-host",
          code: "E_LEGACY",
        },
      }),
    ],
    parents: [
      {
        parentSessionId: PARENT,
        mode: "candidate",
        nextSemanticRevision: 1,
        checkpointSequence: 0,
        activatedAt: 100,
      },
    ],
    deliveries: [],
    checkpoints: [],
    tombstones: [],
  }
  const store = new MemoryStore(snapshot)
  const board = await JobBoard.open({ store, clock: () => 6_000 })
  const jobsBefore = JSON.stringify(board.snapshot().jobs)

  await board.prepareCheckpoint(PARENT)

  assert.equal(JSON.stringify(board.snapshot().jobs), jobsBefore, "in-memory jobs")
  assert.equal(store.saves.length, 1)
  assert.equal(JSON.stringify(store.saves[0].jobs), jobsBefore, "saved jobs")
  assert.equal(JSON.stringify(store.snapshot.jobs), jobsBefore, "persisted jobs")
  await board.close()

  const reopened = await JobBoard.open({ store: new MemoryStore(store.snapshot) })
  assert.equal(JSON.stringify(reopened.snapshot().jobs), jobsBefore, "reopened jobs")
  await reopened.close()
})

test("pure construction is byte-stable and shard keys are deterministic", async () => {
  const { board } = await openBoard([
    makeJob("2", { id: "ä", launchedAt: 1_000, updatedAt: 1_000 }),
    terminalJob("1", "pending", { resultSummary: "same complete result" }),
    makeJob("3", { id: "z", launchedAt: 1_000, updatedAt: 1_000 }),
  ])
  const input = {
    snapshot: board.snapshot(),
    parentSessionId: PARENT,
    checkpointSequence: 7,
    createdAt: 9_000,
  }
  const first = buildCheckpoint(input)
  const second = buildCheckpoint(clone(input))

  assert.deepEqual(first, second)
  assert.deepEqual(
    validateCheckpoint(first.manifestEntry, first.shardEntries).payload.activeJobs.map(
      (job) => job.jobId
    ),
    ["z", "ä"],
    "equal timestamps use UTF-16 code-unit order, independently of the host locale"
  )
  assert.equal(first.manifestEntry.value, canonicalJson(JSON.parse(first.manifestEntry.value)))
  for (const [index, entry] of first.shardEntries.entries()) {
    assert.equal(entry.key, checkpointShardKey(first.record.checkpointId, index))
    assert.equal(entry.value, canonicalJson(JSON.parse(entry.value)))
  }
  assert.equal(
    canonicalJson(validateCheckpoint(first.manifestEntry, first.shardEntries).payload),
    payloadText(first.shardEntries)
  )
  await assert.rejects(board.prepareCheckpoint("other-parent"), /candidate activation/i)
  await board.close()
})

test("large ASCII checkpoints hit the exact 240 KiB boundary and keep a bounded manifest", async () => {
  const result = "a".repeat(4 * 1024 * 1024)
  const { board } = await openBoard([terminalJob("1", "pending", { resultSummary: result })])
  const prepared = await board.prepareCheckpoint(PARENT)

  assert.ok(prepared.shardEntries.length > 10)
  assert.ok(Buffer.byteLength(result, "utf8") > 256 * 1024)
  assert.ok(
    prepared.shardEntries.some(
      (entry) => Buffer.byteLength(entry.value, "utf8") === CHECKPOINT_VALUE_BUDGET_BYTES
    ),
    "greedy ASCII chunks must exercise the exact entry ceiling"
  )
  for (const entry of [prepared.manifestEntry, ...prepared.shardEntries]) {
    assert.ok(Buffer.byteLength(entry.value, "utf8") <= CHECKPOINT_VALUE_BUDGET_BYTES)
  }
  assert.ok(Buffer.byteLength(prepared.manifestEntry.value, "utf8") < 2_000)
  assert.equal(Object.hasOwn(JSON.parse(prepared.manifestEntry.value), "shards"), false)

  const validated = validateCheckpoint(prepared.manifestEntry, prepared.shardEntries)
  assert.equal(validated.ok, true)
  assert.equal(validated.payload.outcomes[0].job.resultSummary, result)
  assert.equal(canonicalJson(validated.payload), payloadText(prepared.shardEntries))
  await board.close()
})

test("multibyte checkpoint chunks reassemble byte-identically without splitting code points", async () => {
  const result = "🚀λ结果".repeat(75_000)
  const { board } = await openBoard([terminalJob("1", "pending", { resultSummary: result })])
  const prepared = await board.prepareCheckpoint(PARENT)

  assert.ok(prepared.shardEntries.length > 2)
  for (const entry of prepared.shardEntries) {
    assert.ok(Buffer.byteLength(entry.value, "utf8") <= CHECKPOINT_VALUE_BUDGET_BYTES)
    const data = JSON.parse(entry.value).data
    assert.equal(/^[\uD800-\uDBFF]$/.test(data.at(-1)), false)
    assert.equal(/^[\uDC00-\uDFFF]$/.test(data[0]), false)
  }
  const validated = validateCheckpoint(prepared.manifestEntry, prepared.shardEntries)
  assert.equal(validated.ok, true)
  assert.equal(validated.payload.outcomes[0].job.resultSummary, result)
  assert.equal(canonicalJson(validated.payload), payloadText(prepared.shardEntries))
  await board.close()
})

test("validation fails closed for corrupt, missing, duplicate, reordered, and cross-parent trees", async () => {
  const { board } = await openBoard([
    terminalJob("1", "pending", { resultSummary: "x".repeat(600_000) }),
  ])
  const prepared = await board.prepareCheckpoint(PARENT)
  const before = board.snapshot()
  const manifest = JSON.parse(prepared.manifestEntry.value)

  const corruptData = prepared.shardEntries.map((entry) => clone(entry))
  const corruptedEnvelope = JSON.parse(corruptData[1].value)
  corruptedEnvelope.data = `${corruptedEnvelope.data.slice(0, -1)}y`
  corruptData[1].value = canonicalJson(corruptedEnvelope)

  const corruptJson = prepared.shardEntries.map((entry) => clone(entry))
  corruptJson[0].value = "{not-json"
  const wrongKey = prepared.shardEntries.map((entry) => clone(entry))
  wrongKey[0].key = checkpointShardKey("0".repeat(64), 0)
  const crossParent = prepared.shardEntries.map((entry) => clone(entry))
  crossParent[0].value = canonicalJson({
    ...JSON.parse(crossParent[0].value),
    parentSessionId: "parent-2",
  })
  const duplicateInPlace = prepared.shardEntries.map((entry) => clone(entry))
  duplicateInPlace[1] = clone(duplicateInPlace[0])
  const reordered = prepared.shardEntries.map((entry) => clone(entry))
  ;[reordered[0], reordered[1]] = [reordered[1], reordered[0]]

  const invalidCases = [
    ["wrong manifest key", { ...prepared.manifestEntry, key: "other" }, prepared.shardEntries],
    ["malformed manifest", { key: CHECKPOINT_MANIFEST_KEY, value: "{" }, prepared.shardEntries],
    [
      "noncanonical manifest",
      { key: CHECKPOINT_MANIFEST_KEY, value: JSON.stringify(manifest, null, 2) },
      prepared.shardEntries,
    ],
    ["corrupt data", prepared.manifestEntry, corruptData],
    ["corrupt JSON", prepared.manifestEntry, corruptJson],
    ["missing shard", prepared.manifestEntry, prepared.shardEntries.slice(1)],
    [
      "extra duplicate",
      prepared.manifestEntry,
      [...prepared.shardEntries, prepared.shardEntries[0]],
    ],
    ["duplicate in place", prepared.manifestEntry, duplicateInPlace],
    ["reordered", prepared.manifestEntry, reordered],
    ["wrong shard key", prepared.manifestEntry, wrongKey],
    ["cross parent", prepared.manifestEntry, crossParent],
    ["missing manifest", undefined, prepared.shardEntries],
    ["missing shards", prepared.manifestEntry, undefined],
  ]

  for (const [name, manifestEntry, shardEntries] of invalidCases) {
    const result = validateCheckpoint(manifestEntry, shardEntries)
    assert.equal(result.ok, false, name)
    assert.equal(typeof result.reason, "string", name)
    assert.ok(result.reason.length > 0, name)
    assert.deepEqual(board.snapshot(), before, name)
  }
  assert.equal(board.getParentProtocol(PARENT).nextSemanticRevision, 2)
  await board.close()
})
