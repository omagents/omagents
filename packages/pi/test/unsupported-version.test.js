import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import * as core from "@omagents/core"

import { createPiBoard, JOB_BOARD_LOCK } from "../src/board.js"
import extension from "../src/extension.js"

function futureBytesFor(version) {
  return `${JSON.stringify(
    {
      version,
      revision: 7,
      jobs: [
        {
          id: "future-job",
          host: "pi",
          hostTaskId: "future-task",
          parentSessionId: "parent",
          alias: "future",
          agent: "pi",
          description: "written by a newer Core",
          executionState: "running",
          launchedAt: 1,
          updatedAt: 1,
          revision: 7,
        },
      ],
    },
    null,
    2
  )}\n`
}

const FUTURE_BYTES = futureBytesFor(99)

function makeConfigDir(t) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-future-"))
  t.after(async () => {
    await core.stopBoardService?.({ profileRoot: configDir }).catch(() => {})
    fs.rmSync(configDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
  })
  return configDir
}

function seedFutureBoard(configDir, bytes = FUTURE_BYTES) {
  const dataDirectory = path.join(configDir, "omagents")
  fs.mkdirSync(dataDirectory, { recursive: true })
  const boardPath = path.join(dataDirectory, "job-board.json")
  fs.writeFileSync(boardPath, bytes, "utf8")
  return { dataDirectory, boardPath }
}

function createFakeRunner() {
  const started = []
  return {
    started,
    start(options) {
      const entry = { options, cancelled: 0 }
      started.push(entry)
      return {
        cancel() {
          entry.cancelled += 1
        },
      }
    },
  }
}

function createFakePi() {
  const handlers = new Map()
  const tools = {}
  const commands = {}
  return {
    handlers,
    tools,
    commands,
    on(event, handler) {
      handlers.set(event, handler)
    },
    registerMcpServer() {},
    registerTool(definition) {
      tools[definition.name] = definition
    },
    registerCommand(name, definition) {
      commands[name] = definition
    },
    sendMessage() {},
  }
}

function makeCtx(sessionId) {
  const notices = []
  const statuses = {}
  return {
    notices,
    statuses,
    cwd: "/work",
    model: { provider: "p", id: "m" },
    thinkingLevel: "low",
    sessionManager: { getSessionId: () => sessionId },
    ui: {
      notify: (text, level) => notices.push([text, level]),
      setStatus: (key, text) => {
        statuses[key] = text
      },
    },
  }
}

function makeOptions(t, configDir, overrides = {}) {
  return {
    configDir,
    version: "9.9.9",
    env: { PATH: process.env.PATH, OMAGENTS_SEARCH_PROVIDER: "auto" },
    // Hermetic host probe: no language server comes from the developer's home.
    home: path.join(configDir, "home"),
    cwd: path.join(configDir, "workspace"),
    ensureBaseEnvironment: async () => ({}),
    runner: createFakeRunner(),
    ...overrides,
  }
}

function assertFutureBytesPreserved(boardPath) {
  assert.equal(fs.readFileSync(boardPath, "utf8"), FUTURE_BYTES)
}

for (const version of [3, 99]) {
  test(`a future snapshot (version ${version}) fails Pi Board setup without touching the bytes`, async (t) => {
    const configDir = makeConfigDir(t)
    const bytes = futureBytesFor(version)
    const { dataDirectory, boardPath } = seedFutureBoard(configDir, bytes)
    const runner = createFakeRunner()

    await assert.rejects(
      createPiBoard({ core, configDir, runner, idGenerator: () => "attempt-1" }),
      { code: "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION", version }
    )

    assert.equal(fs.readFileSync(boardPath, "utf8"), bytes)
    // No launch/replay happened and no new profile state was produced.
    assert.equal(runner.started.length, 0)
    assert.deepEqual(fs.readdirSync(dataDirectory), ["job-board.json"])
    assert.equal(fs.existsSync(path.join(dataDirectory, JOB_BOARD_LOCK)), false)
    assert.equal(fs.existsSync(path.join(dataDirectory, "profile-tenure")), false)
    assert.equal(fs.existsSync(path.join(dataDirectory, "artifacts")), false)
  })
}

test("Pi latches an unsupported snapshot and refuses to launch or replay", async (t) => {
  const configDir = makeConfigDir(t)
  const { dataDirectory, boardPath } = seedFutureBoard(configDir)
  const runner = createFakeRunner()

  // Count how often the Board Service client is even attempted: a latched setup
  // failure must not re-read (and certainly not rewrite) the newer file on every
  // attempt. The durable store now lives in the service, so the probe belongs at
  // the RPC boundary.
  const opened = []
  const coreWithProbe = {
    ...core,
    createBoardServiceClient: async (options) => {
      opened.push(options.profileRoot)
      return core.createBoardServiceClient(options)
    },
  }

  const logged = []
  t.mock.method(console, "error", (...args) => logged.push(args.map(String).join(" ")))
  const pi = createFakePi()
  extension(pi, makeOptions(t, configDir, { core: coreWithProbe, runner }))
  const ctx = makeCtx("parent-1")
  t.after(async () => {
    await pi.handlers.get("session_shutdown")?.({ reason: "quit" }, ctx)
  })

  await pi.handlers.get("session_start")({ reason: "startup" }, ctx)
  assert.equal(opened.length, 1, "the profile Board is inspected once")

  const first = await pi.tools.subagent.execute(
    "call-1",
    { description: "scan", prompt: "go" },
    undefined,
    undefined,
    ctx
  )
  assert.equal(first.isError, true)
  assert.equal(runner.started.length, 0, "no child was launched")
  const message = first.content.map((part) => part.text).join("\n")
  assert.match(message, /newer OmAgents Core/i)
  assert.match(message, /version 99/)
  assert.doesNotMatch(message, new RegExp(configDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
  assert.doesNotMatch(message, /job-board\.json/)

  const second = await pi.tools.subagent.execute(
    "call-2",
    { description: "scan", prompt: "go" },
    undefined,
    undefined,
    ctx
  )
  assert.equal(second.isError, true)
  assert.equal(runner.started.length, 0)
  assert.equal(opened.length, 1, "the unsupported profile is never re-read")

  const status = await pi.tools.parallel_status.execute("call-3", {}, undefined, undefined, ctx)
  assert.equal(status.isError, true)
  assert.equal(status.details.code, "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION")
  assert.equal(status.details.version, 99)
  const diagnostics = core.capabilityDiagnostics(status.details.capabilities)
  assert.ok(diagnostics.length > 0)
  assert.ok(
    diagnostics.every((diagnostic) => !diagnostic.message.includes(configDir)),
    "capability diagnostics are sanitized"
  )
  assert.notEqual(
    status.details.capabilities.capabilities["keyed-dispatch"].status,
    "supported",
    "no durable launch admission is possible"
  )
  assert.equal(status.details.capabilities.board.status, "unsupported")

  const cancelled = await pi.tools.cancel_task.execute(
    "call-4",
    { jobId: "anything" },
    undefined,
    undefined,
    ctx
  )
  assert.equal(cancelled.isError, true)

  await pi.commands.ps.handler("", ctx)
  const notice = ctx.notices.at(-1)[0]
  assert.match(notice, /newer OmAgents Core/i)
  assert.doesNotMatch(notice, new RegExp(configDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))

  // The request context still gets the routing contract but no fabricated Board.
  const event = { messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] }
  const injected = await pi.handlers.get("context")(event, ctx)
  const requestText = JSON.stringify(injected?.messages ?? event.messages)
  assert.doesNotMatch(requestText, /Background Job Board/)
  assert.match(requestText, /omagents:pi-routing-contract/)

  assertFutureBytesPreserved(boardPath)
  assert.deepEqual(fs.readdirSync(dataDirectory), ["job-board.json"])

  // Nothing is printed: the refusal is recorded once and stays visible through
  // the footer and on-demand output instead of flashing above the TUI.
  assert.deepEqual(logged, [], "an unsupported snapshot never writes to stderr")
  assert.equal(ctx.statuses.omagents, "board: unavailable")
})

test("an unsupported snapshot is refused without touching any writer state", async (t) => {
  const configDir = makeConfigDir(t)
  const { dataDirectory, boardPath } = seedFutureBoard(configDir)

  // A legacy lock left by an older release is history: this refusal neither
  // claims, rewrites, nor deletes it, and it creates no service or tenure state.
  const lockPath = path.join(dataDirectory, JOB_BOARD_LOCK)
  const lockBytes = `${JSON.stringify({ pid: 2147483646, hostname: os.hostname(), acquiredAt: "2000-01-01T00:00:00.000Z" })}\n`
  fs.writeFileSync(lockPath, lockBytes, { mode: 0o600 })

  await assert.rejects(createPiBoard({ core, configDir, runner: createFakeRunner() }), {
    code: "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION",
  })

  assertFutureBytesPreserved(boardPath)
  assert.equal(fs.readFileSync(lockPath, "utf8"), lockBytes)
  assert.equal(fs.existsSync(path.join(dataDirectory, "profile-tenure")), false)
  assert.equal(fs.existsSync(path.join(dataDirectory, "board-service")), false)
})

test("a lost durable writer withdraws durable capabilities and refuses new launches", async (t) => {
  const configDir = makeConfigDir(t)
  const runner = createFakeRunner()
  const piBoard = await createPiBoard({
    core,
    configDir,
    runner,
    hostVersion: "1.10.0",
    supervisorCapabilities: { group: true, direct: false, supported: true },
  })
  assert.equal(piBoard.capabilities.board.status, "durable")
  assert.equal(piBoard.capabilities.capabilities["keyed-dispatch"].status, "supported")

  const first = await piBoard.launch({ parentSessionId: "p1", description: "first", prompt: "go" })
  assert.ok(runner.started.at(-1).options.artifacts, "a durable launch gets the shared store")

  // The durable writer lives in the service now, so the failure is injected at
  // the RPC boundary: the connection is dropped.
  await piBoard.client.dispose()
  await assert.rejects(piBoard.board.flush(), { code: "ERR_BOARD_SERVICE_CLOSED" })

  // Durable admission, replay, and artifact writes are withdrawn, never guessed.
  assert.equal(piBoard.capabilities.board.status, "inline")
  assert.equal(piBoard.capabilities.capabilities["keyed-dispatch"].status, "unsupported")
  assert.equal(piBoard.capabilities.capabilities["artifact-write"].status, "unsupported")

  const started = runner.started.length
  await assert.rejects(
    piBoard.launch({ parentSessionId: "p1", description: "second", prompt: "go" }),
    { code: "ERR_BOARD_SERVICE_DEGRADED" }
  )
  assert.equal(runner.started.length, started, "no untracked child is started")

  // The last known state stays readable, and disposal reports its failure.
  assert.equal(piBoard.board.get(first.id).executionState, "running")
  await assert.rejects(piBoard.dispose())
})
