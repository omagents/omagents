import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import * as core from "@omagents/core"

import {
  claimWithRetry,
  createPiBoard,
  claimJobBoardLock,
  JOB_BOARD_LOCK,
  releaseJobBoardLock,
} from "../src/board.js"
import { createChildRunner } from "../src/runner.js"
import { createFakeSupervisor } from "./fixtures/fake-supervisor.js"

// Ownership retry only exists for the real startup path: these suites assert
// the immediate degradation contract, so they open the Board without waiting.
const openBoard = (options) => createPiBoard({ claimRetryDelays: [], ...options })

async function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function createIntegratedRunner({ taskTimeoutMs = 0, drainTimeoutMs = 200 } = {}) {
  const supervisor = createFakeSupervisor()
  const runner = createChildRunner({
    supervisor,
    env: {},
    execPath: "/usr/bin/node",
    scriptPath: "/tmp/pi.js",
    taskTimeoutMs,
    drainTimeoutMs,
    timers: globalThis,
  })
  return { supervisor, runner }
}

const OK_RECORDS = [
  { type: "session", version: 3, id: "fixture", cwd: "." },
  {
    type: "message_end",
    message: { role: "user", content: "do it", timestamp: 1 },
  },
  {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "integrated result" }],
      stopReason: "stop",
      usage: { input: 1, output: 1, totalTokens: 2 },
    },
  },
]

function jsonl(records) {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`
}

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
  const piBoard = await openBoard({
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
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner: fake })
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
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner: fake })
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
  const first = await openBoard({ core, configDir, runner: fake })
  const job = first.launch({ parentSessionId: "p1", description: "scan", prompt: "do it" })
  await first.dispose()

  const recovered = first.board.get(job.id)
  assert.equal(recovered.executionState, "interrupted")
  assert.match(recovered.error.message, /HOST_RESTARTED/)

  const second = await openBoard({ core, configDir, runner: fake })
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
  const refreshed = await openBoard({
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
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner: fake })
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
  const piBoard = await openBoard({ core, configDir, runner: fake })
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
  const piBoard = await openBoard({ core, configDir, runner: createFakeRunner() })

  assert.equal(piBoard.persistence, "durable")
  assert.equal(fs.existsSync(lockPath), true)

  await piBoard.dispose()
  assert.equal(fs.existsSync(lockPath), false)
})

test("dispose releases the lock even when flush and close fail", async (t) => {
  const configDir = makeConfigDir(t)
  const lockPath = path.join(configDir, "omagents", JOB_BOARD_LOCK)
  const piBoard = await openBoard({ core, configDir, runner: createFakeRunner() })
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
  const first = await openBoard({ core, configDir, runner: createFakeRunner() })
  const second = await openBoard({ core, configDir, runner: createFakeRunner() })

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
  const secondary = await openBoard({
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
  const recovered = await openBoard({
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
    openBoard({ core: brokenCore, configDir, runner: createFakeRunner() }),
    /store boom/
  )
  assert.equal(fs.existsSync(lockPath), false)

  const recovered = await openBoard({ core, configDir, runner: createFakeRunner() })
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
    openBoard({ core: brokenCore, configDir, runner: createFakeRunner() }),
    /reconcile boom/
  )
  assert.equal(fs.existsSync(lockPath), false)

  const recovered = await openBoard({ core, configDir, runner: createFakeRunner() })
  assert.equal(recovered.persistence, "durable")
  await recovered.dispose()
})

test("saves are refused once the lock names another process", async (t) => {
  const configDir = makeConfigDir(t)
  const lockPath = path.join(configDir, "omagents", JOB_BOARD_LOCK)
  const runner = createFakeRunner()
  const piBoard = await openBoard({
    core,
    configDir,
    runner,
    hostVersion: "1.10.0",
    supervisorCapabilities: { group: true, direct: false, supported: true },
  })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  await piBoard.board.flush()
  assert.equal(piBoard.capabilities.board.status, "durable")
  assert.equal(piBoard.capabilities.capabilities["artifact-write"].status, "supported")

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

  // Losing the fence is Board-level persistence evidence: durable capabilities
  // are withdrawn and a later launch can no longer take the shared store.
  assert.equal(piBoard.capabilities.board.status, "inline")
  assert.equal(piBoard.capabilities.capabilities["keyed-dispatch"].status, "unsupported")
  assert.equal(piBoard.capabilities.capabilities["artifact-write"].status, "unsupported")
  piBoard.launch({ parentSessionId: "p1", description: "after-fence-loss", prompt: "go" })
  assert.equal(runner.started.at(-1).options.artifacts, undefined)
  assert.equal(runner.started.at(-1).options.owner, undefined)

  await assert.rejects(piBoard.dispose())
  assert.equal(fs.existsSync(lockPath), true)
})

test("an unusable config directory degrades to the in-memory board", async (t) => {
  const parent = makeConfigDir(t)
  const configDir = path.join(parent, "not-a-directory")
  fs.writeFileSync(configDir, "blocked")

  const piBoard = await openBoard({ core, configDir, runner: createFakeRunner() })
  assert.equal(piBoard.persistence, "isolated")
  assert.ok(piBoard.lockError instanceof Error)

  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  assert.equal(piBoard.board.get(job.id).executionState, "running")
  await piBoard.dispose()
})

test("launch persists the hostAttemptId and passes that exact identity to the runner", async (t) => {
  const fake = createFakeRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner: fake })

  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const stored = piBoard.board.get(job.id)

  assert.equal(typeof stored.hostTaskId, "string")
  assert.ok(stored.hostTaskId.length > 0)
  assert.equal(stored.launch.schemaVersion, 1)
  assert.equal(stored.launch.hostAttemptId, stored.hostTaskId)
  assert.equal(fake.last.options.hostAttemptId, stored.hostTaskId)
  assert.equal(fake.last.options.jobId, job.id)
  assert.ok(fake.last.options.artifacts, "a durable owner passes the shared artifact store")
  assert.deepEqual(fake.last.options.owner, {
    kind: "job",
    host: "pi",
    profileId: piBoard.profileId,
    parentSessionId: "p1",
    jobId: job.id,
  })

  await piBoard.board.flush()
  const persisted = JSON.parse(
    fs.readFileSync(path.join(piBoard.lockPath, "..", "job-board.json"), "utf8")
  )
  assert.equal(
    persisted.jobs.find((entry) => entry.id === job.id).launch.hostAttemptId,
    stored.hostTaskId
  )

  await piBoard.dispose()
})

test("a non-owner launch stays inline-only and never writes shared artifacts", async (t) => {
  const parent = makeConfigDir(t)
  const configDir = path.join(parent, "blocked")
  fs.writeFileSync(configDir, "not a directory")
  const fake = createFakeRunner()
  const piBoard = await openBoard({ core, configDir, runner: fake })

  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  assert.equal(fake.last.options.artifacts, undefined)
  assert.equal(fake.last.options.owner, undefined)
  assert.equal(piBoard.artifacts, undefined)

  fake.last.emitExit({ state: "completed", resultSummary: "inline only" })
  assert.equal(piBoard.board.get(job.id).executionState, "completed")
  assert.equal(piBoard.board.get(job.id).result, undefined)
  await piBoard.dispose()
})

test("reaping evidence is only added after a terminal outcome and never changes it", async (t) => {
  const fake = createFakeRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner: fake })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  fake.last.emitExit({ state: "completed", resultSummary: "done" })

  assert.equal(piBoard.board.get(job.id).executionState, "completed")
  assert.equal(piBoard.board.get(job.id).notificationState, "pending")

  fake.last.options.onReaping({
    schemaVersion: 1,
    direct: "exited",
    stdout: "clean",
    stderr: "clean",
    parserEnded: true,
    descendants: "unknown",
  })

  const start = Date.now()
  while (piBoard.board.get(job.id).reaping === undefined && Date.now() - start < 2000) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(piBoard.board.get(job.id).reaping.direct, "exited")
  assert.equal(piBoard.board.get(job.id).executionState, "completed")
  assert.equal(piBoard.board.get(job.id).notificationState, "pending")

  await piBoard.dispose()
})

test("a timeout that settled failed is not overwritten by a later cancellation event", async (t) => {
  const fake = createFakeRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner: fake })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })

  fake.last.options.onExit({
    state: "failed",
    error: { code: "CHILD_TIMEOUT", message: "no outcome" },
  })
  fake.last.options.onExit({ state: "cancelled" })

  assert.equal(piBoard.board.get(job.id).executionState, "failed")
  assert.equal(piBoard.board.get(job.id).error.code, "CHILD_TIMEOUT")
  piBoard.cancel(job.id)
  assert.equal(piBoard.board.get(job.id).executionState, "failed")
  await piBoard.dispose()
})

test("an artifact finalize failure is failed with direct exit evidence, never failed-safe", async (t) => {
  const fake = createFakeRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner: fake })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })

  fake.last.emitExit({
    state: "failed",
    error: { code: "ARTIFACT_FINALIZE_FAILED", message: "fsync failed" },
    reaping: { schemaVersion: 1, direct: "exited", failedSafe: false },
  })

  const waitStart = Date.now()
  while (piBoard.board.get(job.id).reaping === undefined && Date.now() - waitStart < 2000) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  const stored = piBoard.board.get(job.id)
  assert.equal(stored.executionState, "failed")
  assert.equal(stored.error.code, "ARTIFACT_FINALIZE_FAILED")
  assert.equal(stored.reaping.direct, "exited")
  assert.notEqual(stored.reaping.direct, "not_created")
  assert.equal(stored.reaping.failedSafe, false)
  await piBoard.dispose()
})

test("unsupported cancellation leaves the running job untouched and sends no signal", async (t) => {
  const fake = createFakeRunner()
  fake.start = (options) => {
    const entry = {
      options,
      cancelled: 0,
      cancel() {
        entry.cancelled += 1
      },
      cancellationSupported: false,
    }
    fake.started.push(entry)
    return { cancel: () => entry.cancel(), cancellationSupported: false }
  }
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner: fake })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })

  const result = piBoard.cancel(job.id)
  assert.equal(result.executionState, "running")
  assert.equal(fake.last.cancelled, 0)
  await piBoard.dispose()
})

/* ------------------------------------------- integrated runner/Board boundary */

test("a never-acknowledged cancel is stored failed, never cancelled, at the Board", async (t) => {
  const { supervisor, runner } = createIntegratedRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const entry = supervisor.starts.at(-1)
  entry.spawn()
  entry.cancelResult = { status: "failed", reason: "ipc-timeout" }

  piBoard.cancel(job.id)
  await waitFor(() => piBoard.board.get(job.id).executionState !== "running")

  const stored = piBoard.board.get(job.id)
  assert.equal(stored.executionState, "failed")
  assert.equal(stored.error.code, "SUPERVISOR_IPC_FAILED")
  assert.notEqual(stored.executionState, "cancelled")
  await piBoard.dispose()
})

test("a timeout that wins before a cancel acknowledgement stays failed at the Board", async (t) => {
  const { supervisor, runner } = createIntegratedRunner({ taskTimeoutMs: 30 })
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const entry = supervisor.starts.at(-1)
  entry.spawn()

  await waitFor(() => piBoard.board.get(job.id).executionState === "failed")
  piBoard.cancel(job.id)
  assert.equal(piBoard.board.get(job.id).executionState, "failed")
  assert.equal(piBoard.board.get(job.id).error.code, "CHILD_TIMEOUT")
  await piBoard.dispose()
})

test("an admitted cancel is not masked by malformed output at the Board", async (t) => {
  const { supervisor, runner } = createIntegratedRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const entry = supervisor.starts.at(-1)
  entry.spawn()

  piBoard.cancel(job.id)
  await waitFor(() => piBoard.board.get(job.id).executionState === "cancelling")
  await new Promise((resolve) => setTimeout(resolve, 10))
  entry.writeStdout("not-json\n")
  entry.exit(0, "SIGTERM")
  entry.close()
  await waitFor(() => piBoard.board.get(job.id).executionState !== "cancelling")

  const stored = piBoard.board.get(job.id)
  assert.equal(stored.executionState, "failed")
  assert.equal(stored.error.code, "JSONL_INVALID")
  await piBoard.dispose()
})

test("an artifact failure during a cancel stays failed at the Board", async (t) => {
  const failingArtifacts = {
    createArtifactWriter() {
      return {
        async start() {},
        async write() {},
        async finalize() {
          throw new Error("fsync failed")
        },
        async abort() {
          return { state: "aborted" }
        },
      }
    },
    async markReferenced() {
      return []
    },
    async close() {},
  }
  const customCore = { ...core, createArtifactStore: () => failingArtifacts }
  const { supervisor, runner } = createIntegratedRunner()
  const piBoard = await openBoard({ core: customCore, configDir: makeConfigDir(t), runner })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const entry = supervisor.starts.at(-1)
  entry.spawn()

  piBoard.cancel(job.id)
  await waitFor(() => piBoard.board.get(job.id).executionState === "cancelling")
  await new Promise((resolve) => setTimeout(resolve, 10))
  entry.writeStdout(jsonl(OK_RECORDS))
  entry.exit(0, "SIGTERM")
  entry.close()
  await waitFor(() => piBoard.board.get(job.id).executionState !== "cancelling")

  const stored = piBoard.board.get(job.id)
  assert.equal(stored.executionState, "failed")
  assert.equal(stored.error.code, "ARTIFACT_FINALIZE_FAILED")
  await piBoard.dispose()
})

test("a completed integrated job exposes artifacts only after Board flush and reference", async (t) => {
  const configDir = makeConfigDir(t)
  const { supervisor, runner } = createIntegratedRunner()
  const piBoard = await openBoard({ core, configDir, runner })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const entry = supervisor.starts.at(-1)
  entry.spawn()
  entry.writeStdout(jsonl(OK_RECORDS))
  entry.exit(0)
  entry.close()

  await waitFor(() => piBoard.board.get(job.id).executionState === "completed")
  await waitFor(() => {
    const stored = piBoard.board.get(job.id)
    return Array.isArray(stored.result?.artifacts) && stored.result.artifacts.length === 2
  })
  const storePath = path.join(configDir, "omagents", "artifacts", "artifacts.json")
  await waitFor(() => {
    try {
      const state = JSON.parse(fs.readFileSync(storePath, "utf8"))
      const records = Object.values(state.artifacts)
      return records.length === 2 && records.every((record) => record.state === "referenced")
    } catch {
      return false
    }
  })

  const artifacts = piBoard.board.get(job.id).result.artifacts
  assert.equal(artifacts.length, 2)
  assert.ok(artifacts.every((artifact) => artifact.complete === true))
  await piBoard.dispose()
})

test("late output after a terminal Board outcome leaves execution and notification unchanged", async (t) => {
  const { supervisor, runner } = createIntegratedRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const entry = supervisor.starts.at(-1)
  entry.spawn()
  entry.writeStdout(jsonl(OK_RECORDS))
  entry.exit(0)
  entry.close()
  await waitFor(() => piBoard.board.get(job.id).executionState === "completed")
  const before = piBoard.board.get(job.id)
  const notification = before.notificationState

  entry.stdout.emit("data", Buffer.from('{"late":true}\n'))
  await waitFor(() => (piBoard.board.get(job.id).reaping?.lateBytes ?? 0) > 0)

  const stored = piBoard.board.get(job.id)
  assert.equal(stored.executionState, "completed")
  assert.equal(stored.notificationState, notification)
  assert.ok(stored.reaping.lateBytes > 0)
  await piBoard.dispose()
})

test("an ambiguous post-spawn failure is terminal at the Board and cleans up the runner", async (t) => {
  const { supervisor, runner } = createIntegratedRunner({ drainTimeoutMs: 40 })
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const entry = supervisor.starts.at(-1)
  entry.spawn()
  entry.writeStdout(jsonl(OK_RECORDS))
  entry.spawnError({ code: "EIO", message: "post-spawn", created: true })

  await waitFor(() => piBoard.board.get(job.id).executionState === "failed")
  assert.equal(piBoard.board.get(job.id).error.code, "SPAWN_FAILED")
  assert.equal(entry.cancelCalls.length, 1)
  await waitFor(() => entry.disconnected === true, 3000)
  await piBoard.dispose()
})

test("real deadman evidence is persisted without changing execution or notification", async (t) => {
  const { supervisor, runner } = createIntegratedRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const entry = supervisor.starts.at(-1)
  entry.spawn()

  entry.deadman("heartbeat-timeout")
  await waitFor(
    () => piBoard.board.get(job.id).reaping?.supervisor?.deadman === "heartbeat-timeout"
  )

  const stored = piBoard.board.get(job.id)
  assert.equal(stored.executionState, "running")
  assert.equal(stored.reaping.supervisor.deadman, "heartbeat-timeout")
  assert.equal(stored.reaping.supervisor.error, undefined)
  await piBoard.dispose()
})

test("a synchronous terminal start failure leaves no stale cancellable handle", async (t) => {
  let cancelCalls = 0
  const synchronousRunner = {
    start(options) {
      options.onExit({
        state: "failed",
        error: { code: "SPAWN_FAILED", message: "synchronous start failure" },
      })
      return {
        cancellationSupported: true,
        cancel() {
          cancelCalls += 1
        },
      }
    },
  }
  const piBoard = await openBoard({
    core,
    configDir: makeConfigDir(t),
    runner: synchronousRunner,
  })
  const job = piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })

  assert.equal(piBoard.board.get(job.id).executionState, "failed")
  piBoard.cancel(job.id)
  assert.equal(cancelCalls, 0)
  await piBoard.dispose()
  assert.equal(cancelCalls, 0)
})

test("ownership is retried only while another live writer holds it", async () => {
  const delays = []
  const sleep = async (ms) => delays.push(ms)
  let calls = 0
  const claim = async () => {
    calls += 1
    return calls < 3 ? { status: "not_owner" } : { status: "owned" }
  }

  const ownership = await claimWithRetry({ claim, delays: [10, 20], sleep })

  assert.deepEqual(ownership, { status: "owned" })
  assert.equal(calls, 3)
  assert.deepEqual(delays, [10, 20])
})

test("an operator-only recovery state is never retried", async () => {
  const delays = []
  let calls = 0
  const ownership = await claimWithRetry({
    claim: async () => {
      calls += 1
      return { status: "recovery_required" }
    },
    delays: [10, 20, 30],
    sleep: async (ms) => delays.push(ms),
  })

  assert.deepEqual(ownership, { status: "recovery_required" })
  assert.equal(calls, 1)
  assert.deepEqual(delays, [])
})

test("a second Pi waits out the shutdown window and then owns the profile", async (t) => {
  const configDir = makeConfigDir(t)
  const first = await openBoard({ core, configDir, runner: createFakeRunner() })
  assert.equal(first.persistence, "durable")

  // The second process finds the profile held, retries once the first one exits,
  // and never degrades its own session.
  const second = await createPiBoard({
    core,
    configDir,
    runner: createFakeRunner(),
    claimRetryDelays: [1, 1, 1, 1, 1],
    sleep: async () => {
      if (first.persistence === "durable") await first.dispose()
    },
  })

  assert.equal(second.persistence, "durable")
  assert.equal(second.lockError, null)
  await second.dispose()
})
