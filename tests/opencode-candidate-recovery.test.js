import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  canonicalJson,
  CHECKPOINT_MANIFEST_KEY,
  CHECKPOINT_VALUE_BUDGET_BYTES,
  checkpointShardKey,
  JobBoard,
  JsonJobStore,
  parseEventSegment,
  validateCheckpoint,
} from "@omagents/core"
import { setupParallelV2 } from "../packages/opencode/src/parallel.js"
import { createCheckpointAdapter } from "../packages/opencode/src/durable-v2/checkpoint-adapter.js"
import { createDurableV2Controller } from "../packages/opencode/src/durable-v2/controller.js"
import { hashRequestMessage } from "../packages/opencode/src/durable-v2/request-proof.js"
import { removeTempProfile } from "./remove-temp-profile.js"

const REQUEST_HASH_ALGORITHM = "opencode-request-message-sha256-v1"
const SENTINEL = "SENTINEL: omagents-job-board-v1"
const testStates = new WeakMap()

function deferred() {
  let resolve
  let reject
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function temporaryStore(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-v2-shared-candidate-"))
  testStates.set(t, { cleanups: [] })
  t.after(async () => {
    const state = testStates.get(t)
    for (const cleanup of state.cleanups.reverse()) await cleanup?.()
    await removeTempProfile(directory)
  })
  const boardPath = path.join(directory, "omagents", "job-board.json")
  fs.mkdirSync(path.dirname(boardPath), { recursive: true })
  return boardPath
}

function eventChannel() {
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
          while (!signal?.aborted || queue.length > 0) {
            if (queue.length > 0) {
              yield queue.shift()
              continue
            }
            await new Promise((resolve) => waiters.add(resolve))
          }
        },
      }
    },
  }
}

function makeContext(filePath) {
  const captured = { tools: new Map(), toolHooks: {}, sessionHooks: {} }
  const events = eventChannel()
  const interruptions = []
  const ctx = {
    omagents: {
      jobStorePath: filePath,
      tuiStatePath: path.join(path.dirname(filePath), "tui-state.json"),
    },
    tool: {
      transform: async (callback) =>
        callback({ add: (tool) => captured.tools.set(tool.name, tool) }),
      hook: async (name, callback) => (captured.toolHooks[name] ||= []).push(callback),
    },
    session: {
      hook: async (name, callback) => (captured.sessionHooks[name] ||= []).push(callback),
      get: async ({ sessionID }) => ({ id: sessionID, status: "running" }),
      interrupt: async (request) => {
        interruptions.push(request)
        return { interrupted: true }
      },
      prompt: async () => {},
    },
    command: { list: async () => [], transform: async () => {} },
    event: { subscribe: events.subscribe },
  }
  return { ctx, captured, events, interruptions }
}

function makeCandidateHost(onSynthetic) {
  const calls = []
  const host = {
    hostVersion: "host-a",
    capabilities: {
      successfulPrimaryHash: REQUEST_HASH_ALGORITHM,
      typedCapacityErrors: true,
    },
    modelRef: "model-a",
    compactionEpoch: "epoch-a",
    getModelRef() {
      return this.modelRef
    },
    getCompactionEpoch() {
      return this.compactionEpoch
    },
    async synthetic(input) {
      calls.push(structuredClone(input))
      if (onSynthetic) return onSynthetic(input, calls.length)
      return { messageId: `message-${calls.length}` }
    },
  }
  return { host, calls }
}

async function startRuntime(t, filePath, options = {}) {
  const current = makeContext(filePath)
  const controllers = []
  const clients = []
  const setupOptions = {
    onBoardServiceClient: (client) => clients.push(client),
  }
  if (Object.hasOwn(options, "candidateHost")) {
    setupOptions.candidateHost = options.candidateHost
    setupOptions.onCandidateController = (controller) => controllers.push(controller)
  }
  const cleanup = await setupParallelV2(current.ctx, setupOptions)
  testStates.get(t).cleanups.push(cleanup)
  return {
    ...current,
    cleanup,
    controllers,
    controller: controllers[0],
    client: clients.at(-1),
  }
}

async function launch(captured, { child, parent, status = "running", followUp = false, output }) {
  captured.lastParent = parent
  await captured.toolHooks["execute.before"][0]({
    tool: "subagent",
    sessionID: parent,
    id: `call-${child}-${followUp ? "follow-up" : "initial"}`,
    input: {
      agent: "explore",
      description: `work ${child}`,
      prompt: `work ${child}`,
      ...(followUp ? { sessionID: child } : {}),
    },
  })
  await captured.toolHooks["execute.after"][0]({
    tool: "subagent",
    sessionID: parent,
    id: `call-${child}-${followUp ? "follow-up" : "initial"}`,
    status: "completed",
    result: {
      metadata: { sessionID: child, status },
      output: { output },
    },
  })
}

function completionNotice(child, state = "completed", body = "done", origin = "synthetic") {
  const message = { role: "user" }
  const part = {
    type: "text",
    text: `<subagent sessionID="${child}" state="${state}" description="job">${body}</subagent>`,
  }
  if (origin === "synthetic" || origin === "part-synthetic") part.synthetic = true
  if (origin === "synthetic") message.synthetic = true
  if (origin === "native" || origin === "part-native") part.origin = "native"
  if (origin === "native") message.origin = "native"
  if (origin === "human") {
    message.origin = "human"
    part.synthetic = false
  }
  message.content = [part]
  return message
}

async function renderContext(captured, sessionID, text, extraMessages = [], options = {}) {
  const event = {
    sessionID,
    system: [],
    messages: [...extraMessages, { role: "user", content: [{ type: "text", text }] }],
    ...options,
  }
  await captured.sessionHooks.context.at(-1)(event)
  return event
}

async function status(captured, sessionID = captured.lastParent ?? "parent-1") {
  const result = await captured.tools.get("parallel_status").execute({}, { sessionID })
  return JSON.parse(result.content)
}

function readStore(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"))
}

function deliveries(filePath, parentSessionId) {
  return (readStore(filePath).deliveries || [])
    .filter((event) => event.parentSessionId === parentSessionId)
    .sort((left, right) => left.semanticRevision - right.semanticRevision)
}

async function waitFor(predicate, message = "condition") {
  // Persistence is asynchronous and CI runners (especially Windows) can pause
  // longer than a few hundred milliseconds between the write and the read.
  const deadline = Date.now() + 15_000
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() >= deadline) assert.fail(`Timed out waiting for ${message}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function turn() {
  await new Promise((resolve) => setImmediate(resolve))
}

function taskStatus(all, child) {
  return all.tasks.find(
    (job) => job.id === child || job.alias === child || job.description === `work ${child}`
  )
}

function currentAttempt(filePath, parentSessionId, eventId, segmentIndex = 0) {
  const event = deliveries(filePath, parentSessionId).find((entry) => entry.eventId === eventId)
  assert.ok(event, `missing ${eventId}`)
  const segment = event.segments[segmentIndex]
  const attempt = segment.attempts.find((entry) => entry.attemptId === segment.currentAttemptId)
  assert.ok(attempt, `missing current attempt for ${eventId}`)
  return { event, segment, attempt }
}

function deliveredHuman(parentSessionId, id, text = "human turn", overrides = {}) {
  return {
    type: "session.inbox.delivered",
    sessionID: parentSessionId,
    message: { id, role: "user", parts: [{ type: "text", text }] },
    ...overrides,
  }
}

function contextHuman(id, text = "human turn") {
  return {
    id,
    role: "user",
    parts: [{ type: "text", text }],
    content: [{ type: "text", text }],
  }
}

test("candidate and legacy parents keep separate injection, acknowledgement, and native interruption", async (t) => {
  const filePath = temporaryStore(t)
  const fake = makeCandidateHost()
  const current = await startRuntime(t, filePath, { candidateHost: fake.host })
  const parentA = "candidate-parent"
  const parentB = "legacy-parent"
  const acknowledgeCalls = []
  const originalAcknowledge = current.client.board.acknowledgePresentedOutcomes
  t.mock.method(
    current.client.board,
    "acknowledgePresentedOutcomes",
    function (parentSessionId, entries) {
      acknowledgeCalls.push({ parentSessionId, entries: structuredClone(entries) })
      return originalAcknowledge.call(this, parentSessionId, entries)
    }
  )
  const presentationCalls = []
  const originalObservePresentedOutcomes = current.client.board.observePresentedOutcomes
  t.mock.method(
    current.client.board,
    "observePresentedOutcomes",
    function (parentSessionId, entries) {
      presentationCalls.push({ parentSessionId, entries })
      return originalObservePresentedOutcomes.call(this, parentSessionId, entries)
    }
  )

  await launch(current.captured, { child: "candidate-initial", parent: parentA })
  await launch(current.captured, { child: "legacy-child", parent: parentB })
  await current.controller.activate(parentA)
  assert.equal(
    readStore(filePath).parents.find((p) => p.parentSessionId === parentB).mode,
    "legacy"
  )

  const candidate = await renderContext(current.captured, parentA, "candidate turn", [
    completionNotice("candidate-initial", "completed", "candidate result"),
  ])
  const legacy = await renderContext(current.captured, parentB, "legacy turn", [
    completionNotice("legacy-child", "completed", "legacy result"),
  ])
  const candidateText = candidate.messages
    .flatMap((message) => message.content || [])
    .map((part) => part.text)
    .join("\n")
  const legacyBoard = legacy.messages.at(-1).content.find((part) => part.text?.includes(SENTINEL))
  assert.ok(!candidateText.includes(SENTINEL), "candidate never receives the transient Board")
  assert.ok(legacyBoard?.text.includes("legacy result"), "legacy Board remains byte-rendered")
  assert.ok(
    candidate.system.some((part) => part.text?.includes("greatest semantic revision")),
    "candidate receives durable instructions"
  )
  assert.ok(
    legacy.system.every((part) => !part.text?.includes("greatest semantic revision")),
    "legacy never receives candidate instructions"
  )

  await launch(current.captured, { child: "candidate-interrupted", parent: parentA })
  await renderContext(current.captured, parentA, "interrupt turn", [
    completionNotice("candidate-interrupted", "interrupted", "native interruption"),
  ])
  await waitFor(
    async () =>
      taskStatus(await status(current.captured, parentA), "candidate-interrupted")
        ?.executionState === "interrupted",
    "candidate native interrupted state"
  )
  assert.equal(
    taskStatus(await status(current.captured, parentA), "candidate-initial").executionState,
    "completed"
  )
  assert.equal(
    deliveries(filePath, parentA).find((event) => event.kind === "terminal" && event.jobId)?.state,
    "pending",
    "native notices create but cannot acknowledge OmAgents events"
  )

  current.events.push({ type: "session.idle", data: { sessionID: parentA } })
  current.events.push({ type: "session.idle", data: { sessionID: parentB } })
  await waitFor(
    async () =>
      taskStatus(await status(current.captured, parentB), "legacy-child")?.notificationState ===
      "acknowledged",
    "legacy ordinary-idle acknowledgement"
  )
  assert.equal(acknowledgeCalls.length, 1, "legacy idle makes one conditional acknowledgement call")
  assert.equal(acknowledgeCalls[0].parentSessionId, parentB)
  assert.deepEqual(acknowledgeCalls[0].entries, presentationCalls[0].entries)
  assert.equal(
    presentationCalls.length,
    1,
    "only the legacy parent observes transient Board presentation"
  )
  assert.equal(presentationCalls[0].parentSessionId, parentB)
  assert.ok(presentationCalls[0].entries.length > 0, "legacy presentation contains outcomes")
  for (const entry of presentationCalls[0].entries) {
    assert.deepEqual(Object.keys(entry).sort(), ["fingerprint", "jobId"])
    assert.equal(typeof entry.jobId, "string")
    assert.ok(entry.jobId.length > 0)
    assert.equal(typeof entry.fingerprint, "string")
    assert.ok(entry.fingerprint.length > 0)
  }
  assert.equal(
    taskStatus(await status(current.captured), "candidate-initial").executionState,
    "completed"
  )
  assert.ok(deliveries(filePath, parentA).every((event) => event.state !== "acknowledged"))
})

test("candidate instructions are constant and only primary contexts observe candidates", async (t) => {
  const filePath = temporaryStore(t)
  const fake = makeCandidateHost()
  const current = await startRuntime(t, filePath, { candidateHost: fake.host })
  const parent = "constant-prompt-parent"
  await current.controller.activate(parent)
  const { DURABLE_V2_SYSTEM_PROMPT } =
    await import("../packages/opencode/src/durable-v2/instructions.js")

  const first = await renderContext(current.captured, parent, "first")
  const firstSystem = structuredClone(first.system)
  const second = await renderContext(current.captured, parent, "second")
  assert.deepEqual(second.system, firstSystem)
  assert.equal(second.system.filter((part) => part.text === DURABLE_V2_SYSTEM_PROMPT).length, 1)
  assert.match(DURABLE_V2_SYSTEM_PROMPT, /greatest semantic revision/i)
  assert.match(DURABLE_V2_SYSTEM_PROMPT, /ordered historical transport fragments/i)
  assert.match(DURABLE_V2_SYSTEM_PROMPT, /derived checkpoint/i)
  assert.match(DURABLE_V2_SYSTEM_PROMPT, /inert/i)
  assert.match(DURABLE_V2_SYSTEM_PROMPT, /parent-mismatched/i)
  assert.match(DURABLE_V2_SYSTEM_PROMPT, /forked/i)
  assert.match(DURABLE_V2_SYSTEM_PROMPT, /parallel_status[\s\S]*authoritative fresh read/i)
  assert.ok(!DURABLE_V2_SYSTEM_PROMPT.includes(parent))

  const observations = []
  const observe = current.controller.observeContext
  current.controller.observeContext = (input) => {
    observations.push(input)
    return observe(input)
  }
  for (const requestKind of ["compaction", "title", "generate"]) {
    const event = await renderContext(current.captured, parent, requestKind, [], { requestKind })
    assert.equal(event.system.filter((part) => part.text === DURABLE_V2_SYSTEM_PROMPT).length, 0)
  }
  assert.equal(observations.length, 0)
  await renderContext(current.captured, parent, "ordinary primary")
  assert.deepEqual(
    observations.map((entry) => entry.requestKind),
    ["primary"]
  )
})

test("shared storage owns one controller and nonfinal cleanup leaves the other setup operational", async (t) => {
  const filePath = temporaryStore(t)
  const blocked = deferred()
  const fake = makeCandidateHost((input, count) =>
    count === 1 ? blocked.promise : { messageId: `shared-message-${count}` }
  )
  const first = await startRuntime(t, filePath, { candidateHost: fake.host })
  const second = await startRuntime(t, filePath, { candidateHost: fake.host })
  assert.strictEqual(first.controller, second.controller)
  await launch(first.captured, { child: "shared-child", parent: "shared-parent" })

  const activation = first.controller.activate("shared-parent")
  await waitFor(() => fake.calls.length === 1, "first shared admission")
  const followUp = second.controller.trigger("shared-parent", "human-message")
  await second.cleanup()
  assert.equal(fake.calls.length, 1, "another setup cannot create a competing dispatcher")
  blocked.resolve({ messageId: "shared-message-1" })
  await Promise.all([activation, followUp])

  await launch(first.captured, { child: "after-nonfinal-cleanup", parent: "shared-parent" })
  await waitFor(
    async () =>
      taskStatus(await status(first.captured), "after-nonfinal-cleanup")?.executionState ===
      "running",
    "remaining setup after nonfinal cleanup"
  )
  assert.equal(readStore(filePath).jobs.length, 2)
})

test("an unavailable Board Service rejects candidate activation with the durable-store code and fails closed", async (t) => {
  const filePath = temporaryStore(t)
  // A directory where the snapshot belongs makes the service unavailable; the
  // adapter must fail closed instead of exposing an in-memory legacy Board.
  await removeTempProfile(path.dirname(filePath))
  fs.mkdirSync(filePath, { recursive: true })
  const fake = makeCandidateHost()
  const current = await startRuntime(t, filePath, { candidateHost: fake.host })

  await assert.rejects(current.controller.activate("memory-parent"), {
    code: "ERR_DURABLE_STORE_REQUIRED",
  })
  await assert.rejects(current.controller.trigger("memory-parent", "human-message"), {
    code: "ERR_DURABLE_STORE_REQUIRED",
  })
  await launch(current.captured, { child: "legacy-memory-child", parent: "legacy-memory-parent" })
  const legacy = await renderContext(current.captured, "legacy-memory-parent", "closed service")
  assert.equal(
    legacy.messages.at(-1).content.some((part) => part.text?.includes(SENTINEL)),
    false,
    "no in-memory Board is fabricated when the service is unavailable"
  )
  const projected = await status(current.captured, "legacy-memory-parent")
  assert.equal(projected.total, 0)
  assert.ok(
    projected.diagnostics.some((diagnostic) => diagnostic.code === "ERR_OPENCODE_BOARD_NON_DURABLE")
  )
  assert.equal(fake.calls.length, 0, "an unavailable service never dispatches candidate events")
})

test("a missing port pauses an existing candidate and supported reattachment resumes without reprojection", async (t) => {
  const filePath = temporaryStore(t)
  const parent = "reattach-parent"
  const original = makeCandidateHost()
  const seeded = await startRuntime(t, filePath, { candidateHost: original.host })
  await launch(seeded.captured, { child: "reattach-child", parent })
  await seeded.controller.activate(parent)
  await renderContext(seeded.captured, parent, "terminal", [
    completionNotice("reattach-child", "completed", "persisted result"),
  ])
  const seededEvents = deliveries(filePath, parent)
  const originalAttempt = currentAttempt(filePath, parent, seededEvents[0].eventId)
  seeded.events.push({
    type: "session.inbox.delivered",
    sessionID: parent,
    message: {
      id: originalAttempt.attempt.messageId,
      role: "user",
      parts: [{ type: "text", text: original.calls[0].text }],
    },
  })
  await waitFor(
    () => currentAttempt(filePath, parent, seededEvents[0].eventId).event.state === "injected",
    "seeded injected delivery"
  )
  const activatedAt = readStore(filePath).parents.find(
    (p) => p.parentSessionId === parent
  ).activatedAt
  await seeded.cleanup()

  const paused = await startRuntime(t, filePath)
  const pausedBefore = deliveries(filePath, parent)
  const pausedContext = await renderContext(paused.captured, parent, "paused turn")
  assert.ok(
    pausedContext.messages.every((message) =>
      (message.content || []).every((part) => !part.text?.includes(SENTINEL))
    )
  )
  paused.events.push({ type: "session.idle", data: { sessionID: parent } })
  await turn()
  const pausedStatus = await status(paused.captured, parent)
  assert.equal(
    pausedStatus.diagnostics.filter((entry) => entry.code === "ERR_CANDIDATE_HOST_UNSUPPORTED")
      .length,
    1
  )
  assert.deepEqual(deliveries(filePath, parent), pausedBefore)
  assert.equal(pausedStatus.tasks[0].resultPreview, "persisted result")

  const attached = makeCandidateHost()
  const recovered = await startRuntime(t, filePath, { candidateHost: attached.host })
  await waitFor(() => attached.calls.length > 0, "supported reattachment admission")
  assert.equal(
    readStore(filePath).parents.find((p) => p.parentSessionId === parent).activatedAt,
    activatedAt
  )
  assert.deepEqual(
    deliveries(filePath, parent).map((event) => event.semanticRevision),
    seededEvents.map((event) => event.semanticRevision)
  )
  assert.ok(
    deliveries(filePath, parent).every((event) => ["pending", "injected"].includes(event.state)),
    "pending/injected delivery state is retained rather than reset to legacy"
  )
})

test("unsupported attachment does not stick when a supported host later resumes paused setups", async (t) => {
  const filePath = temporaryStore(t)
  const parent = "unsupported-then-supported-parent"
  const original = makeCandidateHost()
  const seeded = await startRuntime(t, filePath, { candidateHost: original.host })
  await launch(seeded.captured, { child: "unsupported-seeded-child", parent })
  await seeded.controller.activate(parent)
  await waitFor(() => original.calls.length === 1, "seeded candidate admission")
  const activatedAt = readStore(filePath).parents.find(
    (entry) => entry.parentSessionId === parent
  ).activatedAt
  await seeded.cleanup()

  const paused = await startRuntime(t, filePath, { candidateHost: {} })
  const supported = makeCandidateHost()
  await startRuntime(t, filePath, { candidateHost: supported.host })
  await waitFor(() => supported.calls.length === 1, "supported reattachment admission")

  await launch(paused.captured, { child: "already-paused-setup-child", parent })
  await waitFor(
    () => supported.calls.length === 2,
    "admission requested by the already-paused setup"
  )
  assert.equal(
    readStore(filePath).parents.find((entry) => entry.parentSessionId === parent).activatedAt,
    activatedAt,
    "supported reattachment does not reproject candidate activation"
  )
})

test("nonfinal cleanup detaches only its own distinct host attachment", async (t) => {
  const filePath = temporaryStore(t)
  const parent = "distinct-host-cleanup-parent"
  const firstHost = makeCandidateHost()
  const secondHost = makeCandidateHost()
  const first = await startRuntime(t, filePath, { candidateHost: firstHost.host })
  await first.controller.activate(parent)
  const second = await startRuntime(t, filePath, { candidateHost: secondHost.host })

  await launch(second.captured, { child: "current-host-child", parent })
  await waitFor(
    () => firstHost.calls.length + secondHost.calls.length === 1,
    "first distinct-host admission"
  )
  assert.equal(secondHost.calls.length, 1, "the newly attached host owns current admissions")
  assert.equal(firstHost.calls.length, 0)

  await first.cleanup()
  await launch(second.captured, { child: "after-first-cleanup-child", parent })
  await waitFor(
    () => firstHost.calls.length + secondHost.calls.length === 2,
    "admission after nonfinal first-host cleanup"
  )
  assert.equal(
    secondHost.calls.length,
    2,
    "cleaning up the older setup cannot detach the current distinct host"
  )
  assert.equal(firstHost.calls.length, 0)
})

test("candidate launch, terminal, and real backfill commit before dispatch and follow-ups stay native-only", async (t) => {
  const filePath = temporaryStore(t)
  const parent = "semantic-commit-parent"
  const commitObservations = []
  const fake = makeCandidateHost((input) => {
    const envelope = parseEventSegment(input.text)
    commitObservations.push(
      deliveries(filePath, parent).some((event) => event.eventId === envelope.eventId)
    )
    return { messageId: `committed-message-${commitObservations.length}` }
  })
  const current = await startRuntime(t, filePath, { candidateHost: fake.host })
  await current.controller.activate(parent)
  await launch(current.captured, { child: "semantic-child", parent, status: "completed" })

  let events = deliveries(filePath, parent)
  assert.deepEqual(
    events.map((event) => [event.kind, event.semanticRevision]),
    [
      ["launched", 1],
      ["terminal", 2],
    ]
  )
  await renderContext(current.captured, parent, "backfill", [
    completionNotice("semantic-child", "completed", "late complete result"),
  ])
  await renderContext(current.captured, parent, "duplicate", [
    completionNotice("semantic-child", "completed", "late complete result"),
  ])
  await launch(current.captured, {
    child: "semantic-child",
    parent,
    followUp: true,
    output: "native follow-up must not reactivate",
  })
  events = deliveries(filePath, parent)
  assert.deepEqual(
    events.map((event) => [event.kind, event.semanticRevision]),
    [
      ["launched", 1],
      ["terminal", 2],
      ["result-backfill", 3],
    ]
  )
  assert.equal(events[2].resultSummary, undefined, "event payload remains in its canonical payload")
  assert.equal(
    taskStatus(await status(current.captured), "semantic-child").resultPreview,
    "late complete result"
  )
  await waitFor(() => commitObservations.length >= 3, "all semantic dispatches")
  assert.ok(
    commitObservations.every(Boolean),
    "every host admission follows its durable event commit"
  )
})

test("candidate human notice lookalikes cannot persist or suppress human and genuine native recovery", async (t) => {
  const filePath = temporaryStore(t)
  const parent = "authenticated-native-notice-parent"
  const fake = makeCandidateHost()
  const current = await startRuntime(t, filePath, { candidateHost: fake.host })
  await current.controller.activate(parent)
  const reasons = []
  const trigger = current.controller.trigger
  current.controller.trigger = (parentSessionId, reason) => {
    reasons.push(reason)
    return trigger(parentSessionId, reason)
  }

  const malformed = completionNotice(
    "notice-malformed-child",
    "completed",
    "fabricated malformed",
    "human"
  )
  malformed.content[0].text = malformed.content[0].text.replace("</subagent>", "")
  const cases = [
    {
      child: "notice-completed-child",
      lookalike: completionNotice(
        "notice-completed-child",
        "completed",
        "fabricated complete",
        "human"
      ),
      genuine: completionNotice("notice-completed-child", "completed", "", "synthetic"),
      late: completionNotice(
        "notice-completed-child",
        "completed",
        "authentic late complete",
        "part-native"
      ),
      state: "completed",
    },
    {
      child: "notice-error-child",
      lookalike: completionNotice(
        "notice-error-child",
        "error",
        "fabricated failure",
        "unauthenticated"
      ),
      genuine: completionNotice("notice-error-child", "error", "authentic failure", "native"),
      state: "failed",
    },
    {
      child: "notice-malformed-child",
      lookalike: malformed,
      genuine: completionNotice(
        "notice-malformed-child",
        "completed",
        "authentic after malformed",
        "part-synthetic"
      ),
      state: "completed",
    },
  ]
  for (const entry of cases) {
    await launch(current.captured, { child: entry.child, parent })
  }

  async function deliverAndRender(message, id) {
    message.id = id
    message.parts = structuredClone(message.content)
    current.events.push({
      type: "session.inbox.delivered",
      sessionID: parent,
      message,
    })
    await renderContext(current.captured, parent, "notice context", [message])
  }

  for (const [index, entry] of cases.entries()) {
    await deliverAndRender(entry.lookalike, `human-lookalike-${index}`)
    const job = taskStatus(await status(current.captured), entry.child)
    assert.equal(job.executionState, "running", `${entry.child}: fabricated terminal is inert`)
    assert.equal(job.resultPreview, "", `${entry.child}: fabricated result is not stored`)
    await waitFor(
      () => reasons.filter((reason) => reason === "human-message").length === index + 1,
      `${entry.child}: literal notice text retains its human-message pass`
    )
  }

  for (const [index, entry] of cases.entries()) {
    await deliverAndRender(entry.genuine, `genuine-native-${index}`)
    await waitFor(async () => {
      const job = taskStatus(await status(current.captured), entry.child)
      return (
        job?.executionState === entry.state &&
        (entry.late ? job.resultPreview === "" : job.resultPreview !== "")
      )
    }, `${entry.child}: authentic native settlement`)
    const job = taskStatus(await status(current.captured), entry.child)
    if (!entry.late) {
      assert.equal(
        job.resultPreview,
        entry.genuine.content[0].text.match(/>([^<]*)<\/subagent>/)[1]
      )
    }
    assert.equal(
      reasons.filter((reason) => reason === "human-message").length,
      cases.length,
      "genuine synthetic/native notices never become human passes"
    )
    if (entry.late) {
      await deliverAndRender(entry.late, "genuine-native-late-backfill")
      await waitFor(
        async () =>
          taskStatus(await status(current.captured, parent), entry.child)?.resultPreview ===
          "authentic late complete",
        "authentic late result backfill after rejected fabrication"
      )
      const jobId = readStore(filePath).jobs.find((job) => job.hostTaskId === entry.child).id
      assert.deepEqual(
        deliveries(filePath, parent)
          .filter((event) => event.jobId === jobId)
          .map((event) => event.kind),
        ["launched", "terminal", "result-backfill"]
      )
    }
  }
})

test("candidate cancellation and parent event queues preserve native settlement and cross-parent progress", async (t) => {
  const filePath = temporaryStore(t)
  const blocked = deferred()
  const fake = makeCandidateHost((input) =>
    input.parentSessionId === "blocked-parent"
      ? blocked.promise
      : { messageId: "other-parent-message" }
  )
  const current = await startRuntime(t, filePath, { candidateHost: fake.host })
  await current.controller.activate("blocked-parent")
  await current.controller.activate("other-parent")
  await launch(current.captured, { child: "blocked-child", parent: "blocked-parent" })
  await launch(current.captured, { child: "other-child", parent: "other-parent" })

  const tracked = taskStatus(await status(current.captured, "blocked-parent"), "blocked-child")
  const accepted = await current.captured.tools
    .get("cancel_task")
    .execute({ task_id: tracked.alias }, { sessionID: "blocked-parent" })
  assert.match(accepted.content, /Cancellation requested/)
  assert.equal(
    taskStatus(await status(current.captured, "blocked-parent"), "blocked-child").executionState,
    "cancelling"
  )
  assert.ok(deliveries(filePath, "blocked-parent").some((event) => event.kind === "cancelling"))

  current.events.push({ type: "session.execution.succeeded", data: { sessionID: "other-child" } })
  await waitFor(
    async () =>
      taskStatus(await status(current.captured, "other-parent"), "other-child")?.executionState ===
      "completed",
    "unblocked parent native settlement"
  )
  current.events.push({
    type: "session.execution.interrupted",
    data: { sessionID: "blocked-child" },
  })
  await waitFor(
    async () =>
      taskStatus(await status(current.captured, "blocked-parent"), "blocked-child")
        ?.executionState === "interrupted",
    "authoritative candidate cancellation settlement"
  )
  assert.equal(
    taskStatus(await status(current.captured, "blocked-parent"), "blocked-child").executionState,
    "interrupted"
  )
  blocked.resolve({ messageId: "late-blocked-parent" })
})

test("fake V2 events route exact delivery, idle, failure, human, and capacity triggers without non-trigger passes", async (t) => {
  const filePath = temporaryStore(t)
  const parent = "routing-parent"
  const fake = makeCandidateHost()
  const current = await startRuntime(t, filePath, { candidateHost: fake.host })
  await launch(current.captured, { child: "routing-child", parent })
  await current.controller.activate(parent)
  const firstEvent = deliveries(filePath, parent)[0]
  const first = currentAttempt(filePath, parent, firstEvent.eventId)

  const reasons = []
  const trigger = current.controller.trigger
  current.controller.trigger = (parentSessionId, reason) => {
    reasons.push(reason)
    return trigger(parentSessionId, reason)
  }
  const delivered = []
  const inbox = current.controller.handleInboxDelivered
  current.controller.handleInboxDelivered = (event) => {
    delivered.push(event)
    return inbox(event)
  }
  const idles = []
  const experimentalIdle = current.controller.handleExperimentalIdle
  current.controller.handleExperimentalIdle = (event) => {
    idles.push(event)
    return experimentalIdle(event)
  }
  const unproved = []
  const unprovedIdle = current.controller.handleUnprovedSuccessfulIdle
  current.controller.handleUnprovedSuccessfulIdle = (parentSessionId) => {
    unproved.push(parentSessionId)
    return unprovedIdle(parentSessionId)
  }
  const failures = []
  const primaryFailure = current.controller.handlePrimaryFailure
  current.controller.handlePrimaryFailure = (error, parentSessionId) => {
    failures.push(parentSessionId)
    return primaryFailure(error, parentSessionId)
  }

  const text = fake.calls[0].text
  current.events.push({
    type: "session.inbox.delivered",
    sessionID: parent,
    message: { id: first.attempt.messageId, role: "user", parts: [{ type: "text", text }] },
  })
  await waitFor(
    () => currentAttempt(filePath, parent, firstEvent.eventId).event.state === "injected"
  )
  assert.equal(delivered.length, 1)
  assert.deepEqual(reasons, [], "delivered alone is not a recovery trigger")

  const candidateMessage = {
    id: first.attempt.messageId,
    role: "user",
    parts: [{ type: "text", text }],
    content: [{ type: "text", text }],
  }
  await renderContext(current.captured, parent, "proof turn", [candidateMessage])
  current.events.push({
    type: "experimental.idle",
    sessionID: parent,
    lastSuccessfulPrimary: {
      hashAlgorithm: REQUEST_HASH_ALGORITHM,
      messageIDs: [candidateMessage.id],
      messageHashes: { [candidateMessage.id]: hashRequestMessage(candidateMessage) },
    },
  })
  await waitFor(
    () => currentAttempt(filePath, parent, firstEvent.eventId).event.state === "acknowledged"
  )
  assert.equal(idles.length, 1)
  assert.deepEqual(reasons, [], "single-segment acknowledgement starts no extra pass")

  current.events.push({
    type: "experimental.idle",
    sessionID: parent,
    lastSuccessfulPrimary: {
      hashAlgorithm: "unsupported-proof",
      messageIDs: [candidateMessage.id],
      messageHashes: {},
    },
  })
  await waitFor(() => unproved.length === 1, "invalid-proof idle barrier routing")
  current.events.push({ type: "experimental.idle", sessionID: parent })
  await waitFor(() => unproved.length === 2, "missing-proof idle routing")
  current.events.push({
    type: "session.execution.failed",
    data: { sessionID: parent, error: new Error("primary failed") },
  })
  await waitFor(() => failures.length === 1, "primary failure routing")
  current.events.push({ type: "session.idle", data: { sessionID: parent } })
  current.events.push({
    type: "session.inbox.delivered",
    sessionID: parent,
    message: {
      id: "native-notice",
      role: "user",
      synthetic: true,
      parts: [
        {
          type: "text",
          synthetic: true,
          text: '<subagent sessionID="routing-child" state="completed">done</subagent>',
        },
      ],
    },
  })
  current.events.push(
    deliveredHuman(parent, "synthetic-human", "not human", {
      message: {
        id: "synthetic-human",
        role: "user",
        synthetic: true,
        parts: [{ type: "text", text: "not human" }],
      },
    })
  )
  await turn()
  assert.deepEqual(reasons, [], "native/synthetic messages and idle do not start passes")

  current.events.push(deliveredHuman(parent, "human-1"))
  await waitFor(() => reasons.includes("human-message"), "human-message routing")
  fake.host.modelRef = "model-b"
  await renderContext(current.captured, parent, "unused", [contextHuman("human-1")], {
    requestKind: "primary",
  })
  await waitFor(() => reasons.includes("capacity-context-change"), "exact model change routing")
  assert.deepEqual(reasons, ["human-message", "capacity-context-change"])

  const afterFirstHuman = [...reasons]
  current.events.push(deliveredHuman(parent, "human-1"))
  await renderContext(current.captured, parent, "repeated", [contextHuman("human-1")], {
    requestKind: "primary",
  })
  current.events.push(deliveredHuman(parent, "human-2"))
  await waitFor(() => reasons.filter((reason) => reason === "human-message").length === 2)
  await renderContext(current.captured, parent, "unchanged", [contextHuman("human-2")], {
    requestKind: "primary",
  })
  await turn()
  assert.deepEqual(reasons, [...afterFirstHuman, "human-message"])

  current.events.push(deliveredHuman(parent, "human-3"))
  await waitFor(() => reasons.filter((reason) => reason === "human-message").length === 3)
  fake.host.hostVersion = "host-b"
  await renderContext(current.captured, parent, "host changed", [contextHuman("human-3")], {
    requestKind: "primary",
  })
  await waitFor(() => reasons.filter((reason) => reason === "capacity-context-change").length === 2)
  assert.deepEqual(reasons, [
    ...afterFirstHuman,
    "human-message",
    "human-message",
    "capacity-context-change",
  ])
})

test("ordered V2 routing keeps candidate early returns ahead of the legacy fallback", async (t) => {
  const filePath = temporaryStore(t)
  const candidateParent = "ordered-candidate-parent"
  const primaryParent = "ordered-primary-parent"
  const legacyParent = "ordered-legacy-parent"
  const legacyChild = "ordered-legacy-child"
  const fake = makeCandidateHost()
  const current = await startRuntime(t, filePath, { candidateHost: fake.host })
  await current.controller.activate(candidateParent)
  await current.controller.activate(primaryParent)
  // A host task ID can equal its parent ID. The existing router classifies this
  // as a candidate child execution event, not a candidate primary failure.
  await launch(current.captured, { child: candidateParent, parent: candidateParent })
  await launch(current.captured, { child: legacyChild, parent: legacyParent })
  const candidateJobId = taskStatus(
    await status(current.captured, candidateParent),
    candidateParent
  ).id
  const legacyJobId = taskStatus(await status(current.captured, legacyParent), legacyChild).id

  const directTerminalCalls = []
  const originalMarkTerminal = current.client.board.markTerminal
  t.mock.method(current.client.board, "markTerminal", function (jobId, input) {
    directTerminalCalls.push({ jobId, input: structuredClone(input) })
    return originalMarkTerminal.call(this, jobId, input)
  })
  const primaryFailures = []
  const originalPrimaryFailure = current.controller.handlePrimaryFailure
  current.controller.handlePrimaryFailure = (error, parentSessionId) => {
    primaryFailures.push(parentSessionId)
    return originalPrimaryFailure(error, parentSessionId)
  }

  current.events.push({
    type: "session.execution.failed",
    data: { sessionID: candidateParent, error: new Error("candidate child failed") },
  })
  current.events.push({
    type: "session.execution.failed",
    data: { sessionID: legacyChild, error: new Error("legacy child failed") },
  })
  current.events.push({
    type: "session.execution.failed",
    data: { sessionID: primaryParent, error: new Error("candidate primary failed") },
  })
  await waitFor(async () => {
    const candidate = taskStatus(await status(current.captured, candidateParent), candidateParent)
    const legacy = taskStatus(await status(current.captured, legacyParent), legacyChild)
    return (
      candidate?.executionState === "failed" &&
      legacy?.executionState === "failed" &&
      primaryFailures.length === 1 &&
      // The candidate terminal is recorded as a semantic delivery event after the
      // execution state settles; wait for that record before asserting on it.
      deliveries(filePath, candidateParent).some(
        (event) => event.kind === "terminal" && event.jobId === candidateJobId
      )
    )
  }, "ordered candidate and legacy execution routing")

  assert.deepEqual(primaryFailures, [primaryParent])
  assert.deepEqual(
    directTerminalCalls.map((call) => call.jobId),
    [legacyJobId],
    "only the legacy child reaches handleV2Event's direct terminal fallback"
  )
  assert.equal(directTerminalCalls[0].input.error.message, "legacy child failed")
  const candidateTerminal = deliveries(filePath, candidateParent).find(
    (event) => event.kind === "terminal" && event.jobId === candidateJobId
  )
  assert.equal(candidateTerminal?.state, "pending")
  assert.equal(
    deliveries(filePath, candidateParent).filter((event) => event.jobId === candidateJobId).length,
    2,
    "candidate terminal handling remains a semantic event after its launch event"
  )
})

test("delayed human baselines use the early matching context without repeated-render or cross-parent passes", async (t) => {
  const filePath = temporaryStore(t)
  const parent = "delayed-baseline-parent"
  const otherParent = "independent-baseline-parent"
  const baseline = deferred()
  const baselineStarted = deferred()
  const fake = makeCandidateHost()
  const current = await startRuntime(t, filePath, { candidateHost: fake.host })
  await current.controller.activate(parent)
  await current.controller.activate(otherParent)
  const reasons = []
  const trigger = current.controller.trigger
  current.controller.trigger = (parentSessionId, reason) => {
    reasons.push([parentSessionId, reason])
    return trigger(parentSessionId, reason)
  }

  let delayNextRead = true
  fake.host.getModelRef = function (parentSessionId) {
    if (parentSessionId === parent && delayNextRead) {
      delayNextRead = false
      baselineStarted.resolve()
      return baseline.promise
    }
    return this.modelRef
  }
  current.events.push(deliveredHuman(parent, "delayed-human"))
  await baselineStarted.promise
  fake.host.modelRef = "model-b"
  const earlyRender = renderContext(
    current.captured,
    parent,
    "unused",
    [contextHuman("delayed-human")],
    { requestKind: "primary" }
  )

  current.events.push(deliveredHuman(otherParent, "independent-human"))
  await waitFor(
    () => reasons.some(([id, reason]) => id === otherParent && reason === "human-message"),
    "another parent's human pass while the first baseline is blocked"
  )
  baseline.resolve("model-a")
  await earlyRender
  await waitFor(
    () => reasons.some(([id, reason]) => id === parent && reason === "human-message"),
    "delayed delivery human pass"
  )
  assert.deepEqual(
    reasons.filter(([id]) => id === parent),
    [
      [parent, "human-message"],
      [parent, "capacity-context-change"],
    ],
    "the actual early primary context performs the exact baseline/current comparison"
  )

  fake.host.modelRef = "model-c"
  await renderContext(current.captured, parent, "repeated", [contextHuman("delayed-human")], {
    requestKind: "primary",
  })
  await turn()
  assert.deepEqual(
    reasons.filter(([id]) => id === parent),
    [
      [parent, "human-message"],
      [parent, "capacity-context-change"],
    ],
    "a repeated context cannot consume the turn or manufacture another capacity pass"
  )
  assert.deepEqual(
    reasons.filter(([id]) => id === otherParent),
    [[otherParent, "human-message"]]
  )
})

test("back-to-back human deliveries retain independent capacity turns", async (t) => {
  const filePath = temporaryStore(t)
  const parent = "back-to-back-human-parent"
  const fake = makeCandidateHost()
  const current = await startRuntime(t, filePath, { candidateHost: fake.host })
  await current.controller.activate(parent)
  const reasons = []
  const trigger = current.controller.trigger
  current.controller.trigger = (parentSessionId, reason) => {
    reasons.push(reason)
    return trigger(parentSessionId, reason)
  }

  current.events.push(deliveredHuman(parent, "human-first"))
  current.events.push(deliveredHuman(parent, "human-second"))
  await waitFor(
    () => reasons.filter((reason) => reason === "human-message").length === 2,
    "both human-message passes"
  )
  fake.host.modelRef = "model-b"
  await renderContext(current.captured, parent, "unused", [contextHuman("human-first")], {
    requestKind: "primary",
  })
  await renderContext(current.captured, parent, "unused", [contextHuman("human-second")], {
    requestKind: "primary",
  })

  assert.deepEqual(reasons, [
    "human-message",
    "human-message",
    "capacity-context-change",
    "capacity-context-change",
  ])
})

test("cross-setup duplicate human delivery shares non-trigger state", async (t) => {
  const filePath = temporaryStore(t)
  const parent = "cross-setup-duplicate-parent"
  const fake = makeCandidateHost()
  const first = await startRuntime(t, filePath, { candidateHost: fake.host })
  await first.controller.activate(parent)
  const second = await startRuntime(t, filePath, { candidateHost: fake.host })
  const reasons = []
  const trigger = first.controller.trigger
  first.controller.trigger = (parentSessionId, reason) => {
    reasons.push(reason)
    return trigger(parentSessionId, reason)
  }

  first.events.push(deliveredHuman(parent, "shared-human"))
  await waitFor(() => reasons.length === 1, "first setup human-message pass")
  await renderContext(first.captured, parent, "unused", [contextHuman("shared-human")], {
    requestKind: "primary",
  })

  second.events.push(deliveredHuman(parent, "shared-human"))
  await renderContext(second.captured, parent, "repeated", [contextHuman("shared-human")], {
    requestKind: "primary",
  })
  await turn()
  await turn()
  assert.deepEqual(reasons, ["human-message"])
})

test("nonfinal cleanup lets a surviving duplicate complete the accepted human pass", async (t) => {
  const filePath = temporaryStore(t)
  const parent = "cleanup-shared-human-parent"
  const fake = makeCandidateHost()
  const first = await startRuntime(t, filePath, { candidateHost: fake.host })
  await first.controller.activate(parent)
  const second = await startRuntime(t, filePath, { candidateHost: fake.host })
  const reasons = []
  const trigger = first.controller.trigger
  first.controller.trigger = (parentSessionId, reason) => {
    reasons.push(reason)
    return trigger(parentSessionId, reason)
  }

  const blocked = deferred()
  const blockerStarted = deferred()
  t.after(() => blocked.resolve())
  const handleInboxDelivered = first.controller.handleInboxDelivered
  first.controller.handleInboxDelivered = (event) => {
    if (event.message?.id === "first-queue-blocker") {
      blockerStarted.resolve()
      return blocked.promise
    }
    return handleInboxDelivered(event)
  }
  let baselineReads = 0
  fake.host.getModelRef = function (parentSessionId) {
    if (parentSessionId === parent) baselineReads += 1
    return this.modelRef
  }

  first.events.push({
    type: "session.inbox.delivered",
    sessionID: parent,
    message: {
      id: "first-queue-blocker",
      role: "user",
      synthetic: true,
      parts: [{ type: "text", text: "synthetic blocker" }],
    },
  })
  await blockerStarted.promise
  first.events.push(deliveredHuman(parent, "cleanup-shared-human"))
  await waitFor(() => baselineReads >= 1, "shared human turn published behind the blocked queue")
  await first.cleanup()

  fake.host.modelRef = "model-b"
  second.events.push(deliveredHuman(parent, "cleanup-shared-human"))
  await renderContext(second.captured, parent, "unused", [contextHuman("cleanup-shared-human")], {
    requestKind: "primary",
  })
  await waitFor(
    () => reasons.includes("capacity-context-change"),
    "surviving setup human and capacity passes"
  )
  assert.deepEqual(reasons, ["human-message", "capacity-context-change"])

  blocked.resolve()
  await turn()
  assert.deepEqual(reasons, ["human-message", "capacity-context-change"])
})

test("nonfinal cleanup after a completed human pass keeps duplicate delivery inert", async (t) => {
  const filePath = temporaryStore(t)
  const parent = "cleanup-completed-human-parent"
  const fake = makeCandidateHost()
  const first = await startRuntime(t, filePath, { candidateHost: fake.host })
  await first.controller.activate(parent)
  const second = await startRuntime(t, filePath, { candidateHost: fake.host })
  const reasons = []
  const trigger = first.controller.trigger
  first.controller.trigger = (parentSessionId, reason) => {
    reasons.push(reason)
    return trigger(parentSessionId, reason)
  }

  first.events.push(deliveredHuman(parent, "cleanup-completed-human"))
  await waitFor(() => reasons.length === 1, "original human-message pass")
  await renderContext(first.captured, parent, "unused", [contextHuman("cleanup-completed-human")], {
    requestKind: "primary",
  })
  await first.cleanup()

  second.events.push(deliveredHuman(parent, "cleanup-completed-human"))
  await renderContext(
    second.captured,
    parent,
    "repeated",
    [contextHuman("cleanup-completed-human")],
    {
      requestKind: "primary",
    }
  )
  await turn()
  await turn()
  assert.deepEqual(reasons, ["human-message"])
})

test("final cleanup invalidates an uncancellable admission before close and restart keeps the semantic revision", async (t) => {
  const filePath = temporaryStore(t)
  const parent = "late-admission-parent"
  const blocked = deferred()
  const firstHost = makeCandidateHost(() => blocked.promise)
  const first = await startRuntime(t, filePath, { candidateHost: firstHost.host })
  await launch(first.captured, { child: "late-admission-child", parent })
  const activation = first.controller.activate(parent)
  await waitFor(() => firstHost.calls.length === 1, "blocked admission")
  const firstEnvelope = parseEventSegment(firstHost.calls[0].text)
  await first.cleanup()

  const secondHost = makeCandidateHost()
  const second = await startRuntime(t, filePath, { candidateHost: secondHost.host })
  await waitFor(() => secondHost.calls.length === 1, "post-close recovery admission")
  const secondEnvelope = parseEventSegment(secondHost.calls[0].text)
  assert.equal(secondEnvelope.semanticRevision, firstEnvelope.semanticRevision)
  assert.notEqual(secondEnvelope.attemptId, firstEnvelope.attemptId)

  blocked.resolve({ messageId: "late-message-that-must-not-be-written" })
  await activation
  await turn()
  const current = currentAttempt(filePath, parent, firstEnvelope.eventId)
  assert.equal(current.attempt.attemptId, secondEnvelope.attemptId)
  assert.notEqual(current.attempt.messageId, "late-message-that-must-not-be-written")
  await second.cleanup()
})

const OWNED_CHECKPOINT_PREFIX = `${CHECKPOINT_MANIFEST_KEY}.`

function makeInstructionSink() {
  const parents = new Map()
  const operations = []
  let fault = null
  let blocked = null
  const entries = (parent) => parents.get(parent) || []

  async function operate(operation, apply) {
    operations.push({ ...operation })
    if (blocked) {
      const matches =
        blocked.type === operation.type && (blocked.kind || operation.kind) === operation.kind
      if (matches) blocked.seen += 1
      if (matches && blocked.seen === blocked.occurrence) {
        const selected = blocked
        blocked = null
        selected.entered.resolve()
        await selected.release.promise
      }
    }
    const matches =
      fault && fault.type === operation.type && (fault.kind || operation.kind) === operation.kind
    if (matches) fault.seen += 1
    const selected = matches && fault.seen === fault.occurrence
    if (selected && !fault.after) {
      fault = null
      throw new Error(`injected ${operation.type} ${operation.kind} failure`)
    }
    const result = await apply()
    if (selected) {
      fault = null
      throw new Error(`injected post-${operation.type} ${operation.kind} failure`)
    }
    return result
  }

  return {
    operations,
    seed(parent, values) {
      parents.set(parent, structuredClone(values))
    },
    values(parent) {
      return structuredClone(entries(parent))
    },
    failNext({ type, kind, occurrence = 1, after = false }) {
      fault = { type, kind, occurrence, after, seen: 0 }
    },
    blockNext({ type, kind, occurrence = 1 }) {
      const entered = deferred()
      const release = deferred()
      blocked = { type, kind, occurrence, seen: 0, entered, release }
      return { entered: entered.promise, release: () => release.resolve() }
    },
    async readInstructionEntries(parent) {
      return operate({ type: "read", kind: "entries", parent }, async () =>
        structuredClone(entries(parent))
      )
    },
    async writeInstructionEntry(parent, key, value) {
      const kind = key === CHECKPOINT_MANIFEST_KEY ? "manifest" : "shard"
      return operate({ type: "write", kind, parent, key }, async () => {
        const next = entries(parent).filter((entry) => entry.key !== key)
        next.push({ key, value })
        parents.set(parent, next)
      })
    },
    async deleteInstructionEntry(parent, key) {
      return operate({ type: "delete", kind: "entry", parent, key }, async () => {
        parents.set(
          parent,
          entries(parent).filter((entry) => entry.key !== key)
        )
      })
    },
  }
}

function attachInstructionSink(fake, sink) {
  fake.host.readInstructionEntries = (parent) => sink.readInstructionEntries(parent)
  fake.host.writeInstructionEntry = (parent, key, value) =>
    sink.writeInstructionEntry(parent, key, value)
  fake.host.deleteInstructionEntry = (parent, key) => sink.deleteInstructionEntry(parent, key)
  return fake
}

function checkpointProtocolProjection(board, parent) {
  return {
    jobs: board.snapshot().jobs,
    deliveries: board.listSemanticEvents(parent),
    nextSemanticRevision: board.getParentProtocol(parent).nextSemanticRevision,
  }
}

async function openCheckpointFixture(
  t,
  { parent = "checkpoint-parent", result = "complete", withResult = true } = {}
) {
  const filePath = temporaryStore(t)
  const jobs = [
    {
      id: "job-active",
      host: "opencode",
      hostTaskId: "checkpoint-active-child",
      parentSessionId: parent,
      childName: "active-child",
      alias: "checkpoint-active",
      agent: "explore",
      description: "retain the active objective",
      executionState: "running",
      launchedAt: 1,
      updatedAt: 1,
      revision: 1,
    },
    {
      id: "job-terminal",
      host: "opencode",
      hostTaskId: "checkpoint-terminal-child",
      parentSessionId: parent,
      childName: "terminal-child",
      alias: "checkpoint-terminal",
      agent: "explore",
      description: "retain the complete result",
      executionState: "completed",
      notificationState: "pending",
      ...(withResult ? { resultSummary: result } : {}),
      launchedAt: 2,
      updatedAt: 3,
      terminalAt: 3,
      revision: 2,
    },
  ]
  fs.writeFileSync(
    filePath,
    `${JSON.stringify({ version: 1, revision: 3, jobs }, null, 2)}\n`,
    "utf8"
  )
  const sink = makeInstructionSink()
  const host = {
    readInstructionEntries: (id) => sink.readInstructionEntries(id),
    writeInstructionEntry: (id, key, value) => sink.writeInstructionEntry(id, key, value),
    deleteInstructionEntry: (id, key) => sink.deleteInstructionEntry(id, key),
  }
  let board
  let adapter
  async function open() {
    board = await JobBoard.open({
      store: new JsonJobStore({ filePath, clock: () => 100 }),
      clock: () => 100,
      idGenerator: () => "unused-checkpoint-job",
    })
    await board.activateCandidateParent(parent)
    adapter = createCheckpointAdapter({ board, host })
  }
  await open()
  testStates.get(t).cleanups.push(async () => {
    await adapter?.dispose()
    await board.close().catch(() => {})
  })
  return {
    parent,
    filePath,
    sink,
    get board() {
      return board
    },
    get adapter() {
      return adapter
    },
    async restart() {
      await adapter?.dispose()
      await board.close()
      await open()
    },
  }
}

async function readValidCheckpoint(sink, parent) {
  const entries = await sink.readInstructionEntries(parent)
  const manifests = entries.filter((entry) => entry.key === CHECKPOINT_MANIFEST_KEY)
  if (manifests.length !== 1) return null
  let manifest
  try {
    manifest = JSON.parse(manifests[0].value)
  } catch {
    return null
  }
  if (manifest.parentSessionId !== parent || !Number.isSafeInteger(manifest.shardCount)) return null
  const shards = []
  for (let index = 0; index < manifest.shardCount; index += 1) {
    const key = checkpointShardKey(manifest.checkpointId, index)
    const selected = entries.filter((entry) => entry.key === key)
    if (selected.length !== 1) return null
    shards.push(selected[0])
  }
  const validated = validateCheckpoint(manifests[0], shards)
  if (!validated.ok) return null
  return {
    checkpointId: manifest.checkpointId,
    manifest: manifests[0],
    shards,
    payload: validated.payload,
    referencedKeys: new Set([CHECKPOINT_MANIFEST_KEY, ...shards.map((entry) => entry.key)]),
  }
}

async function assertSingleValidCheckpoint(sink, parent) {
  const current = await readValidCheckpoint(sink, parent)
  assert.ok(current, "exactly one valid fixed-manifest-selected checkpoint")
  const owned = (await sink.readInstructionEntries(parent)).filter(
    (entry) =>
      entry.key === CHECKPOINT_MANIFEST_KEY || entry.key.startsWith(OWNED_CHECKPOINT_PREFIX)
  )
  assert.ok(owned.every((entry) => current.referencedKeys.has(entry.key)))
  assert.equal(new Set(owned.map((entry) => entry.key)).size, owned.length)
  return current
}

test("checkpoint adapter verifies large multibyte shards before fixed-manifest-last publication", async (t) => {
  const result = `${"🚀λ结果".repeat(2_000)}${"a".repeat(4 * 1024 * 1024)}`
  const current = await openCheckpointFixture(t, { result })
  const before = checkpointProtocolProjection(current.board, current.parent)
  current.sink.seed(current.parent, [
    { key: "foreign.instruction", value: "keep foreign state" },
    { key: `${OWNED_CHECKPOINT_PREFIX}orphan`, value: "remove owned orphan" },
  ])

  const published = await current.adapter.publishCheckpoint(current.parent)
  assert.equal(published.status, "published")
  const checkpoint = await assertSingleValidCheckpoint(current.sink, current.parent)
  assert.equal(checkpoint.checkpointId, published.checkpointId)
  assert.equal(checkpoint.payload.outcomes[0].job.resultSummary, result)
  assert.ok(checkpoint.shards.length > 10, "large results produce many complete shards")
  assert.ok(
    checkpoint.shards.some(
      (entry) => Buffer.byteLength(entry.value, "utf8") === CHECKPOINT_VALUE_BUDGET_BYTES
    ),
    "ASCII tails exercise the exact 240 KiB boundary"
  )
  for (const entry of [checkpoint.manifest, ...checkpoint.shards]) {
    assert.ok(Buffer.byteLength(entry.value, "utf8") <= CHECKPOINT_VALUE_BUDGET_BYTES)
  }

  const writes = current.sink.operations.filter((operation) => operation.type === "write")
  const manifestWrite = writes.findIndex((operation) => operation.kind === "manifest")
  assert.equal(manifestWrite, writes.length - 1)
  assert.equal(writes.length, checkpoint.shards.length + 1)
  const manifestOperationIndex = current.sink.operations.findIndex(
    (operation) => operation.type === "write" && operation.kind === "manifest"
  )
  const lastShardWriteIndex = current.sink.operations.findLastIndex(
    (operation) => operation.type === "write" && operation.kind === "shard"
  )
  assert.ok(
    current.sink.operations.some(
      (operation, index) =>
        operation.type === "read" && index > lastShardWriteIndex && index < manifestOperationIndex
    ),
    "all new shards are read back before the manifest switches"
  )
  assert.ok(
    current.sink.operations.every(
      (operation, index) => operation.type !== "delete" || index > manifestOperationIndex
    )
  )
  assert.deepEqual(checkpointProtocolProjection(current.board, current.parent), before)
  assert.equal(
    current.sink.values(current.parent).find((entry) => entry.key === "foreign.instruction").value,
    "keep foreign state"
  )
})

test("checkpoint publication crash phases reconcile exactly one logical tree without ack", async (t) => {
  const phases = [
    ["before shards", { type: "write", kind: "shard", occurrence: 1 }, "old"],
    ["during shards", { type: "write", kind: "shard", occurrence: 2 }, "old"],
    ["after manifest", { type: "write", kind: "manifest", occurrence: 1, after: true }, "new"],
    ["during cleanup", { type: "delete", kind: "entry", occurrence: 1 }, "new"],
  ]
  for (const [name, fault, expectedGeneration] of phases) {
    await t.test(name, async (t) => {
      const current = await openCheckpointFixture(t, { result: "x".repeat(600_000) })
      const first = await current.adapter.publishCheckpoint(current.parent)
      const before = checkpointProtocolProjection(current.board, current.parent)
      current.sink.failNext(fault)
      await assert.rejects(current.adapter.publishCheckpoint(current.parent), /injected/)
      await current.restart()
      const reconciled = await current.adapter.reconcileCheckpoint(current.parent)
      const checkpoint = await assertSingleValidCheckpoint(current.sink, current.parent)
      if (expectedGeneration === "old") assert.equal(checkpoint.checkpointId, first.checkpointId)
      else {
        assert.notEqual(checkpoint.checkpointId, first.checkpointId)
        assert.equal(reconciled.checkpointId, checkpoint.checkpointId)
      }
      assert.deepEqual(checkpointProtocolProjection(current.board, current.parent), before)
      assert.ok(checkpoint.payload.outcomes.every((outcome) => outcome.deliveryState === "pending"))
    })
  }
})

test("checkpoint reconciliation rebuilds invalid or orphan-only trees from Board", async (t) => {
  const cases = [
    [
      "corrupt",
      (entries, manifest) => {
        const entry = entries.find((candidate) =>
          candidate.key.startsWith(`${OWNED_CHECKPOINT_PREFIX}${manifest.checkpointId}.`)
        )
        entry.value = "{not-json"
      },
    ],
    [
      "missing",
      (entries, manifest) => {
        const key = checkpointShardKey(manifest.checkpointId, 0)
        return entries.filter((entry) => entry.key !== key)
      },
    ],
    [
      "duplicate",
      (entries, manifest) => {
        const key = checkpointShardKey(manifest.checkpointId, 0)
        entries.push(structuredClone(entries.find((entry) => entry.key === key)))
      },
    ],
    [
      "reordered",
      (entries, manifest) => {
        const firstKey = checkpointShardKey(manifest.checkpointId, 0)
        const secondKey = checkpointShardKey(manifest.checkpointId, 1)
        const first = entries.find((entry) => entry.key === firstKey)
        const second = entries.find((entry) => entry.key === secondKey)
        ;[first.value, second.value] = [second.value, first.value]
      },
    ],
    [
      "wrong parent",
      (entries, manifest) => {
        const entry = entries.find((candidate) => candidate.key === CHECKPOINT_MANIFEST_KEY)
        entry.value = canonicalJson({ ...JSON.parse(entry.value), parentSessionId: "other-parent" })
      },
    ],
    [
      "hash mismatch",
      (entries, manifest) => {
        const key = checkpointShardKey(manifest.checkpointId, 0)
        const entry = entries.find((candidate) => candidate.key === key)
        const shard = JSON.parse(entry.value)
        shard.data = `${shard.data}z`
        entry.value = canonicalJson(shard)
      },
    ],
    ["orphan-only", (entries) => entries.filter((entry) => entry.key !== CHECKPOINT_MANIFEST_KEY)],
  ]

  for (const [name, damage] of cases) {
    await t.test(name, async (t) => {
      const current = await openCheckpointFixture(t, { result: "λ🚀".repeat(150_000) })
      await current.adapter.publishCheckpoint(current.parent)
      const before = checkpointProtocolProjection(current.board, current.parent)
      const entries = current.sink.values(current.parent)
      const manifest = JSON.parse(
        entries.find((entry) => entry.key === CHECKPOINT_MANIFEST_KEY).value
      )
      const changed = damage(entries, manifest) || entries
      current.sink.seed(current.parent, changed)
      await current.adapter.reconcileCheckpoint(current.parent)
      const checkpoint = await assertSingleValidCheckpoint(current.sink, current.parent)
      assert.notEqual(checkpoint.checkpointId, manifest.checkpointId)
      assert.equal(checkpoint.payload.outcomes[0].job.resultSummary, "λ🚀".repeat(150_000))
      assert.deepEqual(checkpointProtocolProjection(current.board, current.parent), before)
    })
  }
})

async function acknowledgeRuntimeAttempt(current, fake, parent, eventId, segmentIndex = 0) {
  const filePath = current.ctx.omagents.jobStorePath
  // The admission's messageId is persisted by recordAdmission one async step
  // after the synthetic call resolves. Emitting the delivered event before
  // that write lands means handleInboxDelivered silently drops the id-less
  // message and the segment never becomes injected (a Windows-slow timing
  // race, not a stall), so synchronize on the durable field first.
  await waitFor(
    () => currentAttempt(filePath, parent, eventId, segmentIndex).attempt.messageId !== undefined,
    `durable messageId for ${eventId}/${segmentIndex}`
  )
  const before = currentAttempt(filePath, parent, eventId, segmentIndex)
  const call = fake.calls.find(
    (input) => parseEventSegment(input.text)?.attemptId === before.attempt.attemptId
  )
  assert.ok(call, `synthetic call for ${before.attempt.attemptId}`)
  current.events.push({
    type: "session.inbox.delivered",
    sessionID: parent,
    message: {
      id: before.attempt.messageId,
      role: "user",
      parts: [{ type: "text", text: call.text }],
    },
  })
  await waitFor(
    () =>
      currentAttempt(current.ctx.omagents.jobStorePath, parent, eventId, segmentIndex).segment
        .state === "injected",
    `injected ${eventId}/${segmentIndex}`
  )
  const message = {
    id: before.attempt.messageId,
    role: "user",
    parts: [{ type: "text", text: call.text }],
    content: [{ type: "text", text: call.text }],
  }
  await renderContext(current.captured, parent, "final primary proof", [message])
  current.events.push({
    type: "experimental.idle",
    sessionID: parent,
    lastSuccessfulPrimary: {
      hashAlgorithm: REQUEST_HASH_ALGORITHM,
      messageIDs: [message.id],
      messageHashes: { [message.id]: hashRequestMessage(message) },
    },
  })
  await waitFor(
    () =>
      currentAttempt(current.ctx.omagents.jobStorePath, parent, eventId, segmentIndex).segment
        .state === "acknowledged",
    `acknowledged ${eventId}/${segmentIndex}`
  )
  return { ...before, text: call.text, message }
}

async function acknowledgeControllerAttempt({
  controller,
  board,
  fake,
  parent,
  eventId,
  segmentIndex = 0,
}) {
  const event = board.listSemanticEvents(parent).find((entry) => entry.eventId === eventId)
  assert.ok(event, `missing ${eventId}`)
  const segment = event.segments[segmentIndex]
  const attempt = segment.attempts.find((entry) => entry.attemptId === segment.currentAttemptId)
  assert.ok(attempt?.messageId, `admitted ${eventId}/${segmentIndex}`)
  const call = fake.calls.find(
    (input) => parseEventSegment(input.text)?.attemptId === attempt.attemptId
  )
  assert.ok(call, `synthetic call for ${attempt.attemptId}`)
  assert.equal(
    await controller.handleInboxDelivered({
      type: "session.inbox.delivered",
      sessionID: parent,
      message: {
        id: attempt.messageId,
        role: "user",
        parts: [{ type: "text", text: call.text }],
      },
    }),
    true
  )
  const message = {
    id: attempt.messageId,
    role: "user",
    parts: [{ type: "text", text: call.text }],
    content: [{ type: "text", text: call.text }],
  }
  controller.observeContext({
    parentSessionId: parent,
    requestKind: "primary",
    messages: [message],
  })
  assert.deepEqual(
    await controller.handleExperimentalIdle({
      type: "experimental.idle",
      sessionID: parent,
      lastSuccessfulPrimary: {
        hashAlgorithm: REQUEST_HASH_ALGORITHM,
        messageIDs: [message.id],
        messageHashes: { [message.id]: hashRequestMessage(message) },
      },
    }),
    [`${eventId}/${segmentIndex}`]
  )
  return { event, segment, attempt, text: call.text, message }
}

async function installPrimaryCapacityBarrier({ controller, board, fake, parent, eventId }) {
  const event = board.listSemanticEvents(parent).find((entry) => entry.eventId === eventId)
  assert.ok(event, `missing ${eventId}`)
  const segment = event.segments[0]
  const attempt = segment.attempts.find((entry) => entry.attemptId === segment.currentAttemptId)
  assert.ok(attempt?.messageId, `admitted ${eventId}/0`)
  const call = fake.calls.find(
    (input) => parseEventSegment(input.text)?.attemptId === attempt.attemptId
  )
  assert.ok(call, `synthetic call for ${attempt.attemptId}`)
  assert.equal(
    await controller.handleInboxDelivered({
      type: "session.inbox.delivered",
      sessionID: parent,
      message: {
        id: attempt.messageId,
        role: "user",
        parts: [{ type: "text", text: call.text }],
      },
    }),
    true
  )
  const message = {
    id: attempt.messageId,
    role: "user",
    parts: [{ type: "text", text: call.text }],
    content: [{ type: "text", text: call.text }],
  }
  controller.observeContext({
    parentSessionId: parent,
    requestKind: "primary",
    messages: [message],
  })
  await controller.handlePrimaryFailure(
    Object.assign(new Error("typed primary capacity"), {
      code: "SESSION_INPUT_TOO_LARGE",
      retryable: false,
      sessionID: parent,
      scope: "primary-request",
      requestKind: "primary",
      attemptMessageID: attempt.messageId,
      modelRef: fake.host.modelRef,
      compactionEpoch: fake.host.compactionEpoch,
    }),
    parent
  )
  assert.equal(
    board.listSemanticEvents(parent).find((entry) => entry.eventId === eventId).segments[0]
      .retryBarrier.kind,
    "capacity"
  )
  return {
    eventId,
    message,
    attemptId: attempt.attemptId,
    semanticRevision: event.semanticRevision,
    semanticHash: event.semanticHash,
    generation: event.generation,
  }
}

async function rejectPrimaryProof(controller, parent, message) {
  controller.observeContext({
    parentSessionId: parent,
    requestKind: "primary",
    messages: [message],
  })
  assert.deepEqual(
    await controller.handleExperimentalIdle({
      type: "experimental.idle",
      sessionID: parent,
      lastSuccessfulPrimary: {
        hashAlgorithm: REQUEST_HASH_ALGORITHM,
        messageIDs: [message.id],
        messageHashes: { [message.id]: hashRequestMessage(message) },
      },
    }),
    []
  )
}

test("existing-candidate checkpoint reconciliation schedules only genuinely changed capacity recovery", async (t) => {
  const cases = [
    ["valid", "unchanged"],
    ["valid", "epoch"],
    ["valid", "model"],
    ["valid", "host"],
    ["missing", "unchanged"],
    ["missing", "epoch"],
    ["invalid", "unchanged"],
    ["invalid", "epoch"],
  ]
  for (const [checkpointState, change] of cases) {
    await t.test(`${checkpointState} checkpoint / ${change} capacity context`, async (t) => {
      const parent = `restart-capacity-${checkpointState}-${change}`
      const current = await openCheckpointFixture(t, { parent })
      const fake = attachInstructionSink(makeCandidateHost(), current.sink)
      let controller
      const makeController = () =>
        createDurableV2Controller({
          board: current.board,
          host: fake.host,
          storageDurable: true,
        })
      controller = makeController()
      testStates.get(t).cleanups.push(() => controller.dispose())
      await controller.activate(parent)
      const initialEvents = current.board.listSemanticEvents(parent)
      await acknowledgeControllerAttempt({
        controller,
        board: current.board,
        fake,
        parent,
        eventId: initialEvents.find((event) => event.kind === "launched").eventId,
      })
      const blocked = await installPrimaryCapacityBarrier({
        controller,
        board: current.board,
        fake,
        parent,
        eventId: initialEvents.find((event) => event.kind === "terminal").eventId,
      })
      const nextSemanticRevision = current.board.getParentProtocol(parent).nextSemanticRevision
      await current.adapter.publishCheckpoint(parent)
      if (checkpointState === "missing") current.sink.seed(parent, [])
      if (checkpointState === "invalid") {
        const entries = current.sink.values(parent)
        entries.find((entry) => entry.key === CHECKPOINT_MANIFEST_KEY).value = "{not-json"
        current.sink.seed(parent, entries)
      }
      if (change === "epoch") fake.host.compactionEpoch = "epoch-b"
      if (change === "model") fake.host.modelRef = "model-b"
      if (change === "host") fake.host.hostVersion = "host-b"

      await controller.dispose()
      await current.restart()
      controller = makeController()
      const callsBeforeRestart = fake.calls.length
      await controller.activate(parent)
      const expectedAdmissions = change === "unchanged" ? 0 : 1
      assert.equal(fake.calls.length - callsBeforeRestart, expectedAdmissions)

      const recovered = current.board
        .listSemanticEvents(parent)
        .find((event) => event.eventId === blocked.eventId)
      assert.equal(recovered.semanticRevision, blocked.semanticRevision)
      assert.equal(recovered.semanticHash, blocked.semanticHash)
      assert.equal(recovered.generation, blocked.generation)
      assert.equal(
        current.board.getParentProtocol(parent).nextSemanticRevision,
        nextSemanticRevision
      )
      await assertSingleValidCheckpoint(current.sink, parent)
      assert.notEqual(recovered.state, "acknowledged", "restart alone is never proof")
      await rejectPrimaryProof(controller, parent, blocked.message)

      if (change === "unchanged") {
        assert.equal(recovered.segments[0].currentAttemptId, blocked.attemptId)
        assert.equal(recovered.segments[0].retryBarrier.kind, "capacity")
      } else {
        assert.notEqual(recovered.segments[0].currentAttemptId, blocked.attemptId)
        assert.equal(recovered.segments[0].retryBarrier, undefined)
        await acknowledgeControllerAttempt({
          controller,
          board: current.board,
          fake,
          parent,
          eventId: blocked.eventId,
        })
      }
    })
  }
})

test("combined restart recovery admits merged work in durable semantic and segment order", async (t) => {
  const parent = "restart-combined-order-parent"
  const current = await openCheckpointFixture(t, { parent })
  const fake = attachInstructionSink(makeCandidateHost(), current.sink)
  let controller
  const makeController = () =>
    createDurableV2Controller({
      board: current.board,
      host: fake.host,
      storageDurable: true,
    })
  controller = makeController()
  testStates.get(t).cleanups.push(() => controller.dispose())
  await controller.activate(parent)

  const initialEvents = current.board.listSemanticEvents(parent)
  await acknowledgeControllerAttempt({
    controller,
    board: current.board,
    fake,
    parent,
    eventId: initialEvents.find((event) => event.kind === "launched").eventId,
  })
  const blocked = await installPrimaryCapacityBarrier({
    controller,
    board: current.board,
    fake,
    parent,
    eventId: initialEvents.find((event) => event.kind === "terminal").eventId,
  })
  const newer = (
    await current.board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: "job-active",
      state: "completed",
      resultSummary: "newer setup-eligible result",
    })
  ).event
  assert.ok(newer.semanticRevision > blocked.semanticRevision)
  await current.adapter.publishCheckpoint(parent)

  fake.host.compactionEpoch = "epoch-b"
  await controller.dispose()
  await current.restart()
  controller = makeController()
  const callsBeforeRestart = fake.calls.length
  await controller.activate(parent)

  const admissions = fake.calls.slice(callsBeforeRestart).map((input) => {
    const envelope = parseEventSegment(input.text)
    assert.ok(envelope, "every host admission is a durable event segment")
    return {
      eventId: envelope.eventId,
      semanticRevision: envelope.semanticRevision,
      segmentIndex: envelope.segmentIndex,
    }
  })
  assert.deepEqual(admissions, [
    {
      eventId: blocked.eventId,
      semanticRevision: blocked.semanticRevision,
      segmentIndex: 0,
    },
    {
      eventId: newer.eventId,
      semanticRevision: newer.semanticRevision,
      segmentIndex: 0,
    },
  ])
})

test("only completed compaction publishes, rebuilds on reopen, and still requires final proof", async (t) => {
  const filePath = temporaryStore(t)
  const sink = makeInstructionSink()
  const fake = attachInstructionSink(makeCandidateHost(), sink)
  const current = await startRuntime(t, filePath, { candidateHost: fake.host })
  const parent = "completed-compaction-parent"
  await launch(current.captured, {
    child: "compaction-child",
    parent,
    status: "completed",
    output: "complete checkpoint result",
  })
  await current.controller.activate(parent)
  const [event] = deliveries(filePath, parent)
  assert.equal(event.kind, "terminal")
  const semanticHighWater = readStore(filePath).parents.find(
    (entry) => entry.parentSessionId === parent
  ).nextSemanticRevision

  const compactionRequest = {
    sessionID: parent,
    system: [],
    messages: [{ role: "user", content: [{ type: "text", text: "compact" }] }],
  }
  for (const hook of current.captured.sessionHooks.compaction || []) await hook(compactionRequest)
  assert.equal((readStore(filePath).checkpoints || []).length, 0)
  assert.equal(fake.calls.length, 1, "a compaction request is not a completed event")

  fake.host.compactionEpoch = "epoch-b"
  current.events.push({
    type: "session.compaction.completed",
    data: { sessionID: parent, epoch: "epoch-b" },
  })
  await waitFor(
    () => (readStore(filePath).checkpoints || []).length === 1 && fake.calls.length === 2,
    "first completed-compaction checkpoint and recovery"
  )
  await assertSingleValidCheckpoint(sink, parent)
  assert.equal(
    readStore(filePath).parents.find((entry) => entry.parentSessionId === parent)
      .nextSemanticRevision,
    semanticHighWater
  )
  assert.notEqual(deliveries(filePath, parent)[0].state, "acknowledged")

  fake.host.compactionEpoch = "epoch-c"
  current.events.push({
    type: "session.compaction.completed",
    sessionID: parent,
    epoch: "epoch-c",
  })
  await waitFor(
    () => (readStore(filePath).checkpoints || []).length === 2 && fake.calls.length === 3,
    "repeated completed-compaction publication"
  )
  const second = await assertSingleValidCheckpoint(sink, parent)
  assert.equal(second.payload.outcomes[0].deliveryState, "pending")

  const damaged = sink.values(parent)
  damaged.find((entry) => entry.key === second.shards[0].key).value = "corrupt"
  sink.seed(parent, damaged)
  await current.cleanup()
  const restarted = await startRuntime(t, filePath, { candidateHost: fake.host })
  await waitFor(
    () => (readStore(filePath).checkpoints || []).length === 3 && fake.calls.length === 4,
    "already-advanced setup epoch rebuild and recovery"
  )
  await assertSingleValidCheckpoint(sink, parent)
  assert.equal(
    readStore(filePath).parents.find((entry) => entry.parentSessionId === parent)
      .nextSemanticRevision,
    semanticHighWater
  )

  await acknowledgeRuntimeAttempt(restarted, fake, parent, event.eventId)
  assert.equal(deliveries(filePath, parent)[0].state, "acknowledged")
  await restarted.cleanup()
})

test("fork cleanup removes copied owned state without ownership, ack, sequence, or history transfer", async (t) => {
  const filePath = temporaryStore(t)
  const sink = makeInstructionSink()
  const fake = attachInstructionSink(makeCandidateHost(), sink)
  const current = await startRuntime(t, filePath, { candidateHost: fake.host })
  const parent = "fork-source-parent"
  const fork = "fork-destination-parent"
  await launch(current.captured, {
    child: "fork-source-child",
    parent,
    status: "completed",
    output: "source result",
  })
  await current.controller.activate(parent)
  const [sourceEvent] = deliveries(filePath, parent)
  const acknowledged = await acknowledgeRuntimeAttempt(current, fake, parent, sourceEvent.eventId)
  fake.host.compactionEpoch = "epoch-fork"
  await current.controller.handleCompactionCompleted(parent, "epoch-fork")
  const original = readStore(filePath)
  sink.seed(fork, [
    ...sink.values(parent),
    { key: "foreign.fork-entry", value: "retain foreign fork state" },
  ])

  current.events.push({
    type: "experimental.idle",
    sessionID: fork,
    lastSuccessfulPrimary: {
      hashAlgorithm: REQUEST_HASH_ALGORITHM,
      messageIDs: [acknowledged.message.id],
      messageHashes: {
        [acknowledged.message.id]: hashRequestMessage(acknowledged.message),
      },
    },
  })
  await turn()
  assert.deepEqual(readStore(filePath), original, "a copied ack cannot change the source parent")

  current.events.push({
    type: "session.fork",
    data: { parentSessionId: parent, forkSessionId: fork },
  })
  await waitFor(
    () =>
      sink
        .values(fork)
        .every(
          (entry) =>
            entry.key !== CHECKPOINT_MANIFEST_KEY && !entry.key.startsWith(OWNED_CHECKPOINT_PREFIX)
        ),
    "fork event cleanup"
  )
  assert.deepEqual(readStore(filePath), original)
  assert.equal(
    sink.values(fork).find((entry) => entry.key === "foreign.fork-entry").value,
    "retain foreign fork state"
  )
  await assertSingleValidCheckpoint(sink, parent)

  const forkContext = await renderContext(current.captured, fork, "fork turn", [
    acknowledged.message,
  ])
  assert.ok(
    forkContext.messages.some((message) => message.id === acknowledged.message.id),
    "copied synthetic history is never rewritten or deleted"
  )
  await current.controller.activate(fork)
  await launch(current.captured, { child: "fork-independent-child", parent: fork })
  const forkParent = readStore(filePath).parents.find((entry) => entry.parentSessionId === fork)
  assert.equal(forkParent.checkpointSequence, 0)
  assert.equal(forkParent.nextSemanticRevision, 2)
  assert.ok(deliveries(filePath, fork).every((event) => event.semanticRevision === 1))
  assert.notEqual(
    taskStatus(await status(current.captured, fork), "fork-independent-child").id,
    taskStatus(await status(current.captured, "fork-source-parent"), "fork-source-child").id
  )

  const missedFork = "fork-missed-event-parent"
  sink.seed(missedFork, sink.values(parent))
  const cleanupGate = sink.blockNext({ type: "delete", kind: "entry" })
  let contextCompletedBeforeCleanup = false
  const missedContext = renderContext(
    current.captured,
    missedFork,
    "first missed-fork context"
  ).then((context) => {
    contextCompletedBeforeCleanup = true
    return context
  })
  await cleanupGate.entered
  await turn()
  const completedBeforeRelease = contextCompletedBeforeCleanup
  cleanupGate.release()
  await missedContext
  assert.equal(completedBeforeRelease, false, "first fork context awaits missed-event cleanup")
  assert.ok(
    sink
      .values(missedFork)
      .every(
        (entry) =>
          entry.key !== CHECKPOINT_MANIFEST_KEY && !entry.key.startsWith(OWNED_CHECKPOINT_PREFIX)
      )
  )
  assert.deepEqual(
    readStore(filePath).jobs.find((job) => job.hostTaskId === "fork-source-child"),
    original.jobs.find((job) => job.hostTaskId === "fork-source-child")
  )
})

test("precise revert accepts event, attempt, or message identity and rejects stale proof", async (t) => {
  for (const identityKind of ["event", "attempt", "message"]) {
    await t.test(identityKind, async (t) => {
      const filePath = temporaryStore(t)
      const sink = makeInstructionSink()
      const fake = attachInstructionSink(makeCandidateHost(), sink)
      const current = await startRuntime(t, filePath, { candidateHost: fake.host })
      const parent = `precise-revert-${identityKind}-parent`
      await launch(current.captured, {
        child: `${identityKind}-target-child`,
        parent,
        status: "completed",
        output: "target result",
      })
      await launch(current.captured, {
        child: `${identityKind}-other-child`,
        parent,
        status: "completed",
        output: "other result",
      })
      await current.controller.activate(parent)
      const [target, other] = deliveries(filePath, parent)
      const old = await acknowledgeRuntimeAttempt(current, fake, parent, target.eventId)
      await acknowledgeRuntimeAttempt(current, fake, parent, other.eventId)
      const executionBefore = readStore(filePath).jobs
      const otherBefore = deliveries(filePath, parent).find(
        (event) => event.eventId === other.eventId
      )
      const highWater = readStore(filePath).parents.find(
        (entry) => entry.parentSessionId === parent
      ).nextSemanticRevision
      const affectedAttemptIds = identityKind === "attempt" ? [old.attempt.attemptId] : undefined
      const affectedMessageIds = identityKind === "message" ? [old.attempt.messageId] : undefined
      const affectedEventIds = identityKind === "event" ? [target.eventId] : undefined

      await current.controller.handleRevert({
        parentSessionId: parent,
        affectedEventIds,
        affectedAttemptIds,
        affectedMessageIds,
      })
      const reverted = deliveries(filePath, parent).find(
        (event) => event.eventId === target.eventId
      )
      assert.equal(reverted.generation, 1)
      assert.notEqual(reverted.state, "acknowledged")
      assert.equal(reverted.semanticRevision, target.semanticRevision)
      assert.deepEqual(
        deliveries(filePath, parent).find((event) => event.eventId === other.eventId),
        otherBefore
      )
      assert.deepEqual(
        readStore(filePath).jobs.map(({ notificationState, ...job }) => job),
        executionBefore.map(({ notificationState, ...job }) => job)
      )
      assert.equal(
        readStore(filePath).parents.find((entry) => entry.parentSessionId === parent)
          .nextSemanticRevision,
        highWater
      )
      assert.equal(
        await current.controller.handleInboxDelivered({
          type: "session.inbox.delivered",
          sessionID: parent,
          message: {
            id: old.attempt.messageId,
            role: "user",
            parts: [{ type: "text", text: old.text }],
          },
        }),
        false
      )
      assert.deepEqual(
        await current.controller.handleExperimentalIdle({
          type: "experimental.idle",
          sessionID: parent,
          lastSuccessfulPrimary: {
            hashAlgorithm: REQUEST_HASH_ALGORITHM,
            messageIDs: [old.message.id],
            messageHashes: { [old.message.id]: hashRequestMessage(old.message) },
          },
        }),
        []
      )
      assert.notEqual(
        deliveries(filePath, parent).find((event) => event.eventId === target.eventId).state,
        "acknowledged"
      )
    })
  }
})

test("ambiguous multi-segment revert advances every segment without execution rollback", async (t) => {
  const current = await openCheckpointFixture(t, { result: "🚀λ结果".repeat(20_000) })
  const fake = attachInstructionSink(makeCandidateHost(), makeInstructionSink())
  const controller = createDurableV2Controller({
    board: current.board,
    host: fake.host,
    storageDurable: true,
    idGenerator: (() => {
      let id = 0
      return () => `revert-${++id}`.padEnd(36, "0")
    })(),
  })
  testStates.get(t).cleanups.push(() => controller.dispose())
  await controller.activate(current.parent)
  const events = current.board.listSemanticEvents(current.parent)
  const launch = events.find((event) => event.kind === "launched")
  const terminal = events.find((event) => event.kind === "terminal")
  assert.ok(terminal.segments.length > 1)
  const { notificationState: ignoredNotification, ...executionBefore } = structuredClone(
    current.board.get(terminal.jobId)
  )
  const oldTerminalAttempts = new Map(
    terminal.segments.map((segment) => [
      segment.index,
      segment.attempts.map((attempt) => attempt.attemptId),
    ])
  )
  const highWater = current.board.getParentProtocol(current.parent).nextSemanticRevision

  async function acknowledgeDirect(eventId, segmentIndex) {
    const event = current.board
      .listSemanticEvents(current.parent)
      .find((entry) => entry.eventId === eventId)
    const segment = event.segments[segmentIndex]
    const attempt = segment.attempts.find((entry) => entry.attemptId === segment.currentAttemptId)
    const call = fake.calls.find(
      (input) => parseEventSegment(input.text)?.attemptId === attempt.attemptId
    )
    await controller.handleInboxDelivered({
      type: "session.inbox.delivered",
      sessionID: current.parent,
      message: {
        id: attempt.messageId,
        role: "user",
        parts: [{ type: "text", text: call.text }],
      },
    })
    const message = {
      id: attempt.messageId,
      role: "user",
      parts: [{ type: "text", text: call.text }],
      content: [{ type: "text", text: call.text }],
    }
    controller.observeContext({
      parentSessionId: current.parent,
      requestKind: "primary",
      messages: [message],
    })
    await controller.handleExperimentalIdle({
      type: "experimental.idle",
      sessionID: current.parent,
      lastSuccessfulPrimary: {
        hashAlgorithm: REQUEST_HASH_ALGORITHM,
        messageIDs: [message.id],
        messageHashes: { [message.id]: hashRequestMessage(message) },
      },
    })
  }

  await acknowledgeDirect(launch.eventId, 0)
  for (let index = 0; index < terminal.segments.length; index += 1) {
    await waitFor(() =>
      fake.calls.some(
        (input) =>
          parseEventSegment(input.text)?.eventId === terminal.eventId &&
          parseEventSegment(input.text)?.segmentIndex === index
      )
    )
    await acknowledgeDirect(terminal.eventId, index)
  }
  assert.equal(
    current.board
      .listSemanticEvents(current.parent)
      .find((event) => event.eventId === launch.eventId).supersededByEventId,
    undefined,
    "supersession is per job, not across the fixture's active and terminal jobs"
  )

  await controller.handleRevert({ parentSessionId: current.parent, ambiguous: true })
  const reverted = current.board.listSemanticEvents(current.parent)
  assert.ok(reverted.every((event) => event.generation === 1))
  const reopenedTerminal = reverted.find((event) => event.eventId === terminal.eventId)
  assert.ok(reopenedTerminal.segments.every((segment) => segment.state === "pending"))
  for (const segment of reopenedTerminal.segments) {
    for (const oldAttemptId of oldTerminalAttempts.get(segment.index)) {
      assert.equal(
        segment.attempts.find((attempt) => attempt.attemptId === oldAttemptId)?.invalidatedAt !==
          undefined,
        true
      )
    }
  }
  assert.equal(
    reverted.find((event) => event.eventId === launch.eventId).supersededByEventId,
    undefined
  )
  const { notificationState: revertedNotification, ...revertedExecution } = current.board.get(
    terminal.jobId
  )
  assert.deepEqual(revertedExecution, executionBefore)
  assert.equal(current.board.getParentProtocol(current.parent).nextSemanticRevision, highWater)
})

test("revert preserves pruning boundaries and repairs supersession before recovery", async (t) => {
  const current = await openCheckpointFixture(t, { withResult: false })
  const fake = attachInstructionSink(makeCandidateHost(), makeInstructionSink())
  const controller = createDurableV2Controller({
    board: current.board,
    host: fake.host,
    storageDurable: true,
    idGenerator: (() => {
      let id = 0
      return () => `anchor-${++id}`.padEnd(36, "0")
    })(),
  })
  testStates.get(t).cleanups.push(() => controller.dispose())
  await controller.activate(current.parent)
  const terminal = current.board
    .listSemanticEvents(current.parent)
    .find((event) => event.kind === "terminal")
  const initialSegment = terminal.segments[0]
  const initialAttempt = initialSegment.attempts.find(
    (attempt) => attempt.attemptId === initialSegment.currentAttemptId
  )
  const initialText = fake.calls.find(
    (input) => parseEventSegment(input.text)?.attemptId === initialAttempt.attemptId
  ).text
  await controller.handleInboxDelivered({
    type: "session.inbox.delivered",
    sessionID: current.parent,
    message: {
      id: initialAttempt.messageId,
      role: "user",
      parts: [{ type: "text", text: initialText }],
    },
  })
  const message = {
    id: initialAttempt.messageId,
    role: "user",
    parts: [{ type: "text", text: initialText }],
    content: [{ type: "text", text: initialText }],
  }
  controller.observeContext({
    parentSessionId: current.parent,
    requestKind: "primary",
    messages: [message],
  })

  const backfill = (
    await current.board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: terminal.jobId,
      state: "completed",
      resultSummary: "updated complete result",
    })
  ).event
  await controller.trigger(current.parent, "semantic-commit")
  const backfillSegment = current.board
    .listSemanticEvents(current.parent)
    .find((event) => event.eventId === backfill.eventId).segments[0]
  const backfillAttempt = backfillSegment.attempts.find(
    (attempt) => attempt.attemptId === backfillSegment.currentAttemptId
  )
  const backfillText = fake.calls.find(
    (input) => parseEventSegment(input.text)?.attemptId === backfillAttempt.attemptId
  ).text
  await controller.handleInboxDelivered({
    type: "session.inbox.delivered",
    sessionID: current.parent,
    message: {
      id: backfillAttempt.messageId,
      role: "user",
      parts: [{ type: "text", text: backfillText }],
    },
  })
  const backfillMessage = {
    ...message,
    id: backfillAttempt.messageId,
    parts: [{ type: "text", text: backfillText }],
    content: [{ type: "text", text: backfillText }],
  }
  controller.observeContext({
    parentSessionId: current.parent,
    requestKind: "primary",
    messages: [backfillMessage],
  })
  await controller.handleExperimentalIdle({
    type: "experimental.idle",
    sessionID: current.parent,
    lastSuccessfulPrimary: {
      hashAlgorithm: REQUEST_HASH_ALGORITHM,
      messageIDs: [backfillMessage.id],
      messageHashes: { [backfillMessage.id]: hashRequestMessage(backfillMessage) },
    },
  })
  assert.ok(
    current.board
      .listSemanticEvents(current.parent)
      .filter(
        (event) =>
          event.jobId === terminal.jobId &&
          event.eventId !== backfill.eventId &&
          event.state !== "acknowledged"
      )
      .every((event) => event.supersededByEventId === backfill.eventId)
  )

  await controller.handleRevert({
    parentSessionId: current.parent,
    affectedEventIds: [backfill.eventId],
  })
  const repaired = current.board
    .listSemanticEvents(current.parent)
    .filter((event) => event.jobId === terminal.jobId)
  assert.equal(repaired.find((event) => event.eventId === backfill.eventId).generation, 1)
  assert.ok(repaired.every((event) => event.supersededByEventId === undefined))
  assert.equal(current.board.get(terminal.jobId).resultSummary, "updated complete result")
  await acknowledgeControllerAttempt({
    controller,
    board: current.board,
    fake,
    parent: current.parent,
    eventId: backfill.eventId,
  })

  await controller.handleExperimentalIdle({
    type: "experimental.idle",
    sessionID: current.parent,
    lastSuccessfulPrimary: {
      hashAlgorithm: REQUEST_HASH_ALGORITHM,
      messageIDs: [backfillMessage.id],
      messageHashes: { [backfillMessage.id]: hashRequestMessage(backfillMessage) },
    },
  })
  await current.board.prune({ maxAcknowledged: 0 })
  const prunedSnapshot = current.board.snapshot()
  await controller.handleRevert({
    parentSessionId: current.parent,
    affectedEventIds: [backfill.eventId],
    ambiguous: false,
  })
  assert.deepEqual(current.board.snapshot(), prunedSnapshot)
  assert.equal(current.board.get(terminal.jobId), undefined)
})

test("revert does not resurrect an evicted unacknowledged attempt identity", async (t) => {
  const current = await openCheckpointFixture(t)
  const fake = attachInstructionSink(makeCandidateHost(), current.sink)
  const controller = createDurableV2Controller({
    board: current.board,
    host: fake.host,
    storageDurable: true,
  })
  testStates.get(t).cleanups.push(() => controller.dispose())
  await controller.activate(current.parent)
  const terminal = current.board
    .listSemanticEvents(current.parent)
    .find((event) => event.kind === "terminal")
  const evictedAttemptId = terminal.segments[0].currentAttemptId
  fake.host.compactionEpoch = "epoch-eviction"
  await controller.handleCompactionCompleted(current.parent, "epoch-eviction")
  const afterCompaction = current.board.listSemanticEvents(current.parent)
  assert.ok(
    afterCompaction
      .find((event) => event.eventId === terminal.eventId)
      .segments.every((segment) =>
        segment.attempts.every((attempt) => attempt.attemptId !== evictedAttemptId)
      )
  )

  await controller.handleRevert({
    parentSessionId: current.parent,
    affectedAttemptIds: [evictedAttemptId],
    ambiguous: false,
  })
  assert.deepEqual(current.board.listSemanticEvents(current.parent), afterCompaction)
})

test("coalesced empty and precise reverts retain the required recovery pass", async (t) => {
  const current = await openCheckpointFixture(t)
  const blocked = deferred()
  const fake = attachInstructionSink(
    makeCandidateHost((input, count) =>
      count === 1 ? blocked.promise : { messageId: `coalesced-revert-${count}` }
    ),
    current.sink
  )
  const controller = createDurableV2Controller({
    board: current.board,
    host: fake.host,
    storageDurable: true,
  })
  testStates.get(t).cleanups.push(() => controller.dispose())
  t.after(() => blocked.resolve({ messageId: "coalesced-revert-cleanup" }))
  const activation = controller.activate(current.parent)
  await waitFor(() => fake.calls.length === 1, "blocking setup admission")
  const terminal = current.board
    .listSemanticEvents(current.parent)
    .find((event) => event.kind === "terminal")

  const empty = controller.handleRevert({
    parentSessionId: current.parent,
    affectedAttemptIds: ["already-evicted-attempt"],
    ambiguous: false,
  })
  const precise = controller.handleRevert({
    parentSessionId: current.parent,
    affectedEventIds: [terminal.eventId],
    ambiguous: false,
  })
  blocked.resolve({ messageId: "coalesced-revert-1" })
  await Promise.all([activation, empty, precise])

  const reopened = current.board
    .listSemanticEvents(current.parent)
    .find((event) => event.eventId === terminal.eventId)
  assert.equal(reopened.generation, 1)
  assert.ok(reopened.segments[0].currentAttemptId, "the precise reopen admits a fresh attempt")
  assert.ok(
    fake.calls.some((input) => {
      const envelope = parseEventSegment(input.text)
      return envelope?.eventId === terminal.eventId && envelope.generation === 1
    })
  )
})

test("checkpoint disposal fences a blocked retiring manifest before replacement publication", async (t) => {
  const current = await openCheckpointFixture(t)
  const retiringAdapter = current.adapter
  await retiringAdapter.publishCheckpoint(current.parent)

  const manifestGate = current.sink.blockNext({ type: "write", kind: "manifest" })
  const retiringPublication = retiringAdapter.publishCheckpoint(current.parent)
  await manifestGate.entered
  let disposalSettled = false
  const disposal = Promise.resolve(retiringAdapter.dispose()).finally(() => {
    disposalSettled = true
  })

  let replacementPublished = false
  let replacementManifest
  const replacement = (async () => {
    await current.restart()
    await current.adapter.publishCheckpoint(current.parent)
    replacementManifest = current.sink
      .values(current.parent)
      .find((entry) => entry.key === CHECKPOINT_MANIFEST_KEY).value
    replacementPublished = true
  })()

  // If disposal settled early, the old adapter is unfenced: deterministically
  // finish replacement publication before releasing its late manifest write.
  // A draining adapter instead keeps restart pending until that release.
  await turn()
  if (disposalSettled) {
    await waitFor(() => replacementPublished, "unfenced replacement publication")
  } else {
    for (let index = 0; index < 12; index += 1) await turn()
    assert.equal(replacementPublished, false, "replacement waits for the retiring tail")
  }
  manifestGate.release()
  const [retired] = await Promise.all([retiringPublication, replacement, disposal])

  assert.equal(retired.status, "disposed")
  assert.equal(replacementPublished, true)
  assert.equal(
    current.sink.values(current.parent).find((entry) => entry.key === CHECKPOINT_MANIFEST_KEY)
      .value,
    replacementManifest,
    "a retiring manifest cannot overwrite the replacement's selected tree"
  )
  await assertSingleValidCheckpoint(current.sink, current.parent)
})

test("stale completed compaction neither recovers nor clears unresolved evidence", async (t) => {
  const filePath = temporaryStore(t)
  const sink = makeInstructionSink()
  const fake = attachInstructionSink(makeCandidateHost(), sink)
  const current = await startRuntime(t, filePath, { candidateHost: fake.host })
  const parent = "stale-compaction-parent"
  await launch(current.captured, {
    child: "stale-compaction-child",
    parent,
    status: "completed",
    output: "retain the unresolved result",
  })
  await current.controller.activate(parent)
  const [event] = deliveries(filePath, parent)
  const original = currentAttempt(filePath, parent, event.eventId)
  const originalCall = fake.calls[0]
  const message = {
    id: original.attempt.messageId,
    role: "user",
    parts: [{ type: "text", text: originalCall.text }],
    content: [{ type: "text", text: originalCall.text }],
  }
  assert.equal(
    await current.controller.handleInboxDelivered({
      type: "session.inbox.delivered",
      sessionID: parent,
      message,
    }),
    true
  )
  const semanticHighWater = readStore(filePath).parents.find(
    (entry) => entry.parentSessionId === parent
  ).nextSemanticRevision

  fake.host.compactionEpoch = "epoch-b"
  await current.controller.handleCompactionCompleted(parent, "epoch-a")
  const afterStale = currentAttempt(filePath, parent, event.eventId)
  current.controller.observeContext({
    parentSessionId: parent,
    requestKind: "primary",
    messages: [message],
  })
  const acknowledged = await current.controller.handleExperimentalIdle({
    type: "experimental.idle",
    sessionID: parent,
    lastSuccessfulPrimary: {
      hashAlgorithm: REQUEST_HASH_ALGORITHM,
      messageIDs: [message.id],
      messageHashes: { [message.id]: hashRequestMessage(message) },
    },
  })

  assert.deepEqual(
    {
      syntheticAdmissions: fake.calls.length,
      checkpointRecords: (readStore(filePath).checkpoints || []).length,
      selectedAttempt: afterStale.attempt.attemptId,
      stateBeforeProof: afterStale.event.state,
      acknowledged,
      semanticHighWater: readStore(filePath).parents.find(
        (entry) => entry.parentSessionId === parent
      ).nextSemanticRevision,
    },
    {
      syntheticAdmissions: 1,
      checkpointRecords: 0,
      selectedAttempt: original.attempt.attemptId,
      stateBeforeProof: "injected",
      acknowledged: [`${event.eventId}/0`],
      semanticHighWater,
    }
  )
})

test("stale and valid completed compactions coalesce in either insertion order", async (t) => {
  for (const epochs of [
    ["epoch-a", "epoch-b"],
    ["epoch-b", "epoch-a"],
  ]) {
    await t.test(epochs.join(" then "), async (t) => {
      const filePath = temporaryStore(t)
      const sink = makeInstructionSink()
      const blocked = deferred()
      const fake = attachInstructionSink(
        makeCandidateHost((input, count) =>
          count === 1 ? blocked.promise : { messageId: `coalesced-compaction-${count}` }
        ),
        sink
      )
      const current = await startRuntime(t, filePath, { candidateHost: fake.host })
      const parent = `coalesced-compaction-${epochs[0]}-parent`
      await launch(current.captured, {
        child: `coalesced-compaction-${epochs[0]}-child`,
        parent,
        status: "completed",
        output: "one valid recovery",
      })
      const activation = current.controller.activate(parent)
      await waitFor(() => fake.calls.length === 1, "blocking setup admission")
      fake.host.compactionEpoch = "epoch-b"
      const completions = epochs.map((epoch) =>
        current.controller.handleCompactionCompleted(parent, epoch)
      )
      blocked.resolve({ messageId: "coalesced-compaction-1" })
      await Promise.all([activation, ...completions])

      assert.equal(fake.calls.length, 2, "one setup admission and one valid-event pass")
      assert.equal((readStore(filePath).checkpoints || []).length, 1)
      await assertSingleValidCheckpoint(sink, parent)
      assert.ok(deliveries(filePath, parent).every((event) => event.state !== "acknowledged"))
    })
  }
})

test("first-ever pre-preparation and pre-shard crashes reconcile on reopen", async (t) => {
  for (const phase of ["pre-preparation", "pre-shard"]) {
    await t.test(phase, async (t) => {
      const filePath = temporaryStore(t)
      const sink = makeInstructionSink()
      const fake = attachInstructionSink(makeCandidateHost(), sink)
      const first = await startRuntime(t, filePath, { candidateHost: fake.host })
      const parent = `first-crash-${phase}-parent`
      await launch(first.captured, {
        child: `first-crash-${phase}-child`,
        parent,
        status: "completed",
        output: "first crash result",
      })
      await first.controller.activate(parent)
      const semanticHighWater = readStore(filePath).parents.find(
        (entry) => entry.parentSessionId === parent
      ).nextSemanticRevision
      assert.equal((readStore(filePath).checkpoints || []).length, 0)

      if (phase === "pre-shard") {
        fake.host.compactionEpoch = "epoch-b"
        sink.failNext({ type: "write", kind: "shard", occurrence: 1 })
        await assert.rejects(
          first.controller.handleCompactionCompleted(parent, "epoch-b"),
          /injected/
        )
        assert.equal((readStore(filePath).checkpoints || []).length, 1)
        assert.equal(sink.values(parent).length, 0)
      }
      const admissionsBeforeRestart = fake.calls.length
      await first.cleanup()

      fake.host.compactionEpoch = phase === "pre-shard" ? "epoch-c" : "epoch-b"
      await startRuntime(t, filePath, { candidateHost: fake.host })
      await waitFor(
        () => fake.calls.length === admissionsBeforeRestart + 1,
        `${phase} reopen recovery admission`
      )
      const checkpoint = await assertSingleValidCheckpoint(sink, parent)
      const records = (readStore(filePath).checkpoints || []).filter(
        (entry) => entry.parentSessionId === parent
      )
      assert.equal(records.length, phase === "pre-shard" ? 2 : 1)
      assert.ok(records.some((entry) => entry.checkpointId === checkpoint.checkpointId))
      assert.equal(
        readStore(filePath).parents.find((entry) => entry.parentSessionId === parent)
          .nextSemanticRevision,
        semanticHighWater
      )
      assert.ok(deliveries(filePath, parent).every((event) => event.state !== "acknowledged"))
    })
  }
})

test("delayed fork cleanup preserves an independently published target tree", async (t) => {
  const filePath = temporaryStore(t)
  const sink = makeInstructionSink()
  const fake = attachInstructionSink(makeCandidateHost(), sink)
  const current = await startRuntime(t, filePath, { candidateHost: fake.host })
  const parent = "delayed-fork-source"
  const fork = "delayed-fork-independent-target"
  await launch(current.captured, {
    child: "delayed-fork-source-child",
    parent,
    status: "completed",
    output: "source result",
  })
  await current.controller.activate(parent)
  fake.host.compactionEpoch = "epoch-source"
  await current.controller.handleCompactionCompleted(parent, "epoch-source")

  sink.seed(fork, sink.values(parent))
  await current.controller.activate(fork)
  fake.host.compactionEpoch = "epoch-target"
  await current.controller.handleCompactionCompleted(fork, "epoch-target")
  const independent = await assertSingleValidCheckpoint(sink, fork)
  const manifestBefore = independent.manifest.value
  const sourceBefore = readStore(filePath).parents.find((entry) => entry.parentSessionId === parent)
  const targetRecordsBefore = (readStore(filePath).checkpoints || []).filter(
    (entry) => entry.parentSessionId === fork
  )
  sink.seed(fork, [
    ...sink.values(fork),
    { key: `${OWNED_CHECKPOINT_PREFIX}copied-orphan`, value: "remove only this orphan" },
  ])

  await current.controller.handleFork({ parentSessionId: parent, forkSessionId: fork })
  const preserved = await assertSingleValidCheckpoint(sink, fork)
  assert.equal(preserved.checkpointId, independent.checkpointId)
  assert.equal(preserved.manifest.value, manifestBefore)
  assert.ok(
    sink.values(fork).every((entry) => entry.key !== `${OWNED_CHECKPOINT_PREFIX}copied-orphan`)
  )
  assert.deepEqual(
    readStore(filePath).parents.find((entry) => entry.parentSessionId === parent),
    sourceBefore
  )
  assert.deepEqual(
    (readStore(filePath).checkpoints || []).filter((entry) => entry.parentSessionId === fork),
    targetRecordsBefore
  )
})

test("fork cleanup leaves a valid target tree without trustworthy Board ownership untouched", async (t) => {
  const filePath = temporaryStore(t)
  const sink = makeInstructionSink()
  const fake = attachInstructionSink(makeCandidateHost(), sink)
  const current = await startRuntime(t, filePath, { candidateHost: fake.host })
  const source = "trusted-fork-source"
  await current.controller.activate(source)

  const external = "untracked-independent-target"
  const externalBoard = await JobBoard.open({
    store: new JsonJobStore({
      filePath: path.join(path.dirname(filePath), "external-board.json"),
      clock: () => 100,
    }),
    clock: () => 100,
    idGenerator: () => "unused-external-job",
  })
  await externalBoard.activateCandidateParent(external)
  const externalAdapter = createCheckpointAdapter({
    board: externalBoard,
    host: fake.host,
  })
  testStates.get(t).cleanups.push(async () => {
    await externalAdapter.dispose()
    await externalBoard.close()
  })
  await externalAdapter.publishCheckpoint(external)
  const before = await assertSingleValidCheckpoint(sink, external)
  assert.equal(
    readStore(filePath).parents.some((entry) => entry.parentSessionId === external),
    false
  )

  await current.controller.handleFork({ parentSessionId: source, forkSessionId: external })
  const after = await assertSingleValidCheckpoint(sink, external)
  assert.equal(after.manifest.value, before.manifest.value)
})

test("controller disposal awaits its checkpoint tail before replacement reconciliation", async (t) => {
  const current = await openCheckpointFixture(t)
  const fake = attachInstructionSink(makeCandidateHost(), current.sink)
  const controller = createDurableV2Controller({
    board: current.board,
    host: fake.host,
    storageDurable: true,
  })
  await controller.activate(current.parent)
  fake.host.compactionEpoch = "controller-dispose-epoch"
  const manifestGate = current.sink.blockNext({ type: "write", kind: "manifest" })
  const publication = controller.handleCompactionCompleted(
    current.parent,
    "controller-dispose-epoch"
  )
  await manifestGate.entered

  let disposalSettled = false
  const disposal = controller.dispose().finally(() => {
    disposalSettled = true
  })
  await turn()
  const settledBeforeRelease = disposalSettled
  manifestGate.release()
  await Promise.all([publication, disposal])
  assert.equal(settledBeforeRelease, false, "controller disposal drains the adapter tail")

  await current.adapter.reconcileCheckpoint(current.parent)
  await assertSingleValidCheckpoint(current.sink, current.parent)
})

test("seeded lifecycle faults preserve terminal, parent, proof, result, attempt, and checkpoint invariants", async (t) => {
  let seed = 0x5eed1234
  const random = () => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0
    return seed / 0x1_0000_0000
  }
  const completeResult = `complete-${"🚀λ结果".repeat(70_000)}`
  const current = await openCheckpointFixture(t, {
    parent: "property-parent",
    withResult: false,
  })
  const otherParent = "property-other-parent"
  const fake = attachInstructionSink(makeCandidateHost(), current.sink)
  let nextId = 0
  let controller
  const makeController = () =>
    createDurableV2Controller({
      board: current.board,
      host: fake.host,
      storageDurable: true,
      idGenerator: () => `property-${++nextId}`.padEnd(36, "0"),
    })
  controller = makeController()
  testStates.get(t).cleanups.push(() => controller.dispose())
  await controller.activate(current.parent)
  await controller.activate(otherParent)
  const initialTerminal = current.board
    .listSemanticEvents(current.parent)
    .find((event) => event.kind === "terminal")
  await acknowledgeControllerAttempt({
    controller,
    board: current.board,
    fake,
    parent: current.parent,
    eventId: initialTerminal.eventId,
  })
  const backfill = (
    await current.board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: initialTerminal.jobId,
      state: "completed",
      resultSummary: completeResult,
    })
  ).event
  await controller.trigger(current.parent, "semantic-commit")
  const semanticHighWater = current.board.getParentProtocol(current.parent).nextSemanticRevision

  for (let iteration = 0; iteration < 6; iteration += 1) {
    await controller.handleRevert({
      parentSessionId: current.parent,
      affectedEventIds: [backfill.eventId],
      ambiguous: random() < 0.5,
    })
    if (random() < 0.5) {
      await controller.handleUnprovedSuccessfulIdle(current.parent)
      assert.notEqual(
        current.board
          .listSemanticEvents(current.parent)
          .find((event) => event.eventId === backfill.eventId).state,
        "acknowledged"
      )
    }

    fake.host.compactionEpoch = `property-epoch-${iteration}`
    if (iteration === 2) {
      current.sink.failNext({ type: "write", kind: "shard", occurrence: 1 })
      await assert.rejects(
        controller.handleCompactionCompleted(current.parent, fake.host.compactionEpoch),
        /injected/
      )
    } else {
      await controller.handleCompactionCompleted(current.parent, fake.host.compactionEpoch)
    }
    if (iteration % 2 === 1 && iteration !== 2) {
      await acknowledgeControllerAttempt({
        controller,
        board: current.board,
        fake,
        parent: current.parent,
        eventId: backfill.eventId,
      })
    }

    await controller.dispose()
    await current.restart()
    controller = makeController()
    await controller.activate(current.parent)
    await controller.activate(otherParent)
    await assertSingleValidCheckpoint(current.sink, current.parent)
    await assertSingleValidCheckpoint(current.sink, otherParent)

    const snapshot = current.board.snapshot()
    const terminalJob = snapshot.jobs.find((job) => job.id === initialTerminal.jobId)
    assert.equal(terminalJob.executionState, "completed")
    assert.equal(terminalJob.resultSummary, completeResult)
    assert.equal(
      current.board.getParentProtocol(current.parent).nextSemanticRevision,
      semanticHighWater
    )
    assert.equal(current.board.getParentProtocol(otherParent).nextSemanticRevision, 1)
    assert.equal(
      current.board.getParentProtocol(otherParent).checkpointSequence,
      1,
      "an existing empty candidate gets one conservative reopen baseline, not new semantic work"
    )
    assert.deepEqual(current.board.listSemanticEvents(otherParent), [])
    assert.ok(snapshot.jobs.every((job) => job.parentSessionId === current.parent))
    for (const event of current.board.listSemanticEvents(current.parent)) {
      assert.equal(event.parentSessionId, current.parent)
      assert.ok(event.segments.every((segment) => segment.attempts.length <= 3))
    }
  }
})

test("deterministic competing schedules preserve invariants after late settlement and restart", async (t) => {
  const completeResult = `complete-${"λ🚀schedule".repeat(20_000)}`
  const current = await openCheckpointFixture(t, {
    parent: "deterministic-schedule-parent",
    withResult: false,
  })
  const otherParent = "deterministic-schedule-other-parent"
  let pendingAdmission = null
  const fake = attachInstructionSink(
    makeCandidateHost((input, count) => {
      if (pendingAdmission) {
        const selected = pendingAdmission
        pendingAdmission = null
        selected.entered.resolve(input)
        return selected.release.promise
      }
      return { messageId: `deterministic-message-${count}` }
    }),
    current.sink
  )

  function blockNextAdmission() {
    const gate = { entered: deferred(), release: deferred() }
    pendingAdmission = gate
    return gate
  }

  let nextId = 0
  let controller
  const makeController = () =>
    createDurableV2Controller({
      board: current.board,
      host: fake.host,
      storageDurable: true,
      idGenerator: () => `deterministic-${++nextId}`.padEnd(36, "0"),
    })
  controller = makeController()
  testStates.get(t).cleanups.push(() => controller.dispose())
  await controller.activate(current.parent)
  await controller.activate(otherParent)

  const initialTerminal = current.board
    .listSemanticEvents(current.parent)
    .find((event) => event.kind === "terminal")
  await acknowledgeControllerAttempt({
    controller,
    board: current.board,
    fake,
    parent: current.parent,
    eventId: initialTerminal.eventId,
  })
  const backfill = (
    await current.board.appendSemanticEvent({
      type: "terminal",
      idOrAlias: initialTerminal.jobId,
      state: "completed",
      resultSummary: completeResult,
    })
  ).event
  await controller.trigger(current.parent, "semantic-commit")
  let lastProof = await acknowledgeControllerAttempt({
    controller,
    board: current.board,
    fake,
    parent: current.parent,
    eventId: backfill.eventId,
  })
  let acknowledgedGeneration = 0
  const semanticHighWater = current.board.getParentProtocol(current.parent).nextSemanticRevision

  async function assertInvariants(iteration) {
    const snapshot = current.board.snapshot()
    const terminalJob = snapshot.jobs.find((job) => job.id === initialTerminal.jobId)
    assert.equal(terminalJob.executionState, "completed")
    assert.equal(terminalJob.resultSummary, completeResult)
    assert.equal(
      current.board.getParentProtocol(current.parent).nextSemanticRevision,
      semanticHighWater
    )
    assert.equal(current.board.getParentProtocol(otherParent).nextSemanticRevision, 1)
    assert.deepEqual(current.board.listSemanticEvents(otherParent), [])
    assert.ok(snapshot.jobs.every((job) => job.parentSessionId === current.parent))

    const target = current.board
      .listSemanticEvents(current.parent)
      .find((event) => event.eventId === backfill.eventId)
    assert.equal(target.generation, iteration + 1)
    assert.equal(
      target.segments[0].state === "acknowledged",
      acknowledgedGeneration === target.generation,
      "only the proved segment and generation are acknowledged"
    )
    const firstUnresolved = target.segments.find((segment) => segment.state !== "acknowledged")
    assert.ok(firstUnresolved?.currentAttemptId, "restart admits the first unresolved segment")
    for (const segment of target.segments) {
      if (segment.currentAttemptId !== undefined) {
        const selected = segment.attempts.find(
          (attempt) => attempt.attemptId === segment.currentAttemptId
        )
        assert.ok(selected, "every selected attempt retains its immutable identity")
        assert.equal(selected.replacedByAttemptId, undefined)
        assert.equal(selected.invalidatedAt, undefined)
      } else {
        assert.equal(segment.state, "pending", "future segments await ordered recovery")
      }
      assert.ok(segment.attempts.length <= 3, "attempt metadata remains bounded")
    }

    const selectedCheckpoint = await assertSingleValidCheckpoint(current.sink, current.parent)
    assert.ok(
      snapshot.checkpoints.some(
        (entry) =>
          entry.parentSessionId === current.parent &&
          entry.checkpointId === selectedCheckpoint.checkpointId
      ),
      "the selected host tree is backed by a durable Board checkpoint"
    )
    if (current.board.getParentProtocol(otherParent).checkpointSequence > 0) {
      await assertSingleValidCheckpoint(current.sink, otherParent)
    }
  }

  for (let iteration = 0; iteration < 4; iteration += 1) {
    const staleProof = lastProof
    acknowledgedGeneration = null
    const checkpointCount = current.board
      .snapshot()
      .checkpoints.filter((entry) => entry.parentSessionId === current.parent).length
    const admission = blockNextAdmission()
    fake.host.compactionEpoch = `deterministic-epoch-${iteration}`
    const revertWork = controller.handleRevert({
      parentSessionId: current.parent,
      affectedEventIds: [backfill.eventId],
      ambiguous: iteration % 2 === 1,
    })
    const staleCompaction = controller.handleCompactionCompleted(
      current.parent,
      "deterministic-stale-epoch"
    )
    const validCompaction = controller.handleCompactionCompleted(
      current.parent,
      fake.host.compactionEpoch
    )
    await admission.entered.promise

    const retryWork = controller.trigger(current.parent, "human-message")
    if (staleProof) {
      assert.equal(
        await controller.handleInboxDelivered({
          type: "session.inbox.delivered",
          sessionID: current.parent,
          message: staleProof.message,
        }),
        false,
        "a reverted attempt cannot be delivered again"
      )
      controller.observeContext({
        parentSessionId: current.parent,
        requestKind: "primary",
        messages: [staleProof.message],
      })
      assert.deepEqual(
        await controller.handleExperimentalIdle({
          type: "experimental.idle",
          sessionID: current.parent,
          lastSuccessfulPrimary: {
            hashAlgorithm: REQUEST_HASH_ALGORITHM,
            messageIDs: [staleProof.message.id],
            messageHashes: {
              [staleProof.message.id]: hashRequestMessage(staleProof.message),
            },
          },
        }),
        [],
        "stale context and idle evidence cannot acknowledge"
      )
    }
    await controller.handleUnprovedSuccessfulIdle(current.parent)
    admission.release.resolve({ messageId: `gated-deterministic-message-${iteration}` })
    await Promise.all([revertWork, staleCompaction, validCompaction, retryWork])
    assert.equal(
      current.board
        .snapshot()
        .checkpoints.filter((entry) => entry.parentSessionId === current.parent).length,
      checkpointCount + 1,
      "only the matching completed compaction publishes"
    )

    const retired = controller
    await retired.dispose()
    await current.restart()
    controller = makeController()
    await controller.activate(current.parent)
    await controller.activate(otherParent)

    if (staleProof) {
      assert.equal(
        await retired.handleInboxDelivered({
          type: "session.inbox.delivered",
          sessionID: current.parent,
          message: staleProof.message,
        }),
        false
      )
      retired.observeContext({
        parentSessionId: current.parent,
        requestKind: "primary",
        messages: [staleProof.message],
      })
      assert.deepEqual(
        await retired.handleExperimentalIdle({
          type: "experimental.idle",
          sessionID: current.parent,
          lastSuccessfulPrimary: {
            hashAlgorithm: REQUEST_HASH_ALGORITHM,
            messageIDs: [staleProof.message.id],
            messageHashes: {
              [staleProof.message.id]: hashRequestMessage(staleProof.message),
            },
          },
        }),
        []
      )
    }
    await retired.handleRevert({ parentSessionId: current.parent, ambiguous: true })
    await retired.handleCompactionCompleted(current.parent, fake.host.compactionEpoch)
    await assertInvariants(iteration)

    if (iteration % 2 === 1) {
      lastProof = await acknowledgeControllerAttempt({
        controller,
        board: current.board,
        fake,
        parent: current.parent,
        eventId: backfill.eventId,
      })
      acknowledgedGeneration = iteration + 1
      await assertInvariants(iteration)
    }
  }
})
