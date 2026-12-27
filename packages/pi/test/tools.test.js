import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import * as core from "@omagents/core"

import { createPiBoard } from "../src/board.js"
import { registerPiTools } from "../src/tools.js"

function configDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-tools-"))
  t.after(async () => {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
  })
  return directory
}

function fakeRunner() {
  const started = []
  return {
    started,
    get last() {
      return started[started.length - 1]
    },
    start(options) {
      const entry = {
        options,
        emitExit(event) {
          return options.onExit(event)
        },
      }
      started.push(entry)
      return { pid: 222, cancel() {} }
    },
  }
}

function writeSession(config, id) {
  const directory = path.join(config, "omagents", "sessions", "p1", "subagents")
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(
    path.join(directory, `session_${id}.jsonl`),
    `${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`
  )
}

function register(board) {
  const pi = {
    tools: {},
    registerTool(definition) {
      this.tools[definition.name] = definition
    },
  }
  registerPiTools(pi, {
    core,
    ensureBoard: async () => board,
    getSessionId: () => "p1",
  })
  return pi.tools
}

test("subagent names, ephemeral fork refusal, send_message delivery, and lane status", async (t) => {
  const config = configDir(t)
  const runner = fakeRunner()
  const board = await createPiBoard({ core, configDir: config, runner })
  const tools = register(board)
  const ctx = {
    cwd: process.cwd(),
    sessionManager: {
      getSessionId: () => "p1",
      getSessionFile: () => undefined,
      isPersisted: () => false,
      getBranch: () => [],
    },
  }

  const launched = await tools.subagent.execute(
    "call-1",
    { description: "worker", prompt: "work", name: "worker" },
    undefined,
    undefined,
    ctx
  )
  assert.equal(launched.details.childName, "worker")
  assert.equal(launched.details.resumable, true)
  assert.equal(launched.details.laneId, launched.details.jobId)
  await assert.rejects(
    tools.subagent.execute(
      "call-2",
      { description: "duplicate", prompt: "x", name: "worker" },
      undefined,
      undefined,
      ctx
    ),
    /name|taken|duplicate/
  )

  const forked = await tools.subagent_fork.execute(
    "call-3",
    { description: "fork", prompt: "fork" },
    undefined,
    undefined,
    ctx
  )
  assert.equal(forked.isError, true)
  assert.match(forked.content[0].text, /ephemeral/)
  assert.equal(board.board.list().length, 1)

  const root = launched.details.jobId
  writeSession(config, root)
  await runner.last.emitExit({
    state: "completed",
    resultSummary: "done",
    reaping: { schemaVersion: 1, direct: "exited" },
  })
  const first = await tools.send_message.execute(
    "call-4",
    { agent: root, message: "second" },
    undefined,
    undefined,
    ctx
  )
  assert.equal(first.delivery ?? first.details?.delivery, "started")
  const second = await tools.send_message.execute(
    "call-5",
    { agent: root, message: "third" },
    undefined,
    undefined,
    ctx
  )
  assert.equal(second.delivery ?? second.details?.delivery, "queued")

  const status = JSON.parse(
    (await tools.parallel_status.execute("call-6", {}, undefined, undefined, ctx)).content[0].text
  )
  assert.equal(status.lanes.length, 1)
  assert.deepEqual(status.lanes[0].queuedAttemptIds, [second.details.jobId])
  await board.dispose()
})

test("a missing resumed session is reported as a failed delivery, not a started child", async (t) => {
  const config = configDir(t)
  const runner = fakeRunner()
  const board = await createPiBoard({ core, configDir: config, runner })
  const tools = register(board)
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => "p1" } }
  const launched = await tools.subagent.execute(
    "root",
    { description: "root", prompt: "root" },
    undefined,
    undefined,
    ctx
  )
  const root = launched.details.jobId
  writeSession(config, root)
  await runner.last.emitExit({
    state: "completed",
    resultSummary: "done",
    reaping: { schemaVersion: 1, direct: "exited" },
  })
  fs.rmSync(path.join(config, "omagents", "sessions", "p1", "subagents", `session_${root}.jsonl`), {
    force: true,
  })
  const result = await tools.send_message.execute(
    "follow-up",
    { agent: root, message: "next" },
    undefined,
    undefined,
    ctx
  )
  assert.equal(result.isError, true)
  assert.equal(result.details.delivery, "failed")
  assert.match(result.content[0].text, /Follow-up failed/)
  assert.doesNotMatch(result.content[0].text, /Accepted follow-up/)
  assert.equal(board.board.get(result.details.jobId).executionState, "failed")
  assert.equal(board.board.get(result.details.jobId).launch.nativeProcess, "not_created")
  await board.dispose()
})

test("a lane wait includes follow-ups admitted after the wait began and does not settle early", async (t) => {
  const config = configDir(t)
  const runner = fakeRunner()
  const board = await createPiBoard({ core, configDir: config, runner })
  const tools = register(board)
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => "p1" } }

  const launched = await tools.subagent.execute(
    "call-1",
    { description: "root", prompt: "root" },
    undefined,
    undefined,
    ctx
  )
  const root = launched.details.jobId
  writeSession(config, root)
  await runner.last.emitExit({
    state: "completed",
    resultSummary: "root done",
    reaping: { schemaVersion: 1, direct: "exited" },
  })
  await tools.send_message.execute(
    "call-2",
    { agent: root, message: "second" },
    undefined,
    undefined,
    ctx
  )

  const pending = tools.wait_for_jobs.execute(
    "call-3",
    { jobIds: [root] },
    undefined,
    undefined,
    ctx
  )
  const queued = await tools.send_message.execute(
    "call-4",
    { agent: root, message: "third" },
    undefined,
    undefined,
    ctx
  )
  assert.equal(queued.delivery ?? queued.details?.delivery, "queued")
  let settled = false
  void pending.finally(() => {
    settled = true
  })
  await runner.last.emitExit({
    state: "completed",
    resultSummary: "second done",
    reaping: { schemaVersion: 1, direct: "exited" },
  })
  assert.equal(settled, false)

  await runner.last.emitExit({
    state: "completed",
    resultSummary: "third done",
    reaping: { schemaVersion: 1, direct: "exited" },
  })
  const result = await pending
  assert.equal(result.details.reason, "settled")
  assert.equal(result.details.observedAttemptCount, 3)
  assert.ok(
    result.details.jobs.some(
      (job) => job.executionState === "failed" || job.executionState === "completed"
    )
  )
  await board.dispose()
})
