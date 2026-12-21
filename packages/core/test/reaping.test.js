import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { JobBoard } from "../src/index.js"
import { JsonJobStore } from "../src/storage/json-job-store.js"

const STDOUT_ID = "a".repeat(64)
const STDERR_ID = "b".repeat(64)

let counter = 0
function nextId() {
  counter += 1
  return `job-${counter}`
}

async function openBoard() {
  return JobBoard.open({ clock: () => 5_000, idGenerator: nextId })
}

function launch(board, hostTaskId = "attempt-1") {
  return board.registerLaunch({
    host: "pi",
    hostTaskId,
    parentSessionId: "parent-1",
    agent: "pi",
    description: "fixture",
    launch: { schemaVersion: 1, hostAttemptId: hostTaskId },
  })
}

test("reaping evidence merges monotonically and never revives execution or notification", async () => {
  const board = await openBoard()
  const job = launch(board)
  board.markTerminal(job.id, { state: "failed", error: { code: "SPAWN_FAILED", message: "x" } })
  const before = board.get(job.id)

  await board.updateReaping(job.id, {
    schemaVersion: 1,
    direct: "unknown",
    stdout: "clean",
    stderr: "timeout",
    parserEnded: true,
    descendants: "unknown",
    failedSafe: false,
    artifacts: { stdout: STDOUT_ID },
    supervisor: {
      ipc: "clean",
      exit: { code: 0, signal: null, expected: true },
      deadman: "heartbeat-timeout",
      error: { code: "EPIPE", message: "channel lost" },
    },
    problems: ["JSONL_MALFORMED"],
    lateBytes: 5,
  })
  await board.updateReaping(job.id, {
    schemaVersion: 1,
    direct: "not_created",
    stdout: "unknown",
    stderr: "timeout",
    parserEnded: false,
    failedSafe: true,
    artifacts: { stderr: STDERR_ID },
    supervisor: { ipc: "unknown", deadman: "ipc-eof", error: { code: "OTHER", message: "later" } },
    problems: ["STDIO_OVERFLOW"],
    lateBytes: 2,
  })

  const stored = board.get(job.id)
  assert.equal(stored.reaping.direct, "not_created")
  assert.equal(stored.reaping.stdout, "clean", "clean EOF is never downgraded")
  assert.equal(stored.reaping.stderr, "timeout", "timeout is never downgraded to unknown")
  assert.equal(stored.reaping.parserEnded, true)
  assert.equal(stored.reaping.failedSafe, false, "a prior false is never re-asserted")
  assert.deepEqual(stored.reaping.artifacts, { stdout: STDOUT_ID, stderr: STDERR_ID })
  assert.deepEqual(stored.reaping.problems, ["JSONL_MALFORMED", "STDIO_OVERFLOW"])
  assert.equal(stored.reaping.lateBytes, 5)
  assert.equal(stored.reaping.supervisor.ipc, "clean")
  assert.deepEqual(stored.reaping.supervisor.exit, { code: 0, signal: null, expected: true })
  assert.equal(stored.reaping.supervisor.deadman, "heartbeat-timeout")
  assert.deepEqual(stored.reaping.supervisor.error, { code: "EPIPE", message: "channel lost" })

  assert.equal(stored.executionState, before.executionState)
  assert.equal(stored.notificationState, before.notificationState)

  // A later, weaker snapshot cannot regress any accumulated evidence.
  await board.updateReaping(job.id, {
    schemaVersion: 1,
    direct: "unknown",
    stdout: "unknown",
    parserEnded: false,
    supervisor: { ipc: "failed" },
    problems: ["STDIO_SETTLEMENT_TIMEOUT"],
  })
  const finalState = board.get(job.id)
  assert.equal(finalState.reaping.direct, "not_created")
  assert.equal(finalState.reaping.stdout, "clean")
  assert.equal(finalState.reaping.parserEnded, true)
  assert.equal(finalState.reaping.supervisor.ipc, "failed", "adverse IPC evidence is retained")
  assert.deepEqual(finalState.reaping.problems, [
    "JSONL_MALFORMED",
    "STDIO_OVERFLOW",
    "STDIO_SETTLEMENT_TIMEOUT",
  ])
  assert.equal(finalState.executionState, "failed")
})

test("reaping backfill after a terminal outcome preserves the original outcome", async () => {
  const board = await openBoard()
  const job = launch(board, "attempt-2")
  board.markTerminal(job.id, { state: "cancelled" })
  const terminal = board.get(job.id)

  await board.updateReaping(job.id, {
    schemaVersion: 1,
    direct: "unknown",
    stdout: "timeout",
    stderr: "timeout",
    parserEnded: false,
    failedSafe: false,
  })

  assert.equal(board.get(job.id).executionState, "cancelled")
  assert.equal(board.get(job.id).notificationState, terminal.notificationState)
  assert.equal(board.get(job.id).reaping.stdout, "timeout")
})

test("known v1 reaping fields are validated", async () => {
  const board = await openBoard()
  const job = launch(board, "attempt-3")

  await assert.rejects(
    board.updateReaping(job.id, { schemaVersion: 1, stdout: "finished" }),
    /stdout is invalid/
  )
  await assert.rejects(
    board.updateReaping(job.id, { schemaVersion: 1, parserEnded: "yes" }),
    /parserEnded must be a boolean/
  )
  await assert.rejects(
    board.updateReaping(job.id, { schemaVersion: 1, artifacts: { stdout: "not-a-hash" } }),
    /stdout must be a lowercase SHA-256 artifact id/
  )
  await assert.rejects(
    board.updateReaping(job.id, { schemaVersion: 1, artifacts: { other: STDOUT_ID } }),
    /unsupported stream/
  )
  await assert.rejects(
    board.updateReaping(job.id, { schemaVersion: 1, supervisor: { ipc: "maybe" } }),
    /ipc is invalid/
  )
  await assert.rejects(
    board.updateReaping(job.id, {
      schemaVersion: 1,
      supervisor: { exit: { code: 0, signal: null } },
    }),
    /expected must be a boolean/
  )
  await assert.rejects(
    board.updateReaping(job.id, { schemaVersion: 1, lateBytes: -1 }),
    /lateBytes must be a non-negative safe integer/
  )
  await assert.rejects(
    board.updateReaping(job.id, { schemaVersion: 1, problems: "boom" }),
    /problems must be an array/
  )
})

test("a future reaping sub-version stays opaque and cannot be modified", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-core-reaping-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }))
  const filePath = path.join(dir, "job-board.json")
  const seedStore = new JsonJobStore({ filePath, clock: () => 5_000 })
  const seed = await JobBoard.open({ store: seedStore, clock: () => 5_000, idGenerator: nextId })
  const job = launch(seed, "attempt-future")
  await seed.flush()
  const snapshot = seed.snapshot()
  await seed.close()

  const future = { schemaVersion: 2, future: { evidence: "opaque" } }
  snapshot.jobs.find((entry) => entry.id === job.id).reaping = future
  fs.writeFileSync(filePath, `${JSON.stringify(snapshot, null, 2)}\n`)

  const reopened = await JobBoard.open({
    store: new JsonJobStore({ filePath, clock: () => 5_000 }),
    clock: () => 5_000,
  })
  await assert.rejects(
    reopened.updateReaping(job.id, { schemaVersion: 1, direct: "exited" }),
    /future reaping sub-version/
  )
  assert.deepEqual(reopened.get(job.id).reaping, future)
})

test("the first reaping snapshot is stored as a detached copy with schemaVersion 1", async () => {
  const board = await openBoard()
  const job = launch(board, "attempt-copy")

  const input = {
    schemaVersion: 1,
    direct: "exited",
    stdout: "clean",
    artifacts: { stdout: STDOUT_ID },
    supervisor: { ipc: "clean" },
    problems: ["JSONL_MALFORMED"],
  }
  await board.updateReaping(job.id, input)
  const stored = board.get(job.id).reaping

  assert.deepEqual(stored, {
    schemaVersion: 1,
    direct: "exited",
    stdout: "clean",
    artifacts: { stdout: STDOUT_ID },
    supervisor: { ipc: "clean" },
    problems: ["JSONL_MALFORMED"],
  })
  assert.notEqual(stored, input, "the stored snapshot is not the caller's object")
  assert.notEqual(stored.artifacts, input.artifacts)
  assert.notEqual(stored.problems, input.problems)

  // Mutating the caller's object after the write cannot change durable state.
  input.artifacts.stdout = STDERR_ID
  input.problems.push("STDIO_OVERFLOW")
  assert.deepEqual(board.get(job.id).reaping, stored)
})

test("a merge never introduces an empty artifacts, supervisor, problems, or evidence key", async () => {
  const board = await openBoard()
  const job = launch(board, "attempt-sparse")

  await board.updateReaping(job.id, { schemaVersion: 1, direct: "unknown" })
  await board.updateReaping(job.id, { schemaVersion: 1, stderr: "timeout", lateBytes: 7 })

  const stored = board.get(job.id).reaping
  assert.deepEqual(Object.keys(stored).sort(), ["direct", "lateBytes", "schemaVersion", "stderr"])
  assert.equal(stored.direct, "unknown")
  assert.equal(stored.stderr, "timeout")
  assert.equal(stored.stdout, undefined, "an absent stream stays absent")

  // A single-sided late-byte observation keeps its value instead of defaulting.
  await board.updateReaping(job.id, { schemaVersion: 1, lateBytes: 3 })
  assert.equal(board.get(job.id).reaping.lateBytes, 7, "late bytes never decrease")
})

test("merged problems and evidence keep first-seen order without duplicates", async () => {
  const board = await openBoard()
  const job = launch(board, "attempt-order")

  await board.updateReaping(job.id, {
    schemaVersion: 1,
    problems: ["B_PROBLEM", "A_PROBLEM"],
    evidence: ["DIRECT_EXIT"],
    supervisor: { ipc: "clean", deadman: "heartbeat-timeout" },
  })
  await board.updateReaping(job.id, {
    schemaVersion: 1,
    problems: ["A_PROBLEM", "C_PROBLEM"],
    evidence: ["REAPING_UNKNOWN", "DIRECT_EXIT"],
    supervisor: { error: { code: "EPIPE", message: "lost" }, ipc: "failed" },
  })

  const stored = board.get(job.id).reaping
  assert.deepEqual(stored.problems, ["B_PROBLEM", "A_PROBLEM", "C_PROBLEM"])
  assert.deepEqual(stored.evidence, ["DIRECT_EXIT", "REAPING_UNKNOWN"])
  assert.deepEqual(stored.supervisor, {
    ipc: "failed",
    deadman: "heartbeat-timeout",
    error: { code: "EPIPE", message: "lost" },
  })
})
