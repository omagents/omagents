import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import * as core from "@omagents/core"

import { createBoundedJsonlParser } from "../src/jsonl.js"
import {
  buildChildArgs,
  createChildRunner,
  DEFAULT_TASK_TIMEOUT_MS,
  resolvePiInvocation,
  resolveTaskTimeout,
} from "../src/runner.js"
import { createFakeSupervisor } from "./fixtures/fake-supervisor.js"
import { removePiTempProfile } from "./remove-temp-profile.js"

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-pi-child.mjs", import.meta.url))
const ROOT = path.resolve(import.meta.dirname, "..", "..", "..")
const DEEP_RESEARCH = path.join(
  ROOT,
  "packages",
  "core",
  "skills",
  "deep-research",
  "scripts",
  "deep_research.py"
)

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex")
}

function artifactRef(kind, { complete = true, sourceBytes = 0, storedBytes = 0 } = {}) {
  return {
    schemaVersion: 1,
    id: sha256(`artifact-id:${kind}`),
    mediaType: "text/plain",
    sha256: sha256(`artifact-bytes:${kind}`),
    sourceBytes,
    storedBytes,
    complete,
  }
}

/**
 * Minimal artifact-store stand-in: records every writer, its binding-scoped
 * import key, and the bytes it received. Injected start/finalize failures drive
 * the runner's bounded artifact-failure paths.
 */
function createFakeArtifacts({
  finalizeError,
  finalizeErrorOnce = 0,
  startError,
  abortError,
} = {}) {
  const writers = []
  let remainingFinalizeFailures = finalizeErrorOnce
  return {
    writers,
    createArtifactWriter(owner, importKey, { mediaType } = {}) {
      const state = {
        owner,
        importKey,
        mediaType,
        chunks: [],
        started: false,
        finalized: undefined,
        aborted: false,
        phase: "idle",
      }
      writers.push(state)
      const id = sha256(JSON.stringify(importKey))
      const api = {
        get artifactId() {
          return id
        },
        get phase() {
          return state.phase
        },
        async start() {
          if (startError) throw startError
          state.started = true
          state.phase = "reserved"
          return api
        },
        async write(chunk) {
          state.chunks.push(Buffer.from(typeof chunk === "string" ? Buffer.from(chunk) : chunk))
        },
        async finalize({ complete = true, sourceBytes } = {}) {
          if (finalizeError) throw finalizeError
          if (remainingFinalizeFailures > 0) {
            remainingFinalizeFailures -= 1
            state.phase = "failed"
            throw new Error("fsync failed")
          }
          state.finalized = { complete, sourceBytes }
          state.phase = "settled"
          const storedBytes = state.chunks.reduce((total, chunk) => total + chunk.length, 0)
          return {
            schemaVersion: 1,
            id,
            mediaType,
            sha256: sha256(`${id}:bytes`),
            sourceBytes: sourceBytes === undefined ? storedBytes : sourceBytes,
            storedBytes,
            complete,
          }
        },
        async abort() {
          if (abortError) {
            state.phase = "failed"
            throw abortError
          }
          state.aborted = true
          state.phase = "aborted"
          return { state: "aborted" }
        },
      }
      return api
    },
  }
}

function startRunner({
  supervisor,
  artifacts,
  owner,
  jobId = "job-1",
  hostAttemptId = "attempt-1",
  drainTimeoutMs = 120,
  taskTimeoutMs = 0,
  limits,
  session,
  onReapingClosed,
} = {}) {
  const exits = []
  const reapings = []
  const events = []
  const runner = createChildRunner({
    supervisor,
    env: {},
    execPath: "/usr/bin/node",
    scriptPath: "/tmp/pi.js",
    drainTimeoutMs,
    taskTimeoutMs,
    limits,
    timers: globalThis,
  })
  const handle = runner.start({
    jobId,
    hostAttemptId,
    description: "fixture",
    prompt: "do the thing",
    cwd: process.cwd(),
    artifacts,
    owner:
      owner ??
      (artifacts
        ? { kind: "job", host: "pi", profileId: "p", parentSessionId: "s", jobId }
        : undefined),
    onEvent: (event) => events.push(event),
    onExit: (event) => exits.push(event),
    onReaping: (reaping) => reapings.push(reaping),
    onReapingClosed,
    session,
  })
  return { runner, handle, exits, reapings, events, entry: supervisor.starts.at(-1) }
}

const OK_RECORDS = [
  { type: "session", version: 3, id: "fixture", cwd: "." },
  {
    type: "message_end",
    message: { role: "user", content: "do the thing", timestamp: 1 },
  },
  {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "fixture result" }],
      stopReason: "stop",
      usage: { input: 1, output: 1, totalTokens: 2 },
    },
  },
  { type: "agent_settled", aborted: false },
]

function jsonl(records) {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`
}

async function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function runToExit({
  supervisor,
  artifacts,
  records = OK_RECORDS,
  exit = { code: 0, signal: null },
  mode = "clean",
  ...options
} = {}) {
  const running = startRunner({ supervisor, artifacts, ...options })
  running.entry.spawn()
  if (records) running.entry.writeStdout(jsonl(records))
  running.entry.exit(exit.code, exit.signal)
  if (mode === "clean") running.entry.close()
  else if (mode === "destroy") running.entry.destroy()
  else if (mode === "hold") {
    /* descendant holds the pipes open */
  }
  await waitFor(() => running.exits.length === 1, 5000)
  return running
}

/* ------------------------------------------------------------------ parser */

test("the bounded parser accepts split UTF-8, CRLF, and a final line without a newline", async () => {
  const records = []
  const problems = []
  const parser = createBoundedJsonlParser({
    mode: "jsonl",
    onRecord: (record) => records.push(record),
    onProblem: (problem) => problems.push(problem),
  })
  const bytes = Buffer.from('{"a":"é"}\r\n{"b":2}\n{"c":3}', "utf8")
  const split = bytes.indexOf(0xc3) + 1

  await parser.write(bytes.subarray(0, split))
  await parser.write(bytes.subarray(split))
  const result = await parser.end()

  assert.deepEqual(records, [{ a: "é" }, { b: 2 }, { c: 3 }])
  assert.deepEqual(problems, [])
  assert.equal(result.ok, true)
  assert.equal(result.parserEnded, true)
  assert.equal(result.bytes, bytes.length)
})

test("the default parser accepts a multi-megabyte aggregate event line", async () => {
  const records = []
  const problems = []
  const parser = createBoundedJsonlParser({
    mode: "jsonl",
    onRecord: (record) => records.push(record),
    onProblem: (problem) => problems.push(problem),
  })
  const large = {
    type: "agent_end",
    messages: [{ role: "assistant", text: "x".repeat(2 * 1024 * 1024) }],
  }
  await parser.write(`${JSON.stringify(large)}\n`)
  const result = await parser.end()

  assert.deepEqual(problems, [])
  assert.equal(records.length, 1)
  assert.equal(records[0].type, "agent_end")
  assert.equal(result.ok, true)
})

test("the bounded parser flags invalid UTF-8, malformed JSONL, and overlong lines", async () => {
  const utf8Problems = []
  const utf8 = createBoundedJsonlParser({
    mode: "jsonl",
    onProblem: (problem) => utf8Problems.push(problem),
  })
  await utf8.write(Buffer.from([0x7b, 0xff, 0x7d, 0x0a]))
  const utf8Result = await utf8.end()
  assert.deepEqual(
    utf8Problems.map((problem) => problem.code),
    ["JSONL_UTF8_INVALID"]
  )
  assert.equal(utf8Result.ok, false)

  const malformedProblems = []
  const malformed = createBoundedJsonlParser({
    mode: "jsonl",
    onProblem: (problem) => malformedProblems.push(problem),
  })
  await malformed.write('{"type":"not-json"\n')
  const malformedResult = await malformed.end()
  assert.deepEqual(
    malformedProblems.map((problem) => problem.code),
    ["JSONL_MALFORMED"]
  )
  assert.equal(malformedResult.ok, false)

  const lineProblems = []
  const overlong = createBoundedJsonlParser({
    mode: "jsonl",
    maxLineBytes: 16,
    onProblem: (problem) => lineProblems.push(problem),
  })
  await overlong.write(`${JSON.stringify({ type: "x".repeat(20) })}\n`)
  const lineResult = await overlong.end()
  assert.deepEqual(
    lineProblems.map((problem) => problem.code),
    ["JSONL_LINE_TOO_LONG"]
  )
  assert.equal(lineResult.ok, false)
})

test("the bounded parser truncates at its byte bound, requests termination, and rejects late bytes", async () => {
  const problems = []
  let overflows = 0
  const writer = {
    writes: [],
    async write(chunk) {
      this.writes.push(Buffer.from(chunk).length)
    },
    async finalize({ complete, sourceBytes } = {}) {
      return artifactRef("stdout", { complete, sourceBytes, storedBytes: 8 })
    },
  }
  const parser = createBoundedJsonlParser({
    mode: "text",
    maxBytes: 8,
    writer,
    onProblem: (problem) => problems.push(problem),
    onOverflow: () => {
      overflows += 1
    },
  })

  const accepted = await parser.write("0123456789")
  assert.equal(accepted.accepted, true)
  const result = await parser.end()
  const late = await parser.write("late")

  assert.equal(overflows, 1)
  assert.equal(problems[0].code, "STDIO_OVERFLOW")
  assert.equal(result.complete, false)
  assert.equal(result.sourceBytes, null)
  assert.equal(result.ref.complete, false)
  assert.equal(late.accepted, false)
  assert.ok(parser.snapshot().lateBytes > 0)
})

test("the bounded parser aborts into an incomplete artifact with no proven EOF", async () => {
  const finals = []
  const writer = {
    async write() {},
    async finalize(options) {
      finals.push(options)
      return artifactRef("stdout", { complete: false, sourceBytes: null })
    },
  }
  const parser = createBoundedJsonlParser({ mode: "jsonl", writer })
  await parser.write('{"progress":1}\n')
  const result = await parser.abort({ code: "STDIO_SETTLEMENT_TIMEOUT", message: "drain deadline" })

  assert.deepEqual(finals, [{ complete: false, sourceBytes: null }])
  assert.equal(result.parserEnded, false)
  assert.equal(result.complete, false)
  assert.equal(result.sourceBytes, null)
  assert.equal(parser.snapshot().state, "aborted")
})

test("the parser surfaces artifact write and finalize failures without inventing a ref", async () => {
  const problems = []
  const parser = createBoundedJsonlParser({
    mode: "jsonl",
    writer: {
      async write() {
        throw new Error("disk full")
      },
      async finalize() {
        throw new Error("must not finalize a failed writer")
      },
    },
    onProblem: (problem) => problems.push(problem),
  })
  await parser.write("{}\n")
  const result = await parser.end()

  assert.ok(problems.some((problem) => problem.code === "ARTIFACT_WRITE_FAILED"))
  assert.equal(result.ref, undefined)
  assert.ok(result.artifactError)

  const finalizeProblems = []
  const finalizing = createBoundedJsonlParser({
    mode: "jsonl",
    writer: {
      async write() {},
      async finalize() {
        throw new Error("fsync failed")
      },
    },
    onProblem: (problem) => finalizeProblems.push(problem),
  })
  await finalizing.write("{}\n")
  const finalized = await finalizing.end()
  assert.ok(finalizeProblems.some((problem) => problem.code === "ARTIFACT_FINALIZE_FAILED"))
  assert.equal(finalized.ref, undefined)
})

/* ------------------------------------------------------------------ runner */

test("a valid child settles completed only after clean EOF, parser.end, and artifacts", async () => {
  const supervisor = createFakeSupervisor()
  const artifacts = createFakeArtifacts()
  const running = startRunner({ supervisor, artifacts })
  running.entry.spawn()
  running.entry.writeStdout(jsonl(OK_RECORDS))
  running.entry.exit(0)
  running.entry.close()
  await waitFor(() => running.exits.length === 1)

  assert.equal(running.exits[0].state, "completed")
  assert.equal(running.exits[0].resultSummary, "fixture result")
  assert.equal(running.exits[0].result.artifacts.length, 2)
  assert.deepEqual(
    artifacts.writers.map((writer) => writer.importKey),
    [
      { jobId: "job-1", hostAttemptId: "attempt-1", artifactKind: "stdout" },
      { jobId: "job-1", hostAttemptId: "attempt-1", artifactKind: "stderr" },
    ]
  )
  assert.equal(running.exits[0].reaping.direct, "exited")
  assert.equal(running.exits[0].reaping.stdout, "clean")
  assert.equal(running.exits[0].reaping.stderr, "clean")
  assert.equal(running.exits[0].reaping.parserEnded, true)
  assert.equal(running.exits[0].reaping.failedSafe, false)
  assert.equal(running.entry.disconnected, false, "clean settlement uses the clean disconnect")
  assert.equal(running.entry.settled, 1)
})

test("late output after a terminal outcome only updates evidence", async () => {
  const supervisor = createFakeSupervisor()
  const running = await runToExit({ supervisor })
  assert.equal(running.exits[0].state, "completed")
  const before = running.reapings.at(-1)

  running.entry.stdout.emit("data", Buffer.from('{"late":true}\n'))
  await waitFor(() => (running.reapings.at(-1)?.lateBytes ?? 0) > 0)

  assert.equal(running.exits.length, 1)
  assert.equal(running.exits[0].state, "completed")
  assert.ok(running.reapings.at(-1).lateBytes >= (before.lateBytes ?? 0) + 1)
})

test("a close without EOF is never completed and follows bounded abort", async () => {
  const supervisor = createFakeSupervisor()
  const artifacts = createFakeArtifacts()
  const running = startRunner({ supervisor, artifacts, drainTimeoutMs: 5000 })
  running.entry.spawn()
  running.entry.writeStdout(jsonl(OK_RECORDS))
  running.entry.exit(0)
  // Close the streams without ever proving EOF (`end`).
  running.entry.destroy()
  await waitFor(() => running.exits.length === 1)

  assert.equal(running.exits[0].state, "failed")
  assert.equal(running.exits[0].error.code, "STDIO_SETTLEMENT_TIMEOUT")
  assert.equal(running.exits[0].reaping.stdout, "timeout")
  assert.equal(running.exits[0].reaping.parserEnded, false)
  assert.ok(
    running.exits[0].result.artifacts.every((ref) => ref.complete === false),
    "unclean close keeps incomplete artifacts"
  )
  assert.equal(running.entry.disconnected, true)
  assert.equal(running.entry.settled, 0, "no clean disconnect is claimed")
})

test("a stream error before close is bounded and never completed", async () => {
  const supervisor = createFakeSupervisor()
  const running = startRunner({ supervisor })
  running.entry.spawn()
  running.entry.writeStdout(jsonl(OK_RECORDS))
  running.entry.stdout.emit("error", new Error("pipe exploded"))
  running.entry.stdout.destroy()
  running.entry.stderr.end()
  running.entry.exit(0)
  await waitFor(() => running.exits.length === 1)

  assert.equal(running.exits[0].state, "failed")
  assert.equal(running.exits[0].error.code, "STDIO_SETTLEMENT_TIMEOUT")
  assert.equal(running.exits[0].reaping.stdout, "unknown")
})

test("an unterminated final record is invalid JSONL, never completed", async () => {
  const supervisor = createFakeSupervisor()
  const running = startRunner({ supervisor })
  running.entry.spawn()
  running.entry.writeStdout('{"type":"message_end","message":{')
  running.entry.exit(0)
  running.entry.close()
  await waitFor(() => running.exits.length === 1)

  assert.equal(running.exits[0].state, "failed")
  assert.equal(running.exits[0].error.code, "JSONL_INVALID")
})

test("ENOENT pre-creation is not_created failed-safe; a post-spawn error is bounded and unknown", async () => {
  const first = createFakeSupervisor()
  const failedSafe = startRunner({ supervisor: first })
  failedSafe.entry.spawnError({ code: "ENOENT", message: "no such command", created: false })
  await waitFor(() => failedSafe.exits.length === 1)
  await waitFor(() => failedSafe.entry.disconnected === true)

  assert.equal(failedSafe.exits[0].state, "failed")
  assert.equal(failedSafe.exits[0].error.code, "SPAWN_FAILED")
  assert.equal(failedSafe.exits[0].reaping.direct, "not_created")
  assert.equal(failedSafe.exits[0].reaping.failedSafe, true)
  assert.equal(failedSafe.exits[0].result, undefined)

  const second = createFakeSupervisor()
  const artifacts = createFakeArtifacts()
  const ambiguous = startRunner({ supervisor: second, artifacts, drainTimeoutMs: 40 })
  ambiguous.entry.spawn()
  ambiguous.entry.writeStdout(jsonl(OK_RECORDS))
  ambiguous.entry.spawnError({ code: "EIO", message: "spawn event raced", created: true })
  await waitFor(() => ambiguous.exits.length === 1)

  assert.equal(ambiguous.exits[0].state, "failed")
  assert.equal(ambiguous.exits[0].error.code, "SPAWN_FAILED")
  assert.equal(ambiguous.exits[0].reaping.direct, "unknown")
  assert.equal(ambiguous.exits[0].reaping.failedSafe, false)
  // Ambiguous post-creation failure must terminate and eventually drop IPC.
  assert.equal(ambiguous.entry.cancelCalls.length, 1)
  await waitFor(() => ambiguous.entry.disconnected === true, 3000)
  assert.ok(
    artifacts.writers.every((writer) => writer.phase === "settled"),
    "retained bounded output is finalized incompletely instead of discarded"
  )
  assert.ok(
    artifacts.writers.every((writer) => writer.finalized?.complete === false),
    "no clean EOF is claimed for a post-creation failure"
  )
})

test("EACCES pre-creation is not_created but never failed-safe", async () => {
  const supervisor = createFakeSupervisor()
  const running = startRunner({ supervisor })
  running.entry.spawnError({ code: "EACCES", message: "permission denied", created: false })
  await waitFor(() => running.exits.length === 1)

  assert.equal(running.exits[0].state, "failed")
  assert.equal(running.exits[0].reaping.direct, "not_created")
  assert.equal(running.exits[0].reaping.failedSafe, false)
})

test("ENOENT plus an artifact reservation failure is never failed-safe", async () => {
  const supervisor = createFakeSupervisor()
  const artifacts = createFakeArtifacts({ startError: new Error("quota exceeded") })
  const running = startRunner({ supervisor, artifacts })
  running.entry.spawnError({ code: "ENOENT", message: "no such command", created: false })
  await waitFor(() => running.exits.length === 1)

  assert.equal(running.exits[0].state, "failed")
  assert.equal(running.exits[0].error.code, "ARTIFACT_FINALIZE_FAILED")
  assert.equal(running.exits[0].reaping.failedSafe, false)
  await waitFor(() => running.reapings.at(-1)?.failedSafe === false)
  assert.equal(running.reapings.at(-1).failedSafe, false)
})

test("timeout records failed first; a later cancel never changes the terminal state", async () => {
  const supervisor = createFakeSupervisor()
  const running = startRunner({ supervisor, taskTimeoutMs: 30, drainTimeoutMs: 200 })
  running.entry.spawn()
  await waitFor(() => running.exits.length === 1, 2000)

  assert.equal(running.exits[0].state, "failed")
  assert.equal(running.exits[0].error.code, "CHILD_TIMEOUT")
  const after = await running.handle.cancel()
  assert.equal(after.status, "terminal")
  assert.equal(running.exits.length, 1)
  assert.equal(running.entry.cancelCalls.length, 1, "timeout sent exactly one terminate command")

  running.entry.exit(null, "SIGKILL")
  running.entry.close()
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(running.exits.length, 1)
  assert.equal(running.exits[0].state, "failed")
})

test("streamed output re-arms the task deadline so a long active child completes", async () => {
  const supervisor = createFakeSupervisor()
  const running = startRunner({ supervisor, taskTimeoutMs: 40, drainTimeoutMs: 200 })
  running.entry.spawn()
  const activity = `${JSON.stringify({ type: "message_update" })}\n`
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(running.exits.length, 0, "active output must not hit the deadline")
    running.entry.writeStdout(activity)
  }
  running.entry.writeStdout(jsonl(OK_RECORDS))
  running.entry.exit(0)
  running.entry.close()
  await waitFor(() => running.exits.length === 1)

  assert.equal(running.exits[0].state, "completed")
  assert.equal(running.exits[0].result.summary, "fixture result")
})

test("a timeout followed by late ENOENT evidence keeps the failure and backfills direct evidence", async () => {
  const supervisor = createFakeSupervisor()
  const running = startRunner({ supervisor, taskTimeoutMs: 30, drainTimeoutMs: 200 })
  running.entry.spawn()
  await waitFor(() => running.exits.length === 1, 2000)
  running.entry.spawnError({ code: "ENOENT", message: "late no such command", created: false })

  assert.equal(running.exits[0].state, "failed")
  assert.equal(running.exits[0].error.code, "CHILD_TIMEOUT")
  await waitFor(() => running.reapings.at(-1)?.direct === "not_created")
  assert.equal(running.reapings.at(-1).failedSafe, false)
})

test("an admitted cancel before the deadline settles cancelled and never becomes failed", async () => {
  const supervisor = createFakeSupervisor()
  const running = startRunner({ supervisor, taskTimeoutMs: 80, drainTimeoutMs: 500 })
  running.entry.spawn()

  const result = await running.handle.cancel()
  assert.equal(result.status, "accepted")
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(running.exits.length, 0, "the accepted cancel clears the task deadline")

  running.entry.exit(0, "SIGTERM")
  running.entry.close()
  await waitFor(() => running.exits.length === 1)

  assert.equal(running.exits[0].state, "cancelled")
  assert.equal(running.exits[0].reaping.direct, "exited")
  assert.equal(running.entry.cancelCalls.length, 1)
})

test("an admitted cancel never masks malformed JSONL, invalid UTF-8, or overflow", async () => {
  const cases = [
    {
      name: "malformed",
      write: (entry) => entry.writeStdout('{"type":"session"}\nnot-json\n'),
      code: "JSONL_INVALID",
    },
    {
      name: "utf8",
      write: (entry) => entry.stdout.write(Buffer.from([0x7b, 0xff, 0x7d, 0x0a])),
      code: "JSONL_UTF8_INVALID",
    },
    {
      name: "line",
      write: (entry) => entry.writeStdout(`${JSON.stringify({ type: "x".repeat(64) })}\n`),
      limits: { maxLineBytes: 16 },
      code: "JSONL_LINE_TOO_LONG",
    },
    {
      name: "bytes",
      write: (entry) => entry.writeStdout("x".repeat(200)),
      limits: { maxBytes: 32 },
      code: "STDIO_OVERFLOW",
    },
  ]

  for (const entryCase of cases) {
    const supervisor = createFakeSupervisor()
    const running = startRunner({ supervisor, limits: entryCase.limits })
    running.entry.spawn()
    await running.handle.cancel()
    entryCase.write(running.entry)
    running.entry.exit(0, "SIGTERM")
    running.entry.close()
    await waitFor(() => running.exits.length === 1)

    assert.equal(running.exits[0].state, "failed", entryCase.name)
    assert.equal(running.exits[0].error.code, entryCase.code, entryCase.name)
    assert.equal(running.exits[0].reaping.failedSafe, false, entryCase.name)
  }
})

test("an admitted cancel never masks an artifact finalize failure", async () => {
  const supervisor = createFakeSupervisor()
  const artifacts = createFakeArtifacts({ finalizeError: new Error("fsync failed") })
  const running = startRunner({ supervisor, artifacts })
  running.entry.spawn()
  await running.handle.cancel()
  running.entry.writeStdout(jsonl(OK_RECORDS))
  running.entry.exit(0, "SIGTERM")
  running.entry.close()
  await waitFor(() => running.exits.length === 1)

  assert.equal(running.exits[0].state, "failed")
  assert.equal(running.exits[0].error.code, "ARTIFACT_FINALIZE_FAILED")
  assert.equal(running.exits[0].reaping.failedSafe, false)
})

test("an unacknowledged cancel settles failed with SUPERVISOR_IPC_FAILED and closes IPC", async () => {
  const supervisor = createFakeSupervisor()
  const running = startRunner({ supervisor })
  running.entry.spawn()
  running.entry.cancelResult = { status: "failed", reason: "ipc-timeout" }

  const result = await running.handle.cancel()
  assert.equal(result.status, "failed")
  await waitFor(() => running.exits.length === 1)

  assert.equal(running.exits[0].state, "failed")
  assert.equal(running.exits[0].error.code, "SUPERVISOR_IPC_FAILED")
  assert.equal(running.exits[0].reaping.direct, "unknown")
  assert.equal(running.entry.disconnected, true)
})

test("a supervisor error settles failed and follows bounded cleanup", async () => {
  const supervisor = createFakeSupervisor()
  const running = startRunner({ supervisor, drainTimeoutMs: 40 })
  running.entry.spawn()
  running.entry.supervisorError({ code: "ENOENT", message: "supervisor vanished" })
  await waitFor(() => running.exits.length === 1)
  await waitFor(() => running.entry.disconnected === true)

  assert.equal(running.exits[0].state, "failed")
  assert.equal(running.exits[0].error.code, "SUPERVISOR_ERROR")
  assert.equal(running.exits[0].reaping.failedSafe, false)
})

test("descendant-held pipes hit the drain deadline, abort the parser, and keep incomplete artifacts", async () => {
  const supervisor = createFakeSupervisor()
  const artifacts = createFakeArtifacts()
  const running = startRunner({ supervisor, artifacts, drainTimeoutMs: 40 })
  running.entry.spawn()
  running.entry.writeStdout(jsonl(OK_RECORDS))
  running.entry.exit(0)
  await waitFor(() => running.exits.length === 1, 3000)

  assert.equal(running.exits[0].state, "failed")
  assert.equal(running.exits[0].error.code, "STDIO_SETTLEMENT_TIMEOUT")
  assert.equal(running.exits[0].reaping.stdout, "timeout")
  assert.equal(running.exits[0].reaping.stderr, "timeout")
  assert.equal(running.exits[0].reaping.parserEnded, false)
  assert.equal(running.exits[0].reaping.descendants, "unknown")
  const refs = running.exits[0].result.artifacts
  assert.equal(refs.length, 2)
  assert.ok(refs.every((ref) => ref.complete === false && ref.sourceBytes === null))
  assert.equal(running.entry.disconnected, true, "the parent drops IPC so the leader can reap")
})

test("a drain-time finalize rejection is ARTIFACT_FINALIZE_FAILED, not a stdio timeout", async () => {
  const supervisor = createFakeSupervisor()
  const artifacts = createFakeArtifacts({ finalizeError: new Error("fsync failed") })
  const running = startRunner({ supervisor, artifacts, drainTimeoutMs: 40 })
  running.entry.spawn()
  running.entry.writeStdout(jsonl(OK_RECORDS))
  running.entry.exit(0)
  // Hold the pipes so settlement goes through the bounded abort path.
  await waitFor(() => running.exits.length === 1, 3000)

  assert.equal(running.exits[0].state, "failed")
  assert.equal(running.exits[0].error.code, "ARTIFACT_FINALIZE_FAILED")
  assert.ok(running.exits[0].reaping.problems.includes("ARTIFACT_FINALIZE_FAILED"))
})

test("an artifact reservation failure settles promptly and terminates a silent child", async () => {
  const supervisor = createFakeSupervisor()
  const artifacts = createFakeArtifacts({ startError: new Error("quota exceeded") })
  const running = startRunner({ supervisor, artifacts, taskTimeoutMs: 60000, drainTimeoutMs: 40 })
  running.entry.spawn()
  await waitFor(() => running.exits.length === 1, 2000)

  assert.equal(running.exits[0].state, "failed")
  assert.equal(running.exits[0].error.code, "ARTIFACT_FINALIZE_FAILED")
  assert.equal(running.entry.cancelCalls.length, 1)
  await waitFor(() => running.entry.disconnected === true, 3000)
})

test("an artifact finalize failure on a clean child is failed and never failed-safe", async () => {
  const supervisor = createFakeSupervisor()
  const artifacts = createFakeArtifacts({ finalizeError: new Error("fsync failed") })
  const running = startRunner({ supervisor, artifacts })
  running.entry.spawn()
  running.entry.writeStdout(jsonl(OK_RECORDS))
  running.entry.exit(0)
  running.entry.close()
  await waitFor(() => running.exits.length === 1)

  assert.equal(running.exits[0].state, "failed")
  assert.equal(running.exits[0].error.code, "ARTIFACT_FINALIZE_FAILED")
  assert.equal(running.exits[0].reaping.direct, "exited")
  assert.equal(running.exits[0].reaping.failedSafe, false)
  assert.equal(running.exits[0].result, undefined)
})

test("a successful child whose agent_end line exceeds one MiB still completes", async () => {
  const supervisor = createFakeSupervisor()
  const largeAgentEnd = {
    type: "agent_end",
    messages: [
      { role: "assistant", content: [{ type: "text", text: "y".repeat(2 * 1024 * 1024) }] },
    ],
    willRetry: false,
  }
  const running = await runToExit({
    supervisor,
    records: [OK_RECORDS[0], OK_RECORDS[1], OK_RECORDS[2], largeAgentEnd, OK_RECORDS[3]],
  })

  assert.equal(running.exits[0].state, "completed")
  assert.equal(running.exits[0].error, undefined)
  assert.equal(running.exits[0].reaping.stdout, "clean")
  assert.equal(running.exits[0].reaping.parserEnded, true)
  assert.equal(running.exits[0].result.summary, "fixture result")
})

test("malformed JSONL, invalid UTF-8, an overlong line, and output overflow all fail the run", async () => {
  const cases = [
    {
      name: "malformed",
      write: (entry) => entry.writeStdout('{"type":"session"}\nnot-json\n'),
      code: "JSONL_INVALID",
    },
    {
      name: "utf8",
      write: (entry) => entry.stdout.write(Buffer.from([0x7b, 0xff, 0x7d, 0x0a])),
      code: "JSONL_UTF8_INVALID",
    },
    {
      name: "line",
      write: (entry) => entry.writeStdout(`${JSON.stringify({ type: "x".repeat(64) })}\n`),
      limits: { maxLineBytes: 16 },
      code: "JSONL_LINE_TOO_LONG",
    },
    {
      name: "bytes",
      write: (entry) => entry.writeStdout("x".repeat(200)),
      limits: { maxBytes: 32 },
      code: "STDIO_OVERFLOW",
    },
  ]

  for (const entryCase of cases) {
    const supervisor = createFakeSupervisor()
    const running = startRunner({ supervisor, limits: entryCase.limits })
    running.entry.spawn()
    entryCase.write(running.entry)
    running.entry.exit(0)
    running.entry.close()
    await waitFor(() => running.exits.length === 1)

    assert.equal(running.exits[0].state, "failed", entryCase.name)
    assert.equal(running.exits[0].error.code, entryCase.code, entryCase.name)
    assert.equal(running.exits[0].reaping.direct, "exited", entryCase.name)
    assert.equal(running.exits[0].reaping.failedSafe, false, entryCase.name)
  }
})

test("a finalize rejection followed by a new-writer retry reuses the same deterministic id", async () => {
  const failing = createFakeArtifacts({ finalizeErrorOnce: 1 })
  const firstSupervisor = createFakeSupervisor()
  const first = startRunner({ supervisor: firstSupervisor, artifacts: failing })
  first.entry.spawn()
  first.entry.writeStdout(jsonl(OK_RECORDS))
  first.entry.exit(0)
  first.entry.close()
  await waitFor(() => first.exits.length === 1)
  assert.equal(first.exits[0].error.code, "ARTIFACT_FINALIZE_FAILED")

  const retry = createFakeArtifacts()
  const secondSupervisor = createFakeSupervisor()
  const second = startRunner({ supervisor: secondSupervisor, artifacts: retry })
  second.entry.spawn()
  second.entry.writeStdout(jsonl(OK_RECORDS))
  second.entry.exit(0)
  second.entry.close()
  await waitFor(() => second.exits.length === 1)

  assert.equal(second.exits[0].state, "completed")
  const firstIds = [
    sha256(JSON.stringify(failing.writers[0].importKey)),
    sha256(JSON.stringify(failing.writers[1].importKey)),
  ]
  const retryIds = second.exits[0].result.artifacts.map((ref) => ref.id)
  assert.deepEqual(retryIds, firstIds)
})

test("artifact identity is deterministic per job attempt and kind across reservations", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-artifacts-"))
  t.after(() => removePiTempProfile(root))
  const ownership = {
    status: "owned",
    admissionOpen: true,
    assertOwned() {},
    async verify() {},
    owner: { pid: process.pid },
  }
  const store = core.createArtifactStore({ root, ownership })
  const owner = {
    kind: "job",
    host: "pi",
    profileId: "profile-1",
    parentSessionId: "parent-1",
    jobId: "job-1",
  }
  const importKey = { jobId: "job-1", hostAttemptId: "attempt-1", artifactKind: "stdout" }

  const first = store.createArtifactWriter(owner, importKey, {
    mediaType: "application/x-ndjson",
  })
  await first.start()
  await first.write("{}\n")
  const firstRef = await first.finalize({ complete: true, sourceBytes: 3 })

  const retry = store.createArtifactWriter(owner, importKey, {
    mediaType: "application/x-ndjson",
  })
  await retry.start()
  await retry.write("{}\n")
  const retryRef = await retry.finalize({ complete: true, sourceBytes: 3 })

  const otherAttempt = store.createArtifactWriter(
    owner,
    { ...importKey, hostAttemptId: "attempt-2" },
    { mediaType: "application/x-ndjson" }
  )
  await otherAttempt.start()
  await otherAttempt.write("{}\n")
  const otherRef = await otherAttempt.finalize({ complete: true, sourceBytes: 3 })

  assert.equal(firstRef.id, retryRef.id)
  assert.notEqual(firstRef.id, otherRef.id)
  assert.equal(firstRef.id, core.artifactIdFor(owner, importKey))
  await store.close()
})

test("the task timeout defaults to one hour and non-positive values disable it", () => {
  assert.equal(DEFAULT_TASK_TIMEOUT_MS, 60 * 60 * 1000)
  assert.equal(resolveTaskTimeout(undefined), DEFAULT_TASK_TIMEOUT_MS)
  assert.equal(resolveTaskTimeout(""), DEFAULT_TASK_TIMEOUT_MS)
  assert.equal(resolveTaskTimeout("not-a-number"), DEFAULT_TASK_TIMEOUT_MS)
  assert.equal(resolveTaskTimeout("2500"), 2500)
  assert.equal(resolveTaskTimeout("0"), 0)
  assert.equal(resolveTaskTimeout("-1"), 0)
})

test("buildChildArgs passes JSON mode, model, thinking, and the prompt last", () => {
  assert.deepEqual(buildChildArgs({ prompt: "hello" }), [
    "--mode",
    "json",
    "-p",
    "--no-session",
    "--",
    "hello",
  ])
  assert.deepEqual(
    buildChildArgs({ prompt: "-not-a-flag", model: { provider: "p", id: "m" }, thinking: "high" }),
    [
      "--mode",
      "json",
      "-p",
      "--no-session",
      "--model",
      "p/m",
      "--thinking",
      "high",
      "--",
      "-not-a-flag",
    ]
  )
  assert.deepEqual(buildChildArgs({ prompt: "x", model: "p/m:low" }).slice(4, 6), [
    "--model",
    "p/m:low",
  ])
})

test("an explicit-provider research prompt reaches the Pi runner byte-for-byte", (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-research-runner-"))
  t.after(() => removePiTempProfile(project))
  const workspace = path.join(project, "topic")
  const python =
    process.env.OMAGENTS_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3")
  const result = spawnSync(
    python,
    [
      DEEP_RESEARCH,
      "run-all",
      "--query",
      "Stable protocol architecture",
      "--workspace",
      workspace,
      "--skip-pre-research",
      "--mode",
      "quick",
    ],
    {
      cwd: project,
      encoding: "utf8",
      env: { ...process.env, OMAGENTS_SEARCH_PROVIDER: "exa", PYTHONIOENCODING: "utf8" },
    }
  )
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const output = result.stdout.replaceAll("\r\n", "\n")
  const actionAt = output.lastIndexOf('{\n  "action"')
  assert.ok(actionAt >= 0, result.stdout)
  const dispatch = JSON.parse(output.slice(actionAt))
  const prompt = dispatch.prompts.pi
  assert.match(prompt, /mcp__websearch__web_search_exa/)
  assert.match(prompt, /mcp__websearch__web_fetch_exa/)
  assert.doesNotMatch(prompt, /automatic fallback|Proxy owns|Keenable → You\.com/)

  const args = buildChildArgs({ prompt })
  assert.equal(args.at(-1), prompt)
  assert.equal(args.filter((value) => value === prompt).length, 1)
})

test("resolvePiInvocation prefers a real script and rejects Bun virtual paths", () => {
  assert.deepEqual(
    resolvePiInvocation({
      execPath: "/usr/bin/node",
      scriptPath: "/tmp/pi.js",
      exists: () => true,
    }),
    { command: "/usr/bin/node", prefixArgs: ["/tmp/pi.js"] }
  )
  assert.deepEqual(
    resolvePiInvocation({
      execPath: "/usr/bin/bun",
      scriptPath: "/$bunfs/root/pi.js",
      exists: () => true,
    }),
    { command: "pi", prefixArgs: [] }
  )
  assert.deepEqual(
    resolvePiInvocation({ execPath: "/usr/bin/node", scriptPath: undefined, exists: () => false }),
    { command: "pi", prefixArgs: [] }
  )
})

test("a timeout followed by a direct exit still reaches bounded abort with held pipes", async () => {
  const supervisor = createFakeSupervisor()
  const artifacts = createFakeArtifacts()
  const running = startRunner({ supervisor, artifacts, taskTimeoutMs: 30, drainTimeoutMs: 60 })
  running.entry.spawn()
  await waitFor(() => running.exits.length === 1, 2000)
  assert.equal(running.exits[0].error.code, "CHILD_TIMEOUT")

  // Direct exit arrives after the drain deadline was armed; descendants keep the
  // pipes open.
  running.entry.exit(0)
  await waitFor(() => running.entry.disconnected === true, 3000)

  const reaping = running.reapings.at(-1)
  assert.equal(reaping.stdout, "timeout")
  assert.equal(reaping.parserEnded, false)
  assert.ok(
    artifacts.writers.every(
      (writer) => writer.phase === "settled" && writer.finalized?.complete === false
    ),
    "the drain aborts the parsers into incomplete artifacts"
  )
  assert.equal(running.exits.length, 1, "no second terminal outcome")
})

test("a post-spawn error followed by a direct exit still drains held pipes", async () => {
  const supervisor = createFakeSupervisor()
  const artifacts = createFakeArtifacts()
  const running = startRunner({ supervisor, artifacts, drainTimeoutMs: 60 })
  running.entry.spawn()
  running.entry.writeStdout(jsonl(OK_RECORDS))
  running.entry.spawnError({ code: "EIO", message: "post-spawn", created: true })
  await waitFor(() => running.exits.length === 1)
  assert.equal(running.exits[0].state, "failed")

  running.entry.exit(0)
  await waitFor(() => running.entry.disconnected === true, 3000)
  assert.equal(running.reapings.at(-1).stdout, "timeout")
  assert.ok(
    artifacts.writers.every(
      (writer) => writer.phase === "settled" && writer.finalized?.complete === false
    )
  )
})

test("an artifact failure followed by a direct exit still drains held pipes", async () => {
  const supervisor = createFakeSupervisor()
  const artifacts = createFakeArtifacts({ startError: new Error("quota exceeded") })
  const running = startRunner({ supervisor, artifacts, drainTimeoutMs: 60 })
  running.entry.spawn()
  await waitFor(() => running.exits.length === 1, 2000)
  assert.equal(running.exits[0].error.code, "ARTIFACT_FINALIZE_FAILED")

  running.entry.exit(0)
  await waitFor(() => running.entry.disconnected === true, 3000)
  assert.equal(running.exits.length, 1)
  assert.equal(running.exits[0].error.code, "ARTIFACT_FINALIZE_FAILED")
})

test("an artifact abort failure is evidence and never failed-safe", async () => {
  const supervisor = createFakeSupervisor()
  const artifacts = createFakeArtifacts({ abortError: new Error("abort failed") })
  const running = startRunner({ supervisor, artifacts })
  running.entry.spawnError({ code: "ENOENT", message: "no such command", created: false })
  await waitFor(() => running.exits.length === 1)

  assert.equal(running.exits[0].state, "failed")
  assert.equal(running.exits[0].error.code, "ARTIFACT_FINALIZE_FAILED")
  assert.equal(running.exits[0].reaping.failedSafe, false)
  await waitFor(() => running.reapings.at(-1)?.failedSafe === false)
  assert.ok(
    running.reapings.at(-1).problems.includes("ARTIFACT_DISCARD_FAILED"),
    running.reapings.at(-1).problems.join(",")
  )
})

test("real deadman reasons are recorded separately from supervisor errors", async () => {
  const supervisor = createFakeSupervisor()
  const running = startRunner({ supervisor })
  running.entry.spawn()

  running.entry.deadman("heartbeat-timeout")
  await waitFor(() => running.reapings.at(-1)?.supervisor?.deadman === "heartbeat-timeout")
  assert.equal(running.reapings.at(-1).supervisor.error, undefined)

  running.entry.supervisorError({ code: "EPIPE", message: "channel lost" })
  await waitFor(() => running.reapings.at(-1)?.supervisor?.error?.code === "EPIPE")
  assert.equal(running.reapings.at(-1).supervisor.deadman, "heartbeat-timeout")
  assert.equal(running.exits[0].error.code, "SUPERVISOR_ERROR")
})

test("the real per-job supervisor settles a valid child and a cancelled hang", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX group supervisor behavior")
    return
  }
  const env = { ...process.env, OMAGENTS_PI_FIXTURE_MODE: "ok" }
  const exits = []
  const runner = createChildRunner({
    env,
    execPath: process.execPath,
    scriptPath: FIXTURE,
    drainTimeoutMs: 800,
    taskTimeoutMs: 0,
    killTimeoutMs: 100,
    deadmanTimeoutMs: 500,
    heartbeatIntervalMs: 100,
  })
  const first = runner.start({
    jobId: "job-real",
    hostAttemptId: "attempt-real",
    description: "fixture",
    prompt: "go",
    cwd: process.cwd(),
    onExit: (event) => exits.push(event),
  })
  await waitFor(() => exits.length === 1, 15000)
  assert.equal(exits[0].state, "completed")
  assert.equal(exits[0].resultSummary, "fixture result")
  assert.equal(exits[0].reaping.direct, "exited")
  await first.settle?.()

  const cancelEnv = { ...process.env, OMAGENTS_PI_FIXTURE_MODE: "hang" }
  const cancelRunner = createChildRunner({
    env: cancelEnv,
    execPath: process.execPath,
    scriptPath: FIXTURE,
    drainTimeoutMs: 4000,
    taskTimeoutMs: 0,
    killTimeoutMs: 150,
    deadmanTimeoutMs: 500,
    heartbeatIntervalMs: 100,
  })
  const cancelledExits = []
  const second = cancelRunner.start({
    jobId: "job-cancel",
    hostAttemptId: "attempt-cancel",
    description: "fixture",
    prompt: "go",
    cwd: process.cwd(),
    onExit: (event) => cancelledExits.push(event),
  })
  await new Promise((resolve) => setTimeout(resolve, 150))
  const result = await second.cancel()
  assert.equal(result.status, "accepted")
  await waitFor(() => cancelledExits.length === 1, 15000)
  assert.equal(cancelledExits[0].state, "cancelled")
  assert.notEqual(cancelledExits[0].reaping.direct, "not_created")
  assert.equal(cancelledExits[0].reaping.failedSafe, false)
})

test("the spawned child environment omits unrelated secrets and loader hooks", () => {
  const supervisor = createFakeSupervisor()
  const runner = createChildRunner({
    supervisor,
    env: {
      PATH: "/bin",
      HOME: "/home/tester",
      ANTHROPIC_API_KEY: "provider-value",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      OMAGENTS_PI_FIXTURE_MODE: "ok",
      EXA_API_KEY: "search-secret-value",
      ACME_API_KEY: "acme-secret-value",
      OTHER_SERVICE_API_TOKEN: "other-token-value",
      UNRELATED_SERVICE_SECRET: "unrelated-secret-value",
      NPM_TOKEN: "npm-secret-value",
      NODE_OPTIONS: "--require /tmp/inject.cjs",
      GIT_CONFIG_GLOBAL: "/tmp/gitconfig",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: "!sh -c evil",
    },
    execPath: "/usr/bin/node",
    scriptPath: "/tmp/pi.js",
    taskTimeoutMs: 0,
    timers: globalThis,
  })
  runner.start({
    jobId: "job-env",
    hostAttemptId: "attempt-env",
    description: "fixture",
    prompt: "do the thing",
    cwd: process.cwd(),
    onEvent: () => {},
    onExit: () => {},
    onReaping: () => {},
  })

  const childEnv = supervisor.starts.at(-1).options.env
  assert.equal(childEnv.PATH, "/bin")
  assert.equal(childEnv.ANTHROPIC_API_KEY, "provider-value")
  assert.equal(childEnv.SSH_AUTH_SOCK, "/tmp/agent.sock")
  assert.equal(childEnv.OMAGENTS_PI_FIXTURE_MODE, "ok")
  assert.equal(childEnv.OMAGENTS_PI_ROLE, "subagent")
  assert.equal(childEnv.EXA_API_KEY, "search-secret-value")
  for (const name of [
    "ACME_API_KEY",
    "OTHER_SERVICE_API_TOKEN",
    "UNRELATED_SERVICE_SECRET",
    "NPM_TOKEN",
    "NODE_OPTIONS",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_VALUE_0",
  ]) {
    assert.equal(childEnv[name], undefined, name)
  }
  // The dropped-name evidence carries names only, never a value.
  const evidence = JSON.stringify(runner.environment)
  for (const secret of [
    "acme-secret-value",
    "other-token-value",
    "unrelated-secret-value",
    "npm-secret-value",
    "search-secret-value",
    "!sh -c evil",
    "/tmp/inject.cjs",
    "/tmp/gitconfig",
  ]) {
    assert.equal(evidence.includes(secret), false, `${secret} never appears`)
  }
})

test("resolvePiInvocation never re-invokes a non-script argument", () => {
  // A packaged Pi reports its own arguments in argv[1]; a bare path that is not a
  // JavaScript entry must not turn into `pi <path> --mode json ...`.
  assert.deepEqual(
    resolvePiInvocation({
      execPath: "/usr/lib/pi-coding-agent/pi",
      scriptPath: "/home/someone/notes.md",
      exists: () => true,
    }),
    { command: "pi", prefixArgs: [] }
  )
  assert.deepEqual(
    resolvePiInvocation({
      execPath: "/usr/lib/pi-coding-agent/pi",
      scriptPath: "/home/someone/deploy.drycc",
      exists: () => true,
    }),
    { command: "pi", prefixArgs: [] }
  )
})

test("a supervisor that exits after clean prose streams reports the real failure with artifacts", async () => {
  // Reproduces the packaged-Pi incident: the child printed prose instead of the
  // JSONL contract and the supervisor exited before any direct-exit report.
  const supervisor = createFakeSupervisor()
  const artifacts = createFakeArtifacts()
  const running = startRunner({ supervisor, artifacts, drainTimeoutMs: 200 })
  running.entry.spawn()
  running.entry.writeStdout("Bootstrap noted. Your message ends with a bare path.\n")
  running.entry.close()
  running.entry.options.onSupervisorExit?.({ code: 0, signal: null, expected: false })
  await waitFor(() => running.exits.length === 1)

  const exit = running.exits[0]
  assert.equal(exit.state, "failed")
  assert.equal(exit.error.code, "JSONL_INVALID")
  assert.match(exit.error.message, /JSONL_MALFORMED/)
  assert.equal(exit.reaping.supervisor.exit.code, 0)
  assert.equal(exit.reaping.direct, "unknown")
  assert.equal(exit.result?.artifacts?.length, 2)
})

test("the supervisor runtime is resolved from the parent environment, not the allowlist", () => {
  const runtimeFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "omagents-node-")), "node")
  fs.writeFileSync(runtimeFile, "#!/bin/sh\n")
  const spawned = []
  const spawn = (command, args, options) => {
    spawned.push({ command, args, options })
    return {
      pid: 4242,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      connected: true,
      on: () => {},
      once: () => {},
      kill: () => {},
      send: (_message, callback) => callback?.(),
      disconnect: () => {},
    }
  }
  createChildRunner({
    spawn,
    env: { PATH: "", OMAGENTS_NODE: runtimeFile },
    execPath: "/usr/lib/pi-coding-agent/pi",
    scriptPath: "/usr/lib/pi-coding-agent/pi",
    taskTimeoutMs: 0,
    timers: globalThis,
  }).start({
    jobId: "job-runtime",
    hostAttemptId: "attempt-runtime",
    description: "fixture",
    prompt: "do the thing",
    cwd: process.cwd(),
    onEvent: () => {},
    onExit: () => {},
    onReaping: () => {},
  })

  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].command, runtimeFile)
  assert.match(spawned[0].args[0], /process-supervisor\.js$/)
})

test("a resumed child with the wrong session header fails and closes reaping", async () => {
  const supervisor = createFakeSupervisor()
  const closed = []
  const running = startRunner({
    supervisor,
    session: {
      mode: "resume",
      sessionDir: "/tmp/s",
      sessionId: "expected",
      sessionFile: "/tmp/s/session.jsonl",
    },
    onReapingClosed: (event) => closed.push(event),
  })
  running.entry.spawn()
  running.entry.writeStdout(jsonl([{ type: "session", version: 3, id: "different", cwd: "." }]))
  await waitFor(() => running.exits.length === 1)
  assert.equal(running.exits[0].state, "failed")
  assert.equal(running.exits[0].error.code, "SESSION_ID_MISMATCH")
  await waitFor(() => closed.length === 1)
  assert.equal(closed.length, 1)
})

test("a valid persistent session settles completed and closes reaping once", async () => {
  const supervisor = createFakeSupervisor()
  const closed = []
  const running = await runToExit({
    supervisor,
    session: { mode: "fresh", sessionDir: "/tmp/s", sessionId: "fixture" },
    onReapingClosed: (event) => closed.push(event),
  })
  assert.equal(running.exits[0].state, "completed")
  assert.equal(closed.length, 1)
  assert.equal(closed[0].direct, "exited")
})

test("a synchronous supervisor start failure closes reaping instead of stranding proof", async () => {
  const starts = []
  const supervisor = {
    starts,
    capabilities: { group: true, direct: false, supported: true },
    start(options) {
      starts.push({ options })
      throw Object.assign(new Error("cannot start"), { code: "EACCES" })
    },
  }
  const closed = []
  const running = startRunner({
    supervisor,
    onReapingClosed: (event) => closed.push(event),
  })
  await waitFor(() => running.exits.length === 1)
  assert.equal(running.exits[0].state, "failed")
  await waitFor(() => closed.length === 1)
  assert.equal(closed[0].direct, "unknown")
})
