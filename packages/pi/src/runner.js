import { spawn as spawnProcess } from "node:child_process"
import fs from "node:fs"

import { BOUNDED_JSONL_LIMITS, createBoundedJsonlParser } from "./jsonl.js"
import { buildPiChildEnvironment, buildPiSupervisorEnvironment } from "./runtime.js"
import {
  createProcessSupervisor,
  resolveSupervisorRuntime,
  SUPERVISOR_DEADMAN_MS,
  SUPERVISOR_HEARTBEAT_MS,
  SUPERVISOR_KILL_TIMEOUT_MS,
} from "./process-supervisor.js"

const BUN_VIRTUAL_PATH = /(^|[\\/])\$bunfs([\\/]|$)/
const SCRIPT_SUFFIX = /\.(c|m)?js$/i

/** A child that produces no outcome for an hour is treated as failed. */
export const DEFAULT_TASK_TIMEOUT_MS = 60 * 60 * 1000

/** Bound on how long a direct exit waits for both stdio streams to drain. */
const DEFAULT_DRAIN_TIMEOUT_MS = 5000

/**
 * Resolve the per-child task timeout. Missing or unparsable values fall back to
 * the default, and only a non-positive number disables the timer, so an operator
 * can opt out of the ceiling explicitly.
 */
export function resolveTaskTimeout(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_TASK_TIMEOUT_MS
  const timeout = Number(value)
  if (!Number.isFinite(timeout)) return DEFAULT_TASK_TIMEOUT_MS
  return timeout > 0 ? timeout : 0
}

/**
 * Pi's bundled subagent example re-invokes the running script when possible and
 * falls back to the `pi` binary for a Bun single-file build, where the script
 * path is virtual and cannot be spawned.
 */
export function resolvePiInvocation({
  execPath = process.execPath,
  scriptPath = process.argv[1],
  exists = fs.existsSync,
} = {}) {
  if (
    scriptPath &&
    !BUN_VIRTUAL_PATH.test(scriptPath) &&
    SCRIPT_SUFFIX.test(scriptPath) &&
    exists(scriptPath)
  ) {
    return { command: execPath, prefixArgs: [scriptPath] }
  }
  return { command: "pi", prefixArgs: [] }
}

export function buildChildArgs({ prompt, model, thinking, session } = {}) {
  const args = ["--mode", "json", "-p"]
  if (!session) args.push("--no-session")
  if (session?.mode === "fresh") {
    args.push("--session-dir", session.sessionDir, "--session-id", session.sessionId)
  } else if (session?.mode === "resume") {
    args.push("--session-dir", session.sessionDir, "--session", session.sessionFile)
  } else if (session) {
    throw new TypeError(`Unsupported child session mode: ${session.mode}`)
  }

  const modelSpec =
    typeof model === "string"
      ? model
      : model && typeof model === "object"
        ? [model.provider, model.id].filter(Boolean).join("/")
        : ""
  if (modelSpec) args.push("--model", modelSpec)
  if (thinking) args.push("--thinking", String(thinking))

  args.push("--", String(prompt ?? ""))
  return args
}

function assistantText(message) {
  const content = message?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("")
  }
  return ""
}

function outputFailureCode(problems) {
  const codes = problems.map((problem) => problem.code)
  if (codes.includes("ARTIFACT_WRITE_FAILED") || codes.includes("ARTIFACT_DISCARD_FAILED")) {
    return "ARTIFACT_FINALIZE_FAILED"
  }
  if (codes.includes("JSONL_UTF8_INVALID")) return "JSONL_UTF8_INVALID"
  if (codes.includes("JSONL_LINE_TOO_LONG")) return "JSONL_LINE_TOO_LONG"
  if (codes.includes("JSONL_MALFORMED")) return "JSONL_INVALID"
  if (codes.includes("STDIO_OVERFLOW")) return "STDIO_OVERFLOW"
  return undefined
}

function unique(values) {
  return [...new Set(values.filter((value) => value !== undefined))]
}

/**
 * Start real background `pi` child sessions in JSON print mode through one
 * short-lived supervisor process per job.
 *
 * The runner never signals a process or a process group. Cancellation and the
 * task deadline are IPC commands to the live group leader; only that leader
 * escalates TERM to KILL inside its own session. Completion is decided by the
 * direct exit, clean stdio EOF, `parser.end()`, artifact finalization, and the
 * final assistant text, never by inactivity.
 */
export function createChildRunner({
  spawn = spawnProcess,
  supervisor,
  env = process.env,
  execPath = process.execPath,
  scriptPath = process.argv[1],
  platform = process.platform,
  killTimeoutMs = SUPERVISOR_KILL_TIMEOUT_MS,
  deadmanTimeoutMs = SUPERVISOR_DEADMAN_MS,
  heartbeatIntervalMs = SUPERVISOR_HEARTBEAT_MS,
  drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
  taskTimeoutMs,
  timers = globalThis,
  limits = {},
} = {}) {
  const invocation = resolvePiInvocation({ execPath, scriptPath })
  const taskTimeout = resolveTaskTimeout(taskTimeoutMs ?? env.OMAGENTS_PI_TASK_TIMEOUT_MS)
  // The supervisor only needs its documented control values and system
  // essentials, so it is fully allowlisted. The child is a real Pi session and
  // keeps the rest of the parent environment, minus implicit code-loading hooks.
  const supervisorEnvironment = buildPiSupervisorEnvironment(env, { platform })
  const childEnvironment = buildPiChildEnvironment(env, { platform })
  const processSupervisor =
    supervisor ??
    createProcessSupervisor({
      spawn,
      platform,
      // Resolve from the parent's full environment: the supervisor environment is
      // allowlisted and would drop `OMAGENTS_NODE`.
      execPath: resolveSupervisorRuntime({ env, platform }),
      env: supervisorEnvironment.env,
      timers,
      killTimeoutMs,
      deadmanTimeoutMs,
      heartbeatIntervalMs,
    })
  const maxLineBytes = limits.maxLineBytes ?? BOUNDED_JSONL_LIMITS.maxLineBytes
  const maxBytes = limits.maxBytes ?? BOUNDED_JSONL_LIMITS.maxBytes

  return {
    // Host process evidence the adapter can actually prove right now.
    supervisorCapabilities: processSupervisor.capabilities,
    environment: {
      child: childEnvironment.dropped.map((entry) => ({ ...entry })),
      supervisor: supervisorEnvironment.dropped.map((entry) => ({ ...entry })),
    },
    start({
      jobId,
      hostAttemptId,
      owner,
      artifacts,
      description,
      prompt,
      cwd,
      model,
      thinking,
      onEvent,
      onExit,
      onSpawn,
      onReaping,
      onReapingClosed,
      transcript,
      session,
    } = {}) {
      const transcriptCall = (name, ...args) => {
        try {
          return transcript?.[name]?.(...args)
        } catch {
          return undefined
        }
      }
      const state = {
        direct: undefined,
        creationError: undefined,
        spawnReported: false,
        childPid: undefined,
        exit: undefined,
        stdoutEnded: false,
        stderrEnded: false,
        stdoutClosed: false,
        stderrClosed: false,
        stdoutErrored: false,
        stderrErrored: false,
        supervisorExit: undefined,
        supervisorError: undefined,
        deadman: undefined,
        ipcFailure: undefined,
        cleanSettle: false,
        artifactFailure: undefined,
        terminal: undefined,
        intent: undefined,
        cancelRequested: false,
        cancelAdmitted: false,
        terminateRequested: false,
        drainStarted: false,
        drainFired: false,
        finalizing: false,
        usage: undefined,
        lastAssistant: undefined,
        stopError: undefined,
        problems: [],
      }
      let timeoutTimer
      let drainTimer
      let cancelPromise
      let exitGraceTimer
      let settlementFallbackTimer
      let handle
      let stdoutResult
      let stderrResult

      function streamsClean() {
        return (
          state.stdoutEnded && state.stderrEnded && !state.stdoutErrored && !state.stderrErrored
        )
      }

      function noteArtifactFailure(error) {
        if (error === undefined) return
        state.artifactFailure ??= error
        state.intent ??= "output"
        if (!state.terminal) {
          emitTerminal({
            state: "failed",
            error: { code: "ARTIFACT_FINALIZE_FAILED", message: error.message },
          })
        }
        // Bounded cleanup is scheduled after the current stack so the handle
        // exists even when a writer start rejects immediately.
        queueMicrotask(() => {
          startDrain()
          requestTerminate()
          emitReaping()
        })
      }

      function recordProblem(problem) {
        state.problems.push(problem)
        transcriptCall("noteProblem", problem)
        if (problem.code === "ARTIFACT_WRITE_FAILED") {
          noteArtifactFailure(new Error(problem.message))
          return
        }
        emitReaping()
      }

      function requestTerminate() {
        if (state.terminateRequested) return
        state.terminateRequested = true
        const pending = handle?.cancel?.()
        if (pending && typeof pending.then === "function") {
          pending
            .then((result) => {
              if (result?.status === "failed" && state.ipcFailure === undefined) {
                state.ipcFailure = result.reason ?? "ipc-failed"
                emitReaping()
              }
            })
            .catch(() => {})
        }
      }

      function onRecord(record) {
        if (session && !state.sessionValidated) {
          state.sessionValidated = true
          if (record?.type !== "session" || record.id !== session.sessionId) {
            state.intent ??= "output"
            emitTerminal({
              state: "failed",
              error: {
                code: "SESSION_ID_MISMATCH",
                message: `Child session header ${record?.id ?? "missing"} does not match ${session.sessionId}`,
              },
            })
            startDrain()
            requestTerminate()
            return
          }
        }
        transcriptCall("record", record)
        if (record?.type !== "message_end") return
        onEvent?.(record)
        const message = record.message
        if (message?.role !== "assistant") return
        state.lastAssistant = message
        if (message.usage) state.usage = message.usage
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          state.stopError =
            message.errorMessage || `Child stopped with stopReason ${message.stopReason}`
        }
      }

      const writers = []
      if (artifacts && owner && jobId && hostAttemptId) {
        for (const [artifactKind, mediaType] of [
          ["stdout", "application/x-ndjson"],
          ["stderr", "text/plain"],
        ]) {
          try {
            const writer = artifacts.createArtifactWriter(
              owner,
              { jobId, hostAttemptId, artifactKind },
              { mediaType }
            )
            const ready = Promise.resolve()
              .then(() => writer.start())
              .then(
                () => true,
                (error) => {
                  noteArtifactFailure(error)
                  return false
                }
              )
            writers.push({ artifactKind, writer, ready })
          } catch (error) {
            // Deferred so the parsers exist when the failure snapshot is built.
            queueMicrotask(() => noteArtifactFailure(error))
          }
        }
      }
      const stdoutWriter = writers.find((entry) => entry.artifactKind === "stdout")
      const stderrWriter = writers.find((entry) => entry.artifactKind === "stderr")

      const stdoutParser = createBoundedJsonlParser({
        mode: "jsonl",
        maxLineBytes,
        maxBytes,
        writer: stdoutWriter?.writer,
        ready: stdoutWriter?.ready,
        onRecord,
        onProblem: recordProblem,
        onOverflow: () => {
          state.intent ??= "output"
          requestTerminate()
        },
      })
      const stderrParser = createBoundedJsonlParser({
        mode: "text",
        maxLineBytes,
        maxBytes,
        writer: stderrWriter?.writer,
        ready: stderrWriter?.ready,
        onProblem: recordProblem,
        onOverflow: () => {
          state.intent ??= "output"
          requestTerminate()
        },
      })

      function snapshots() {
        return { stdout: stdoutParser.snapshot(), stderr: stderrParser.snapshot() }
      }

      function artifactErrorFrom(results = {}) {
        const current = snapshots()
        return (
          state.artifactFailure ??
          results.stdout?.artifactError ??
          results.stderr?.artifactError ??
          current.stdout.artifactError ??
          current.stderr.artifactError ??
          (current.stdout.problems.some((problem) => problem.code === "ARTIFACT_WRITE_FAILED") ||
          current.stderr.problems.some((problem) => problem.code === "ARTIFACT_WRITE_FAILED")
            ? new Error("Artifact write failed")
            : undefined)
        )
      }

      function streamEvidence(current, name) {
        const ended = name === "stdout" ? state.stdoutEnded : state.stderrEnded
        const closed = name === "stdout" ? state.stdoutClosed : state.stderrClosed
        const errored = name === "stdout" ? state.stdoutErrored : state.stderrErrored
        if (errored) return "unknown"
        if (state.drainFired) return "timeout"
        if (ended && closed) return "clean"
        return "unknown"
      }

      function computeFailedSafe(terminalEvent = state.terminal) {
        if (terminalEvent && terminalEvent.state !== "failed") return false
        const errorCode = terminalEvent?.error?.code
        if (errorCode !== undefined && errorCode !== "SPAWN_FAILED") return false
        if (state.direct !== "not_created") return false
        if (state.creationError?.code !== "ENOENT") return false
        if (artifactErrorFrom() !== undefined) return false
        const current = snapshots()
        const artifactProblem = [...current.stdout.problems, ...current.stderr.problems].some(
          (problem) => problem.code === "ARTIFACT_WRITE_FAILED"
        )
        return !artifactProblem
      }

      function buildReaping({ failedSafe } = {}) {
        const current = snapshots()
        const artifacts = {}
        if (current.stdout.ref?.id) artifacts.stdout = current.stdout.ref.id
        if (current.stderr.ref?.id) artifacts.stderr = current.stderr.ref.id
        const supervisor = {
          ipc: state.ipcFailure ? "failed" : state.cleanSettle ? "clean" : "unknown",
        }
        if (state.supervisorExit !== undefined) supervisor.exit = state.supervisorExit
        if (state.deadman !== undefined) supervisor.deadman = state.deadman
        if (state.supervisorError !== undefined) {
          supervisor.error = {
            code: state.supervisorError.code,
            message: state.supervisorError.message,
          }
        }
        return {
          schemaVersion: 1,
          direct: state.direct ?? "unknown",
          stdout: streamEvidence(current, "stdout"),
          stderr: streamEvidence(current, "stderr"),
          parserEnded: current.stdout.parserEnded && current.stderr.parserEnded,
          descendants: "unknown",
          failedSafe: failedSafe ?? computeFailedSafe(),
          artifacts,
          supervisor,
          problems: unique([
            ...state.problems.map((problem) => problem.code),
            ...current.stdout.problems.map((problem) => problem.code),
            ...current.stderr.problems.map((problem) => problem.code),
          ]),
          lateBytes: current.stdout.lateBytes + current.stderr.lateBytes,
        }
      }

      function emitReaping(overrides = {}) {
        try {
          onReaping?.(buildReaping(overrides))
        } catch {
          // Evidence reporting never changes settlement.
        }
      }

      let reapingClosed = false
      function closeReaping() {
        if (reapingClosed) return
        reapingClosed = true
        try {
          onReapingClosed?.({ direct: state.direct ?? "unknown", reaping: buildReaping() })
        } catch {
          // Closing evidence never changes settlement.
        }
      }

      function buildSpawnEvidence(failedSafe) {
        const reaping = buildReaping({ failedSafe })
        const created = state.creationError?.created
        const spawn =
          state.spawnReported || created === true
            ? "spawned"
            : state.direct === "not_created" || created === false
              ? "not_created"
              : "unknown"
        const creation =
          created === false
            ? "not_created"
            : created === true || state.spawnReported
              ? "created"
              : state.direct === "not_created"
                ? "not_created"
                : "unknown"
        return {
          schemaVersion: 1,
          direct: reaping.direct,
          spawn,
          creation,
          creationError: state.creationError?.code ?? null,
          artifacts: Object.keys(reaping.artifacts ?? {}).length === 0 ? "none" : "present",
          failedSafe: reaping.failedSafe === true,
        }
      }

      function typedResult(text) {
        const current = snapshots()
        const artifacts = [current.stdout.ref, current.stderr.ref].filter(Boolean)
        if (artifacts.length === 0 && text === undefined) return undefined
        return {
          ...(text === undefined ? {} : { summary: text }),
          ...(artifacts.length === 0 ? {} : { artifacts }),
        }
      }

      function emitTerminal(event) {
        if (state.terminal) return
        transcriptCall("setTerminal", { state: event.state, error: event.error })
        transcriptCall("freeze")
        const failedSafe = computeFailedSafe(event)
        const result = typedResult(event.state === "completed" ? event.resultSummary : undefined)
        const payload = {
          ...event,
          hostAttemptId,
          ...(result === undefined ? {} : { result }),
          ...(state.usage === undefined ? {} : { usage: state.usage }),
          reaping: buildReaping({ failedSafe }),
          spawnEvidence: buildSpawnEvidence(failedSafe),
          direct: state.direct ?? "unknown",
          failedSafe,
        }
        state.terminal = payload
        emitReaping({ failedSafe })
        onExit?.(payload)
      }

      function clearTimeoutTimer() {
        if (timeoutTimer === undefined) return
        timers.clearTimeout(timeoutTimer)
        timeoutTimer = undefined
      }

      // The task deadline is a no-output deadline, not a total wall-clock cap:
      // a child that keeps emitting Pi JSON-mode events is alive and making
      // progress, so its deadline re-arms on every streamed chunk.
      function armTaskTimeout() {
        if (taskTimeout <= 0 || state.terminal || state.intent !== undefined) return
        if (timeoutTimer !== undefined) {
          timers.clearTimeout(timeoutTimer)
          timeoutTimer = undefined
        }
        timeoutTimer = timers.setTimeout(() => {
          timeoutTimer = undefined
          if (state.terminal || state.intent === "cancel" || state.intent === "output") return
          state.intent = "timeout"
          emitTerminal({
            state: "failed",
            error: {
              code: "CHILD_TIMEOUT",
              message: `Child produced no output within ${taskTimeout} ms`,
            },
          })
          startDrain()
          requestTerminate()
        }, taskTimeout)
        timeoutTimer?.unref?.()
      }

      function noteChildActivity() {
        if (timeoutTimer === undefined) return
        armTaskTimeout()
      }

      function clearExitGraceTimer() {
        if (exitGraceTimer === undefined) return
        timers.clearTimeout(exitGraceTimer)
        exitGraceTimer = undefined
      }

      function clearTimers() {
        clearTimeoutTimer()
        clearExitGraceTimer()
        if (drainTimer !== undefined) {
          timers.clearTimeout(drainTimer)
          drainTimer = undefined
        }
        state.drainStarted = false
      }

      function startDrain() {
        // The stdio drain owns the bounded-settlement deadline. It is armed once
        // and re-armed after any accidental timer clear, but it is never owned by
        // the task/exit timers.
        if (state.drainFired || state.finalizing) return
        if (drainTimer !== undefined) return
        state.drainStarted = true
        drainTimer = timers.setTimeout(() => {
          drainTimer = undefined
          void finalizeSettlement({ bounded: true, reason: "stdio drain deadline" })
        }, drainTimeoutMs)
        drainTimer?.unref?.()
      }

      function destroyStreams() {
        for (const stream of [handle?.stdout, handle?.stderr]) {
          try {
            stream?.destroy()
          } catch {
            // Already closed.
          }
        }
      }

      function maybeSettle() {
        if (state.finalizing || state.drainFired) return
        if (state.direct === undefined) return
        if (!state.stdoutClosed || !state.stderrClosed) return
        if (streamsClean()) {
          void finalizeSettlement({ bounded: false })
        } else {
          void finalizeSettlement({
            bounded: true,
            reason: "stdio closed without a clean EOF",
          })
        }
      }

      function classify({ bounded, results }) {
        const artifactFailure = artifactErrorFrom(results)
        if (artifactFailure !== undefined) {
          return {
            state: "failed",
            error: {
              code: "ARTIFACT_FINALIZE_FAILED",
              message: artifactFailure.message ?? "Artifact finalization failed",
            },
          }
        }
        const problems = [
          ...state.problems,
          ...(results?.stdout?.problems ?? []),
          ...(results?.stderr?.problems ?? []),
        ]
        const failureCode = outputFailureCode(problems)
        if (failureCode !== undefined) {
          return {
            state: "failed",
            error: {
              code: failureCode,
              message:
                problems
                  .map((problem) => `${problem.code}: ${problem.message}`)
                  .join("; ")
                  .slice(0, 1000) || failureCode,
            },
          }
        }
        if (state.intent === "cancel" && state.cancelAdmitted) {
          return { state: "cancelled" }
        }
        if (state.supervisorError !== undefined) {
          return {
            state: "failed",
            error: {
              code: "SUPERVISOR_ERROR",
              message: state.supervisorError.message ?? "The supervisor failed",
            },
          }
        }
        // A supervisor that exited without a direct-exit report is never a
        // success, even when the child happened to print a final message.
        if (state.supervisorExit !== undefined && state.direct === "unknown") {
          return {
            state: "failed",
            error: {
              code: "SUPERVISOR_EXIT",
              message: "The per-job supervisor exited before the child outcome was known",
            },
          }
        }
        if (state.stopError) {
          return {
            state: "failed",
            error: { code: "CHILD_STOPPED", message: state.stopError },
          }
        }
        const exit = state.exit
        if (exit !== undefined && (exit.code !== 0 || exit.signal)) {
          return {
            state: "failed",
            error: {
              code: "CHILD_EXIT",
              message: `Child exited with ${
                exit.signal ? `signal ${exit.signal}` : `status ${exit.code}`
              }`,
            },
          }
        }
        if (bounded || !streamsClean()) {
          return {
            state: "failed",
            error: {
              code: "STDIO_SETTLEMENT_TIMEOUT",
              message: "stdio did not reach a clean EOF before settlement",
            },
          }
        }
        if (!results?.stdout?.parserEnded || !results?.stderr?.parserEnded) {
          return {
            state: "failed",
            error: {
              code: "STDIO_SETTLEMENT_TIMEOUT",
              message: "stdio did not reach a clean end",
            },
          }
        }
        const text = assistantText(state.lastAssistant)
        if (!text) {
          return {
            state: "failed",
            error: {
              code: "EMPTY_RESULT",
              message: "Child exited with no final assistant response",
            },
          }
        }
        return { state: "completed", resultSummary: text }
      }

      async function finalizeSettlement({ bounded, reason }) {
        if (state.finalizing) return
        state.finalizing = true
        clearTimers()
        let results
        if (bounded) {
          state.drainFired = true
          destroyStreams()
          results = {
            stdout: await stdoutParser.abort({
              code: "STDIO_SETTLEMENT_TIMEOUT",
              message: reason,
            }),
            stderr: await stderrParser.abort({
              code: "STDIO_SETTLEMENT_TIMEOUT",
              message: reason,
            }),
          }
          state.stdoutClosed = true
          state.stderrClosed = true
        } else {
          results = { stdout: await stdoutParser.end(), stderr: await stderrParser.end() }
        }
        const artifactFailure = artifactErrorFrom(results)
        state.artifactFailure ??= artifactFailure
        if (artifactFailure !== undefined) state.intent ??= "output"
        stdoutResult = results.stdout
        stderrResult = results.stderr

        const event = classify({ bounded, results })
        if (!state.terminal) emitTerminal(event)
        else emitReaping()

        const clean =
          !bounded &&
          streamsClean() &&
          state.direct === "exited" &&
          artifactFailure === undefined &&
          state.supervisorError === undefined
        if (clean) {
          try {
            const settled = await handle?.settle?.()
            // A supervisor that already reported a settled stream pair and exited
            // is equally clean; there is no live channel left to acknowledge.
            state.cleanSettle =
              settled?.status === "clean" || state.supervisorExit?.expected === true
          } catch {
            state.cleanSettle = state.supervisorExit?.expected === true
          }
        }
        if (!state.cleanSettle) handle?.disconnect?.()
        emitReaping()
        closeReaping()
      }

      async function failPreCreation(error) {
        // Discard the reservations before deciding the terminal outcome so an
        // abort/discard failure is artifact evidence, never a failed-safe spawn.
        if (!state.finalizing) {
          state.finalizing = true
          await Promise.all([
            stdoutParser.abort({ discard: true }),
            stderrParser.abort({ discard: true }),
          ])
        }
        const artifactFailure = artifactErrorFrom()
        state.artifactFailure ??= artifactFailure
        if (artifactFailure !== undefined) state.intent ??= "output"
        if (!state.terminal) {
          emitTerminal(
            artifactFailure === undefined
              ? {
                  state: "failed",
                  error: {
                    code: "SPAWN_FAILED",
                    message: error?.message ?? "The child process could not be created",
                  },
                }
              : {
                  state: "failed",
                  error: {
                    code: "ARTIFACT_FINALIZE_FAILED",
                    message: artifactFailure.message ?? "Artifact reservation abort failed",
                  },
                }
          )
        } else {
          emitReaping()
        }
        handle?.disconnect?.()
        closeReaping()
      }

      function onSpawnError(error) {
        const code = error?.code
        const created = error?.created
        state.creationError = { code, created }
        if (created === false) {
          // Only a proven pre-creation failure is direct `not_created`; no child,
          // output, or artifact was ever created.
          if (state.direct === undefined) state.direct = "not_created"
          state.stdoutClosed = true
          state.stderrClosed = true
          void failPreCreation(error)
          return
        }
        // An ambiguous post-creation failure keeps bounded output, drains, and
        // uses safe termination when the host can prove it.
        state.direct ??= "unknown"
        startDrain()
        requestTerminate()
        if (!state.terminal) {
          emitTerminal({
            state: "failed",
            error: {
              code: "SPAWN_FAILED",
              message: error?.message ?? "The child process reported an error",
            },
          })
        }
        emitReaping()
      }

      function onSupervisorError(error) {
        state.supervisorError = {
          code: error?.code ?? "SUPERVISOR_ERROR",
          message: error?.message ?? "The supervisor failed",
        }
        state.ipcFailure = "failed"
        state.direct ??= "unknown"
        if (!state.terminal) {
          emitTerminal({
            state: "failed",
            error: {
              code: "SUPERVISOR_ERROR",
              message: state.supervisorError.message,
            },
          })
        }
        startDrain()
        emitReaping()
      }

      function onSupervisorExit(info = {}) {
        state.supervisorExit = {
          code: info.code ?? null,
          signal: info.signal ?? null,
          expected: info.expected === true,
        }
        startDrain()
        if (state.direct === undefined && !state.terminal) {
          if (state.cancelAdmitted || state.intent === "cancel") {
            // The leader's group KILL also kills the leader, so its final child
            // exit report may never arrive. The direct outcome stays unknown,
            // but an already-admitted cancellation still settles cancelled.
            state.direct = "unknown"
            emitReaping()
            maybeSettle()
            return
          }
          if (state.intent === "output" || state.intent === "timeout") {
            state.direct = "unknown"
            emitReaping()
            maybeSettle()
            return
          }
          // The supervisor's exit and its final IPC messages race. Give the
          // direct-exit report one bounded turn before declaring it unknown.
          exitGraceTimer = timers.setTimeout(() => {
            exitGraceTimer = undefined
            if (state.direct === undefined && !state.terminal) {
              state.direct = "unknown"
              if (streamsClean()) {
                // Both streams already ended cleanly, so settlement can still name
                // the real failure (for example JSONL_INVALID when the child printed
                // prose instead of JSONL) and carry the captured artifacts. Only a
                // settlement that cannot finish needs the opaque fallback.
                settlementFallbackTimer = timers.setTimeout(() => {
                  settlementFallbackTimer = undefined
                  emitTerminal({
                    state: "failed",
                    error: {
                      code: "SUPERVISOR_EXIT",
                      message: "The per-job supervisor exited before the child outcome was known",
                    },
                  })
                }, drainTimeoutMs)
                settlementFallbackTimer?.unref?.()
              } else {
                emitTerminal({
                  state: "failed",
                  error: {
                    code: "SUPERVISOR_EXIT",
                    message: "The per-job supervisor exited before the child outcome was known",
                  },
                })
              }
            }
            startDrain()
            maybeSettle()
          }, 50)
          exitGraceTimer?.unref?.()
        }
        emitReaping()
      }

      try {
        handle = processSupervisor.start({
          command: invocation.command,
          args: [...invocation.prefixArgs, ...buildChildArgs({ prompt, model, thinking, session })],
          cwd,
          env: { ...childEnvironment.env, OMAGENTS_PI_ROLE: "subagent" },
          onSpawn: ({ pid }) => {
            state.spawnReported = true
            state.childPid = pid
            onSpawn?.({ pid })
            emitReaping()
          },
          onSpawnError,
          onSupervisorError,
          onDeadman: ({ reason }) => {
            state.deadman = reason
            emitReaping()
          },
          onExit: ({ code, signal }) => {
            // Only the task/exit timers stop here; an already-armed stdio drain
            // must survive a direct exit so held-descendant pipes stay bounded.
            clearTimeoutTimer()
            clearExitGraceTimer()
            state.direct = "exited"
            state.exit = { code, signal }
            startDrain()
            emitReaping()
            maybeSettle()
          },
          onStdioClose: ({ stream }) => {
            emitReaping()
          },
          onSupervisorExit,
        })
      } catch (error) {
        state.direct = "unknown"
        state.supervisorError = { code: error.code ?? "SUPERVISOR_ERROR", message: error.message }
        state.stdoutClosed = true
        state.stderrClosed = true
        if (!state.finalizing) {
          state.finalizing = true
          void Promise.all([
            stdoutParser.abort({ discard: true }),
            stderrParser.abort({ discard: true }),
          ]).finally(() => {
            emitReaping()
            closeReaping()
          })
        }
        emitTerminal({
          state: "failed",
          error: { code: "SUPERVISOR_ERROR", message: error.message },
        })
      }

      function attachStream(stream, name) {
        if (!stream) {
          if (name === "stdout") state.stdoutClosed = true
          else state.stderrClosed = true
          return
        }
        const parser = name === "stdout" ? stdoutParser : stderrParser
        stream.on("data", (chunk) => {
          noteChildActivity()
          if (name === "stderr") transcriptCall("recordStderr", chunk)
          stream.pause()
          parser
            .write(chunk)
            .then((result) => {
              if (result?.accepted === false) emitReaping()
            })
            .catch(() => {})
            .finally(() => {
              if (!stream.destroyed) stream.resume()
            })
        })
        stream.on("end", () => {
          if (name === "stdout") state.stdoutEnded = true
          else {
            state.stderrEnded = true
            transcriptCall("endStderr")
          }
        })
        stream.on("error", () => {
          if (name === "stdout") {
            state.stdoutErrored = true
            state.stdoutClosed = true
          } else {
            state.stderrErrored = true
            state.stderrClosed = true
          }
          emitReaping()
          maybeSettle()
        })
        stream.on("close", () => {
          if (name === "stdout") state.stdoutClosed = true
          else state.stderrClosed = true
          emitReaping()
          maybeSettle()
        })
      }

      attachStream(handle?.stdout, "stdout")
      attachStream(handle?.stderr, "stderr")

      armTaskTimeout()

      function cancel() {
        if (state.terminal) return Promise.resolve({ status: "terminal" })
        if (handle?.cancellationSupported === false) {
          return Promise.resolve({ status: "unsupported" })
        }
        if (cancelPromise) return cancelPromise
        state.cancelRequested = true
        cancelPromise = Promise.resolve(handle?.cancel?.()).then((result) => {
          if (result?.status === "accepted") {
            state.cancelAdmitted = true
            // Only an admitted cancellation that did not follow an authoritative
            // timeout or output failure may settle cancelled.
            if (!state.terminal && state.intent === undefined) {
              state.intent = "cancel"
              if (timeoutTimer !== undefined) {
                timers.clearTimeout(timeoutTimer)
                timeoutTimer = undefined
              }
            }
            emitReaping()
            return result
          }
          if (!state.terminal) {
            state.ipcFailure = result?.reason ?? "command-failed"
            emitTerminal({
              state: "failed",
              error: {
                code: "SUPERVISOR_IPC_FAILED",
                message: "The supervisor did not acknowledge cancellation",
              },
            })
            startDrain()
            handle?.disconnect?.()
          }
          emitReaping()
          return result
        })
        return cancelPromise
      }

      return {
        get pid() {
          return state.childPid
        },
        cancellationSupported: handle?.cancellationSupported !== false,
        cancel,
        settle: async () => {
          try {
            return await handle?.settle?.()
          } catch {
            return { status: "failed" }
          }
        },
        dispose: () => {
          handle?.dispose?.()
          return { stdout: stdoutParser.snapshot(), stderr: stderrParser.snapshot() }
        },
      }
    },
  }
}
