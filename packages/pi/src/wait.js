import { truncateUtf8Bytes } from "./transcript.js"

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

function formatResult(details, { waiting, elapsedSeconds, timeoutSeconds }) {
  const active = details.stillRunning.length
  const terminal = details.jobs.length - active
  const lines = []

  if (waiting) {
    lines.push(
      `${active} active / ${terminal} terminal — ${elapsedSeconds}s of ${timeoutSeconds}s — esc stops waiting, jobs continue`
    )
  } else if (details.reason === "settled") {
    lines.push(`settled — ${details.jobs.length} selected job(s) are terminal.`)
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
  const selectedIds = []
  let done = false
  let finish = () => {}
  let deadline
  let heartbeat
  let coalesce
  let abortHandler

  const readStatus = () =>
    core.buildScopedJobStatus(board.board, invocation, { now: board.board.now() })

  const readDetails = (reason) => {
    const status = readStatus()
    const byId = new Map(status.tasks.map((job) => [job.id, job]))
    let digestBudget = WAIT_DIGEST_DETAILS_MAX_BYTES
    const jobs = selectedIds.map((id) => {
      const job = byId.get(id)
      if (!job) throw new Error(`Selected job is no longer retained: ${id}`)
      const entry = {
        alias: job.alias,
        executionState: job.executionState,
        elapsedSeconds: job.elapsedSeconds,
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
    return {
      reason,
      persistence: board.persistence,
      jobs,
      stillRunning: jobs.filter((job) => ACTIVE.has(job.executionState)).map((job) => job.alias),
      pendingOutcomes: status.tasks
        .filter((job) => job.notificationState === "pending")
        .map((job) => job.alias),
    }
  }

  const onRevision = () => {
    if (done) return
    const details = readDetails("waiting")
    if (selectedIds.length > 0 && details.stillRunning.length === 0) {
      finish("settled")
      return
    }
    if (coalesce !== undefined || done) return
    coalesce = clock.setTimeout(() => {
      coalesce = undefined
      if (!done) emit("waiting", true)
    }, COALESCE_MS)
  }
  const unsubscribe = board.board.subscribe(onRevision)
  const unsubscribeActivity = transcript?.subscribe?.(onRevision) ?? (() => {})

  let emit = () => {}
  try {
    const initial = readStatus()
    if (Array.isArray(jobIds)) {
      const missing = []
      const seen = new Set()
      for (const idOrAlias of jobIds) {
        const job = board.board.get(idOrAlias)
        // Unknown and invisible identities share exactly one not-found outcome.
        if (!job || !core.isJobAuthorized(job, invocation)) {
          missing.push(idOrAlias)
        } else if (!seen.has(job.id)) {
          seen.add(job.id)
          selectedIds.push(job.id)
        }
      }
      if (missing.length > 0) {
        throw new Error(`Cannot wait for unknown job IDs: ${missing.join(", ")}`)
      }
    } else {
      for (const job of initial.tasks) {
        if (ACTIVE.has(job.executionState)) selectedIds.push(job.id)
      }
    }

    if (selectedIds.length === 0 || readDetails("waiting").stillRunning.length === 0) {
      const details = readDetails(selectedIds.length === 0 ? "no-active" : "settled")
      const text = formatResult(details, {
        waiting: false,
        elapsedSeconds: 0,
        timeoutSeconds: timeout / 1000,
      })
      onUpdate?.({ content: [{ type: "text", text }], details })
      return { text, details }
    }

    if (signal?.aborted) {
      const details = readDetails("aborted")
      const text = formatResult(details, {
        waiting: false,
        elapsedSeconds: 0,
        timeoutSeconds: timeout / 1000,
      })
      onUpdate?.({ content: [{ type: "text", text }], details })
      return { text, details }
    }

    return await new Promise((resolve) => {
      const startedAt = clock.now()
      let lastText

      emit = (reason, waiting) => {
        const details = readDetails(reason)
        const elapsedSeconds = Math.floor((clock.now() - startedAt) / 1000)
        const text = formatResult(details, {
          waiting,
          elapsedSeconds,
          timeoutSeconds: timeout / 1000,
        })
        if (text !== lastText) {
          lastText = text
          onUpdate?.({ content: [{ type: "text", text }], details })
        }
        return { text, details }
      }

      finish = (reason) => {
        if (done) return
        done = true
        resolve(emit(reason, false))
      }

      deadline = clock.setTimeout(() => finish("timeout"), timeout)
      heartbeat = clock.setInterval(() => {
        if (!done) emit("waiting", true)
      }, HEARTBEAT_MS)
      heartbeat?.unref?.()

      abortHandler = () => finish("aborted")
      signal?.addEventListener("abort", abortHandler, { once: true })
      emit("waiting", true)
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
