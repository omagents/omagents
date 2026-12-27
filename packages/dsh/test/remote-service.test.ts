import { test } from "node:test"
import assert from "node:assert/strict"

import { Context } from "@deepseek-ai/cordis"
import { remoteMethods } from "@deepseek-ai/dsh-typert-protocol"
import { JobBoard } from "@omagents/core"

import { createHealthRecords } from "../dist/host/health.js"
import { authorizeRemoteScope } from "../dist/host/remote-access.js"
import { OmAgentsRemote } from "../dist/host/remote-service.js"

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

function setup(t, { authorizeScope, cancel, query, authorizeHealthAccess } = {}) {
  const root = new Context()
  t.after(() => root.fiber.dispose())
  let nextId = 0
  const board = new JobBoard({ profileId: "default", idGenerator: () => `remote-job-${++nextId}` })
  const cancellations = []
  const queries = []
  const tracker = {
    async query(job) {
      queries.push(job.id)
      if (query) return query(job)
      return { kind: "active" }
    },
    async cancel(job) {
      cancellations.push(job.id)
      if (cancel) return cancel(job)
      board.requestCancellation(job.id)
    },
  }
  const health = createHealthRecords(() => [])
  const remote = new OmAgentsRemote(root, {
    board,
    tracker,
    health,
    authorizeScope:
      authorizeScope ??
      ((_ctx, scope) =>
        scope.parentSessionId === undefined || scope.parentSessionId === "parent-1"),
    ...(authorizeHealthAccess === undefined ? {} : { authorizeHealthAccess }),
  })
  return { root, board, remote, tracker, health, cancellations, queries }
}

function assertRemoteError(error, code, details = {}) {
  assert.equal(error.name, "RemoteError")
  assert.equal(error.isDSHRemoteError, true)
  assert.equal(error.code, code)
  for (const [key, value] of Object.entries(details)) {
    assert.deepEqual(error.details[key], value)
  }
  return true
}

test("Remote metadata exposes unary methods and a stream without a Client surface", async (t) => {
  const { remote } = await setup(t)
  const markers = remoteMethods(remote)
  assert.deepEqual(
    markers.map(({ method, mode }) => ({ method, mode })),
    [
      { method: "listJobs", mode: undefined },
      { method: "cancelJob", mode: undefined },
      { method: "getHealth", mode: undefined },
      { method: "watchJobs", mode: "stream" },
    ]
  )
  assert.equal(remote.typertRemote.namespace, "omagents")
  assert.equal(remote.typertRemote.serviceKey, "omagentsRemote")
})

test("listJobs filters unscoped reads and returns only an authorized explicit scope", async (t) => {
  const { remote, board, queries } = await setup(t)
  const own = board.registerLaunch(launch())
  const other = board.registerLaunch(
    launch({
      hostTaskId: "child-2",
      parentSessionId: "parent-2",
      description: "Secret other session",
    })
  )
  const revision = board.revision

  const allVisible = await remote.listJobs({})
  assert.deepEqual(
    allVisible.map((job) => job.id),
    [own.id]
  )
  assert.equal(JSON.stringify(allVisible).includes(other.description), false)
  assert.deepEqual(
    queries,
    [own.id],
    "unscoped refresh must not query another parent's native state"
  )
  const scoped = await remote.listJobs({ parentSessionId: "parent-1" })
  assert.deepEqual(scoped, allVisible)
  assert.notStrictEqual(scoped[0], own)
  assert.deepEqual(queries, [own.id, own.id], "an explicit scope must exclude every other parent")
  assert.equal(board.revision, revision)
  assert.equal(own.notificationState, undefined)
})

test("Remote ignores the removed Board Service availability gate", async (t) => {
  const { remote, board } = await setup(t)
  const job = board.registerLaunch(launch())
  Object.defineProperty(board, "available", { value: false })

  const listed = await remote.listJobs({ parentSessionId: "parent-1" })
  assert.deepEqual(
    listed.map((entry) => entry.id),
    [job.id]
  )
  const stream = remote
    .watchJobs({ parentSessionId: "parent-1" }, new AbortController().signal)
    [Symbol.asyncIterator]()
  const baseline = await stream.next()
  assert.equal(baseline.done, false)
  assert.deepEqual(
    baseline.value.jobs.map((entry) => entry.id),
    [job.id]
  )
  await stream.return()
})

test("listJobs reconciles authorized active jobs before returning their current state", async (t) => {
  const { remote, board, queries } = await setup(t, {
    query: async () => ({ kind: "terminal", state: "completed", resultSummary: "manual refresh" }),
  })
  const own = board.registerLaunch(launch())
  const other = board.registerLaunch(
    launch({
      hostTaskId: "child-2",
      parentSessionId: "parent-2",
      description: "Secret other session",
    })
  )

  const jobs = await remote.listJobs({ parentSessionId: "parent-1" })
  assert.deepEqual(queries, [own.id])
  assert.equal(jobs[0].executionState, "completed")
  assert.equal(jobs[0].resultPreview, "manual refresh")
  assert.equal(other.executionState, "running", "another parent's job must not be reconciled")
})

test("unauthorized list/watch scopes fail with structured Remote errors before exposing jobs", async (t) => {
  const { remote, board, queries } = await setup(t)
  board.registerLaunch(
    launch({
      hostTaskId: "child-2",
      parentSessionId: "parent-2",
      description: "Secret other session",
    })
  )

  await assert.rejects(remote.listJobs({ parentSessionId: "parent-2" }), (error) =>
    assertRemoteError(error, "remote-access/denied", {
      action: "omagents/listJobs",
      reason: "session-scope-unauthorized",
    })
  )
  const stream = remote.watchJobs({ parentSessionId: "parent-2" }, new AbortController().signal)
  await assert.rejects(stream[Symbol.asyncIterator]().next(), (error) =>
    assertRemoteError(error, "remote-access/denied", {
      action: "omagents/watchJobs",
      reason: "session-scope-unauthorized",
    })
  )
  assert.deepEqual(queries, [], "denied callers must not trigger native Session or Agent queries")
})

test("cancelJob authorizes the actual job owner and never interrupts another session", async (t) => {
  const { remote, board, cancellations } = await setup(t)
  const other = board.registerLaunch(
    launch({
      hostTaskId: "child-2",
      parentSessionId: "parent-2",
      description: "Secret other session",
    })
  )

  // An invisible job and an unknown job share one not-found outcome.
  await assert.rejects(remote.cancelJob(other.id), (error) =>
    assertRemoteError(error, "omagents/job-not-found", { jobId: other.id })
  )
  assert.deepEqual(cancellations, [])
  assert.equal(other.executionState, "running")
})

test("cancelJob reports acknowledgement versus settlement and returns current state idempotently", async (t) => {
  const { remote, board, cancellations } = await setup(t)
  const job = board.registerLaunch(launch())

  const acknowledged = await remote.cancelJob(job.id)
  assert.deepEqual(cancellations, [job.id])
  assert.equal(acknowledged.executionState, "cancelling")
  assert.equal(acknowledged.cancelRequestedAt !== undefined, true)
  assert.equal(acknowledged.terminalAt, undefined)
  assert.equal(board.get(job.id).executionState, "cancelling")

  board.markTerminal(job.id, { state: "cancelled", resultSummary: "native settlement" })
  const settled = await remote.cancelJob(job.id)
  assert.equal(settled.executionState, "cancelled")
  assert.equal(settled.resultPreview, "native settlement")
  assert.deepEqual(cancellations, [job.id])
})

test("missing jobs and cancellation failures retain structured Remote failures", async (t) => {
  const { remote } = await setup(t)
  await assert.rejects(remote.cancelJob("missing"), (error) =>
    assertRemoteError(error, "omagents/job-not-found", { jobId: "missing" })
  )

  const failing = await setup(t, {
    authorizeScope: () => true,
    cancel: () => {
      throw new Error("native admission failed")
    },
  })
  const job = failing.board.registerLaunch(launch())
  await assert.rejects(failing.remote.cancelJob(job.id), (error) =>
    assertRemoteError(error, "omagents/cancel-failed", { jobId: job.id })
  )
  assert.equal(job.executionState, "running")
})

test("Remote job DTOs are strict, bounded, and exclude internal handles", async (t) => {
  const { remote, board } = await setup(t)
  const job = board.registerLaunch(launch())
  board.markTerminal(job.id, { state: "completed", resultSummary: "x".repeat(5000) })
  const [dto] = await remote.listJobs({ parentSessionId: "parent-1" })
  assert.ok(dto)
  assert.equal(dto.schemaVersion, 1)
  assert.equal(dto.resultPreview.length > 0, true)
  assert.equal(dto.resultPreviewTruncated, true)
  assert.equal(Buffer.byteLength(dto.resultPreview, "utf8") <= 4096, true)
  for (const forbidden of [
    "hostTaskId",
    "childName",
    "resultSummary",
    "revision",
    "profileId",
    "launch",
    "reaping",
    "owner",
  ]) {
    assert.equal(forbidden in dto, false, `${forbidden} must not cross the wire`)
  }
  assert.deepEqual(dto.artifacts, [])
  assert.equal(typeof dto.elapsedSeconds, "number")
})

test("getHealth returns an independent snapshot and invalid inputs use gateway/bad-request", async (t) => {
  const { remote, health } = await setup(t)
  const snapshot = await remote.getHealth()
  assert.deepEqual(snapshot, health)
  assert.notStrictEqual(snapshot, health)
  assert.notStrictEqual(snapshot.host, health.host)
  assert.deepEqual(snapshot.tracking, { status: "ready", diagnostics: [] })

  await assert.rejects(remote.listJobs(null), (error) =>
    assertRemoteError(error, "gateway/bad-request")
  )
  await assert.rejects(remote.cancelJob(""), (error) =>
    assertRemoteError(error, "gateway/bad-request")
  )
})

test("remote-access adapter uses the invocation-derived Context and fails closed without policy service", async (t) => {
  const root = new Context()
  t.after(() => root.fiber.dispose())
  const checks = []
  root.provide("remoteAccess", {
    allows(resource) {
      checks.push(resource)
      return resource.kind === "session" && resource.id === "parent-1"
    },
  })
  const invocation = {
    request: { namespace: "omagents", method: "listJobs", args: {} },
    peer: { principal: { kind: "guest" } },
  }
  const caller = root.extend({ invocation })

  assert.equal(authorizeRemoteScope(caller, { parentSessionId: "parent-1" }), true)
  assert.equal(authorizeRemoteScope(caller, { parentSessionId: "parent-2" }), false)
  assert.deepEqual(checks, [
    { kind: "session", id: "parent-1" },
    { kind: "session", id: "parent-2" },
  ])
  assert.equal(authorizeRemoteScope(caller, {}), true)
  assert.equal(authorizeRemoteScope(root, { parentSessionId: "parent-2" }), true)

  const owner = root.extend({
    invocation: { ...invocation, peer: { principal: { kind: "owner" } } },
  })
  assert.equal(authorizeRemoteScope(owner, { parentSessionId: "parent-2" }), true)

  const withoutAccess = new Context()
  t.after(() => withoutAccess.fiber.dispose())
  assert.equal(
    authorizeRemoteScope(withoutAccess.extend({ invocation }), { parentSessionId: "parent-1" }),
    false
  )
})

test("health is sanitized, bounded, and denied to an unapproved remote principal", async (t) => {
  const { remote, root, board } = await setup(t)
  const rawHealth = {
    host: { status: "ready", diagnostics: [] },
    persistence: {
      status: "degraded",
      diagnostics: [
        {
          code: "ERR_TEST",
          message:
            "failed at /home/secret/profile/job-board.json for https://api.example.com?token=sup3r-s3cret-token Authorization: Bearer sup3r-s3cret-token",
          raw: { stack: "stack text" },
        },
      ],
    },
    tracking: { status: "ready", diagnostics: [] },
    skills: { status: "ready", diagnostics: [] },
    mcp: { status: "ready", diagnostics: [] },
    python: { status: "ready", diagnostics: [] },
    tools: { status: "ready", diagnostics: [] },
    commands: { status: "ready", diagnostics: [] },
    context: { status: "ready", diagnostics: [] },
  }
  const localRoot = new Context()
  t.after(() => localRoot.fiber.dispose())
  const sanitizedRemote = new OmAgentsRemote(localRoot, {
    board,
    tracker: {
      async query() {
        return { kind: "active" }
      },
      async cancel() {},
    },
    health: rawHealth,
    authorizeScope: () => true,
  })
  const sanitized = await sanitizedRemote.getHealth()
  assert.deepEqual(Object.keys(sanitized.persistence.diagnostics[0]).sort(), [
    "code",
    "reason",
    "remediation",
  ])
  assert.equal(sanitized.persistence.diagnostics[0].reason.includes("/home/secret"), false)
  assert.equal(sanitized.persistence.diagnostics[0].reason.includes("sup3r-s3cret-token"), false)
  assert.equal(sanitized.persistence.diagnostics[0].reason.includes("api.example.com"), false)
  assert.equal(sanitized.persistence.diagnostics[0].remediation.length > 0, true)
  assert.equal(JSON.stringify(sanitized).includes("stack text"), false)
  assert.equal(JSON.stringify(sanitized).includes("raw"), false)

  const remoteRoot = new Context()
  t.after(() => remoteRoot.fiber.dispose())
  const caller = remoteRoot.extend({
    invocation: { peer: { principal: { kind: "remote", id: "browser" } } },
  })
  const denied = new OmAgentsRemote(caller, {
    board,
    tracker: {
      async query() {
        return { kind: "active" }
      },
      async cancel() {},
    },
    health: rawHealth,
    authorizeScope: () => true,
    authorizeHealthAccess: () => false,
  })
  await assert.rejects(
    async () => denied.getHealth(),
    (error) =>
      assertRemoteError(error, "remote-access/denied", {
        action: "omagents/getHealth",
        reason: "session-scope-unauthorized",
      })
  )
})

test("listJobs reasserts the explicit scope after its awaited reconciliation", async (t) => {
  let allowed = true
  const { remote, board, queries } = await setup(t, {
    authorizeScope: (_ctx, scope) =>
      scope.parentSessionId === undefined || (allowed && scope.parentSessionId === "parent-1"),
    query: async () => {
      // Permission is revoked while the native reconciliation query is awaited.
      allowed = false
      return { kind: "active" }
    },
  })
  board.registerLaunch(launch())

  await assert.rejects(remote.listJobs({ parentSessionId: "parent-1" }), (error) =>
    assertRemoteError(error, "remote-access/denied", {
      action: "omagents/listJobs",
      reason: "session-scope-unauthorized",
    })
  )
  assert.deepEqual(queries.length, 1, "the native query ran before the recheck")
})
