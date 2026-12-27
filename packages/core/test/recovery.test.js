import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { JobBoard } from "../src/index.js"
import { CHECKPOINT_MANIFEST_KEY, validateCheckpoint } from "../src/job-board/checkpoint.js"

function clone(value) {
  return structuredClone(value)
}

class MemoryStore {
  constructor(snapshot = { version: 1, revision: 0, jobs: [] }) {
    this.filePath = snapshot?.filePath
    this.snapshot = clone(
      Number.isInteger(snapshot?.version) ? snapshot : { version: 1, revision: 0, jobs: [] }
    )
    this.saves = []
    this.flushCount = 0
    this.closed = false
  }

  async load() {
    if (this.filePath) {
      try {
        return JSON.parse(await fs.readFile(this.filePath, "utf8"))
      } catch (error) {
        if (error.code !== "ENOENT") throw error
      }
    }
    return clone(this.snapshot)
  }

  async save(snapshot) {
    this.snapshot = clone(snapshot)
    this.saves.push(clone(snapshot))
    if (this.filePath) await fs.writeFile(this.filePath, `${JSON.stringify(snapshot, null, 2)}\n`)
  }

  async flush() {
    this.flushCount += 1
  }

  async close() {
    await this.flush()
    this.closed = true
  }
}

function createJob(id, overrides = {}) {
  const number = id.match(/\d+$/)?.[0] || "1"
  return {
    id,
    host: "host-a",
    hostTaskId: `host-task-${number}`,
    parentSessionId: "parent-1",
    childName: `child-${number}`,
    alias: `exp-${number}`,
    agent: "explore",
    description: `Job ${number}`,
    executionState: "running",
    launchedAt: 1_000,
    updatedAt: 1_000,
    revision: Number(number),
    ...overrides,
  }
}

function snapshotWith(jobs, revision = 50) {
  return { version: 1, revision, jobs }
}

async function openBoard(snapshot, clock = () => 5_000) {
  const store = new MemoryStore(snapshot)
  const board = await JobBoard.open({
    store,
    clock,
    idGenerator: () => "generated-job",
  })
  return { board, store }
}

async function createTempDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), "omagents-recovery-"))
  t.after(async () => {
    await fs.rm(directory, { recursive: true, force: true })
  })
  return directory
}

test("open restores revision, indexes, pending outcomes, and alias uniqueness without saving", async () => {
  const running = createJob("job-1")
  const completed = createJob("job-2", {
    executionState: "completed",
    notificationState: "pending",
    resultSummary: "already done",
    terminalAt: 2_000,
    updatedAt: 2_000,
  })
  const { board, store } = await openBoard(snapshotWith([running, completed], 8))

  assert.equal(board.revision, 8)
  const restoredRunning = board.get("job-1")
  const restoredCompleted = board.get("exp-2")
  assert.deepEqual(restoredRunning, { ...running, semanticRevision: 0 })
  assert.deepEqual(restoredCompleted, { ...completed, semanticRevision: 0 })
  assert.deepEqual(board.listPendingOutcomes("parent-1"), [restoredCompleted])
  assert.equal(store.saves.length, 0)

  const duplicate = board.registerLaunch({
    host: running.host,
    hostTaskId: running.hostTaskId,
    parentSessionId: "changed-parent",
    agent: "changed",
  })
  assert.strictEqual(duplicate, restoredRunning)
  assert.equal(board.revision, 8)

  const launched = board.registerLaunch({
    host: "host-b",
    hostTaskId: "new-host-task",
    parentSessionId: "parent-2",
    agent: "explore",
  })
  assert.equal(launched.alias, "exp-3")
  assert.equal(board.revision, 9)
  await board.close()
})

test("missing child after restart becomes interrupted, not completed", async () => {
  const running = createJob("job-1")
  const { board, store } = await openBoard(snapshotWith([running]), () => 9_000)

  await board.reconcile({
    query: async () => ({ kind: "missing", reason: "host session not found" }),
  })

  const [job] = board.list()
  assert.equal(job.executionState, "interrupted")
  assert.equal(job.notificationState, "pending")
  assert.equal(job.terminalAt, 9_000)
  assert.deepEqual(job.error, {
    code: "HOST_MISSING",
    message: "host session not found",
  })
  assert.notEqual(job.executionState, "completed")
  assert.deepEqual(board.listPendingOutcomes("parent-1"), [job])
  assert.equal(store.saves.length, 1)
  assert.equal(store.saves[0].jobs[0].executionState, "interrupted")

  const recoveredRevision = board.revision
  await board.reconcile({
    query: async () => {
      throw new Error("terminal jobs must not be queried again")
    },
  })
  assert.equal(board.revision, recoveredRevision)
  assert.equal(job.notificationState, "pending")
  assert.equal(store.saves.length, 1)
  await board.close()
})

test("reconciliation preserves active jobs and applies only authoritative terminal outcomes", async () => {
  const jobs = [
    createJob("job-1"),
    createJob("job-2", { executionState: "cancelling", cancelRequestedAt: 2_000 }),
    createJob("job-3"),
    createJob("job-4", { executionState: "cancelling", cancelRequestedAt: 2_000 }),
    createJob("job-5", {
      executionState: "failed",
      notificationState: "injected",
      error: { message: "existing outcome" },
      terminalAt: 2_000,
      updatedAt: 2_000,
    }),
  ]
  const { board, store } = await openBoard(snapshotWith(jobs), () => 10_000)
  const queried = []
  const outcomes = new Map([
    ["job-1", { kind: "active" }],
    ["job-2", { kind: "active" }],
    ["job-3", { kind: "terminal", state: "completed", resultSummary: "finished" }],
    ["job-4", { kind: "terminal", state: "failed", error: { message: "failed" } }],
  ])

  await board.reconcile({
    query: async (job) => {
      queried.push(job.id)
      return outcomes.get(job.id)
    },
  })

  assert.deepEqual(queried, ["job-1", "job-2", "job-3", "job-4"])
  assert.equal(board.get("job-1").executionState, "running")
  assert.equal(board.get("job-2").executionState, "cancelling")
  assert.equal(board.get("job-2").cancelRequestedAt, 2_000)
  assert.equal(board.get("job-3").executionState, "completed")
  assert.equal(board.get("job-3").resultSummary, "finished")
  assert.equal(board.get("job-3").notificationState, "pending")
  assert.equal(board.get("job-4").executionState, "failed")
  assert.deepEqual(board.get("job-4").error, { message: "failed" })
  assert.equal(board.get("job-5").executionState, "failed")
  assert.equal(board.get("job-5").notificationState, "injected")
  assert.equal(board.get("job-5").revision, 5)
  assert.equal(board.revision, 52)
  assert.equal(store.saves.length, 2)
  await board.close()
})

test("unreadable and old-but-active jobs never become false completions", async () => {
  const jobs = [createJob("job-1", { launchedAt: 1 }), createJob("job-2")]
  const { board } = await openBoard(snapshotWith(jobs), () => 999_999_999)

  await board.reconcile({
    query: async (job) =>
      job.id === "job-1"
        ? { kind: "active" }
        : { kind: "unreadable", reason: "result file permissions denied" },
  })

  assert.equal(board.get("job-1").executionState, "running")
  assert.equal(board.get("job-1").notificationState, undefined)
  assert.equal(board.get("job-2").executionState, "interrupted")
  assert.equal(board.get("job-2").notificationState, "pending")
  assert.deepEqual(board.get("job-2").error, {
    code: "HOST_UNREADABLE",
    message: "result file permissions denied",
  })
  await board.close()
})

test("racing and repeated recovered outcomes keep the first result and one pending notice", async () => {
  const running = createJob("job-1")
  const { board, store } = await openBoard(snapshotWith([running]))
  const pendingQueries = []

  const query = () =>
    new Promise((resolve) => {
      pendingQueries.push(resolve)
    })
  const firstRecovery = board.reconcile({ query })
  const secondRecovery = board.reconcile({ query })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(pendingQueries.length, 2)

  pendingQueries[0]({ kind: "terminal", state: "completed", resultSummary: "first result" })
  pendingQueries[1]({ kind: "terminal", state: "failed", error: "late failure" })
  await Promise.all([firstRecovery, secondRecovery])

  const job = board.get("job-1")
  assert.equal(job.executionState, "completed")
  assert.equal(job.resultSummary, "first result")
  assert.equal(job.error, undefined)
  assert.equal(job.notificationState, "pending")
  assert.equal(board.revision, 51)
  assert.deepEqual(board.listPendingOutcomes("parent-1"), [job])
  assert.equal(store.saves.length, 1)

  board.markTerminal(job.id, { state: "failed", error: "another late failure" })
  board.markInjected([job.id, job.id])
  board.markInjected([job.id])
  assert.equal(job.notificationState, "injected")
  assert.equal(store.saves.length, 2)
  await board.close()
})

test("terminal and notification transitions enqueue immediate snapshots and close drains them", async () => {
  const { board, store } = await openBoard(undefined, () => 7_000)
  const job = board.registerLaunch({
    host: "host-a",
    hostTaskId: "host-task-new",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "flush outcome",
  })
  assert.equal(store.saves.at(-1).jobs[0].executionState, "running")

  board.requestCancellation(job.id)
  assert.equal(store.saves.at(-1).jobs[0].executionState, "cancelling")
  board.markTerminal(job.id, { state: "cancelled", resultSummary: "cancelled by request" })
  assert.equal(store.saves.at(-1).jobs[0].executionState, "cancelled")
  assert.equal(store.saves.at(-1).jobs[0].notificationState, "pending")

  board.markInjected([job.id])
  assert.equal(store.saves.at(-1).jobs[0].notificationState, "injected")
  board.acknowledgeInjected("parent-1")
  assert.equal(store.saves.at(-1).jobs[0].notificationState, "acknowledged")

  await board.close()
  await board.close()
  assert.equal(store.closed, true)
  assert.equal(store.snapshot.jobs[0].notificationState, "acknowledged")
  assert.equal(store.flushCount >= 1, true)
})

test("an empty terminal resultSummary is durable through flush, close, and reopen", async (t) => {
  const directory = await createTempDirectory(t)
  const filePath = join(directory, "jobs.json")
  const store = new MemoryStore({ filePath, clock: () => 7_000 })
  const board = await JobBoard.open({
    store,
    clock: () => 7_000,
    idGenerator: () => "job-empty-result",
  })
  const job = board.registerLaunch({
    host: "host-a",
    hostTaskId: "host-task-empty-result",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "persist an empty result",
  })
  await board.flush()

  board.markTerminal(job.id, { state: "completed", resultSummary: "" })
  await board.flush()
  await board.close()

  const persisted = JSON.parse(await fs.readFile(filePath, "utf8"))
  assert.equal(persisted.jobs[0].executionState, "completed")
  assert.equal(persisted.jobs[0].notificationState, "pending")
  assert.equal(persisted.jobs[0].resultSummary, "")

  const reopenedStore = new MemoryStore({ filePath, clock: () => 8_000 })
  const reopened = await JobBoard.open({ store: reopenedStore, clock: () => 8_000 })
  assert.equal(reopened.get(job.id).executionState, "completed")
  assert.equal(reopened.get(job.id).notificationState, "pending")
  assert.equal(reopened.get(job.id).resultSummary, "")
  await reopened.close()
})

test("transition serialization failures surface through flush, close, and diagnostics", async (t) => {
  const directory = await createTempDirectory(t)
  const filePath = join(directory, "jobs.json")
  const store = new MemoryStore({ filePath, clock: () => 7_000 })
  const board = await JobBoard.open({
    store,
    clock: () => 7_000,
    idGenerator: () => "job-unserializable-result",
  })
  const job = board.registerLaunch({
    host: "host-a",
    hostTaskId: "host-task-unserializable-result",
    parentSessionId: "parent-1",
    agent: "explore",
  })
  await board.flush()

  board.markTerminal(job.id, { state: "failed", error: { value: 1n } })
  assert.equal(job.executionState, "failed", "the synchronous transition API is preserved")
  await assert.rejects(board.flush(), /BigInt/)
  await assert.rejects(board.close(), /BigInt/)
  await assert.rejects(board.close(), /BigInt/)

  const diagnostic = board.diagnostics.find((entry) => entry.cause?.message.includes("BigInt"))
  assert.equal(diagnostic.code, "ERR_JOB_BOARD_PERSIST")
  assert.match(diagnostic.cause.message, /BigInt/)
  const persisted = JSON.parse(await fs.readFile(filePath, "utf8"))
  assert.equal(persisted.jobs[0].executionState, "running")
  assert.equal(persisted.jobs[0].notificationState, undefined)
})

test("JobBoard retains rejected writes even when an injected store flush succeeds", async () => {
  const { board, store } = await openBoard()
  const originalSave = store.save.bind(store)
  store.save = () => Promise.reject(new Error("injected store rejection"))
  const job = board.registerLaunch({
    host: "host-a",
    hostTaskId: "host-task-rejected-write",
    parentSessionId: "parent-1",
    agent: "explore",
  })

  await assert.rejects(board.flush(), /injected store rejection/)
  assert.equal(
    board.diagnostics.some((entry) => entry.cause?.message === "injected store rejection"),
    true
  )

  store.save = originalSave
  board.markTerminal(job.id, { state: "completed", resultSummary: "recovered write" })
  await assert.rejects(board.flush(), /injected store rejection/)
  assert.equal(store.snapshot.jobs[0].executionState, "completed")
  await assert.rejects(board.close(), /injected store rejection/)
})

test("equivalent terminal backfill is revisioned, persisted, and restored", async () => {
  const { board, store } = await openBoard(undefined, () => 7_000)
  const job = board.registerLaunch({
    host: "host-a",
    hostTaskId: "host-task-late-detail",
    parentSessionId: "parent-1",
    agent: "explore",
  })
  board.markTerminal(job.id, { state: "completed" })
  const terminalRevision = board.revision
  const savesBeforeBackfill = store.saves.length

  board.markTerminal(job.id, { state: "completed", resultSummary: "persisted late result" })
  assert.equal(board.revision, terminalRevision + 1)
  assert.equal(job.revision, terminalRevision + 1)
  assert.equal(store.saves.length, savesBeforeBackfill + 1)
  assert.equal(store.saves.at(-1).jobs[0].resultSummary, "persisted late result")
  assert.equal(store.saves.at(-1).jobs[0].terminalAt, job.terminalAt)
  await board.close()

  const reopened = await openBoard(store.snapshot, () => 8_000)
  assert.equal(reopened.board.get(job.id).resultSummary, "persisted late result")
  assert.equal(reopened.board.get(job.id).executionState, "completed")
  assert.equal(reopened.board.get(job.id).notificationState, "pending")
  await reopened.board.close()
})

test("candidate reconciliation awaits semantic recovery while legacy recovery stays event-free", async () => {
  const jobs = [
    createJob("job-1"),
    createJob("job-2", { executionState: "cancelling", cancelRequestedAt: 2_000 }),
    createJob("job-3", { parentSessionId: "parent-2" }),
  ]
  const { board, store } = await openBoard(snapshotWith(jobs), () => 10_000)
  await board.activateCandidateParent("parent-1")
  assert.deepEqual(
    board.listSemanticEvents("parent-1").map((event) => event.kind),
    ["launched", "cancelling"]
  )

  await board.reconcile({
    query: async (job) => {
      if (job.id === "job-1") {
        return { kind: "terminal", state: "completed", resultSummary: "recovered result" }
      }
      if (job.id === "job-2") return { kind: "missing", reason: "host session not found" }
      return { kind: "terminal", state: "failed", error: { message: "legacy failure" } }
    },
  })

  assert.equal(board.get("job-1").executionState, "completed")
  assert.equal(board.get("job-1").resultSummary, "recovered result")
  assert.equal(board.get("job-1").semanticRevision, 3)
  assert.equal(board.get("job-1").outcomeRevision, 3)
  assert.equal(board.get("job-2").executionState, "interrupted")
  assert.equal(board.get("job-2").semanticRevision, 4)
  assert.equal(board.get("job-2").outcomeRevision, 4)
  assert.deepEqual(board.get("job-2").error, {
    code: "HOST_MISSING",
    message: "host session not found",
  })
  assert.equal(board.get("job-3").executionState, "failed")
  assert.equal(board.get("job-3").semanticRevision, 0)
  assert.equal(board.get("job-3").notificationState, "pending")
  assert.deepEqual(
    board.listSemanticEvents("parent-1").map((event) => [event.semanticRevision, event.kind]),
    [
      [1, "launched"],
      [2, "cancelling"],
      [3, "terminal"],
      [4, "terminal"],
    ]
  )
  assert.deepEqual(board.listSemanticEvents("parent-2"), [])
  assert.equal(store.saves.length, 4)
  assert.equal(store.flushCount, 4)
  const revision = board.revision

  await board.reconcile({
    query: async () => {
      throw new Error("settled jobs and other parents must not be queried again")
    },
  })
  assert.equal(board.revision, revision)
  assert.equal(store.saves.length, 4)
  assert.equal(board.listSemanticEvents("parent-1").length, 4)
  await board.close()
})

test("candidate reconciliation and native observations cannot resurrect tombstones", async () => {
  const snapshot = {
    version: 2,
    revision: 2,
    jobs: [],
    parents: [
      {
        parentSessionId: "parent-1",
        mode: "candidate",
        nextSemanticRevision: 2,
        checkpointSequence: 0,
        activatedAt: 100,
      },
    ],
    deliveries: [],
    checkpoints: [],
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
  const { board, store } = await openBoard(snapshot)
  let queries = 0
  await board.reconcile({
    query: async () => {
      queries += 1
      return { kind: "terminal", state: "completed" }
    },
  })
  const late = await board.appendSemanticEvent({
    type: "terminal",
    idOrAlias: "old-job",
    state: "completed",
    resultSummary: "must not recreate a pruned identity",
  })

  assert.equal(queries, 0)
  assert.equal(late.job, undefined)
  assert.equal(late.event, undefined)
  assert.equal(board.get("old-job"), undefined)
  assert.equal(board.list().length, 0)
  assert.deepEqual(board.listSemanticEvents("parent-1"), [])
  assert.equal(board.revision, 2)
  assert.equal(store.saves.length, 0)
  await board.close()
})

test("candidate save failure emits no durable listener and blocks until reopen", async () => {
  const { board, store } = await openBoard(snapshotWith([createJob("job-1")]))
  await board.activateCandidateParent("parent-1")
  const listeners = []
  board.subscribe((event) => listeners.push(event))
  const failure = new Error("injected semantic save failure")
  store.save = () => Promise.reject(failure)

  await assert.rejects(
    board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: "job-1",
      state: "completed",
      resultSummary: "not durable",
    }),
    /injected semantic save failure/
  )
  assert.deepEqual(listeners, [])
  assert.equal(store.saves.length, 1)
  const blockedSnapshot = board.snapshot()

  await assert.rejects(
    board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: "job-1",
      state: "completed",
      resultSummary: "still blocked",
    }),
    /injected semantic save failure/
  )
  await assert.rejects(board.activateCandidateParent("parent-1"), /injected semantic save failure/)
  assert.deepEqual(board.snapshot(), blockedSnapshot)
  assert.equal(store.saves.length, 1)
  assert.deepEqual(listeners, [])
  await assert.rejects(board.close(), /injected semantic save failure/)

  const reopened = await openBoard(store.snapshot)
  assert.equal(reopened.board.get("job-1").executionState, "running")
  assert.equal(reopened.board.get("job-1").semanticRevision, 1)
  assert.equal(reopened.board.get("job-1").outcomeRevision, undefined)
  assert.equal(reopened.board.getParentProtocol("parent-1").nextSemanticRevision, 2)
  assert.deepEqual(
    reopened.board.listSemanticEvents("parent-1").map((event) => event.kind),
    ["launched"]
  )
  await reopened.board.close()
})

test("candidate flush failure emits no durable listener and reopen exposes the actual write", async () => {
  const { board, store } = await openBoard(snapshotWith([createJob("job-1")]))
  await board.activateCandidateParent("parent-1")
  const listeners = []
  board.subscribe((event) => listeners.push(event))
  const originalFlush = store.flush.bind(store)
  const failure = new Error("injected semantic flush failure")
  let failFlush = true
  store.flush = async () => {
    await originalFlush()
    if (failFlush) {
      failFlush = false
      throw failure
    }
  }

  await assert.rejects(
    board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: "job-1",
      state: "completed",
      resultSummary: "written before the failed flush",
    }),
    /injected semantic flush failure/
  )
  assert.deepEqual(listeners, [])
  assert.equal(store.saves.length, 2)
  const blockedSnapshot = board.snapshot()
  await assert.rejects(
    board.appendSemanticEvent({ type: "cancellation", idOrAlias: "job-1" }),
    /injected semantic flush failure/
  )
  assert.deepEqual(board.snapshot(), blockedSnapshot)
  assert.equal(store.saves.length, 2)
  assert.deepEqual(listeners, [])
  await assert.rejects(board.close(), /injected semantic flush failure/)

  const reopened = await openBoard(store.snapshot)
  assert.equal(reopened.board.get("job-1").executionState, "completed")
  assert.equal(reopened.board.get("job-1").resultSummary, "written before the failed flush")
  assert.equal(reopened.board.get("job-1").semanticRevision, 2)
  assert.equal(reopened.board.get("job-1").outcomeRevision, 2)
  assert.deepEqual(
    reopened.board.listSemanticEvents("parent-1").map((event) => event.kind),
    ["launched", "terminal"]
  )
  await reopened.board.close()
})

test("candidate listeners run only after the semantic flush succeeds", async () => {
  const { board, store } = await openBoard(snapshotWith([createJob("job-1")]))
  await board.activateCandidateParent("parent-1")
  const listeners = []
  board.subscribe((event) => listeners.push(event))
  const originalFlush = store.flush.bind(store)
  let blockFlush = true
  let releaseFlush
  store.flush = async () => {
    await originalFlush()
    if (blockFlush) await new Promise((resolve) => (releaseFlush = resolve))
  }

  const pending = board.appendSemanticEvent({ type: "cancellation", idOrAlias: "job-1" })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(store.saves.length, 2)
  assert.deepEqual(listeners, [])
  assert.equal(board.getParentProtocol("parent-1").nextSemanticRevision, 3)

  blockFlush = false
  releaseFlush()
  const committed = await pending
  assert.equal(committed.event.kind, "cancelling")
  assert.equal(listeners.length, 1)
  assert.equal(listeners[0].jobId, "job-1")
  assert.equal(listeners[0].revision, board.get("job-1").revision)
  await board.close()
})

test("every public job mutation rejects after close without changing board state", async () => {
  const jobs = [
    createJob("job-1"),
    createJob("job-2", {
      executionState: "completed",
      notificationState: "pending",
      terminalAt: 2_000,
    }),
    createJob("job-3", {
      executionState: "failed",
      notificationState: "injected",
      terminalAt: 2_000,
    }),
    createJob("job-4", {
      executionState: "completed",
      notificationState: "acknowledged",
      terminalAt: 2_000,
    }),
  ]
  const { board, store } = await openBoard(snapshotWith(jobs))
  await Promise.all([board.close(), board.close()])
  const recordsBefore = clone(board.list())
  const revisionBefore = board.revision
  const saveCountBefore = store.saves.length
  const mutations = [
    () =>
      board.registerLaunch({
        host: "host-b",
        hostTaskId: "post-close-launch",
        parentSessionId: "parent-1",
        agent: "explore",
      }),
    () => board.requestCancellation("job-1"),
    () => board.markTerminal("job-1", { state: "completed", resultSummary: "too late" }),
    () => board.markInjected(["job-2"]),
    () => board.acknowledgeInjected("parent-1"),
    () => board.prune({ maxAcknowledged: 0 }),
  ]

  for (const mutate of mutations) assert.throws(mutate, /closed/i)
  await assert.rejects(board.reconcile({ query: async () => ({ kind: "active" }) }), /closed/i)

  assert.deepEqual(board.list(), recordsBefore)
  assert.equal(board.revision, revisionBefore)
  assert.equal(store.saves.length, saveCountBefore)
  assert.equal(board.get("post-close-launch"), undefined)
})

test("retention evicts only bounded acknowledged terminal history", async () => {
  const jobs = [
    createJob("job-1"),
    createJob("job-2", { executionState: "cancelling", cancelRequestedAt: 2_000 }),
    createJob("job-3", {
      executionState: "completed",
      notificationState: "pending",
      terminalAt: 2_000,
    }),
    createJob("job-4", {
      executionState: "failed",
      notificationState: "injected",
      terminalAt: 2_000,
    }),
    createJob("job-5", {
      executionState: "completed",
      notificationState: "acknowledged",
      terminalAt: 2_000,
      updatedAt: 2_000,
    }),
    createJob("job-6", {
      executionState: "failed",
      notificationState: "acknowledged",
      terminalAt: 3_000,
      updatedAt: 3_000,
    }),
  ]
  const { board, store } = await openBoard(snapshotWith(jobs))

  const removed = await board.prune({ maxAcknowledged: 1 })

  assert.deepEqual(
    removed.map((job) => job.id),
    ["job-5"]
  )
  assert.deepEqual(
    board.list().map((job) => job.id),
    ["job-1", "job-2", "job-3", "job-4", "job-6"]
  )
  assert.equal(board.get("exp-5"), undefined)
  assert.equal(board.revision, 51)
  assert.deepEqual(store.saves.at(-1).jobs, board.list())

  assert.deepEqual(await board.prune({ maxAcknowledged: 1 }), [])
  assert.equal(board.revision, 51)
  assert.equal(store.saves.length, 1)
  await board.close()
})

test("open validates restored records from any injected store", async (t) => {
  const invalidSnapshots = [
    ["unknown execution state", snapshotWith([createJob("job-1", { executionState: "done" })])],
    [
      "terminal notification missing",
      snapshotWith([createJob("job-1", { executionState: "completed", terminalAt: 2_000 })]),
    ],
    [
      "duplicate aliases",
      snapshotWith([createJob("job-1"), createJob("job-2", { alias: "exp-1" })]),
    ],
    [
      "ID and alias collision",
      snapshotWith([createJob("job-1"), createJob("job-2", { alias: "job-1" })]),
    ],
    [
      "duplicate host task identity",
      snapshotWith([createJob("job-1"), createJob("job-2", { hostTaskId: "host-task-1" })]),
    ],
  ]

  for (const [name, snapshot] of invalidSnapshots) {
    await t.test(name, async () => {
      await assert.rejects(JobBoard.open({ store: new MemoryStore(snapshot) }), /job|snapshot/i)
    })
  }
})

test("equivalent board persistence failures coalesce into one diagnostic", async () => {
  const store = new MemoryStore()
  let nextId = 0
  let now = 9_000
  const board = await JobBoard.open({
    store,
    clock: () => now,
    idGenerator: () => `coalesced-${nextId++}`,
  })
  let firstCause
  store.save = () => {
    const error = new Error("persistent write failure")
    firstCause ??= error
    return Promise.reject(error)
  }

  for (let index = 0; index < 5; index += 1) {
    now = 9_000 + index
    board.registerLaunch({
      host: "host-a",
      hostTaskId: `coalesced-${index}`,
      parentSessionId: "parent-1",
      agent: "explore",
    })
    await assert.rejects(board.flush(), /persistent write failure/)
  }

  const diagnostics = board.diagnostics.filter((entry) => entry.code === "ERR_JOB_BOARD_PERSIST")
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0].occurrences, 5)
  assert.equal(diagnostics[0].lastAt, 9_004)
  assert.equal(diagnostics[0].cause, firstCause)
})

test("board persistence diagnostics stay capped", async () => {
  const store = new MemoryStore()
  let nextId = 0
  let nextFailure = 0
  const board = await JobBoard.open({
    store,
    clock: () => 9_000,
    idGenerator: () => `capped-${nextId++}`,
  })
  store.save = () => Promise.reject(new Error(`distinct failure ${nextFailure++}`))

  for (let index = 0; index < 105; index += 1) {
    board.registerLaunch({
      host: "host-a",
      hostTaskId: `capped-${index}`,
      parentSessionId: "parent-1",
      agent: "explore",
    })
    await assert.rejects(board.flush(), /distinct failure/)
  }

  assert.equal(board.diagnostics.length, 100)
})

const REAL_CONTEXT = { modelRef: "model-a", hostVersion: "host-a", compactionEpoch: "epoch-a" }
const REAL_PROOF = { hashAlgorithm: "sha256", requestHash: "a".repeat(64) }

function realAttemptId(number) {
  return String(number).padStart(36, "0")
}

async function openRealBoard(filePath) {
  const store = new MemoryStore({ filePath, clock: () => 8_000 })
  const board = await JobBoard.open({ store, clock: () => 8_000, idGenerator: () => "real-job" })
  return { board, store }
}

async function setupRealCandidate(t, jobs = [createJob("job-1")]) {
  const directory = await createTempDirectory(t)
  const filePath = join(directory, "job-board.json")
  await fs.writeFile(filePath, `${JSON.stringify(snapshotWith(jobs), null, 2)}\n`, "utf8")
  const { board, store } = await openRealBoard(filePath)
  await board.activateCandidateParent("parent-1")
  return { board, store, filePath, event: board.listSemanticEvents("parent-1")[0] }
}

function realIdentity(board, eventId, overrides = {}) {
  const event = board
    .listSemanticEvents("parent-1")
    .find((delivery) => delivery.eventId === eventId)
  const segment = event.segments[0]
  const attempt = segment.attempts.find((entry) => entry.attemptId === segment.currentAttemptId)
  return {
    parentSessionId: event.parentSessionId,
    eventId,
    semanticRevision: event.semanticRevision,
    semanticHash: event.semanticHash,
    segmentIndex: 0,
    segmentCount: 1,
    generation: event.generation,
    attemptId: attempt.attemptId,
    messageId: attempt.messageId ?? null,
    payloadHash: attempt.payloadHash,
    ...overrides,
  }
}

async function prepareRealAttempt(board, eventId, number) {
  const prepared = await board.prepareAttempt({
    parentSessionId: "parent-1",
    eventId,
    segmentIndex: 0,
    attemptId: realAttemptId(number),
  })
  assert.ok(prepared)
  return prepared
}

async function admitRealAttempt(board, eventId, number) {
  await board.recordAdmission({
    parentSessionId: "parent-1",
    eventId,
    segmentIndex: 0,
    attemptId: realAttemptId(number),
    outcome: { status: "admitted", messageId: `real-message-${number}` },
  })
  return realIdentity(board, eventId)
}

function failNextRealSave(store, message) {
  const originalSave = store.save.bind(store)
  let fail = true
  store.save = (snapshot) => {
    if (!fail) return originalSave(snapshot)
    fail = false
    return Promise.reject(new Error(message))
  }
}

function failNextRealFlushAfterSave(store, message) {
  const originalFlush = store.flush.bind(store)
  let fail = true
  store.flush = async () => {
    await originalFlush()
    if (!fail) return
    fail = false
    throw new Error(message)
  }
}

async function readRealSnapshot(filePath) {
  return JSON.parse(await fs.readFile(filePath, "utf8"))
}

function assertRealFlushDiagnostic(board, message) {
  const diagnostics = board.diagnostics.filter(
    (entry) => entry.code === "ERR_JOB_BOARD_PERSIST" && entry.cause?.message === message
  )
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0].operation, "flush")
  assert.equal(diagnostics[0].occurrences, 1)
}

test("real store preparation save failure returns no dispatch payload and reopens unattempted", async (t) => {
  const { board, store, filePath, event } = await setupRealCandidate(t)
  const listeners = []
  board.subscribe((notice) => listeners.push(notice))
  failNextRealSave(store, "prepare durable boundary failure")

  await assert.rejects(
    board.prepareAttempt({
      parentSessionId: "parent-1",
      eventId: event.eventId,
      segmentIndex: 0,
      attemptId: realAttemptId(1),
    }),
    /prepare durable boundary failure/
  )
  assert.deepEqual(listeners, [])
  const persisted = await readRealSnapshot(filePath)
  assert.equal(persisted.deliveries[0].state, "pending")
  assert.equal(persisted.deliveries[0].segments[0].attempts.length, 0)
  assert.equal(persisted.deliveries[0].segments[0].currentAttemptId, undefined)

  const restarted = await openRealBoard(filePath)
  assert.deepEqual(
    await restarted.board.beginRecoveryPass("parent-1", { trigger: "setup", ...REAL_CONTEXT }),
    [{ eventId: event.eventId, segmentIndex: 0, generation: 0 }]
  )
  await prepareRealAttempt(restarted.board, event.eventId, 2)
  const recovered = restarted.board.listSemanticEvents("parent-1")[0]
  assert.equal(recovered.semanticRevision, event.semanticRevision)
  assert.equal(recovered.segments[0].attempts.length, 1)
  assert.equal(recovered.segments[0].currentAttemptId, realAttemptId(2))
  assert.equal(restarted.board.getParentProtocol("parent-1").nextSemanticRevision, 2)
  await restarted.board.close()
})

test("real store recovers a semantic commit before preparation at the same revision", async (t) => {
  const { board, filePath, event } = await setupRealCandidate(t)
  assert.equal(event.state, "pending")
  assert.equal(event.segments[0].attempts.length, 0)
  await board.close()

  const restarted = await openRealBoard(filePath)
  assert.deepEqual(
    await restarted.board.beginRecoveryPass("parent-1", { trigger: "setup", ...REAL_CONTEXT }),
    [{ eventId: event.eventId, segmentIndex: 0, generation: 0 }]
  )
  await prepareRealAttempt(restarted.board, event.eventId, 1)
  const recovered = restarted.board.listSemanticEvents("parent-1")[0]
  assert.equal(recovered.semanticRevision, event.semanticRevision)
  assert.equal(recovered.semanticHash, event.semanticHash)
  assert.equal(restarted.board.getParentProtocol("parent-1").nextSemanticRevision, 2)
  await restarted.board.close()
})

test("real store replaces prepared and admitted-but-undelivered attempts without memory ack", async (t) => {
  const { board, filePath, event } = await setupRealCandidate(t)
  await prepareRealAttempt(board, event.eventId, 1)
  const preparedIdentity = realIdentity(board, event.eventId)
  await board.close()

  let restarted = await openRealBoard(filePath)
  assert.equal(restarted.board.listSemanticEvents("parent-1")[0].state, "pending")
  assert.equal(
    await restarted.board.acknowledgeSegmentAttempt({
      ...preparedIdentity,
      messageId: "unrecorded-message",
      proof: REAL_PROOF,
    }),
    false
  )
  assert.deepEqual(
    await restarted.board.beginRecoveryPass("parent-1", { trigger: "setup", ...REAL_CONTEXT }),
    [{ eventId: event.eventId, segmentIndex: 0, generation: 0 }]
  )
  await prepareRealAttempt(restarted.board, event.eventId, 2)
  const admittedIdentity = await admitRealAttempt(restarted.board, event.eventId, 2)
  await restarted.board.close()

  restarted = await openRealBoard(filePath)
  assert.equal(restarted.board.listSemanticEvents("parent-1")[0].state, "pending")
  assert.equal(
    await restarted.board.acknowledgeSegmentAttempt({ ...admittedIdentity, proof: REAL_PROOF }),
    false
  )
  await prepareRealAttempt(restarted.board, event.eventId, 3)
  const current = restarted.board.listSemanticEvents("parent-1")[0]
  assert.equal(current.semanticRevision, event.semanticRevision)
  assert.equal(current.segments[0].attempts.length, 1)
  assert.equal(current.segments[0].currentAttemptId, realAttemptId(3))
  assert.equal(restarted.board.getParentProtocol("parent-1").nextSemanticRevision, 2)
  await restarted.board.close()
})

test("real store recovers unknown admission conservatively and rejects ambiguous delivery", async (t) => {
  const { board, filePath, event } = await setupRealCandidate(t)
  await prepareRealAttempt(board, event.eventId, 1)
  await board.recordAdmission({
    parentSessionId: "parent-1",
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId: realAttemptId(1),
    outcome: { status: "unknown" },
  })
  const unknownIdentity = realIdentity(board, event.eventId, { messageId: "host-message" })
  await board.close()

  const restarted = await openRealBoard(filePath)
  const before = restarted.board.snapshot()
  assert.equal(
    await restarted.board.markSegmentDelivered({
      ...unknownIdentity,
      payloadHash: "0".repeat(64),
    }),
    false
  )
  assert.deepEqual(restarted.board.snapshot(), before)
  assert.deepEqual(
    await restarted.board.beginRecoveryPass("parent-1", { trigger: "setup", ...REAL_CONTEXT }),
    [{ eventId: event.eventId, segmentIndex: 0, generation: 0 }]
  )
  await prepareRealAttempt(restarted.board, event.eventId, 2)
  assert.equal(await restarted.board.markSegmentDelivered(unknownIdentity), false)
  assert.equal(restarted.board.getParentProtocol("parent-1").nextSemanticRevision, 2)
  await restarted.board.close()
})

test("real store correlates admission before message-ID save only by the exact envelope", async (t) => {
  const { board, filePath, event } = await setupRealCandidate(t)
  await prepareRealAttempt(board, event.eventId, 1)
  const preparedIdentity = realIdentity(board, event.eventId, {
    messageId: "returned-host-message",
  })
  await board.close()

  const restarted = await openRealBoard(filePath)
  assert.equal(
    await restarted.board.markSegmentDelivered({
      ...preparedIdentity,
      payloadHash: "0".repeat(64),
    }),
    false
  )
  assert.equal(await restarted.board.markSegmentDelivered(preparedIdentity), true)
  const current = restarted.board.listSemanticEvents("parent-1")[0]
  assert.equal(current.state, "injected")
  assert.equal(current.segments[0].attempts[0].admission, "admitted")
  assert.equal(current.segments[0].attempts[0].messageId, "returned-host-message")
  assert.equal(
    await restarted.board.acknowledgeSegmentAttempt({
      ...realIdentity(restarted.board, event.eventId),
      proof: REAL_PROOF,
    }),
    true
  )
  await restarted.board.close()
})

test("real store delivered evidence save failure reopens pending without memory ack", async (t) => {
  const { board, store, filePath, event } = await setupRealCandidate(t)
  await prepareRealAttempt(board, event.eventId, 1)
  const identity = await admitRealAttempt(board, event.eventId, 1)
  failNextRealSave(store, "injected durable boundary failure")

  await assert.rejects(board.markSegmentDelivered(identity), /injected durable boundary failure/)
  const persisted = await readRealSnapshot(filePath)
  assert.equal(persisted.deliveries[0].state, "pending")
  assert.equal(persisted.deliveries[0].segments[0].attempts[0].deliveredAt, undefined)

  const restarted = await openRealBoard(filePath)
  assert.equal(restarted.board.listSemanticEvents("parent-1")[0].state, "pending")
  assert.equal(
    await restarted.board.acknowledgeSegmentAttempt({ ...identity, proof: REAL_PROOF }),
    false
  )
  await prepareRealAttempt(restarted.board, event.eventId, 2)
  assert.equal(
    await restarted.board.acknowledgeSegmentAttempt({ ...identity, proof: REAL_PROOF }),
    false
  )
  assert.equal(restarted.board.getParentProtocol("parent-1").nextSemanticRevision, 2)
  await restarted.board.close()
})

test("real store acknowledgement save failure reopens unacknowledged and permits replacement", async (t) => {
  const { board, store, filePath, event } = await setupRealCandidate(t)
  await prepareRealAttempt(board, event.eventId, 1)
  const identity = await admitRealAttempt(board, event.eventId, 1)
  assert.equal(await board.markSegmentDelivered(identity), true)
  failNextRealSave(store, "ack durable boundary failure")

  await assert.rejects(
    board.acknowledgeSegmentAttempt({ ...identity, proof: REAL_PROOF }),
    /ack durable boundary failure/
  )
  const persisted = await readRealSnapshot(filePath)
  assert.equal(persisted.deliveries[0].state, "injected")
  assert.equal(persisted.deliveries[0].segments[0].attempts[0].acknowledgedAt, undefined)

  const restarted = await openRealBoard(filePath)
  assert.equal(restarted.board.listSemanticEvents("parent-1")[0].state, "injected")
  assert.equal(restarted.board.listSemanticEvents("parent-1")[0].segments[0].state, "injected")
  await prepareRealAttempt(restarted.board, event.eventId, 2)
  assert.equal(
    await restarted.board.acknowledgeSegmentAttempt({ ...identity, proof: REAL_PROOF }),
    false
  )
  assert.equal(restarted.board.getParentProtocol("parent-1").nextSemanticRevision, 2)
  await restarted.board.close()
})

test("real store capacity barrier save failure leaves conservative ordinary recovery", async (t) => {
  const { board, store, filePath, event } = await setupRealCandidate(t)
  await prepareRealAttempt(board, event.eventId, 1)
  await board.recordAdmission({
    parentSessionId: "parent-1",
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId: realAttemptId(1),
    outcome: { status: "failed" },
  })
  const identity = realIdentity(board, event.eventId)
  failNextRealSave(store, "capacity barrier durable boundary failure")

  await assert.rejects(
    board.blockCurrentAttempt(identity, { kind: "capacity", ...REAL_CONTEXT }),
    /capacity barrier durable boundary failure/
  )
  assert.equal(
    board.diagnostics.some((entry) => entry.code === "ERR_EVENT_CAPACITY"),
    false
  )
  const persisted = await readRealSnapshot(filePath)
  assert.equal(persisted.deliveries[0].segments[0].retryBarrier.kind, "ordinary-failure")

  const restarted = await openRealBoard(filePath)
  assert.equal(
    restarted.board.listSemanticEvents("parent-1")[0].segments[0].retryBarrier.kind,
    "ordinary-failure"
  )
  assert.deepEqual(
    await restarted.board.beginRecoveryPass("parent-1", { trigger: "setup", ...REAL_CONTEXT }),
    [{ eventId: event.eventId, segmentIndex: 0, generation: 0 }]
  )
  await prepareRealAttempt(restarted.board, event.eventId, 2)
  assert.equal(restarted.board.getParentProtocol("parent-1").nextSemanticRevision, 2)
  await restarted.board.close()
})

test("real store delivered save followed by flush rejection reopens durable injected evidence", async (t) => {
  const { board, store, filePath, event } = await setupRealCandidate(t)
  await prepareRealAttempt(board, event.eventId, 1)
  const identity = await admitRealAttempt(board, event.eventId, 1)
  const listeners = []
  board.subscribe((notice) => listeners.push(notice))
  const message = "delivered post-save flush failure"
  failNextRealFlushAfterSave(store, message)

  await assert.rejects(board.markSegmentDelivered(identity), new RegExp(message))
  assert.deepEqual(listeners, [])
  const persisted = await readRealSnapshot(filePath)
  assert.equal(persisted.deliveries[0].state, "injected")
  assert.equal(persisted.deliveries[0].segments[0].state, "injected")
  assert.equal(persisted.deliveries[0].segments[0].attempts[0].deliveredAt, 8_000)
  assertRealFlushDiagnostic(board, message)

  const blockedSnapshot = board.snapshot()
  await assert.rejects(board.markSegmentDelivered(identity), new RegExp(message))
  assert.deepEqual(board.snapshot(), blockedSnapshot)
  assert.deepEqual(listeners, [])
  await assert.rejects(board.close(), new RegExp(message))
  assertRealFlushDiagnostic(board, message)

  const restarted = await openRealBoard(filePath)
  assert.equal(restarted.board.listSemanticEvents("parent-1")[0].state, "injected")
  assert.equal(
    restarted.board.listSemanticEvents("parent-1")[0].segments[0].attempts[0].deliveredAt,
    8_000
  )
  assert.equal(
    await restarted.board.acknowledgeSegmentAttempt({ ...identity, proof: REAL_PROOF }),
    true
  )
  assert.equal(restarted.board.listSemanticEvents("parent-1")[0].state, "acknowledged")
  await restarted.board.close()
})

test("real store acknowledgement save followed by flush rejection reopens acknowledged", async (t) => {
  const { board, store, filePath, event } = await setupRealCandidate(t)
  await prepareRealAttempt(board, event.eventId, 1)
  const identity = await admitRealAttempt(board, event.eventId, 1)
  assert.equal(await board.markSegmentDelivered(identity), true)
  const listeners = []
  board.subscribe((notice) => listeners.push(notice))
  const message = "acknowledgement post-save flush failure"
  failNextRealFlushAfterSave(store, message)

  await assert.rejects(
    board.acknowledgeSegmentAttempt({ ...identity, proof: REAL_PROOF }),
    new RegExp(message)
  )
  assert.deepEqual(listeners, [])
  const persisted = await readRealSnapshot(filePath)
  assert.equal(persisted.deliveries[0].state, "acknowledged")
  assert.equal(persisted.deliveries[0].segments[0].state, "acknowledged")
  assert.equal(persisted.deliveries[0].segments[0].attempts[0].acknowledgedAt, 8_000)
  assertRealFlushDiagnostic(board, message)

  const blockedSnapshot = board.snapshot()
  await assert.rejects(
    board.acknowledgeSegmentAttempt({ ...identity, proof: REAL_PROOF }),
    new RegExp(message)
  )
  assert.deepEqual(board.snapshot(), blockedSnapshot)
  assert.deepEqual(listeners, [])
  await assert.rejects(board.close(), new RegExp(message))
  assertRealFlushDiagnostic(board, message)

  const restarted = await openRealBoard(filePath)
  assert.equal(restarted.board.listSemanticEvents("parent-1")[0].state, "acknowledged")
  const reopenedSnapshot = restarted.board.snapshot()
  assert.equal(
    await restarted.board.acknowledgeSegmentAttempt({ ...identity, proof: REAL_PROOF }),
    false
  )
  assert.deepEqual(restarted.board.snapshot(), reopenedSnapshot)
  assert.deepEqual(
    await restarted.board.beginRecoveryPass("parent-1", {
      trigger: "setup",
      ...REAL_CONTEXT,
    }),
    []
  )
  await restarted.board.close()
})

test("real store capacity save followed by flush rejection keeps recovery conservative", async (t) => {
  const { board, store, filePath, event } = await setupRealCandidate(t)
  await prepareRealAttempt(board, event.eventId, 1)
  await board.recordAdmission({
    parentSessionId: "parent-1",
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId: realAttemptId(1),
    outcome: { status: "unknown" },
  })
  const identity = realIdentity(board, event.eventId)
  const listeners = []
  board.subscribe((notice) => listeners.push(notice))
  const message = "capacity post-save flush failure"
  failNextRealFlushAfterSave(store, message)

  await assert.rejects(
    board.blockCurrentAttempt(identity, { kind: "capacity", ...REAL_CONTEXT }),
    new RegExp(message)
  )
  assert.deepEqual(listeners, [])
  const persisted = await readRealSnapshot(filePath)
  assert.equal(persisted.deliveries[0].segments[0].retryBarrier.kind, "capacity")
  assert.equal(
    board.diagnostics.some((entry) => entry.code === "ERR_EVENT_CAPACITY"),
    false
  )
  assertRealFlushDiagnostic(board, message)

  const blockedSnapshot = board.snapshot()
  await assert.rejects(
    board.blockCurrentAttempt(identity, { kind: "capacity", ...REAL_CONTEXT }),
    new RegExp(message)
  )
  assert.deepEqual(board.snapshot(), blockedSnapshot)
  assert.deepEqual(listeners, [])
  await assert.rejects(board.close(), new RegExp(message))
  assertRealFlushDiagnostic(board, message)

  const restarted = await openRealBoard(filePath)
  assert.equal(
    restarted.board.listSemanticEvents("parent-1")[0].segments[0].retryBarrier.kind,
    "capacity"
  )
  assert.deepEqual(
    await restarted.board.beginRecoveryPass("parent-1", {
      trigger: "setup",
      ...REAL_CONTEXT,
    }),
    []
  )
  const reopenedSnapshot = restarted.board.snapshot()
  assert.equal(
    await restarted.board.acknowledgeSegmentAttempt({ ...identity, proof: REAL_PROOF }),
    false
  )
  assert.deepEqual(restarted.board.snapshot(), reopenedSnapshot)
  await restarted.board.close()
})

test("real store prune preserves sticky candidate failure after transient deliveries are emptied", async (t) => {
  const legacyAcknowledged = createJob("job-4", {
    executionState: "completed",
    notificationState: "acknowledged",
    resultSummary: "acknowledged legacy result",
    terminalAt: 9_000,
    updatedAt: 9_000,
    revision: 9,
  })
  const {
    board,
    store,
    filePath,
    event: launch,
  } = await setupRealCandidate(t, [createJob("job-1"), legacyAcknowledged])
  t.after(async () => {
    await board.close().catch(() => {})
  })
  const terminal = (
    await board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: launch.jobId,
      state: "completed",
      resultSummary: "acknowledged candidate result",
    })
  ).event
  await prepareRealAttempt(board, terminal.eventId, 1)
  const identity = await admitRealAttempt(board, terminal.eventId, 1)
  assert.equal(await board.markSegmentDelivered(identity), true)
  assert.equal(await board.acknowledgeSegmentAttempt({ ...identity, proof: REAL_PROOF }), true)
  const persistedBeforePrune = await readRealSnapshot(filePath)
  const listeners = []
  board.subscribe((notice) => listeners.push(notice))
  const failure = new Error("candidate prune durable boundary failure")
  const originalSave = store.save.bind(store)
  let rejectSave = true
  store.save = (snapshot) => {
    if (!rejectSave) return originalSave(snapshot)
    rejectSave = false
    return Promise.reject(failure)
  }

  await assert.rejects(board.prune({ maxAcknowledged: 1 }), (error) => error === failure)
  assert.deepEqual(board.listSemanticEvents("parent-1"), [])
  assert.deepEqual(
    board.list().map((job) => job.id),
    ["job-4"]
  )
  assert.deepEqual(listeners, [])
  assert.deepEqual(await readRealSnapshot(filePath), persistedBeforePrune)

  let laterSaveAttempts = 0
  store.save = (snapshot) => {
    laterSaveAttempts += 1
    return originalSave(snapshot)
  }
  const transientSnapshot = board.snapshot()
  const secondPrune = board.prune({ maxAcknowledged: 0 })
  assert.ok(secondPrune instanceof Promise, "candidate failure must retain Promise semantics")
  await assert.rejects(secondPrune, (error) => error === failure)
  assert.equal(laterSaveAttempts, 0)
  assert.deepEqual(board.snapshot(), transientSnapshot)
  assert.deepEqual(listeners, [])
  assert.deepEqual(await readRealSnapshot(filePath), persistedBeforePrune)
  await assert.rejects(board.close(), (error) => error === failure)

  const restarted = await openRealBoard(filePath)
  t.after(async () => {
    await restarted.board.close().catch(() => {})
  })
  assert.deepEqual(restarted.board.snapshot(), persistedBeforePrune)
  assert.deepEqual(
    restarted.board
      .list()
      .map((job) => job.id)
      .sort(),
    ["job-1", "job-4"]
  )
  const recovered = await restarted.board.prune({ maxAcknowledged: 0 })
  assert.deepEqual(recovered.map((job) => job.id).sort(), ["job-1", "job-4"])
  assert.deepEqual(restarted.board.list(), [])
  assert.deepEqual(restarted.board.listSemanticEvents("parent-1"), [])
  assert.equal(restarted.board.snapshot().tombstones.length, 2)
  await restarted.board.close()
  const persistedAfterRecovery = await readRealSnapshot(filePath)
  assert.deepEqual(persistedAfterRecovery.jobs, [])
  assert.deepEqual(persistedAfterRecovery.deliveries, [])
  assert.equal(persistedAfterRecovery.tombstones.length, 2)
})

test("real store prune queues behind same-turn legacy backfill with zero deliveries", async (t) => {
  const acknowledged = createJob("job-4", {
    executionState: "completed",
    notificationState: "acknowledged",
    terminalAt: 2_000,
    updatedAt: 2_000,
  })
  const { board, store, filePath } = await setupRealCandidate(t, [acknowledged])
  t.after(async () => {
    await board.close().catch(() => {})
  })
  assert.deepEqual(board.listSemanticEvents("parent-1"), [])
  const expectedRevision = board.revision + 1
  const listeners = []
  board.subscribe((notice) => listeners.push(notice))
  const originalSave = store.save.bind(store)
  const savedRevisions = []
  store.save = (snapshot) => {
    savedRevisions.push(snapshot.revision)
    return originalSave(snapshot)
  }

  const backfillPromise = board.appendSemanticEvent({
    type: "terminal",
    idOrAlias: acknowledged.id,
    state: "completed",
    resultSummary: "complete same-turn backfill result",
  })
  const prunePromise = board.prune({ maxAcknowledged: 0 })
  const [backfilled, removed] = await Promise.all([backfillPromise, prunePromise])

  assert.equal(backfilled.event?.kind, "result-backfill")
  assert.strictEqual(backfilled.job, board.get(acknowledged.id))
  assert.equal(backfilled.job.resultSummary, "complete same-turn backfill result")
  assert.equal(backfilled.job.notificationState, "pending")
  assert.equal(backfilled.event.state, "pending")
  assert.deepEqual(removed, [])
  assert.equal(board.revision, expectedRevision)
  assert.deepEqual(savedRevisions, [expectedRevision])
  assert.deepEqual(listeners, [{ revision: expectedRevision, jobId: acknowledged.id }])

  const expectedAfterReopen = board.snapshot()
  await board.close()
  const restarted = await openRealBoard(filePath)
  t.after(async () => {
    await restarted.board.close().catch(() => {})
  })
  assert.deepEqual(restarted.board.snapshot(), expectedAfterReopen)
  assert.equal(
    restarted.board.get(acknowledged.id).resultSummary,
    "complete same-turn backfill result"
  )
  assert.equal(restarted.board.get(acknowledged.id).notificationState, "pending")
  assert.deepEqual(
    restarted.board.listSemanticEvents("parent-1").map((event) => event.kind),
    ["result-backfill"]
  )
  assert.deepEqual(await restarted.board.prune({ maxAcknowledged: 0 }), [])
  await restarted.board.close()
})

test("real store preserves reopen, revert, event pruning, and tombstones across restarts", async (t) => {
  const { board, filePath, event: launch } = await setupRealCandidate(t)
  const terminal = (
    await board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: launch.jobId,
      state: "completed",
      resultSummary: "durable complete result",
    })
  ).event
  await prepareRealAttempt(board, terminal.eventId, 1)
  const acknowledgedIdentity = await admitRealAttempt(board, terminal.eventId, 1)
  assert.equal(await board.markSegmentDelivered(acknowledgedIdentity), true)
  assert.equal(
    await board.acknowledgeSegmentAttempt({ ...acknowledgedIdentity, proof: REAL_PROOF }),
    true
  )
  assert.equal(
    board.listSemanticEvents("parent-1").find((event) => event.eventId === launch.eventId)
      .supersededByEventId,
    terminal.eventId
  )

  assert.deepEqual(await board.prune(), [])
  assert.deepEqual(
    board.listSemanticEvents("parent-1").map((event) => event.eventId),
    [terminal.eventId]
  )
  const preRevertIdentity = realIdentity(board, terminal.eventId)
  const [reopened] = await board.reopenForRevert({
    parentSessionId: "parent-1",
    eventIds: [terminal.eventId],
  })
  assert.equal(reopened.generation, 1)
  assert.equal(reopened.state, "pending")
  assert.equal(reopened.supersededByEventId, undefined)
  await board.close()

  let restarted = await openRealBoard(filePath)
  assert.deepEqual(
    restarted.board.listSemanticEvents("parent-1").map((event) => event.eventId),
    [terminal.eventId]
  )
  assert.equal(restarted.board.listSemanticEvents("parent-1")[0].generation, 1)
  assert.equal(restarted.board.getParentProtocol("parent-1").nextSemanticRevision, 3)
  assert.deepEqual(
    await restarted.board.beginRecoveryPass("parent-1", { trigger: "setup", ...REAL_CONTEXT }),
    [{ eventId: terminal.eventId, segmentIndex: 0, generation: 1 }]
  )
  const beforeLateEvidence = restarted.board.snapshot()
  assert.equal(await restarted.board.markSegmentDelivered(preRevertIdentity), false)
  assert.equal(
    await restarted.board.acknowledgeSegmentAttempt({ ...preRevertIdentity, proof: REAL_PROOF }),
    false
  )
  assert.deepEqual(restarted.board.snapshot(), beforeLateEvidence)

  await prepareRealAttempt(restarted.board, terminal.eventId, 2)
  const currentIdentity = await admitRealAttempt(restarted.board, terminal.eventId, 2)
  assert.equal(await restarted.board.markSegmentDelivered(currentIdentity), true)
  assert.equal(
    await restarted.board.acknowledgeSegmentAttempt({ ...currentIdentity, proof: REAL_PROOF }),
    true
  )
  const removed = await restarted.board.prune({ maxAcknowledged: 0 })
  assert.deepEqual(
    removed.map((job) => job.id),
    [launch.jobId]
  )
  assert.deepEqual(restarted.board.snapshot().tombstones, [
    {
      jobId: launch.jobId,
      alias: "exp-1",
      host: "host-a",
      hostTaskId: "host-task-1",
      parentSessionId: "parent-1",
      terminalSemanticRevision: 2,
      outcomeEventId: terminal.eventId,
      prunedAt: 8_000,
    },
  ])
  await restarted.board.close()

  restarted = await openRealBoard(filePath)
  assert.equal(restarted.board.get(launch.jobId), undefined)
  assert.deepEqual(restarted.board.listSemanticEvents("parent-1"), [])
  assert.equal(restarted.board.getParentProtocol("parent-1").nextSemanticRevision, 3)
  assert.deepEqual(
    await restarted.board.reopenForRevert({ parentSessionId: "parent-1", ambiguous: true }),
    []
  )
  assert.deepEqual(
    await restarted.board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: launch.jobId,
      state: "completed",
      resultSummary: "stale native backfill",
    }),
    { job: undefined }
  )
  let queries = 0
  await restarted.board.reconcile({
    query: async () => {
      queries += 1
      return { kind: "terminal", state: "completed" }
    },
  })
  assert.equal(queries, 0)
  assert.equal((await readRealSnapshot(filePath)).tombstones.length, 1)
  await restarted.board.close()
})

test("real store late failed admission cannot downgrade a current capacity barrier", async (t) => {
  const { board, store, filePath, event } = await setupRealCandidate(t)
  await prepareRealAttempt(board, event.eventId, 1)
  await board.recordAdmission({
    parentSessionId: "parent-1",
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId: realAttemptId(1),
    outcome: { status: "unknown" },
  })
  await board.blockCurrentAttempt(realIdentity(board, event.eventId), {
    kind: "capacity",
    ...REAL_CONTEXT,
  })

  const before = board.snapshot()
  const persistedBefore = await readRealSnapshot(filePath)
  const capacityDiagnosticsBefore = board.diagnostics.filter(
    (entry) => entry.code === "ERR_EVENT_CAPACITY"
  )
  const originalSave = store.save.bind(store)
  let saveCount = 0
  store.save = (snapshot) => {
    saveCount += 1
    return originalSave(snapshot)
  }

  await board.recordAdmission({
    parentSessionId: "parent-1",
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId: realAttemptId(1),
    outcome: { status: "failed" },
  })

  const current = board.listSemanticEvents("parent-1")[0].segments[0]
  assert.equal(current.retryBarrier.kind, "capacity")
  assert.deepEqual(board.snapshot(), before)
  assert.equal(board.revision, before.revision)
  assert.equal(saveCount, 0)
  assert.deepEqual(
    board.diagnostics.filter((entry) => entry.code === "ERR_EVENT_CAPACITY"),
    capacityDiagnosticsBefore
  )
  assert.deepEqual(await readRealSnapshot(filePath), persistedBefore)
  await board.close()

  const restarted = await openRealBoard(filePath)
  assert.deepEqual(restarted.board.snapshot(), before)
  assert.deepEqual(
    await restarted.board.beginRecoveryPass("parent-1", {
      trigger: "setup",
      ...REAL_CONTEXT,
    }),
    []
  )
  assert.deepEqual(
    await restarted.board.beginRecoveryPass("parent-1", {
      trigger: "human-message",
      ...REAL_CONTEXT,
    }),
    []
  )
  assert.deepEqual(restarted.board.snapshot(), before)

  const changedContext = { ...REAL_CONTEXT, modelRef: "model-b" }
  assert.deepEqual(
    await restarted.board.beginRecoveryPass("parent-1", {
      trigger: "capacity-context-change",
      ...changedContext,
    }),
    [{ eventId: event.eventId, segmentIndex: 0, generation: 0 }]
  )
  await prepareRealAttempt(restarted.board, event.eventId, 2)
  await restarted.board.recordAdmission({
    parentSessionId: "parent-1",
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId: realAttemptId(2),
    outcome: { status: "failed" },
  })
  const newAttemptBarrier =
    restarted.board.listSemanticEvents("parent-1")[0].segments[0].retryBarrier
  assert.equal(newAttemptBarrier.kind, "ordinary-failure")
  assert.equal(newAttemptBarrier.failedAttemptId, realAttemptId(2))
  await restarted.board.close()
})

function publishEntries(
  entries,
  prepared,
  { shardCount = prepared.shardEntries.length, manifest = true } = {}
) {
  for (const entry of prepared.shardEntries.slice(0, shardCount))
    entries.set(entry.key, clone(entry))
  if (manifest) entries.set(prepared.manifestEntry.key, clone(prepared.manifestEntry))
}

function selectedCheckpoint(entries) {
  const manifestEntry = entries.get(CHECKPOINT_MANIFEST_KEY)
  if (!manifestEntry) return { ok: false, reason: "missing manifest" }
  let manifest
  try {
    manifest = JSON.parse(manifestEntry.value)
  } catch {
    return { ok: false, reason: "malformed manifest" }
  }
  const prefix = `${CHECKPOINT_MANIFEST_KEY}.${manifest.checkpointId}.`
  const shardEntries = [...entries.values()]
    .filter((entry) => entry.key.startsWith(prefix))
    .sort((left, right) => {
      const leftIndex = Number(left.key.slice(prefix.length))
      const rightIndex = Number(right.key.slice(prefix.length))
      return leftIndex - rightIndex
    })
  return validateCheckpoint(manifestEntry, shardEntries)
}

function checkpointProtocolProjection(board) {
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

for (const phase of ["before-shards", "during-shards", "after-manifest"]) {
  test(`checkpoint crash ${phase} preserves only the manifest-selected tree and Board outcomes`, async (t) => {
    const pending = createJob("job-1", {
      executionState: "completed",
      notificationState: "pending",
      terminalAt: 2_000,
      updatedAt: 2_000,
    })
    const { board, filePath } = await setupRealCandidate(t, [pending])
    const entries = new Map()
    const oldCheckpoint = await board.prepareCheckpoint("parent-1")
    publishEntries(entries, oldCheckpoint)

    const completeResult = `complete-backfill-${"λ🚀".repeat(140_000)}`
    const backfill = (
      await board.appendSemanticEvent({
        type: "terminal",
        idOrAlias: "job-1",
        state: "completed",
        resultSummary: completeResult,
      })
    ).event
    const newCheckpoint = await board.prepareCheckpoint("parent-1")
    const before = checkpointProtocolProjection(board)

    if (phase === "during-shards") {
      publishEntries(entries, newCheckpoint, { shardCount: 1, manifest: false })
    } else if (phase === "after-manifest") {
      publishEntries(entries, newCheckpoint)
    }
    await board.close()

    const restarted = await openRealBoard(filePath)
    const selected = selectedCheckpoint(entries)
    assert.equal(selected.ok, true)
    assert.equal(
      JSON.parse(entries.get(CHECKPOINT_MANIFEST_KEY).value).checkpointId,
      phase === "after-manifest"
        ? newCheckpoint.record.checkpointId
        : oldCheckpoint.record.checkpointId
    )
    assert.deepEqual(checkpointProtocolProjection(restarted.board), before)
    assert.equal(restarted.board.get("job-1").resultSummary, completeResult)
    assert.equal(restarted.board.get("job-1").notificationState, "pending")
    assert.equal(
      restarted.board
        .listSemanticEvents("parent-1")
        .every((event) => event.state !== "acknowledged"),
      true
    )
    const recovery = await restarted.board.beginRecoveryPass("parent-1", {
      trigger: "setup",
      ...REAL_CONTEXT,
    })
    assert.ok(recovery.some((work) => work.eventId === backfill.eventId))
    assert.deepEqual(checkpointProtocolProjection(restarted.board), before)
    await restarted.board.close()
  })
}

for (const damage of ["missing", "corrupt"]) {
  test(`${damage} manifest-selected shards fail closed and rebuild without acknowledgement`, async (t) => {
    const pending = createJob("job-1", {
      executionState: "completed",
      notificationState: "pending",
      resultSummary: "complete retained result",
      terminalAt: 2_000,
      updatedAt: 2_000,
    })
    const { board, filePath } = await setupRealCandidate(t, [pending])
    const entries = new Map()
    const prepared = await board.prepareCheckpoint("parent-1")
    publishEntries(entries, prepared)
    if (damage === "missing") {
      entries.delete(prepared.shardEntries[0].key)
    } else {
      const shard = clone(prepared.shardEntries[0])
      shard.value = shard.value.replace("complete retained result", "corrupt retained result")
      entries.set(shard.key, shard)
    }
    const before = checkpointProtocolProjection(board)
    await board.close()

    const restarted = await openRealBoard(filePath)
    assert.equal(selectedCheckpoint(entries).ok, false)
    assert.deepEqual(checkpointProtocolProjection(restarted.board), before)
    assert.equal(restarted.board.get("job-1").resultSummary, "complete retained result")
    assert.equal(restarted.board.get("job-1").notificationState, "pending")

    const rebuilt = await restarted.board.prepareCheckpoint("parent-1")
    entries.set(rebuilt.manifestEntry.key, clone(rebuilt.manifestEntry))
    publishEntries(entries, rebuilt)
    const selected = selectedCheckpoint(entries)
    assert.equal(selected.ok, true)
    assert.equal(selected.payload.outcomes[0].job.resultSummary, "complete retained result")
    assert.deepEqual(checkpointProtocolProjection(restarted.board), before)
    assert.equal(restarted.board.get("job-1").notificationState, "pending")
    await restarted.board.close()
  })
}

function seededRandom(seed) {
  return () => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0
    return seed / 0x1_0000_0000
  }
}

function eventIdentity(board, parentSessionId, eventId) {
  const event = board.listSemanticEvents(parentSessionId).find((entry) => entry.eventId === eventId)
  const segment = event.segments[0]
  const attempt = segment.attempts.find((entry) => entry.attemptId === segment.currentAttemptId)
  return {
    parentSessionId,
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

const INVALID_PROPERTY_ACKNOWLEDGEMENT_LABELS = [
  "missing proof",
  "malformed proof",
  "wrong-parent proof",
  "wrong-revision proof",
  "stale-generation proof",
]

function emptyInvalidPropertyAcknowledgementCoverage() {
  return Object.fromEntries(INVALID_PROPERTY_ACKNOWLEDGEMENT_LABELS.map((label) => [label, 0]))
}

async function assertPropertyAcknowledgementRejected(board, label, identity, filePath) {
  const before = board.snapshot()
  const persistedBefore = filePath === undefined ? undefined : await readRealSnapshot(filePath)
  assert.equal(await board.acknowledgeSegmentAttempt(identity), false, label)
  assert.deepEqual(board.snapshot(), before, `${label}: unchanged snapshot`)
  assert.equal(board.revision, before.revision, `${label}: no revision allocation`)
  if (filePath !== undefined) {
    assert.deepEqual(
      await readRealSnapshot(filePath),
      persistedBefore,
      `${label}: unchanged persisted snapshot`
    )
  }
}

async function assertInvalidPropertyAcknowledgements(
  board,
  identity,
  { filePath, location, coverage } = {}
) {
  const otherParent = identity.parentSessionId === "parent-1" ? "parent-2" : "parent-1"
  const invalidAttempts = {
    "missing proof": identity,
    "malformed proof": { ...identity, proof: { hashAlgorithm: "sha256", requestHash: "" } },
    "wrong-parent proof": { ...identity, parentSessionId: otherParent, proof: REAL_PROOF },
    "wrong-revision proof": {
      ...identity,
      semanticRevision: identity.semanticRevision + 1,
      proof: REAL_PROOF,
    },
    "stale-generation proof": {
      ...identity,
      generation: identity.generation - 1,
      proof: REAL_PROOF,
    },
  }
  for (const category of INVALID_PROPERTY_ACKNOWLEDGEMENT_LABELS) {
    const label = location === undefined ? category : `${location}: ${category}`
    await assertPropertyAcknowledgementRejected(board, label, invalidAttempts[category], filePath)
    if (coverage !== undefined) {
      assert.ok(Object.hasOwn(coverage, category), `${label}: coverage category exists`)
      coverage[category] += 1
    }
  }
}

function propertyAttemptLedgerKey(identity) {
  return JSON.stringify([
    identity.parentSessionId,
    identity.eventId,
    identity.semanticRevision,
    identity.semanticHash,
    identity.segmentIndex,
    identity.segmentCount,
    identity.generation,
    identity.attemptId,
    identity.messageId,
    identity.payloadHash,
  ])
}

function assertPropertyAcknowledgementLedger(board, validProofs) {
  for (const parent of ["parent-1", "parent-2"]) {
    for (const event of board.listSemanticEvents(parent)) {
      assert.equal(event.parentSessionId, parent)
      const segment = event.segments[0]
      const attempt = segment.attempts.find((entry) => entry.attemptId === segment.currentAttemptId)
      if (event.state === "acknowledged") {
        assert.equal(segment.state, "acknowledged")
        assert.ok(attempt.deliveredAt !== undefined)
        assert.ok(attempt.acknowledgedAt !== undefined)
      }
      const hasValidProof =
        attempt !== undefined &&
        validProofs.has(propertyAttemptLedgerKey(eventIdentity(board, parent, event.eventId)))
      assert.equal(
        hasValidProof,
        event.state === "acknowledged",
        `${parent}/${event.eventId}: acknowledgement requires its independent valid-proof ledger entry`
      )
    }
  }
}

async function deliverPropertyEvent(
  board,
  parentSessionId,
  eventId,
  number,
  acknowledge,
  validProofs
) {
  const prepared = await board.prepareAttempt({
    parentSessionId,
    eventId,
    segmentIndex: 0,
    attemptId: realAttemptId(number),
  })
  if (!prepared) return false
  await board.recordAdmission({
    parentSessionId,
    eventId,
    segmentIndex: 0,
    attemptId: realAttemptId(number),
    outcome: { status: "admitted", messageId: `property-message-${number}` },
  })
  const identity = eventIdentity(board, parentSessionId, eventId)
  assert.equal(await board.markSegmentDelivered(identity), true)
  await assertInvalidPropertyAcknowledgements(board, identity)
  if (acknowledge) {
    assert.equal(await board.acknowledgeSegmentAttempt({ ...identity, proof: REAL_PROOF }), true)
    validProofs.add(propertyAttemptLedgerKey(identity))
  }
  return true
}

async function ensurePropertyRestartTarget(board, parentSessionId, number, validProofs) {
  const events = board.listSemanticEvents(parentSessionId)
  const delivered = events.find((event) => event.state === "injected" && !event.supersededByEventId)
  if (delivered) return delivered.eventId

  let eligible = events.filter(
    (event) => event.state !== "acknowledged" && !event.supersededByEventId
  )
  if (eligible.length === 0) {
    assert.ok(events.length > 0, `${parentSessionId}: restart target has an event to revert`)
    await board.reopenForRevert({
      parentSessionId,
      eventIds: [events.at(-1).eventId],
    })
    eligible = board
      .listSemanticEvents(parentSessionId)
      .filter((event) => event.state !== "acknowledged" && !event.supersededByEventId)
  }
  assert.ok(eligible.length > 0, `${parentSessionId}: explicit restart target is deliverable`)
  const eventId = eligible[0].eventId
  assert.equal(
    await deliverPropertyEvent(board, parentSessionId, eventId, number, false, validProofs),
    true
  )
  return eventId
}

async function assertInvalidPropertyAcknowledgementsAfterReopen(
  board,
  filePath,
  parentSessionId,
  eventId,
  location,
  coverage
) {
  const event = board.listSemanticEvents(parentSessionId).find((entry) => entry.eventId === eventId)
  assert.ok(event, `${location}: durable restart target exists`)
  assert.equal(event.state, "injected", `${location}: target remains delivered but unacknowledged`)
  const segment = event.segments[0]
  const attempt = segment.attempts.find((entry) => entry.attemptId === segment.currentAttemptId)
  assert.ok(attempt.deliveredAt !== undefined, `${location}: target has durable delivery evidence`)
  assert.equal(attempt.acknowledgedAt, undefined, `${location}: target has no acknowledgement`)

  await assertInvalidPropertyAcknowledgements(
    board,
    eventIdentity(board, parentSessionId, eventId),
    {
      filePath,
      location,
      coverage,
    }
  )
  const persisted = await readRealSnapshot(filePath)
  const persistedEvent = persisted.deliveries.find((entry) => entry.eventId === eventId)
  assert.equal(
    persistedEvent.state,
    "injected",
    `${location}: persisted target stays unacknowledged`
  )
  const persistedSegment = persistedEvent.segments[0]
  const persistedAttempt = persistedSegment.attempts.find(
    (entry) => entry.attemptId === persistedSegment.currentAttemptId
  )
  assert.equal(
    persistedAttempt.acknowledgedAt,
    undefined,
    `${location}: persisted attempt cannot gain acknowledgement`
  )
}

function compareUtf16CodeUnits(left, right) {
  const sharedLength = Math.min(left.length, right.length)
  for (let index = 0; index < sharedLength; index += 1) {
    const difference = left.charCodeAt(index) - right.charCodeAt(index)
    if (difference !== 0) return difference
  }
  return left.length - right.length
}

async function assertCompleteCheckpoint(board, parentSessionId) {
  const before = checkpointProtocolProjection(board)
  const prepared = await board.prepareCheckpoint(parentSessionId)
  const validated = validateCheckpoint(prepared.manifestEntry, prepared.shardEntries)
  assert.equal(validated.ok, true)
  assert.deepEqual(checkpointProtocolProjection(board), before)

  const events = board.listSemanticEvents(parentSessionId)
  const expectedOutcomes = events
    .filter(
      (event) =>
        (event.kind === "terminal" || event.kind === "result-backfill") &&
        event.state !== "acknowledged"
    )
    .map((event) => {
      const semantic = JSON.parse(event.payloadText)
      return {
        eventId: event.eventId,
        jobId: event.jobId,
        hostTaskId: semantic.hostTaskId,
        kind: event.kind,
        semanticRevision: event.semanticRevision,
        semanticHash: event.semanticHash,
        generation: event.generation,
        deliveryState: event.state,
        job: semantic.job,
      }
    })
  assert.deepEqual(validated.payload.outcomes, expectedOutcomes)

  const expectedActive = board
    .list({ parentSessionId })
    .filter((job) => job.executionState === "running" || job.executionState === "cancelling")
    .sort(
      (left, right) =>
        left.launchedAt - right.launchedAt || compareUtf16CodeUnits(left.id, right.id)
    )
    .map((job) => ({
      jobId: job.id,
      hostTaskId: job.hostTaskId,
      alias: job.alias,
      agent: job.agent,
      description: job.description,
      executionState: job.executionState,
      ...(job.childName === undefined ? {} : { childName: job.childName }),
    }))
  assert.deepEqual(validated.payload.activeJobs, expectedActive)
  return prepared
}

test("seeded checkpoint, delivery, revert, and restart interleavings preserve Board invariants", async (t) => {
  for (const seed of [17, 91, 413, 2_021]) {
    await t.test(`seed ${seed}`, async (t) => {
      const directory = await createTempDirectory(t)
      const filePath = join(directory, "job-board.json")
      const first = createJob("job-1", { parentSessionId: "parent-1" })
      const second = createJob("job-2", {
        parentSessionId: "parent-2",
        hostTaskId: "host-task-2",
      })
      await fs.writeFile(
        filePath,
        `${JSON.stringify(snapshotWith([first, second]), null, 2)}\n`,
        "utf8"
      )
      let current = await openRealBoard(filePath)
      await current.board.activateCandidateParent("parent-1")
      await current.board.activateCandidateParent("parent-2")
      t.after(async () => {
        await current.board.close().catch(() => {})
      })
      const random = seededRandom(seed)
      const expected = new Map([
        ["job-1", { executionState: "running", resultSummary: undefined }],
        ["job-2", { executionState: "running", resultSummary: undefined }],
      ])
      let attemptNumber = 10_000
      const validProofs = new Set()
      const invalidProofCoverage = {
        intermediate: emptyInvalidPropertyAcknowledgementCoverage(),
        final: emptyInvalidPropertyAcknowledgementCoverage(),
      }
      let intermediateRestarts = 0

      for (let step = 0; step < 28; step += 1) {
        const parentSessionId = random() < 0.5 ? "parent-1" : "parent-2"
        const otherParent = parentSessionId === "parent-1" ? "parent-2" : "parent-1"
        const jobId = parentSessionId === "parent-1" ? "job-1" : "job-2"
        const otherBefore = checkpointProtocolProjection(current.board)
        const semanticBefore = current.board.getParentProtocol(parentSessionId).nextSemanticRevision
        const operation = Math.floor(random() * 7)

        if (operation === 0) {
          const job = current.board.get(jobId)
          if (job.executionState === "running") {
            const resultSummary = random() < 0.5 ? undefined : `terminal-${jobId}-${step}`
            await current.board.appendSemanticEvent({
              type: "terminal",
              idOrAlias: jobId,
              state: "completed",
              ...(resultSummary === undefined ? {} : { resultSummary }),
            })
            expected.set(jobId, { executionState: "completed", resultSummary })
          }
        } else if (operation === 1) {
          const job = current.board.get(jobId)
          if (job.executionState === "completed" && job.resultSummary === undefined) {
            const resultSummary = `backfill-${jobId}-${step}-${"complete".repeat(20)}`
            await current.board.appendSemanticEvent({
              type: "terminal",
              idOrAlias: jobId,
              state: "completed",
              resultSummary,
            })
            expected.get(jobId).resultSummary = resultSummary
          }
        } else if (operation === 2 || operation === 3) {
          const eligible = current.board
            .listSemanticEvents(parentSessionId)
            .filter((event) => event.state !== "acknowledged" && !event.supersededByEventId)
          if (eligible.length > 0) {
            const event = eligible[Math.floor(random() * eligible.length)]
            await deliverPropertyEvent(
              current.board,
              parentSessionId,
              event.eventId,
              attemptNumber++,
              operation === 3,
              validProofs
            )
          }
        } else if (operation === 4) {
          const events = current.board.listSemanticEvents(parentSessionId)
          if (events.length > 0) {
            const event = events.at(-1)
            await current.board.reopenForRevert({
              parentSessionId,
              eventIds: [event.eventId],
            })
          }
        } else if (operation === 5) {
          await assertCompleteCheckpoint(current.board, parentSessionId)
        } else {
          const restartEventId = await ensurePropertyRestartTarget(
            current.board,
            parentSessionId,
            attemptNumber++,
            validProofs
          )
          const restartDurable = current.board.snapshot()
          await current.board.close()
          current = await openRealBoard(filePath)
          assert.deepEqual(current.board.snapshot(), restartDurable)
          intermediateRestarts += 1
          await assertInvalidPropertyAcknowledgementsAfterReopen(
            current.board,
            filePath,
            parentSessionId,
            restartEventId,
            `intermediate reopen at step ${step}`,
            invalidProofCoverage.intermediate
          )
          assertPropertyAcknowledgementLedger(current.board, validProofs)
          await assertCompleteCheckpoint(current.board, parentSessionId)
        }

        const after = checkpointProtocolProjection(current.board)
        assert.deepEqual(
          {
            jobs: after.jobs.filter((job) => job.parentSessionId === otherParent),
            deliveries: after.deliveries.filter((event) => event.parentSessionId === otherParent),
            parent: after.parents.find((parent) => parent.parentSessionId === otherParent),
          },
          {
            jobs: otherBefore.jobs.filter((job) => job.parentSessionId === otherParent),
            deliveries: otherBefore.deliveries.filter(
              (event) => event.parentSessionId === otherParent
            ),
            parent: otherBefore.parents.find((parent) => parent.parentSessionId === otherParent),
          },
          `parent isolation after operation ${operation}`
        )
        assert.ok(
          current.board.getParentProtocol(parentSessionId).nextSemanticRevision >= semanticBefore
        )
        for (const [id, expectation] of expected) {
          const job = current.board.get(id)
          assert.equal(job.executionState, expectation.executionState)
          assert.equal(job.resultSummary, expectation.resultSummary)
        }
        assertPropertyAcknowledgementLedger(current.board, validProofs)
      }

      const finalRestartEventId = await ensurePropertyRestartTarget(
        current.board,
        "parent-1",
        attemptNumber++,
        validProofs
      )
      const durable = current.board.snapshot()
      await current.board.close()
      current = await openRealBoard(filePath)
      assert.deepEqual(current.board.snapshot(), durable)
      await assertInvalidPropertyAcknowledgementsAfterReopen(
        current.board,
        filePath,
        "parent-1",
        finalRestartEventId,
        "final reopen",
        invalidProofCoverage.final
      )
      assertPropertyAcknowledgementLedger(current.board, validProofs)
      await assertCompleteCheckpoint(current.board, "parent-1")
      await assertCompleteCheckpoint(current.board, "parent-2")
      for (const [id, expectation] of expected) {
        assert.equal(current.board.get(id).executionState, expectation.executionState)
        assert.equal(current.board.get(id).resultSummary, expectation.resultSummary)
      }
      assert.ok(intermediateRestarts > 0, "seed executes at least one intermediate reopen")
      for (const category of INVALID_PROPERTY_ACKNOWLEDGEMENT_LABELS) {
        assert.equal(
          invalidProofCoverage.intermediate[category],
          intermediateRestarts,
          `intermediate reopen coverage executes ${category} after every restart`
        )
        assert.equal(
          invalidProofCoverage.final[category],
          1,
          `final reopen coverage executes ${category}`
        )
      }
      t.diagnostic(
        `invalid-proof reopen coverage: ${JSON.stringify({
          intermediateRestarts,
          intermediate: invalidProofCoverage.intermediate,
          final: invalidProofCoverage.final,
        })}`
      )
      await current.board.close()
    })
  }
})
