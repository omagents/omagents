import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs/promises"
import os from "node:os"
import { test } from "node:test"

import { platformPath } from "@omagents/core"

import { openSessionBoard } from "../src/session-board.js"

const path = platformPath(process.platform)
const MAX_READ_BYTES = 64 * 1024

async function fixture(t, parentSessionId = "parent-session") {
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "omagents-session-board-"))
  let now = 1_735_260_000_000
  const boards = []
  t.after(async () => {
    for (const board of boards.reverse()) await board.close()
    await fs.rm(configDir, { recursive: true, force: true })
  })
  return {
    configDir,
    parentSessionId,
    sessionDir: path.join(configDir, "omagents", "sessions", parentSessionId),
    async open(options = {}) {
      const board = await openSessionBoard({
        configDir,
        parentSessionId,
        clock: () => ++now,
        ...options,
      })
      boards.push(board)
      return board
    },
  }
}

async function deadPid() {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  await once(child, "exit")
  return child.pid
}

function boardLines(file) {
  return fs.readFile(file, "utf8").then((text) =>
    text
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        assert.equal(JSON.stringify(JSON.parse(line)), line)
        return JSON.parse(line)
      })
  )
}

test("open creates an empty private session store and rejects unsafe scope IDs", async (t) => {
  const f = await fixture(t)
  const board = await f.open()
  assert.equal(board.readOnly, false)
  assert.deepEqual(board.list(), [])
  assert.deepEqual(board.listPendingOutcomes(), [])
  assert.equal(board.get("missing"), undefined)

  for (const directory of [f.sessionDir, "subagents", "transcripts"]) {
    const target = directory === f.sessionDir ? directory : path.join(f.sessionDir, directory)
    const stat = await fs.stat(target)
    assert.equal(stat.isDirectory(), true)
    if (process.platform !== "win32") assert.equal(stat.mode & 0o777, 0o700)
  }
  for (const file of ["board.jsonl", "session.lock"]) {
    const stat = await fs.stat(path.join(f.sessionDir, file))
    assert.equal(stat.isFile(), true)
    if (process.platform !== "win32") assert.equal(stat.mode & 0o777, 0o600)
  }

  await assert.rejects(
    openSessionBoard({ configDir: f.configDir, parentSessionId: "../escape" }),
    /ERR_PI_SESSION_ID/
  )
  await assert.rejects(
    openSessionBoard({ configDir: f.configDir, parentSessionId: "/absolute" }),
    /ERR_PI_SESSION_ID/
  )
})

test("events append compactly and replay metadata, outcomes, reaping, and injection", async (t) => {
  const f = await fixture(t)
  const board = await f.open()
  const observed = []
  const unsubscribe = board.subscribe((event) => observed.push(event))

  await board.recordLaunch({
    jobId: "job-1",
    rootJobId: "job-1",
    previousJobId: null,
    alias: "t1",
    childName: "worker-a",
    agent: "subagent",
    description: "Inspect /home/private/input.txt",
    resumable: true,
    ephemeral: false,
    mode: "fresh",
    prompt: "do not persist this prompt",
    message: "do not persist this message",
    env: { SECRET: "do-not-persist-this-secret" },
    cwd: "/home/private",
  })
  const launched = board.get("t1")
  assert.equal(launched.id, "job-1")
  assert.equal(launched.rootJobId, "job-1")
  assert.equal(launched.previousJobId, null)
  assert.equal(launched.childName, "worker-a")
  assert.equal(launched.executionState, "prepared")
  assert.deepEqual(board.listPendingOutcomes(), [])

  await board.recordStarted("job-1", {
    pid: process.pid,
    sessionFileName: "2026-12-27T00-00-00-000Z_job-1.jsonl",
  })
  assert.equal(board.get("job-1").executionState, "running")
  await board.requestCancellation("t1")
  assert.equal(board.get("job-1").executionState, "cancelling")
  await board.recordTerminal("job-1", {
    state: "cancelled",
    summary: "Stopped before reading /tmp/private/result.txt",
    error: { code: "CHILD_STOPPED", message: "Stopped at C:\\private\\result.txt" },
    exitCode: 1,
    writerSafe: false,
  })
  assert.equal(board.get("job-1").notificationState, "pending")
  assert.deepEqual(
    board.listPendingOutcomes().map((job) => job.id),
    ["job-1"]
  )

  await board.recordReaped("job-1", { writerSafe: true, direct: "exited" })
  assert.equal(board.get("job-1").writerSafe, true)
  assert.equal(board.get("job-1").direct, "exited")
  await board.markInjected(["t1"])
  assert.equal(board.get("job-1").notificationState, "injected")
  assert.deepEqual(board.listPendingOutcomes(), [])

  await board.recordStarted("job-1", { pid: process.pid, sessionFileName: "late.jsonl" })
  await board.recordTerminal("job-1", { state: "completed", writerSafe: true })
  assert.equal(board.get("job-1").executionState, "cancelled")
  unsubscribe()
  const observedCount = observed.length
  await board.markInjected(["job-1"])
  assert.equal(observed.length, observedCount)
  assert.equal(
    observed.every((event) => event.jobId === "job-1"),
    true
  )
  await board.close()

  const file = path.join(f.sessionDir, "board.jsonl")
  const events = await boardLines(file)
  assert.deepEqual(
    events.map((event) => event.type),
    ["launch", "started", "cancelling", "terminal", "reaped", "injected"]
  )
  assert.equal(events[0].prompt, undefined)
  assert.equal(events[0].env, undefined)
  assert.equal(events[0].cwd, undefined)
  assert.equal(events[3].transcriptFileName, "job-1.jsonl")
  const raw = await fs.readFile(file, "utf8")
  for (const forbidden of [
    "do not persist this prompt",
    "do not persist this message",
    "do-not-persist-this-secret",
    "/home/private",
    "/tmp/private",
    "C:\\private",
  ]) {
    assert.equal(raw.includes(forbidden), false)
  }

  const replayed = await f.open()
  const job = replayed.get("t1")
  assert.equal(job.previousJobId, null)
  assert.equal(job.childName, "worker-a")
  assert.equal(job.alias, "t1")
  assert.equal(job.executionState, "cancelled")
  assert.equal(job.notificationState, "injected")
  assert.equal(job.writerSafe, true)
  assert.equal(job.direct, "exited")
  assert.equal((await boardLines(file)).length, events.length)
})

test("launch rejects a job ID that collides with an existing alias", async (t) => {
  const f = await fixture(t)
  const board = await f.open()
  await board.recordLaunch({ jobId: "job-original", alias: "taken" })
  await assert.rejects(
    board.recordLaunch({ jobId: "taken", alias: "new-alias" }),
    /ERR_PI_SESSION_DUPLICATE/
  )
  assert.equal(board.get("taken").id, "job-original")
})

test("free-text and name fields cannot persist absolute physical paths", async (t) => {
  const f = await fixture(t)
  const board = await f.open()
  await board.recordLaunch({
    jobId: "job-privacy",
    alias: "/private",
    childName: "C:\\private",
    description: "Inspect /secret",
  })
  await board.close()
  const raw = await fs.readFile(path.join(f.sessionDir, "board.jsonl"), "utf8")
  assert.equal(raw.includes("/private"), false)
  assert.equal(raw.includes("C:\\private"), false)
  assert.equal(raw.includes("/secret"), false)
})

test("a torn final JSONL line is ignored with a warning and startup still reconciles", async (t) => {
  const f = await fixture(t)
  const first = await f.open()
  await first.recordLaunch({ jobId: "job-torn", rootJobId: "job-torn", alias: "torn" })
  await first.close()
  const file = path.join(f.sessionDir, "board.jsonl")
  await fs.appendFile(file, '{"v":1,"type":"started","jobId":"job-torn"')

  const reopened = await f.open()
  assert.equal(reopened.get("job-torn").executionState, "interrupted")
  assert.equal(reopened.get("job-torn").error.code, "HOST_RESTARTED")
  assert.equal(
    reopened.diagnostics.some(
      (diagnostic) =>
        diagnostic.level === "warning" && diagnostic.code === "PI_SESSION_TRAILING_LINE_IGNORED"
    ),
    true
  )
  assert.equal((await fs.readFile(file, "utf8")).endsWith("\n"), true)
})

test("startup interrupts prepared and dead-PID attempts as writer-safe", async (t) => {
  const f = await fixture(t)
  const pid = await deadPid()
  const first = await f.open()
  await first.recordLaunch({ jobId: "prepared", rootJobId: "prepared", alias: "p" })
  await first.recordLaunch({ jobId: "dead", rootJobId: "dead", alias: "d" })
  await first.recordStarted("dead", { pid, sessionFileName: "dead_root.jsonl" })
  await first.close()

  const reopened = await f.open()
  for (const id of ["prepared", "dead"]) {
    const job = reopened.get(id)
    assert.equal(job.executionState, "interrupted")
    assert.equal(job.error.code, "HOST_RESTARTED")
    assert.equal(job.writerSafe, true)
    assert.equal(job.notificationState, "pending")
  }
})

test("a live orphan is interrupted without claiming writer safety until reaped", async (t) => {
  const f = await fixture(t)
  const first = await f.open()
  await first.recordLaunch({ jobId: "orphan", rootJobId: "orphan", alias: "o" })
  await first.recordStarted("orphan", { pid: process.pid, sessionFileName: "live_root.jsonl" })
  await first.close()

  const reopened = await f.open()
  const orphan = reopened.get("orphan")
  assert.equal(orphan.executionState, "interrupted")
  assert.equal(orphan.error.code, "HOST_RESTARTED")
  assert.equal(orphan.writerSafe, false)
  await reopened.recordReaped("orphan", { writerSafe: true, direct: "exited" })
  assert.equal(reopened.get("orphan").writerSafe, true)
})

test("a second live opener is read-only and dead or unreadable locks are taken over", async (t) => {
  const f = await fixture(t)
  const owner = await f.open()
  await owner.recordLaunch({ jobId: "job-lock", rootJobId: "job-lock", alias: "locked" })
  await owner.writeTranscript("job-lock", '{"type":"observable"}\n')
  const file = path.join(f.sessionDir, "board.jsonl")
  const before = await fs.readFile(file, "utf8")

  const observer = await f.open()
  assert.equal(observer.readOnly, true)
  assert.equal(observer.get("locked").executionState, "prepared")
  assert.equal(
    observer.diagnostics.some((diagnostic) => diagnostic.code === "PI_SESSION_READ_ONLY"),
    true
  )
  await assert.rejects(observer.recordLaunch({ jobId: "forbidden" }), /ERR_PI_SESSION_READ_ONLY/)
  await assert.rejects(observer.recordStarted("job-lock", { pid: 1 }), /ERR_PI_SESSION_READ_ONLY/)
  await assert.rejects(observer.writeTranscript("job-lock", "no"), /ERR_PI_SESSION_READ_ONLY/)
  await assert.rejects(observer.markInjected(["job-lock"]), /ERR_PI_SESSION_READ_ONLY/)
  assert.equal(
    (await observer.readTranscript("job-lock")).bytes.toString("utf8"),
    '{"type":"observable"}\n'
  )
  assert.equal(await fs.readFile(file, "utf8"), before)
  await observer.close()

  const third = await f.open()
  assert.equal(third.readOnly, true, "closing an observer must not release the owner's lock")
  await third.close()
  await owner.close()

  const lock = path.join(f.sessionDir, "session.lock")
  await fs.writeFile(lock, JSON.stringify({ pid: await deadPid(), startedAt: "old" }), {
    mode: 0o600,
  })
  const deadLockOwner = await f.open()
  assert.equal(deadLockOwner.readOnly, false)
  await deadLockOwner.close()

  await fs.writeFile(lock, "not json", { mode: 0o600 })
  const unreadableLockOwner = await f.open()
  assert.equal(unreadableLockOwner.readOnly, false)
  assert.equal(unreadableLockOwner.get("job-lock").executionState, "interrupted")
})

test("transcripts use attempt filenames and page bytes with a 64 KiB ceiling", async (t) => {
  const f = await fixture(t)
  const board = await f.open()
  await board.recordLaunch({ jobId: "attempt-1", rootJobId: "root-1", alias: "a1" })
  const content = Buffer.concat([
    Buffer.alloc(MAX_READ_BYTES, "a"),
    Buffer.from('{"type":"done"}\n', "utf8"),
  ])
  await board.writeTranscript("attempt-1", content)

  const transcript = path.join(f.sessionDir, "transcripts", "attempt-1.jsonl")
  const stat = await fs.stat(transcript)
  if (process.platform !== "win32") assert.equal(stat.mode & 0o777, 0o600)

  const first = await board.readTranscript("attempt-1")
  assert.equal(first.offset, 0)
  assert.equal(first.byteLength, MAX_READ_BYTES)
  assert.equal(first.nextOffset, MAX_READ_BYTES)
  assert.equal(first.eof, false)
  const second = await board.readTranscript("attempt-1", { offset: first.nextOffset })
  assert.equal(second.eof, true)
  assert.deepEqual(Buffer.concat([first.bytes, second.bytes]), content)

  const bounded = await board.readTranscript("attempt-1", { offset: 2, limit: 10 })
  assert.equal(bounded.bytes.toString("utf8"), "a".repeat(10))
  assert.equal(bounded.nextOffset, 12)
  await assert.rejects(board.readTranscript("attempt-1", { limit: MAX_READ_BYTES + 1 }), /limit/)
  await assert.rejects(board.readTranscript("attempt-1", { offset: -1 }), /offset/)
  await assert.rejects(board.readTranscript("../escape"), /ERR_PI_SESSION_ID/)
  await assert.rejects(
    board.recordStarted("attempt-1", { pid: process.pid, sessionFileName: "../escape.jsonl" }),
    /ERR_PI_SESSION_PATH/
  )
})

test("flush and close drain queued appends and close releases only an owned lock", async (t) => {
  const f = await fixture(t)
  const board = await f.open()
  const pending = board.recordLaunch({ jobId: "queued", rootJobId: "queued", alias: "q" })
  await board.close()
  await pending
  const events = await boardLines(path.join(f.sessionDir, "board.jsonl"))
  assert.deepEqual(
    events.map((event) => [event.type, event.jobId]),
    [["launch", "queued"]]
  )
  await assert.rejects(fs.stat(path.join(f.sessionDir, "session.lock")), /ENOENT/)
  await assert.rejects(board.recordLaunch({ jobId: "after-close" }), /ERR_PI_SESSION_CLOSED/)
  await board.close()
})

test("Session Board layout uses explicit win32 and POSIX path semantics", () => {
  const cases = [
    { platform: "win32", root: "C:\\omagents", expected: "C:\\omagents\\sessions\\parent" },
    { platform: "linux", root: "/tmp/omagents", expected: "/tmp/omagents/sessions/parent" },
  ]
  for (const { platform, root, expected } of cases) {
    assert.equal(platformPath(platform).join(root, "sessions", "parent"), expected)
  }
})

test("read-only refresh replays without acquiring the lock or reconciling writes", async (t) => {
  const f = await fixture(t, "refresh-observer")
  const owner = await f.open()
  const observer = await f.open()
  assert.equal(observer.readOnly, true)
  await owner.recordLaunch({ jobId: "job-1", description: "still running" })
  await owner.close()
  const file = path.join(f.sessionDir, "board.jsonl")
  const before = await fs.readFile(file, "utf8")
  await observer.refresh()
  assert.equal(observer.readOnly, true)
  assert.equal(await fs.readFile(file, "utf8"), before)
})

test("ephemeral artifacts enforce bounds and preserve dotted job identities", async (t) => {
  const f = await fixture(t, "ephemeral-artifacts")
  const board = await f.open({ ephemeral: true })
  await board.recordLaunch({ jobId: "job.1", description: "dotted" })
  await board.writeTranscript("job.1", "ok\n")
  const result = await board.readTranscript("job.1")
  assert.equal(result.bytes.toString(), "ok\n")
  await assert.rejects(board.readTranscript("job.1", { limit: MAX_READ_BYTES + 1 }), {
    code: "ERR_PI_SESSION_LIMIT",
  })
  await assert.rejects(board.readTranscript("job.1", { offset: -1 }), {
    code: "ERR_PI_SESSION_OFFSET",
  })
})
