import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { importModule } from "./import-module.js"
import { removeTempProfile } from "./remove-temp-profile.js"

const ROOT = path.resolve(import.meta.dirname, "..")
const PARALLEL_PATH = path.join(ROOT, "packages", "opencode", "src", "parallel.js")

function futureBytesFor(version) {
  return `${JSON.stringify(
    {
      version,
      revision: 11,
      jobs: [
        {
          id: "future-job",
          host: "opencode",
          hostTaskId: "future-task",
          parentSessionId: "parent-v2",
          alias: "future",
          agent: "explore",
          description: "written by a newer Core",
          executionState: "running",
          semanticRevision: 0,
          launchedAt: 1,
          updatedAt: 1,
          revision: 11,
        },
      ],
    },
    null,
    2
  )}\n`
}

const FUTURE_BYTES = futureBytesFor(3)

function useTemporaryStorage(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-opencode-future-"))
  const previousDataHome = process.env.XDG_DATA_HOME
  const previousShell = process.env.SHELL
  const previousWindow = process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW
  process.env.XDG_DATA_HOME = directory
  process.env.SHELL = "omagents-test-shell"
  delete process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW
  t.after(async () => {
    if (previousDataHome === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previousDataHome
    if (previousShell === undefined) delete process.env.SHELL
    else process.env.SHELL = previousShell
    if (previousWindow === undefined) delete process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW
    else process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW = previousWindow
    await removeTempProfile(directory)
  })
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

function makeV2Context(filePath, { interrupt = true } = {}) {
  const captured = { tools: new Map(), commands: [], toolHooks: {}, sessionHooks: {} }
  const events = createEventChannel()
  const interruptions = []
  const ctx = {
    omagents: { jobStorePath: filePath },
    tool: {
      transform: async (cb) => cb({ add: (tool) => captured.tools.set(tool.name, tool) }),
      hook: async (name, cb) => (captured.toolHooks[name] ||= []).push(cb),
    },
    session: {
      hook: async (name, cb) => (captured.sessionHooks[name] ||= []).push(cb),
      get: async ({ sessionID }) => ({ id: sessionID, status: "running" }),
      ...(interrupt
        ? {
            interrupt: async (request) => {
              interruptions.push(request)
              return { interrupted: true }
            },
          }
        : {}),
      prompt: async () => {},
    },
    command: {
      list: async () => [],
      transform: async (cb) => cb({ add: (command) => captured.commands.push(command) }),
    },
    event: { subscribe: events.subscribe },
  }
  return { ctx, captured, events, interruptions }
}

function makeCandidateHost() {
  return {
    hostVersion: "host-a",
    capabilities: {
      successfulPrimaryHash: "opencode-request-message-sha256-v1",
      typedCapacityErrors: true,
    },
    getModelRef: () => "model-a",
    getCompactionEpoch: () => "epoch-a",
    async synthetic() {
      return { messageId: "message-1" }
    },
  }
}

async function statusV2(captured, sessionId = "parent-v2") {
  const result = await captured.tools
    .get("parallel_status")
    .execute({ session_id: sessionId }, { sessionID: sessionId })
  return JSON.parse(result.content)
}

function futureDiagnostic(status) {
  return (status.diagnostics ?? []).find(
    (diagnostic) => diagnostic.code === "ERR_OPENCODE_JOB_STORE_UNSUPPORTED_VERSION"
  )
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

// Filesystem writes settle on real I/O, so wait on a time budget rather than a
// microtask count; a loaded machine must not turn a correct fix into a flake.
async function waitFor(predicate, message = "condition", timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail(`Timed out waiting for ${message}`)
}

for (const version of [3, 99]) {
  test(`an OpenCode future snapshot ${version} refuses native admission before any marker check`, async (t) => {
    const filePath = useTemporaryStorage(t)
    const bytes = futureBytesFor(version)
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    // No writer marker and no maintenance window: the writer-window fallback
    // must not hide the newer snapshot.
    fs.writeFileSync(filePath, bytes, "utf8")

    const { setupParallelV2 } = await importModule(PARALLEL_PATH)
    const { ctx, captured } = makeV2Context(filePath)
    let capabilities
    const cleanup = await setupParallelV2(ctx, {
      onCapabilities: (read) => {
        capabilities = read
      },
    })

    try {
      const resolved = capabilities()
      assert.equal(resolved.board.status, "unsupported")
      assert.equal(resolved.capabilities["keyed-dispatch"].status, "unsupported")
      assert.equal(resolved.capabilities["artifact-write"].status, "unsupported")

      const status = await statusV2(captured)
      assert.deepEqual(status.tasks, [], "a newer snapshot is never projected as an empty Board")
      const diagnostic = futureDiagnostic(status)
      assert.ok(diagnostic, "the writer-window fallback never hides the newer snapshot")
      assert.match(diagnostic.message, new RegExp(`version ${version}`))
      assert.doesNotMatch(diagnostic.message, new RegExp(path.dirname(filePath)))
      assert.doesNotMatch(diagnostic.message, /job-board\.json/)
      assert.equal(
        (status.diagnostics ?? []).some(
          (entry) => entry.code === "ERR_OPENCODE_WRITER_WINDOW_REQUIRED"
        ),
        false
      )

      // Native admission is refused, not merely recorded inline.
      await assert.rejects(launchV2(captured), {
        code: "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION",
        version,
      })
      // A continuation is admission too.
      await assert.rejects(
        async () => {
          await captured.toolHooks["execute.before"][0]({
            tool: "subagent",
            sessionID: "parent-v2",
            id: "call-follow-up",
            input: {
              agent: "explore",
              description: "again",
              prompt: "again",
              sessionID: "child-1",
            },
          })
        },
        { code: "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION" }
      )

      assert.equal(fs.readFileSync(filePath, "utf8"), bytes)
      const storageRoot = path.dirname(filePath)
      assert.equal(fs.existsSync(path.join(storageRoot, "profile-tenure")), false)
      assert.equal(fs.existsSync(path.join(storageRoot, "artifacts")), false)
      assert.equal(fs.existsSync(path.join(storageRoot, "profile-writer.json")), false)
      assert.equal(futureDiagnostic(await statusV2(captured)) !== undefined, true)
    } finally {
      await cleanup?.().catch(() => {})
    }

    assert.equal(fs.readFileSync(filePath, "utf8"), bytes)
  })
}

test("a confirmed maintenance window still refuses a newer snapshot", async (t) => {
  const filePath = useTemporaryStorage(t)
  process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW = "1"
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, FUTURE_BYTES, "utf8")

  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured } = makeV2Context(filePath)
  let capabilities
  const cleanup = await setupParallelV2(ctx, {
    onCapabilities: (read) => {
      capabilities = read
    },
  })
  try {
    assert.equal(capabilities().board.status, "unsupported")
    assert.ok(futureDiagnostic(await statusV2(captured)))
    await assert.rejects(launchV2(captured), { code: "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION" })
    assert.equal(fs.readFileSync(filePath, "utf8"), FUTURE_BYTES)
  } finally {
    await cleanup?.().catch(() => {})
  }
})

test("a generic OpenCode store I/O failure fails closed without an in-memory Board", async (t) => {
  const filePath = useTemporaryStorage(t)
  // A directory where the snapshot belongs makes the read fail with a non-ENOENT
  // error, which is the generic (not future-version) degradation path.
  fs.mkdirSync(filePath, { recursive: true })

  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured } = makeV2Context(filePath)
  let capabilities
  const cleanup = await setupParallelV2(ctx, {
    onCapabilities: (read) => {
      capabilities = read
    },
  })
  try {
    const status = await statusV2(captured)
    assert.deepEqual(status.tasks, [])
    assert.ok(
      status.diagnostics.some((diagnostic) => diagnostic.code === "ERR_OPENCODE_BOARD_NON_DURABLE")
    )
    const resolved = capabilities()
    assert.equal(resolved.board.status, "unsupported")
    assert.equal(resolved.capabilities["keyed-dispatch"].status, "unsupported")
    assert.equal(resolved.capabilities["artifact-write"].status, "unsupported")
    assert.equal(resolved.ownership, "not-owner", "a closed service connection is never reported")
    assert.equal(fs.existsSync(path.join(path.dirname(filePath), "artifacts")), false)
  } finally {
    await cleanup?.().catch(() => {})
  }
})

test("a post-start persistence failure withdraws durable admission", async (t) => {
  const filePath = useTemporaryStorage(t)
  const { setupParallelV2 } = await importModule(PARALLEL_PATH)
  const { ctx, captured } = makeV2Context(filePath)
  const controllers = []
  let capabilities
  const cleanup = await setupParallelV2(ctx, {
    candidateHost: makeCandidateHost(),
    onCandidateController: (controller) => controllers.push(controller),
    onCapabilities: (read) => {
      capabilities = read
    },
  })
  try {
    const controller = controllers[0]
    assert.ok(controller, "the durable candidate controller is attached")
    await launchV2(captured, "child-before-failure")
    assert.equal(capabilities().board.status, "durable")
    await waitFor(() => fs.existsSync(filePath), "the durable snapshot to be written")

    // Make the atomic replacement impossible by putting a directory where the
    // snapshot belongs: the next save fails with a real filesystem error.
    fs.rmSync(filePath)
    fs.mkdirSync(filePath)
    await launchV2(captured, "child-after-failure")
    // A presentation flush is the deterministic point at which the service's
    // failed durable write becomes visible to this client's diagnostics.
    await captured.sessionHooks.context.at(-1)({
      sessionID: "parent-v2",
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "force persistence failure" }] }],
    })
    await waitFor(() => capabilities().board.status === "inline", "capability degradation")

    const degraded = capabilities()
    assert.equal(degraded.capabilities["keyed-dispatch"].status, "unsupported")
    assert.equal(degraded.capabilities["artifact-write"].status, "unsupported")
    await assert.rejects(controller.activate("candidate-parent"), {
      code: "ERR_DURABLE_STORE_REQUIRED",
    })
    assert.ok(futureDiagnostic(await statusV2(captured)) === undefined)
  } finally {
    await cleanup?.().catch(() => {})
    // Leave the directory-in-the-way fixture removable by the harness cleanup.
    try {
      fs.rmdirSync(filePath)
    } catch {
      // Already a file or absent.
    }
  }
})
