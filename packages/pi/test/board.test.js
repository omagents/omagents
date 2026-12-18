import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import * as core from "@omagents/core"

import {
  createPiBoard,
  claimJobBoardLock,
  JOB_BOARD_LOCK,
  releaseJobBoardLock,
} from "../src/board.js"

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
  const terminal = []
  const piBoard = await createPiBoard({
    core,
    configDir: makeConfigDir(t),
    runner: fake,
    onTerminal: (job) => terminal.push(job),
  })

  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "do it" })
  assert.equal(piBoard.board.get(job.id).executionState, "running")
  assert.equal(piBoard.board.get(job.id).host, "pi")
  assert.equal(fake.started.length, 1)

  fake.last.emitExit({ state: "completed", resultSummary: "done" })
  assert.equal(piBoard.board.get(job.id).executionState, "completed")
  assert.equal(piBoard.board.get(job.id).notificationState, "pending")
  assert.match(piBoard.snapshotText("p1"), /done/)
  assert.deepEqual(
    terminal.map((job) => job.id),
    [job.id]
  )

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

  const terminal = []
  const refreshed = await createPiBoard({
    core,
    configDir,
    runner: createFakeRunner(),
    onTerminal: (job) => terminal.push(job),
  })
  assert.equal(refreshed.board.get(job.id).executionState, "interrupted")
  assert.equal(terminal.length, 0, "startup reconciliation must not trigger a wake")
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

test("dispose releases the lock even when flush and close fail", async (t) => {
  const configDir = makeConfigDir(t)
  const lockPath = path.join(configDir, "omagents", JOB_BOARD_LOCK)
  const piBoard = await createPiBoard({ core, configDir, runner: createFakeRunner() })
  piBoard.board.flush = async () => {
    throw new Error("flush boom")
  }
  piBoard.board.close = async () => {
    throw new Error("close boom")
  }

  await assert.rejects(piBoard.dispose(), /flush boom/)
  assert.equal(fs.existsSync(lockPath), false)
})

test("a second board in the same process is isolated and cannot release the first lock", async (t) => {
  const configDir = makeConfigDir(t)
  const lockPath = path.join(configDir, "omagents", JOB_BOARD_LOCK)
  const first = await createPiBoard({ core, configDir, runner: createFakeRunner() })
  const second = await createPiBoard({ core, configDir, runner: createFakeRunner() })

  assert.equal(first.persistence, "durable")
  assert.equal(second.persistence, "isolated")
  assert.equal(second.owner.pid, process.pid)

  await second.dispose()
  assert.equal(fs.existsSync(lockPath), true)

  await first.dispose()
  assert.equal(fs.existsSync(lockPath), false)
})

test("a lock held by a live process keeps its jobs untouched and is never overwritten", async (t) => {
  const configDir = makeConfigDir(t)
  const lockPath = path.join(configDir, "omagents", JOB_BOARD_LOCK)
  const store = new core.JsonJobStore({
    filePath: path.join(configDir, "omagents", "job-board.json"),
  })
  const seed = await core.JobBoard.open({ store })
  const job = seed.registerLaunch({
    host: "pi",
    hostTaskId: "live-1",
    parentSessionId: "p1",
    agent: "pi",
    description: "still running",
  })
  await seed.flush()
  await seed.close()

  // A live owner in another PID stands in for a second Pi process on this host.
  const lockContent = `${JSON.stringify({ pid: 424242, hostname: os.hostname(), acquiredAt: "now" })}\n`
  fs.writeFileSync(lockPath, lockContent)
  const secondary = await createPiBoard({
    core,
    configDir,
    runner: createFakeRunner(),
    processAlive: () => true,
  })

  assert.equal(secondary.persistence, "isolated")
  assert.equal(secondary.board.get(job.id), undefined)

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
  assert.equal(fs.readFileSync(lockPath, "utf8"), lockContent)
})

test("a stale lock is taken over and its unfinished jobs are reconciled", async (t) => {
  const configDir = makeConfigDir(t)
  const lockPath = path.join(configDir, "omagents", JOB_BOARD_LOCK)
  const store = new core.JsonJobStore({
    filePath: path.join(configDir, "omagents", "job-board.json"),
  })
  const seed = await core.JobBoard.open({ store })
  const job = seed.registerLaunch({
    host: "pi",
    hostTaskId: "orphan-1",
    parentSessionId: "p1",
    agent: "pi",
    description: "orphaned",
  })
  await seed.flush()
  await seed.close()

  fs.writeFileSync(
    lockPath,
    `${JSON.stringify({ pid: 424242, hostname: os.hostname(), acquiredAt: "old" })}\n`
  )
  const recovered = await createPiBoard({
    core,
    configDir,
    runner: createFakeRunner(),
    processAlive: () => false,
  })

  assert.equal(recovered.persistence, "durable")
  assert.equal(recovered.board.get(job.id).executionState, "interrupted")
  assert.match(recovered.board.get(job.id).error.message, /HOST_RESTARTED/)
  assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid, process.pid)
  await recovered.dispose()
})

test("an empty or partial lock is held during the grace window, then taken over", (t) => {
  const configDir = makeConfigDir(t)
  const lockPath = path.join(configDir, "omagents", JOB_BOARD_LOCK)
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  fs.writeFileSync(lockPath, "")
  fs.utimesSync(lockPath, new Date(), new Date())

  const held = claimJobBoardLock({ lockPath, processAlive: () => false })
  assert.equal(held.owned, false)
  assert.equal(fs.existsSync(lockPath), true)

  // Age the file past the grace window to represent an abandoned artifact.
  fs.utimesSync(lockPath, new Date(0), new Date(0))
  const claimed = claimJobBoardLock({ lockPath })
  assert.equal(claimed.owned, true)
  assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid, process.pid)
  releaseJobBoardLock(lockPath)
  assert.equal(fs.existsSync(lockPath), false)
})

test("a lock with this PID on another host is foreign, not ours", (t) => {
  const configDir = makeConfigDir(t)
  const lockPath = path.join(configDir, "omagents", JOB_BOARD_LOCK)
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  const content = `${JSON.stringify({ pid: 424242, hostname: "other-host", acquiredAt: "x" })}\n`
  fs.writeFileSync(lockPath, content)

  const result = claimJobBoardLock({
    lockPath,
    pid: 424242,
    hostname: "this-host",
    processAlive: () => true,
  })
  assert.equal(result.owned, false)
  assert.equal(fs.readFileSync(lockPath, "utf8"), content)

  const localPath = path.join(configDir, "other", JOB_BOARD_LOCK)
  fs.mkdirSync(path.dirname(localPath), { recursive: true })
  fs.writeFileSync(
    localPath,
    `${JSON.stringify({ pid: 424242, hostname: "this-host", acquiredAt: "old" })}\n`
  )
  const reclaimed = claimJobBoardLock({
    lockPath: localPath,
    pid: 424242,
    hostname: "this-host",
    processAlive: () => true,
  })
  assert.equal(reclaimed.owned, true)
  releaseJobBoardLock(localPath, { pid: 424242, hostname: "this-host" })
})

test("a store construction failure releases the claimed lock", async (t) => {
  const configDir = makeConfigDir(t)
  const lockPath = path.join(configDir, "omagents", JOB_BOARD_LOCK)
  const brokenCore = {
    ...core,
    JsonJobStore: class {
      constructor() {
        throw new Error("store boom")
      }
    },
  }

  await assert.rejects(
    createPiBoard({ core: brokenCore, configDir, runner: createFakeRunner() }),
    /store boom/
  )
  assert.equal(fs.existsSync(lockPath), false)

  const recovered = await createPiBoard({ core, configDir, runner: createFakeRunner() })
  assert.equal(recovered.persistence, "durable")
  await recovered.dispose()
})

test("a reconciliation failure releases the claimed lock", async (t) => {
  const configDir = makeConfigDir(t)
  const lockPath = path.join(configDir, "omagents", JOB_BOARD_LOCK)
  const brokenCore = {
    ...core,
    JobBoard: {
      open: async () => ({
        list: () => [{ id: "job-1", executionState: "running" }],
        markTerminal() {
          throw new Error("reconcile boom")
        },
      }),
    },
  }

  await assert.rejects(
    createPiBoard({ core: brokenCore, configDir, runner: createFakeRunner() }),
    /reconcile boom/
  )
  assert.equal(fs.existsSync(lockPath), false)

  const recovered = await createPiBoard({ core, configDir, runner: createFakeRunner() })
  assert.equal(recovered.persistence, "durable")
  await recovered.dispose()
})

test("saves are refused once the lock names another process", async (t) => {
  const configDir = makeConfigDir(t)
  const lockPath = path.join(configDir, "omagents", JOB_BOARD_LOCK)
  const piBoard = await createPiBoard({ core, configDir, runner: createFakeRunner() })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  await piBoard.board.flush()

  fs.writeFileSync(
    lockPath,
    `${JSON.stringify({ pid: 424242, hostname: os.hostname(), acquiredAt: "now" })}\n`
  )
  piBoard.board.markTerminal(job.id, { state: "completed", resultSummary: "lost" })

  await assert.rejects(piBoard.board.flush(), /no longer held/)
  const stored = JSON.parse(
    fs.readFileSync(path.join(configDir, "omagents", "job-board.json"), "utf8")
  )
  assert.equal(stored.jobs.find((entry) => entry.id === job.id).executionState, "running")

  await assert.rejects(piBoard.dispose())
  assert.equal(fs.existsSync(lockPath), true)
})

test("an unusable config directory degrades to the in-memory board", async (t) => {
  const parent = makeConfigDir(t)
  const configDir = path.join(parent, "not-a-directory")
  fs.writeFileSync(configDir, "blocked")

  const piBoard = await createPiBoard({ core, configDir, runner: createFakeRunner() })
  assert.equal(piBoard.persistence, "isolated")
  assert.ok(piBoard.lockError instanceof Error)

  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  assert.equal(piBoard.board.get(job.id).executionState, "running")
  await piBoard.dispose()
})
