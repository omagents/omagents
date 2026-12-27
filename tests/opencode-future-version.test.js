import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { importModule } from "./import-module.js"
import { removeTempProfile } from "./remove-temp-profile.js"

const ROOT = path.resolve(import.meta.dirname, "..")
const PARALLEL_PATH = path.join(ROOT, "packages", "opencode", "src", "parallel.js")

function futureBytes(version) {
  return `${JSON.stringify({ version, revision: 11, jobs: [] })}\n`
}

function useTemporaryStorage(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-opencode-future-"))
  t.after(async () => removeTempProfile(directory))
  return path.join(directory, "opencode", "storage", "omagents", "job-board.json")
}

function createEventChannel() {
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

function makeV2Context(filePath) {
  const captured = { tools: new Map(), commands: [], toolHooks: {}, sessionHooks: {} }
  const events = createEventChannel()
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
  return { ctx, captured, events }
}

async function launchV2(captured, child = "child-1") {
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

async function statusV2(captured) {
  const result = await captured.tools
    .get("parallel_status")
    .execute({ session_id: "parent-v2" }, { sessionID: "parent-v2" })
  return JSON.parse(result.content)
}

for (const version of [3, 99]) {
  test(`a legacy v${version} snapshot does not block native admission`, async (t) => {
    const filePath = useTemporaryStorage(t)
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, futureBytes(version), "utf8")
    const { setupParallelV2 } = await importModule(PARALLEL_PATH)
    const { ctx, captured } = makeV2Context(filePath)
    let capabilities
    const cleanup = await setupParallelV2(ctx, {
      onCapabilities: (read) => {
        capabilities = read
      },
    })
    try {
      await launchV2(captured)
      const status = await statusV2(captured)
      assert.equal(capabilities().board.status, "inline")
      assert.equal(status.tasks.length, 1)
      assert.equal(status.tasks[0].executionState, "completed")
      assert.equal(
        (status.diagnostics ?? []).some(
          (diagnostic) => diagnostic.code === "ERR_OPENCODE_JOB_STORE_UNSUPPORTED_VERSION"
        ),
        false
      )
    } finally {
      await cleanup()
    }
  })
}

test("a process-local Board ignores a legacy store path failure", async (t) => {
  const filePath = useTemporaryStorage(t)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, "not a directory")
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured } = makeV2Context(filePath)
  const cleanup = await setupParallelV2(ctx)
  try {
    await launchV2(captured)
    const status = await statusV2(captured)
    assert.equal(status.tasks.length, 1)
    assert.equal(status.tasks[0].executionState, "completed")
  } finally {
    await cleanup()
  }
})
