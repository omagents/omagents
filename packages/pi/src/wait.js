import { truncateUtf8Bytes } from "./transcript.js"
import { laneRootId, resolveLaneReference } from "./lanes.js"

const ACTIVE = new Set(["running", "cancelling"])
const FAILED = new Set(["failed", "cancelled", "interrupted"])
const WAIT_DIGEST_TEXT_MAX_BYTES = 2400
const WAIT_DIGEST_DETAILS_MAX_BYTES = 4096
const DEFAULT_TIMEOUT_MS = 120000
const MIN_TIMEOUT_MS = 1000
const MAX_TIMEOUT_MS = 900000
const HEARTBEAT_MS = 15000
const COALESCE_MS = 500
const MAX_STATUS_LINES = 10
const MAX_JOB_ROWS = 8
const MAX_OBSERVED_ATTEMPTS = 32

function clampTimeout(value) {
  const candidate = Number.isFinite(value) ? value : DEFAULT_TIMEOUT_MS
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, candidate))
}

function timerApi(timers) {
  return {
    now: typeof timers.now === "function" ? () => timers.now() : () => Date.now(),
    setTimeout: (timers.setTimeout ?? globalThis.setTimeout).bind(timers),
    clearTimeout: (timers.clearTimeout ?? globalThis.clearTimeout).bind(timers),
    setInterval: (timers.setInterval ?? globalThis.setInterval).bind(timers),
    clearInterval: (timers.clearInterval ?? globalThis.clearInterval).bind(timers),
  }
}

function withTiming(details, { waiting, elapsedSeconds, timeoutSeconds }) {
  return {
    ...details,
    waiting: Boolean(waiting),
    elapsedSeconds: Math.max(0, Math.floor(Number(elapsedSeconds) || 0)),
    timeoutSeconds,
  }
}

function formatResult(details, { waiting, elapsedSeconds, timeoutSeconds }) {
  const active = details.activeAttemptCount ?? details.stillRunning.length
  const observed = details.observedAttemptCount ?? details.jobs.length
  const terminal = Math.max(0, observed - active)
  const lines = []

  if (waiting) {
    lines.push(
      `${active} active / ${terminal} terminal — ${elapsedSeconds}s of ${timeoutSeconds}s — esc stops waiting, jobs continue`
    )
  } else if (details.reason === "settled") {
    lines.push(`settled — ${observed} selected job(s) are terminal.`)
    lines.push("Result bodies are delivered by the Board note.")
  } else if (details.reason === "timeout") {
    lines.push(`timeout — ${active} job(s) are still running.`)
    lines.push("Timeout is not a failure; call wait_for_jobs again or use parallel_status.")
  } else if (details.reason === "aborted") {
    lines.push("aborted — waiting stopped; jobs continue and no cancellation was sent.")
  } else {
    lines.push(
      "no-active — no running or cancelling jobs; continue the workflow, do not wait again."
    )
  }

  if (details.pendingOutcomes.length > 0) {
    lines.push(`Pending outcomes: ${details.pendingOutcomes.join(", ")}`)
  }
  if (details.persistence === "isolated") {
    lines.push("Isolated Board: private to this process; other sessions' jobs are not visible.")
  }

  const jobLines = details.jobs.map(
    (job) =>
      `  ${job.alias}  ${job.executionState}  ${job.elapsedSeconds}s${
        job.activity ? `  · ${job.activity}` : ""
      }`
  )
  const available = Math.max(0, MAX_STATUS_LINES - lines.length)
  if (jobLines.length <= Math.min(MAX_JOB_ROWS, available)) {
    lines.push(...jobLines)
  } else if (available > 0) {
    const shown = Math.min(MAX_JOB_ROWS, available - 1)
    lines.push(...jobLines.slice(0, shown), `  +${jobLines.length - shown} more`)
  }

  if (!waiting && details.reason === "settled") {
    let used = 0
    const digestLines = []
    for (const job of details.jobs) {
      if (!job.failureDigest) continue
      const remaining = WAIT_DIGEST_TEXT_MAX_BYTES - used
      if (remaining <= 32) break
      const bounded = truncateUtf8Bytes(job.failureDigest, remaining).text
      digestLines.push(
        `  ${job.alias} failure trace:`,
        ...bounded.split("\n").map((line) => `    ${line}`)
      )
      used += Buffer.byteLength(bounded, "utf8") + 1
    }
    if (digestLines.length > 0) lines.push(...digestLines)
  }

  return lines.join("\n")
}

/**
 * Wait for a snapshot of Board jobs without producing conversation messages.
 * Partial results are exclusively for Pi's tool-row renderer; only the final
 * return value becomes a tool result in the model's context.
 */

function compareJobs(left, right) {
  return Number(left.launchedAt) - Number(right.launchedAt) || left.id.localeCompare(right.id)
}

function nonTerminal(job) {
  return (
    job?.executionState === "running" ||
    job?.executionState === "cancelling" ||
    job?.launch?.admission === "prepared"
  )
}

function selectWaitJobs({ core, board, parentSessionId, invocation, jobIds }) {
  const rawJobs = board.board.list({ parentSessionId })
  const jobsById = new Map(rawJobs.map((job) => [job.id, job]))
  const laneAttempts = new Map()
  for (const job of rawJobs) {
    let rootId
    try {
      rootId = laneRootId(job, jobsById)
    } catch {
      rootId = job.launch?.previousJobId ?? job.id
    }
    const attempts = laneAttempts.get(rootId) ?? []
    attempts.push(job)
    laneAttempts.set(rootId, attempts)
  }
  for (const attempts of laneAttempts.values()) attempts.sort(compareJobs)

  const laneRoots = new Set()
  const fixedIds = new Set()
  const latestByLane = new Map()
  if (Array.isArray(jobIds)) {
    for (const reference of jobIds) {
      let resolved
      try {
        resolved = resolveLaneReference(rawJobs, reference)
      } catch {
        throw new Error(`Cannot wait for unknown job IDs: ${reference}`)
      }
      if (!core.isJobAuthorized(resolved.job, invocation)) {
        throw new Error(`Cannot wait for unknown job IDs: ${reference}`)
      }
      if (resolved.kind === "lane") {
        laneRoots.add(resolved.root.id)
        latestByLane.set(resolved.root.id, resolved.latest.id)
      } else {
        fixedIds.add(resolved.job.id)
      }
    }
  } else {
    for (const [rootId, attempts] of laneAttempts) {
      if (attempts.some(nonTerminal)) {
        laneRoots.add(rootId)
        latestByLane.set(rootId, attempts.at(-1).id)
      }
    }
  }

  const activeIds = new Set([...fixedIds].filter((id) => nonTerminal(jobsById.get(id))))
  const observedIds = new Set(fixedIds)
  for (const rootId of laneRoots) {
    const attempts = laneAttempts.get(rootId) ?? []
    for (const job of attempts) {
      observedIds.add(job.id)
      if (nonTerminal(job)) activeIds.add(job.id)
    }
  }
  if (activeIds.size === 0) {
    for (const id of latestByLane.values()) observedIds.add(id)
  }
  const status = core.buildScopedJobStatus(board.board, invocation, { now: board.board.now() })
  const dtoById = new Map(status.tasks.map((job) => [job.id, job]))
  const liveOwned = new Set(board.board.snapshot?.().liveOwnedJobIds ?? [])
  const queuedIds = new Set(
    rawJobs
      .filter(
        (job) =>
          job.launch?.admission === "prepared" &&
          board.board.getLaunchGate?.(job.id)?.state === "prepared" &&
          liveOwned.has(job.id)
      )
      .map((job) => job.id)
  )
  const stillRunning = [...activeIds].map((id) => dtoById.get(id)?.alias).filter(Boolean)
  return {
    status,
    activeIds: [...activeIds],
    observedIds: [...observedIds],
    activeAttemptCount: activeIds.size,
    observedAttemptCount: observedIds.size,
    stillRunning,
    dtoById,
    queuedIds,
  }
}

export async function waitForJobs({
  core,
  board,
  parentSessionId,
  invocation,
  jobIds,
  timeoutMs,
  signal,
  onUpdate,
  timers = globalThis,
  transcript,
}) {
  if (!core?.buildScopedJobStatus) throw new TypeError("waitForJobs requires Core presenters")
  if (!board?.board) throw new TypeError("waitForJobs requires a Pi Board adapter")
  if (!parentSessionId) throw new TypeError("waitForJobs requires a parent session")
  if (!invocation) throw new Error("Cannot wait for jobs without a scoped host invocation")

  const clock = timerApi(timers)
  const timeout = clampTimeout(timeoutMs)
  let done = false
  let pendingFinishReason
  let pendingError
  let finish = (reason) => {
    pendingFinishReason = reason
  }
  let emit = () => {}
  let finishWithError = (error) => {
    pendingError = error
  }
  let deadline
  let heartbeat
  let coalesce
  let abortHandler
  let initialized = false
  let pendingRevision = false
  let baselineCaptured = false
  const initialStateById = new Map()
  let observedIds = new Set()
  let observedOrder = []
  let observedTotal = 0
  const rememberObserved = (ids, byId) => {
    for (const id of ids) {
      if (observedIds.has(id)) continue
      observedIds.add(id)
      observedOrder.push(id)
    }
    while (observedOrder.length > MAX_OBSERVED_ATTEMPTS * 4) {
      const removable = observedOrder.findIndex((id) => !FAILED.has(byId.get(id)?.executionState))
      const index = removable < 0 ? 0 : removable
      const [removed] = observedOrder.splice(index, 1)
      observedIds.delete(removed)
    }
  }

  const readDetails = (reason) => {
    const selection = selectWaitJobs({ core, board, parentSessionId, invocation, jobIds })
    rememberObserved(selection.observedIds, selection.dtoById)
    observedTotal = Math.max(observedTotal, selection.observedAttemptCount)
    const ordered = observedOrder.filter((id) => observedIds.has(id))
    const byId = selection.dtoById
    const failures = ordered.filter((id) => FAILED.has(byId.get(id)?.executionState))
    const recentCount = Math.max(
      0,
      MAX_OBSERVED_ATTEMPTS - Math.min(MAX_OBSERVED_ATTEMPTS, failures.length)
    )
    const recent = recentCount === 0 ? [] : ordered.slice(-recentCount)
    const ids = [...new Set([...failures.slice(-MAX_OBSERVED_ATTEMPTS), ...recent])].sort(
      (left, right) => ordered.indexOf(left) - ordered.indexOf(right)
    )
    let digestBudget = WAIT_DIGEST_DETAILS_MAX_BYTES
    const jobs = ids.slice(-MAX_OBSERVED_ATTEMPTS).map((id) => {
      const job = byId.get(id)
      if (!job) throw new Error(`Selected job is no longer retained: ${id}`)
      const executionState = selection.queuedIds.has(id) ? "queued" : job.executionState
      if (!baselineCaptured) initialStateById.set(id, executionState)
      const entry = {
        alias: job.alias,
        executionState,
        elapsedSeconds: job.elapsedSeconds,
        changed: baselineCaptured ? initialStateById.get(id) !== executionState : false,
      }
      const activity = transcript?.activityFor?.(id)
      if (activity) entry.activity = activity
      if (FAILED.has(job.executionState) && transcript?.failureDigestFor && digestBudget > 0) {
        const digest = transcript.failureDigestFor(id)
        if (digest) {
          const bounded = truncateUtf8Bytes(digest, Math.min(1200, digestBudget)).text
          entry.failureDigest = bounded
          digestBudget -= Buffer.byteLength(bounded, "utf8") + 1
        }
      }
      return entry
    })
    baselineCaptured = true
    const observedAttemptCount = observedTotal
    return {
      reason,
      persistence: board.persistence,
      jobs,
      stillRunning: selection.stillRunning.slice(0, MAX_OBSERVED_ATTEMPTS),
      activeAttemptCount: selection.activeAttemptCount,
      observedAttemptCount,
      omittedAttemptCount: Math.max(0, observedAttemptCount - jobs.length),
      pendingOutcomes: selection.status.tasks
        .filter((job) => job.notificationState === "pending")
        .map((job) => job.alias),
    }
  }

  const confirmIdle = (reason = "settled") => {
    const details = readDetails(reason)
    return details.activeAttemptCount === 0 ? details : undefined
  }

  const onRevision = () => {
    if (done) return
    if (!initialized) {
      pendingRevision = true
      return
    }
    try {
      const details = readDetails("waiting")
      if (details.activeAttemptCount === 0) {
        finish("settled")
        return
      }
      if (coalesce !== undefined || done) return
      coalesce = clock.setTimeout(() => {
        coalesce = undefined
        if (!done) emit("waiting", true)
      }, COALESCE_MS)
    } catch (error) {
      finishWithError(error)
    }
  }
  const unsubscribe = board.board.subscribe(onRevision)
  const unsubscribeActivity = transcript?.subscribe?.(onRevision) ?? (() => {})

  try {
    const initial = readDetails("waiting")
    if (initial.activeAttemptCount === 0) {
      const details = confirmIdle(jobIds === undefined ? "no-active" : "settled")
      if (details) {
        const timing = { waiting: false, elapsedSeconds: 0, timeoutSeconds: timeout / 1000 }
        const text = formatResult(details, timing)
        const resultDetails = withTiming(details, timing)
        onUpdate?.({ content: [{ type: "text", text }], details: resultDetails })
        return { text, details: resultDetails }
      }
    }

    initialized = true
    if (signal?.aborted) {
      const details = readDetails("aborted")
      const timing = { waiting: false, elapsedSeconds: 0, timeoutSeconds: timeout / 1000 }
      const text = formatResult(details, timing)
      const resultDetails = withTiming(details, timing)
      onUpdate?.({ content: [{ type: "text", text }], details: resultDetails })
      return { text, details: resultDetails }
    }

    return await new Promise((resolve, reject) => {
      const startedAt = clock.now()
      let lastText

      emit = (reason, waiting) => {
        const details = readDetails(reason)
        const elapsedSeconds = Math.floor((clock.now() - startedAt) / 1000)
        const timing = { waiting, elapsedSeconds, timeoutSeconds: timeout / 1000 }
        const text = formatResult(details, timing)
        const resultDetails = withTiming(details, timing)
        if (text !== lastText) {
          lastText = text
          onUpdate?.({ content: [{ type: "text", text }], details: resultDetails })
        }
        return { text, details: resultDetails }
      }

      finish = (reason) => {
        if (done) return
        done = true
        resolve(emit(reason, false))
      }
      finishWithError = (error) => {
        if (done) return
        done = true
        reject(error)
      }

      deadline = clock.setTimeout(() => finish("timeout"), timeout)
      heartbeat = clock.setInterval(() => {
        if (done) return
        try {
          emit("waiting", true)
        } catch (error) {
          finishWithError(error)
        }
      }, HEARTBEAT_MS)
      heartbeat?.unref?.()

      abortHandler = () => finish("aborted")
      signal?.addEventListener("abort", abortHandler, { once: true })
      emit("waiting", true)
      if (pendingError) finishWithError(pendingError)
      else if (pendingFinishReason) finish(pendingFinishReason)
      if (pendingRevision && !done) {
        pendingRevision = false
        onRevision()
      }
    })
  } finally {
    done = true
    unsubscribe()
    unsubscribeActivity()
    if (deadline !== undefined) clock.clearTimeout(deadline)
    if (heartbeat !== undefined) clock.clearInterval(heartbeat)
    if (coalesce !== undefined) clock.clearTimeout(coalesce)
    if (abortHandler) signal?.removeEventListener("abort", abortHandler)
  }
}
