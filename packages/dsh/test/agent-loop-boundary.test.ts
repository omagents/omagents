import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Context } from "@deepseek-ai/cordis"
import { AgentRegistry } from "@deepseek-ai/dsh-agent"
import AgentLoop from "@deepseek-ai/dsh-agent-loop"
import {
  createUserMessage,
  LlmAdapter,
  LlmRuntime,
  type GenerateOptions,
  type StreamChunk,
} from "@deepseek-ai/dsh-llm"
import { SessionId, SessionStore } from "@deepseek-ai/dsh-session"
import SessionProjectionRegistry from "@deepseek-ai/dsh-session-projection"
import SystemPrompt from "@deepseek-ai/dsh-system-prompt"
import { projectToolSchema, ToolsService } from "@deepseek-ai/dsh-tools"
import { executeToolBatch, ToolExecutionPipeline } from "@deepseek-ai/dsh-tools/pipeline"
import { JobBoard, JsonJobStore } from "@omagents/core"

import { createHealthRecords } from "../dist/host/health.js"
import { DSH_JOB_BOARD_CONTEXT_NAME } from "../dist/host/prompt.js"
import { registerDshContext } from "../dist/host/register-context.js"

const PARENT_SESSION_ID = "agent-loop-parent"

function createBoard() {
  let nextId = 0
  return new JobBoard({
    clock: () => 1_000,
    idGenerator: () => `boundary-job-${++nextId}`,
  })
}

function launch(overrides = {}) {
  return {
    host: "dsh",
    hostTaskId: "boundary-child-1",
    parentSessionId: PARENT_SESSION_ID,
    childName: "boundary-child",
    agent: "explore",
    description: "Running objective",
    ...overrides,
  }
}

/**
 * Deterministic in-process adapter: captures every fully assembled request and
 * the Board notification state at stream entry, without any provider I/O.
 */
class FakeAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  readonly streamEntryStates: string[] = []
  readonly #observeState: () => string

  constructor(observeState: () => string) {
    super()
    this.#observeState = observeState
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    this.streamEntryStates.push(this.#observeState())
    yield { type: "block-start", index: 0, blockType: "text" }
    yield { type: "text-delta", index: 0, text: "done" }
    yield { type: "block-end", index: 0, block: { type: "text", text: "done" } }
    yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } }
    yield { type: "finish", reason: { kind: "stop" } }
  }
}

/**
 * Read only the `omagents:job-board-state` section of the latest committed
 * runtime-context snapshot in one captured request. Returns undefined when the
 * request carries no such snapshot section.
 */
function latestRuntimeSnapshot(options: GenerateOptions): string | undefined {
  for (let index = options.messages.length - 1; index >= 0; index -= 1) {
    const message = options.messages[index]
    if (!message || message.role !== "user" || !("source" in message)) continue
    const source = message.source as {
      kind?: string
      form?: string
      sections?: ReadonlyArray<{ name: string; text: string }>
    }
    if (source.kind !== "runtime-context" || source.form !== "snapshot") continue
    const section = source.sections?.find((entry) => entry.name === DSH_JOB_BOARD_CONTEXT_NAME)
    if (section) return section.text
  }
  return undefined
}

async function within<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), 10_000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

test("a recovered outcome survives the real AgentLoop two-pass assembly and acknowledges at the native turn boundary", async (t) => {
  // Seed a durable Board exactly like context.test.ts: one completed pending
  // outcome for the driving parent plus one foreign-parent outcome.
  const temporaryDirectory = await fs.mkdtemp(join(tmpdir(), "omagents-dsh-agent-loop-boundary-"))
  const filePath = join(temporaryDirectory, "job-board.json")
  const seed = createBoard()
  const seeded = seed.registerLaunch(launch({ description: "Recovered parent outcome" }))
  seed.markTerminal(seeded.id, { state: "completed", resultSummary: "Recovered result" })
  const otherParent = seed.registerLaunch(
    launch({
      hostTaskId: "boundary-child-other",
      parentSessionId: "parent-2",
      description: "Other recovered parent outcome",
    })
  )
  seed.markTerminal(otherParent.id, { state: "completed", resultSummary: "Other result" })
  const seedStore = new JsonJobStore({ filePath })
  await seedStore.save({ version: 1, revision: seed.revision, jobs: seed.list() })
  await seedStore.close()

  const board = await JobBoard.open({ store: new JsonJobStore({ filePath }) })
  const recovered = board.get(seeded.id)
  const isolated = board.get(otherParent.id)
  assert.equal(recovered.executionState, "completed")
  assert.equal(recovered.notificationState, "pending")
  assert.equal(isolated.notificationState, "pending")

  // The real core stack on one Context: no mocked preStep, no direct apply().
  const root = new Context()
  await root.plugin(SessionProjectionRegistry)
  await root.plugin(AgentRegistry)
  await root.plugin(SessionStore)
  await root.plugin(LlmRuntime)
  await root.plugin(SystemPrompt, { includeHarnessIdentity: false })
  await root.plugin(ToolsService)
  // ToolsService requires a mounted executor. This is the real native
  // execution path (the same pipeline @deepseek-ai/dsh-tool-executor-native
  // installs), built from the already-declared dsh-tools exports so the test
  // adds no extra host package.
  const pipeline = new ToolExecutionPipeline(root)
  root.tools.setExecutor({
    describe: (tools) => ({
      schemas: tools.map((definition) => projectToolSchema(definition, false)),
    }),
    execute: (input) => executeToolBatch(input, pipeline, () => 10),
  })
  // 0.2.2-rc.5 takes a declarative agent array; the test creates its agent
  // programmatically through the registry instead.
  await root.plugin(AgentLoop, { agents: [] })

  const health = createHealthRecords(() => [])
  const disposeContext = registerDshContext(root, board, health)
  const adapter = new FakeAdapter(() => recovered.notificationState)
  root.llm.registerAdapter(["fake"], adapter)

  const agentErrors: unknown[] = []
  root.on("agent/error", ({ error }) => {
    agentErrors.push(error)
  })

  const handle = await root.agents.create({
    sessionId: SessionId(PARENT_SESSION_ID),
    agentOptions: { provider: "fake", model: "fake-model" },
  })
  t.after(async () => {
    await handle.dispose()
    disposeContext()
    await board.close()
    await root.fiber.dispose()
    await fs.rm(temporaryDirectory, { recursive: true, force: true })
  })

  // Turn 1: the loop assembles in preStep, refreshes context in step, commits
  // the runtime snapshot, and only then streams the derived request.
  handle.agent.followup(
    createUserMessage({ content: [{ type: "text", text: "run" }], source: { kind: "user" } })
  )
  await within(handle.agent.whenIdle(), "first AgentLoop turn")
  assert.deepEqual(agentErrors, [])
  assert.equal(adapter.requests.length, 1)
  const turnEnds = handle.agent.session
    .snapshotEvents()
    .filter((event) => event.type === "turn/end")
  assert.equal(turnEnds.at(-1)?.data.reason.kind, "completed")

  // At stream entry — before the native turn-stopping boundary — the committed
  // snapshot must already have confirmed the recovered outcome.
  assert.equal(adapter.streamEntryStates[0], "injected")
  const firstSnapshot = latestRuntimeSnapshot(adapter.requests[0])
  assert.ok(firstSnapshot !== undefined, "first request carries a committed Job Board snapshot")
  assert.match(firstSnapshot, /Recovered parent outcome/)
  assert.match(firstSnapshot, /Result: Recovered result/)
  assert.doesNotMatch(firstSnapshot, /Other recovered parent outcome/)

  // After whenIdle the native agent/turn-stopping boundary acknowledged it.
  assert.equal(recovered.notificationState, "acknowledged")
  assert.equal(isolated.notificationState, "pending")
  assert.equal(health.context.status, "ready")

  // Turn 2: the acknowledged outcome is never re-notified.
  handle.agent.followup(
    createUserMessage({ content: [{ type: "text", text: "continue" }], source: { kind: "user" } })
  )
  await within(handle.agent.whenIdle(), "second AgentLoop turn")
  assert.deepEqual(agentErrors, [])
  assert.equal(adapter.requests.length, 2)
  const secondSnapshot = latestRuntimeSnapshot(adapter.requests[1])
  assert.ok(secondSnapshot !== undefined, "second request carries a committed Job Board snapshot")
  assert.doesNotMatch(secondSnapshot, /#### Pending outcomes/)
  assert.doesNotMatch(secondSnapshot, /Recovered parent outcome/)
  assert.match(secondSnapshot, /OmAgents State Preservation/)
  assert.equal(recovered.notificationState, "acknowledged")
  assert.equal(isolated.notificationState, "pending")
  assert.equal(health.context.status, "ready")
})
