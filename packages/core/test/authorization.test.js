import assert from "node:assert/strict"
import { test } from "node:test"

import {
  assertTrustedResultWriter,
  AuthorizationError,
  authorizeArtifactRead,
  authorizeHealth,
  authorizeJob,
  createInvocationContext,
  createTrustedResultWriter,
  isJobAuthorized,
  RESULT_WRITER_CODES,
  ResultWriterError,
} from "../src/authorization.js"
import {
  assertPublicJobDto,
  buildScopedJobStatus,
  hashJobProjection,
  PUBLIC_JOB_DTO_FIELDS,
  RESULT_PREVIEW_MAX_BYTES,
  toPublicJobDto,
  toPublicJobDtos,
} from "../src/job-dto.js"
import { JobBoard } from "../src/job-board/job-board.js"
import { fingerprintCurrentOutcome } from "../src/job-board/current-outcome.js"

const HOST = "test-host"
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

test("invocation contexts are branded, allowlisted, and manageAll is host-local only", () => {
  const valid = invocation()
  assert.equal(Object.isFrozen(valid), true)
  assert.equal(valid.scope.parentSessionId, "parent-1")

  assert.throws(
    () =>
      createInvocationContext({
        principal: { host: HOST, profileId: PROFILE, sessionId: "s", kind: "remote" },
        scope: { host: HOST, profileId: PROFILE, parentSessionId: "s" },
        manageAll: true,
      }),
    /manageAll is a host-local capability/
  )
  assert.throws(
    () =>
      createInvocationContext({
        principal: { host: HOST, profileId: PROFILE, sessionId: "s", kind: "local" },
        scope: { host: HOST, profileId: PROFILE, parentSessionId: "s", jobId: "x" },
      }),
    /scope accepts only/
  )

  // A plain object decoded from model arguments is not an invocation, even when
  // it looks identical.
  const forged = {
    principal: { host: HOST, profileId: PROFILE, sessionId: "s", kind: "local" },
    scope: { host: HOST, profileId: PROFILE, parentSessionId: "s" },
    manageAll: true,
  }
  assert.throws(() => authorizeJob({}, forged), /created by createInvocationContext/)
})

test("authorizeJob binds host, profile, parent, and the subagent child session", () => {
  const board = new JobBoard({ profileId: PROFILE })
  const job = launch(board, { hostTaskId: "child-own" })
  const hidden = launch(board, { hostTaskId: "child-hidden", parentSessionId: "parent-2" })

  assert.equal(authorizeJob(job, invocation()), true)
  assert.equal(isJobAuthorized(hidden, invocation()), false)

  // Unauthorized and unknown are indistinguishable.
  for (const target of [hidden, undefined, { host: HOST }]) {
    assert.throws(
      () => authorizeJob(target, invocation()),
      (error) =>
        error instanceof AuthorizationError &&
        error.code === "ERR_JOB_NOT_AUTHORIZED" &&
        /No authorized job exists/.test(error.message)
    )
  }

  assert.throws(
    () => authorizeJob(job, invocation({ host: "other-host" })),
    (error) => error instanceof AuthorizationError
  )
  assert.throws(
    () => authorizeJob(job, invocation({ profileId: "profile-b" })),
    (error) => error instanceof AuthorizationError
  )
  assert.throws(
    () => authorizeJob(job, invocation({ parent: "parent-2" })),
    (error) => error instanceof AuthorizationError
  )

  const manager = invocation({ manageAll: true, parent: "parent-other" })
  assert.equal(authorizeJob(hidden, manager), true)

  const child = invocation({
    parent: "parent-1",
    sessionId: "child-own",
    kind: "subagent",
  })
  assert.equal(authorizeJob(job, child), true)
  assert.equal(isJobAuthorized(launch(board, { hostTaskId: "child-sibling" }), child), false)
})

test("health authorization is limited to local or host-approved principals", () => {
  assert.equal(authorizeHealth(invocation()), true)
  assert.equal(authorizeHealth(invocation({ kind: "remote", sessionId: "remote" })), false)
  assert.equal(
    authorizeHealth(invocation({ kind: "remote", sessionId: "remote" }), { hostApproved: true }),
    true
  )
  assert.equal(
    authorizeHealth(invocation({ kind: "local", manageAll: true, parent: "p" }), {
      hostApproved: false,
    }),
    true
  )
})

test("artifact reads authorize the job owner or the host recovery authorizer on every call", () => {
  const board = new JobBoard({ profileId: PROFILE })
  const job = launch(board, { hostTaskId: "child-own" })
  const other = launch(board, { hostTaskId: "child-other", parentSessionId: "parent-2" })
  const jobArtifact = {
    artifactId: "c".repeat(64),
    owner: {
      kind: "job",
      host: HOST,
      profileId: PROFILE,
      parentSessionId: "parent-1",
      jobId: job.id,
    },
  }
  assert.equal(authorizeArtifactRead(jobArtifact, invocation(), { job }), true)
  assert.equal(
    authorizeArtifactRead(jobArtifact, invocation({ parent: "parent-1" }), { job: other }),
    false
  )
  assert.equal(authorizeArtifactRead(jobArtifact, invocation(), {}), false)

  const lspArtifact = {
    artifactId: "d".repeat(64),
    owner: {
      kind: "lsp-transaction",
      host: HOST,
      profileId: PROFILE,
      sessionId: "session-1",
      root: "/tmp/root",
      transactionId: "t1",
    },
  }
  let recoveryCalls = 0
  assert.equal(
    authorizeArtifactRead(lspArtifact, invocation(), {
      authorizeRecovery: () => {
        recoveryCalls += 1
        return true
      },
    }),
    true
  )
  assert.equal(recoveryCalls, 1)
  assert.equal(authorizeArtifactRead(lspArtifact, invocation(), {}), false)
})

test("trusted result writers are branded, profile-bound capabilities", () => {
  const board = new JobBoard({ profileId: PROFILE })
  const job = launch(board)
  const writer = createTrustedResultWriter({ host: HOST, profileId: PROFILE })

  assert.equal(assertTrustedResultWriter(writer, job), true)
  assert.throws(
    () => assertTrustedResultWriter({ host: HOST, profileId: PROFILE }, job),
    (error) => error instanceof ResultWriterError && error.code === RESULT_WRITER_CODES.UNTRUSTED
  )
  assert.throws(
    () =>
      assertTrustedResultWriter(
        createTrustedResultWriter({ host: HOST, profileId: "profile-b" }),
        job
      ),
    (error) => error.code === RESULT_WRITER_CODES.SCOPE_MISMATCH
  )
})

test("the public Job DTO is exactly allowlisted and never leaks internal fields", async () => {
  let now = 1_000
  const board = new JobBoard({ profileId: PROFILE, clock: () => now })
  const job = launch(board, { hostTaskId: "native-child-handle" })
  now = 6_000
  board.markTerminal(job.id, { state: "completed", resultSummary: "legacy summary" })
  const dto = toPublicJobDto(job, invocation(), { now: job.launchedAt + 5000 })

  assert.ok(Object.keys(dto).every((key) => PUBLIC_JOB_DTO_FIELDS.includes(key)))
  for (const required of [
    "schemaVersion",
    "id",
    "alias",
    "host",
    "parentSessionId",
    "agent",
    "description",
    "executionState",
    "launchedAt",
    "updatedAt",
    "elapsedSeconds",
    "resultPreview",
    "resultPreviewTruncated",
    "projectionConflict",
    "artifacts",
  ]) {
    assert.ok(required in dto, `${required} must be present`)
  }
  for (const forbidden of [
    "hostTaskId",
    "revision",
    "semanticRevision",
    "resultSummary",
    "result",
    "launch",
    "reaping",
    "profileId",
    "childName",
    "owner",
  ]) {
    assert.equal(forbidden in dto, false, `${forbidden} must not be public`)
  }
  assert.equal(JSON.stringify(dto).includes("native-child-handle"), false)
  assert.equal(dto.elapsedSeconds, 5)
  assert.equal(dto.resultPreview, "legacy summary")
  assert.equal(dto.resultPreviewTruncated, false)
  assert.deepEqual(dto.artifacts, [])
  assertPublicJobDto(dto)

  // A caller outside the scope gets the same not-found outcome, not a redacted DTO.
  assert.throws(() => toPublicJobDto(job, invocation({ parent: "parent-2" })), /No authorized job/)
  assert.deepEqual(toPublicJobDtos([job], invocation({ parent: "parent-2" })), [])
})

test("result previews are bounded to 4096 UTF-8 bytes without splitting characters", () => {
  const board = new JobBoard({ profileId: PROFILE })
  const job = launch(board)
  const longResult = `${"λ".repeat(3000)}end`
  board.markTerminal(job.id, { state: "completed", resultSummary: longResult })
  const dto = toPublicJobDto(job, invocation(), { now: 2000 })
  assert.equal(dto.resultPreviewTruncated, true)
  assert.ok(Buffer.byteLength(dto.resultPreview, "utf8") <= RESULT_PREVIEW_MAX_BYTES)
  assert.equal(dto.resultPreview.includes("\uFFFD"), false)
  assert.equal(dto.resultPreview.length > 0, true)
})

test("DTO errors are bounded to code and message and strip stacks and paths", () => {
  const board = new JobBoard({ profileId: PROFILE })
  const job = launch(board)
  const error = new Error(`failure at /home/secret/project/file.js`)
  error.code = "E_TEST"
  error.stack = "Error: failure at /home/secret/project/file.js\n    at secret.js:1:1"
  error.details = { path: "/home/secret/project/file.js" }
  board.markTerminal(job.id, { state: "failed", error })
  const dto = toPublicJobDto(job, invocation(), { now: 2000 })
  assert.deepEqual(Object.keys(dto.error).sort(), ["code", "message"])
  assert.equal(dto.error.code, "E_TEST")
  assert.equal(dto.error.message.includes("failure"), true)
  assert.equal(JSON.stringify(dto).includes("secret.js"), false)
  assert.equal(JSON.stringify(dto).includes("/home/secret"), false)
  assert.equal(JSON.stringify(dto).includes("stack"), false)
  assert.equal(dto.error.message.includes("[path]"), true)
})

test("typed results expose public artifacts and derive a legacy projection conflict", async () => {
  const board = new JobBoard({ profileId: PROFILE })
  const job = launch(board)
  board.markTerminal(job.id, { state: "completed", resultSummary: "legacy text" })
  const writer = createTrustedResultWriter({ host: HOST, profileId: PROFILE })
  await board.recordResult(
    job.id,
    { summary: "typed text", artifacts: [artifactRef()] },
    { writer }
  )
  const dto = toPublicJobDto(board.get(job.id), invocation(), { now: 2000 })
  assert.equal(dto.resultPreview, "typed text")
  assert.equal(dto.projectionConflict, true, "the legacy projection differs from typed content")
  assert.deepEqual(dto.artifacts, [artifactRef()])
  assert.deepEqual(Object.keys(dto.artifacts[0]).sort(), [
    "complete",
    "id",
    "mediaType",
    "schemaVersion",
    "sha256",
    "sourceBytes",
    "storedBytes",
  ])
})

test("scope projection hashes ignore clock movement and invisible job mutations", () => {
  let now = 1_000
  const board = new JobBoard({ profileId: PROFILE, clock: () => now })
  const visible = launch(board)
  const other = launch(board, { parentSessionId: "parent-2", hostTaskId: "other-child" })
  const scope = invocation()

  const first = buildScopedJobStatus(board, scope, { now })
  now += 60_000
  const advanced = buildScopedJobStatus(board, scope, { now })
  assert.equal(advanced.scopeProjectionHash, first.scopeProjectionHash)
  assert.equal(advanced.tasks[0].elapsedSeconds, first.tasks[0].elapsedSeconds + 60)

  board.markTerminal(other.id, { state: "completed", resultSummary: "hidden" })
  now += 1_000
  const hiddenMutation = buildScopedJobStatus(board, scope, { now })
  assert.equal(hiddenMutation.scopeProjectionHash, first.scopeProjectionHash)
  assert.equal(hiddenMutation.total, 1)

  board.markTerminal(visible.id, { state: "completed", resultSummary: "visible result" })
  const visibleMutation = buildScopedJobStatus(board, scope, { now: board.now() })
  assert.notEqual(visibleMutation.scopeProjectionHash, first.scopeProjectionHash)
  assert.equal(hashJobProjection(visibleMutation.tasks), visibleMutation.scopeProjectionHash)
})

test("a job without an adopted profile is invisible to every scoped invocation", () => {
  const board = new JobBoard()
  const job = launch(board)
  assert.equal(job.profileId, undefined)
  assert.equal(isJobAuthorized(job, invocation()), false)
  assert.deepEqual(toPublicJobDtos([job], invocation()), [])
})

test("result content hash changes the current-outcome fingerprint", async () => {
  const board = new JobBoard({ profileId: PROFILE })
  const job = launch(board)
  board.markTerminal(job.id, { state: "completed", resultSummary: "same summary" })
  const before = fingerprintCurrentOutcome(board.get(job.id))
  const writer = createTrustedResultWriter({ host: HOST, profileId: PROFILE })
  await board.recordResult(
    job.id,
    { summary: "same summary", artifacts: [artifactRef()] },
    { writer }
  )
  const after = fingerprintCurrentOutcome(board.get(job.id))
  assert.notEqual(after, before, "same summary with different typed payload redelivers")
})

test("a profile-bound writer cannot modify an unprofiled job", async () => {
  const board = new JobBoard()
  const job = launch(board, { hostTaskId: "unprofiled-child" })
  const writer = createTrustedResultWriter({ host: HOST, profileId: PROFILE })
  await assert.rejects(
    board.recordResult(job.id, { summary: "forbidden" }, { writer }),
    (error) => error.code === "ERR_RESULT_WRITER_SCOPE_MISMATCH"
  )
  assert.equal(board.get(job.id).result, undefined)
})
