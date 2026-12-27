export const ERR_PI_LANE_LINK = "ERR_PI_LANE_LINK"
export const ERR_PI_LANE_RECONCILE_REQUIRED = "ERR_PI_LANE_RECONCILE_REQUIRED"

const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"])
const RESERVED_NAMES = new Set(["lead", "all", "coordinator"])

export class PiLaneError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = "PiLaneError"
    this.code = code
    Object.assign(this, details)
  }
}

function launchOf(job) {
  return job?.launch ?? {}
}

function scopeKey(job) {
  return JSON.stringify([job?.host, job?.profileId, job?.parentSessionId])
}

function laneError(message, details = {}) {
  return new PiLaneError(ERR_PI_LANE_LINK, message, details)
}

function compareJobs(left, right) {
  return Number(left.launchedAt) - Number(right.launchedAt)
}

/**
 * Resolve one attempt's root without accepting a broken chain. The error
 * carries the candidate root so one broken lane can be isolated from healthy
 * lanes instead of failing every status view.
 */
export function laneRootId(job, jobsById) {
  const visited = new Set()
  let current = job
  let candidate = job?.id
  while (current?.launch?.previousJobId !== undefined) {
    const predecessorId = current.launch.previousJobId
    candidate = predecessorId
    if (visited.has(predecessorId)) {
      throw laneError(`Lane predecessor cycle detected at ${predecessorId}`, {
        rootId: candidate,
        jobId: job?.id,
      })
    }
    visited.add(predecessorId)
    const predecessor = jobsById.get(predecessorId)
    if (!predecessor) {
      throw laneError(`Lane predecessor is missing: ${predecessorId}`, {
        rootId: candidate,
        jobId: job?.id,
      })
    }
    if (scopeKey(predecessor) !== scopeKey(job)) {
      throw laneError(`Lane predecessor is outside the job scope: ${predecessorId}`, {
        rootId: candidate,
        jobId: job?.id,
      })
    }
    current = predecessor
  }
  if (!current?.id) throw laneError("Lane root is invalid", { rootId: candidate, jobId: job?.id })
  return current.id
}

function chainToRoot(job, jobsById) {
  const chain = [job]
  const visited = new Set([job.id])
  let current = job
  while (current?.launch?.previousJobId !== undefined) {
    const predecessorId = current.launch.previousJobId
    if (visited.has(predecessorId)) {
      throw laneError(`Lane predecessor cycle detected at ${predecessorId}`, {
        rootId: predecessorId,
        jobId: job.id,
      })
    }
    visited.add(predecessorId)
    const predecessor = jobsById.get(predecessorId)
    if (!predecessor) {
      throw laneError(`Lane predecessor is missing: ${predecessorId}`, {
        rootId: predecessorId,
        jobId: job.id,
      })
    }
    if (scopeKey(predecessor) !== scopeKey(job)) {
      throw laneError(`Lane predecessor is outside the job scope: ${predecessorId}`, {
        rootId: predecessorId,
        jobId: job.id,
      })
    }
    chain.push(predecessor)
    current = predecessor
  }
  return chain
}

export function isNativeWriterSafe(job) {
  const nativeProcess = launchOf(job).nativeProcess
  return (
    nativeProcess === "not_created" ||
    nativeProcess === "exited" ||
    job?.reaping?.direct === "exited"
  )
}

/**
 * Evaluate whether a queued attempt can start without overlapping an older
 * native session writer. Terminal state alone is never enough: an interrupted
 * writer with unknown exit evidence blocks the whole later chain.
 */
export function laneReadiness(job, jobsById) {
  if (!TERMINAL.has(job.executionState) && launchOf(job).admission !== "prepared") {
    return { ready: false, code: "active", ancestorId: job.id }
  }
  let chain
  try {
    chain = chainToRoot(job, jobsById)
  } catch (error) {
    return { ready: false, code: error.code ?? ERR_PI_LANE_LINK, error }
  }
  // The queued job itself need not be terminal. Every ancestor must be both
  // terminal and proven not to have a live writer.
  for (let index = 1; index < chain.length; index += 1) {
    const ancestor = chain[index]
    if (!TERMINAL.has(ancestor.executionState)) {
      return { ready: false, code: "active", ancestorId: ancestor.id }
    }
    if (!isNativeWriterSafe(ancestor)) {
      return {
        ready: false,
        code: ERR_PI_LANE_RECONCILE_REQUIRED,
        ancestorId: ancestor.id,
      }
    }
  }
  return { ready: true }
}

export function isContinuableJob(job) {
  return job?.resultBinding === undefined && job?.launch?.resultBinding === undefined
}

function groupLanes(jobs) {
  const jobsById = new Map(jobs.map((job) => [job.id, job]))
  const groups = new Map()
  for (const job of jobs) {
    let rootId
    let linkError
    try {
      rootId = laneRootId(job, jobsById)
    } catch (error) {
      rootId = error.rootId ?? job.launch?.previousJobId ?? job.id
      linkError = error
    }
    let group = groups.get(rootId)
    if (!group) {
      group = { id: rootId, jobs: [], linkError }
      groups.set(rootId, group)
    }
    group.jobs.push(job)
    group.linkError ??= linkError
  }
  return { jobsById, groups: [...groups.values()] }
}

export function projectPiLanes(
  jobs,
  { queuedAttemptIds = new Set(), resumableRoots = new Map(), orphanAttemptIds = new Set() } = {}
) {
  const { groups } = groupLanes(jobs)
  return groups
    .map((group) => {
      const attempts = group.jobs.slice().sort(compareJobs)
      const root = attempts.find((job) => job.id === group.id)
      const latest = attempts[attempts.length - 1]
      const active = attempts.find(
        (job) =>
          (job.executionState === "running" || job.executionState === "cancelling") &&
          !queuedAttemptIds.has(job.id) &&
          !orphanAttemptIds.has(job.id)
      )
      const queued = attempts.filter((job) => queuedAttemptIds.has(job.id)).map((job) => job.id)
      const orphaned = attempts.filter((job) => orphanAttemptIds.has(job.id)).map((job) => job.id)
      const resumable =
        orphaned.length > 0 || group.linkError
          ? false
          : resumableRoots.has(group.id)
            ? resumableRoots.get(group.id)
            : isContinuableJob(root ?? latest)
      return {
        id: group.id,
        name: root?.childName ?? latest?.childName ?? root?.alias ?? latest?.alias,
        alias: root?.alias ?? latest?.alias,
        attemptIds: attempts.map((job) => job.id),
        activeAttemptId: active?.id,
        queuedAttemptIds: queued,
        latestJobId: latest.id,
        launchedAt: Number(root?.launchedAt ?? latest?.launchedAt ?? 0),
        state:
          orphaned.length > 0
            ? "orphaned"
            : active
              ? "active"
              : queued.length > 0
                ? "queued"
                : "idle",
        executionState: latest.executionState,
        resumable,
        ...(orphaned.length > 0
          ? {
              diagnostics: [
                {
                  code: "ERR_PI_ORPHANED_PREPARED",
                  message:
                    "A prepared attempt has no live writer; use the owning Pi Session or start a fresh lane",
                },
              ],
            }
          : {}),
        ...(group.linkError
          ? {
              linkError: {
                code: group.linkError.code ?? ERR_PI_LANE_LINK,
                message: String(group.linkError.message ?? "invalid lane link"),
              },
            }
          : {}),
      }
    })
    .sort((left, right) => {
      const byLaunch = Number(left.launchedAt ?? 0) - Number(right.launchedAt ?? 0)
      return byLaunch !== 0 ? byLaunch : left.id.localeCompare(right.id)
    })
}

export function resolveLaneReference(jobs, reference) {
  if (typeof reference !== "string" || reference.trim() === "") {
    throw laneError("A lane or attempt reference is required")
  }
  const value = reference.trim()
  const jobsById = new Map(jobs.map((job) => [job.id, job]))
  const safeRoot = (job) => {
    try {
      return laneRootId(job, jobsById)
    } catch {
      return undefined
    }
  }
  const attemptsFor = (rootId) => jobs.filter((job) => safeRoot(job) === rootId).sort(compareJobs)
  const direct = jobs.find((job) => job.id === value || job.alias === value)
  if (direct) {
    const rootId = laneRootId(direct, jobsById)
    const root = jobsById.get(rootId)
    const attempts = attemptsFor(rootId)
    return {
      kind: direct.id === rootId || direct.alias === root?.alias ? "lane" : "attempt",
      root,
      latest: attempts[attempts.length - 1],
      attempts,
      job: direct,
    }
  }

  const named = jobs.filter((job) => job.childName === value)
  if (named.length === 0) throw laneError(`Lane or attempt not found: ${value}`)
  const roots = new Set()
  for (const job of named) {
    const rootId = laneRootId(job, jobsById)
    roots.add(rootId)
  }
  if (roots.size !== 1) throw laneError(`Lane name is ambiguous: ${value}`)
  const rootId = [...roots][0]
  const root = jobsById.get(rootId)
  const attempts = attemptsFor(rootId)
  return {
    kind: "lane",
    root,
    latest: attempts[attempts.length - 1],
    attempts,
    job: named.slice().sort(compareJobs).at(-1),
  }
}

export function assertChildNameAvailable(name, jobs) {
  if (typeof name !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(name)) {
    throw new PiLaneError("ERR_PI_CHILD_NAME", `Invalid child name: ${String(name)}`)
  }
  if (RESERVED_NAMES.has(name) || /^pi-\d+$/.test(name)) {
    throw new PiLaneError("ERR_PI_CHILD_NAME", `Child name is reserved: ${name}`)
  }
  if (jobs.some((job) => job.childName === name || job.alias === name || job.id === name)) {
    throw new PiLaneError("ERR_PI_CHILD_NAME", `Child name is already taken: ${name}`)
  }
  return name
}
