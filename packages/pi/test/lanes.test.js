import assert from "node:assert/strict"
import { test } from "node:test"

import {
  assertChildNameAvailable,
  isContinuableJob,
  isNativeWriterSafe,
  laneReadiness,
  laneRootId,
  projectPiLanes,
  resolveLaneReference,
} from "../src/lanes.js"

function job(id, { previousJobId, childName, state = "completed", launchedAt = 1, ...rest } = {}) {
  return {
    id,
    alias: `pi-${id}`,
    host: "pi",
    parentSessionId: "parent-1",
    profileId: "profile-1",
    agent: "pi",
    description: `job ${id}`,
    executionState: state,
    launchedAt,
    updatedAt: launchedAt,
    ...(childName === undefined ? {} : { childName }),
    ...rest,
    launch: {
      schemaVersion: 1,
      hostAttemptId: `attempt-${id}`,
      ...(previousJobId === undefined ? {} : { previousJobId }),
      ...(rest.launch ?? {}),
    },
  }
}

test("laneRootId follows a FIFO chain and rejects cycles and cross-parent links", () => {
  const first = job("1")
  const second = job("2", { previousJobId: first.id, launchedAt: 2 })
  const third = job("3", { previousJobId: second.id, launchedAt: 3 })
  const jobs = new Map([first, second, third].map((entry) => [entry.id, entry]))
  assert.equal(laneRootId(third, jobs), first.id)

  const a = job("a", { previousJobId: "b" })
  const b = job("b", { previousJobId: "a" })
  const cyclic = new Map([a, b].map((entry) => [entry.id, entry]))
  assert.throws(() => laneRootId(a, cyclic), /cycle/)

  const other = job("other", { parentSessionId: "parent-2" })
  const linked = job("linked", { previousJobId: other.id })
  assert.throws(() => laneRootId(linked, new Map([other, linked].map((e) => [e.id, e]))), /scope/)
})

test("lane readiness requires terminal ancestors and native-writer safety", () => {
  const root = job("root", { reaping: { direct: "exited" } })
  const active = job("active", { previousJobId: root.id, state: "running" })
  assert.equal(laneReadiness(active, new Map([root, active].map((e) => [e.id, e]))).ready, false)

  const completed = job("next", { previousJobId: root.id })
  assert.equal(
    laneReadiness(completed, new Map([root, completed].map((e) => [e.id, e]))).ready,
    true
  )

  const interrupted = job("interrupted", {
    previousJobId: root.id,
    state: "interrupted",
    launch: { schemaVersion: 1, hostAttemptId: "interrupted-attempt", nativeProcess: "unknown" },
  })
  const queued = job("queued", { previousJobId: interrupted.id })
  const jobs = new Map([root, interrupted, queued].map((entry) => [entry.id, entry]))
  const readiness = laneReadiness(queued, jobs)
  assert.equal(readiness.ready, false)
  assert.equal(readiness.code, "ERR_PI_LANE_RECONCILE_REQUIRED")
  assert.equal(isNativeWriterSafe(interrupted), false)
  assert.equal(isNativeWriterSafe(job("safe", { launch: { nativeProcess: "not_created" } })), true)
  assert.equal(isNativeWriterSafe(job("done", { reaping: { direct: "exited" } })), true)
})

test("projectPiLanes isolates a broken lane while preserving healthy lanes and queued IDs", () => {
  const healthy = job("healthy", { childName: "parser", reaping: { direct: "exited" } })
  const active = job("active", {
    previousJobId: healthy.id,
    childName: healthy.childName,
    state: "running",
    launchedAt: 2,
  })
  const queued = job("queued", {
    previousJobId: active.id,
    childName: healthy.childName,
    state: "running",
    launchedAt: 3,
    launch: { schemaVersion: 1, hostAttemptId: "q", admission: "prepared" },
  })
  const broken = job("broken", { previousJobId: "pruned", childName: "old" })
  const jobs = [healthy, active, queued, broken]
  const lanes = projectPiLanes(jobs, {
    queuedAttemptIds: new Set([queued.id]),
    resumableRoots: new Map([
      [healthy.id, true],
      ["pruned", false],
    ]),
  })
  assert.equal(lanes.length, 2)
  const lane = lanes.find((entry) => entry.id === healthy.id)
  assert.deepEqual(lane.attemptIds, [healthy.id, active.id, queued.id])
  assert.equal(lane.activeAttemptId, active.id)
  assert.deepEqual(lane.queuedAttemptIds, [queued.id])
  assert.equal(lane.state, "active")
  assert.equal(lane.resumable, true)
  assert.equal(lanes.find((entry) => entry.id === "pruned").linkError.code, "ERR_PI_LANE_LINK")
})

test("resolveLaneReference distinguishes lane and attempt-only references", () => {
  const root = job("root", { childName: "reviewer" })
  const second = job("second", { previousJobId: root.id, launchedAt: 2 })
  const jobs = [root, second]
  assert.equal(resolveLaneReference(jobs, root.id).kind, "lane")
  assert.equal(resolveLaneReference(jobs, root.alias).kind, "lane")
  assert.equal(resolveLaneReference(jobs, second.id).kind, "attempt")
  assert.equal(resolveLaneReference(jobs, second.alias).kind, "attempt")
  assert.equal(resolveLaneReference(jobs, "reviewer").kind, "lane")
  assert.equal(resolveLaneReference(jobs, "reviewer").latest.id, second.id)
  assert.throws(() => resolveLaneReference(jobs, "missing"), /not found/)
})

test("named multi-attempt lanes ignore broken siblings without becoming ambiguous", () => {
  const root = job("root-named", { childName: "reviewer", reaping: { direct: "exited" } })
  const second = job("second-named", {
    previousJobId: root.id,
    childName: "reviewer",
    launchedAt: 2,
  })
  const broken = job("broken-sibling", { previousJobId: "pruned", childName: "other" })
  const jobs = [root, second, broken]
  const resolved = resolveLaneReference(jobs, "reviewer")
  assert.equal(resolved.kind, "lane")
  assert.equal(resolved.latest.id, second.id)
  assert.equal(resolveLaneReference(jobs, root.id).latest.id, second.id)
  const orphan = job("orphan", {
    state: "running",
    launch: { schemaVersion: 1, hostAttemptId: "orphan", admission: "prepared" },
  })
  const lanes = projectPiLanes([orphan], { orphanAttemptIds: new Set([orphan.id]) })
  assert.equal(lanes[0].state, "orphaned")
  assert.equal(lanes[0].resumable, false)
  assert.equal(lanes[0].diagnostics[0].code, "ERR_PI_ORPHANED_PREPARED")
})

test("child names reject reserved words, aliases, and duplicates", () => {
  const existing = job("root", { childName: "reviewer" })
  const jobs = [existing, job("other", { childName: "other" })]
  for (const invalid of [
    "lead",
    "all",
    "coordinator",
    "pi-1",
    "Reviewer",
    "-bad",
    "a".repeat(33),
  ]) {
    assert.throws(() => assertChildNameAvailable(invalid, jobs), /name/)
  }
  assert.throws(() => assertChildNameAvailable("reviewer", jobs), /taken|duplicate/)
  assert.throws(() => assertChildNameAvailable("other", jobs), /taken|duplicate|alias/)
  assert.equal(assertChildNameAvailable("parser", jobs), "parser")
})

test("research resultBinding and non-resumable records are not continuable", () => {
  assert.equal(isContinuableJob(job("research", { resultBinding: { runId: "run" } })), false)
  assert.equal(isContinuableJob(job("ordinary")), true)
})
