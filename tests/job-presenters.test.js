import assert from "node:assert/strict"
import { test } from "node:test"

import { validateJsonSchemaValue } from "@deepseek-ai/dsh-tools"

import { buildLegacyParallelStatus } from "../packages/opencode/src/job-presenters.js"
import { buildParallelStatus, buildPsText, JobBoard } from "../packages/core/src/index.js"
import { registerDshTools } from "../packages/dsh/dist/host/register-tools.js"

class MemoryStore {
  constructor() {
    this.snapshot = { version: 1, revision: 0, jobs: [] }
  }

  async load() {
    return structuredClone(this.snapshot)
  }

  save(snapshot) {
    this.snapshot = structuredClone(snapshot)
    return Promise.resolve()
  }

  async flush() {}

  async close() {}
}

function launch(overrides = {}) {
  return {
    host: "dsh",
    hostTaskId: "child-1",
    parentSessionId: "parent-1",
    childName: "child-one",
    agent: "explore",
    description: "Inspect the current project",
    ...overrides,
  }
}

async function createCandidateBoard() {
  const board = new JobBoard({
    store: new MemoryStore(),
    clock: () => 1_000,
    idGenerator: () => "dsh-job-1",
  })
  const job = board.registerLaunch(launch())
  await board.activateCandidateParent("parent-1")
  await board.appendSemanticEvent({
    type: "terminal",
    idOrAlias: job.id,
    state: "completed",
    resultSummary: "done",
  })
  return board
}

async function deliverEvent(board, event, number) {
  const attemptId = String(number).padStart(36, "0")
  const prepared = await board.prepareAttempt({
    parentSessionId: event.parentSessionId,
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId,
  })
  assert.ok(prepared)
  await board.recordAdmission({
    parentSessionId: event.parentSessionId,
    eventId: event.eventId,
    segmentIndex: 0,
    attemptId,
    outcome: { status: "admitted", messageId: `message-${number}` },
  })
  const current = board
    .listSemanticEvents(event.parentSessionId)
    .find((delivery) => delivery.eventId === event.eventId)
  const segment = current.segments[0]
  const attempt = segment.attempts.find((entry) => entry.attemptId === attemptId)
  const identity = {
    parentSessionId: current.parentSessionId,
    eventId: current.eventId,
    semanticRevision: current.semanticRevision,
    semanticHash: current.semanticHash,
    segmentIndex: 0,
    segmentCount: segment.count,
    generation: current.generation,
    attemptId,
    messageId: attempt.messageId,
    payloadHash: attempt.payloadHash,
  }
  assert.equal(await board.markSegmentDelivered(identity), true)
  assert.equal(
    await board.acknowledgeSegmentAttempt({
      ...identity,
      proof: { hashAlgorithm: "sha256", requestHash: "f".repeat(64) },
    }),
    true
  )
}

async function validateDshStatus(board) {
  const definitions = new Map()
  const dispose = registerDshTools(
    {
      tools: {
        register(definition) {
          definitions.set(definition.name, definition)
          return () => definitions.delete(definition.name)
        },
      },
    },
    board
  )
  try {
    const definition = definitions.get("parallel_status")
    const status = await definition.execute({}, {})
    return validateJsonSchemaValue(definition.output.schema, status)
  } finally {
    dispose()
  }
}

test("legacy Board-like consumers keep the prior status shape without snapshot()", () => {
  const board = {
    revision: 1,
    now: () => 1_000,
    list: () => [],
    diagnostics: [
      {
        code: "ERR_JOB_BOARD_PERSIST",
        operation: "save",
        message: "persistent write failure",
        occurrences: 3,
        lastAt: 900,
      },
    ],
  }
  const coreStatus = {
    revision: 1,
    total: 0,
    running: 0,
    cancelling: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    interrupted: 0,
    pendingOutcomes: 0,
    message: "No background tasks found.",
    tasks: [],
  }

  assert.deepEqual(buildParallelStatus(board), coreStatus)
  assert.equal(buildPsText(board), "No background tasks.")
  assert.deepEqual(buildLegacyParallelStatus(board), {
    ...coreStatus,
    running: 0,
    completed: 0,
    error: 0,
    diagnostics: [
      {
        code: "ERR_JOB_BOARD_PERSIST",
        message: "persistent write failure",
        operation: "save",
        occurrences: 3,
        lastAt: 900,
      },
    ],
  })
})

test("candidate diagnostics use the redacted serializer without changing two-argument status", () => {
  const board = {
    revision: 1,
    now: () => 1_000,
    list: () => [],
    diagnostics: [],
  }
  const baseline = buildLegacyParallelStatus(board)
  const withCandidate = buildLegacyParallelStatus(board, undefined, [
    {
      code: "ERR_CANDIDATE_HOST_UNSUPPORTED",
      parentSessionId: "candidate-parent",
      message: "candidate recovery is paused",
      occurrences: 2,
      payload: { text: "must never leak" },
    },
  ])

  assert.deepEqual(baseline.diagnostics, [])
  assert.deepEqual(withCandidate.diagnostics, [
    {
      code: "ERR_CANDIDATE_HOST_UNSUPPORTED",
      message: "candidate recovery is paused",
      occurrences: 2,
    },
  ])
  assert.equal(JSON.stringify(withCandidate).includes("must never leak"), false)
})

test("OpenCode status keeps complete results alongside its legacy preview", () => {
  const resultSummary = "legacy-λ-result\n".repeat(100)
  const board = new JobBoard({ clock: () => 1_000, idGenerator: () => "job-1" })
  const job = board.registerLaunch({
    host: "host-a",
    hostTaskId: "host-task-1",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "Preserve the complete result",
  })
  board.markTerminal(job.id, { state: "completed", resultSummary })
  const before = board.snapshot()

  const status = buildLegacyParallelStatus(board, "parent-1")

  assert.equal(status.tasks[0].resultSummary, resultSummary)
  assert.equal(status.tasks[0].result, resultSummary.slice(0, 200))
  assert.equal(status.pendingOutcomes, 1)
  assert.deepEqual(board.snapshot(), before)
})

test("DSH closed parallel_status schema accepts every retained event history state", async (t) => {
  await t.test("event-free Board", async () => {
    const board = new JobBoard({ clock: () => 1_000, idGenerator: () => "dsh-job-legacy" })
    board.registerLaunch(launch({ hostTaskId: "legacy-child" }))

    assert.deepEqual(await validateDshStatus(board), [])
  })

  await t.test("unresolved event history", async () => {
    const board = await createCandidateBoard()
    try {
      assert.deepEqual(await validateDshStatus(board), [])
    } finally {
      await board.close()
    }
  })

  await t.test("fully acknowledged event history", async () => {
    const board = await createCandidateBoard()
    try {
      const events = board.listSemanticEvents("parent-1")
      for (const [index, event] of events.entries()) {
        await deliverEvent(board, event, index + 1)
      }

      assert.deepEqual(await validateDshStatus(board), [])
    } finally {
      await board.close()
    }
  })
})
