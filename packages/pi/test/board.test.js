import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import * as core from "@omagents/core"

import { createPiBoard, JOB_BOARD_LOCK } from "../src/board.js"

function makeConfigDir(t) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-board-"))
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }))
  return configDir
}

function createFakeRunner() {
  const started = []
  return {
    started,
    get last() {
      return started[started.length - 1]
    },
    start(options) {
      const entry = {
        options,
        cancelled: 0,
        exited: false,
        emitExit(event) {
          if (entry.exited) throw new Error("onExit called twice")
          entry.exited = true
          options.onExit(event)
        },
        cancel() {
          entry.cancelled += 1
        },
      }
      started.push(entry)
      return { cancel: () => entry.cancel() }
    },
  }
}

test("a launched job is running and settles completed with its summary", async (t) => {
  const fake = createFakeRunner()
  const piBoard = await createPiBoard({ core, configDir: makeConfigDir(t), runner: fake })

  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "do it" })
  assert.equal(piBoard.board.get(job.id).executionState, "running")
  assert.equal(piBoard.board.get(job.id).host, "pi")
  assert.equal(fake.started.length, 1)

  fake.last.emitExit({ state: "completed", resultSummary: "done" })
  assert.equal(piBoard.board.get(job.id).executionState, "completed")
  assert.equal(piBoard.board.get(job.id).notificationState, "pending")
  assert.match(piBoard.snapshotText("p1"), /done/)

  await piBoard.dispose()
})

test("cancellation stays cancelling until the child exits", async (t) => {
  const fake = createFakeRunner()
  const piBoard = await createPiBoard({ core, configDir: makeConfigDir(t), runner: fake })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "do it" })

  piBoard.cancel(job.id)
  assert.equal(piBoard.board.get(job.id).executionState, "cancelling")
  assert.equal(fake.last.cancelled, 1)

  fake.last.emitExit({ state: "cancelled" })
  assert.equal(piBoard.board.get(job.id).executionState, "cancelled")

  await piBoard.dispose()
})

test("a zero exit without a final response is failed, never completed", async (t) => {
  const fake = createFakeRunner()
  const piBoard = await createPiBoard({ core, configDir: makeConfigDir(t), runner: fake })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "do it" })

  fake.last.emitExit({
    state: "failed",
    error: { code: "EMPTY_RESULT", message: "no final response" },
  })
  assert.equal(piBoard.board.get(job.id).executionState, "failed")
  assert.equal(piBoard.board.get(job.id).error.code, "EMPTY_RESULT")

  await piBoard.dispose()
})

test("restart marks running jobs interrupted and never completed", async (t) => {
  const configDir = makeConfigDir(t)
  const fake = createFakeRunner()
  const first = await createPiBoard({ core, configDir, runner: fake })
  const job = first.launch({ parentSessionId: "p1", description: "scan", prompt: "do it" })
  await first.dispose()

  const recovered = first.board.get(job.id)
  assert.equal(recovered.executionState, "interrupted")
  assert.match(recovered.error.message, /HOST_RESTARTED/)

  const second = await createPiBoard({ core, configDir, runner: fake })
  assert.equal(second.board.get(job.id).executionState, "interrupted")
  assert.equal(second.board.get(job.id).notificationState, "pending")
  await second.dispose()
})

test("a persisted running job is interrupted when the next runtime opens", async (t) => {
  const configDir = makeConfigDir(t)
  const store = new core.JsonJobStore({
    filePath: path.join(configDir, "omagents", "job-board.json"),
  })
  const board = await core.JobBoard.open({ store })
  const job = board.registerLaunch({
    host: "pi",
    hostTaskId: "stale-1",
    parentSessionId: "p1",
    agent: "pi",
    description: "stale",
  })
  await board.flush()
  await board.close()

  const refreshed = await createPiBoard({ core, configDir, runner: createFakeRunner() })
  assert.equal(refreshed.board.get(job.id).executionState, "interrupted")
  assert.match(refreshed.board.get(job.id).error.message, /HOST_RESTARTED/)
  await refreshed.dispose()
})

test("never marks an outcome acknowledged", async (t) => {
  const fake = createFakeRunner()
  const piBoard = await createPiBoard({ core, configDir: makeConfigDir(t), runner: fake })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "do it" })
  fake.last.emitExit({ state: "completed", resultSummary: "done" })

  piBoard.markInjected([job.id])
  assert.equal(piBoard.board.get(job.id).notificationState, "injected")
  assert.notEqual(piBoard.board.get(job.id).notificationState, "acknowledged")

  await piBoard.dispose()
})

test("persists the board beneath the Pi config directory", async (t) => {
  const configDir = makeConfigDir(t)
  const fake = createFakeRunner()
  const piBoard = await createPiBoard({ core, configDir, runner: fake })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "do it" })
  fake.last.emitExit({ state: "completed", resultSummary: "done" })
  await piBoard.dispose()

  const stored = JSON.parse(
    fs.readFileSync(path.join(configDir, "omagents", "job-board.json"), "utf8")
  )
  assert.equal(stored.jobs.find((entry) => entry.id === job.id).executionState, "completed")
})

test("the owner is the only durable writer and releases its lock on dispose", async (t) => {
  const configDir = makeConfigDir(t)
  const lockPath = path.join(configDir, "omagents", JOB_BOARD_LOCK)
  const piBoard = await createPiBoard({ core, configDir, runner: createFakeRunner() })

  assert.equal(piBoard.persistence, "durable")
  assert.equal(fs.existsSync(lockPath), true)

  await piBoard.dispose()
  assert.equal(fs.existsSync(lockPath), false)
})

test("a second process keeps an in-memory board and never interrupts the owner's jobs", async (t) => {
  const configDir = makeConfigDir(t)
  const fake = createFakeRunner()
  const owner = await createPiBoard({ core, configDir, runner: fake })
  const job = owner.launch({ parentSessionId: "p1", description: "scan", prompt: "do it" })
  await owner.board.flush()

  // A live owner in another PID stands in for a second Pi process on this host.
  fs.writeFileSync(
    path.join(configDir, "omagents", JOB_BOARD_LOCK),
    `${JSON.stringify({ pid: 424242, hostname: os.hostname(), acquiredAt: "now" })}\n`
  )
  const secondary = await createPiBoard({
    core,
    configDir,
    runner: createFakeRunner(),
    processAlive: () => true,
  })

  assert.equal(secondary.persistence, "isolated")
  assert.equal(secondary.board.get(job.id), undefined)
  assert.equal(job.executionState, "running")

  const own = secondary.launch({ parentSessionId: "p2", description: "other", prompt: "go" })
  assert.equal(secondary.board.get(own.id).executionState, "running")
  await secondary.dispose()

  const stored = JSON.parse(
    fs.readFileSync(path.join(configDir, "omagents", "job-board.json"), "utf8")
  )
  assert.equal(stored.jobs.find((entry) => entry.id === job.id).executionState, "running")
  assert.equal(
    stored.jobs.some((entry) => entry.id === own.id),
    false
  )

  await owner.dispose()
})

test("a stale lock from a dead process is claimed and its jobs are reconciled", async (t) => {
  const configDir = makeConfigDir(t)
  const lockPath = path.join(configDir, "omagents", JOB_BOARD_LOCK)
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  fs.writeFileSync(
    lockPath,
    `${JSON.stringify({ pid: 424242, hostname: os.hostname(), acquiredAt: "old" })}\n`
  )

  const recorder = await createPiBoard({
    core,
    configDir,
    runner: createFakeRunner(),
    processAlive: () => false,
  })
  assert.equal(recorder.persistence, "durable")
  const job = recorder.launch({ parentSessionId: "p1", description: "stale", prompt: "go" })
  await recorder.dispose()

  const recovered = await createPiBoard({
    core,
    configDir,
    runner: createFakeRunner(),
    processAlive: () => false,
  })
  assert.equal(recovered.persistence, "durable")
  assert.equal(recovered.board.get(job.id).executionState, "interrupted")
  assert.match(recovered.board.get(job.id).error.message, /HOST_RESTARTED/)
  await recovered.dispose()
})
