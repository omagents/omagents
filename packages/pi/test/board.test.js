import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import * as core from "@omagents/core"

import { createPiBoard, JOB_BOARD_LOCK } from "../src/board.js"
import { createChildRunner } from "../src/runner.js"
import { createFakeSupervisor } from "./fixtures/fake-supervisor.js"

const openBoard = (options) => createPiBoard({ ...options })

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

/**
 * Every temp profile owns exactly one Board Service. Stopping it before the
 * directory is removed keeps the suite deterministic: services never accumulate
 * across tests, and no later test can connect to a previous test's service.
 */
function makeConfigDir(t) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-board-"))
  t.after(async () => {
    await core.stopBoardService?.({ profileRoot: configDir }).catch(() => {})
    fs.rmSync(configDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
  })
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
          return options.onExit(event)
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

  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "do it" })
  assert.equal(piBoard.board.get(job.id).executionState, "running")
  assert.equal(piBoard.board.get(job.id).host, "pi")
  assert.equal(fake.started.length, 1)

  await fake.last.emitExit({ state: "completed", resultSummary: "done" })
  assert.equal(piBoard.board.get(job.id).executionState, "completed")
  assert.equal(piBoard.board.get(job.id).notificationState, "pending")
  assert.match(await piBoard.snapshotText("p1"), /done/)
  assert.deepEqual(
    terminal.map((job) => job.id),
    [job.id]
  )

  await piBoard.dispose()
})

test("cancellation stays cancelling until the child exits", async (t) => {
  const fake = createFakeRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner: fake })
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "do it" })

  await piBoard.cancel(job.id)
  assert.equal(piBoard.board.get(job.id).executionState, "cancelling")
  assert.equal(fake.last.cancelled, 1)

  await fake.last.emitExit({ state: "cancelled" })
  assert.equal(piBoard.board.get(job.id).executionState, "cancelled")

  await piBoard.dispose()
})

test("a zero exit without a final response is failed, never completed", async (t) => {
  const fake = createFakeRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner: fake })
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "do it" })

  await fake.last.emitExit({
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
  const job = await first.launch({ parentSessionId: "p1", description: "scan", prompt: "do it" })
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
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "do it" })
  await fake.last.emitExit({ state: "completed", resultSummary: "done" })

  await piBoard.markInjected([job.id])
  assert.equal(piBoard.board.get(job.id).notificationState, "injected")
  assert.notEqual(piBoard.board.get(job.id).notificationState, "acknowledged")

  await piBoard.dispose()
})

test("persists the board beneath the Pi config directory", async (t) => {
  const configDir = makeConfigDir(t)
  const fake = createFakeRunner()
  const piBoard = await openBoard({ core, configDir, runner: fake })
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "do it" })
  await fake.last.emitExit({ state: "completed", resultSummary: "done" })
  await piBoard.dispose()

  const stored = JSON.parse(
    fs.readFileSync(path.join(configDir, "omagents", "job-board.json"), "utf8")
  )
  assert.equal(stored.jobs.find((entry) => entry.id === job.id).executionState, "completed")
})

test("the shared service is the only durable writer and Pi never writes the legacy lock", async (t) => {
  const configDir = makeConfigDir(t)
  const legacyLock = path.join(configDir, "omagents", JOB_BOARD_LOCK)
  const piBoard = await openBoard({ core, configDir, runner: createFakeRunner() })

  // Durability is owned by the per-profile service, not by a per-process file.
  assert.equal(piBoard.persistence, "durable")
  assert.equal(fs.existsSync(piBoard.lockPath), true)
  assert.equal(fs.existsSync(legacyLock), false)

  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  await piBoard.board.flush()
  await piBoard.dispose()
  assert.equal(fs.existsSync(legacyLock), false)

  const stored = JSON.parse(
    fs.readFileSync(path.join(configDir, "omagents", "job-board.json"), "utf8")
  )
  assert.equal(stored.jobs.find((entry) => entry.id === job.id).executionState, "interrupted")
})

test("disposal surfaces a flush failure while the durable Board stays intact", async (t) => {
  const configDir = makeConfigDir(t)
  const piBoard = await openBoard({ core, configDir, runner: createFakeRunner() })
  piBoard.board.flush = async () => {
    throw new Error("flush boom")
  }
  piBoard.board.close = async () => {
    throw new Error("close boom")
  }

  await assert.rejects(piBoard.dispose(), /flush boom/)
  // The durable writer is the service, so one host's failed flush cannot strand
  // the profile: a fresh client still gets a durable Board.
  const fresh = await core.createBoardServiceClient({ profileRoot: configDir, host: "pi" })
  assert.equal(fresh.durable, true)
  await fresh.dispose()
})

test("two Pi instances in one process share one durable Board", async (t) => {
  const configDir = makeConfigDir(t)
  const first = await openBoard({ core, configDir, runner: createFakeRunner() })
  const second = await openBoard({ core, configDir, runner: createFakeRunner() })

  assert.equal(first.persistence, "durable")
  assert.equal(second.persistence, "durable")
  assert.equal(second.lockError, null)

  const job = await first.launch({ parentSessionId: "p1", description: "first", prompt: "go" })
  await first.board.flush()
  await second.board.refresh?.()
  assert.ok(
    second.board.list().some((candidate) => candidate.id === job.id),
    "a second instance sees the first instance's job"
  )

  // Disposing one client never stops the shared service for the other.
  await second.dispose()
  assert.equal(fs.existsSync(first.lockPath), true)
  assert.equal(first.board.get(job.id).executionState, "running")

  const own = await first.launch({ parentSessionId: "p2", description: "second", prompt: "go" })
  assert.equal(first.board.get(own.id).executionState, "running")
  await first.dispose()
})

test("a live legacy lock is preserved and the service still provides durability", async (t) => {
  const configDir = makeConfigDir(t)
  const legacyLock = path.join(configDir, "omagents", JOB_BOARD_LOCK)
  const boardPath = path.join(configDir, "omagents", "job-board.json")
  const store = new core.JsonJobStore({ filePath: boardPath })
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

  // A lock file from an older release. It is history, not liveness evidence.
  const lockContent = `${JSON.stringify({ pid: 424242, hostname: os.hostname(), acquiredAt: "now" })}\n`
  fs.writeFileSync(legacyLock, lockContent)

  const piBoard = await openBoard({ core, configDir, runner: createFakeRunner() })
  assert.equal(piBoard.persistence, "durable")
  // The orphaned job belongs to a finished host generation, so a fresh service
  // settles it instead of leaving it running forever.
  assert.equal(piBoard.board.get(job.id).executionState, "interrupted")
  assert.match(piBoard.board.get(job.id).error.message, /HOST_RESTARTED/)

  const own = await piBoard.launch({ parentSessionId: "p2", description: "other", prompt: "go" })
  assert.equal(piBoard.board.get(own.id).executionState, "running")
  await piBoard.dispose()

  const stored = JSON.parse(fs.readFileSync(boardPath, "utf8"))
  assert.equal(stored.jobs.find((entry) => entry.id === job.id).executionState, "interrupted")
  assert.equal(stored.jobs.find((entry) => entry.id === own.id).executionState, "interrupted")
  assert.equal(fs.readFileSync(legacyLock, "utf8"), lockContent)
})

test("an orphaned running job is settled by a fresh service generation", async (t) => {
  const configDir = makeConfigDir(t)
  const boardPath = path.join(configDir, "omagents", "job-board.json")
  const legacyLock = path.join(configDir, "omagents", JOB_BOARD_LOCK)
  const store = new core.JsonJobStore({ filePath: boardPath })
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

  const recovered = await openBoard({ core, configDir, runner: createFakeRunner() })
  assert.equal(recovered.persistence, "durable")
  assert.equal(recovered.board.get(job.id).executionState, "interrupted")
  assert.match(recovered.board.get(job.id).error.message, /HOST_RESTARTED/)
  assert.equal(fs.existsSync(legacyLock), false, "no legacy lock file is created")
  await recovered.dispose()
})

test("a service start failure degrades to an isolated in-memory Board", async (t) => {
  const configDir = makeConfigDir(t)
  const fake = createFakeRunner()
  const brokenCore = {
    ...core,
    createBoardServiceClient: async () => {
      const error = new Error("service boom")
      error.code = "ERR_BOARD_SERVICE_START_FAILED"
      throw error
    },
  }

  const piBoard = await openBoard({ core: brokenCore, configDir, runner: fake })
  assert.equal(piBoard.persistence, "isolated")
  assert.equal(piBoard.lockError?.message, "service boom")

  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  assert.equal(piBoard.board.get(job.id).executionState, "running")
  assert.equal(fake.last.options.artifacts, undefined)
  assert.equal(fake.last.options.owner, undefined)
  await piBoard.dispose()

  assert.equal(
    fs.existsSync(path.join(configDir, "omagents", "job-board.json")),
    false,
    "an isolated Board never writes the durable profile file"
  )
})

test("a restart reconciliation failure is reported and never blocks the Board", async (t) => {
  const configDir = makeConfigDir(t)
  const reports = []
  const wrappedCore = {
    ...core,
    createBoardServiceClient: async (options) => {
      const client = await core.createBoardServiceClient(options)
      client.board.reconcileHostRestart = async () => {
        throw new Error("reconcile boom")
      }
      return client
    },
  }

  const piBoard = await createPiBoard({
    core: wrappedCore,
    configDir,
    runner: createFakeRunner(),
    report: (code, message) => reports.push({ code, message }),
  })
  assert.equal(piBoard.persistence, "durable")
  assert.ok(
    reports.some((entry) => entry.code === "ERR_PI_RECONCILE_RESTART"),
    "the failed restart reconciliation is reported once"
  )

  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  assert.equal(piBoard.board.get(job.id).executionState, "running")
  await piBoard.dispose()
})

test("losing the service connection withdraws durable admission and artifact writes", async (t) => {
  const configDir = makeConfigDir(t)
  const runner = createFakeRunner()
  const piBoard = await openBoard({
    core,
    configDir,
    runner,
    hostVersion: "1.10.0",
    supervisorCapabilities: { group: true, direct: false, supported: true },
  })
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  await piBoard.board.flush()
  assert.equal(piBoard.capabilities.board.status, "durable")
  assert.equal(piBoard.capabilities.capabilities["artifact-write"].status, "supported")

  // Drop the RPC connection: the mirror keeps its last read, and every later
  // durable operation fails closed instead of writing the shared Board.
  await piBoard.client.dispose()

  // Losing the durable writer is persistence evidence: durable capabilities are
  // withdrawn and a later launch can no longer take shared artifacts.
  assert.equal(piBoard.capabilities.board.status, "inline")
  assert.equal(piBoard.capabilities.capabilities["keyed-dispatch"].status, "unsupported")
  assert.equal(piBoard.capabilities.capabilities["artifact-write"].status, "unsupported")
  // Without a durable writer a new launch is refused instead of starting an
  // untracked child, and the shared Board file is never written by this host.
  const startedBefore = runner.started.length
  await assert.rejects(piBoard.launch({ parentSessionId: "p1", description: "after-loss" }), {
    code: "ERR_BOARD_SERVICE_DEGRADED",
  })
  assert.equal(runner.started.length, startedBefore)

  await assert.rejects(piBoard.dispose())
  const persisted = JSON.parse(
    fs.readFileSync(path.join(configDir, "omagents", "job-board.json"), "utf8")
  )
  assert.equal(persisted.jobs.find((entry) => entry.id === job.id).executionState, "running")
  assert.equal(piBoard.board.get(job.id).executionState, "running")
})

test("an unusable config directory degrades to the in-memory board", async (t) => {
  const parent = makeConfigDir(t)
  const configDir = path.join(parent, "not-a-directory")
  fs.writeFileSync(configDir, "blocked")

  const piBoard = await openBoard({ core, configDir, runner: createFakeRunner() })
  assert.equal(piBoard.persistence, "isolated")
  assert.ok(piBoard.lockError instanceof Error)

  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  assert.equal(piBoard.board.get(job.id).executionState, "running")
  await piBoard.dispose()
})

test("launch persists the hostAttemptId and passes that exact identity to the runner", async (t) => {
  const configDir = makeConfigDir(t)
  const fake = createFakeRunner()
  const piBoard = await openBoard({ core, configDir, runner: fake })

  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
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
    fs.readFileSync(path.join(configDir, "omagents", "job-board.json"), "utf8")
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

  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  assert.equal(fake.last.options.artifacts, undefined)
  assert.equal(fake.last.options.owner, undefined)
  assert.equal(piBoard.artifacts, undefined)

  await fake.last.emitExit({ state: "completed", resultSummary: "inline only" })
  assert.equal(piBoard.board.get(job.id).executionState, "completed")
  assert.equal(piBoard.board.get(job.id).result, undefined)
  await piBoard.dispose()
})

test("reaping evidence is only added after a terminal outcome and never changes it", async (t) => {
  const fake = createFakeRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner: fake })
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  await fake.last.emitExit({ state: "completed", resultSummary: "done" })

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
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })

  await fake.last.options.onExit({
    state: "failed",
    error: { code: "CHILD_TIMEOUT", message: "no outcome" },
  })
  await fake.last.options.onExit({ state: "cancelled" })

  assert.equal(piBoard.board.get(job.id).executionState, "failed")
  assert.equal(piBoard.board.get(job.id).error.code, "CHILD_TIMEOUT")
  await piBoard.cancel(job.id)
  assert.equal(piBoard.board.get(job.id).executionState, "failed")
  await piBoard.dispose()
})

test("an artifact finalize failure is failed with direct exit evidence, never failed-safe", async (t) => {
  const fake = createFakeRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner: fake })
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })

  await fake.last.emitExit({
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
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })

  const result = await piBoard.cancel(job.id)
  assert.equal(result.executionState, "running")
  assert.equal(fake.last.cancelled, 0)
  await piBoard.dispose()
})

/* ------------------------------------------- integrated runner/Board boundary */

test("a never-acknowledged cancel is stored failed, never cancelled, at the Board", async (t) => {
  const { supervisor, runner } = createIntegratedRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner })
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const entry = supervisor.starts.at(-1)
  entry.spawn()
  entry.cancelResult = { status: "failed", reason: "ipc-timeout" }

  await piBoard.cancel(job.id)
  await waitFor(() => piBoard.board.get(job.id).executionState !== "running")
  // A cancel is a request: only the child outcome settles it.
  await waitFor(() =>
    ["failed", "cancelled", "interrupted"].includes(piBoard.board.get(job.id).executionState)
  )

  const stored = piBoard.board.get(job.id)
  assert.equal(stored.executionState, "failed")
  assert.equal(stored.error.code, "SUPERVISOR_IPC_FAILED")
  assert.notEqual(stored.executionState, "cancelled")
  await piBoard.dispose()
})

test("a timeout that wins before a cancel acknowledgement stays failed at the Board", async (t) => {
  const { supervisor, runner } = createIntegratedRunner({ taskTimeoutMs: 30 })
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner })
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const entry = supervisor.starts.at(-1)
  entry.spawn()

  await waitFor(() => piBoard.board.get(job.id).executionState === "failed")
  await piBoard.cancel(job.id)
  assert.equal(piBoard.board.get(job.id).executionState, "failed")
  assert.equal(piBoard.board.get(job.id).error.code, "CHILD_TIMEOUT")
  await piBoard.dispose()
})

test("an admitted cancel is not masked by malformed output at the Board", async (t) => {
  const { supervisor, runner } = createIntegratedRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner })
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const entry = supervisor.starts.at(-1)
  entry.spawn()

  await piBoard.cancel(job.id)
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
  const { supervisor, runner } = createIntegratedRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner })
  // Artifact writes are service-side now, so the failure is injected at the RPC
  // boundary the adapter actually calls.
  Object.assign(piBoard.artifacts, failingArtifacts)
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const entry = supervisor.starts.at(-1)
  entry.spawn()

  await piBoard.cancel(job.id)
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
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const entry = supervisor.starts.at(-1)
  entry.spawn()
  entry.writeStdout(jsonl(OK_RECORDS))
  entry.exit(0)
  entry.close()

  await waitFor(() => piBoard.board.get(job.id).executionState === "completed")
  await waitFor(() => {
    const stored = piBoard.board.get(job.id)
    return Array.isArray(stored.result?.artifacts) && stored.result.artifacts.length === 3
  })
  const storePath = path.join(configDir, "omagents", "artifacts", "artifacts.json")
  await waitFor(() => {
    try {
      const state = JSON.parse(fs.readFileSync(storePath, "utf8"))
      const records = Object.values(state.artifacts)
      return records.length === 3 && records.every((record) => record.state === "referenced")
    } catch {
      return false
    }
  })

  const artifacts = piBoard.board.get(job.id).result.artifacts
  assert.equal(artifacts.length, 3)
  assert.ok(artifacts.every((artifact) => artifact.complete === true))
  assert.ok(artifacts.some((artifact) => artifact.mediaType.includes("transcript")))
  await piBoard.dispose()
})

test("late output after a terminal Board outcome leaves execution and notification unchanged", async (t) => {
  const { supervisor, runner } = createIntegratedRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner })
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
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
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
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
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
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
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })

  await waitFor(() => piBoard.board.get(job.id).executionState === "failed")
  await piBoard.cancel(job.id)
  assert.equal(cancelCalls, 0)
  await piBoard.dispose()
  assert.equal(cancelCalls, 0)
})

test("an unresolved recovery state keeps Pi in-memory and admits no mutation", async (t) => {
  const configDir = makeConfigDir(t)
  const boardPath = path.join(configDir, "omagents", "job-board.json")
  const store = new core.JsonJobStore({ filePath: boardPath })
  const seed = await core.JobBoard.open({ store })
  const job = seed.registerLaunch({
    host: "pi",
    hostTaskId: "crash-1",
    parentSessionId: "p1",
    agent: "pi",
    description: "survives a crashed writer",
  })
  await seed.flush()
  await seed.close()
  const before = fs.readFileSync(boardPath, "utf8")

  // A service lifecycle record left in `running` state means the previous
  // writer died without settling its effects. That requires an explicit
  // operator reconciliation and is never retried or taken over automatically.
  const profileId = createHash("sha256").update(path.resolve(configDir)).digest("hex")
  const serviceDirectory = path.join(configDir, "omagents", "board-service")
  fs.mkdirSync(serviceDirectory, { recursive: true })
  fs.writeFileSync(
    path.join(serviceDirectory, "lifecycle.json"),
    JSON.stringify({
      schemaVersion: 1,
      protocol: core.BOARD_SERVICE_PROTOCOL,
      profileId,
      serviceId: "crashed-service",
      pid: 424242,
      state: "running",
    })
  )

  const fake = createFakeRunner()
  const piBoard = await openBoard({ core, configDir, runner: fake })
  assert.equal(piBoard.persistence, "isolated")
  assert.match(piBoard.lockError.message, /reconcil|recovery/i)
  assert.equal(piBoard.artifacts, undefined)

  const own = await piBoard.launch({ parentSessionId: "p1", description: "own", prompt: "go" })
  assert.equal(piBoard.board.get(own.id).executionState, "running")
  assert.equal(
    piBoard.board.get(job.id),
    undefined,
    "an unresolved recovery is never read as a durable Board"
  )
  await piBoard.dispose()
  assert.equal(fs.readFileSync(boardPath, "utf8"), before, "unresolved bytes stay untouched")
})

test("a second Pi instance joins the running service without interrupting live jobs", async (t) => {
  const configDir = makeConfigDir(t)
  const first = await openBoard({ core, configDir, runner: createFakeRunner() })
  const running = await first.launch({
    parentSessionId: "p1",
    description: "live child",
    prompt: "go",
  })

  const second = await openBoard({ core, configDir, runner: createFakeRunner() })
  assert.equal(second.persistence, "durable")

  // The second instance starts on an already-running service generation, so it
  // must never treat the first instance's live job as an orphan.
  assert.equal(second.board.get(running.id).executionState, "running")
  assert.equal(first.board.get(running.id).executionState, "running")
  await second.dispose()
  assert.equal(first.board.get(running.id).executionState, "running")
  await first.dispose()
})

test("an exit event addressed to another attempt records only reaping evidence", async (t) => {
  const fake = createFakeRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner: fake })
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const boundAttempt = piBoard.board.get(job.id).launch.hostAttemptId
  assert.ok(boundAttempt.length > 0)

  // A late event for a different native attempt/generation is evidence only: it
  // can never backfill execution, notification, or a typed result.
  await fake.last.emitExit({
    hostAttemptId: "another-attempt",
    state: "completed",
    resultSummary: "foreign summary",
    reaping: { schemaVersion: 1, direct: "exited", stdout: "clean" },
  })

  const stored = piBoard.board.get(job.id)
  assert.equal(stored.executionState, "running")
  assert.equal(stored.notificationState, undefined)
  assert.equal(stored.resultSummary, undefined)
  assert.equal(stored.reaping.direct, "exited")
  assert.equal(stored.reaping.stdout, "clean")

  // The bound attempt still settles normally afterwards.
  await fake.last.options.onExit({ state: "completed", resultSummary: "own summary" })
  assert.equal(piBoard.board.get(job.id).executionState, "completed")
  assert.equal(piBoard.board.get(job.id).resultSummary, "own summary")
  await piBoard.dispose()
})

test("a late exit after disposal never revives the interrupted job", async (t) => {
  const fake = createFakeRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner: fake })
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const exit = fake.last.options.onExit
  await piBoard.dispose()

  const settle = exit({ state: "completed", resultSummary: "too late" })
  assert.equal(typeof settle?.then, "function", "settlement is still tracked after disposal")
  await settle.catch(() => {})
  // The closed session records reaping evidence only; execution stays interrupted.
  assert.equal(piBoard.board.get(job.id).executionState, "interrupted")
  assert.notEqual(piBoard.board.get(job.id).executionState, "completed")
})

function invocationForParent(piBoard, parentSessionId, sessionId = parentSessionId) {
  return core.createInvocationContext({
    principal: { host: "pi", profileId: piBoard.profileId, sessionId, kind: "local" },
    scope: { host: "pi", profileId: piBoard.profileId, parentSessionId },
  })
}

test("failed jobs keep a bounded digest, transcript result, and terminal legacy projection", async (t) => {
  const fake = createFakeRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner: fake })
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const transcript = fake.last.options.transcript
  transcript.record({
    type: "tool_execution_start",
    toolCallId: "c1",
    toolName: "bash",
    args: { command: "npm test" },
  })
  transcript.record({
    type: "tool_execution_end",
    toolCallId: "c1",
    toolName: "bash",
    result: { content: [{ type: "text", text: "3 failing tests" }] },
    isError: true,
  })
  transcript.record({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "tests failed" }] },
  })

  await fake.last.emitExit({
    state: "failed",
    error: { code: "CHILD_EXIT", message: "status 1" },
  })
  const stored = piBoard.board.get(job.id)
  assert.equal(stored.executionState, "failed")
  assert.equal(stored.result.legacyProjection.executionState, "failed")
  assert.ok(stored.result.artifacts.some((artifact) => artifact.mediaType.includes("transcript")))
  assert.match(piBoard.failureDigestFor(job.id), /CHILD_EXIT/)
  assert.match(piBoard.failureDigestFor(job.id), /bash/)
  assert.match(piBoard.failureDigestFor(job.id), /subagent_log/)

  const block = await piBoard.contextBlock("p1")
  assert.match(block.text, /Failure trace:/)
  assert.match(block.text, /CHILD_EXIT/)
  const snapshot = await piBoard.snapshotText("p1")
  assert.match(snapshot, /Failure trace:/)

  const invocation = invocationForParent(piBoard, "p1")
  const read = await piBoard.readTranscript(stored, invocation, { tail: 10 })
  assert.equal(read.available, true)
  assert.equal(read.source, "memory")
  assert.equal(read.meta.description, "scan")
  assert.ok(read.entries.some((entry) => entry.kind === "tool_result"))
  assert.equal(
    await piBoard.readTranscript(stored, invocationForParent(piBoard, "p2", "other-session"), {
      tail: 5,
    }),
    undefined
  )
  assert.equal(piBoard.transcriptStatusFor(stored).source, "memory")
  await piBoard.dispose()
})

test("cancel and disposal during settlement never rewrite or re-signal a settled job", async (t) => {
  const fake = createFakeRunner()
  const piBoard = await openBoard({ core, configDir: makeConfigDir(t), runner: fake })
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const pending = fake.last.emitExit({ state: "completed", resultSummary: "done" })
  const cancelled = await piBoard.cancel(job.id)
  await pending
  assert.equal(cancelled.executionState, "completed")
  assert.equal(fake.last.cancelled, 0)
  assert.equal(piBoard.board.get(job.id).notificationState, "pending")

  const second = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  const secondPending = fake.last.emitExit({ state: "completed", resultSummary: "done" })
  const disposing = piBoard.dispose()
  await secondPending
  await disposing
  assert.equal(piBoard.board.get(second.id).executionState, "completed")
})

test("pre-creation failures keep no transcript while transcript write failures stay non-fatal", async (t) => {
  const reports = []
  const fake = createFakeRunner()
  const piBoard = await openBoard({
    core,
    configDir: makeConfigDir(t),
    runner: fake,
    report: (code, message) => reports.push({ code, message }),
  })
  const pre = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  await fake.last.emitExit({
    state: "failed",
    error: { code: "SPAWN_FAILED", message: "denied" },
    direct: "not_created",
    spawnEvidence: { schemaVersion: 1, creation: "not_created", failedSafe: false },
  })
  const storedPre = piBoard.board.get(pre.id)
  assert.equal(storedPre.executionState, "failed")
  assert.equal(storedPre.result, undefined)
  assert.equal(piBoard.transcriptStatusFor(storedPre).available, false)
  assert.equal(piBoard.liveTranscript(pre.id), undefined)

  const original = piBoard.artifacts
  let abandoned = 0
  Object.assign(original, {
    async writeArtifact() {
      throw new Error("quota exceeded")
    },
    async abandonArtifact() {
      abandoned += 1
      return { state: "unreferenced" }
    },
  })
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  await fake.last.emitExit({ state: "completed", resultSummary: "done" })
  assert.equal(piBoard.board.get(job.id).executionState, "completed")
  assert.ok(reports.some((entry) => entry.code === "ERR_PI_TRANSCRIPT_ARTIFACT"))
  assert.ok(abandoned >= 1)
  await piBoard.dispose()
})

test("a terminal transcript artifact is readable from a fresh runtime after restart", async (t) => {
  const configDir = makeConfigDir(t)
  const fake = createFakeRunner()
  const first = await openBoard({ core, configDir, runner: fake })
  const job = await first.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  fake.last.options.transcript.record({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "artifact result" }] },
  })
  await fake.last.emitExit({ state: "completed", resultSummary: "artifact result" })
  const stored = first.board.get(job.id)
  const ref = stored.result.artifacts.find((artifact) => artifact.mediaType.includes("transcript"))
  assert.ok(ref)
  await waitFor(() => {
    try {
      const state = JSON.parse(
        fs.readFileSync(path.join(configDir, "omagents", "artifacts", "artifacts.json"), "utf8")
      )
      return state.artifacts[ref.id]?.state === "referenced"
    } catch {
      return false
    }
  })
  await first.dispose()

  const second = await openBoard({ core, configDir, runner: createFakeRunner() })
  const invocation = invocationForParent(second, "p1")
  const read = await second.readTranscript(second.board.get(job.id), invocation, { tail: 20 })
  assert.equal(read.available, true)
  assert.equal(read.source, "artifact")
  assert.equal(read.meta.description, "scan")
  assert.ok(read.entries.some((entry) => entry.text === "artifact result"))
  await second.dispose()
})
