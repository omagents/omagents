import assert from "node:assert/strict"
import { test } from "node:test"

import * as core from "@omagents/core"

import { waitForJobs } from "../src/wait.js"

function createScheduler() {
  let now = 0
  let sequence = 0
  const timeouts = new Map()
  const intervals = new Map()

  function handle(id) {
    return { id, unref() {} }
  }

  function dueEntries(target) {
    const due = []
    for (const [key, timer] of timeouts) {
      if (timer.at <= target) due.push({ kind: "timeout", key, ...timer })
    }
    for (const [key, timer] of intervals) {
      if (timer.at <= target) due.push({ kind: "interval", key, ...timer })
    }
    return due.sort((left, right) => left.at - right.at || left.key.id - right.key.id)
  }

  return {
    now: () => now,
    setTimeout(callback, delay = 0) {
      const key = handle(++sequence)
      timeouts.set(key, { callback, at: now + Math.max(0, delay), delay })
      return key
    },
    clearTimeout(key) {
      timeouts.delete(key)
    },
    setInterval(callback, delay = 0) {
      const key = handle(++sequence)
      intervals.set(key, { callback, at: now + Math.max(0, delay), delay })
      return key
    },
    clearInterval(key) {
      intervals.delete(key)
    },
    timeoutDelays() {
      return [...timeouts.values()].map((timer) => timer.delay)
    },
    pendingCount() {
      return timeouts.size + intervals.size
    },
    async advance(milliseconds) {
      const target = now + milliseconds
      for (;;) {
        const [next] = dueEntries(target)
        if (!next) break
        now = next.at
        if (next.kind === "timeout") {
          timeouts.delete(next.key)
        } else {
          intervals.set(next.key, { ...next, at: now + Math.max(1, next.delay) })
        }
        next.callback()
        await Promise.resolve()
      }
      now = target
      await Promise.resolve()
      await Promise.resolve()
    },
  }
}

function makeAdapter(persistence = "durable") {
  return { board: new core.JobBoard({ profileId: "profile-a" }), persistence }
}

function invocationFor(parentSessionId) {
  return core.createInvocationContext({
    principal: {
      host: "pi",
      profileId: "profile-a",
      sessionId: parentSessionId,
      kind: "local",
    },
    scope: { host: "pi", profileId: "profile-a", parentSessionId },
  })
}

function launch(adapter, parentSessionId, description = "work") {
  return adapter.board.registerLaunch({
    host: "pi",
    hostTaskId: crypto.randomUUID(),
    parentSessionId,
    agent: "pi",
    description,
  })
}

function wait(adapter, options = {}) {
  return waitForJobs({
    core,
    board: adapter,
    parentSessionId: "p1",
    invocation: invocationFor("p1"),
    ...options,
  })
}

test("no-active returns pending outcomes and a next action without timers", async () => {
  const adapter = makeAdapter()
  const scheduler = createScheduler()
  const job = launch(adapter, "p1")
  adapter.board.markTerminal(job.id, { state: "completed", resultSummary: "done" })

  const result = await wait(adapter, { timers: scheduler })

  assert.equal(result.details.reason, "no-active")
  assert.deepEqual(result.details.pendingOutcomes, [job.alias])
  assert.match(result.text, /continue|next/i)
  assert.ok(result.text.includes(job.alias))
  assert.equal(scheduler.pendingCount(), 0)
})

test("settlement wakes the wait and streams partials without result bodies", async () => {
  const adapter = makeAdapter()
  const scheduler = createScheduler()
  const job = launch(adapter, "p1")
  const partials = []
  const pending = wait(adapter, {
    timers: scheduler,
    onUpdate: (update) => partials.push(update),
  })
  await Promise.resolve()
  assert.equal(partials.length, 1)

  adapter.board.markTerminal(job.id, { state: "completed", resultSummary: "secret result" })
  const result = await pending

  assert.equal(result.details.reason, "settled")
  assert.equal(result.details.jobs[0].executionState, "completed")
  assert.equal(result.details.jobs[0].changed, true)
  assert.equal(partials[0].details.jobs[0].changed, false)
  assert.ok(partials.length >= 2)
  assert.equal(scheduler.pendingCount(), 0)
  for (const text of [result.text, ...partials.map((update) => update.content[0].text)]) {
    assert.doesNotMatch(text, /secret result/)
  }
})

test("timeout is not failure and leaves the child running", async () => {
  const adapter = makeAdapter()
  const scheduler = createScheduler()
  const job = launch(adapter, "p1")
  const pending = wait(adapter, { timers: scheduler, timeoutMs: 120000 })
  await Promise.resolve()

  await scheduler.advance(120000)
  const result = await pending

  assert.equal(result.details.reason, "timeout")
  assert.deepEqual(result.details.stillRunning, [job.alias])
  assert.match(result.text, /not a failure/i)
  assert.equal(adapter.board.get(job.id).executionState, "running")
  assert.equal(scheduler.pendingCount(), 0)
})

test("abort stops only waiting and cleans timers and subscriptions", async () => {
  const adapter = makeAdapter()
  const scheduler = createScheduler()
  const job = launch(adapter, "p1")
  const controller = new AbortController()
  const partials = []
  const pending = wait(adapter, {
    timers: scheduler,
    signal: controller.signal,
    onUpdate: (update) => partials.push(update),
  })
  await Promise.resolve()

  controller.abort()
  const result = await pending
  const updateCount = partials.length
  adapter.board.markTerminal(job.id, { state: "completed" })

  assert.equal(result.details.reason, "aborted")
  assert.match(result.text, /children|jobs continue/i)
  assert.equal(adapter.board.get(job.id).executionState, "completed")
  assert.equal(scheduler.pendingCount(), 0)
  assert.equal(partials.length, updateCount)
})

test("invalid IDs reject and terminal explicit IDs settle immediately", async () => {
  const adapter = makeAdapter()
  const scheduler = createScheduler()
  const foreign = launch(adapter, "p2")
  await assert.rejects(wait(adapter, { timers: scheduler, jobIds: ["missing"] }), /missing/)
  // A foreign job is indistinguishable from an unknown one.
  await assert.rejects(
    wait(adapter, { timers: scheduler, jobIds: [foreign.id] }),
    /unknown job IDs/
  )

  const job = launch(adapter, "p1")
  adapter.board.markTerminal(job.id, { state: "failed", error: "boom" })
  const result = await wait(adapter, { timers: scheduler, jobIds: [job.id] })
  assert.equal(result.details.reason, "settled")
  assert.equal(result.details.jobs[0].executionState, "failed")
  assert.equal(scheduler.pendingCount(), 0)
})

test("attempt-only waits honor terminal state instead of treating the lane as active", async () => {
  const adapter = makeAdapter()
  const scheduler = createScheduler()
  const root = launch(adapter, "p1", "root")
  adapter.board.markTerminal(root.id, { state: "completed" })
  const failed = launch(adapter, "p1", "failed attempt")
  failed.launch = { schemaVersion: 1, hostAttemptId: "failed-attempt", previousJobId: root.id }
  adapter.board.markTerminal(failed.id, {
    state: "failed",
    error: { code: "BOOM", message: "boom" },
  })
  const running = launch(adapter, "p1", "running attempt")
  running.launch = { schemaVersion: 1, hostAttemptId: "running-attempt", previousJobId: failed.id }

  const terminal = await wait(adapter, { timers: scheduler, jobIds: [failed.id] })
  assert.equal(terminal.details.reason, "settled")
  assert.equal(terminal.details.jobs[0].executionState, "failed")

  const pending = wait(adapter, { timers: scheduler, jobIds: [running.id] })
  await Promise.resolve()
  adapter.board.markTerminal(running.id, { state: "completed" })
  const settled = await pending
  assert.equal(settled.details.reason, "settled")
  assert.equal(settled.details.jobs[0].executionState, "completed")
})

test("observed attempts stay bounded without recounting or losing old failures", async () => {
  const adapter = makeAdapter()
  const scheduler = createScheduler()
  const root = launch(adapter, "p1", "failed root")
  adapter.board.markTerminal(root.id, {
    state: "failed",
    error: { code: "ROOT", message: "root failed" },
  })
  let previous = root
  for (let index = 0; index < 135; index += 1) {
    const attempt = launch(adapter, "p1", `attempt ${index}`)
    attempt.launch = {
      schemaVersion: 1,
      hostAttemptId: `attempt-${index}`,
      previousJobId: previous.id,
    }
    adapter.board.markTerminal(attempt.id, { state: "completed" })
    previous = attempt
  }
  const result = await wait(adapter, { timers: scheduler, jobIds: [root.id] })
  assert.equal(result.details.observedAttemptCount, 136)
  assert.equal(result.details.omittedAttemptCount, 104)
  assert.equal(result.details.jobs.length, 32)
  assert.ok(result.details.jobs.some((job) => job.alias === root.alias))
})

test("isolated Boards disclose process-local visibility", async () => {
  const result = await wait(makeAdapter("isolated"), { timers: createScheduler() })
  assert.equal(result.details.persistence, "isolated")
  assert.match(result.text, /process|private|isolated/i)
})

test("nine jobs fit the ten-line collapsed preview", async () => {
  const adapter = makeAdapter()
  const scheduler = createScheduler()
  for (let index = 0; index < 9; index += 1) launch(adapter, "p1", `job ${index}`)
  const partials = []
  const controller = new AbortController()
  const pending = wait(adapter, {
    timers: scheduler,
    signal: controller.signal,
    onUpdate: (update) => partials.push(update),
  })
  await Promise.resolve()

  const lines = partials[0].content[0].text.split("\n")
  assert.ok(lines.length <= 10)
  assert.match(lines[0], /9 active/)
  assert.match(partials[0].content[0].text, /\+1 more/)
  controller.abort()
  await pending
})

test("revision bursts coalesce without delaying final settlement", async () => {
  const adapter = makeAdapter()
  const scheduler = createScheduler()
  const jobs = [launch(adapter, "p1"), launch(adapter, "p1"), launch(adapter, "p1")]
  const partials = []
  const pending = wait(adapter, {
    timers: scheduler,
    onUpdate: (update) => partials.push(update),
  })
  await Promise.resolve()

  for (const job of jobs) adapter.board.markTerminal(job.id, { state: "completed" })
  const result = await pending

  assert.equal(result.details.reason, "settled")
  assert.equal(partials.length, 2)
  assert.match(partials.at(-1).content[0].text, /settled/)
})

test("heartbeats advance while unrelated and byte-identical updates are skipped", async () => {
  const adapter = makeAdapter()
  const scheduler = createScheduler()
  launch(adapter, "p1")
  const partials = []
  const controller = new AbortController()
  const pending = wait(adapter, {
    timers: scheduler,
    signal: controller.signal,
    onUpdate: (update) => partials.push(update),
  })
  await Promise.resolve()
  assert.equal(partials.length, 1)

  await scheduler.advance(15000)
  assert.equal(partials.length, 2)
  launch(adapter, "another-parent")
  await scheduler.advance(500)
  assert.equal(partials.length, 2)

  controller.abort()
  await pending
  assert.equal(scheduler.pendingCount(), 0)
})

test("timeout defaults and clamps are applied to the deadline", async (t) => {
  for (const [input, expected] of [
    [undefined, 120000],
    [0, 1000],
    [1000000, 900000],
  ]) {
    await t.test(`${input} -> ${expected}`, async () => {
      const adapter = makeAdapter()
      const scheduler = createScheduler()
      launch(adapter, "p1")
      const pending = wait(adapter, { timers: scheduler, timeoutMs: input })
      await Promise.resolve()
      assert.deepEqual(scheduler.timeoutDelays(), [expected])
      await scheduler.advance(expected)
      assert.equal((await pending).details.reason, "timeout")
    })
  }
})

test("another parent's job can never be selected, settled, or leaked through a wait", async () => {
  const adapter = makeAdapter()
  const scheduler = createScheduler()
  const foreign = launch(adapter, "p2", "foreign work")
  adapter.board.markTerminal(foreign.id, { state: "completed", resultSummary: "foreign result" })

  // Unknown and invisible identities share exactly one not-found outcome, and no
  // timer is created for it.
  await assert.rejects(
    wait(adapter, { jobIds: [foreign.id], timers: scheduler }),
    /Cannot wait for unknown job IDs/
  )
  await assert.rejects(
    wait(adapter, { jobIds: [foreign.alias], timers: scheduler }),
    /Cannot wait for unknown job IDs/
  )
  assert.equal(scheduler.pendingCount(), 0)

  // Without an explicit selection the wait reads only the caller's own jobs: the
  // foreign active job cannot make it wait, and the foreign outcome is not shown.
  const active = launch(adapter, "p2", "still running")
  const result = await wait(adapter, { timers: scheduler })
  assert.equal(result.details.reason, "no-active")
  assert.deepEqual(result.details.jobs, [])
  assert.deepEqual(result.details.pendingOutcomes, [])
  assert.equal(result.text.includes(foreign.alias), false)
  assert.equal(result.text.includes(active.alias), false)
  assert.equal(scheduler.pendingCount(), 0)
})

test("activity refreshes waiting partials on the same line and failure digests stay bounded", async () => {
  const adapter = makeAdapter()
  const scheduler = createScheduler()
  const job = launch(adapter, "p1")
  let activity = "bash npm test"
  let digest = `CHILD_EXIT: boom\n${"line\n".repeat(40)}Use subagent_log for the bounded transcript.`
  let listener
  const transcript = {
    activityFor: () => activity,
    failureDigestFor: () => digest,
    subscribe: (next) => {
      listener = next
      return () => {
        listener = undefined
      }
    },
  }
  const partials = []
  const pending = wait(adapter, {
    timers: scheduler,
    transcript,
    onUpdate: (update) => partials.push(update),
  })
  await Promise.resolve()
  assert.match(partials[0].content[0].text, /bash npm test/)
  assert.ok(partials[0].content[0].text.split("\n").length <= 10)

  activity = "read src/x.js"
  listener?.()
  await scheduler.advance(600)
  assert.ok(partials.some((update) => update.content[0].text.includes("read src/x.js")))

  adapter.board.markTerminal(job.id, {
    state: "failed",
    error: { code: "CHILD_EXIT", message: "boom" },
  })
  const result = await pending
  assert.equal(result.details.jobs[0].failureDigest, digest)
  assert.match(result.text, /failure trace/i)
  assert.match(result.text, /subagent_log/)
  assert.ok(Buffer.byteLength(result.text, "utf8") < 4000)
  assert.equal(listener, undefined)
})
