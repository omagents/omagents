import { spawn as spawnProcess } from "node:child_process"
import fs from "node:fs"
import { fileURLToPath } from "node:url"

import { platformPath } from "@omagents/core"

/**
 * Per-job process supervisor for the Pi host.
 *
 * Each job gets one short-lived supervisor process that is a POSIX session
 * leader (`detached: true`). The Pi child is spawned inside that session, so the
 * leader owns the group. The parent (the Pi extension process) never signals a
 * process group: cancellation, timeout, and deadman handling travel over a
 * trusted IPC channel, and only a provably live leader signals its own group.
 */

const SUPERVISOR_SCHEMA_VERSION = 1
export const SUPERVISOR_KILL_TIMEOUT_MS = 5000
export const SUPERVISOR_DEADMAN_MS = 5000
export const SUPERVISOR_HEARTBEAT_MS = 2000
const SUPERVISOR_IPC_DEADLINE_MS = 1000
const SUPERVISOR_IPC_ATTEMPTS = 3

const POSIX_PLATFORMS = new Set([
  "aix",
  "android",
  "darwin",
  "freebsd",
  "linux",
  "netbsd",
  "openbsd",
  "sunos",
])

/**
 * Describes what this platform can prove. Only a detached POSIX session leader
 * can signal its own group; Windows and unknown platforms have no verifiable
 * process-handle capability in this design, so cancellation is `unsupported`
 * rather than an unsafe PID signal.
 */
export function resolveSupervisorCapabilities(platform = process.platform) {
  if (POSIX_PLATFORMS.has(platform)) {
    return Object.freeze({ group: true, direct: false, supported: true })
  }
  return Object.freeze({ group: false, direct: false, supported: false })
}

const JS_RUNTIME_BASENAME = /^(node|nodejs)(\.exe)?$/i

/**
 * The supervisor is a Node script, not a Pi session. A packaged Pi reports the Pi
 * executable in `process.execPath`, so using that value to run the supervisor
 * makes Pi treat the supervisor file as a prompt: the job spawns "successfully",
 * prints prose instead of the JSONL contract, and settles as an unexplained
 * supervisor exit. Resolve a real JavaScript runtime instead, or report that none
 * exists so the job fails with an actionable message.
 */
export function resolveSupervisorRuntime({
  env = process.env,
  execPath = process.execPath,
  platform = process.platform,
  exists = fs.existsSync,
} = {}) {
  const runtimePath = platformPath(platform)
  const override = env.OMAGENTS_NODE
  if (typeof override === "string" && override.trim() && exists(override)) {
    return runtimePath.resolve(override)
  }
  // Only a runtime whose own binary is Node may run the supervisor script.
  if (JS_RUNTIME_BASENAME.test(runtimePath.basename(execPath)) && exists(execPath)) {
    return execPath
  }
  const names = platform === "win32" ? ["node.exe"] : ["node"]
  const searchPath = env.PATH ?? env.Path ?? ""
  for (const dir of String(searchPath).split(runtimePath.delimiter)) {
    if (!dir) continue
    for (const name of names) {
      const candidate = runtimePath.join(dir, name)
      if (exists(candidate)) return candidate
    }
  }
  return undefined
}

/**
 * Leader-side escalation. The KILL timer is armed before TERM is sent, and both
 * signals re-check that this process is still the live leader immediately before
 * the syscall. A leader that exited in the check-to-kill window never signals a
 * possibly reused PGID.
 */
export function createGroupTerminator({
  platform = process.platform,
  capabilities = resolveSupervisorCapabilities(platform),
  groupOwned = capabilities.group,
  leaderPid = process.pid,
  isLeaderAlive = () => true,
  signalGroup = (signal) => process.kill(-leaderPid, signal),
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancelSchedule = (handle) => clearTimeout(handle),
  killTimeoutMs = SUPERVISOR_KILL_TIMEOUT_MS,
} = {}) {
  let status = "idle"
  let armed = false
  let revoked = false
  let killHandle

  function canGroup() {
    return capabilities.group && groupOwned && !revoked && isLeaderAlive()
  }

  function signalOnce(signal) {
    if (!canGroup()) return undefined
    signalGroup(signal)
    return "group"
  }

  function revoke() {
    revoked = true
    if (killHandle !== undefined) {
      try {
        cancelSchedule(killHandle)
      } catch {
        // A timer that cannot be cancelled is still guarded by `revoked`.
      }
      killHandle = undefined
    }
    if (status !== "unsupported") status = "revoked"
  }

  function terminate() {
    if (revoked) return { status: "revoked" }
    if (armed) return { status: "already-armed" }
    if (!capabilities.supported || !capabilities.group) {
      status = "unsupported"
      return { status: "unsupported" }
    }

    armed = true
    status = "armed"
    // Arm escalation first: a TERM handler that immediately exits must not lose
    // the KILL deadline.
    killHandle = schedule(() => {
      killHandle = undefined
      if (revoked) return
      const delivered = signalOnce("SIGKILL")
      revoked = true
      if (delivered === undefined) status = "revoked"
    }, killTimeoutMs)

    const delivered = signalOnce("SIGTERM")
    if (delivered === undefined) {
      try {
        cancelSchedule(killHandle)
      } catch {
        // Guarded by `revoked` below.
      }
      killHandle = undefined
      armed = false
      revoked = true
      status = "unsupported"
      return { status: "unsupported" }
    }
    return { status: "armed" }
  }

  return {
    terminate,
    revoke,
    snapshot() {
      return { status, armed, revoked, killTimeoutMs }
    },
  }
}

function toPositiveInteger(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback
}

/**
 * Supervisor-side state machine. It is exported separately from the CLI entry so
 * tests can drive the exact message ordering without spawning a process.
 */
export function createSupervisorRuntime({
  send = () => {},
  spawn = spawnProcess,
  platform = process.platform,
  capabilities = resolveSupervisorCapabilities(platform),
  groupOwned = capabilities.group,
  signalGroup,
  isLeaderAlive = () => true,
  timers = globalThis,
  stdout = process.stdout,
  stderr = process.stderr,
  killTimeoutMs = SUPERVISOR_KILL_TIMEOUT_MS,
  deadmanTimeoutMs = SUPERVISOR_DEADMAN_MS,
  onClose = () => {},
} = {}) {
  const leaderPid = process.pid
  let child
  let terminator
  let started = false
  let spawnEvidence
  let directExit
  let cleanDisconnect = false
  let closing = false
  let deadmanHandle
  let deadmanArmed = false
  let stdoutClosed = false
  let stderrClosed = false
  let stdoutPendingWrites = 0
  let stderrPendingWrites = 0
  let settledReported = false
  const commandIds = new Set()

  function sendMessage(message) {
    try {
      send(message)
    } catch {
      // A lost parent is handled by the IPC disconnect/deadman path.
    }
  }

  function armDeadman() {
    if (closing || cleanDisconnect) return
    if (!started) return
    if (deadmanHandle !== undefined) timers.clearTimeout(deadmanHandle)
    deadmanArmed = true
    deadmanHandle = timers.setTimeout(() => {
      deadmanHandle = undefined
      if (closing || cleanDisconnect) return
      const result = terminator?.terminate() ?? { status: "unsupported" }
      sendMessage({ type: "deadman", reason: "heartbeat-timeout", status: result.status })
      // With no provable capability the supervisor cannot reap anything, so it
      // exits instead of lingering without a parent.
      if (result.status === "unsupported") close()
    }, deadmanTimeoutMs)
  }

  function createTerminator() {
    terminator = createGroupTerminator({
      platform,
      capabilities,
      groupOwned,
      leaderPid,
      isLeaderAlive,
      signalGroup:
        signalGroup ??
        ((signal) => {
          process.kill(-leaderPid, signal)
        }),
      schedule: (fn, ms) => timers.setTimeout(fn, ms),
      cancelSchedule: (handle) => timers.clearTimeout(handle),
      killTimeoutMs,
    })
  }

  function close() {
    if (closing) return
    closing = true
    if (deadmanHandle !== undefined) {
      try {
        timers.clearTimeout(deadmanHandle)
      } catch {
        // The runtime is already exiting.
      }
      deadmanHandle = undefined
    }
    try {
      onClose()
    } catch {
      // The host process is already going away.
    }
  }

  function maybeReportSettled() {
    if (settledReported) return
    if (directExit === undefined) return
    if (!stdoutClosed || !stderrClosed) return
    if (stdoutPendingWrites > 0 || stderrPendingWrites > 0) return
    settledReported = true
    sendMessage({ type: "settled" })
    // Both child streams are forwarded and closed, so the supervisor can exit
    // and let the parent observe clean pipe closure.
    timers.setTimeout(close, 20)
  }

  function markStdioClosed(name) {
    if (name === "stdout") stdoutClosed = true
    else stderrClosed = true
    sendMessage({ type: "stdio", stream: name, state: "closed" })
    maybeReportSettled()
  }

  function forward(name, childStream, sink) {
    childStream.on("data", (chunk) => {
      const counter = name === "stdout" ? "stdout" : "stderr"
      if (counter === "stdout") stdoutPendingWrites += 1
      else stderrPendingWrites += 1
      let accepted = true
      try {
        accepted = sink.write(chunk, () => {
          if (counter === "stdout") stdoutPendingWrites -= 1
          else stderrPendingWrites -= 1
          maybeReportSettled()
        })
      } catch {
        if (counter === "stdout") stdoutPendingWrites -= 1
        else stderrPendingWrites -= 1
        handleDisconnect()
        return
      }
      if (accepted === false) childStream.pause()
    })
    sink.on("drain", () => childStream.resume())
    sink.on("error", () => handleDisconnect())
    childStream.on("close", () => markStdioClosed(name))
  }

  function handleStart(message) {
    if (started) return
    started = true
    const config = message.config ?? {}
    try {
      child = spawn(config.command, config.args ?? [], {
        cwd: config.cwd,
        env: config.env ?? {},
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        // The supervisor is already a detached session leader; the child must
        // stay inside that group, never create a new one.
        detached: false,
      })
    } catch (error) {
      sendMessage({
        type: "spawn_error",
        code: error.code ?? "SPAWN_FAILED",
        message: error.message,
        created: false,
      })
      close()
      return
    }

    createTerminator()
    child.on("spawn", () => {
      spawnEvidence = child.pid
      sendMessage({ type: "spawned", pid: child.pid })
    })
    child.on("error", (error) => {
      const created = spawnEvidence !== undefined || Number.isInteger(child.pid)
      sendMessage({
        type: "spawn_error",
        code: error.code ?? "SPAWN_FAILED",
        message: error.message,
        created: created ? "unknown" : false,
      })
      if (!created) close()
    })
    child.on("exit", (code, signal) => {
      directExit = { code, signal }
      sendMessage({ type: "exit", code, signal })
      maybeReportSettled()
    })

    if (child.stdout) forward("stdout", child.stdout, stdout)
    if (child.stderr) forward("stderr", child.stderr, stderr)
    armDeadman()
  }

  function handleCommand(message) {
    const { commandId, name } = message
    if (commandId !== undefined && commandIds.has(commandId)) {
      // A retransmission after a lost ack re-acknowledges but never performs the
      // semantic action twice.
      sendMessage({ type: "ack", commandId })
      return
    }
    if (commandId !== undefined) commandIds.add(commandId)

    if (name === "start") {
      handleStart(message)
      sendMessage({ type: "ack", commandId })
      return
    }
    if (name === "terminate") {
      const result = terminator?.terminate() ?? { status: "unsupported" }
      if (result.status === "unsupported") {
        sendMessage({ type: "command_result", commandId, status: "unsupported" })
      } else {
        sendMessage({ type: "ack", commandId })
      }
      return
    }
    if (name === "disconnect") {
      cleanDisconnect = true
      sendMessage({ type: "ack", commandId })
      timers.setTimeout(close, 10)
      return
    }
    sendMessage({ type: "command_result", commandId, status: "failed" })
  }

  function handleMessage(message) {
    if (closing || !message || typeof message !== "object") return
    if (message.type === "heartbeat") {
      armDeadman()
      return
    }
    if (message.type === "command") {
      handleCommand(message)
    }
  }

  function handleDisconnect() {
    if (closing) return
    if (cleanDisconnect) {
      close()
      return
    }
    // Unexpected IPC EOF: the parent may have been killed, so the leader reaps
    // its own group instead of leaving descendants behind.
    const result = terminator?.terminate() ?? { status: "unsupported" }
    sendMessage({ type: "deadman", reason: "ipc-eof", status: result.status })
    if (result.status === "unsupported") close()
  }

  function snapshot() {
    return {
      schemaVersion: SUPERVISOR_SCHEMA_VERSION,
      started,
      leaderPid,
      childPid: child?.pid,
      spawnEvidence,
      directExit,
      stdoutClosed,
      stderrClosed,
      cleanDisconnect,
      closing,
      deadmanArmed,
      terminator: terminator?.snapshot(),
    }
  }

  return {
    handleMessage,
    handleDisconnect,
    snapshot,
    close,
    get child() {
      return child
    },
  }
}

const SUPERVISOR_PATH = fileURLToPath(new URL("./process-supervisor.js", import.meta.url))

function supervisorEnvironment({ env, capabilities, killTimeoutMs, deadmanTimeoutMs }) {
  const merged = { ...env }
  merged.OMAGENTS_PI_SUPERVISOR_KILL_TIMEOUT_MS = String(killTimeoutMs)
  merged.OMAGENTS_PI_SUPERVISOR_DEADMAN_MS = String(deadmanTimeoutMs)
  if (!capabilities.supported) merged.OMAGENTS_PI_SUPERVISOR_CAPABILITY = "none"
  else delete merged.OMAGENTS_PI_SUPERVISOR_CAPABILITY
  return merged
}

/**
 * A handle-shaped result for a supervisor that could not start at all. Streams
 * are absent on purpose: the runner treats a missing stream as already closed.
 */
function unavailableHandle(evidence) {
  return {
    stdout: null,
    stderr: null,
    supervisorPid: undefined,
    ready: Promise.resolve({ status: "failed", reason: "no-runtime" }),
    evidence,
    cancellationSupported: false,
    get connected() {
      return false
    },
    cancel() {
      return Promise.resolve({ status: "failed", reason: "no-runtime" })
    },
    settle() {
      return Promise.resolve({ status: "failed", reason: "no-runtime" })
    },
    disconnect() {},
    dispose() {},
  }
}

/**
 * Parent-side client. It only ever `send()`s IPC commands and closes the
 * channel; it never signals the supervisor or a process group.
 */
export function createProcessSupervisor({
  spawn = spawnProcess,
  execPath,
  supervisorPath = SUPERVISOR_PATH,
  env = process.env,
  platform = process.platform,
  capabilities = resolveSupervisorCapabilities(platform),
  timers = globalThis,
  killTimeoutMs = SUPERVISOR_KILL_TIMEOUT_MS,
  deadmanTimeoutMs = SUPERVISOR_DEADMAN_MS,
  heartbeatIntervalMs = SUPERVISOR_HEARTBEAT_MS,
  ipcDeadlineMs = SUPERVISOR_IPC_DEADLINE_MS,
  ipcMaxAttempts = SUPERVISOR_IPC_ATTEMPTS,
} = {}) {
  // Resolved once per factory: `env` and `platform` are already bound here, which
  // a parameter default on `execPath` could not guarantee.
  const supervisorRuntime = execPath ?? resolveSupervisorRuntime({ env, platform })
  return {
    capabilities,
    start(options = {}) {
      const callbacks = options
      const evidence = {
        ipc: "unknown",
        deadman: undefined,
        retransmits: 0,
        commandIds: [],
        groupSignals: [],
        supervisorExit: undefined,
        supervisorError: undefined,
        cleanSettle: false,
        spawnPid: undefined,
      }
      let nextCommandId = 1
      let heartbeatHandle
      let cancelPromise
      let readySettled = false

      // Nothing can run the supervisor script: fail fast with an actionable code
      // instead of spawning a Pi session that would look like a silent failure.
      if (!supervisorRuntime) {
        const message =
          "No Node.js runtime was found to run the job supervisor. Install Node.js or point OMAGENTS_NODE at a node binary."
        evidence.ipc = "failed"
        evidence.supervisorError = { code: "SUPERVISOR_UNAVAILABLE", message }
        callbacks.onSupervisorError?.({ code: "SUPERVISOR_UNAVAILABLE", message })
        return unavailableHandle(evidence)
      }

      let resolveReady
      let rejectReady
      const ready = new Promise((resolve, reject) => {
        resolveReady = resolve
        rejectReady = reject
      })
      // Never leave an unobserved rejection when the caller only uses the handle.
      ready.catch(() => {})
      const pending = new Map()

      const child = spawn(supervisorRuntime, [supervisorPath], {
        cwd: options.cwd,
        env: supervisorEnvironment({ env, capabilities, killTimeoutMs, deadmanTimeoutMs }),
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        // Only a POSIX detached supervisor becomes its own session/group leader.
        detached: capabilities.group,
        shell: false,
      })

      function settlePending(commandId, result) {
        const entry = pending.get(commandId)
        if (!entry) return
        if (entry.timer !== undefined) timers.clearTimeout(entry.timer)
        pending.delete(commandId)
        entry.resolve(result)
      }

      function stopHeartbeat() {
        if (heartbeatHandle === undefined) return
        timers.clearInterval(heartbeatHandle)
        heartbeatHandle = undefined
      }

      function startHeartbeat() {
        if (heartbeatHandle !== undefined || !(heartbeatIntervalMs > 0)) return
        heartbeatHandle = timers.setInterval(() => {
          if (!child.connected) return
          try {
            child.send({ type: "heartbeat" }, (error) => {
              if (!error) return
              evidence.ipc = "failed"
              evidence.supervisorError = { code: error.code, message: error.message }
            })
          } catch (error) {
            evidence.ipc = "failed"
            evidence.supervisorError = { code: error?.code, message: error?.message }
          }
        }, heartbeatIntervalMs)
        heartbeatHandle?.unref?.()
      }

      function sendCommand(name, payload = {}, { commandId = nextCommandId++ } = {}) {
        const message = { type: "command", commandId, name, ...payload }
        evidence.commandIds.push(commandId)
        return new Promise((resolve) => {
          if (!child.connected) {
            evidence.ipc = "failed"
            resolve({ status: "failed", reason: "ipc-closed" })
            return
          }
          let attempts = ipcMaxAttempts
          const entry = { timer: undefined, resolve }
          pending.set(commandId, entry)
          const attempt = () => {
            if (!child.connected) {
              evidence.ipc = "failed"
              settlePending(commandId, { status: "failed", reason: "ipc-closed" })
              return
            }
            try {
              child.send(message, (error) => {
                if (!error) return
                evidence.ipc = "failed"
                evidence.supervisorError = { code: error.code, message: error.message }
                settlePending(commandId, { status: "failed", reason: "ipc-send" })
              })
            } catch (error) {
              evidence.ipc = "failed"
              evidence.supervisorError = { code: error?.code, message: error?.message }
              settlePending(commandId, { status: "failed", reason: "ipc-send" })
              return
            }
            entry.timer = timers.setTimeout(() => {
              attempts -= 1
              if (attempts > 0) {
                evidence.retransmits += 1
                attempt()
                return
              }
              evidence.ipc = "failed"
              settlePending(commandId, { status: "failed", reason: "ipc-timeout" })
              try {
                child.disconnect()
              } catch {
                // Already disconnected.
              }
            }, ipcDeadlineMs)
          }
          attempt()
        })
      }

      function spawnStart() {
        if (readySettled) return
        const commandId = nextCommandId++
        sendCommand(
          "start",
          {
            config: {
              command: options.command,
              args: options.args ?? [],
              cwd: options.cwd,
              env: options.env ?? {},
            },
          },
          { commandId }
        ).then((result) => {
          if (result.status !== "accepted") {
            const underlying = evidence.supervisorError
            const error = underlying
              ? Object.assign(new Error(underlying.message), { code: underlying.code })
              : new Error(`Supervisor start was not accepted: ${result.reason ?? "failed"}`)
            error.code ??= "SUPERVISOR_START_FAILED"
            // The first start command uses the same supervisor-error path as an
            // asynchronous channel error: notify exactly once, close, and let the
            // runner drain.
            notifySupervisorError(error)
            return
          }
          startHeartbeat()
          readySettled = true
          resolveReady({ status: "accepted" })
        })
      }

      child.on("message", (message) => {
        if (!message || typeof message !== "object") return
        switch (message.type) {
          case "ready":
            spawnStart()
            return
          case "ack":
            settlePending(message.commandId, { status: message.status ?? "accepted" })
            return
          case "command_result":
            settlePending(message.commandId, { status: message.status ?? "failed" })
            return
          case "spawned":
            evidence.spawnPid = message.pid
            callbacks.onSpawn?.({ pid: message.pid })
            return
          case "spawn_error":
            callbacks.onSpawnError?.({
              code: message.code,
              message: message.message,
              created: message.created,
            })
            return
          case "exit":
            callbacks.onExit?.({ code: message.code, signal: message.signal })
            return
          case "stdio":
            callbacks.onStdioClose?.({ stream: message.stream })
            return
          case "deadman":
            evidence.deadman = message.reason
            callbacks.onDeadman?.({ reason: message.reason })
            return
          case "settled":
            evidence.settled = true
            return
          default:
            return
        }
      })

      let supervisorFinished = false
      let supervisorErrorNotified = false
      function notifySupervisorError(error) {
        const normalized = {
          code: error?.code ?? "SUPERVISOR_ERROR",
          message: error?.message ?? "The supervisor failed",
        }
        evidence.ipc = "failed"
        evidence.supervisorError = normalized
        if (!readySettled) {
          readySettled = true
          rejectReady(error ?? new Error(normalized.message))
        }
        for (const commandId of [...pending.keys()]) {
          settlePending(commandId, { status: "failed", reason: "supervisor-error" })
        }
        if (!supervisorErrorNotified) {
          supervisorErrorNotified = true
          callbacks.onSupervisorError?.(normalized)
        }
        // A spawn/send/start error leaves no trustworthy channel; close it so the
        // runner follows its bounded drain path instead of waiting forever.
        closeChannel()
      }

      function finishSupervisor({ code, signal, error }) {
        if (supervisorFinished) return
        supervisorFinished = true
        stopHeartbeat()
        if (error) {
          notifySupervisorError(error)
        } else {
          evidence.supervisorExit = { code, signal }
        }
        for (const commandId of [...pending.keys()]) {
          settlePending(commandId, { status: "failed", reason: "supervisor-exit" })
        }
        if (!readySettled) {
          readySettled = true
          rejectReady(new Error("Supervisor exited before it was ready"))
        }
        callbacks.onSupervisorExit?.({
          code,
          signal,
          error: error === undefined ? undefined : evidence.supervisorError,
          expected: evidence.settled === true,
        })
      }

      // A missing/unexecutable supervisor emits `error` (and then `close`), never
      // `exit`; both must settle exactly once instead of crashing the host.
      child.on("error", (error) => finishSupervisor({ error }))
      child.on("exit", (code, signal) => finishSupervisor({ code, signal }))
      child.on("close", (code, signal) => finishSupervisor({ code, signal }))

      function closeChannel() {
        stopHeartbeat()
        if (!child.connected) return
        try {
          child.disconnect()
        } catch {
          // Already disconnected.
        }
      }

      return {
        stdout: child.stdout,
        stderr: child.stderr,
        supervisorPid: child.pid,
        ready,
        evidence,
        cancellationSupported: capabilities.supported,
        get connected() {
          return child.connected === true
        },
        cancel() {
          if (!capabilities.supported) return Promise.resolve({ status: "unsupported" })
          if (cancelPromise) return cancelPromise
          cancelPromise = ready
            .catch(() => ({ status: "failed" }))
            .then((started) => {
              if (started.status !== "accepted") return { status: "failed", reason: "not-started" }
              return sendCommand("terminate")
            })
          return cancelPromise
        },
        async settle() {
          if (!capabilities.supported) return { status: "unsupported" }
          if (!child.connected) return { status: "unsupported" }
          const started = await ready.catch(() => ({ status: "failed" }))
          if (started.status !== "accepted") {
            closeChannel()
            return { status: "failed", reason: "not-started" }
          }
          const result = await sendCommand("disconnect")
          const clean = result.status === "accepted"
          if (clean) evidence.cleanSettle = true
          closeChannel()
          return { status: clean ? "clean" : "failed", reason: result.reason }
        },
        disconnect: closeChannel,
        dispose: closeChannel,
      }
    },
  }
}

/**
 * CLI entry used as the supervisor process itself. It never writes to stdout or
 * stderr: those pipes carry the child's stdout/stderr byte-for-byte, and every
 * control message uses the IPC channel.
 */
export function runSupervisorProcess({
  env = process.env,
  processRef = process,
  platform = process.platform,
  send = (message) => {
    if (processRef.connected) processRef.send?.(message)
  },
} = {}) {
  const capabilities =
    env.OMAGENTS_PI_SUPERVISOR_CAPABILITY === "none"
      ? { group: false, direct: false, supported: false }
      : resolveSupervisorCapabilities(platform)
  const killTimeoutMs = toPositiveInteger(
    env.OMAGENTS_PI_SUPERVISOR_KILL_TIMEOUT_MS,
    SUPERVISOR_KILL_TIMEOUT_MS
  )
  const deadmanTimeoutMs = toPositiveInteger(
    env.OMAGENTS_PI_SUPERVISOR_DEADMAN_MS,
    SUPERVISOR_DEADMAN_MS
  )

  const runtime = createSupervisorRuntime({
    send,
    platform,
    capabilities,
    killTimeoutMs,
    deadmanTimeoutMs,
    stdout: processRef.stdout,
    stderr: processRef.stderr,
    onClose: () => {
      try {
        processRef.disconnect?.()
      } catch {
        // Already disconnected.
      }
      timers.setTimeout(() => processRef.exit?.(0), 20)
    },
  })

  // The leader must survive a group TERM so it can escalate to KILL.
  processRef.on("SIGTERM", () => {})
  processRef.on("SIGINT", () => {})
  processRef.on("message", (message) => runtime.handleMessage(message))
  processRef.on("disconnect", () => runtime.handleDisconnect())
  processRef.stdout?.on("error", () => runtime.handleDisconnect())
  processRef.stderr?.on("error", () => {})
  send({ type: "ready", pid: processRef.pid, schemaVersion: SUPERVISOR_SCHEMA_VERSION })
  return runtime
}

const timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
}

const isMain =
  typeof process.argv[1] === "string" &&
  fileURLToPath(import.meta.url) === process.argv[1] &&
  process.env.OMAGENTS_PI_SUPERVISOR_CHILD !== "0"

if (isMain) runSupervisorProcess()
