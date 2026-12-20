import { test } from "node:test"
import assert from "node:assert/strict"

import { Context } from "@deepseek-ai/cordis"
import { JobBoard } from "@omagents/core"

import { createHealthRecords } from "../dist/host/health.js"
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

async function within(promise, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), 2_000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function setup(t, { onSubscribe, query, authorizationRecheckMs } = {}) {
  const root = new Context()
  let nextId = 0
  const board = new JobBoard({ profileId: "default", idGenerator: () => `watch-job-${++nextId}` })
  const queries = []
  let activeSubscriptions = 0
  const subscribe = board.subscribe.bind(board)
  board.subscribe = (listener) => {
    let active = true
    const unsubscribe = subscribe((event) => {
      listener(event)
    })
    activeSubscriptions += 1
    onSubscribe?.()
    return () => {
      if (!active) return
      active = false
      activeSubscriptions -= 1
      unsubscribe()
    }
  }
  const remote = new OmAgentsRemote(root, {
    board,
    tracker: {
      async query(job) {
        queries.push(job.id)
        if (query) return query(job)
        return { kind: "active" }
      },
      async cancel(job) {
        board.requestCancellation(job.id)
      },
    },
    health: createHealthRecords(() => []),
    authorizeScope: () => true,
    ...(authorizationRecheckMs === undefined ? {} : { authorizationRecheckMs }),
  })
  t.after(() => root.fiber.dispose())
  return {
    root,
    board,
    remote,
    queries,
    activeSubscriptions: () => activeSubscriptions,
  }
}

test("watchJobs yields an empty baseline and abort resolves a pending iteration without listeners", async (t) => {
  const { remote, activeSubscriptions } = setup(t)
  const controller = new AbortController()
  const stream = remote.watchJobs({}, controller.signal)[Symbol.asyncIterator]()

  const baseline = await within(stream.next(), "empty baseline")
  assert.deepEqual(baseline, {
    done: false,
    value: { schemaVersion: 1, connectionEpoch: 1, sequence: 1, jobs: [] },
  })
  assert.equal(activeSubscriptions(), 1)
  const pending = stream.next()
  controller.abort()
  assert.equal(activeSubscriptions(), 0, "abort itself must detach the Core listener")
  assert.deepEqual(await within(pending, "abort"), { done: true, value: undefined })
  assert.equal(activeSubscriptions(), 0)
  assert.deepEqual(await stream.next(), { done: true, value: undefined })
})

test("watchJobs return during initial reconciliation closes without yielding a baseline", async (t) => {
  let releaseQuery
  const gate = new Promise((resolve) => {
    releaseQuery = resolve
  })
  const { remote, board, activeSubscriptions } = setup(t, {
    query: async () => {
      await gate
      return { kind: "active" }
    },
  })
  board.registerLaunch(launch())
  const stream = remote.watchJobs({}, new AbortController().signal)[Symbol.asyncIterator]()
  const pending = stream.next()
  await new Promise((resolve) => setImmediate(resolve))

  const returned = stream.return()
  assert.equal(activeSubscriptions(), 0, "return() must detach during native reconciliation")
  releaseQuery()
  assert.deepEqual(await within(Promise.all([pending, returned]), "return during reconciliation"), [
    { done: true, value: undefined },
    { done: true, value: undefined },
  ])
})

test("watchJobs return during failed initial reconciliation closes without surfacing a late native error", async (t) => {
  let rejectQuery
  const gate = new Promise((_, reject) => {
    rejectQuery = reject
  })
  const { remote, board, activeSubscriptions } = setup(t, {
    query: async () => gate,
  })
  board.registerLaunch(launch())
  const stream = remote.watchJobs({}, new AbortController().signal)[Symbol.asyncIterator]()
  const pending = stream.next()
  await new Promise((resolve) => setImmediate(resolve))

  const returned = stream.return()
  assert.equal(
    activeSubscriptions(),
    0,
    "return() must detach before native reconciliation settles"
  )
  rejectQuery(new Error("late native query failure"))
  assert.deepEqual(await within(Promise.all([pending, returned]), "return after native failure"), [
    { done: true, value: undefined },
    { done: true, value: undefined },
  ])
})

test("watchJobs abort during initial reconciliation closes without yielding a baseline", async (t) => {
  let releaseQuery
  const gate = new Promise((resolve) => {
    releaseQuery = resolve
  })
  const { remote, board, activeSubscriptions } = setup(t, {
    query: async () => {
      await gate
      return { kind: "active" }
    },
  })
  board.registerLaunch(launch())
  const controller = new AbortController()
  const stream = remote.watchJobs({}, controller.signal)[Symbol.asyncIterator]()
  const pending = stream.next()
  await new Promise((resolve) => setImmediate(resolve))

  controller.abort()
  assert.equal(activeSubscriptions(), 0, "abort must detach during native reconciliation")
  releaseQuery()
  assert.deepEqual(await within(pending, "abort during reconciliation"), {
    done: true,
    value: undefined,
  })
})

test("watchJobs throw during initial reconciliation detaches before rejecting", async (t) => {
  let releaseQuery
  const gate = new Promise((resolve) => {
    releaseQuery = resolve
  })
  const { remote, board, activeSubscriptions } = setup(t, {
    query: async () => {
      await gate
      return { kind: "active" }
    },
  })
  board.registerLaunch(launch())
  const stream = remote.watchJobs({}, new AbortController().signal)[Symbol.asyncIterator]()
  const pending = stream.next()
  await new Promise((resolve) => setImmediate(resolve))
  const failure = new Error("consumer failed during reconciliation")

  const thrown = assert.rejects(stream.throw(failure), (error) => error === failure)
  assert.equal(activeSubscriptions(), 0, "throw() must detach during native reconciliation")
  releaseQuery()
  assert.deepEqual(await within(pending, "pending next after initial throw"), {
    done: true,
    value: undefined,
  })
  await within(thrown, "throw during reconciliation")
})

test("watchJobs return during an idle pending next closes immediately and detaches synchronously", async (t) => {
  const { remote, activeSubscriptions } = setup(t)
  const stream = remote.watchJobs({}, new AbortController().signal)[Symbol.asyncIterator]()
  await stream.next()
  assert.equal(activeSubscriptions(), 1)

  const pending = stream.next()
  const returned = stream.return()
  assert.equal(activeSubscriptions(), 0, "return() must synchronously detach the Core listener")
  assert.deepEqual(await within(Promise.all([pending, returned]), "overlapping next/return"), [
    { done: true, value: undefined },
    { done: true, value: undefined },
  ])
  assert.equal(activeSubscriptions(), 0)
})

test("watchJobs throw during an idle pending next cleans up before rejecting", async (t) => {
  const { remote, activeSubscriptions } = setup(t)
  const stream = remote.watchJobs({}, new AbortController().signal)[Symbol.asyncIterator]()
  await stream.next()
  const failure = new Error("consumer failed")
  const pending = stream.next()
  const thrownAssertion = assert.rejects(
    within(stream.throw(failure), "overlapping next/throw"),
    (error) => error === failure
  )
  const pendingSettlement = within(pending, "pending next after throw").then(
    (value) => ({ value }),
    (error) => ({ error })
  )

  assert.equal(activeSubscriptions(), 0, "throw() must synchronously detach the Core listener")
  await thrownAssertion
  assert.deepEqual(await pendingSettlement, {
    value: { done: true, value: undefined },
  })
  assert.equal(activeSubscriptions(), 0)
})

test("watchJobs subscribes before its baseline so a change during subscription is not lost", async (t) => {
  let job
  let board
  const setupResult = setup(t, {
    onSubscribe: () => board.markTerminal(job.id, { state: "completed", resultSummary: "done" }),
  })
  board = setupResult.board
  job = board.registerLaunch(launch())
  const { remote, activeSubscriptions } = setupResult
  const controller = new AbortController()
  const stream = remote.watchJobs({}, controller.signal)[Symbol.asyncIterator]()

  const baseline = await stream.next()
  assert.equal(baseline.value.sequence, 1)
  assert.equal(baseline.value.jobs[0].executionState, "completed")
  assert.equal(baseline.value.jobs[0].resultPreview, "done")
  assert.equal(activeSubscriptions(), 1)

  const pending = stream.next()
  await new Promise((resolveTurn) => setImmediate(resolveTurn))
  controller.abort()
  assert.deepEqual(await within(pending, "no duplicate baseline frame"), {
    done: true,
    value: undefined,
  })
  assert.equal(activeSubscriptions(), 0)
})

test("watchJobs yields a baseline and does not lose a change during subscription", async (t) => {
  const { remote, board, activeSubscriptions } = setup(t)
  const job = board.registerLaunch(launch())
  const controller = new AbortController()
  const stream = remote.watchJobs({}, controller.signal)[Symbol.asyncIterator]()
  const baseline = await stream.next()

  assert.equal(baseline.value.jobs[0].executionState, "running")
  board.markTerminal(job.id, { state: "completed", resultSummary: "done" })
  const changed = await within(stream.next(), "terminal frame")
  assert.equal(changed.value.sequence > baseline.value.sequence, true)
  assert.equal(changed.value.connectionEpoch, baseline.value.connectionEpoch)
  assert.deepEqual(changed.value.jobs[0].resultPreview, "done")
  assert.equal(changed.value.jobs[0].executionState, "completed")

  await stream.return()
  assert.equal(activeSubscriptions(), 0)
})

test("watchJobs reconciles initial and reconnect baselines without polling later frames", async (t) => {
  let nativeResult = 0
  let activeSubscriptions = () => 0
  const setupResult = setup(t, {
    query: async () => {
      assert.equal(activeSubscriptions(), 1, "the Core listener must attach before reconciliation")
      nativeResult += 1
      return { kind: "terminal", state: "completed", resultSummary: `native-${nativeResult}` }
    },
  })
  const { remote, board, queries } = setupResult
  activeSubscriptions = setupResult.activeSubscriptions
  const firstJob = board.registerLaunch(launch())
  const first = remote.watchJobs({}, new AbortController().signal)[Symbol.asyncIterator]()

  const baseline = await within(first.next(), "reconciled initial baseline")
  assert.equal(baseline.value.jobs[0].executionState, "completed")
  assert.equal(baseline.value.jobs[0].resultPreview, "native-1")
  assert.deepEqual(queries, [firstJob.id])

  const pending = first.next()
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.deepEqual(queries, [firstJob.id], "an open watch must not periodically query native state")
  board.markInjected([firstJob.id])
  const injected = await within(pending, "Core-driven post-baseline frame")
  assert.equal(injected.value.jobs[0].notificationState, "injected")
  assert.deepEqual(queries, [firstJob.id], "subsequent watch frames must not reconcile again")
  await first.return()

  const secondJob = board.registerLaunch(
    launch({ hostTaskId: "child-2", description: "Reconnect" })
  )
  const second = remote.watchJobs({}, new AbortController().signal)[Symbol.asyncIterator]()
  const reconnectBaseline = await within(second.next(), "reconciled reconnect baseline")
  assert.deepEqual(queries, [firstJob.id, secondJob.id], "terminal jobs are not queried again")
  assert.equal(reconnectBaseline.value.jobs[1].executionState, "completed")
  assert.equal(reconnectBaseline.value.jobs[1].resultPreview, "native-2")
  await second.return()
})

test("watchJobs coalesces bursts into the latest whole-set frame", async (t) => {
  const { remote, board } = setup(t)
  const job = board.registerLaunch(launch())
  const controller = new AbortController()
  const stream = remote.watchJobs({}, controller.signal)[Symbol.asyncIterator]()
  await stream.next()

  board.markTerminal(job.id, { state: "completed", resultSummary: "done" })
  board.markInjected([job.id])
  board.acknowledgeInjected(job.parentSessionId)
  const coalesced = await within(stream.next(), "coalesced burst")
  assert.equal(coalesced.value.sequence, 2)
  assert.equal(coalesced.value.jobs.length, 1)
  assert.equal(coalesced.value.jobs[0].resultPreview, "done")
  assert.equal(coalesced.value.jobs[0].notificationState, "acknowledged")

  board.registerLaunch(launch({ hostTaskId: "child-2", description: "Second" }))
  board.registerLaunch(launch({ hostTaskId: "child-3", description: "Third" }))
  const secondBurst = await within(stream.next(), "second burst")
  assert.equal(secondBurst.value.sequence, 3)
  assert.deepEqual(
    secondBurst.value.jobs.map((item) => item.description),
    ["Inspect the current project", "Second", "Third"]
  )
  controller.abort()
  await stream.next()
})

test("watchJobs reconnect starts with a fresh baseline and independent listener cleanup", async (t) => {
  const { remote, board, activeSubscriptions } = setup(t)
  const job = board.registerLaunch(launch())
  const first = remote.watchJobs({}, new AbortController().signal)[Symbol.asyncIterator]()
  await first.next()
  await first.return()
  assert.equal(activeSubscriptions(), 0)

  board.markTerminal(job.id, { state: "completed", resultSummary: "before reconnect" })
  const second = remote.watchJobs({}, new AbortController().signal)[Symbol.asyncIterator]()
  const baseline = await second.next()
  assert.equal(baseline.value.sequence, 1)
  assert.equal(baseline.value.jobs[0].resultPreview, "before reconnect")
  assert.equal(activeSubscriptions(), 1)
  assert.deepEqual(await first.next(), { done: true, value: undefined })

  board.markInjected([job.id])
  const changed = await within(second.next(), "reconnected update")
  assert.equal(changed.value.jobs[0].notificationState, "injected")
  await second.return()
  assert.equal(activeSubscriptions(), 0)
})

test("watchJobs filters every frame to its authorized parent session", async (t) => {
  const { remote, board, queries } = setup(t)
  const own = board.registerLaunch(launch())
  board.registerLaunch(
    launch({
      hostTaskId: "child-2",
      parentSessionId: "parent-2",
      description: "Secret other session",
    })
  )
  const controller = new AbortController()
  const stream = remote
    .watchJobs({ parentSessionId: "parent-1" }, controller.signal)
    [Symbol.asyncIterator]()
  const baseline = await stream.next()
  assert.deepEqual(
    baseline.value.jobs.map((job) => job.id),
    [own.id]
  )
  assert.deepEqual(queries, [own.id], "a scoped baseline must not query another parent")

  board.markTerminal(own.id, { state: "completed", resultSummary: "own result" })
  const changed = await within(stream.next(), "scoped update")
  assert.equal(JSON.stringify(changed).includes("Secret other session"), false)
  assert.deepEqual(
    changed.value.jobs.map((job) => job.id),
    [own.id]
  )
  assert.deepEqual(queries, [own.id], "Core-driven frames must not issue more native queries")
  controller.abort()
  await stream.next()
})

test("service disposal settles a pending watch and removes its Core listener", async (t) => {
  const { root, remote, activeSubscriptions } = setup(t)
  const stream = remote.watchJobs({}, new AbortController().signal)[Symbol.asyncIterator]()
  await stream.next()
  assert.equal(activeSubscriptions(), 1)
  const pending = stream.next()
  const disposal = root.fiber.dispose()
  assert.deepEqual(await within(pending, "service disposal"), { done: true, value: undefined })
  await disposal
  assert.equal(activeSubscriptions(), 0)
})

test("an already-aborted watch does not subscribe or yield a frame", async (t) => {
  const { remote, activeSubscriptions } = setup(t)
  const controller = new AbortController()
  controller.abort()
  const stream = remote.watchJobs({}, controller.signal)[Symbol.asyncIterator]()
  assert.deepEqual(await stream.next(), { done: true, value: undefined })
  assert.equal(activeSubscriptions(), 0)
})

test("invisible job activity never produces a watch frame", async (t) => {
  const { remote, board } = setup(t)
  const own = board.registerLaunch(launch())
  const controller = new AbortController()
  const stream = remote
    .watchJobs({ parentSessionId: "parent-1" }, controller.signal)
    [Symbol.asyncIterator]()
  const baseline = await stream.next()
  assert.deepEqual(
    baseline.value.jobs.map((job) => job.id),
    [own.id]
  )
  const revision = board.revision

  // Another parent's job changes the internal Board revision, but the stable
  // public projection for this scope is unchanged.
  board.registerLaunch(
    launch({ hostTaskId: "child-2", parentSessionId: "parent-2", description: "Hidden" })
  )
  assert.ok(board.revision > revision)
  const pending = stream.next()
  const settled = await Promise.race([
    pending.then(() => "frame"),
    new Promise((resolve) => setTimeout(() => resolve("quiet"), 60)),
  ])
  assert.equal(settled, "quiet", "an invisible revision must not yield a frame")
  controller.abort()
  await pending
})

test("watch delivery reauthorizes before yielding a changed frame", async (t) => {
  let allowed = true
  const { remote, board } = setup(t)
  remote["authorizeScope"] = (_ctx: unknown, scope: { parentSessionId?: string }) =>
    scope.parentSessionId === undefined ? true : allowed
  const job = board.registerLaunch(launch())
  const controller = new AbortController()
  const stream = remote
    .watchJobs({ parentSessionId: "parent-1" }, controller.signal)
    [Symbol.asyncIterator]()
  await stream.next()

  const pending = stream.next()
  allowed = false
  board.markTerminal(job.id, { state: "completed", resultSummary: "revoked" })
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "remote-access/denied")
    return true
  })
})

test("watch closes an idle stream when the bounded authorization recheck is revoked", async (t) => {
  let allowed = true
  const { remote } = setup(t, { authorizationRecheckMs: 20 })
  remote["authorizeScope"] = (_ctx: unknown, scope: { parentSessionId?: string }) =>
    scope.parentSessionId === undefined ? true : allowed
  const controller = new AbortController()
  const stream = remote
    .watchJobs({ parentSessionId: "parent-1" }, controller.signal)
    [Symbol.asyncIterator]()
  await stream.next()

  const pending = stream.next()
  allowed = false
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "remote-access/denied")
    return true
  })
  await stream.return()
})

test("an unscoped idle watch reauthorizes every admitted parent and closes", async (t) => {
  let allowedParent: string | undefined = undefined
  const { remote, board } = setup(t, { authorizationRecheckMs: 20 })
  remote["authorizeScope"] = (_ctx: unknown, scope: { parentSessionId?: string }) => {
    if (scope.parentSessionId === undefined) return true
    if (allowedParent === undefined) return true
    return scope.parentSessionId === allowedParent
  }
  board.registerLaunch(launch())
  board.registerLaunch(
    launch({ hostTaskId: "child-2", parentSessionId: "parent-2", description: "Other" })
  )
  const controller = new AbortController()
  const stream = remote.watchJobs({}, controller.signal)[Symbol.asyncIterator]()
  const baseline = await stream.next()
  assert.deepEqual(baseline.value.jobs.map((job) => job.parentSessionId).sort(), [
    "parent-1",
    "parent-2",
  ])

  const pending = stream.next()
  allowedParent = "parent-1"
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "remote-access/denied")
    return true
  })
  await stream.return()
  controller.abort()
})

test("reaping evidence never produces a watch frame even as the clock advances", async (t) => {
  let now = 1_000
  const root = new Context()
  const board = new JobBoard({
    profileId: "default",
    idGenerator: () => "watch-reaping-job",
    clock: () => now,
  })
  const remote = new OmAgentsRemote(root, {
    board,
    tracker: {
      async query() {
        return { kind: "active" as const }
      },
      async cancel() {},
    },
    health: createHealthRecords(() => []),
    authorizeScope: () => true,
  })
  t.after(() => root.fiber.dispose())

  const job = board.registerLaunch(launch())
  const controller = new AbortController()
  const stream = remote
    .watchJobs({ parentSessionId: "parent-1" }, controller.signal)
    [Symbol.asyncIterator]()
  const baseline = await stream.next()
  assert.deepEqual(
    baseline.value.jobs.map((entry) => entry.id),
    [job.id]
  )

  // The mutable clock would change elapsedSeconds, and reaping is a durable
  // mutation with a newer revision -- neither may produce a frame.
  const pending = stream.next()
  now += 600_000
  await board.updateReaping(job.id, {
    schemaVersion: 1,
    direct: "exited",
    stdout: "clean",
    problems: ["ERR_STDIO_EOF_MISSING"],
  })
  assert.equal(board.get(job.id).reaping.problems[0], "ERR_STDIO_EOF_MISSING")
  const settled = await Promise.race([
    pending.then(() => "frame"),
    new Promise((resolve) => setTimeout(() => resolve("quiet"), 60)),
  ])
  assert.equal(settled, "quiet", "internal reaping evidence must not yield a frame")

  // A genuine public mutation still yields exactly the post-mutation frame.
  board.markTerminal(job.id, { state: "completed", resultSummary: "visible outcome" })
  const frame = await within(pending, "post-mutation frame")
  const delivered = frame.value.jobs[0]
  assert.equal(delivered.executionState, "completed")
  assert.equal(delivered.resultPreview, "visible outcome")
  assert.equal(delivered.updatedAt, board.get(job.id).updatedAt)
  assert.equal(JSON.stringify(frame).includes("ERR_STDIO_EOF_MISSING"), false)
  controller.abort()
  await stream.next()
})

test("an unscoped watch denies a revoked parent at Board-driven delivery", async (t) => {
  const allowed = new Map<string, boolean>([
    ["parent-1", true],
    ["parent-2", true],
  ])
  const { remote, board } = setup(t)
  remote["authorizeScope"] = (_ctx: unknown, scope: { parentSessionId?: string }) =>
    scope.parentSessionId === undefined ? true : allowed.get(scope.parentSessionId) !== false
  const own = board.registerLaunch(launch())
  const other = board.registerLaunch(
    launch({ hostTaskId: "child-2", parentSessionId: "parent-2", description: "Other" })
  )

  const controller = new AbortController()
  const stream = remote.watchJobs({}, controller.signal)[Symbol.asyncIterator]()
  const baseline = await stream.next()
  assert.deepEqual(baseline.value.jobs.map((job) => job.id).sort(), [own.id, other.id].sort())

  // No periodic recheck can fire inside this window (default 5s). The only
  // trigger is a real Board mutation, so this pins delivery-time authorization.
  const pending = stream.next()
  allowed.set("parent-1", false)
  board.markTerminal(other.id, { state: "completed", resultSummary: "other outcome" })
  await assert.rejects(within(pending, "delivery-time denial"), (error: any) => {
    assert.equal(error.code, "remote-access/denied")
    assert.equal(error.details.action, "omagents/watchJobs")
    return true
  })
  await stream.return()
  controller.abort()
})
