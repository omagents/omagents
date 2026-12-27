import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { importModule } from "./import-module.js"
import { removeTempProfile } from "./remove-temp-profile.js"

const PARALLEL_PATH = path.resolve(import.meta.dirname, "../packages/opencode/src/parallel.js")

function channel() {
  const queue = []
  const waiters = new Set()
  const notify = () => {
    for (const resolve of waiters) resolve()
    waiters.clear()
  }
  return {
    push(event) {
      queue.push(event)
      notify()
    },
    subscribe({ signal } = {}) {
      signal?.addEventListener("abort", notify, { once: true })
      return {
        async *[Symbol.asyncIterator]() {
          while (true) {
            if (queue.length > 0) {
              yield queue.shift()
              continue
            }
            if (signal?.aborted) return
            await new Promise((resolve) => waiters.add(resolve))
          }
        },
      }
    },
  }
}

function context(filePath) {
  const events = channel()
  const captured = { tools: new Map(), toolHooks: {}, sessionHooks: {}, commands: [] }
  const ctx = {
    omagents: { jobStorePath: filePath },
    tool: {
      transform: async (cb) => cb({ add: (tool) => captured.tools.set(tool.name, tool) }),
      hook: async (name, cb) => (captured.toolHooks[name] ||= []).push(cb),
    },
    session: {
      hook: async (name, cb) => (captured.sessionHooks[name] ||= []).push(cb),
      get: async ({ sessionID }) => ({ id: sessionID, status: "running" }),
      interrupt: async () => ({ interrupted: true }),
      prompt: async () => {},
    },
    command: {
      list: async () => [],
      transform: async (cb) => cb({ add: (command) => captured.commands.push(command) }),
    },
    event: { subscribe: events.subscribe },
  }
  return { ctx, captured }
}

async function launch(captured, child = "child-1") {
  await captured.toolHooks["execute.before"][0]({
    tool: "subagent",
    sessionID: "parent-v2",
    id: `call-${child}`,
    input: { agent: "explore", description: "scan", prompt: "scan" },
  })
  await captured.toolHooks["execute.after"][0]({
    tool: "subagent",
    sessionID: "parent-v2",
    id: `call-${child}`,
    status: "completed",
    result: { metadata: { sessionID: child, status: "completed" } },
  })
}

async function status(captured) {
  const result = await captured.tools
    .get("parallel_status")
    .execute({ session_id: "parent-v2" }, { sessionID: "parent-v2" })
  return JSON.parse(result.content)
}

function storage(t, name) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `omagents-opencode-memory-${name}-`))
  t.after(async () => removeTempProfile(directory))
  return path.join(directory, "job-board.json")
}

test("native OpenCode subagents use a process-local Board without a daemon", async (t) => {
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured } = context(storage(t, "native"))
  let capabilities
  const cleanup = await setupParallelV2(ctx, {
    onCapabilities: (read) => {
      capabilities = read
    },
  })
  try {
    await launch(captured)
    const result = await status(captured)
    assert.equal(result.tasks.length, 1)
    assert.equal(result.tasks[0].executionState, "completed")
    assert.equal(capabilities().board.status, "inline")
    assert.equal(capabilities().capabilities["artifact-write"].status, "unsupported")
  } finally {
    await cleanup()
  }
})

test("different OpenCode storage scopes do not share native jobs", async (t) => {
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const first = context(storage(t, "first"))
  const second = context(storage(t, "second"))
  const firstCleanup = await setupParallelV2(first.ctx)
  const secondCleanup = await setupParallelV2(second.ctx)
  try {
    await launch(first.captured)
    assert.equal((await status(first.captured)).tasks.length, 1)
    assert.equal((await status(second.captured)).tasks.length, 0)
  } finally {
    await firstCleanup()
    await secondCleanup()
  }
})

test("no candidate controller or durable-v2 prompt is required for native admission", async (t) => {
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured } = context(storage(t, "candidate-free"))
  let controllerCalls = 0
  const cleanup = await setupParallelV2(ctx, {
    candidateHost: {},
    onCandidateController: () => {
      controllerCalls += 1
    },
  })
  try {
    await launch(captured)
    assert.equal(controllerCalls, 0)
    assert.equal((await status(captured)).tasks[0].executionState, "completed")
    assert.equal(
      fs.existsSync(path.resolve(import.meta.dirname, "../packages/opencode/src/durable-v2")),
      false
    )
  } finally {
    await cleanup()
  }
})
