import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import {
  assertPublicJobDto,
  authorizeHealth,
  buildJobBoardContext,
  buildParallelStatus,
  buildPsText,
  capabilityDiagnostics,
  createInvocationContext,
  createTrustedResultWriter,
  hashJobProjection,
  JobBoard,
  JOB_BOARD_ACK,
  JOB_BOARD_HEADING,
  JOB_BOARD_PENDING_HEADING,
  JOB_BOARD_SENTINEL,
  PUBLIC_ARTIFACT_REF_FIELDS,
  PUBLIC_JOB_DTO_FIELDS,
  resolveHostCapabilities,
  sanitizePublicDiagnostic,
  sanitizePublicError,
  sanitizePublicText,
  stableWatchProjectionHash,
  toPublicArtifactRef,
  toPublicJobDto,
  toPublicJobDtos,
  validateArtifactRef,
} from "../src/index.js"
import { AuthorizationError } from "../src/authorization.js"
import { MemoryStore } from "./memory-store.js"
import { fingerprintCurrentOutcome } from "../src/job-board/current-outcome.js"

const HOST = "opencode-v2"
const PROFILE = "profile-a"

function invocation({
  parent = "parent-1",
  profileId = PROFILE,
  host = HOST,
  sessionId = parent,
  kind = "local",
  manageAll = false,
} = {}) {
  return createInvocationContext({
    principal: { host, profileId, sessionId, kind },
    scope: { host, profileId, parentSessionId: parent },
    manageAll,
  })
}

function makeBoard(clock = () => 1_000) {
  return new JobBoard({ profileId: PROFILE, clock })
}

function launch(board, overrides = {}) {
  return board.registerLaunch({
    host: HOST,
    hostTaskId: overrides.hostTaskId ?? `child-${Math.random().toString(16).slice(2)}`,
    parentSessionId: "parent-1",
    agent: "explore",
    description: "Inspect the project",
    ...overrides,
  })
}

function present(board, parent, job) {
  return board.observePresentedOutcomes(parent, [
    { jobId: job.id, fingerprint: fingerprintCurrentOutcome(board.get(job.id)) },
  ])
}

function acknowledge(board, parent, job) {
  return board.acknowledgePresentedOutcomes(parent, [
    { jobId: job.id, fingerprint: fingerprintCurrentOutcome(board.get(job.id)) },
  ])
}

function artifactRef(overrides = {}) {
  return {
    schemaVersion: 1,
    id: "a".repeat(64),
    mediaType: "text/plain",
    sha256: "b".repeat(64),
    sourceBytes: 5,
    storedBytes: 5,
    complete: true,
    ...overrides,
  }
}

function dtoKeys(dto) {
  return Object.keys(dto).sort()
}

function assertNoInternalLeak(text, secrets) {
  for (const secret of secrets) {
    assert.equal(
      text.includes(secret),
      false,
      `${secret} must never reach a public exit: ${text.slice(0, 400)}`
    )
  }
}

const INTERNAL_SECRETS = [
  "native-child-handle",
  "launch-key-secret",
  "request-hash-secret",
  "attempt-secret",
  "/home/secret/project",
  "C:\\Users\\secret\\project",
  "https://api.example.com",
  "sup3r-s3cret-token",
  "native-stack-frame",
  "artifact-object-name",
]

/**
 * Step 1: every DTO/health/read exit is allowlisted. A Board record salted with
 * internal handles, launch/reaping history, physical paths, and raw errors can
 * never widen a public projection, and it cannot add an MCP task projection.
 */
test("every public read exit stays allowlisted when a record carries internal handles", async () => {
  const board = makeBoard()
  const job = launch(board, {
    hostTaskId: "native-child-handle",
    childName: "native-child-name",
    launch: {
      launchKey: "launch-key-secret",
      requestHash: "request-hash-secret",
      hostAttemptId: "attempt-secret",
      nativeProcess: "not_created",
      expiresAt: 9_000,
    },
  })
  const error = new Error(
    "spawn failed at /home/secret/project/main.js for https://api.example.com/v1?token=sup3r-s3cret-token"
  )
  error.code = "E_SPAWN"
  error.stack = "Error: native-stack-frame\n    at secret.js:1:1"
  error.details = {
    path: "/home/secret/project/main.js",
    objectName: "artifact-object-name",
  }
  board.markTerminal(job.id, { state: "failed", error, resultSummary: "failed to start" })
  await board.updateReaping(job.id, {
    schemaVersion: 1,
    direct: "exited",
    stdout: "clean",
    problems: ["ERR_STDIO_EOF_MISSING"],
    artifacts: { stdout: "c".repeat(64) },
    supervisor: {
      ipc: "clean",
      deadman: "unsupervised",
      error: { code: "E_IPC", message: "closed" },
    },
  })

  const scope = invocation()
  const dto = toPublicJobDto(board.get(job.id), scope, { now: board.now() })
  assertPublicJobDto(dto)
  assert.ok(dtoKeys(dto).every((key) => PUBLIC_JOB_DTO_FIELDS.includes(key)))
  assert.equal(dto.notificationState, "pending")
  assert.equal(dto.executionState, "failed")
  assertNoInternalLeak(JSON.stringify(dto), INTERNAL_SECRETS)
  assert.equal("taskProjection" in dto, false)

  const status = buildParallelStatus(board, scope, { now: board.now() })
  for (const task of status.tasks) assertPublicJobDto(task)
  assertNoInternalLeak(JSON.stringify(status), INTERNAL_SECRETS)
  assert.equal("taskProjection" in status, false)

  const context = buildJobBoardContext(board, scope)
  assert.ok(context.startsWith(JOB_BOARD_HEADING))
  assert.ok(context.includes(job.alias) && context.includes(job.id))
  assertNoInternalLeak(context, INTERNAL_SECRETS)

  const ps = buildPsText(board, scope, { now: board.now() })
  assert.ok(ps.includes(job.alias) && ps.includes("failed"))
  assertNoInternalLeak(ps, INTERNAL_SECRETS)

  // The watch projection is the same allowlisted DTO set, so it can never carry
  // an internal field that a status read would hide.
  assert.equal(stableWatchProjectionHash(status.tasks), hashJobProjection(status.tasks))
  assert.equal(stableWatchProjectionHash(status.tasks), status.scopeProjectionHash)
})

test("public errors drop URIs, credentials, stacks, and paths while keeping code and message", () => {
  const board = makeBoard()
  const job = launch(board)
  const error = new Error(
    "request to https://api.example.com/v1?token=sup3r-s3cret-token failed reading C:\\Users\\secret\\project\\data.json"
  )
  error.code = "x".repeat(200)
  error.stack = "native-stack-frame"
  error.extra = { command: "/home/secret/project/run.sh" }
  board.markTerminal(job.id, { state: "failed", error })

  const dto = toPublicJobDto(board.get(job.id), invocation(), { now: board.now() })
  assert.deepEqual(Object.keys(dto.error).sort(), ["code", "message"])
  assert.ok(Buffer.byteLength(dto.error.code, "utf8") <= 128)
  assert.ok(Buffer.byteLength(dto.error.message, "utf8") <= 1024)
  assertNoInternalLeak(JSON.stringify(dto), [
    "sup3r-s3cret-token",
    "/home/secret",
    "C:\\Users\\secret",
    "native-stack-frame",
    "run.sh",
  ])
  assert.match(dto.error.message, /\[path\]/)
})

test("health is a static, path-free management surface", () => {
  const resolved = resolveHostCapabilities({
    host: HOST,
    hostVersion: "2.5.1",
    evidence: {},
  })
  const diagnostics = capabilityDiagnostics(resolved)
  const serialized = JSON.stringify({ resolved, diagnostics })
  assertNoInternalLeak(serialized, [
    "/home/secret",
    "C:\\Users\\secret",
    "native-child-handle",
    "sup3r-s3cret-token",
  ])
  for (const diagnostic of diagnostics) {
    assert.equal(typeof diagnostic.code, "string")
    assert.ok(
      Object.keys(diagnostic).every((key) =>
        ["code", "message", "operation", "host", "hostVersion", "schemaVersion"].includes(key)
      ),
      `unexpected public health field in ${Object.keys(diagnostic).join(",")}`
    )
  }

  assert.equal(authorizeHealth(invocation()), true)
  assert.equal(authorizeHealth(invocation({ kind: "remote", sessionId: "remote" })), false)
  assert.equal(
    authorizeHealth(invocation({ kind: "remote", sessionId: "remote" }), { hostApproved: true }),
    true
  )
})

test("artifact references keep only identity fields and reject unsupported ones", () => {
  const publicRef = toPublicArtifactRef({
    artifactId: "a".repeat(64),
    mediaType: "text/plain",
    sha256: "b".repeat(64),
    sourceBytes: 5,
    storedBytes: 5,
    complete: true,
    owner: { kind: "job", path: "/home/secret/project" },
    objectName: "artifact-object-name",
    path: "/home/secret/project/artifacts/aa",
  })
  assert.deepEqual(Object.keys(publicRef).sort(), [...PUBLIC_ARTIFACT_REF_FIELDS].sort())
  assertNoInternalLeak(JSON.stringify(publicRef), ["/home/secret", "artifact-object-name", "owner"])

  assert.throws(
    () => validateArtifactRef({ ...artifactRef(), path: "/home/secret/project" }),
    /unsupported field: path/
  )
})

test("typed artifacts reach the DTO with honest sizes and no owner or storage identity", async () => {
  const board = makeBoard()
  const job = launch(board)
  board.markTerminal(job.id, { state: "completed", resultSummary: "legacy projection" })
  const writer = createTrustedResultWriter({ host: HOST, profileId: PROFILE })
  await board.recordResult(
    job.id,
    {
      summary: "typed summary",
      artifacts: [artifactRef({ sourceBytes: null, storedBytes: 1_048_576, complete: false })],
      tasks: [
        {
          taskId: "task-1",
          outcome: "completed",
          artifacts: [artifactRef({ id: "d".repeat(64) })],
        },
      ],
    },
    { writer }
  )

  const dto = toPublicJobDto(board.get(job.id), invocation(), { now: board.now() })
  assert.equal(dto.artifacts.length, 2, "top-level and task-level refs both project")
  assert.deepEqual(
    dto.artifacts.map((artifact) => artifact.storedBytes),
    [1_048_576, 5]
  )
  assert.equal(dto.artifacts[0].sourceBytes, null)
  assert.equal(dto.artifacts[0].complete, false)
  assert.equal(dto.projectionConflict, true)
  assertNoInternalLeak(JSON.stringify(dto), ["owner", "objectName", "contentHash"])
})

/**
 * Step 2: authorization and model sequences. Cross-scope reads and invisible
 * mutations can never move a scoped projection.
 */
test("scoped status, context, ps, and capture never cross a parent boundary", () => {
  const board = makeBoard()
  const visible = launch(board)
  const hidden = launch(board, { hostTaskId: "child-hidden", parentSessionId: "parent-2" })
  board.markTerminal(hidden.id, { state: "completed", resultSummary: "hidden result" })

  const scope = invocation()
  const status = buildParallelStatus(board, scope, { now: board.now() })
  assert.deepEqual(
    status.tasks.map((task) => task.id),
    [visible.id]
  )
  assert.equal(status.total, 1)
  assert.equal(status.pendingOutcomes, 0)
  const context = buildJobBoardContext(board, scope)
  assert.equal(context.includes(hidden.alias), false)
  assert.equal(context.includes("hidden result"), false)
  assert.equal(buildPsText(board, scope).includes(hidden.alias), false)

  const capture = board.captureCurrentDelivery("parent-1")
  assert.deepEqual(
    capture.active.map((job) => job.id),
    [visible.id]
  )
  assert.deepEqual(capture.outcomes, [])

  // A cross-scope read is indistinguishable from an unknown job.
  for (const target of [hidden.id, hidden.alias, "unknown-job"]) {
    assert.throws(
      () => toPublicJobDto(board.get(target), invocation(), { now: board.now() }),
      (error) => error instanceof AuthorizationError && error.code === "ERR_JOB_NOT_AUTHORIZED"
    )
  }
  assert.deepEqual(toPublicJobDtos([hidden], scope), [])
  assert.throws(
    () => toPublicJobDto(hidden, invocation({ parent: "parent-2", profileId: "profile-b" })),
    (error) => error instanceof AuthorizationError
  )
})

test("manageAll is a host-local whole-profile surface that never crosses host or profile", () => {
  const board = makeBoard()
  const first = launch(board)
  const second = launch(board, { hostTaskId: "child-2", parentSessionId: "parent-2" })
  const manager = invocation({ manageAll: true, parent: "parent-manager" })

  const status = buildParallelStatus(board, manager, { now: board.now() })
  assert.deepEqual(status.tasks.map((task) => task.id).sort(), [first.id, second.id].sort())

  const otherProfile = new JobBoard({ profileId: "profile-b", clock: () => 1_000 })
  const foreign = otherProfile.registerLaunch({
    host: HOST,
    hostTaskId: "foreign-child",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "foreign",
  })
  assert.equal(toPublicJobDtos([foreign], manager).length, 0)
  assert.equal(buildParallelStatus(otherProfile, manager).total, 0)

  const otherHost = new JobBoard({ profileId: PROFILE, clock: () => 1_000 })
  const foreignHost = otherHost.registerLaunch({
    host: "pi",
    hostTaskId: "pi-child",
    parentSessionId: "parent-1",
    agent: "pi",
    description: "pi",
  })
  assert.deepEqual(toPublicJobDtos([foreignHost], manager), [])

  // manageAll itself is a host-local capability, never a remote claim.
  assert.throws(
    () =>
      createInvocationContext({
        principal: { host: HOST, profileId: PROFILE, sessionId: "remote", kind: "remote" },
        scope: { host: HOST, profileId: PROFILE, parentSessionId: "remote" },
        manageAll: true,
      }),
    /manageAll is a host-local capability/
  )
})

test("watch projection ignores clock movement, internal evidence, and invisible mutations", async () => {
  let now = 1_000
  const board = makeBoard(() => now)
  const visible = launch(board)
  const hidden = launch(board, { hostTaskId: "child-hidden", parentSessionId: "parent-2" })
  const scope = invocation()

  const baseline = stableWatchProjectionHash(buildParallelStatus(board, scope, { now }).tasks)

  now += 600_000
  const advanced = buildParallelStatus(board, scope, { now })
  assert.equal(advanced.tasks[0].elapsedSeconds > 0, true)
  assert.equal(stableWatchProjectionHash(advanced.tasks), baseline)

  // Reaping evidence is host-internal: the mutation is awaited, the clock keeps
  // advancing, and it still never becomes a public change.
  await board.updateReaping(visible.id, {
    schemaVersion: 1,
    direct: "exited",
    stdout: "clean",
    problems: ["ERR_STDIO_EOF_MISSING"],
  })
  // Invisible activity (terminal state, error, notification, reaping) is filtered
  // before the projection hash is computed.
  board.markTerminal(hidden.id, { state: "failed", error: { code: "E_SILENT" } })
  present(board, "parent-2", board.get(hidden.id))
  await board.updateReaping(hidden.id, { schemaVersion: 1, direct: "unknown" })
  now += 60_000

  const unchanged = buildParallelStatus(board, scope, { now })
  assert.equal(unchanged.total, 1)
  assert.equal(stableWatchProjectionHash(unchanged.tasks), baseline)

  // A visible semantic change does move the projection.
  board.markTerminal(visible.id, { state: "completed", resultSummary: "visible" })
  const changed = buildParallelStatus(board, scope, { now })
  assert.notEqual(stableWatchProjectionHash(changed.tasks), baseline)
})

test("captured current delivery is immutable and includes active plus pending and injected outcomes", () => {
  let now = 1_000
  const board = makeBoard(() => now)
  const running = launch(board)
  const pending = launch(board, { hostTaskId: "child-pending" })
  const injected = launch(board, { hostTaskId: "child-injected" })
  const acknowledged = launch(board, { hostTaskId: "child-ack" })
  now = 2_000
  for (const job of [pending, injected, acknowledged]) {
    board.markTerminal(job.id, { state: "completed", resultSummary: job.alias })
  }
  present(board, "parent-1", board.get(injected.id))
  present(board, "parent-1", board.get(acknowledged.id))
  acknowledge(board, "parent-1", board.get(acknowledged.id))

  const capture = board.captureCurrentDelivery("parent-1")
  assert.deepEqual(
    capture.active.map((job) => job.id),
    [running.id]
  )
  assert.deepEqual(capture.outcomes.map((outcome) => outcome.job.notificationState).sort(), [
    "injected",
    "pending",
  ])
  for (const outcome of capture.outcomes) {
    assert.equal(outcome.job.notificationState === "acknowledged", false)
    assert.equal(outcome.fingerprint, fingerprintCurrentOutcome(board.get(outcome.job.id)))
  }

  // A capture is a snapshot: later Board mutations and caller edits cannot change it.
  capture.active[0].description = "tampered"
  capture.outcomes[0].job.executionState = "failed"
  assert.equal(board.get(running.id).description, "Inspect the project")
  assert.equal(board.get(capture.outcomes[0].job.id).executionState, "completed")

  const later = board.captureCurrentDelivery("parent-1")
  assert.equal(later.outcomes.length, 2)
  now = 5_000
  board.markTerminal(running.id, { state: "cancelled" })
  assert.equal(capture.active.length, 1, "an existing capture never grows")
})

test("delivery and idle acknowledgement never promote unproven or revoked evidence", () => {
  const board = makeBoard()
  const job = launch(board)
  const other = launch(board, { hostTaskId: "child-other" })
  board.markTerminal(job.id, { state: "completed", resultSummary: "first result" })
  board.markTerminal(other.id, { state: "completed", resultSummary: "other result" })
  const staleFingerprint = fingerprintCurrentOutcome(board.get(job.id))

  // Delivery moves pending to injected, and a repeated primary re-reports the
  // already-injected evidence without changing state or revision.
  const deliveryFingerprint = fingerprintCurrentOutcome(board.get(job.id))
  assert.deepEqual(present(board, "parent-1", board.get(job.id)), [
    { jobId: job.id, fingerprint: deliveryFingerprint },
  ])
  const revision = board.revision
  assert.deepEqual(present(board, "parent-1", board.get(job.id)), [
    { jobId: job.id, fingerprint: deliveryFingerprint },
  ])
  assert.equal(board.revision, revision)
  assert.equal(board.get(job.id).notificationState, "injected")

  // A genuine equivalent-terminal backfill fills only a previously missing field
  // and revokes the old delivery evidence: acknowledging the stale fingerprint
  // cannot retire the new outcome.
  const backfillJob = launch(board, { hostTaskId: "child-backfill" })
  board.markTerminal(backfillJob.id, { state: "completed" })
  const backfillFingerprint = fingerprintCurrentOutcome(board.get(backfillJob.id))
  present(board, "parent-1", board.get(backfillJob.id))
  acknowledge(board, "parent-1", board.get(backfillJob.id))
  assert.equal(board.get(backfillJob.id).notificationState, "acknowledged")
  board.markTerminal(backfillJob.id, { state: "completed", resultSummary: "late result" })
  assert.equal(board.get(backfillJob.id).notificationState, "pending")
  assert.deepEqual(
    board.acknowledgePresentedOutcomes("parent-1", [
      { jobId: backfillJob.id, fingerprint: backfillFingerprint },
    ]),
    []
  )
  assert.equal(board.get(backfillJob.id).notificationState, "pending")
  assert.equal(board.get(backfillJob.id).executionState, "completed")

  // Idle acknowledgement retires only this parent's injected evidence: the
  // pending outcomes stay pending.
  board.acknowledgeInjected("parent-1")
  assert.equal(board.get(job.id).notificationState, "acknowledged")
  assert.equal(board.get(other.id).notificationState, "pending")
  assert.equal(board.get(backfillJob.id).notificationState, "pending")
  present(board, "parent-1", board.get(other.id))
  board.acknowledgeInjected("parent-1")
  assert.equal(board.get(other.id).notificationState, "acknowledged")
  assert.equal(board.get(backfillJob.id).notificationState, "pending", "pending is never acked")

  // An idle acknowledgement of another parent never touches this one.
  const otherParentJob = launch(board, {
    hostTaskId: "child-parent-2",
    parentSessionId: "parent-2",
  })
  board.markTerminal(otherParentJob.id, { state: "completed", resultSummary: "p2" })
  present(board, "parent-2", board.get(otherParentJob.id))
  board.acknowledgeInjected("parent-1")
  assert.equal(board.get(otherParentJob.id).notificationState, "injected")
})

test("equivalent-terminal backfill reopens delivery without regressing execution or terminal time", () => {
  let now = 1_000
  const board = makeBoard(() => now)
  const job = launch(board)
  now = 2_000
  board.markTerminal(job.id, { state: "completed" })
  present(board, "parent-1", board.get(job.id))
  acknowledge(board, "parent-1", board.get(job.id))
  const acknowledged = board.get(job.id)
  assert.equal(acknowledged.notificationState, "acknowledged")
  const originalTerminalAt = acknowledged.terminalAt
  const originalFingerprint = fingerprintCurrentOutcome(acknowledged)

  now = 3_000
  board.markTerminal(job.id, { state: "completed", resultSummary: "backfilled detail" })
  const reopened = board.get(job.id)
  assert.equal(reopened.executionState, "completed")
  assert.equal(reopened.notificationState, "pending")
  assert.equal(reopened.terminalAt, originalTerminalAt)
  assert.notEqual(fingerprintCurrentOutcome(reopened), originalFingerprint)
  const capture = board.captureCurrentDelivery("parent-1")
  assert.deepEqual(
    capture.outcomes.map((outcome) => outcome.job.id),
    [job.id]
  )
  // Captured outcomes are raw Board records; previews are a presenter projection.
  assert.equal(capture.outcomes[0].job.resultSummary, "backfilled detail")

  // An identical repeat backfill is a no-op: no revision churn and no new
  // delivery identity.
  const revision = board.revision
  const fingerprint = fingerprintCurrentOutcome(board.get(job.id))
  board.markTerminal(job.id, { state: "completed", resultSummary: "backfilled detail" })
  assert.equal(board.revision, revision)
  assert.equal(fingerprintCurrentOutcome(board.get(job.id)), fingerprint)
  assert.equal(board.get(job.id).notificationState, "pending")

  // A conflicting execution state never overwrites a terminal record.
  board.markTerminal(job.id, { state: "failed" })
  assert.equal(board.get(job.id).executionState, "completed")
  assert.equal(board.get(job.id).notificationState, "pending")
})

test("reaping after a terminal outcome never changes the public execution or notification model", async () => {
  let now = 1_000
  const board = makeBoard(() => now)
  const job = launch(board)
  board.markTerminal(job.id, { state: "completed", resultSummary: "done" })
  present(board, "parent-1", board.get(job.id))
  const before = toPublicJobDto(board.get(job.id), invocation(), { now: board.now() })
  const hashBefore = hashJobProjection([before])

  const revisionBefore = board.revision
  now = 2_000
  await board.updateReaping(job.id, {
    schemaVersion: 1,
    direct: "exited",
    stdout: "clean",
    parserEnded: true,
    artifacts: { stdout: "c".repeat(64) },
    problems: ["ERR_STDIO_EOF_MISSING"],
    lateBytes: 12,
    supervisor: {
      ipc: "failed",
      deadman: "deadman-expired",
      error: { code: "E_IPC", message: "closed" },
    },
  })
  assert.equal(board.revision, revisionBefore + 1, "reaping is still durable evidence")
  assert.equal(
    board.get(job.id).reaping.problems.includes("ERR_STDIO_EOF_MISSING"),
    true,
    "the awaited mutation really happened"
  )
  now = 60_000

  const after = toPublicJobDto(board.get(job.id), invocation(), { now: board.now() })
  assert.deepEqual(after, before, "no public DTO field changes for internal reaping evidence")
  assert.equal(after.updatedAt, before.updatedAt, "reaping never moves the public timestamp")
  assert.equal(hashJobProjection([after]), hashBefore, "reaping evidence never emits a frame")
  assert.equal(board.get(job.id).notificationState, "injected")
  assert.equal(board.get(job.id).executionState, "completed")
  assertNoInternalLeak(JSON.stringify(after), ["ERR_STDIO_EOF_MISSING", "deadman"])
})

test("pruning keeps unacknowledged outcomes and tombstones pruned identities", () => {
  const board = makeBoard()
  const keep = launch(board)
  board.markTerminal(keep.id, { state: "completed", resultSummary: "keep me" })
  present(board, "parent-1", board.get(keep.id))

  const retire = launch(board, { hostTaskId: "child-retire" })
  board.markTerminal(retire.id, { state: "completed", resultSummary: "retire me" })
  present(board, "parent-1", board.get(retire.id))
  acknowledge(board, "parent-1", board.get(retire.id))
  const retireAlias = retire.alias
  const retireHostTaskId = retire.hostTaskId

  const removed = board.prune({ maxAcknowledged: 0 })
  assert.deepEqual(
    removed.map((job) => job.id),
    [retire.id]
  )
  assert.equal(board.get(retire.id), undefined)
  assert.equal(board.get(keep.id).notificationState, "injected")

  const scope = invocation()
  const status = buildParallelStatus(board, scope, { now: board.now() })
  assert.deepEqual(
    status.tasks.map((task) => task.id),
    [keep.id]
  )
  assert.equal(buildPsText(board, scope).includes(retireAlias), false)
  assert.equal(board.captureCurrentDelivery("parent-1").outcomes.length, 1)

  // A tombstoned host task identity cannot be revived by a replay.
  assert.throws(
    () =>
      board.registerLaunch({
        host: HOST,
        hostTaskId: retireHostTaskId,
        parentSessionId: "parent-1",
        agent: "explore",
        description: "replay",
      }),
    (error) => error.code === "ERR_PRUNED_JOB_IDENTITY"
  )
})

test("restart restores the model without manufacturing acknowledgement or delivery", async (t) => {
  const directory = await fs.mkdtemp(join(tmpdir(), "omagents-model-"))
  t.after(async () => {
    await fs.rm(directory, { recursive: true, force: true })
  })
  const filePath = join(directory, "job-board.json")
  let now = 1_000
  const clock = () => now
  const first = await JobBoard.open({
    store: new MemoryStore({ filePath, clock }),
    profileId: PROFILE,
    clock,
  })
  const pending = launch(first, { hostTaskId: "child-pending" })
  const injected = launch(first, { hostTaskId: "child-injected" })
  const acked = launch(first, { hostTaskId: "child-acked" })
  now = 2_000
  for (const job of [pending, injected, acked]) {
    first.markTerminal(job.id, { state: "completed", resultSummary: job.alias })
  }
  present(first, "parent-1", first.get(injected.id))
  present(first, "parent-1", first.get(acked.id))
  acknowledge(first, "parent-1", first.get(acked.id))
  await first.close()

  const restored = await JobBoard.open({
    store: new MemoryStore({ filePath, clock: () => now }),
    profileId: PROFILE,
    clock: () => now,
  })
  try {
    assert.equal(restored.get(pending.id).notificationState, "pending")
    assert.equal(restored.get(injected.id).notificationState, "injected")
    assert.equal(restored.get(acked.id).notificationState, "acknowledged")
    const capture = restored.captureCurrentDelivery("parent-1")
    assert.deepEqual(
      capture.outcomes.map((outcome) => outcome.job.id).sort(),
      [pending.id, injected.id].sort()
    )
    const status = buildParallelStatus(restored, invocation(), { now: now })
    assert.equal(status.pendingOutcomes, 1, "only the pending outcome counts as pending")
    assert.equal(status.total, 3)

    // A restart that cannot resolve children becomes interrupted with a pending
    // notice; it never claims completion or acknowledgement.
    const orphan = launch(restored, { hostTaskId: "child-orphan" })
    await restored.reconcile({ query: async () => ({ kind: "missing", reason: "not found" }) })
    const reconciled = restored.get(orphan.id)
    assert.equal(reconciled.executionState, "interrupted")
    assert.equal(reconciled.notificationState, "pending")
    assert.equal(reconciled.error.code, "HOST_MISSING")
    assert.equal(restored.get(pending.id).notificationState, "pending")
  } finally {
    await restored.close()
  }
})

test("a candidate parent Board never widens a legacy parent's public projection", async (t) => {
  const directory = await fs.mkdtemp(join(tmpdir(), "omagents-model-candidate-"))
  t.after(async () => {
    await fs.rm(directory, { recursive: true, force: true })
  })
  const board = await JobBoard.open({
    store: new MemoryStore({ filePath: join(directory, "job-board.json") }),
    profileId: PROFILE,
    clock: () => 1_000,
  })
  try {
    const legacyJob = launch(board)
    await board.activateCandidateParent("parent-candidate")
    assert.equal(board.getParentProtocol("parent-candidate").mode, "candidate")
    assert.throws(
      () => board.captureCurrentDelivery("parent-candidate"),
      (error) => error.code === "ERR_CANDIDATE_PROTOCOL_REQUIRED"
    )

    const legacyCapture = board.captureCurrentDelivery("parent-1")
    assert.deepEqual(
      legacyCapture.active.map((job) => job.id),
      [legacyJob.id]
    )
    // The candidate parent never appears in another parent's projection.
    assert.equal(buildParallelStatus(board, invocation(), { now: board.now() }).total, 1)
    assert.equal(
      buildParallelStatus(board, invocation({ parent: "parent-candidate" }), {
        now: board.now(),
      }).total,
      0
    )
  } finally {
    await board.close()
  }
})

test("the captured context renders the complete outcome block and acknowledgement anchor", () => {
  const board = makeBoard()
  const job = launch(board)
  board.markTerminal(job.id, { state: "failed", error: { code: "E_RUN", message: "boom" } })
  const capture = board.captureCurrentDelivery("parent-1")
  const text = buildJobBoardContext(board, invocation())

  assert.ok(text.includes(JOB_BOARD_SENTINEL))
  assert.ok(text.includes(JOB_BOARD_PENDING_HEADING))
  assert.ok(text.trimEnd().endsWith(JOB_BOARD_ACK))
  const block = text.slice(text.indexOf(`- ${job.alias} /`))
  assert.ok(block.includes(`- ${job.alias} / ${job.id} / explore / failed`))
  assert.ok(block.includes("Objective: Inspect the project"))
  assert.ok(block.includes("Error: boom"))
  assert.equal(capture.outcomes.length, 1)
  assert.equal(text.includes("native-child"), false)
})

test("an identical typed terminal replay is revision-free and only a genuine change reopens", async () => {
  const board = makeBoard()
  const job = launch(board)
  board.markTerminal(job.id, { state: "completed" })
  const writer = createTrustedResultWriter({ host: HOST, profileId: PROFILE })
  const typed = {
    summary: "typed result",
    artifacts: [artifactRef()],
  }
  await board.recordResult(job.id, typed, { writer })

  // A first genuine legacy-summary backfill reopens delivery once.
  board.markTerminal(job.id, { state: "completed", resultSummary: "typed result" })
  present(board, "parent-1", board.get(job.id))
  acknowledge(board, "parent-1", board.get(job.id))
  assert.equal(board.get(job.id).notificationState, "acknowledged")

  const revision = board.revision
  const fingerprint = fingerprintCurrentOutcome(board.get(job.id))
  const legacyProjection = structuredClone(board.get(job.id).result.legacyProjection)
  // Replaying the identical terminal state and legacy summary moves nothing:
  // no notification reopen, no revision bump, no new delivery identity.
  board.markTerminal(job.id, { state: "completed", resultSummary: "typed result" })
  assert.equal(board.revision, revision)
  assert.equal(board.get(job.id).notificationState, "acknowledged")
  assert.equal(fingerprintCurrentOutcome(board.get(job.id)), fingerprint)
  assert.deepEqual(board.get(job.id).result.legacyProjection, legacyProjection)

  // Re-recording the same typed content is idempotent by content hash.
  await board.recordResult(job.id, typed, { writer })
  assert.equal(board.revision, revision)
  assert.equal(board.get(job.id).notificationState, "acknowledged")
  assert.equal(fingerprintCurrentOutcome(board.get(job.id)), fingerprint)

  // A changed legacy projection against typed content is a genuine change: it
  // reopens delivery, keeps typed content authoritative, and reports the conflict.
  board.markTerminal(job.id, { state: "completed", resultSummary: "different legacy summary" })
  const reopened = board.get(job.id)
  assert.equal(reopened.executionState, "completed")
  assert.equal(reopened.notificationState, "pending")
  assert.equal(reopened.result.summary, "typed result")
  assert.equal(reopened.result.legacyProjection.resultSummary, "different legacy summary")
  const reopenedDto = toPublicJobDto(reopened, invocation(), { now: board.now() })
  assert.equal(reopenedDto.projectionConflict, true)
  assert.equal(reopenedDto.resultPreview, "typed result")
  assert.equal(
    fingerprintCurrentOutcome(reopened),
    fingerprint,
    "a projection-only change never rewrites typed identity"
  )

  // A different typed content hash (new evidence, not a conflicting summary)
  // reopens delivery exactly once.
  present(board, "parent-1", board.get(job.id))
  acknowledge(board, "parent-1", board.get(job.id))
  const revised = {
    ...typed,
    tasks: [{ taskId: "task-1", outcome: "completed", summary: "late task evidence" }],
  }
  await board.recordResult(job.id, revised, { writer })
  assert.equal(board.get(job.id).notificationState, "pending")
  const converged = board.revision
  await board.recordResult(job.id, revised, { writer })
  assert.equal(board.revision, converged, "the same revised payload never reopens twice")
})

test("public errors and diagnostics drop standalone URLs, credentials, and raw store exceptions", async () => {
  const board = makeBoard()
  const job = launch(board)
  const error = new Error(
    "GET https://api.example.com/v1?token=sup3r-s3cret-token Authorization: Bearer sup3r-s3cret-token"
  )
  error.code = "E_FETCH"
  error.stack = "Error: at native-stack-frame"
  error.cause = { requestUrl: "https://api.example.com/v1?token=sup3r-s3cret-token" }
  board.markTerminal(job.id, { state: "failed", error })
  const dto = toPublicJobDto(board.get(job.id), invocation(), { now: board.now() })
  assert.deepEqual(Object.keys(dto.error).sort(), ["code", "message"])
  for (const secret of [
    "sup3r-s3cret-token",
    "api.example.com",
    "Bearer sup3r",
    "native-stack-frame",
    "requestUrl",
  ]) {
    assert.equal(JSON.stringify(dto).includes(secret), false, `${secret} must not leak`)
  }
  assert.match(dto.error.message, /\[url\]|\[query\]/)
  assert.match(dto.error.message, /redacted/)

  // The shared sanitizer is the single boundary for every public diagnostic.
  assert.equal(
    sanitizePublicError("read https://api.example.com?key=abc123 failed").message.includes(
      "abc123"
    ),
    false
  )
  assert.equal(
    sanitizePublicText("https://api.example.com/v1?token=sup3r-s3cret-token").includes(
      "sup3r-s3cret-token"
    ),
    false
  )
  const rawInternal = sanitizePublicDiagnostic({
    code: "ERR_JOB_STORE_WRITE",
    operation: "save",
    message:
      "write /home/secret/project failed for https://api.example.com?token=sup3r-s3cret-token",
    cause: new Error("EACCES: permission denied, open '/home/secret/project/job-board.json'"),
    filePath: "/home/secret/project/job-board.json",
    occurrences: 2,
  })
  assert.deepEqual(Object.keys(rawInternal).sort(), ["code", "message", "occurrences", "operation"])
  assert.equal(JSON.stringify(rawInternal).includes("/home/secret"), false)
  assert.equal(JSON.stringify(rawInternal).includes("sup3r-s3cret-token"), false)
  assert.equal(JSON.stringify(rawInternal).includes("EACCES"), false)
  const hostDiagnostic = sanitizePublicDiagnostic({
    code: "ERR_OPENCODE_PROFILE_TENURE_LOST",
    message: "tenure lost while writing https://api.example.com?token=sup3r-s3cret-token",
    occurrences: 1,
  })
  assert.equal(hostDiagnostic.message.includes("sup3r-s3cret-token"), false)
})

test("an older durable revision alone rejects readback and cannot install stale state", async () => {
  const snapshot = {
    version: 2,
    revision: 10,
    jobs: [
      {
        id: "job-old",
        host: HOST,
        hostTaskId: "child-old",
        parentSessionId: "parent-1",
        alias: "exp-1",
        agent: "explore",
        description: "old attempt",
        executionState: "running",
        launchedAt: 1_000,
        updatedAt: 1_000,
        revision: 10,
        semanticRevision: 0,
      },
    ],
    parents: [
      {
        parentSessionId: "parent-1",
        mode: "legacy",
        nextSemanticRevision: 1,
        checkpointSequence: 0,
      },
    ],
    deliveries: [],
    checkpoints: [],
    tombstones: [],
  }
  const store = {
    snapshot: structuredClone(snapshot),
    loads: 0,
    saves: [],
    async load() {
      this.loads += 1
      return structuredClone(this.snapshot)
    },
    save(next) {
      this.saves.push(structuredClone(next))
      this.snapshot = structuredClone(next)
      return Promise.resolve()
    },
    async flush() {},
    async close() {},
  }
  const ownership = {
    status: "owned",
    owned: true,
    admissionOpen: true,
    assertOwned() {},
    async verify() {
      return true
    },
  }
  const board = await JobBoard.open({
    store,
    profileId: PROFILE,
    clock: () => 1_000,
    ownership,
  })
  const old = board.get("job-old")
  const advance = board.registerLaunch({
    host: HOST,
    hostTaskId: "child-new",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "new attempt",
  })
  board.markTerminal(old.id, { state: "completed", resultSummary: "old done" })
  present(board, "parent-1", board.get(old.id))
  acknowledge(board, "parent-1", board.get(old.id))
  board.prune({ maxAcknowledged: 0 })
  assert.equal(board.get(old.id), undefined)
  assert.ok(board.revision > 10)

  const live = board.snapshot()
  const revision = board.revision
  const saves = store.saves.length

  // The stale snapshot is otherwise perfectly valid readback proof: it contains
  // the exact requested current job with its real record shape, no launch binding
  // (the job is unkeyed, so no request-hash identity is checked), and it even
  // still contains the pruned record. Only its older revision differs.
  const stale = structuredClone(live)
  stale.revision = revision - 1
  stale.jobs = [...stale.jobs.filter((job) => job.id !== old.id), structuredClone(snapshot.jobs[0])]
  stale.tombstones = []
  assert.ok(stale.revision < revision)
  assert.ok(stale.jobs.some((job) => job.id === advance.id))
  assert.equal(
    stale.jobs.find((job) => job.id === advance.id).launch,
    undefined,
    "the advance job is unkeyed, so no request hash can mask the revision guard"
  )
  store.snapshot = structuredClone(stale)

  // Only the revision comparison can reject this readback.
  await assert.rejects(board.readbackLaunch({ jobId: advance.id }), (error) => {
    assert.equal(error.code, "LAUNCH_READBACK_FAILED")
    return true
  })

  // The rejected readback installs nothing: no resurrection, no overwrite, no
  // write, no revision movement.
  assert.equal(board.get(old.id), undefined, "the pruned record never resurrects")
  assert.deepEqual(board.snapshot(), live, "the live Board is unchanged")
  assert.equal(board.revision, revision, "a stale readback never mutates the Board")
  assert.equal(store.saves.length, saves, "a stale readback never writes the store")

  // The next real mutation still writes a newer snapshot without the pruned
  // record, so the stale evidence never becomes the durable truth.
  board.markTerminal(advance.id, { state: "completed", resultSummary: "advance done" })
  await board.flush()
  assert.deepEqual(
    store.snapshot.jobs.map((job) => job.id),
    [advance.id]
  )
  assert.equal(
    store.snapshot.jobs.some((job) => job.id === old.id),
    false
  )
  assert.ok(store.snapshot.revision > stale.revision)
  await board.close()
})
