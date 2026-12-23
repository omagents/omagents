import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import { platformPath } from "@omagents/core"

import { removePiTempProfile } from "./remove-temp-profile.js"

import {
  createGroupTerminator,
  createProcessSupervisor,
  createSupervisorRuntime,
  resolveSupervisorCapabilities,
  resolveSupervisorRuntime,
} from "../src/process-supervisor.js"

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-pi-child.mjs", import.meta.url))

async function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function createFakeTimers() {
  const scheduled = []
  return {
    scheduled,
    setTimeout(fn, ms) {
      scheduled.push({ fn, ms, cancelled: false, cleared: false })
      return scheduled.at(-1)
    },
    clearTimeout(handle) {
      if (handle) handle.cancelled = true
    },
    setInterval(fn, ms) {
      scheduled.push({ fn, ms, interval: true, cancelled: false })
      return scheduled.at(-1)
    },
    clearInterval(handle) {
      if (handle) handle.cancelled = true
    },
  }
}

function createFakeIpcChild() {
  const child = new EventEmitter()
  child.pid = 1000
  child.connected = true
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.sent = []
  child.killed = []
  child.send = (message, callback) => {
    child.sent.push(message)
    callback?.(null)
    return true
  }
  child.disconnect = () => {
    child.connected = false
    child.emit("disconnect")
  }
  child.kill = (signal) => {
    child.killed.push(signal)
    return true
  }
  return child
}

function createRuntime({ capabilities, leaderAlive = true, ...options } = {}) {
  const messages = []
  const signals = []
  const timers = options.timers ?? createFakeTimers()
  const children = []
  let closed = false
  const runtime = createSupervisorRuntime({
    send: (message) => messages.push(message),
    spawn: (command, args, spawnOptions) => {
      const child = options.createChild?.() ?? new EventEmitter()
      if (!options.createChild) {
        child.pid = undefined
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        child.killed = []
        child.kill = (signal) => {
          child.killed.push(signal)
          return true
        }
      }
      children.push({ child, command, args, spawnOptions })
      return child
    },
    platform: options.platform ?? "linux",
    ...(capabilities ? { capabilities } : {}),
    stdout: options.stdout ?? new PassThrough(),
    stderr: options.stderr ?? new PassThrough(),
    signalGroup: (signal) => signals.push(signal),
    isLeaderAlive: () => (typeof leaderAlive === "function" ? leaderAlive() : leaderAlive),
    timers,
    killTimeoutMs: options.killTimeoutMs ?? 5000,
    deadmanTimeoutMs: options.deadmanTimeoutMs ?? 5000,
    onClose: () => {
      closed = true
      options.onClose?.()
    },
  })
  return {
    runtime,
    messages,
    signals,
    timers,
    children,
    get closed() {
      return closed
    },
  }
}

function spawnFakeChild(children) {
  const { child } = children.at(-1)
  child.pid = 2000
  child.emit("spawn")
  return child
}

/* ------------------------------------------------------- group terminator */

test("only a live group leader signals its group; a leader gone in the check-to-kill window never does", () => {
  let alive = true
  const signals = []
  const timers = createFakeTimers()
  const terminator = createGroupTerminator({
    platform: "linux",
    capabilities: resolveSupervisorCapabilities("linux"),
    groupOwned: true,
    leaderPid: 123,
    isLeaderAlive: () => alive,
    signalGroup: (signal) => signals.push(signal),
    schedule: (fn, ms) => timers.setTimeout(fn, ms),
    cancelSchedule: (handle) => timers.clearTimeout(handle),
    killTimeoutMs: 5000,
  })

  assert.deepEqual(terminator.terminate(), { status: "armed" })
  assert.deepEqual(signals, ["SIGTERM"])
  alive = false
  timers.scheduled[0].fn()
  assert.deepEqual(signals, ["SIGTERM"], "no SIGKILL once the leader is no longer provably alive")
  assert.equal(terminator.snapshot().status, "revoked")
})

test("a live leader arms KILL before TERM and escalates to a group KILL", () => {
  const signals = []
  const timers = createFakeTimers()
  const terminator = createGroupTerminator({
    platform: "linux",
    capabilities: resolveSupervisorCapabilities("linux"),
    groupOwned: true,
    leaderPid: 321,
    isLeaderAlive: () => true,
    signalGroup: (signal) => signals.push(signal),
    schedule: (fn, ms) => timers.setTimeout(fn, ms),
    cancelSchedule: () => {},
    killTimeoutMs: 5000,
  })
  terminator.terminate()
  timers.scheduled[0].fn()
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"])
})

test("Windows has no verifiable handle capability: cancellation is unsupported and silent", () => {
  assert.deepEqual(resolveSupervisorCapabilities("win32"), {
    group: false,
    direct: false,
    supported: false,
  })
  const calls = []
  const timers = createFakeTimers()
  const terminator = createGroupTerminator({
    platform: "win32",
    capabilities: resolveSupervisorCapabilities("win32"),
    groupOwned: false,
    isLeaderAlive: () => true,
    signalGroup: (signal) => calls.push(`group:${signal}`),
    schedule: (fn, ms) => timers.setTimeout(fn, ms),
    cancelSchedule: () => {},
    killTimeoutMs: 5000,
  })
  assert.deepEqual(terminator.terminate(), { status: "unsupported" })
  assert.deepEqual(calls, [])
  assert.equal(timers.scheduled.length, 0)

  // A direct child exit cannot turn into a later PID KILL because no PID
  // signaling path exists at all.
  assert.equal(terminator.snapshot().status, "unsupported")
  assert.deepEqual(calls, [])
})

/* -------------------------------------------------------- supervisor runtime */

test("the runtime spawns the child in the leader group, reports it, and forwards stdio", () => {
  const runtimeHarness = createRuntime()
  const { runtime, messages, children } = runtimeHarness

  runtime.handleMessage({
    type: "command",
    commandId: 1,
    name: "start",
    config: { command: "node", args: ["child.js"], cwd: "/tmp", env: { A: "1" } },
  })

  assert.equal(children.length, 1)
  assert.equal(children[0].command, "node")
  assert.deepEqual(children[0].args, ["child.js"])
  assert.equal(children[0].spawnOptions.detached, false, "the child stays in the leader group")
  assert.deepEqual(
    messages.map((message) => message.type),
    ["ack"]
  )

  const child = spawnFakeChild(children)
  const forwarded = []
  child.stdout.on("data", (chunk) => forwarded.push(chunk.toString()))
  child.stdout.write('{"ok":true}\n')
  assert.deepEqual(forwarded, ['{"ok":true}\n'])
  assert.ok(messages.some((message) => message.type === "spawned" && message.pid === 2000))

  child.emit("exit", 0, null)
  assert.ok(messages.some((message) => message.type === "exit" && message.code === 0))
})

test("a pre-spawn ENOENT is reported as not created; a post-spawn error is ambiguous", () => {
  const first = createRuntime()
  first.runtime.handleMessage({
    type: "command",
    commandId: 1,
    name: "start",
    config: { command: "missing", args: [] },
  })
  const firstChild = first.children[0].child
  firstChild.pid = undefined
  firstChild.emit("error", Object.assign(new Error("spawn missing ENOENT"), { code: "ENOENT" }))
  const notCreated = first.messages.find((message) => message.type === "spawn_error")
  assert.equal(notCreated.code, "ENOENT")
  assert.equal(notCreated.created, false)

  const second = createRuntime()
  second.runtime.handleMessage({
    type: "command",
    commandId: 1,
    name: "start",
    config: { command: "node", args: [] },
  })
  const secondChild = spawnFakeChild(second.children)
  secondChild.emit("error", Object.assign(new Error("EPIPE"), { code: "EPIPE" }))
  const ambiguous = second.messages.find((message) => message.type === "spawn_error")
  assert.equal(ambiguous.created, "unknown")
})

test("a commandId is acknowledged once and a duplicate retransmission never cancels twice", () => {
  const { runtime, messages, signals, children } = createRuntime()
  runtime.handleMessage({
    type: "command",
    commandId: 1,
    name: "start",
    config: { command: "node", args: [] },
  })
  spawnFakeChild(children)

  runtime.handleMessage({ type: "command", commandId: 2, name: "terminate" })
  runtime.handleMessage({ type: "command", commandId: 2, name: "terminate" })

  assert.deepEqual(signals, ["SIGTERM"], "one semantic cancellation per commandId")
  assert.equal(
    messages.filter((message) => message.type === "ack" && message.commandId === 2).length,
    2
  )
})

test("the leader arms KILL before TERM and escalates itself without another heartbeat", () => {
  const timers = createFakeTimers()
  const { runtime, signals, children } = createRuntime({ timers })
  runtime.handleMessage({
    type: "command",
    commandId: 1,
    name: "start",
    config: { command: "node", args: [] },
  })
  spawnFakeChild(children)

  runtime.handleMessage({ type: "command", commandId: 2, name: "terminate" })
  assert.deepEqual(signals, ["SIGTERM"])
  timers.scheduled.at(-1).fn()
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"])
})

test("the deadman terminates after missed heartbeats or unexpected IPC EOF, but not after a clean disconnect", () => {
  const timers = createFakeTimers()
  const { runtime, signals, messages, children } = createRuntime({ timers })
  runtime.handleMessage({
    type: "command",
    commandId: 1,
    name: "start",
    config: { command: "node", args: [] },
  })
  spawnFakeChild(children)

  const heartbeatTimer = timers.scheduled.at(-1)
  heartbeatTimer.fn()
  assert.deepEqual(signals, ["SIGTERM"])
  assert.ok(messages.some((message) => message.type === "deadman"))

  const cleanTimers = createFakeTimers()
  const clean = createRuntime({ timers: cleanTimers })
  clean.runtime.handleMessage({
    type: "command",
    commandId: 1,
    name: "start",
    config: { command: "node", args: [] },
  })
  spawnFakeChild(clean.children)
  clean.runtime.handleMessage({ type: "command", commandId: 2, name: "disconnect" })
  clean.runtime.handleDisconnect()
  assert.deepEqual(clean.signals, [], "a clean settlement never signals")
})

test("without a safe process capability terminate is unsupported, silent, and bounded", () => {
  const harness = createRuntime({
    capabilities: { group: false, direct: false, supported: false },
  })
  harness.runtime.handleMessage({
    type: "command",
    commandId: 1,
    name: "start",
    config: { command: "node", args: [] },
  })
  spawnFakeChild(harness.children)
  harness.runtime.handleMessage({ type: "command", commandId: 2, name: "terminate" })

  const reply = harness.messages.find(
    (message) => message.type === "command_result" && message.commandId === 2
  )
  assert.equal(reply.status, "unsupported")
  assert.deepEqual(harness.signals, [])

  // An unexpected parent loss cannot reap anything, so the leader exits instead
  // of lingering with no parent.
  harness.runtime.handleDisconnect()
  assert.equal(harness.closed, true)
})

/* ------------------------------------------------------- parent supervisor client */

test("the parent client retransmits the same commandId after an ack is lost", async () => {
  const child = createFakeIpcChild()
  const supervisor = createProcessSupervisor({
    spawn: () => child,
    execPath: process.execPath,
    platform: "linux",
    ipcDeadlineMs: 20,
    ipcMaxAttempts: 3,
    timers: globalThis,
  })
  const handle = supervisor.start({
    command: "node",
    args: ["child.js"],
    cwd: "/tmp",
    env: {},
  })
  child.emit("message", { type: "ready", pid: 1000 })
  await waitFor(() =>
    child.sent.some((message) => message.type === "command" && message.name === "start")
  )
  const start = child.sent.find((message) => message.type === "command" && message.name === "start")
  child.emit("message", { type: "ack", commandId: start.commandId })
  await handle.ready

  const cancel = handle.cancel()
  await waitFor(() => child.sent.filter((message) => message.name === "terminate").length >= 2)
  const terminate = child.sent.filter((message) => message.name === "terminate")
  assert.equal(new Set(terminate.map((message) => message.commandId)).size, 1)
  child.emit("message", { type: "ack", commandId: terminate[0].commandId })
  assert.deepEqual(await cancel, { status: "accepted" })
  assert.deepEqual(child.killed, [], "the parent never signals the supervisor directly")
  assert.deepEqual(handle.evidence.groupSignals, [], "the parent never signals a process group")
  handle.dispose()
  child.emit("exit", 0, null)
})

test("the parent client fails closed when a command is never acknowledged", async () => {
  const child = createFakeIpcChild()
  const supervisor = createProcessSupervisor({
    spawn: () => child,
    execPath: process.execPath,
    platform: "linux",
    ipcDeadlineMs: 10,
    ipcMaxAttempts: 2,
    timers: globalThis,
  })
  const handle = supervisor.start({ command: "node", args: [], cwd: "/tmp", env: {} })
  child.emit("message", { type: "ready", pid: 1000 })
  await waitFor(() =>
    child.sent.some((message) => message.type === "command" && message.name === "start")
  )
  const start = child.sent.find((message) => message.name === "start")
  child.emit("message", { type: "ack", commandId: start.commandId })
  await handle.ready

  const result = await handle.cancel()
  assert.equal(result.status, "failed")
  assert.equal(handle.evidence.ipc, "failed")
  assert.equal(child.connected, false, "the parent closes IPC instead of hanging in cancelling")
  handle.dispose()
  child.emit("exit", 0, null)
})

test("an asynchronous send failure settles the command failed instead of crashing", async () => {
  const child = createFakeIpcChild()
  const supervisor = createProcessSupervisor({
    spawn: () => child,
    execPath: process.execPath,
    platform: "linux",
    ipcDeadlineMs: 50,
    timers: globalThis,
  })
  const handle = supervisor.start({ command: "node", args: [], cwd: "/tmp", env: {} })
  child.emit("message", { type: "ready", pid: 1000 })
  await waitFor(() =>
    child.sent.some((message) => message.type === "command" && message.name === "start")
  )
  const start = child.sent.find((message) => message.name === "start")
  child.emit("message", { type: "ack", commandId: start.commandId })
  await handle.ready

  child.send = (message, callback) => {
    child.sent.push(message)
    queueMicrotask(() => callback?.(Object.assign(new Error("EPIPE"), { code: "EPIPE" })))
  }
  const result = await handle.cancel()
  assert.equal(result.status, "failed")
  assert.equal(handle.evidence.ipc, "failed")
  assert.equal(handle.evidence.supervisorError.code, "EPIPE")
  handle.dispose()
  child.emit("exit", 0, null)
})

test("an initial start send failure uses the supervisor-error path exactly once", async () => {
  const child = createFakeIpcChild()
  const errors = []
  const supervisor = createProcessSupervisor({
    spawn: () => child,
    execPath: process.execPath,
    platform: "linux",
    ipcDeadlineMs: 20,
    ipcMaxAttempts: 2,
    timers: globalThis,
  })
  const handle = supervisor.start({
    command: "node",
    args: [],
    cwd: "/tmp",
    env: {},
    onSupervisorError: (error) => errors.push(error),
  })
  child.send = (message, callback) => {
    child.sent.push(message)
    queueMicrotask(() => callback?.(Object.assign(new Error("EPIPE"), { code: "EPIPE" })))
  }
  child.emit("message", { type: "ready", pid: 1000 })

  await waitFor(() => errors.length === 1, 5000)
  assert.equal(errors[0].code, "EPIPE")
  assert.equal(handle.evidence.ipc, "failed")
  assert.equal(child.connected, false, "the failed initial command closes the channel")
  await assert.rejects(handle.ready)
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(errors.length, 1, "the runner is notified exactly once")
  handle.dispose()
})

test("a deadman message reaches the runner callback with its real reason", async () => {
  const child = createFakeIpcChild()
  const reasons = []
  const supervisor = createProcessSupervisor({
    spawn: () => child,
    execPath: process.execPath,
    platform: "linux",
    ipcDeadlineMs: 20,
    timers: globalThis,
  })
  const handle = supervisor.start({
    command: "node",
    args: [],
    cwd: "/tmp",
    env: {},
    onDeadman: ({ reason }) => reasons.push(reason),
  })
  child.emit("message", { type: "ready", pid: 1000 })
  await waitFor(() =>
    child.sent.some((message) => message.type === "command" && message.name === "start")
  )
  const start = child.sent.find((message) => message.name === "start")
  child.emit("message", { type: "ack", commandId: start.commandId })
  await handle.ready
  child.emit("message", { type: "deadman", reason: "ipc-eof" })

  assert.deepEqual(reasons, ["ipc-eof"])
  assert.equal(handle.evidence.deadman, "ipc-eof")
  assert.equal(handle.evidence.supervisorError, undefined)
  handle.dispose()
  child.emit("exit", 0, null)
})

test("a supervisor spawn error is reported once and never crashes the host", async () => {
  const errors = []
  const supervisor = createProcessSupervisor({
    execPath: path.join(os.tmpdir(), "omagents-no-such-node-binary"),
    supervisorPath: path.join(os.tmpdir(), "omagents-supervisor.js"),
    platform: "linux",
    timers: globalThis,
  })
  const handle = supervisor.start({
    command: "node",
    args: [],
    cwd: os.tmpdir(),
    env: {},
    onSupervisorError: (error) => errors.push(error),
  })
  await waitFor(() => errors.length === 1, 15000)
  assert.equal(errors[0].code, "ENOENT")
  assert.equal(handle.evidence.ipc, "failed")
  const cancel = await handle.cancel()
  assert.equal(cancel.status, "failed")
  handle.dispose()
})

test("unsupported cancellation never sends IPC and settle never claims clean", async () => {
  const child = createFakeIpcChild()
  const supervisor = createProcessSupervisor({
    spawn: () => child,
    execPath: process.execPath,
    platform: "win32",
    timers: globalThis,
  })
  const handle = supervisor.start({ command: "node", args: [], cwd: "/tmp", env: {} })
  assert.equal(handle.cancellationSupported, false)
  assert.deepEqual(await handle.cancel(), { status: "unsupported" })
  assert.deepEqual(await handle.settle(), { status: "unsupported" })
  assert.deepEqual(child.sent, [])
  handle.dispose()
})

test("only the live leader's own module signals a process group", () => {
  const runnerSource = fs.readFileSync(new URL("../src/runner.js", import.meta.url), "utf8")
  assert.doesNotMatch(runnerSource, /process\.kill\(\s*-/)
  assert.doesNotMatch(runnerSource, /kill\(\s*-process\.pid/)

  const supervisorSource = fs.readFileSync(
    new URL("../src/process-supervisor.js", import.meta.url),
    "utf8"
  )
  const parentStart = supervisorSource.indexOf("export function createProcessSupervisor")
  const parentEnd = supervisorSource.indexOf("export function runSupervisorProcess")
  assert.ok(parentStart > 0 && parentEnd > parentStart)
  assert.doesNotMatch(supervisorSource.slice(parentStart, parentEnd), /process\.kill/)
})

/* ------------------------------------------------------------ real processes */

test("the real supervisor settles an ENOENT pre-spawn as not created", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX group supervisor behavior")
    return
  }
  const supervisor = createProcessSupervisor({
    execPath: process.execPath,
    platform: process.platform,
    timers: globalThis,
    ipcDeadlineMs: 200,
    ipcMaxAttempts: 3,
  })
  let spawnError
  const handle = supervisor.start({
    command: path.join(os.tmpdir(), "omagents-pi-missing-binary-xyz"),
    args: [],
    cwd: os.tmpdir(),
    env: {},
    onSpawnError: (error) => {
      spawnError = error
    },
  })
  await waitFor(() => spawnError !== undefined, 15000)
  assert.equal(spawnError.code, "ENOENT")
  assert.equal(spawnError.created, false)
  handle.dispose()
})

test("a lost parent IPC makes the live leader kill its own group", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX group supervisor behavior")
    return
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-supervisor-"))
  t.after(() => removePiTempProfile(dir))
  const pidFile = path.join(dir, "child.pid")

  const supervisor = createProcessSupervisor({
    execPath: process.execPath,
    platform: process.platform,
    timers: globalThis,
    killTimeoutMs: 150,
    deadmanTimeoutMs: 200,
    heartbeatIntervalMs: 50,
    ipcDeadlineMs: 200,
  })
  let spawned
  const handle = supervisor.start({
    command: process.execPath,
    args: [FIXTURE],
    cwd: dir,
    env: {
      ...process.env,
      OMAGENTS_PI_FIXTURE_MODE: "pidfile",
      OMAGENTS_PI_FIXTURE_PIDFILE: pidFile,
    },
    onSpawn: (info) => {
      spawned = info
    },
  })
  try {
    await waitFor(() => spawned !== undefined && fs.existsSync(pidFile), 15000)
    const childPid = Number(fs.readFileSync(pidFile, "utf8"))
    assert.ok(childPid > 0)

    handle.disconnect()
    await waitFor(() => {
      try {
        process.kill(childPid, 0)
        return false
      } catch {
        return true
      }
    }, 15000)
  } finally {
    handle.dispose?.()
  }
  assert.ok(spawned.pid > 0)
})

test("the supervisor runtime follows win32 and POSIX path semantics on every host", () => {
  const win32 = platformPath("win32")
  const posix = platformPath("linux")
  const windowsPi = "C:\\Program Files\\Pi\\pi.exe"
  const windowsNode = "C:\\Program Files\\Node\\node.exe"
  const posixPi = "/usr/lib/pi-coding-agent/pi"
  const posixNode = "/usr/bin/node"

  // A packaged Pi reports its own binary as execPath; that binary would treat the
  // supervisor script as a prompt, so resolution must fall through to PATH using
  // the requested platform's delimiter and executable names.
  assert.equal(
    resolveSupervisorRuntime({
      execPath: windowsPi,
      platform: "win32",
      env: { PATH: ["D:\\missing", win32.dirname(windowsNode)].join(win32.delimiter) },
      exists: (candidate) => candidate === windowsNode,
    }),
    windowsNode
  )
  assert.equal(
    resolveSupervisorRuntime({
      execPath: posixPi,
      platform: "linux",
      env: { PATH: [posix.dirname(posixNode)].join(posix.delimiter) },
      exists: (candidate) => candidate === posixNode,
    }),
    posixNode
  )
  assert.equal(
    resolveSupervisorRuntime({
      execPath: posixNode,
      platform: "linux",
      env: { PATH: "" },
      exists: () => true,
    }),
    // A Node execPath is returned as-is; only the override is resolved.
    posixNode
  )
  assert.equal(
    resolveSupervisorRuntime({
      execPath: windowsPi,
      platform: "win32",
      env: { PATH: "", OMAGENTS_NODE: "C:\\custom\\node.exe" },
      exists: (candidate) => candidate === "C:\\custom\\node.exe",
    }),
    "C:\\custom\\node.exe"
  )
  assert.equal(
    resolveSupervisorRuntime({
      execPath: posixPi,
      platform: "linux",
      env: { PATH: "", OMAGENTS_NODE: "/custom/node" },
      exists: (candidate) => candidate === "/custom/node",
    }),
    "/custom/node"
  )
  assert.equal(
    resolveSupervisorRuntime({
      execPath: windowsPi,
      platform: "win32",
      env: { PATH: "C:\\nonexistent" },
      exists: () => false,
    }),
    undefined
  )
})

test("a missing JavaScript runtime fails the job with an actionable code", () => {
  const supervisor = createProcessSupervisor({
    execPath: "",
    supervisorPath: path.join(os.tmpdir(), "omagents-supervisor.js"),
    platform: "linux",
    env: { PATH: "" },
    timers: globalThis,
  })
  const errors = []
  let spawned = false
  const handle = supervisor.start({
    command: "pi",
    args: [],
    cwd: os.tmpdir(),
    env: {},
    onSupervisorError: (error) => errors.push(error),
    onSpawn: () => {
      spawned = true
    },
  })

  assert.equal(spawned, false)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].code, "SUPERVISOR_UNAVAILABLE")
  assert.equal(handle.evidence.ipc, "failed")
  assert.equal(handle.connected, false)
  assert.equal(handle.stdout, null)
  assert.equal(handle.cancellationSupported, false)
})
