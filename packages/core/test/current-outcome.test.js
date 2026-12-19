import { test } from "node:test"
import assert from "node:assert/strict"

import { JobBoard, fingerprintCurrentOutcome } from "../src/index.js"

const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/

function clone(value) {
  return structuredClone(value)
}

class MemoryStore {
  constructor(snapshot = { version: 1, revision: 0, jobs: [] }) {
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

function createHarness() {
  let now = 1_000
  let nextId = 0
  const board = new JobBoard({
    clock: () => now,
    idGenerator: () => `job-${++nextId}`,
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
    host: "host-a",
    hostTaskId: "host-task-1",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "Current outcome",
    ...overrides,
  }
}

function terminalJob(overrides = {}) {
  return {
    id: "job-1",
    host: "host-a",
    hostTaskId: "host-task-1",
    parentSessionId: "parent-1",
    alias: "exp-1",
    agent: "explore",
    description: "Fingerprint the current outcome",
    executionState: "completed",
    notificationState: "pending",
    launchedAt: 100,
    terminalAt: 200,
    updatedAt: 200,
    revision: 1,
    semanticRevision: 0,
    ...overrides,
  }
}

test("current-outcome fingerprints are canonical SHA-256 hashes of complete values", () => {
  const base = terminalJob()

  assert.match(fingerprintCurrentOutcome(base), FINGERPRINT_PATTERN)
  assert.equal(
    fingerprintCurrentOutcome({ ...base, error: { code: "E", details: { a: 1, b: 2 } } }),
    fingerprintCurrentOutcome({ ...base, error: { details: { b: 2, a: 1 }, code: "E" } })
  )
  assert.notEqual(
    fingerprintCurrentOutcome({ ...base, resultSummary: `${"x".repeat(500)}A` }),
    fingerprintCurrentOutcome({ ...base, resultSummary: `${"x".repeat(500)}B` })
  )
  assert.notEqual(
    fingerprintCurrentOutcome(base),
    fingerprintCurrentOutcome({ ...base, resultSummary: "" })
  )
  assert.notEqual(
    fingerprintCurrentOutcome(base),
    fingerprintCurrentOutcome({ ...base, error: "" })
  )
  assert.notEqual(
    fingerprintCurrentOutcome(base),
    fingerprintCurrentOutcome({ ...base, resultSummary: null })
  )
  assert.notEqual(
    fingerprintCurrentOutcome(base),
    fingerprintCurrentOutcome({ ...base, error: null })
  )
  assert.notEqual(
    fingerprintCurrentOutcome({ ...base, error: { values: ["first", "second"] } }),
    fingerprintCurrentOutcome({ ...base, error: { values: ["second", "first"] } })
  )
})

test("current-outcome fingerprints exclude notification and mutation bookkeeping", () => {
  const base = terminalJob({ resultSummary: "complete result" })
  const fingerprint = fingerprintCurrentOutcome(base)

  assert.equal(
    fingerprintCurrentOutcome({
      ...base,
      notificationState: "acknowledged",
      revision: 99,
      updatedAt: 9_999,
      presentedAt: 10_000,
    }),
    fingerprint
  )
  assert.notEqual(fingerprintCurrentOutcome({ ...base, terminalAt: 201 }), fingerprint)
  assert.notEqual(
    fingerprintCurrentOutcome({ ...base, executionState: "interrupted" }),
    fingerprint
  )
})

test("captureCurrentDelivery clones active and unacknowledged current outcomes in Board order", () => {
  const { board } = createHarness()
  const running = board.registerLaunch(launch({ description: "Still running" }))
  const acknowledged = board.registerLaunch(
    launch({ hostTaskId: "host-task-2", description: "Already acknowledged" })
  )
  board.markTerminal(acknowledged.id, { state: "completed", resultSummary: "retired result" })
  board.markInjected([acknowledged.id])
  board.acknowledgeInjected("parent-1")
  const pending = board.registerLaunch(
    launch({ hostTaskId: "host-task-3", description: "Pending outcome" })
  )
  board.markTerminal(pending.id, { state: "completed", resultSummary: "pending result" })
  const injected = board.registerLaunch(
    launch({ hostTaskId: "host-task-4", description: "Injected outcome" })
  )
  board.markTerminal(injected.id, {
    state: "failed",
    error: { code: "E", details: { retained: true } },
  })
  board.markInjected([injected.id])
  const otherParent = board.registerLaunch(
    launch({ hostTaskId: "host-task-5", parentSessionId: "parent-2" })
  )
  board.markTerminal(otherParent.id, { state: "completed", resultSummary: "other result" })
  const revision = board.revision

  const capture = board.captureCurrentDelivery("parent-1")

  assert.deepEqual(
    capture.active.map((job) => job.id),
    [running.id]
  )
  assert.deepEqual(
    capture.outcomes.map(({ job }) => job.id),
    [pending.id, injected.id]
  )
  assert.deepEqual(Object.keys(capture).sort(), ["active", "outcomes"])
  for (const { job, fingerprint } of capture.outcomes) {
    assert.match(fingerprint, FINGERPRINT_PATTERN)
    assert.equal(fingerprint, fingerprintCurrentOutcome(job))
  }
  assert.equal(board.revision, revision)

  assert.notStrictEqual(capture.active[0], running)
  assert.notStrictEqual(capture.outcomes[0].job, pending)
  assert.notStrictEqual(capture.outcomes[1].job, injected)
  capture.active[0].description = "capture-only active mutation"
  capture.outcomes[0].job.resultSummary = "capture-only result mutation"
  capture.outcomes[1].job.error.details.retained = false
  assert.equal(running.description, "Still running")
  assert.equal(pending.resultSummary, "pending result")
  assert.deepEqual(injected.error, { code: "E", details: { retained: true } })

  const secondCapture = board.captureCurrentDelivery("parent-1")
  assert.equal(secondCapture.active[0].description, "Still running")
  assert.equal(secondCapture.outcomes[0].job.resultSummary, "pending result")
  assert.deepEqual(secondCapture.outcomes[1].job.error, {
    code: "E",
    details: { retained: true },
  })
  assert.deepEqual(board.captureCurrentDelivery("missing-parent"), { active: [], outcomes: [] })
})

test("presented outcome observation and acknowledgement are fingerprint-scoped and idempotent", () => {
  const { board } = createHarness()
  const finished = board.registerLaunch(launch())
  board.markTerminal(finished.id, { state: "completed", resultSummary: "presented result" })
  const capture = board.captureCurrentDelivery("parent-1")
  const expected = [{ jobId: finished.id, fingerprint: capture.outcomes[0].fingerprint }]

  assert.deepEqual(board.observePresentedOutcomes("parent-1", expected), expected)
  assert.equal(board.get(finished.id).notificationState, "injected")
  const injectedRevision = board.revision
  assert.deepEqual(board.observePresentedOutcomes("parent-1", expected), expected)
  assert.equal(board.revision, injectedRevision)

  assert.deepEqual(board.acknowledgePresentedOutcomes("parent-1", expected), expected)
  assert.equal(board.get(finished.id).notificationState, "acknowledged")
  const acknowledgedRevision = board.revision
  assert.deepEqual(board.observePresentedOutcomes("parent-1", expected), [])
  assert.deepEqual(board.acknowledgePresentedOutcomes("parent-1", expected), [])
  assert.equal(board.revision, acknowledgedRevision)
  assert.equal(fingerprintCurrentOutcome(board.get(finished.id)), expected[0].fingerprint)
})

test("conditional transitions reject wrong, missing, pruned, pending, and omitted outcomes", async () => {
  const { board } = createHarness()
  const first = board.registerLaunch(launch({ hostTaskId: "host-task-1" }))
  const second = board.registerLaunch(launch({ hostTaskId: "host-task-2" }))
  const otherParent = board.registerLaunch(
    launch({ hostTaskId: "host-task-3", parentSessionId: "parent-2" })
  )
  for (const job of [first, second, otherParent]) {
    board.markTerminal(job.id, { state: "completed", resultSummary: `${job.id} result` })
  }
  const parentCapture = board.captureCurrentDelivery("parent-1")
  const otherCapture = board.captureCurrentDelivery("parent-2")
  const [firstEntry, secondEntry] = parentCapture.outcomes.map(({ job, fingerprint }) => ({
    jobId: job.id,
    fingerprint,
  }))
  const otherEntry = {
    jobId: otherParent.id,
    fingerprint: otherCapture.outcomes[0].fingerprint,
  }
  const wrongFingerprint = { jobId: first.id, fingerprint: "0".repeat(64) }
  const missing = { jobId: "missing", fingerprint: "f".repeat(64) }
  const initialRevision = board.revision

  assert.deepEqual(board.observePresentedOutcomes("parent-2", [firstEntry]), [])
  assert.deepEqual(board.observePresentedOutcomes("parent-1", [otherEntry]), [])
  assert.deepEqual(board.observePresentedOutcomes("parent-1", [wrongFingerprint]), [])
  assert.deepEqual(board.observePresentedOutcomes("parent-1", [missing]), [])
  assert.deepEqual(board.acknowledgePresentedOutcomes("parent-1", [firstEntry]), [])
  assert.equal(first.notificationState, "pending")
  assert.equal(second.notificationState, "pending")
  assert.equal(otherParent.notificationState, "pending")
  assert.equal(board.revision, initialRevision)

  assert.deepEqual(board.observePresentedOutcomes("parent-1", [firstEntry, secondEntry]), [
    firstEntry,
    secondEntry,
  ])
  assert.equal(first.notificationState, "injected")
  assert.equal(second.notificationState, "injected")
  const injectedRevision = board.revision

  assert.deepEqual(board.acknowledgePresentedOutcomes("parent-2", [firstEntry]), [])
  assert.deepEqual(board.acknowledgePresentedOutcomes("parent-1", [otherEntry]), [])
  assert.deepEqual(board.acknowledgePresentedOutcomes("parent-1", [wrongFingerprint]), [])
  assert.deepEqual(board.acknowledgePresentedOutcomes("parent-1", [missing]), [])
  assert.equal(first.notificationState, "injected")
  assert.equal(second.notificationState, "injected")
  assert.equal(board.revision, injectedRevision)

  assert.deepEqual(board.acknowledgePresentedOutcomes("parent-1", [firstEntry]), [firstEntry])
  assert.equal(first.notificationState, "acknowledged")
  assert.equal(second.notificationState, "injected", "an omitted injected job stays unresolved")

  assert.deepEqual(await board.prune({ maxAcknowledged: 0 }), [first])
  assert.equal(board.get(first.id), undefined)
  const prunedRevision = board.revision
  assert.deepEqual(board.observePresentedOutcomes("parent-1", [firstEntry]), [])
  assert.deepEqual(board.acknowledgePresentedOutcomes("parent-1", [firstEntry]), [])
  assert.equal(second.notificationState, "injected")
  assert.equal(board.revision, prunedRevision)
})

test("genuine equivalent-terminal backfill reopens every legacy notification state", async (t) => {
  const cases = [
    {
      notificationState: "pending",
      details: { resultSummary: "late pending result" },
    },
    {
      notificationState: "injected",
      details: { error: { code: "LATE", message: "late injected error" } },
    },
    {
      notificationState: "acknowledged",
      details: {
        resultSummary: "late acknowledged result",
        error: { code: "LATE", message: "late acknowledged error" },
      },
    },
  ]

  for (const [index, { notificationState, details }] of cases.entries()) {
    await t.test(notificationState, () => {
      const { board, setNow } = createHarness()
      const job = board.registerLaunch(launch())
      board.markTerminal(job.id, { state: "completed" })
      const oldEntry = {
        jobId: job.id,
        fingerprint: board.captureCurrentDelivery("parent-1").outcomes[0].fingerprint,
      }
      if (notificationState !== "pending") board.markInjected([job.id])
      if (notificationState === "acknowledged") board.acknowledgeInjected("parent-1")
      assert.equal(job.notificationState, notificationState)
      const terminalAt = job.terminalAt
      const revision = board.revision

      setNow(2_000 + index)
      board.markTerminal(job.id, { state: "completed", ...details })

      assert.equal(job.executionState, "completed")
      assert.equal(job.terminalAt, terminalAt)
      assert.equal(job.notificationState, "pending")
      for (const [field, value] of Object.entries(details)) assert.deepEqual(job[field], value)
      assert.equal(board.revision, revision + 1)
      const newFingerprint = fingerprintCurrentOutcome(job)
      assert.notEqual(newFingerprint, oldEntry.fingerprint)
      const backfilledRevision = board.revision
      assert.deepEqual(board.observePresentedOutcomes("parent-1", [oldEntry]), [])
      assert.deepEqual(board.acknowledgePresentedOutcomes("parent-1", [oldEntry]), [])
      assert.equal(job.notificationState, "pending")
      assert.equal(board.revision, backfilledRevision)

      const replacements = Object.fromEntries(
        Object.keys(details).map((field) => [
          field,
          field === "resultSummary" ? "replacement must not fill" : { code: "REPLACEMENT" },
        ])
      )
      board.markTerminal(job.id, { state: "completed", ...replacements })
      assert.equal(job.notificationState, "pending")
      assert.equal(fingerprintCurrentOutcome(job), newFingerprint)
      assert.equal(board.revision, backfilledRevision)

      const currentEntry = {
        jobId: job.id,
        fingerprint: board.captureCurrentDelivery("parent-1").outcomes[0].fingerprint,
      }
      assert.deepEqual(board.observePresentedOutcomes("parent-1", [currentEntry]), [currentEntry])
      assert.deepEqual(board.acknowledgePresentedOutcomes("parent-1", [currentEntry]), [
        currentEntry,
      ])
      assert.equal(job.notificationState, "acknowledged")
      const acknowledgedRevision = board.revision
      board.markTerminal(job.id, { state: "completed", ...replacements })
      assert.equal(job.notificationState, "acknowledged")
      assert.equal(fingerprintCurrentOutcome(job), newFingerprint)
      assert.equal(board.revision, acknowledgedRevision)
    })
  }
})

test("present empty and null outcome fields are not missing for backfill", async (t) => {
  const cases = [
    { state: "completed", field: "resultSummary", value: "", replacement: "replacement" },
    { state: "completed", field: "resultSummary", value: null, replacement: "replacement" },
    { state: "failed", field: "error", value: "", replacement: "replacement" },
    { state: "failed", field: "error", value: null, replacement: { message: "replacement" } },
  ]

  for (const { state, field, value, replacement } of cases) {
    await t.test(`${field} ${JSON.stringify(value)}`, () => {
      const { board } = createHarness()
      const job = board.registerLaunch(launch())
      board.markTerminal(job.id, { state, [field]: value })
      board.markInjected([job.id])
      board.acknowledgeInjected("parent-1")
      const fingerprint = fingerprintCurrentOutcome(job)
      const revision = board.revision

      board.markTerminal(job.id, { state, [field]: replacement })

      assert.equal(Object.hasOwn(job, field), true)
      assert.deepEqual(job[field], value)
      assert.equal(job.notificationState, "acknowledged")
      assert.equal(fingerprintCurrentOutcome(job), fingerprint)
      assert.equal(board.revision, revision)
    })
  }
})

test("a conflicting terminal state cannot backfill or reopen the sticky outcome", () => {
  const { board, setNow } = createHarness()
  const job = board.registerLaunch(launch())
  board.markTerminal(job.id, { state: "completed" })
  board.markInjected([job.id])
  board.acknowledgeInjected("parent-1")
  const terminalAt = job.terminalAt
  const fingerprint = fingerprintCurrentOutcome(job)
  const revision = board.revision

  setNow(5_000)
  board.markTerminal(job.id, {
    state: "failed",
    resultSummary: "conflicting result",
    error: "conflicting error",
  })

  assert.equal(job.executionState, "completed")
  assert.equal(job.terminalAt, terminalAt)
  assert.equal(job.resultSummary, undefined)
  assert.equal(job.error, undefined)
  assert.equal(job.notificationState, "acknowledged")
  assert.equal(fingerprintCurrentOutcome(job), fingerprint)
  assert.equal(board.revision, revision)
})

test("conditional current-outcome transitions preserve candidate protocol boundaries", async () => {
  const store = new MemoryStore({
    version: 2,
    revision: 0,
    jobs: [],
    parents: [],
    deliveries: [],
    checkpoints: [],
    tombstones: [],
  })
  const board = await JobBoard.open({ store })
  await board.activateCandidateParent("parent-1")
  const before = board.snapshot()
  const saveCount = store.saveCalls.length
  const protocolError = { code: "ERR_CANDIDATE_PROTOCOL_REQUIRED" }

  assert.throws(() => board.observePresentedOutcomes("parent-1", []), protocolError)
  assert.throws(() => board.acknowledgePresentedOutcomes("parent-1", []), protocolError)
  assert.deepEqual(board.snapshot(), before)
  assert.equal(store.saveCalls.length, saveCount)
  assert.equal(board.getParentProtocol("parent-1").mode, "candidate")
  await board.close()
})

test("restored injected outcomes are capturable without migration writes or schema changes", async () => {
  const snapshot = {
    version: 1,
    revision: 7,
    jobs: [
      terminalJob({
        notificationState: "injected",
        resultSummary: "restored injected result",
        revision: 7,
        updatedAt: 700,
        terminalAt: 700,
      }),
    ],
  }
  delete snapshot.jobs[0].semanticRevision
  const persistedBefore = clone(snapshot)
  const store = new MemoryStore(snapshot)
  const board = await JobBoard.open({ store })

  const capture = board.captureCurrentDelivery("parent-1")

  assert.deepEqual(capture.active, [])
  assert.equal(capture.outcomes.length, 1)
  assert.equal(capture.outcomes[0].job.id, "job-1")
  assert.equal(capture.outcomes[0].job.notificationState, "injected")
  assert.equal(capture.outcomes[0].job.resultSummary, "restored injected result")
  assert.match(capture.outcomes[0].fingerprint, FINGERPRINT_PATTERN)
  assert.equal(board.snapshot().version, 2)
  assert.equal(store.snapshot.version, 1)
  assert.deepEqual(store.snapshot, persistedBefore)
  assert.equal(store.saveCalls.length, 0)
  await board.close()
  assert.equal(store.saveCalls.length, 0)
})

test("current delivery capture does not activate or fall back from a candidate parent", async () => {
  const store = new MemoryStore({
    version: 2,
    revision: 0,
    jobs: [],
    parents: [],
    deliveries: [],
    checkpoints: [],
    tombstones: [],
  })
  const board = await JobBoard.open({ store })
  await board.activateCandidateParent("parent-1")
  const before = board.snapshot()
  const saveCount = store.saveCalls.length

  assert.throws(() => board.captureCurrentDelivery("parent-1"), {
    code: "ERR_CANDIDATE_PROTOCOL_REQUIRED",
  })
  assert.deepEqual(board.snapshot(), before)
  assert.equal(store.saveCalls.length, saveCount)
  assert.equal(board.getParentProtocol("parent-1").mode, "candidate")
  await board.close()
})
