import { authorizeHealth, createInvocationContext, isInvocationContext } from "../authorization.js"
import { buildScopedJobStatus, view, viewMany } from "../job-dto.js"

// Canonical Board anchors. Host adapters (DSH, OpenCode) must import these
// instead of re-declaring the literals, so a wording change here can never
// silently desynchronize notification matching.
export const JOB_BOARD_HEADING = "### Background Job Board"
export const JOB_BOARD_SENTINEL = "SENTINEL: omagents-job-board-v1"
export const JOB_BOARD_PENDING_HEADING = "#### Pending outcomes"
export const JOB_BOARD_ACK = "Acknowledge completed jobs before your final response."

function assertInvocation(invocation) {
  if (!isInvocationContext(invocation)) {
    throw new TypeError("A scoped host invocation is required for public presenters")
  }
  return invocation
}

function formatTableCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
}

function formatError(error) {
  if (error === undefined) return ""
  return typeof error === "string" ? error : (error.message ?? JSON.stringify(error))
}

function projectCapture(capture, invocation) {
  const active = []
  const outcomes = []
  for (const job of capture.active ?? []) {
    try {
      active.push(view(job, invocation, { now: job.updatedAt }))
    } catch {
      // Invisible captured jobs never enter the rendered public note.
    }
  }
  for (const outcome of capture.outcomes ?? []) {
    try {
      outcomes.push({
        job: view(outcome.job, invocation, { now: outcome.job.updatedAt }),
        fingerprint: outcome.fingerprint,
      })
    } catch {
      // Invisible captured outcomes are dropped.
    }
  }
  return { active, outcomes }
}

function formatJobBoardContext(active, outcomes) {
  if (active.length === 0 && outcomes.length === 0) return ""

  const lines = [
    JOB_BOARD_HEADING,
    JOB_BOARD_SENTINEL,
    "Do not poll running jobs. Wait for hook-driven completion notifications.",
    "",
  ]

  if (active.length > 0) {
    lines.push("#### Running")
    for (const job of active) {
      lines.push(`- ${job.alias} / ${job.id} / ${job.agent} / ${job.executionState}`)
      lines.push(`  Objective: ${job.description}`)
    }
    lines.push("")
  }

  if (outcomes.length > 0) {
    lines.push(JOB_BOARD_PENDING_HEADING)
    for (const job of outcomes) {
      lines.push(`- ${job.alias} / ${job.id} / ${job.agent} / ${job.executionState}`)
      lines.push(`  Objective: ${job.description}`)
      if (job.resultPreview.length > 0) {
        lines.push(`  Result: ${job.resultPreview.slice(0, 500)}`)
      }
      if (job.error !== undefined) lines.push(`  Error: ${formatError(job.error)}`)
    }
    lines.push("", JOB_BOARD_ACK)
  }

  return lines.join("\n")
}

/**
 * Public status is a scoped `viewStatus` read. Internal Board revision and
 * record fields never leave Core through this presenter.
 */
export function buildParallelStatus(board, invocation, { now = board.now?.() ?? Date.now() } = {}) {
  assertInvocation(invocation)
  return buildScopedJobStatus(board, invocation, { now })
}

export function buildJobBoardContext(board, invocation) {
  assertInvocation(invocation)
  const jobs = viewMany(
    board.list({ parentSessionId: invocation.scope.parentSessionId }),
    invocation,
    {
      now: board.now?.() ?? Date.now(),
    }
  )
  const active = jobs.filter(
    (job) => job.executionState === "running" || job.executionState === "cancelling"
  )
  const pending = jobs.filter(
    (job) =>
      job.notificationState === "pending" &&
      ["completed", "failed", "cancelled", "interrupted"].includes(job.executionState)
  )
  return formatJobBoardContext(active, pending)
}

export function buildCapturedJobBoardContext(capture, invocation) {
  assertInvocation(invocation)
  const projected = projectCapture(capture, invocation)
  return formatJobBoardContext(
    projected.active,
    projected.outcomes.map(({ job }) => job)
  )
}

export function buildPsText(board, invocation, { now = board.now?.() ?? Date.now() } = {}) {
  const status = buildParallelStatus(board, invocation, { now })
  if (status.total === 0) return "No background tasks."

  const lines = [
    "| Alias | Agent | Status | Elapsed | Description |",
    "| --- | --- | --- | ---: | --- |",
  ]

  for (const job of status.tasks) {
    lines.push(
      `| ${formatTableCell(job.alias)} | ${formatTableCell(job.agent)} | ${job.executionState} | ${job.elapsedSeconds}s | ${formatTableCell(job.description)} |`
    )
  }

  return lines.join("\n")
}

/** Health is a host-management surface, never an ordinary model read. */
export function authorizePublicHealth(invocation, options = {}) {
  return authorizeHealth(invocation, options)
}

export { createInvocationContext }
