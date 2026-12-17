import assert from "node:assert/strict"
import { test } from "node:test"

import { validateJsonSchemaValue } from "@deepseek-ai/dsh-tools"

import * as openCodePresenters from "../packages/opencode/src/job-presenters.js"
import {
  buildParallelStatus,
  buildPsText,
  JOB_BOARD_ACK,
  JobBoard,
} from "../packages/core/src/index.js"
import { registerDshTools } from "../packages/dsh/dist/host/register-tools.js"

const { buildLegacyParallelStatus, buildOpenCodeJobBoardContext, matchOpenCodePresentedOutcomes } =
  openCodePresenters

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

function createOpenCodeCaptureHarness() {
  const ids = ["core-result", "core-error", "core-active", "core-other"]
  let nextId = 0
  const board = new JobBoard({
    clock: () => 1_000,
    idGenerator: () => ids[nextId++],
  })
  const result = board.registerLaunch(
    launch({
      host: "opencode",
      hostTaskId: "host-result",
      description: "Produce result",
    })
  )
  const longResult = "r".repeat(501)
  board.markTerminal(result.id, { state: "completed", resultSummary: longResult })
  const failure = board.registerLaunch(
    launch({
      host: "opencode",
      hostTaskId: "host-error",
      agent: "test",
      description: "Report failure",
    })
  )
  board.markTerminal(failure.id, { state: "failed", error: "captured failure" })
  board.markInjected([failure.id])
  board.registerLaunch(
    launch({
      host: "opencode",
      hostTaskId: "host-active",
      agent: "general",
      description: "Keep working",
    })
  )
  const otherParent = board.registerLaunch(
    launch({
      host: "opencode",
      hostTaskId: "host-other",
      parentSessionId: "parent-2",
      agent: "other",
      description: "Other parent objective",
    })
  )
  board.markTerminal(otherParent.id, { state: "failed", error: "other parent failure" })

  return {
    board,
    capture: board.captureCurrentDelivery("parent-1"),
    failure,
    longResult,
    result,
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

test("captured OpenCode formatting maps captured records without changing two-argument output", () => {
  const { board, capture } = createOpenCodeCaptureHarness()
  const expectedCaptured = [
    "### Background Job Board",
    "SENTINEL: omagents-job-board-v1",
    "Do not poll running jobs. Wait for hook-driven completion notifications.",
    "",
    "#### Running",
    "- gen-3 / host-active / general / running",
    "  Objective: Keep working",
    "",
    "#### Pending outcomes",
    "- exp-1 / host-result / explore / completed",
    "  Objective: Produce result",
    `  Result: ${"r".repeat(500)}`,
    "- tes-2 / host-error / test / error",
    "  Objective: Report failure",
    "  Error: captured failure",
    "",
    "Acknowledge completed jobs before your final response.",
  ].join("\n")

  assert.equal(buildOpenCodeJobBoardContext(board, "parent-1", capture), expectedCaptured)

  const expectedUncaptured = [
    "### Background Job Board",
    "SENTINEL: omagents-job-board-v1",
    "Do not poll running jobs. Wait for hook-driven completion notifications.",
    "",
    "#### Running",
    "- gen-3 / host-active / general / running",
    "  Objective: Keep working",
    "",
    "#### Pending outcomes",
    "- exp-1 / host-result / explore / completed",
    "  Objective: Produce result",
    `  Result: ${"r".repeat(500)}`,
    "",
    "Acknowledge completed jobs before your final response.",
  ].join("\n")
  assert.equal(buildOpenCodeJobBoardContext(board, "parent-1"), expectedUncaptured)
})

test("OpenCode outcome matching requires every complete captured block", async (t) => {
  const { board, capture, failure, result } = createOpenCodeCaptureHarness()
  const context = buildOpenCodeJobBoardContext(board, "parent-1", capture)
  const all = capture.outcomes.map(({ job, fingerprint }) => ({ jobId: job.id, fingerprint }))
  const resultOnly = all.filter(({ jobId }) => jobId === result.id)
  const errorOnly = all.filter(({ jobId }) => jobId === failure.id)
  const cases = [
    { name: "complete captured text", text: context, expected: all },
    {
      name: "result identifying row removed",
      text: context.replace("- exp-1 / host-result / explore / completed\n", ""),
      expected: errorOnly,
    },
    {
      name: "result Objective removed",
      text: context.replace("  Objective: Produce result\n", ""),
      expected: errorOnly,
    },
    {
      name: "Result detail removed",
      text: context.replace(`  Result: ${"r".repeat(500)}\n`, ""),
      expected: errorOnly,
    },
    {
      name: "error identifying row removed",
      text: context.replace("- tes-2 / host-error / test / error\n", ""),
      expected: resultOnly,
    },
    {
      name: "error Objective removed",
      text: context.replace("  Objective: Report failure\n", ""),
      expected: resultOnly,
    },
    {
      name: "Error detail removed",
      text: context.replace("  Error: captured failure\n", ""),
      expected: resultOnly,
    },
  ]

  for (const { name, text, expected } of cases) {
    await t.test(name, () => {
      assert.deepEqual(matchOpenCodePresentedOutcomes(capture, text), expected)
    })
  }
})

test("OpenCode outcome matching rejects reordered blocks and a missing or altered final ACK", async (t) => {
  const { board, capture } = createOpenCodeCaptureHarness()
  const context = buildOpenCodeJobBoardContext(board, "parent-1", capture)
  const resultRow = "- exp-1 / host-result / explore / completed\n"
  const errorRow = "- tes-2 / host-error / test / error\n"
  const resultStart = context.indexOf(resultRow)
  const errorStart = context.indexOf(errorRow)
  const acknowledgementStart = context.length - JOB_BOARD_ACK.length
  assert.ok(resultStart !== -1 && resultStart < errorStart)
  assert.ok(context.endsWith(JOB_BOARD_ACK))
  const resultBlock = context.slice(resultStart, errorStart)
  const errorBlock = context.slice(errorStart, acknowledgementStart)
  const reordered =
    context.slice(0, resultStart) + errorBlock + resultBlock + context.slice(acknowledgementStart)

  await t.test("swapped complete outcome blocks return no evidence", () => {
    assert.deepEqual(matchOpenCodePresentedOutcomes(capture, reordered), [])
  })
  await t.test("missing final ACK returns no evidence", () => {
    assert.deepEqual(
      matchOpenCodePresentedOutcomes(capture, context.slice(0, acknowledgementStart)),
      []
    )
  })
  await t.test("altered final ACK returns no evidence", () => {
    assert.deepEqual(
      matchOpenCodePresentedOutcomes(
        capture,
        context.slice(0, acknowledgementStart) + `X${JOB_BOARD_ACK.slice(1)}`
      ),
      []
    )
  })
})

test("OpenCode outcome matching validates the terminal ACK before collecting evidence", async (t) => {
  const { board, capture } = createOpenCodeCaptureHarness()
  const context = buildOpenCodeJobBoardContext(board, "parent-1", capture)
  const endMarker = "<!-- omagents-job-board-end -->"
  const all = capture.outcomes.map(({ job, fingerprint }) => ({ jobId: job.id, fingerprint }))
  const errorRow = "- tes-2 / host-error / test / error\n"
  const earlierAckContext = context.replace(errorRow, `${JOB_BOARD_ACK}\n${errorRow}`)
  const finalAckStart = earlierAckContext.lastIndexOf(JOB_BOARD_ACK)
  const missingFinalAck = earlierAckContext.slice(0, finalAckStart)
  const alteredFinalAck = earlierAckContext.slice(0, finalAckStart) + `X${JOB_BOARD_ACK.slice(1)}`
  const cases = [
    { name: "raw Board with trailing whitespace", text: `${context} \n\t`, expected: all },
    {
      name: "end-marker-wrapped owned Board",
      text: `${context}\n${endMarker}`,
      expected: all,
    },
    {
      name: "owned Board with trailing whitespace",
      text: `${context}\n${endMarker} \n\t`,
      expected: all,
    },
    {
      name: "raw missing final ACK cannot use an earlier ACK",
      text: missingFinalAck,
      expected: [],
    },
    {
      name: "raw altered final ACK cannot use an earlier ACK",
      text: alteredFinalAck,
      expected: [],
    },
    {
      name: "owned missing final ACK cannot use an earlier ACK",
      text: `${missingFinalAck}\n${endMarker}`,
      expected: [],
    },
    {
      name: "owned altered final ACK cannot use an earlier ACK",
      text: `${alteredFinalAck}\n${endMarker}`,
      expected: [],
    },
  ]

  for (const { name, text, expected } of cases) {
    await t.test(name, () => {
      assert.deepEqual(matchOpenCodePresentedOutcomes(capture, text), expected)
    })
  }
})

test("OpenCode outcome matching rejects unrelated or prefix-only text", async (t) => {
  const { board, capture, failure, longResult } = createOpenCodeCaptureHarness()
  const context = buildOpenCodeJobBoardContext(board, "parent-1", capture)
  const otherCapture = board.captureCurrentDelivery("parent-2")
  const errorOnly = capture.outcomes
    .filter(({ job }) => job.id === failure.id)
    .map(({ job, fingerprint }) => ({ jobId: job.id, fingerprint }))
  const cases = [
    {
      name: "active-only text",
      text: buildOpenCodeJobBoardContext(board, "parent-1", {
        active: capture.active,
        outcomes: [],
      }),
      expected: [],
    },
    {
      name: "another parent's captured text",
      text: buildOpenCodeJobBoardContext(board, "parent-2", otherCapture),
      expected: [],
    },
    {
      name: "sentinel without pending outcomes",
      text: "### Background Job Board\nSENTINEL: omagents-job-board-v1\n",
      expected: [],
    },
    {
      name: "unbounded 501st result character",
      text: context.replace(`  Result: ${"r".repeat(500)}\n`, `  Result: ${longResult}\n`),
      expected: errorOnly,
    },
  ]

  for (const { name, text, expected } of cases) {
    await t.test(name, () => {
      assert.deepEqual(matchOpenCodePresentedOutcomes(capture, text), expected)
    })
  }
})

test("OpenCode outcome matching accepts a terminal row with only its Objective", async (t) => {
  const board = new JobBoard({ clock: () => 1_000, idGenerator: () => "core-detail-free" })
  const job = board.registerLaunch(
    launch({
      host: "opencode",
      hostTaskId: "host-detail-free",
      description: "No result or error detail",
    })
  )
  board.markTerminal(job.id, { state: "completed" })
  const capture = board.captureCurrentDelivery("parent-1")
  const context = buildOpenCodeJobBoardContext(board, "parent-1", capture)
  const presented = [{ jobId: job.id, fingerprint: capture.outcomes[0].fingerprint }]

  assert.equal(context.includes("  Result:"), false)
  assert.equal(context.includes("  Error:"), false)
  await t.test("row and Objective are sufficient", () => {
    assert.deepEqual(matchOpenCodePresentedOutcomes(capture, context), presented)
  })
  await t.test("Objective is still required", () => {
    assert.deepEqual(
      matchOpenCodePresentedOutcomes(
        capture,
        context.replace("  Objective: No result or error detail\n", "")
      ),
      []
    )
  })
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
