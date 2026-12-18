import assert from "node:assert/strict"
import { test } from "node:test"

import * as core from "@omagents/core"

import { createPiWake } from "../src/wake.js"

function makeCtx(parentSessionId, mode = "tui") {
  return { mode, sessionManager: { getSessionId: () => parentSessionId } }
}

function makeBoard(parentSessionId = "p1") {
  const adapter = { board: new core.JobBoard(), persistence: "durable" }
  const job = adapter.board.registerLaunch({
    host: "pi",
    hostTaskId: crypto.randomUUID(),
    parentSessionId,
    agent: "pi",
    description: "work",
  })
  adapter.board.markTerminal(job.id, { state: "completed", resultSummary: "done" })
  return { adapter, job }
}

function makeWake(ensureBoard, sentMessages) {
  const controller = createPiWake({
    pi: { sendMessage: (message, options) => sentMessages.push({ message, options }) },
    ensureBoard,
    currentSessionId: (ctx) => ctx.sessionManager.getSessionId(),
  })
  return {
    ...controller,
    agentSettled(event, ctx) {
      return controller.agentSettled.length === 1
        ? controller.agentSettled(ctx)
        : controller.agentSettled(event, ctx)
    },
  }
}

test("a wake read cannot send after the parent becomes busy", async () => {
  const { adapter } = makeBoard()
  const reads = []
  const sentMessages = []
  const wake = makeWake(() => new Promise((resolve) => reads.push(resolve)), sentMessages)
  const ctx = makeCtx("p1")
  wake.sessionStart(ctx)
  const pending = wake.agentSettled({}, ctx)
  await Promise.resolve()

  wake.agentStart(ctx)
  reads[0](adapter)
  await pending

  assert.equal(sentMessages.length, 0)
  wake.shutdown()
})

test("a wake read cannot send after shutdown", async () => {
  const { adapter } = makeBoard()
  const reads = []
  const sentMessages = []
  const wake = makeWake(() => new Promise((resolve) => reads.push(resolve)), sentMessages)
  const ctx = makeCtx("p1")
  wake.sessionStart(ctx)
  const pending = wake.agentSettled({}, ctx)
  await Promise.resolve()

  wake.shutdown()
  reads[0](adapter)
  await pending

  assert.equal(sentMessages.length, 0)
})

test("session replacement invalidates an old read without clearing the new wake", async () => {
  const { adapter } = makeBoard()
  const reads = []
  const sentMessages = []
  const wake = makeWake(() => new Promise((resolve) => reads.push(resolve)), sentMessages)
  const ctx = makeCtx("p1")
  wake.sessionStart(ctx)
  const stale = wake.agentSettled({}, ctx)
  await Promise.resolve()

  wake.sessionStart(ctx)
  const current = wake.agentSettled({}, ctx)
  await Promise.resolve()
  reads[0](adapter)
  await stale
  assert.equal(sentMessages.length, 0)

  reads[1](adapter)
  await current
  assert.equal(sentMessages.length, 1)
  wake.shutdown()
})

test("an accepted wake is not repeated before confirmed Board delivery", async () => {
  const { adapter, job } = makeBoard()
  const sentMessages = []
  const wake = makeWake(async () => adapter, sentMessages)
  const ctx = makeCtx("p1")
  wake.sessionStart(ctx)
  await wake.agentSettled({}, ctx)
  assert.equal(sentMessages.length, 1)

  for (let index = 0; index < 2; index += 1) {
    wake.context(ctx)
    wake.agentStart(ctx)
    await wake.agentSettled({ aborted: true }, ctx)
    assert.equal(sentMessages.length, 1)
  }

  adapter.board.markInjected([job.id])
  wake.delivered(ctx, [job.id])
  const next = adapter.board.registerLaunch({
    host: "pi",
    hostTaskId: crypto.randomUUID(),
    parentSessionId: "p1",
    agent: "pi",
    description: "next",
  })
  adapter.board.markTerminal(next.id, { state: "failed", error: "boom" })
  await wake.agentSettled({ aborted: false }, ctx)
  assert.equal(sentMessages.length, 2)
  wake.shutdown()
})
