import assert from "node:assert/strict"
import { test } from "node:test"

import { validateJsonSchemaValue } from "@deepseek-ai/dsh-tools"

import * as openCodePresenters from "../packages/opencode/src/job-presenters.js"
import {
  buildParallelStatus,
  buildPsText,
  createInvocationContext,
  JOB_BOARD_ACK,
  JobBoard,
} from "../packages/core/src/index.js"
import { registerDshTools } from "../packages/dsh/dist/host/register-tools.js"

const {
  buildOpenCodeJobBoardContext,
  buildOpenCodeParallelStatus,
  matchOpenCodePresentedOutcomes,
} = openCodePresenters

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

function opencodeInvocation(parentSessionId = "parent-1") {
  return createInvocationContext({
    principal: {
      host: "opencode",
      profileId: "profile-a",
      sessionId: "local",
      kind: "local",
    },
    scope: { host: "opencode", profileId: "profile-a", parentSessionId },
  })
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
    profileId: "profile-a",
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

test("a minimal Board-like object yields the shared status shape without snapshot()", () => {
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
  const invocation = opencodeInvocation()
  const coreStatus = buildParallelStatus(board, invocation)
  assert.equal(coreStatus.schemaVersion, 1)
  assert.match(coreStatus.scopeProjectionHash, /^[0-9a-f]{64}$/)
  assert.equal(coreStatus.total, 0)
  assert.deepEqual(coreStatus.tasks, [])
  assert.equal("revision" in coreStatus, false)
  assert.equal(buildPsText(board, invocation), "No background tasks.")
  const status = buildOpenCodeParallelStatus(board, invocation)
  assert.deepEqual(status, {
    ...coreStatus,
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

test("top-level OpenCode diagnostics are sanitized and never carry raw store evidence", () => {
  const board = {
    revision: 1,
    now: () => 1_000,
    list: () => [],
    diagnostics: [
      {
        code: "ERR_JOB_STORE_WRITE",
        operation: "save",
        message:
          "write /home/secret/project failed for https://api.example.com?token=sup3r-s3cret-token Authorization: Bearer sup3r-s3cret-token",
        cause: new Error("EACCES: permission denied, open '/home/secret/project/job-board.json'"),
        filePath: "/home/secret/project/job-board.json",
        occurrences: 1,
        lastAt: 900,
      },
    ],
  }
  const invocation = opencodeInvocation()
  const baseline = buildOpenCodeParallelStatus(board, invocation)
  assert.equal(baseline.diagnostics.length, 1)
  assert.equal(baseline.diagnostics[0].code, "ERR_JOB_STORE_WRITE")
  assert.equal(baseline.diagnostics[0].operation, "save")
  assert.equal(baseline.diagnostics[0].message.includes("sup3r-s3cret-token"), false)
  assert.equal(baseline.diagnostics[0].message.includes("api.example.com"), false)
  assert.equal(baseline.diagnostics[0].message.includes("/home/secret"), false)
  assert.equal(JSON.stringify(baseline).includes("cause"), false)
  assert.equal(JSON.stringify(baseline).includes("filePath"), false)

  const withCandidate = buildOpenCodeParallelStatus(board, invocation, [
    {
      code: "ERR_CANDIDATE_HOST_UNSUPPORTED",
      parentSessionId: "candidate-parent",
      message: "candidate recovery is paused for https://api.example.com?token=sup3r-s3cret-token",
      occurrences: 2,
      payload: { text: "must never leak" },
    },
  ])
  assert.deepEqual(
    withCandidate.diagnostics.map((diagnostic) => diagnostic.code),
    ["ERR_JOB_STORE_WRITE", "ERR_CANDIDATE_HOST_UNSUPPORTED"]
  )
  assert.equal(withCandidate.diagnostics[1].message.includes("sup3r-s3cret-token"), false)
  assert.equal(JSON.stringify(withCandidate).includes("must never leak"), false)
  assert.equal(JSON.stringify(withCandidate).includes("candidate-parent"), false)
})

test("OpenCode status is exactly the shared Core DTO with no legacy alias fields", () => {
  const resultSummary = "legacy-λ-result\n".repeat(100)
  const board = new JobBoard({
    profileId: "profile-a",
    clock: () => 1_000,
    idGenerator: () => "job-1",
  })
  const job = board.registerLaunch({
    host: "opencode",
    hostTaskId: "host-task-1",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "Preserve the complete result",
  })
  board.markTerminal(job.id, { state: "completed", resultSummary })
  const before = board.snapshot()

  const status = buildOpenCodeParallelStatus(board, opencodeInvocation("parent-1"))
  const core = buildParallelStatus(board, opencodeInvocation("parent-1"))
  const task = status.tasks[0]

  assert.deepEqual(status.tasks, core.tasks, "the model-facing status is the Core DTO")
  assert.equal(task.resultPreview, resultSummary)
  assert.equal(task.executionState, "completed")
  assert.equal(task.notificationState, "pending")
  // The removed compatibility projections must not come back.
  for (const legacy of ["task_id", "state", "elapsed_s", "result", "resultSummary"]) {
    assert.equal(legacy in task, false, `${legacy} must not be a public field`)
  }
  assert.equal("hostTaskId" in task, false)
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
    "- gen-3 / core-active / general / running",
    "  Objective: Keep working",
    "",
    "#### Pending outcomes",
    "- exp-1 / core-result / explore / completed",
    "  Objective: Produce result",
    `  Result: ${"r".repeat(500)}`,
    "- tes-2 / core-error / test / error",
    "  Objective: Report failure",
    "  Error: captured failure",
    "",
    "Acknowledge completed jobs before your final response.",
  ].join("\n")

  assert.equal(
    buildOpenCodeJobBoardContext(board, opencodeInvocation("parent-1"), capture),
    expectedCaptured
  )

  const expectedUncaptured = [
    "### Background Job Board",
    "SENTINEL: omagents-job-board-v1",
    "Do not poll running jobs. Wait for hook-driven completion notifications.",
    "",
    "#### Running",
    "- gen-3 / core-active / general / running",
    "  Objective: Keep working",
    "",
    "#### Pending outcomes",
    "- exp-1 / core-result / explore / completed",
    "  Objective: Produce result",
    `  Result: ${"r".repeat(500)}`,
    "",
    "Acknowledge completed jobs before your final response.",
  ].join("\n")
  assert.equal(
    buildOpenCodeJobBoardContext(board, opencodeInvocation("parent-1")),
    expectedUncaptured
  )
})

test("OpenCode outcome matching requires every complete captured block", async (t) => {
  const { board, capture, failure, result } = createOpenCodeCaptureHarness()
  const context = buildOpenCodeJobBoardContext(board, opencodeInvocation("parent-1"), capture)
  const all = capture.outcomes.map(({ job, fingerprint }) => ({ jobId: job.id, fingerprint }))
  const resultOnly = all.filter(({ jobId }) => jobId === result.id)
  const errorOnly = all.filter(({ jobId }) => jobId === failure.id)
  const cases = [
    { name: "complete captured text", text: context, expected: all },
    {
      name: "result identifying row removed",
      text: context.replace("- exp-1 / core-result / explore / completed\n", ""),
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
      text: context.replace("- tes-2 / core-error / test / error\n", ""),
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
      assert.deepEqual(
        matchOpenCodePresentedOutcomes(capture, text, opencodeInvocation("parent-1")),
        expected
      )
    })
  }
})

test("OpenCode outcome matching rejects reordered blocks and a missing or altered final ACK", async (t) => {
  const { board, capture } = createOpenCodeCaptureHarness()
  const context = buildOpenCodeJobBoardContext(board, opencodeInvocation("parent-1"), capture)
  const resultRow = "- exp-1 / core-result / explore / completed\n"
  const errorRow = "- tes-2 / core-error / test / error\n"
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
    assert.deepEqual(
      matchOpenCodePresentedOutcomes(capture, reordered, opencodeInvocation("parent-1")),
      []
    )
  })
  await t.test("missing final ACK returns no evidence", () => {
    assert.deepEqual(
      matchOpenCodePresentedOutcomes(
        capture,
        context.slice(0, acknowledgementStart),
        opencodeInvocation("parent-1")
      ),
      []
    )
  })
  await t.test("altered final ACK returns no evidence", () => {
    assert.deepEqual(
      matchOpenCodePresentedOutcomes(
        capture,
        context.slice(0, acknowledgementStart) + `X${JOB_BOARD_ACK.slice(1)}`,
        opencodeInvocation("parent-1")
      ),
      []
    )
  })
})

test("OpenCode outcome matching validates the terminal ACK before collecting evidence", async (t) => {
  const { board, capture } = createOpenCodeCaptureHarness()
  const context = buildOpenCodeJobBoardContext(board, opencodeInvocation("parent-1"), capture)
  const endMarker = "<!-- omagents-job-board-end -->"
  const all = capture.outcomes.map(({ job, fingerprint }) => ({ jobId: job.id, fingerprint }))
  const errorRow = "- tes-2 / core-error / test / error\n"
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
      assert.deepEqual(
        matchOpenCodePresentedOutcomes(capture, text, opencodeInvocation("parent-1")),
        expected
      )
    })
  }
})

test("OpenCode outcome matching rejects unrelated or prefix-only text", async (t) => {
  const { board, capture, failure, longResult } = createOpenCodeCaptureHarness()
  const context = buildOpenCodeJobBoardContext(board, opencodeInvocation("parent-1"), capture)
  const otherCapture = board.captureCurrentDelivery("parent-2")
  const errorOnly = capture.outcomes
    .filter(({ job }) => job.id === failure.id)
    .map(({ job, fingerprint }) => ({ jobId: job.id, fingerprint }))
  const cases = [
    {
      name: "active-only text",
      text: buildOpenCodeJobBoardContext(board, opencodeInvocation("parent-1"), {
        active: capture.active,
        outcomes: [],
      }),
      expected: [],
    },
    {
      name: "another parent's captured text",
      text: buildOpenCodeJobBoardContext(board, opencodeInvocation("parent-2"), otherCapture),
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
      assert.deepEqual(
        matchOpenCodePresentedOutcomes(capture, text, opencodeInvocation("parent-1")),
        expected
      )
    })
  }
})

test("OpenCode outcome matching accepts a terminal row with only its Objective", async (t) => {
  const board = new JobBoard({
    profileId: "profile-a",
    clock: () => 1_000,
    idGenerator: () => "core-detail-free",
  })
  const job = board.registerLaunch(
    launch({
      host: "opencode",
      hostTaskId: "host-detail-free",
      description: "No result or error detail",
    })
  )
  board.markTerminal(job.id, { state: "completed" })
  const capture = board.captureCurrentDelivery("parent-1")
  const context = buildOpenCodeJobBoardContext(board, opencodeInvocation("parent-1"), capture)
  const presented = [{ jobId: job.id, fingerprint: capture.outcomes[0].fingerprint }]

  assert.equal(context.includes("  Result:"), false)
  assert.equal(context.includes("  Error:"), false)
  await t.test("row and Objective are sufficient", () => {
    assert.deepEqual(
      matchOpenCodePresentedOutcomes(capture, context, opencodeInvocation("parent-1")),
      presented
    )
  })
  await t.test("Objective is still required", () => {
    assert.deepEqual(
      matchOpenCodePresentedOutcomes(
        capture,
        context.replace("  Objective: No result or error detail\n", ""),
        opencodeInvocation("parent-1")
      ),
      []
    )
  })
})

test("DSH closed parallel_status schema accepts every retained event history state", async (t) => {
  await t.test("event-free Board", async () => {
    const board = new JobBoard({
      profileId: "default",
      clock: () => 1_000,
      idGenerator: () => "dsh-job-legacy",
    })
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

test("OpenCode status and context never reveal internal evidence or legacy aliases", () => {
  const board = new JobBoard({
    profileId: "profile-a",
    clock: () => 1_000,
    idGenerator: () => "job-audit",
  })
  const job = board.registerLaunch({
    host: "opencode",
    hostTaskId: "native-child-handle",
    childName: "native-child-name",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "Inspect the project",
    launch: {
      launchKey: "launch-key-secret",
      requestHash: "request-hash-secret",
      hostAttemptId: "attempt-secret",
      nativeProcess: "not_created",
    },
  })
  const error = new Error(
    "spawn failed at /home/secret/project/main.js for https://api.example.com/v1?token=sup3r-s3cret-token"
  )
  error.code = "E_SPAWN"
  error.stack = "native-stack-frame"
  board.markTerminal(job.id, { state: "failed", error })

  const invocation = opencodeInvocation("parent-1")
  const status = buildOpenCodeParallelStatus(board, invocation)
  const task = status.tasks[0]
  assert.equal(task.executionState, "failed")
  assert.equal(task.notificationState, "pending")
  assert.equal(task.error.code, "E_SPAWN")
  for (const legacy of ["task_id", "state", "elapsed_s", "result"]) {
    assert.equal(legacy in task, false, `${legacy} must not be a public field`)
  }

  const context = buildOpenCodeJobBoardContext(board, invocation)
  const tui = openCodePresenters.buildTuiState(board)
  const legacyState = JSON.stringify({ status, context, tui })
  for (const secret of [
    "native-child-handle",
    "native-child-name",
    "launch-key-secret",
    "request-hash-secret",
    "attempt-secret",
    "/home/secret",
    "sup3r-s3cret-token",
    "native-stack-frame",
  ]) {
    assert.equal(legacyState.includes(secret), false, `${secret} must not leak`)
  }
  assert.equal("hostTaskId" in task, false)
  assert.equal("launch" in task, false)
  assert.equal("reaping" in task, false)
  assert.equal("revision" in task, false)
  assert.ok(context.startsWith("### Background Job Board"))
  assert.ok(context.includes(job.alias))
  // The human TUI projection keeps its display vocabulary deliberately.
  assert.equal(tui.jobs[0].state, "error")
})
