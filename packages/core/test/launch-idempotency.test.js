import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import * as core from "../src/index.js"
import { JobBoard } from "../src/job-board/job-board.js"
import { canonicalLaunchRequest, LAUNCH_KEY_TTL_MS } from "../src/job-board/launch.js"
import { createPiBoard } from "../../pi/src/board.js"

const FAILED_SAFE_EVIDENCE = {
  schemaVersion: 1,
  direct: "not_created",
  spawn: "not_created",
  creation: "not_created",
  creationError: "ENOENT",
  artifacts: "none",
  failedSafe: true,
}

const EMPTY_SNAPSHOT = {
  version: 2,
  revision: 0,
  jobs: [],
  parents: [],
  deliveries: [],
  checkpoints: [],
  tombstones: [],
}

class MemoryStore {
  constructor(snapshot = EMPTY_SNAPSHOT) {
    this.snapshot = structuredClone(snapshot)
    this.failSave = false
    this.failNextLoad = false
    this.saveGate = undefined
    this.loadGate = undefined
    this.saveCalls = []
    this.saveTail = Promise.resolve()
    this.flushCount = 0
  }

  async load() {
    if (this.loadGate !== undefined) {
      const gate = this.loadGate
      this.loadGate = undefined
      await gate
    }
    if (this.failNextLoad) {
      this.failNextLoad = false
      throw new Error("simulated load failure")
    }
    return structuredClone(this.snapshot)
  }

  save(snapshot) {
    const write = this.saveTail.then(async () => {
      if (this.saveGate !== undefined) {
        const gate = this.saveGate
        this.saveGate = undefined
        await gate
      }
      if (this.failSave) throw new Error("simulated save failure")
      this.snapshot = structuredClone(snapshot)
      this.saveCalls.push(structuredClone(snapshot))
    })
    this.saveTail = write.catch(() => {})
    return write
  }

  async flush() {
    this.flushCount += 1
  }

  async close() {
    await this.flush()
  }
}

async function waitFor(predicate, label, timeoutMs = 2000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function ownershipHandle({ fail = false } = {}) {
  let state = "owned"
  return {
    status: "owned",
    owned: true,
    admissionOpen: true,
    owner: { token: "owner-token" },
    assertOwned() {
      if (fail) {
        const error = new Error("Profile ownership is not open for admission")
        error.code = core.PROFILE_OWNERSHIP_CODES.NOT_OWNER
        throw error
      }
      if (state !== "owned") throw new Error("Profile ownership was lost")
    },
    async verify() {
      this.assertOwned()
      return true
    },
    lose() {
      state = "lost"
    },
    async close() {},
  }
}

function makeClock(start = 10_000) {
  let now = start
  return {
    now: () => now,
    set(value) {
      now = value
    },
    advance(ms) {
      now += ms
    },
  }
}

function nextIdGenerator() {
  let counter = 0
  return () => {
    counter += 1
    return `job-${counter}`
  }
}

async function openBoard({
  store = new MemoryStore(),
  clock = makeClock(),
  ownership = ownershipHandle(),
  keyedLaunch = true,
  launchKeyTtlMs,
  idGenerator = nextIdGenerator(),
} = {}) {
  const board = await JobBoard.open({
    store,
    clock,
    idGenerator,
    keyedLaunch,
    ownership,
    launchKeyTtlMs,
  })
  return { board, store, clock, ownership }
}

function launchRequest(overrides = {}) {
  return {
    host: "pi",
    profileId: "profile-1",
    parentSessionId: "parent-1",
    agent: "pi",
    description: "Background lane",
    prompt: "Investigate the state machine",
    cwd: "/workspace/project",
    model: "deepseek",
    thinking: "high",
    resultBinding: { schemaVersion: 1, runId: "run-1", dispatchId: "dispatch-1" },
    leaseAttempts: { task: 1 },
    hostTaskId: "attempt-1",
    hostAttemptId: "attempt-1",
    launchKey: "dispatch-1:1",
    ...overrides,
  }
}

async function prepared(board, overrides = {}) {
  return board.prepareLaunch(launchRequest(overrides))
}

function failCode(code) {
  return (error) => {
    assert.equal(error?.code, code, `expected ${code}, received ${error?.code}: ${error?.message}`)
    return true
  }
}

function exactLaunchError({ name = "LaunchError", code, message, ...details }) {
  return (error) => {
    assert.equal(error.name, name)
    if (code !== undefined) assert.equal(error.code, code)
    assert.equal(error.message, message)
    for (const [key, value] of Object.entries(details)) assert.deepEqual(error[key], value)
    return true
  }
}

function admissionInput(launch, state, overrides = {}) {
  return {
    jobId: launch.job.id,
    attemptId: launch.attemptId,
    requestHash: launch.requestHash,
    state,
    ...(state === "admitted" ? { hostTaskId: launch.job.hostTaskId } : {}),
    ...(state === "failed-safe" ? { evidence: FAILED_SAFE_EVIDENCE } : {}),
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// canonicalLaunchRequest
// ---------------------------------------------------------------------------

test("canonicalLaunchRequest is deterministic, covers identity, and normalizes cwd", () => {
  const first = canonicalLaunchRequest(launchRequest())
  const second = canonicalLaunchRequest(launchRequest({ cwd: "/workspace/project" }))
  assert.match(first.requestHash, /^[0-9a-f]{64}$/)
  assert.equal(first.hashAlgorithm, "sha256")
  assert.equal(first.requestHash, second.requestHash)
  assert.deepEqual(first.canonical, second.canonical)
  assert.equal(first.canonical.cwd, path.resolve("/workspace/project"))

  const relative = canonicalLaunchRequest(launchRequest({ cwd: "nested/../nested" }))
  assert.equal(relative.canonical.cwd, path.resolve("nested"))

  for (const change of [
    { prompt: "different request" },
    { model: "other" },
    { thinking: "low" },
    { hostAttemptId: "attempt-2", hostTaskId: "attempt-2" },
    { leaseAttempts: { task: 2 } },
    { resultBinding: { schemaVersion: 1, runId: "run-1", dispatchId: "dispatch-2" } },
    { env: { OMAGENTS_TEST_FLAG: "1" } },
    { profileId: "profile-2" },
    { parentSessionId: "parent-2" },
    { agent: "other" },
  ]) {
    assert.notEqual(
      canonicalLaunchRequest(launchRequest(change)).requestHash,
      first.requestHash,
      `requestHash must cover ${Object.keys(change).join(",")}`
    )
  }
})

// ---------------------------------------------------------------------------
// prepare reuse / conflicts
// ---------------------------------------------------------------------------

test("concurrent same-key prepares create one durable prepare and reuse it", async () => {
  const { board } = await openBoard()
  const request = launchRequest()
  const [first, second] = await Promise.all([
    board.prepareLaunch(request),
    board.prepareLaunch(request),
  ])

  assert.equal(board.list().length, 1)
  assert.equal(first.job.id, second.job.id)
  assert.equal(first.attemptId, "attempt-1")
  assert.equal(second.attemptId, "attempt-1")
  assert.equal(first.replay, "safe")
  assert.equal(second.replay, "safe")
  assert.deepEqual(
    [first.action, second.action].sort(),
    ["reuse", "start"],
    "exactly one caller owns the native start"
  )
  assert.equal(board.get(first.job.id).launch.admission, "prepared")
  assert.equal(board.get(first.job.id).launch.requestHash, first.requestHash)
})

test("same-key different request hashes conflict without spawning or creating a job", async () => {
  const { board } = await openBoard()
  const first = await prepared(board)
  assert.equal(first.action, "start")

  await assert.rejects(
    prepared(board, { prompt: "A different prompt" }),
    failCode("LAUNCH_KEY_CONFLICT")
  )
  assert.equal(board.list().length, 1)
  assert.equal(board.get(first.job.id).launch.admission, "prepared")
})

test("a request hash supplied by the caller cannot override the canonical hash", async () => {
  const { board } = await openBoard()
  const request = launchRequest()
  const canonical = canonicalLaunchRequest(request)
  await assert.rejects(
    board.prepareLaunch({ ...request, requestHash: "f".repeat(64) }),
    failCode("LAUNCH_KEY_CONFLICT")
  )
  const accepted = await board.prepareLaunch({
    ...request,
    requestHash: canonical.requestHash,
  })
  assert.equal(accepted.action, "start")
  assert.equal(accepted.requestHash, canonical.requestHash)
})

test("ordinary unkeyed prepares stay replay never and never enter the key index", async () => {
  const { board } = await openBoard()
  const request = launchRequest({ launchKey: undefined })
  const first = await board.prepareLaunch(request)
  const second = await board.prepareLaunch(request)
  assert.equal(first.action, "start")
  assert.equal(second.action, "reuse")
  assert.equal(first.replay, "never")
  assert.equal(second.replay, "never")
  assert.equal(board.list().length, 1)
  assert.equal(board.get(first.job.id).launch.launchKey, undefined)
})

test("keyed replay classification allocates no fresh identities or durable writes", async () => {
  const allocatedIds = []
  const idGenerator = () => {
    const id = `generated-${allocatedIds.length + 1}`
    allocatedIds.push(id)
    return id
  }
  const { board, store } = await openBoard({ idGenerator })
  const request = launchRequest({ hostTaskId: undefined, hostAttemptId: undefined })

  const fresh = await board.prepareLaunch(request)
  assert.equal(fresh.action, "start")
  assert.equal(fresh.attemptId, "generated-1")
  assert.equal(fresh.job.hostTaskId, "generated-1")
  assert.equal(fresh.job.id, "generated-2")
  assert.deepEqual(allocatedIds, ["generated-1", "generated-2"])
  const saveCount = store.saveCalls.length
  const flushCount = store.flushCount

  const replay = await board.prepareLaunch(request)
  assert.equal(replay.action, "reuse")
  assert.equal(replay.replay, "safe")
  assert.equal(replay.admission, "prepared")
  assert.equal(replay.job.id, fresh.job.id)
  assert.equal(replay.attemptId, fresh.attemptId)
  assert.equal(replay.requestHash, fresh.requestHash)
  assert.deepEqual(allocatedIds, ["generated-1", "generated-2"])
  assert.equal(store.saveCalls.length, saveCount)
  assert.equal(store.flushCount, flushCount)
  assert.equal(board.list().length, 1)

  const next = await board.prepareLaunch(
    launchRequest({
      hostTaskId: undefined,
      hostAttemptId: undefined,
      launchKey: "dispatch-2:1",
      resultBinding: { schemaVersion: 1, runId: "run-1", dispatchId: "dispatch-2" },
    })
  )
  assert.equal(next.action, "start")
  assert.equal(next.attemptId, "generated-3")
  assert.equal(next.job.id, "generated-4")
  assert.notEqual(next.job.id, fresh.job.id)
  assert.notEqual(next.requestHash, fresh.requestHash)
  assert.deepEqual(allocatedIds, ["generated-1", "generated-2", "generated-3", "generated-4"])
  assert.equal(store.saveCalls.length, saveCount + 1)
  assert.equal(store.flushCount, flushCount + 1)
  assert.equal(board.list().length, 2)
})

// ---------------------------------------------------------------------------
// crash windows and the start gate
// ---------------------------------------------------------------------------

test("a crash before the durable prepare completes starts on the next process", async () => {
  const store = new MemoryStore()
  const clock = makeClock()
  const first = await openBoard({ store, clock })
  store.failSave = true
  await assert.rejects(prepared(first.board), /simulated save failure/)
  store.failSave = false

  const second = await openBoard({ store: new MemoryStore(store.snapshot), clock })
  const result = await prepared(second.board)
  assert.equal(result.action, "start")
  assert.equal(second.board.list().length, 1)
})

test("a crash after the durable prepare only reconciles and never restarts", async () => {
  const store = new MemoryStore()
  const clock = makeClock()
  const first = await openBoard({ store, clock })
  const preparedLaunch = await prepared(first.board)

  const second = await openBoard({ store, clock })
  const retried = await prepared(second.board)
  assert.equal(retried.action, "reconcile")
  assert.equal(retried.replay, "never")
  assert.equal(retried.job.id, preparedLaunch.job.id)

  const gate = second.board.enterLaunchGate(retried.job.id, retried.attemptId)
  assert.equal(gate.action, "reconcile")
  assert.equal(second.board.list().length, 1)
})

test("prepared to starting is a single atomic gate and a second caller joins it", async () => {
  const { board } = await openBoard()
  const preparedLaunch = await prepared(board)
  const first = board.enterLaunchGate(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  assert.equal(first.action, "start")

  const second = board.enterLaunchGate(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  assert.equal(second.action, "reuse")
  assert.equal(second.effects, "pending")
  assert.equal(second.replay, "never")

  await board.recordLaunchAdmission({
    jobId: preparedLaunch.job.id,
    attemptId: preparedLaunch.attemptId,
    state: "admitted",
    hostTaskId: preparedLaunch.attemptId,
    handoff: { state: "sent" },
    requestHash: preparedLaunch.requestHash,
  })
  const retried = await prepared(board)
  assert.equal(retried.action, "reuse")
  assert.equal(retried.replay, "never")
  assert.equal(retried.job.id, preparedLaunch.job.id)
})

test("cancel before start suppresses the spawn and settles cancelled/not_created", async () => {
  const { board } = await openBoard()
  const preparedLaunch = await prepared(board)
  const cancelled = await board.requestLaunchCancellation(
    preparedLaunch.job.id,
    preparedLaunch.attemptId,
    { requestHash: preparedLaunch.requestHash }
  )
  assert.equal(cancelled.executionState, "cancelled")
  assert.equal(board.get(preparedLaunch.job.id).launch.nativeProcess, "not_created")

  const gate = board.enterLaunchGate(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  assert.equal(gate.action, "cancelled")
  assert.equal(gate.replay, "never")

  const retried = await prepared(board)
  assert.equal(retried.action, "reuse")
  assert.equal(retried.replay, "never")
  assert.equal(retried.job.id, preparedLaunch.job.id)
  assert.equal(board.list().length, 1)
})

test("dispose before start settles interrupted/not_created and suppresses the spawn", async () => {
  const { board } = await openBoard()
  const preparedLaunch = await prepared(board)
  await board.disposeLaunch(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  assert.equal(board.get(preparedLaunch.job.id).executionState, "interrupted")
  assert.equal(board.get(preparedLaunch.job.id).launch.nativeProcess, "not_created")

  const gate = board.enterLaunchGate(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  assert.equal(gate.action, "interrupted")
  assert.equal(gate.replay, "never")
})

// ---------------------------------------------------------------------------
// admission outcomes
// ---------------------------------------------------------------------------

test("launch admission characterizes public and keyed input validation", async () => {
  const { board, store, ownership } = await openBoard()
  const launch = await prepared(board)
  const initialSaves = store.saveCalls.length

  for (const input of [undefined, null, {}, { state: "prepared" }, { state: "invalid" }]) {
    await assert.rejects(
      board.recordLaunchAdmission(input),
      exactLaunchError({
        name: "TypeError",
        message: "recordLaunchAdmission requires starting, admitted, unknown, or failed-safe",
      })
    )
  }

  await assert.rejects(
    board.recordLaunchAdmission(admissionInput(launch, "starting", { jobId: "missing-job" })),
    exactLaunchError({ name: "TypeError", message: "Unknown launch job: missing-job" })
  )
  await assert.rejects(
    board.recordLaunchAdmission(admissionInput(launch, "starting", { attemptId: "other" })),
    exactLaunchError({
      code: "LAUNCH_ATTEMPT_CONFLICT",
      message: "Launch admission does not match the current attempt",
      jobId: launch.job.id,
      attemptId: "other",
    })
  )
  await assert.rejects(
    board.recordLaunchAdmission(
      admissionInput(launch, "starting", { requestHash: "0".repeat(64) })
    ),
    exactLaunchError({
      code: "LAUNCH_REQUEST_HASH_MISMATCH",
      message: "The mutation requires the current canonical requestHash",
      jobId: launch.job.id,
    })
  )

  ownership.lose()
  await assert.rejects(
    board.recordLaunchAdmission(admissionInput(launch, "starting")),
    exactLaunchError({
      code: "LAUNCH_UNSUPPORTED",
      message: "profile ownership is no longer open for admission",
      reason: "profile ownership is no longer open for admission",
    })
  )
  assert.equal(store.saveCalls.length, initialSaves, "validation failures never durable-write")
})

test("launch admission characterizes every allowed state transition and return shape", async () => {
  const allowed = {
    prepared: ["starting", "admitted", "unknown", "failed-safe"],
    starting: ["starting", "admitted", "unknown", "failed-safe"],
    admitted: ["admitted", "unknown", "failed-safe"],
    unknown: ["unknown", "admitted", "failed-safe"],
    "failed-safe": ["failed-safe"],
  }

  for (const [current, nextStates] of Object.entries(allowed)) {
    for (const next of nextStates) {
      const label = `${current} -> ${next}`
      const { board, store } = await openBoard()
      const launch = await prepared(board)
      if (current !== "prepared") {
        await board.recordLaunchAdmission(admissionInput(launch, current))
      }
      const previous = structuredClone(board.get(launch.job.id))
      const savesBefore = store.saveCalls.length

      const result = await board.recordLaunchAdmission(admissionInput(launch, next))

      assert.deepEqual(Object.keys(result), ["job", "interruptRequired"], label)
      assert.equal(result.interruptRequired, false, label)
      assert.equal(result.job, board.get(launch.job.id), label)
      assert.equal(result.job.launch.admission, next, label)
      assert.equal(result.job.revision, previous.revision + 1, label)
      assert.equal(store.saveCalls.length, savesBefore + 1, label)
      const durable = store.snapshot.jobs.find((job) => job.id === launch.job.id)
      assert.equal(durable.launch.admission, next, label)
      assert.equal(durable.revision, result.job.revision, label)
    }
  }
})

test("launch admission characterizes every reachable illegal transition", async () => {
  const illegal = [
    ["admitted", "starting"],
    ["unknown", "starting"],
    ["failed-safe", "starting"],
    ["failed-safe", "admitted"],
    ["failed-safe", "unknown"],
  ]

  for (const [current, next] of illegal) {
    const { board, store } = await openBoard()
    const launch = await prepared(board)
    await board.recordLaunchAdmission(admissionInput(launch, current))
    const savesBefore = store.saveCalls.length

    await assert.rejects(
      board.recordLaunchAdmission(admissionInput(launch, next)),
      exactLaunchError({
        code: "LAUNCH_ILLEGAL_TRANSITION",
        message: `Launch admission cannot move from ${current} to ${next}`,
        jobId: launch.job.id,
        from: current,
        to: next,
      }),
      `${current} -> ${next}`
    )
    assert.equal(store.saveCalls.length, savesBefore)
    assert.equal(board.get(launch.job.id).launch.admission, current)
  }
})

test("admitted launch characterizes hostTaskId and identity validation", async () => {
  const { board, store } = await openBoard()
  const launch = await prepared(board)
  const initialSaves = store.saveCalls.length

  for (const hostTaskId of ["", 0, false]) {
    await assert.rejects(
      board.recordLaunchAdmission(admissionInput(launch, "admitted", { hostTaskId })),
      exactLaunchError({
        name: "TypeError",
        message: "admitted launch requires a non-empty hostTaskId",
      })
    )
  }
  await assert.rejects(
    board.recordLaunchAdmission(
      admissionInput(launch, "admitted", { hostTaskId: "native-replacement" })
    ),
    exactLaunchError({
      code: "LAUNCH_ATTEMPT_CONFLICT",
      message: "A host-native ID cannot replace another launch identity",
      jobId: launch.job.id,
      attemptId: launch.attemptId,
    })
  )
  assert.equal(store.saveCalls.length, initialSaves)
  assert.equal(board.get(launch.job.id).launch.admission, "prepared")
})

test("admitted launch characterizes cancellation, rebinding, timestamps, and interrupt deduplication", async () => {
  const { board, store, clock } = await openBoard()
  const launch = await prepared(board, { binding: "host-assigned" })
  clock.set(12_000)

  const admitted = await board.recordLaunchAdmission(
    admissionInput(launch, "admitted", {
      hostTaskId: "native-session",
      handoff: { state: "pending", intent: "cancel" },
    })
  )

  assert.equal(admitted.interruptRequired, true)
  assert.equal(admitted.job.hostTaskId, "native-session")
  assert.equal(admitted.job.executionState, "cancelling")
  assert.equal(admitted.job.cancelRequestedAt, 12_000)
  assert.equal(admitted.job.terminalAt, undefined)
  assert.equal(admitted.job.launch.admittedAt, 12_000)
  assert.deepEqual(admitted.job.launch.handoff, { state: "pending", intent: "cancel" })
  assert.equal(store.snapshot.jobs[0].launch.admittedAt, 12_000)

  clock.set(13_000)
  const repeated = await board.recordLaunchAdmission(
    admissionInput(launch, "admitted", {
      hostTaskId: "native-session",
      handoff: { state: "pending", intent: "cancel" },
    })
  )
  assert.equal(repeated.interruptRequired, false)
  assert.equal(repeated.job.launch.admittedAt, 13_000)
  assert.equal(repeated.job.cancelRequestedAt, 12_000)

  const savesBefore = store.saveCalls.length
  await assert.rejects(
    board.recordLaunchAdmission(admissionInput(launch, "admitted", { hostTaskId: "native-other" })),
    exactLaunchError({
      code: "LAUNCH_ATTEMPT_CONFLICT",
      message: "A host-native ID cannot replace another launch identity",
      jobId: launch.job.id,
      attemptId: launch.attemptId,
    })
  )
  assert.equal(store.saveCalls.length, savesBefore)
})

test("admitted launch characterizes disposal terminal and notification transitions", async () => {
  const { board, clock } = await openBoard()
  const launch = await prepared(board, { binding: "host-assigned" })
  clock.set(14_000)

  const admitted = await board.recordLaunchAdmission(
    admissionInput(launch, "admitted", {
      hostTaskId: "native-session",
      handoff: { state: "pending", intent: "dispose" },
    })
  )

  assert.equal(admitted.interruptRequired, true)
  assert.equal(admitted.job.executionState, "interrupted")
  assert.equal(admitted.job.terminalAt, 14_000)
  assert.equal(admitted.job.notificationState, "pending")

  clock.set(15_000)
  const repeated = await board.recordLaunchAdmission(
    admissionInput(launch, "admitted", {
      hostTaskId: "native-session",
      handoff: { state: "pending", intent: "dispose" },
    })
  )
  assert.equal(repeated.interruptRequired, false)
  assert.equal(repeated.job.executionState, "interrupted")
  assert.equal(repeated.job.terminalAt, 14_000)
  assert.equal(repeated.job.notificationState, "pending")
})

test("unknown launch characterizes native-process defaults, handoff retention, and unchanged execution", async () => {
  const { board } = await openBoard()
  const launch = await prepared(board)
  const notificationState = board.get(launch.job.id).notificationState

  const unknown = await board.recordLaunchAdmission(
    admissionInput(launch, "unknown", {
      nativeProcess: "exited",
      handoff: { state: "pending", intent: "cancel" },
    })
  )
  assert.equal(unknown.interruptRequired, false)
  assert.equal(unknown.job.launch.admission, "unknown")
  assert.equal(unknown.job.launch.nativeProcess, "exited")
  assert.deepEqual(unknown.job.launch.handoff, { state: "pending", intent: "cancel" })
  assert.equal(unknown.job.executionState, "running")
  assert.equal(unknown.job.notificationState, notificationState)
  assert.equal(unknown.job.terminalAt, undefined)

  const repeated = await board.recordLaunchAdmission(admissionInput(launch, "unknown"))
  assert.equal(repeated.job.launch.nativeProcess, "unknown")
  assert.deepEqual(repeated.job.launch.handoff, { state: "pending", intent: "cancel" })
  assert.equal(repeated.job.executionState, "running")

  const defaulted = await openBoard()
  const defaultedLaunch = await prepared(defaulted.board)
  const result = await defaulted.board.recordLaunchAdmission(
    admissionInput(defaultedLaunch, "unknown")
  )
  assert.equal(result.job.launch.nativeProcess, "unknown")
  assert.deepEqual(result.job.launch.handoff, { state: "unknown" })
})

test("failed-safe launch characterizes trusted evidence validation", async () => {
  for (const evidence of [undefined, { ...FAILED_SAFE_EVIDENCE, creationError: "EACCES" }]) {
    const { board, store } = await openBoard()
    const launch = await prepared(board)
    const savesBefore = store.saveCalls.length
    await assert.rejects(
      board.recordLaunchAdmission(admissionInput(launch, "failed-safe", { evidence })),
      exactLaunchError({
        code: "LAUNCH_NOT_FAILED_SAFE",
        message:
          "failed-safe requires structured ENOENT, no-spawn, no-creation, and no-artifact evidence",
        jobId: launch.job.id,
        attemptId: launch.attemptId,
      })
    )
    assert.equal(store.saveCalls.length, savesBefore)
    assert.equal(board.get(launch.job.id).launch.admission, "prepared")
  }
})

test("failed-safe launch characterizes contradictory persisted reaping evidence", async () => {
  const reapingCases = [
    { schemaVersion: 1, direct: "exited", failedSafe: true, artifacts: {} },
    {
      schemaVersion: 1,
      direct: "not_created",
      failedSafe: true,
      artifacts: { stdout: "a".repeat(64) },
    },
  ]

  for (const reaping of reapingCases) {
    const { board, store } = await openBoard()
    const launch = await prepared(board)
    await board.updateReaping(launch.job.id, reaping)
    const savesBefore = store.saveCalls.length
    await assert.rejects(
      board.recordLaunchAdmission(admissionInput(launch, "failed-safe")),
      exactLaunchError({
        code: "LAUNCH_NOT_FAILED_SAFE",
        message: "persisted reaping evidence contradicts the failed-safe claim",
        jobId: launch.job.id,
        attemptId: launch.attemptId,
      })
    )
    assert.equal(store.saveCalls.length, savesBefore)
    assert.equal(board.get(launch.job.id).launch.admission, "prepared")
  }
})

test("failed-safe launch characterizes terminal, notification, error, and durable-write rules", async () => {
  const { board, store, clock } = await openBoard()
  const launch = await prepared(board)
  clock.set(16_000)

  const failed = await board.recordLaunchAdmission(admissionInput(launch, "failed-safe"))
  const expectedError = {
    code: "LAUNCH_NOT_CREATED",
    message:
      "The host proved no native process was created, so this attempt is failed-safe and is never restarted automatically",
  }
  assert.equal(failed.interruptRequired, false)
  assert.equal(failed.job.executionState, "failed")
  assert.equal(failed.job.notificationState, "pending")
  assert.equal(failed.job.terminalAt, 16_000)
  assert.equal(failed.job.updatedAt, 16_000)
  assert.deepEqual(failed.job.error, expectedError)
  assert.equal(failed.job.launch.admission, "failed-safe")
  assert.equal(failed.job.launch.nativeProcess, "not_created")
  assert.deepEqual(store.snapshot.jobs[0].error, expectedError)

  clock.set(17_000)
  const repeated = await board.recordLaunchAdmission(admissionInput(launch, "failed-safe"))
  assert.equal(repeated.job.executionState, "failed")
  assert.equal(repeated.job.notificationState, "pending")
  assert.equal(repeated.job.terminalAt, 16_000)
  assert.equal(repeated.job.updatedAt, 17_000)
  assert.deepEqual(repeated.job.error, expectedError)

  const late = await openBoard()
  const lateLaunch = await prepared(late.board)
  late.clock.set(18_000)
  late.board.markTerminal(lateLaunch.job.id, { state: "cancelled" })
  late.clock.set(19_000)
  const lateResult = await late.board.recordLaunchAdmission(
    admissionInput(lateLaunch, "failed-safe")
  )
  assert.equal(lateResult.job.executionState, "cancelled")
  assert.equal(lateResult.job.notificationState, "pending")
  assert.equal(lateResult.job.terminalAt, 18_000)
  assert.equal(lateResult.job.updatedAt, 19_000)
  assert.equal(lateResult.job.error, undefined)
  assert.equal(lateResult.job.launch.admission, "failed-safe")
})

test("failed-safe not_created is idempotent for the same key and never restarts", async () => {
  const { board } = await openBoard()
  const preparedLaunch = await prepared(board)
  assert.equal(
    board.enterLaunchGate(preparedLaunch.job.id, preparedLaunch.attemptId, {
      requestHash: preparedLaunch.requestHash,
    }).action,
    "start"
  )

  await board.recordLaunchAdmission({
    jobId: preparedLaunch.job.id,
    attemptId: preparedLaunch.attemptId,
    state: "failed-safe",
    evidence: FAILED_SAFE_EVIDENCE,
    requestHash: preparedLaunch.requestHash,
  })
  const failed = board.get(preparedLaunch.job.id)
  assert.equal(failed.executionState, "failed")
  assert.equal(failed.error.code, "LAUNCH_NOT_CREATED")
  assert.equal(failed.launch.admission, "failed-safe")
  assert.equal(failed.launch.nativeProcess, "not_created")

  const retried = await prepared(board)
  assert.equal(retried.action, "reuse")
  assert.equal(retried.replay, "safe")
  assert.equal(retried.job.id, preparedLaunch.job.id)
  assert.equal(board.list().length, 1)

  // A new generation-qualified key still needs its own attempt and job.
  const retry = await prepared(board, {
    launchKey: "dispatch-1:2",
    hostTaskId: "attempt-2",
    hostAttemptId: "attempt-2",
    previousJobId: preparedLaunch.job.id,
  })
  assert.equal(retry.action, "start")
  assert.notEqual(retry.job.id, preparedLaunch.job.id)
  assert.equal(retry.job.launch.previousJobId, preparedLaunch.job.id)
  assert.equal(retry.replay, "safe")
})

test("post-spawn ambiguity records unknown and forbids automatic retry", async () => {
  const { board } = await openBoard()
  const preparedLaunch = await prepared(board)
  board.enterLaunchGate(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })

  await board.recordLaunchAdmission({
    jobId: preparedLaunch.job.id,
    attemptId: preparedLaunch.attemptId,
    state: "unknown",
    nativeProcess: "unknown",
    handoff: { state: "unknown" },
    requestHash: preparedLaunch.requestHash,
  })
  assert.equal(board.get(preparedLaunch.job.id).launch.admission, "unknown")

  const retried = await prepared(board)
  assert.equal(retried.action, "reconcile")
  assert.equal(retried.replay, "never")
  assert.equal(board.list().length, 1)
})

test("a durable starting record only reconciles after restart", async () => {
  const store = new MemoryStore()
  const clock = makeClock()
  const first = await openBoard({ store, clock })
  const preparedLaunch = await prepared(first.board)
  await first.board.recordLaunchAdmission({
    jobId: preparedLaunch.job.id,
    attemptId: preparedLaunch.attemptId,
    state: "starting",
    requestHash: preparedLaunch.requestHash,
  })

  const second = await openBoard({ store, clock })
  const retried = await prepared(second.board)
  assert.equal(retried.action, "reconcile")
  assert.equal(retried.replay, "never")
})

test("deferred host-assigned admission records cancelling and one in-process interrupt", async () => {
  const { board } = await openBoard()
  const preparedLaunch = await prepared(board, { binding: "host-assigned" })
  assert.equal(preparedLaunch.action, "start")
  board.enterLaunchGate(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })

  // The host-assigned native call is already in flight; cancellation arrives
  // before its ID is known.
  const cancelled = await board.requestLaunchCancellation(
    preparedLaunch.job.id,
    preparedLaunch.attemptId,
    { requestHash: preparedLaunch.requestHash }
  )
  assert.equal(cancelled.executionState, "cancelling")

  const admission = await board.recordLaunchAdmission({
    jobId: preparedLaunch.job.id,
    attemptId: preparedLaunch.attemptId,
    state: "admitted",
    hostTaskId: "native-session-9",
    handoff: { state: "pending", intent: "cancel" },
    requestHash: preparedLaunch.requestHash,
  })
  assert.equal(admission.interruptRequired, true)
  const job = board.get(preparedLaunch.job.id)
  assert.equal(job.hostTaskId, "native-session-9")
  assert.equal(job.executionState, "cancelling")
  assert.deepEqual(job.launch.handoff, { state: "pending", intent: "cancel" })

  // A repeated late admission is in-process deduplicated and cannot demand a
  // second interrupt.
  const repeated = await board.recordLaunchAdmission({
    jobId: preparedLaunch.job.id,
    attemptId: preparedLaunch.attemptId,
    state: "admitted",
    hostTaskId: "native-session-9",
    handoff: { state: "pending", intent: "cancel" },
    requestHash: preparedLaunch.requestHash,
  })
  assert.equal(repeated.interruptRequired, false)

  await board.markLaunchHandoff({
    jobId: preparedLaunch.job.id,
    attemptId: preparedLaunch.attemptId,
    state: "sent",
    requestHash: preparedLaunch.requestHash,
  })
  assert.equal(board.get(preparedLaunch.job.id).launch.handoff.state, "sent")
})

test("deferred host-assigned disposal keeps effects unknown and interrupts once on late admission", async () => {
  const { board } = await openBoard()
  const preparedLaunch = await prepared(board, { binding: "host-assigned" })
  board.enterLaunchGate(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })

  // Disposal arrives before the host-assigned native ID is known: it cannot
  // claim the child was never created.
  await board.disposeLaunch(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  const disposed = board.get(preparedLaunch.job.id)
  assert.equal(
    disposed.executionState,
    "running",
    "no native attempt is settled before a handle exists"
  )
  assert.deepEqual(disposed.launch.handoff, { state: "pending", intent: "dispose" })

  const admission = await board.recordLaunchAdmission({
    jobId: preparedLaunch.job.id,
    attemptId: preparedLaunch.attemptId,
    state: "admitted",
    hostTaskId: "native-session-7",
    handoff: { state: "pending", intent: "dispose" },
    requestHash: preparedLaunch.requestHash,
  })
  assert.equal(admission.interruptRequired, true)
  assert.equal(board.get(preparedLaunch.job.id).hostTaskId, "native-session-7")
  assert.equal(board.get(preparedLaunch.job.id).executionState, "interrupted")

  const repeated = await board.recordLaunchAdmission({
    jobId: preparedLaunch.job.id,
    attemptId: preparedLaunch.attemptId,
    state: "admitted",
    hostTaskId: "native-session-7",
    handoff: { state: "pending", intent: "dispose" },
    requestHash: preparedLaunch.requestHash,
  })
  assert.equal(repeated.interruptRequired, false)

  await board.markLaunchHandoff({
    jobId: preparedLaunch.job.id,
    attemptId: preparedLaunch.attemptId,
    state: "sent",
    requestHash: preparedLaunch.requestHash,
  })
  assert.equal(board.get(preparedLaunch.job.id).launch.handoff.state, "sent")
})

test("restart reconciles pending and unknown handoffs without claiming exactly once", async () => {
  const store = new MemoryStore()
  const clock = makeClock()
  const first = await openBoard({ store, clock })
  const preparedLaunch = await prepared(first.board, { binding: "host-assigned" })
  first.board.enterLaunchGate(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  await first.board.requestLaunchCancellation(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  await first.board.recordLaunchAdmission({
    jobId: preparedLaunch.job.id,
    attemptId: preparedLaunch.attemptId,
    state: "admitted",
    hostTaskId: "native-session-1",
    handoff: { state: "pending", intent: "cancel" },
    requestHash: preparedLaunch.requestHash,
  })

  const interrupts = []
  const second = await openBoard({ store, clock })
  const [reconciled] = await second.board.reconcileLaunchHandoffs({
    interrupt: (job) => interrupts.push(job.id),
  })
  assert.equal(reconciled.action, "effects-unknown")
  assert.equal(reconciled.supported, false)
  assert.equal(reconciled.handoff, "unknown")
  assert.deepEqual(interrupts, [], "no re-send without an idempotent host interrupt")
  assert.equal(second.board.get(preparedLaunch.job.id).launch.handoff.state, "unknown")

  const third = await openBoard({ store, clock })
  const [resent] = await third.board.reconcileLaunchHandoffs({
    idempotentInterrupt: true,
    interrupt: (job) => interrupts.push(job.id),
  })
  assert.equal(resent.action, "resent")
  assert.equal(resent.supported, true)
  assert.equal(resent.handoff, "sent")
  assert.deepEqual(interrupts, [preparedLaunch.job.id])

  const again = await third.board.reconcileLaunchHandoffs({
    idempotentInterrupt: true,
    interrupt: (job) => interrupts.push(job.id),
  })
  assert.equal(again[0].action, "sent")
  assert.deepEqual(interrupts, [preparedLaunch.job.id], "sent handoffs are never re-sent")
})

// ---------------------------------------------------------------------------
// host-assigned admission, duplicate binds, and late attempts
// ---------------------------------------------------------------------------

test("host-assigned binds are idempotent and reject duplicate or mismatched identity", async () => {
  const { board } = await openBoard({ keyedLaunch: false })
  const bind = {
    host: "dsh",
    hostTaskId: "native-1",
    parentSessionId: "parent-1",
    agent: "dsh",
    description: "fixture",
    attemptId: "attempt-1",
  }
  const job = board.bindHostTask(bind)
  const duplicate = board.bindHostTask(bind)
  assert.equal(duplicate.id, job.id)
  assert.equal(job.launch.admission, "admitted")
  assert.equal(job.launch.binding, "host-assigned")
  assert.equal(board.list().length, 1)

  assert.throws(
    () => board.bindHostTask({ ...bind, attemptId: "attempt-2" }),
    failCode("LAUNCH_ATTEMPT_CONFLICT")
  )
  assert.throws(
    () => board.bindHostTask({ ...bind, hostTaskId: "native-2" }),
    failCode("LAUNCH_ATTEMPT_CONFLICT")
  )
})

test("a late old attempt can never mutate or backfill a fresh generation", async () => {
  const { board } = await openBoard()
  const first = await prepared(board, { launchKey: "dispatch-1:1" })
  board.enterLaunchGate(first.job.id, first.attemptId, {
    requestHash: first.requestHash,
  })
  await board.recordLaunchAdmission({
    jobId: first.job.id,
    attemptId: first.attemptId,
    state: "failed-safe",
    evidence: FAILED_SAFE_EVIDENCE,
    requestHash: first.requestHash,
  })

  const second = await prepared(board, {
    launchKey: "dispatch-1:2",
    hostTaskId: "attempt-2",
    hostAttemptId: "attempt-2",
    previousJobId: first.job.id,
  })
  assert.equal(second.action, "start")
  assert.notEqual(second.job.id, first.job.id)

  await assert.rejects(
    board.recordLaunchAdmission({
      jobId: second.job.id,
      attemptId: first.attemptId,
      state: "admitted",
      hostTaskId: "native-old",
      requestHash: second.requestHash,
    }),
    failCode("LAUNCH_ATTEMPT_CONFLICT")
  )

  const writer = core.createTrustedResultWriter({
    host: "pi",
    profileId: "profile-1",
    kind: "runner",
  })
  await assert.rejects(
    board.recordResult(
      second.job.id,
      { summary: "late result", tasks: [], artifacts: [], diagnostics: [] },
      { writer, attemptId: first.attemptId }
    ),
    failCode("LAUNCH_ATTEMPT_CONFLICT")
  )
  assert.equal(board.get(second.job.id).result, undefined)
})

// ---------------------------------------------------------------------------
// expiry, prune, and unsupported launch boards
// ---------------------------------------------------------------------------

test("expired keys require a new generation and prune keeps unexpired tombstones", async () => {
  const clock = makeClock(1_000)
  const { board } = await openBoard({ clock, launchKeyTtlMs: 1_000 })
  const preparedLaunch = await prepared(board)
  const job = board.get(preparedLaunch.job.id)
  assert.equal(job.launch.expiresAt, 2_000)
  assert.equal(job.launch.expiresAt - job.launch.issuedAt, 1_000)

  board.markTerminal(job.id, { state: "failed" })
  board.markInjected([job.id])
  board.acknowledgeInjected(job.parentSessionId)

  const kept = board.prune({ maxAcknowledged: 0 })
  assert.equal(kept.length, 0, "a live launch key blocks physical retention")
  assert.equal(board.get(job.id) !== undefined, true)

  clock.set(2_001)
  await assert.rejects(prepared(board), failCode("LAUNCH_KEY_EXPIRED"))
  const removed = board.prune({ maxAcknowledged: 0 })
  assert.equal(removed.length, 1)
  assert.equal(removed[0].id, job.id)
  const tombstone = board.snapshot().tombstones.find((entry) => entry.jobId === job.id)
  assert.deepEqual(tombstone.launch, {
    key: "dispatch-1:1",
    requestHash: preparedLaunch.requestHash,
    attemptId: "attempt-1",
    expiresAt: 2_000,
  })
  await assert.rejects(prepared(board), failCode("LAUNCH_KEY_EXPIRED"))
})

test("a durable no-key launch keeps the default thirty day retention", async () => {
  const { board } = await openBoard({ clock: makeClock(5_000) })
  const result = await prepared(board)
  assert.equal(result.job.launch.expiresAt, 5_000 + LAUNCH_KEY_TTL_MS)
})

test("keyed launch is unsupported without a keyed host, durable store, or tenure", async () => {
  const plain = await openBoard({ keyedLaunch: false })
  await assert.rejects(prepared(plain.board), failCode("LAUNCH_UNSUPPORTED"))

  const storeless = await JobBoard.open({
    keyedLaunch: true,
    ownership: ownershipHandle(),
    clock: makeClock(),
    idGenerator: nextIdGenerator(),
  })
  await assert.rejects(prepared(storeless), failCode("LAUNCH_UNSUPPORTED"))

  const unowned = await openBoard({ ownership: ownershipHandle({ fail: true }) })
  await assert.rejects(prepared(unowned.board), failCode("LAUNCH_UNSUPPORTED"))

  const degraded = await openBoard()
  degraded.ownership.lose()
  await assert.rejects(prepared(degraded.board), failCode("LAUNCH_UNSUPPORTED"))
})

test("launch records persist only hashes, never prompts or secret environment values", async () => {
  const { board, store } = await openBoard()
  await prepared(board, {
    prompt: "secret prompt material",
    env: { OMAGENTS_SECRET: "top-secret-value" },
  })
  const serialized = JSON.stringify(store.snapshot)
  assert.ok(!serialized.includes("secret prompt material"))
  assert.ok(!serialized.includes("top-secret-value"))
  assert.match(serialized, /"requestHash":"[0-9a-f]{64}"/)
})

// ---------------------------------------------------------------------------
// Start-window, fencing, binding, and retry regressions
// ---------------------------------------------------------------------------

test("cancellation during prepare readback settles cancelled/not_created with no child", async () => {
  const { board, store } = await openBoard()
  let releaseLoad
  const loadGate = new Promise((resolve) => {
    releaseLoad = resolve
  })
  store.loadGate = loadGate

  const preparing = prepared(board)
  await waitFor(() => board.list().length === 1, "the prepared job to become visible")
  const job = board.list()[0]
  const cancelling = board.requestLaunchCancellation(job.id, job.launch.hostAttemptId, {
    requestHash: job.launch.requestHash,
  })
  releaseLoad()

  const preparedResult = await preparing
  const cancelled = await cancelling
  assert.equal(preparedResult.action, "cancelled")
  assert.equal(cancelled.executionState, "cancelled")
  assert.equal(board.get(job.id).launch.nativeProcess, "not_created")

  const retried = await prepared(board)
  assert.equal(retried.action, "reuse")
  assert.equal(retried.replay, "never")
})

test("prepare readback failure keeps a safety gate that settles cancelled/not_created", async () => {
  const { board, store } = await openBoard()
  store.failNextLoad = true
  await assert.rejects(prepared(board), failCode("LAUNCH_READBACK_FAILED"))
  const [job] = board.list()
  assert.ok(job, "the failed readback leaves the visible prepared record")
  assert.ok(board.getLaunchGate(job.id), "the safety gate is retained")

  const cancelled = await board.requestLaunchCancellation(job.id, job.launch.hostAttemptId, {
    requestHash: job.launch.requestHash,
  })
  assert.equal(cancelled.executionState, "cancelled")
  assert.equal(board.get(job.id).launch.nativeProcess, "not_created")
  assert.equal(board.getLaunchGate(job.id).state, "settled")
  await assert.rejects(
    prepared(board, {
      launchKey: "dispatch-1:2",
      hostTaskId: "attempt-2",
      hostAttemptId: "attempt-2",
      previousJobId: job.id,
    }),
    failCode("LAUNCH_UNSUPPORTED")
  )
})

test("ownership loss still registers the in-memory safety intent before durability fails", async () => {
  const { board, ownership } = await openBoard()
  const preparedLaunch = await prepared(board)
  ownership.lose()
  await assert.rejects(
    board.requestLaunchCancellation(preparedLaunch.job.id, preparedLaunch.attemptId, {
      requestHash: preparedLaunch.requestHash,
    }),
    failCode("LAUNCH_UNSUPPORTED")
  )
  const job = board.get(preparedLaunch.job.id)
  assert.equal(job.executionState, "cancelled")
  assert.equal(job.launch.nativeProcess, "not_created")
  assert.equal(board.getLaunchGate(job.id).cancelIntent, true)
})

test("unkeyed provisional host-assigned attempts still rebind to the native ID", async () => {
  const { board } = await openBoard({ keyedLaunch: false })
  const preparedLaunch = await board.prepareLaunch(
    launchRequest({
      launchKey: undefined,
      binding: "host-assigned",
      hostTaskId: "attempt-1",
      hostAttemptId: "attempt-1",
    })
  )
  assert.equal(preparedLaunch.action, "start")
  const bound = board.bindHostTask({
    host: "pi",
    hostTaskId: "native-rebound",
    parentSessionId: "parent-1",
    agent: "pi",
    description: "unkeyed rebind",
    attemptId: preparedLaunch.attemptId,
  })
  assert.equal(bound.id, preparedLaunch.job.id)
  assert.equal(bound.hostTaskId, "native-rebound")
  assert.equal(bound.launch.admission, "admitted")
  assert.equal(bound.launch.binding, "host-assigned")
})

test("retry lineage requires a proven failed-safe predecessor, including after prune", async () => {
  const clock = makeClock(1_000)
  const { board } = await openBoard({ clock, launchKeyTtlMs: 1_000 })

  const admitted = await prepared(board, {
    launchKey: "admitted-retry:1",
    hostTaskId: "attempt-admitted",
    hostAttemptId: "attempt-admitted",
  })
  board.enterLaunchGate(admitted.job.id, admitted.attemptId, {
    requestHash: admitted.requestHash,
  })
  await board.recordLaunchAdmission({
    jobId: admitted.job.id,
    attemptId: admitted.attemptId,
    state: "admitted",
    hostTaskId: admitted.attemptId,
    handoff: { state: "sent" },
    requestHash: admitted.requestHash,
  })
  board.markTerminal(admitted.job.id, { state: "completed" })
  board.markInjected([admitted.job.id])
  board.acknowledgeInjected(admitted.job.parentSessionId)
  await assert.rejects(
    prepared(board, {
      launchKey: "admitted-retry:2",
      hostTaskId: "attempt-admitted-2",
      hostAttemptId: "attempt-admitted-2",
      previousJobId: admitted.job.id,
    }),
    failCode("LAUNCH_RETRY_LINKAGE")
  )

  const failed = await prepared(board, {
    launchKey: "pruned-retry:1",
    hostTaskId: "attempt-failed",
    hostAttemptId: "attempt-failed",
  })
  board.enterLaunchGate(failed.job.id, failed.attemptId, {
    requestHash: failed.requestHash,
  })
  await board.recordLaunchAdmission({
    jobId: failed.job.id,
    attemptId: failed.attemptId,
    state: "failed-safe",
    evidence: FAILED_SAFE_EVIDENCE,
    requestHash: failed.requestHash,
  })
  board.markInjected([failed.job.id])
  board.acknowledgeInjected(failed.job.parentSessionId)

  clock.set(2_001)
  assert.equal(board.prune({ maxAcknowledged: 0 }).length >= 2, true)
  const tombstone = board.snapshot().tombstones.find((entry) => entry.jobId === failed.job.id)
  assert.equal(tombstone.launch.admission, "failed-safe")
  assert.equal(tombstone.launch.nativeProcess, "not_created")

  await assert.rejects(
    prepared(board, {
      launchKey: "pruned-retry:2",
      hostTaskId: "attempt-failed-linked",
      hostAttemptId: "attempt-failed-linked",
    }),
    failCode("LAUNCH_RETRY_LINKAGE")
  )
  const linked = await prepared(board, {
    launchKey: "pruned-retry:2",
    hostTaskId: "attempt-failed-2",
    hostAttemptId: "attempt-failed-2",
    previousJobId: failed.job.id,
  })
  assert.equal(linked.action, "start")
  assert.equal(linked.job.launch.previousJobId, failed.job.id)
})

test("a same-key caller during starting joins with effects-pending instead of reconcile", async () => {
  const { board } = await openBoard()
  const preparedLaunch = await prepared(board)
  board.enterLaunchGate(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  const joined = await prepared(board)
  assert.equal(joined.action, "reuse")
  assert.equal(joined.effects, "pending")
  assert.equal(joined.replay, "never")
  assert.equal(board.list().length, 1)
})

test("failed-safe requires structured ENOENT/no-spawn/no-creation/no-artifact evidence", async () => {
  const { board } = await openBoard()
  const preparedLaunch = await prepared(board)
  board.enterLaunchGate(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  await assert.rejects(
    board.recordLaunchAdmission({
      jobId: preparedLaunch.job.id,
      attemptId: preparedLaunch.attemptId,
      state: "failed-safe",
      nativeProcess: "not_created",
      requestHash: preparedLaunch.requestHash,
    }),
    failCode("LAUNCH_NOT_FAILED_SAFE")
  )
  await assert.rejects(
    board.recordLaunchAdmission({
      jobId: preparedLaunch.job.id,
      attemptId: preparedLaunch.attemptId,
      state: "failed-safe",
      evidence: { ...FAILED_SAFE_EVIDENCE, creationError: "EACCES" },
      requestHash: preparedLaunch.requestHash,
    }),
    failCode("LAUNCH_NOT_FAILED_SAFE")
  )
})

test("ownership loss between the start gate and admission refuses the keyed mutation", async () => {
  const { board, ownership } = await openBoard()
  const preparedLaunch = await prepared(board)
  board.enterLaunchGate(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  ownership.lose()
  await assert.rejects(
    board.recordLaunchAdmission({
      jobId: preparedLaunch.job.id,
      attemptId: preparedLaunch.attemptId,
      state: "admitted",
      hostTaskId: preparedLaunch.attemptId,
      handoff: { state: "sent" },
      requestHash: preparedLaunch.requestHash,
    }),
    failCode("LAUNCH_UNSUPPORTED")
  )
})

test("an admission readback failure sticky-degrades later keyed starts", async () => {
  const { board, store } = await openBoard()
  const preparedLaunch = await prepared(board)
  board.enterLaunchGate(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  store.failNextLoad = true
  await assert.rejects(
    board.recordLaunchAdmission({
      jobId: preparedLaunch.job.id,
      attemptId: preparedLaunch.attemptId,
      state: "admitted",
      hostTaskId: preparedLaunch.attemptId,
      handoff: { state: "sent" },
      requestHash: preparedLaunch.requestHash,
    }),
    failCode("LAUNCH_READBACK_FAILED")
  )
  await assert.rejects(
    prepared(board, {
      launchKey: "dispatch-1:2",
      hostTaskId: "attempt-2",
      hostAttemptId: "attempt-2",
      previousJobId: preparedLaunch.job.id,
    }),
    failCode("LAUNCH_UNSUPPORTED")
  )
})

test("keyed host binding requires an existing reservation and completes durably", async () => {
  const { board } = await openBoard()
  await assert.rejects(
    board.bindHostTask({
      host: "pi",
      hostTaskId: "native-direct",
      parentSessionId: "parent-1",
      agent: "pi",
      description: "no reservation",
      attemptId: "attempt-x",
      launchKey: "dispatch-x:1",
      requestHash: "a".repeat(64),
    }),
    failCode("LAUNCH_UNSUPPORTED")
  )

  const preparedLaunch = await prepared(board, {
    binding: "host-assigned",
  })
  const bound = await board.bindHostTask({
    host: "pi",
    hostTaskId: "native-bound",
    parentSessionId: "parent-1",
    agent: "pi",
    description: "bound",
    attemptId: preparedLaunch.attemptId,
    launchKey: "dispatch-1:1",
    requestHash: preparedLaunch.requestHash,
    profileId: "profile-1",
    handoff: { state: "sent" },
  })
  assert.equal(bound.id, preparedLaunch.job.id)
  assert.equal(bound.hostTaskId, "native-bound")
  assert.equal(bound.launch.admission, "admitted")
  assert.equal(bound.launch.binding, "host-assigned")
})

test("omitting launchKey cannot bind a keyed reservation through the unkeyed path", async () => {
  const { board } = await openBoard()
  const preparedLaunch = await prepared(board, { binding: "host-assigned" })

  await assert.rejects(
    async () =>
      board.bindHostTask({
        host: "pi",
        hostTaskId: "native-omitted",
        parentSessionId: "parent-1",
        agent: "pi",
        description: "omitted key",
        attemptId: preparedLaunch.attemptId,
      }),
    failCode("LAUNCH_KEY_CONFLICT")
  )
  assert.equal(board.get(preparedLaunch.job.id).launch.admission, "prepared")

  const bound = await board.bindHostTask({
    host: "pi",
    hostTaskId: "native-derived",
    parentSessionId: "parent-1",
    agent: "pi",
    description: "derived key",
    attemptId: preparedLaunch.attemptId,
    requestHash: preparedLaunch.requestHash,
  })
  assert.equal(bound.id, preparedLaunch.job.id)
  assert.equal(bound.hostTaskId, "native-derived")
  assert.equal(bound.launch.admission, "admitted")
  assert.equal(bound.launch.launchKey, "dispatch-1:1")
})

test("a repeated identical cancellation preserves proven sent handoff delivery", async () => {
  const { board } = await openBoard()
  const preparedLaunch = await prepared(board)
  board.enterLaunchGate(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  await board.recordLaunchAdmission({
    jobId: preparedLaunch.job.id,
    attemptId: preparedLaunch.attemptId,
    state: "admitted",
    hostTaskId: preparedLaunch.attemptId,
    handoff: { state: "sent" },
    requestHash: preparedLaunch.requestHash,
  })

  await board.requestLaunchCancellation(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  await board.markLaunchHandoff({
    jobId: preparedLaunch.job.id,
    attemptId: preparedLaunch.attemptId,
    state: "sent",
    requestHash: preparedLaunch.requestHash,
  })
  const first = board.get(preparedLaunch.job.id).launch.handoff
  assert.deepEqual(first, { state: "sent", intent: "cancel" })

  await board.requestLaunchCancellation(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  assert.deepEqual(board.get(preparedLaunch.job.id).launch.handoff, first)
  assert.equal(board.get(preparedLaunch.job.id).executionState, "cancelling")
})

test("cancellation followed by disposal never erases proven sent delivery", async () => {
  const { board } = await openBoard()
  const preparedLaunch = await prepared(board)
  board.enterLaunchGate(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  await board.recordLaunchAdmission({
    jobId: preparedLaunch.job.id,
    attemptId: preparedLaunch.attemptId,
    state: "admitted",
    hostTaskId: preparedLaunch.attemptId,
    handoff: { state: "sent" },
    requestHash: preparedLaunch.requestHash,
  })
  await board.requestLaunchCancellation(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  await board.markLaunchHandoff({
    jobId: preparedLaunch.job.id,
    attemptId: preparedLaunch.attemptId,
    state: "sent",
    requestHash: preparedLaunch.requestHash,
  })

  await board.disposeLaunch(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  assert.deepEqual(board.get(preparedLaunch.job.id).launch.handoff, {
    state: "sent",
    intent: "cancel",
  })
  assert.equal(board.getLaunchGate(preparedLaunch.job.id).disposeIntent, true)
})

test("invalid retry generation linkage is rejected before a new attempt is created", async () => {
  const first = await openBoard()
  const preparedLaunch = await prepared(first.board)
  await assert.rejects(
    prepared(first.board, {
      launchKey: "dispatch-1:2",
      hostTaskId: "attempt-2",
      hostAttemptId: "attempt-2",
      previousJobId: preparedLaunch.job.id,
    }),
    failCode("LAUNCH_RETRY_LINKAGE")
  )
  await assert.rejects(
    prepared(first.board, {
      launchKey: "dispatch-1:2",
      hostTaskId: "attempt-2",
      hostAttemptId: "attempt-2",
    }),
    failCode("LAUNCH_RETRY_LINKAGE")
  )
  await assert.rejects(
    prepared(first.board, {
      launchKey: "dispatch-2:2",
      hostTaskId: "attempt-3",
      hostAttemptId: "attempt-3",
      previousJobId: "missing-job",
    }),
    failCode("LAUNCH_RETRY_LINKAGE")
  )

  const second = await openBoard()
  const failed = await prepared(second.board)
  second.board.enterLaunchGate(failed.job.id, failed.attemptId, {
    requestHash: failed.requestHash,
  })
  await second.board.recordLaunchAdmission({
    jobId: failed.job.id,
    attemptId: failed.attemptId,
    state: "failed-safe",
    evidence: FAILED_SAFE_EVIDENCE,
    requestHash: failed.requestHash,
  })
  const linked = await prepared(second.board, {
    launchKey: "dispatch-1:2",
    hostTaskId: "attempt-2",
    hostAttemptId: "attempt-2",
    previousJobId: failed.job.id,
  })
  assert.equal(linked.action, "start")
  assert.equal(linked.job.launch.previousJobId, failed.job.id)
})

test("pruned launch keys match only their host/profile/parent namespace", async () => {
  const clock = makeClock(1_000)
  const { board } = await openBoard({ clock, launchKeyTtlMs: 1_000 })
  const preparedLaunch = await prepared(board)
  board.markTerminal(preparedLaunch.job.id, { state: "failed" })
  board.markInjected([preparedLaunch.job.id])
  board.acknowledgeInjected(preparedLaunch.job.parentSessionId)
  clock.set(2_001)
  assert.equal(board.prune({ maxAcknowledged: 0 }).length, 1)

  await assert.rejects(prepared(board), failCode("LAUNCH_KEY_EXPIRED"))
  const other = await prepared(board, {
    host: "other-host",
    agent: "other-agent",
    hostTaskId: "attempt-other",
    hostAttemptId: "attempt-other",
  })
  assert.equal(other.action, "start")
  assert.equal(board.list().length, 1)
  assert.ok(board.get(other.job.id))
})

test("launch-bound results require the bound event attempt identity", async () => {
  const { board } = await openBoard()
  const preparedLaunch = await prepared(board)
  board.enterLaunchGate(preparedLaunch.job.id, preparedLaunch.attemptId, {
    requestHash: preparedLaunch.requestHash,
  })
  await board.recordLaunchAdmission({
    jobId: preparedLaunch.job.id,
    attemptId: preparedLaunch.attemptId,
    state: "admitted",
    hostTaskId: preparedLaunch.attemptId,
    handoff: { state: "sent" },
    requestHash: preparedLaunch.requestHash,
  })
  const writer = core.createTrustedResultWriter({
    host: "pi",
    profileId: "profile-1",
    kind: "runner",
  })
  const result = { summary: "done", tasks: [], artifacts: [], diagnostics: [] }
  await assert.rejects(
    board.recordResult(preparedLaunch.job.id, result, { writer }),
    failCode("LAUNCH_ATTEMPT_CONFLICT")
  )
  await assert.rejects(
    board.recordResult(preparedLaunch.job.id, result, { writer, attemptId: "other" }),
    failCode("LAUNCH_ATTEMPT_CONFLICT")
  )
  const recorded = await board.recordResult(preparedLaunch.job.id, result, {
    writer,
    attemptId: preparedLaunch.attemptId,
  })
  assert.ok(recorded.result)
})

// ---------------------------------------------------------------------------
// Pi host: preallocated binding, durable prepare, and admission persistence
// ---------------------------------------------------------------------------

/**
 * Each temp profile owns exactly one Board Service. Stopping it before the
 * directory is removed keeps this suite deterministic: services never
 * accumulate across tests, and no test can connect to another test's service.
 */
function makeConfigDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-launch-pi-"))
  t.after(async () => {
    await core.stopBoardService({ profileRoot: directory }).catch(() => {})
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
  })
  return directory
}

function createRecordingRunner(state = {}) {
  const started = []
  const cancels = []
  return {
    started,
    cancels,
    start(options) {
      started.push(options)
      state.onStart?.(options)
      let cancelled = false
      return {
        cancellationSupported: true,
        cancel() {
          if (!cancelled) {
            cancelled = true
            cancels.push(options.jobId)
          }
          return Promise.resolve({ status: "accepted" })
        },
        dispose() {},
      }
    },
  }
}

test("Pi prepares, flushes, and readbacks before the start gate", async (t) => {
  const configDir = makeConfigDir(t)
  const runner = createRecordingRunner({
    onStart(options) {
      const boardPath = path.join(configDir, "omagents", "job-board.json")
      const snapshot = JSON.parse(fs.readFileSync(boardPath, "utf8"))
      const persisted = snapshot.jobs.find((job) => job.id === options.jobId)
      assert.ok(persisted, "the job must be durable before the native start")
      assert.equal(persisted.launch.hostAttemptId, options.hostAttemptId)
      assert.ok(options.hostAttemptId.length > 0)
    },
  })
  const piBoard = await createPiBoard({ core, configDir, runner, idGenerator: randomUUID })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // A test that intentionally degrades persistence cannot dispose cleanly.
    }
  })

  const first = await piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "keyed lane",
    prompt: "do the thing",
    launchKey: "dispatch-9:1",
  })
  assert.equal(first.action, "start")
  assert.equal(runner.started.length, 1)
  assert.equal(first.job.launch.admission, "admitted")

  const reuse = await piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "keyed lane",
    prompt: "do the thing",
    launchKey: "dispatch-9:1",
  })
  assert.equal(reuse.action, "reuse")
  assert.equal(reuse.job.id, first.job.id)
  assert.equal(runner.started.length, 1, "a duplicate key never spawns a second child")

  await assert.rejects(
    piBoard.launchKeyed({
      parentSessionId: "parent-1",
      description: "keyed lane",
      prompt: "a conflicting request",
      launchKey: "dispatch-9:1",
    }),
    failCode("LAUNCH_KEY_CONFLICT")
  )
  assert.equal(runner.started.length, 1)
})

test("Pi failed-safe not_created returns the original failed job on the same key", async (t) => {
  const configDir = makeConfigDir(t)
  const runner = createRecordingRunner({
    onStart(options) {
      options.onExit({
        hostAttemptId: options.hostAttemptId,
        state: "failed",
        error: { code: "SPAWN_FAILED", message: "no child" },
        direct: "not_created",
        failedSafe: true,
        spawnEvidence: FAILED_SAFE_EVIDENCE,
        reaping: {
          schemaVersion: 1,
          direct: "not_created",
          failedSafe: true,
          artifacts: {},
        },
      })
    },
  })
  const piBoard = await createPiBoard({ core, configDir, runner, idGenerator: randomUUID })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // The degraded-store test still owns a valid Board.
    }
  })

  const input = {
    parentSessionId: "parent-1",
    description: "spawn failure",
    prompt: "fail to start",
    launchKey: "dispatch-9:2",
  }
  const first = await piBoard.launchKeyed(input)
  assert.equal(first.job.executionState, "failed")
  assert.equal(first.job.launch.admission, "failed-safe")

  const retried = await piBoard.launchKeyed(input)
  assert.equal(retried.action, "reuse")
  assert.equal(retried.job.id, first.job.id)
  assert.equal(runner.started.length, 1)
})

test("a second Pi process admits a keyed launch on the shared Board", async (t) => {
  const configDir = makeConfigDir(t)
  const firstRunner = createRecordingRunner()
  const first = await createPiBoard({
    core,
    configDir,
    runner: firstRunner,
    idGenerator: randomUUID,
  })
  t.after(async () => {
    try {
      await first.dispose()
    } catch {
      // The first process owns the fixture's remaining cleanup.
    }
  })
  const secondRunner = createRecordingRunner()
  const second = await createPiBoard({
    core,
    configDir,
    runner: secondRunner,
    idGenerator: randomUUID,
  })
  // New semantics: durability belongs to the per-profile Board Service, so a
  // second process is a full participant instead of an in-memory degradation.
  assert.equal(first.durable, true)
  assert.equal(second.durable, true)
  assert.equal(typeof first.client.serviceId, "string")
  assert.equal(second.client.serviceId, first.client.serviceId)

  const result = await second.launchKeyed({
    parentSessionId: "parent-1",
    description: "shared launch",
    prompt: "do it",
    launchKey: "dispatch-second:1",
  })
  assert.equal(result.action, "start")
  assert.equal(secondRunner.started.length, 1, "the second process starts its own child")
  assert.equal(firstRunner.started.length, 0)
  assert.equal(result.job.launch.admission, "admitted")

  // Both processes read the same durable record; a same-key retry from the first
  // process reuses it instead of opening a second attempt.
  await first.board.refresh()
  assert.equal(first.board.get(result.job.id).launch.launchKey, "dispatch-second:1")
  const reuse = await first.launchKeyed({
    parentSessionId: "parent-1",
    description: "shared launch",
    prompt: "do it",
    launchKey: "dispatch-second:1",
  })
  assert.equal(reuse.action, "reuse")
  assert.equal(reuse.job.id, result.job.id)
  assert.equal(firstRunner.started.length, 0)
  assert.equal(secondRunner.started.length, 1)

  await second.dispose()
  assert.equal(first.board.get(result.job.id).launch.launchKey, "dispatch-second:1")
  await first.dispose()
})

test("Pi still interrupts once when the late admission cannot be persisted", async (t) => {
  const configDir = makeConfigDir(t)
  const control = { failNextAdmission: false }
  let piBoard
  const runner = createRecordingRunner({
    onStart(options) {
      // A cancellation races the not-yet-returned native ID.
      piBoard.board.requestCancellation(options.jobId)
      control.failNextAdmission = true
    },
  })
  piBoard = await createPiBoard({ core, configDir, runner, idGenerator: randomUUID })
  // Persistence belongs to the Board Service now, so the failure is injected at
  // the RPC boundary the adapter actually completes admission through.
  const originalAdmission = piBoard.board.recordLaunchAdmission.bind(piBoard.board)
  piBoard.board.recordLaunchAdmission = async (input) => {
    if (control.failNextAdmission) {
      control.failNextAdmission = false
      throw new Error("simulated admission write failure")
    }
    return originalAdmission(input)
  }
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // The intentionally failed admission leaves the Board degraded.
    }
  })

  await assert.rejects(
    piBoard.launchKeyed({
      parentSessionId: "parent-1",
      description: "raced cancel",
      prompt: "race admission",
      launchKey: "dispatch-9:3",
    }),
    /simulated admission write failure/
  )
  assert.deepEqual(
    runner.cancels,
    runner.started.map((options) => options.jobId)
  )
  assert.equal(runner.cancels.length, 1, "the native handle is interrupted exactly once")
})

test("Pi records asynchronous failed-safe and unknown native outcomes", async (t) => {
  const configDir = makeConfigDir(t)
  const runner = createRecordingRunner({
    onStart(options) {
      // Win the admission race: the terminal event arrives before admitted is
      // persisted, and must not be overwritten by the launch path.
      queueMicrotask(() => {
        options.onExit({
          hostAttemptId: options.hostAttemptId,
          state: "failed",
          error: { code: "SPAWN_FAILED", message: "no child" },
          direct: "not_created",
          failedSafe: true,
          spawnEvidence: FAILED_SAFE_EVIDENCE,
          reaping: {
            schemaVersion: 1,
            direct: "not_created",
            failedSafe: true,
            artifacts: {},
          },
        })
      })
    },
  })
  const piBoard = await createPiBoard({ core, configDir, runner, idGenerator: randomUUID })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // Nothing to clean up on a degraded fixture.
    }
  })

  const input = {
    parentSessionId: "parent-1",
    description: "async failed-safe",
    prompt: "spawn async failure",
    launchKey: "async-safe:1",
  }
  const first = await piBoard.launchKeyed(input)
  await waitFor(
    () => piBoard.board.get(first.job.id).launch.admission === "failed-safe",
    "the asynchronous failed-safe admission"
  )
  const failed = piBoard.board.get(first.job.id)
  assert.equal(failed.executionState, "failed")
  assert.equal(failed.launch.nativeProcess, "not_created")

  const retried = await piBoard.launchKeyed(input)
  assert.equal(retried.action, "reuse")
  assert.equal(retried.replay, "safe")
  assert.equal(retried.job.id, first.job.id)
  assert.equal(runner.started.length, 1)
})

test("Pi records asynchronous post-spawn ambiguity as unknown", async (t) => {
  const configDir = makeConfigDir(t)
  const runner = createRecordingRunner({
    onStart(options) {
      setImmediate(() => {
        options.onExit({
          hostAttemptId: options.hostAttemptId,
          state: "failed",
          error: { code: "SUPERVISOR_ERROR", message: "ambiguous spawn" },
          direct: "unknown",
          failedSafe: false,
          reaping: { schemaVersion: 1, direct: "unknown", failedSafe: false },
        })
      })
    },
  })
  const piBoard = await createPiBoard({ core, configDir, runner, idGenerator: randomUUID })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // Nothing to clean up on a degraded fixture.
    }
  })

  const first = await piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "async unknown",
    prompt: "ambiguous spawn",
    launchKey: "async-unknown:1",
  })
  await waitFor(
    () => piBoard.board.get(first.job.id).launch.admission === "unknown",
    "the asynchronous unknown admission"
  )
  const retried = await piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "async unknown",
    prompt: "ambiguous spawn",
    launchKey: "async-unknown:1",
  })
  assert.equal(retried.action, "reconcile")
  assert.equal(retried.replay, "never")
  assert.equal(runner.started.length, 1)
})

test("Pi records a synchronous start exception as unknown and never retries it", async (t) => {
  const configDir = makeConfigDir(t)
  let calls = 0
  const runner = {
    started: [],
    cancels: [],
    start() {
      calls += 1
      throw new Error("start exploded")
    },
  }
  const piBoard = await createPiBoard({ core, configDir, runner, idGenerator: randomUUID })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // The failed start leaves no handle to dispose.
    }
  })

  const input = {
    parentSessionId: "parent-1",
    description: "sync throw",
    prompt: "throw on start",
    launchKey: "sync-throw:1",
  }
  await assert.rejects(piBoard.launchKeyed(input), /start exploded/)
  const [job] = piBoard.board.list()
  assert.equal(job.launch.admission, "unknown")
  assert.equal(job.launch.nativeProcess, "unknown")

  const retried = await piBoard.launchKeyed(input)
  assert.equal(retried.action, "reconcile")
  assert.equal(retried.replay, "never")
  assert.equal(calls, 1)
})

test("Pi disposal interrupts a late native handle exactly once during admission", async (t) => {
  const configDir = makeConfigDir(t)
  let releaseSave
  const saveGate = new Promise((resolve) => {
    releaseSave = resolve
  })
  let blocked = false
  let blockedSave = false
  const runner = createRecordingRunner({
    onStart() {
      blocked = true
    },
  })
  const piBoard = await createPiBoard({ core, configDir, runner, idGenerator: randomUUID })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // Disposal is already part of this test.
    }
  })

  const originalAdmission = piBoard.board.recordLaunchAdmission.bind(piBoard.board)
  piBoard.board.recordLaunchAdmission = async (input) => {
    blockedSave = true
    await saveGate
    return originalAdmission(input)
  }

  const launch = piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "dispose window",
    prompt: "dispose during admission",
    launchKey: "dispose-window:1",
  })
  await waitFor(() => blockedSave, "the admission write to block")
  const [job] = piBoard.board.list()
  const disposal = piBoard.dispose()
  await new Promise((resolve) => setTimeout(resolve, 5))
  releaseSave()
  await Promise.allSettled([launch, disposal])

  const settled = piBoard.board.get(job.id)
  assert.equal(settled.executionState, "interrupted")
  assert.equal(settled.launch.handoff.state, "sent")
  assert.deepEqual(runner.cancels, [job.id], "the late native handle is interrupted once")
})

test("Pi same-key callers join the original start instead of spawning twice", async (t) => {
  const configDir = makeConfigDir(t)
  const runner = createRecordingRunner()
  const piBoard = await createPiBoard({ core, configDir, runner, idGenerator: randomUUID })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // No remaining work in this fixture.
    }
  })

  const input = {
    parentSessionId: "parent-1",
    description: "joined lane",
    prompt: "join the same start",
    launchKey: "joined:1",
  }
  const [first, second] = await Promise.all([
    piBoard.launchKeyed(input),
    piBoard.launchKeyed(input),
  ])
  assert.equal(first.job.id, second.job.id)
  assert.equal(runner.started.length, 1)
  assert.ok(["start", "reuse"].includes(second.action))
})

test("Pi keyed result writes use the event attempt, not the current Board value", async (t) => {
  const configDir = makeConfigDir(t)
  const runner = createRecordingRunner({
    onStart(options) {
      setImmediate(() => {
        options.onExit({
          hostAttemptId: options.hostAttemptId,
          state: "completed",
          resultSummary: "done",
          direct: "exited",
          failedSafe: false,
          result: { summary: "done", tasks: [], artifacts: [], diagnostics: [] },
          reaping: { schemaVersion: 1, direct: "exited", failedSafe: false, artifacts: {} },
        })
      })
    },
  })
  const piBoard = await createPiBoard({ core, configDir, runner, idGenerator: randomUUID })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // Complete fixture.
    }
  })

  const launched = await piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "event attempt",
    prompt: "record result under its attempt",
    launchKey: "event-attempt:1",
  })
  await waitFor(() => piBoard.board.get(launched.job.id).result !== undefined, "the typed result")
  assert.equal(piBoard.board.get(launched.job.id).launch.admission, "admitted")
})

test("Pi rejects a concurrent same-key request whose canonical fields differ", async (t) => {
  const configDir = makeConfigDir(t)
  const runner = createRecordingRunner()
  const piBoard = await createPiBoard({ core, configDir, runner, idGenerator: randomUUID })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // No remaining work in this fixture.
    }
  })

  let releaseAdmission
  const admissionGate = new Promise((resolve) => {
    releaseAdmission = resolve
  })
  const originalAdmission = piBoard.board.recordLaunchAdmission.bind(piBoard.board)
  let blocked = false
  piBoard.board.recordLaunchAdmission = async (input) => {
    blocked = true
    await admissionGate
    return originalAdmission(input)
  }

  const first = piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "conflict lane",
    prompt: "request A",
    launchKey: "conflict:1",
  })
  await waitFor(() => blocked, "the first admission write")
  const conflicting = piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "conflict lane",
    prompt: "request B",
    launchKey: "conflict:1",
  })
  conflicting.catch(() => {})
  await new Promise((resolve) => setTimeout(resolve, 10))
  releaseAdmission()

  const firstResult = await first
  await assert.rejects(conflicting, failCode("LAUNCH_KEY_CONFLICT"))
  assert.equal(runner.started.length, 1)
  assert.equal(piBoard.board.list().length, 1)
  assert.equal(firstResult.action, "start")
})

test("Pi applies late trusted failed-safe evidence after terminal execution", async (t) => {
  const configDir = makeConfigDir(t)
  const runner = createRecordingRunner()
  const piBoard = await createPiBoard({ core, configDir, runner, idGenerator: randomUUID })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // Complete fixture.
    }
  })

  const launched = await piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "late evidence",
    prompt: "terminal then evidence",
    launchKey: "late-evidence:1",
  })
  const options = runner.started[0]
  await options.onExit({
    hostAttemptId: options.hostAttemptId,
    state: "cancelled",
    direct: "unknown",
    failedSafe: false,
    // No `failedSafe` verdict yet: a later trusted failed-safe claim must not be
    // blocked by an earlier unknown checkpoint, while a contradictory explicit
    // `false` would still refuse it (covered by its own characterization test).
    reaping: { schemaVersion: 1, direct: "unknown", artifacts: {} },
  })
  assert.equal(piBoard.board.get(launched.job.id).executionState, "cancelled")

  await options.onExit({
    hostAttemptId: options.hostAttemptId,
    state: "failed",
    direct: "not_created",
    failedSafe: true,
    spawnEvidence: FAILED_SAFE_EVIDENCE,
    reaping: {
      schemaVersion: 1,
      direct: "not_created",
      failedSafe: true,
      artifacts: {},
    },
  })
  await waitFor(
    () => piBoard.board.get(launched.job.id).launch.admission === "failed-safe",
    "late failed-safe evidence"
  )
  const settled = piBoard.board.get(launched.job.id)
  assert.equal(settled.executionState, "cancelled", "terminal execution is never revived")
  assert.equal(settled.notificationState, "pending")
  assert.equal(settled.launch.nativeProcess, "not_created")
})

test("Pi cancellation sends the native interrupt before durability can fail", async (t) => {
  const configDir = makeConfigDir(t)
  const control = { failSettlement: false }
  const runner = createRecordingRunner()
  const piBoard = await createPiBoard({ core, configDir, runner, idGenerator: randomUUID })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // The injected failure leaves the Board degraded.
    }
  })

  const launched = await piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "cancel durability",
    prompt: "cancel before durability",
    launchKey: "cancel-durability:1",
  })
  // Durability is settled by the Board Service; the injected failure is an RPC
  // settlement failure, so the native interrupt must still be sent first.
  const originalCancellation = piBoard.board.requestLaunchCancellation.bind(piBoard.board)
  piBoard.board.requestLaunchCancellation = async (...args) => {
    if (control.failSettlement) {
      control.failSettlement = false
      throw new Error("injected flush failure")
    }
    return originalCancellation(...args)
  }
  control.failSettlement = true
  await assert.rejects(piBoard.cancel(launched.job.id), /injected flush failure/)
  assert.deepEqual(runner.cancels, [launched.job.id])
})

test("Pi disposal is bounded when an existing handle never acknowledges cancellation", async (t) => {
  const configDir = makeConfigDir(t)
  let cancelCalls = 0
  const runner = {
    started: [],
    cancels: [],
    start(options) {
      this.started.push(options)
      return {
        cancellationSupported: true,
        cancel() {
          cancelCalls += 1
          return new Promise(() => {})
        },
      }
    },
  }
  const piBoard = await createPiBoard({
    core,
    configDir,
    runner,
    idGenerator: randomUUID,
    disposalHandoffTimeoutMs: 50,
  })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // Disposal is the assertion under test.
    }
  })

  const launched = await piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "hung cancel",
    prompt: "never acknowledges cancellation",
    launchKey: "hung-cancel:1",
  })
  const started = Date.now()
  await piBoard.dispose()
  assert.ok(Date.now() - started < 1000, "disposal is bounded")
  const settled = piBoard.board.get(launched.job.id)
  assert.equal(settled.executionState, "interrupted")
  assert.equal(settled.launch.handoff.state, "unknown")
  assert.equal(cancelCalls, 1)
})

test("Pi disposal is bounded when the durability settlement never resolves", async (t) => {
  const configDir = makeConfigDir(t)
  const runner = createRecordingRunner()
  const piBoard = await createPiBoard({
    core,
    configDir,
    runner,
    idGenerator: randomUUID,
    disposalHandoffTimeoutMs: 50,
  })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // Disposal is the assertion under test.
    }
  })

  const launched = await piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "hung settlement",
    prompt: "settlement never resolves",
    launchKey: "hung-settlement:1",
  })
  // The durable disposal settlement never resolves: disposal must still be
  // bounded and settle this process's own attempt as interrupted.
  const originalDispose = piBoard.board.disposeLaunch.bind(piBoard.board)
  piBoard.board.disposeLaunch = () => new Promise(() => {})
  const started = Date.now()
  await piBoard.dispose()
  assert.ok(Date.now() - started < 1000, "durability settlement is bounded")
  const settled = piBoard.board.get(launched.job.id)
  assert.equal(settled.executionState, "interrupted")
  assert.equal(settled.launch.admission, "admitted")
  piBoard.board.disposeLaunch = originalDispose
})

test("Pi launch settlement is bounded when the late handle never acknowledges", async (t) => {
  const configDir = makeConfigDir(t)
  let piBoard
  let cancelCalls = 0
  const runner = {
    started: [],
    cancels: [],
    start(options) {
      this.started.push(options)
      piBoard.board.requestCancellation(options.jobId)
      return {
        cancellationSupported: true,
        cancel() {
          cancelCalls += 1
          return new Promise(() => {})
        },
      }
    },
  }
  piBoard = await createPiBoard({
    core,
    configDir,
    runner,
    idGenerator: randomUUID,
    disposalHandoffTimeoutMs: 50,
  })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // The fixture already timed out its handoff.
    }
  })

  const started = Date.now()
  const result = await piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "bounded late handle",
    prompt: "late handle never acknowledges",
    launchKey: "bounded-late:1",
  })
  assert.ok(Date.now() - started < 1000, "the launch handoff is bounded")
  assert.equal(cancelCalls, 1)
  assert.equal(result.action, "start")
  assert.equal(piBoard.board.get(result.job.id).launch.handoff.state, "unknown")
})

test("Pi ordinary keyed cancellation survives a synchronous native cancel throw", async (t) => {
  const configDir = makeConfigDir(t)
  let attempts = 0
  const runner = {
    started: [],
    cancels: [],
    start(options) {
      this.started.push(options)
      return {
        cancellationSupported: true,
        cancel() {
          attempts += 1
          throw new Error("synchronous native cancel failure")
        },
      }
    },
  }
  const piBoard = await createPiBoard({ core, configDir, runner, idGenerator: randomUUID })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // The injected cancel failure is part of the assertion.
    }
  })

  const launched = await piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "sync cancel throw",
    prompt: "ordinary cancel throws",
    launchKey: "sync-cancel:1",
  })
  const cancelled = await piBoard.cancel(launched.job.id)
  assert.equal(cancelled.executionState, "cancelling")
  assert.equal(piBoard.board.get(launched.job.id).launch.handoff.state, "unknown")
  assert.equal(attempts, 1)
})

test("Pi late-handle launch settlement survives a synchronous native cancel throw", async (t) => {
  const configDir = makeConfigDir(t)
  let piBoard
  let attempts = 0
  const runner = {
    started: [],
    cancels: [],
    start(options) {
      this.started.push(options)
      piBoard.board.requestCancellation(options.jobId)
      return {
        cancellationSupported: true,
        cancel() {
          attempts += 1
          throw new Error("synchronous late cancel failure")
        },
      }
    },
  }
  piBoard = await createPiBoard({ core, configDir, runner, idGenerator: randomUUID })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // The injected cancel failure is part of the assertion.
    }
  })

  const result = await piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "sync late throw",
    prompt: "late cancel throws",
    launchKey: "sync-late-cancel:1",
  })
  assert.equal(result.action, "start")
  assert.equal(piBoard.board.get(result.job.id).launch.handoff.state, "unknown")
  assert.equal(attempts, 1)
})

test("Pi late-handle disposal with a synchronous cancel throw settles effects-unknown", async (t) => {
  const configDir = makeConfigDir(t)
  let releaseAdmission
  const admissionGate = new Promise((resolve) => {
    releaseAdmission = resolve
  })
  let admitted = false
  let attempts = 0
  const runner = {
    started: [],
    cancels: [],
    start(options) {
      this.started.push(options)
      return {
        cancellationSupported: true,
        cancel() {
          attempts += 1
          throw new Error("synchronous late disposal cancel failure")
        },
      }
    },
  }
  const piBoard = await createPiBoard({ core, configDir, runner, idGenerator: randomUUID })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // Disposal is the assertion under test.
    }
  })

  const originalAdmission = piBoard.board.recordLaunchAdmission.bind(piBoard.board)
  piBoard.board.recordLaunchAdmission = async (input) => {
    const result = await originalAdmission(input)
    if (input.state === "admitted") {
      admitted = true
      await admissionGate
    }
    return result
  }

  const launch = piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "sync late disposal throw",
    prompt: "dispose after durable admission before handle publication",
    launchKey: "sync-late-dispose:1",
  })
  await waitFor(() => admitted, "durable admitted admission")
  const [job] = piBoard.board.list()
  assert.equal(job.launch.admission, "admitted")
  assert.equal(piBoard.board.getLaunchGate(job.id).disposeIntent, false)

  const disposal = piBoard.dispose()
  await waitFor(
    () => piBoard.board.getLaunchGate(job.id)?.disposeIntent === true,
    "disposal intent before the late handle is published"
  )
  releaseAdmission()
  const [launched] = await Promise.all([launch, disposal])

  assert.equal(launched.action, "start")
  const settled = piBoard.board.get(job.id)
  assert.equal(settled.executionState, "interrupted")
  assert.equal(settled.error.code, "LAUNCH_DISPOSAL_UNKNOWN")
  assert.notEqual(settled.error.code, "LAUNCH_DISPOSED")
  assert.deepEqual(settled.launch.handoff, { state: "unknown", intent: "dispose" })
  assert.equal(settled.launch.nativeProcess, "unknown")
  assert.equal(settled.reaping.direct, "unknown")
  assert.equal(settled.reaping.failedSafe, false)
  assert.equal(attempts, 1)

  // The durable Board is written by the profile Board Service now, so its
  // evidence is read from the profile snapshot rather than a host-side store.
  const durable = JSON.parse(
    fs.readFileSync(path.join(configDir, "omagents", "job-board.json"), "utf8")
  )
  const durableJob = durable.jobs.find((entry) => entry.id === job.id)
  assert.equal(durableJob.error.code, "LAUNCH_DISPOSAL_UNKNOWN")
  assert.equal(durableJob.launch.handoff.state, "unknown")
  assert.equal(durableJob.launch.nativeProcess, "unknown")
  assert.equal(durableJob.reaping.direct, "unknown")
})

test("Pi disposal survives a synchronous native cancel throw and settles unknown", async (t) => {
  const configDir = makeConfigDir(t)
  let attempts = 0
  const runner = {
    started: [],
    cancels: [],
    start(options) {
      this.started.push(options)
      return {
        cancellationSupported: true,
        cancel() {
          attempts += 1
          throw new Error("synchronous disposal cancel failure")
        },
      }
    },
  }
  const piBoard = await createPiBoard({
    core,
    configDir,
    runner,
    idGenerator: randomUUID,
    disposalHandoffTimeoutMs: 50,
  })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // Disposal is the assertion under test.
    }
  })

  const launched = await piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "sync dispose throw",
    prompt: "disposal cancel throws",
    launchKey: "sync-dispose:1",
  })
  await piBoard.dispose()
  const settled = piBoard.board.get(launched.job.id)
  assert.equal(settled.executionState, "interrupted")
  assert.equal(settled.launch.handoff.state, "unknown")
  assert.equal(settled.error.code, "LAUNCH_DISPOSAL_UNKNOWN")
  assert.equal(attempts, 1)
})

test("Pi disposal keeps unknown handoff proof when a bounded handoff write times out", async (t) => {
  const configDir = makeConfigDir(t)
  let attempts = 0
  const runner = {
    started: [],
    cancels: [],
    start(options) {
      this.started.push(options)
      return {
        cancellationSupported: true,
        cancel() {
          attempts += 1
          throw new Error("synchronous disposal cancel failure")
        },
      }
    },
  }
  const piBoard = await createPiBoard({
    core,
    configDir,
    runner,
    idGenerator: randomUUID,
    disposalHandoffTimeoutMs: 50,
  })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // Disposal is the assertion under test.
    }
  })

  const launched = await piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "slow handoff write",
    prompt: "bounded handoff write times out after a sync cancel throw",
    launchKey: "slow-handoff:1",
  })
  // Simulate the CI timing window: the Board handoff write takes longer than
  // the bounded disposal handoff timeout, so the observed mirror still shows
  // the original "sent" state when the second loop runs.
  const originalMarkHandoff = piBoard.board.markLaunchHandoff.bind(piBoard.board)
  piBoard.board.markLaunchHandoff = async (input) => {
    if (input.state === "unknown") {
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    return originalMarkHandoff(input)
  }

  await piBoard.dispose()
  const settled = piBoard.board.get(launched.job.id)
  assert.equal(settled.executionState, "interrupted")
  assert.equal(settled.error.code, "LAUNCH_DISPOSAL_UNKNOWN")
  assert.notEqual(settled.error.code, "LAUNCH_DISPOSED")
  assert.equal(attempts, 1)
  piBoard.board.markLaunchHandoff = originalMarkHandoff
})

test("Pi repeated cancellation preserves sent handoff and never re-signals", async (t) => {
  const configDir = makeConfigDir(t)
  const runner = createRecordingRunner()
  const piBoard = await createPiBoard({ core, configDir, runner, idGenerator: randomUUID })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // No remaining work in this fixture.
    }
  })

  const launched = await piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "repeat cancel",
    prompt: "repeat cancellation",
    launchKey: "repeat-cancel:1",
  })
  await piBoard.cancel(launched.job.id)
  assert.deepEqual(piBoard.board.get(launched.job.id).launch.handoff, {
    state: "sent",
    intent: "cancel",
  })
  await piBoard.cancel(launched.job.id)
  assert.deepEqual(piBoard.board.get(launched.job.id).launch.handoff, {
    state: "sent",
    intent: "cancel",
  })
  assert.deepEqual(runner.cancels, [launched.job.id])
})

test("Pi cancellation followed by disposal preserves sent delivery", async (t) => {
  const configDir = makeConfigDir(t)
  const runner = createRecordingRunner()
  const piBoard = await createPiBoard({ core, configDir, runner, idGenerator: randomUUID })
  t.after(async () => {
    try {
      await piBoard.dispose()
    } catch {
      // Disposal is part of the assertion.
    }
  })

  const launched = await piBoard.launchKeyed({
    parentSessionId: "parent-1",
    description: "cancel then dispose",
    prompt: "cancel then dispose",
    launchKey: "cancel-dispose:1",
  })
  await piBoard.cancel(launched.job.id)
  await piBoard.dispose()
  const settled = piBoard.board.get(launched.job.id)
  assert.equal(settled.executionState, "interrupted")
  assert.deepEqual(settled.launch.handoff, { state: "sent", intent: "cancel" })
  assert.equal(settled.error.code, "LAUNCH_DISPOSED")
  assert.deepEqual(runner.cancels, [launched.job.id])
})

// ---------------------------------------------------------------------------
// Retry linkage characterization
// ---------------------------------------------------------------------------

function retryGrantFor(previousJobId, { leaseGeneration = 2, dispatchId = "dispatch-1" } = {}) {
  return core.createAuthoritativeTerminalRetryGrant({
    runId: "run-1",
    dispatchId,
    leaseGeneration,
    previousJobId,
  })
}

test("an authoritative terminal retry grant links a terminal predecessor exactly once", async () => {
  const { board } = await openBoard()
  const first = await prepared(board)
  board.markTerminal(first.job.id, { state: "completed" })

  const retry = await prepared(board, {
    launchKey: "dispatch-1:2",
    hostTaskId: "attempt-2",
    hostAttemptId: "attempt-2",
    previousJobId: first.job.id,
    retryGrant: retryGrantFor(first.job.id),
  })
  assert.equal(retry.action, "start")
  assert.equal(retry.job.launch.previousJobId, first.job.id)
  assert.equal(retry.job.launch.hostAttemptId, "attempt-2")
})

test("a retry grant is rejected when it is untrusted, mismatched, or unproven terminal", async () => {
  const { board } = await openBoard()
  const first = await prepared(board)

  await assert.rejects(
    prepared(board, {
      launchKey: "dispatch-1:2",
      hostTaskId: "attempt-2",
      hostAttemptId: "attempt-2",
      previousJobId: first.job.id,
      retryGrant: { ...retryGrantFor(first.job.id) },
    }),
    exactLaunchError({
      code: "LAUNCH_RETRY_LINKAGE",
      message: "An authoritative terminal retry requires a trusted host grant",
    })
  )
  await assert.rejects(
    prepared(board, {
      launchKey: "dispatch-1:2",
      hostTaskId: "attempt-3",
      hostAttemptId: "attempt-3",
      previousJobId: first.job.id,
      retryGrant: retryGrantFor(first.job.id, { leaseGeneration: 3 }),
    }),
    exactLaunchError({
      code: "LAUNCH_RETRY_LINKAGE",
      message: "The retry grant does not match the launch generation and predecessor",
      launchKey: "dispatch-1:2",
      previousJobId: first.job.id,
    })
  )
  // The predecessor is still running, so even a trusted grant cannot retry it.
  await assert.rejects(
    prepared(board, {
      launchKey: "dispatch-1:2",
      hostTaskId: "attempt-4",
      hostAttemptId: "attempt-4",
      previousJobId: first.job.id,
      retryGrant: retryGrantFor(first.job.id),
    }),
    exactLaunchError({
      code: "LAUNCH_RETRY_LINKAGE",
      message: "An authoritative terminal retry requires a terminal predecessor",
      launchKey: "dispatch-1:2",
      previousJobId: first.job.id,
    })
  )
})

test("retry linkage refuses a live predecessor, a foreign scope, and a reused attempt", async () => {
  const { board } = await openBoard()
  const first = await prepared(board)

  await assert.rejects(
    prepared(board, {
      launchKey: "dispatch-1:2",
      hostTaskId: "attempt-2",
      hostAttemptId: "attempt-2",
      previousJobId: first.job.id,
    }),
    exactLaunchError({
      code: "LAUNCH_RETRY_LINKAGE",
      message: "A retry requires a proven failed-safe not_created predecessor",
      launchKey: "dispatch-1:2",
      previousJobId: first.job.id,
      admission: "prepared",
    })
  )
  await assert.rejects(
    prepared(board, {
      launchKey: "dispatch-1:2",
      hostTaskId: "attempt-3",
      hostAttemptId: "attempt-1",
      previousJobId: first.job.id,
    }),
    exactLaunchError({
      code: "LAUNCH_RETRY_LINKAGE",
      message: "A retry must use a fresh host attempt identity",
      launchKey: "dispatch-1:2",
      previousJobId: first.job.id,
    })
  )
  await assert.rejects(
    prepared(board, {
      launchKey: "dispatch-1:2",
      hostTaskId: "attempt-4",
      hostAttemptId: "attempt-4",
      parentSessionId: "parent-2",
      previousJobId: first.job.id,
    }),
    exactLaunchError({
      code: "LAUNCH_RETRY_LINKAGE",
      message: "A retry must keep its predecessor's host, profile, and parent session",
      launchKey: "dispatch-1:2",
      previousJobId: first.job.id,
    })
  )
  await assert.rejects(
    prepared(board, {
      launchKey: "dispatch-2:2",
      hostTaskId: "attempt-5",
      hostAttemptId: "attempt-5",
      previousJobId: first.job.id,
    }),
    exactLaunchError({
      code: "LAUNCH_RETRY_LINKAGE",
      message: "A retry must advance a generation of the same dispatch launch key",
      launchKey: "dispatch-2:2",
      previousJobId: first.job.id,
    })
  )
})

test("a higher generation without retry linkage names the earlier generation", async () => {
  const { board } = await openBoard()
  const first = await prepared(board)

  await assert.rejects(
    prepared(board, {
      launchKey: "dispatch-1:2",
      hostTaskId: "attempt-2",
      hostAttemptId: "attempt-2",
    }),
    exactLaunchError({
      code: "LAUNCH_RETRY_LINKAGE",
      message: "A higher launch generation requires previousJobId retry linkage",
      launchKey: "dispatch-1:2",
      previousJobId: first.job.id,
    })
  )
  // A first generation with no predecessor stays valid.
  const firstGeneration = await prepared(board, {
    launchKey: "dispatch-9:1",
    hostTaskId: "attempt-9",
    hostAttemptId: "attempt-9",
  })
  assert.equal(firstGeneration.action, "start")
})
