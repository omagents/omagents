import {
  buildCapturedJobBoardContext,
  buildJobBoardContext,
  buildScopedJobStatus,
  JOB_BOARD_ACK,
  JOB_BOARD_PENDING_HEADING,
  sanitizePublicDiagnostics,
  view,
} from "../../core/src/index.js"

/**
 * Human-facing vocabulary for the TUI and the `/ps`-style rows. This is a
 * display serialization only: no model-facing status, DTO, or Remote surface
 * accepts it, and it never adds a second job projection.
 */
export function toLegacyExecutionState(job) {
  if (job.notificationState === "acknowledged") return "reconciled"
  if (job.executionState === "failed") return "error"
  return job.executionState
}

/**
 * The model-facing OpenCode status read is exactly the shared Core scoped DTO
 * plus sanitized diagnostics. There is deliberately no `task_id`/`state`/
 * `elapsed_s`/`result` compatibility projection and no second result-preview
 * contract: consumers read the same allowlisted fields every host exposes.
 */
export function buildOpenCodeParallelStatus(board, invocation, candidateDiagnostics = []) {
  const status = buildScopedJobStatus(board, invocation)
  return {
    ...status,
    diagnostics: sanitizePublicDiagnostics([...board.diagnostics, ...candidateDiagnostics]),
  }
}

function legacyJobRow(job) {
  return `- ${job.alias} / ${job.id} / ${job.agent} / ${toLegacyExecutionState(job)}`
}

function mapLegacyRows(rendered) {
  // OpenCode's legacy row vocabulary maps a failed DTO to `error`; every row is
  // still built from the public DTO, never from an internal Job record.
  return rendered.replace(/^(.+ \/ .+ \/ .+ \/ )failed$/gm, "$1error")
}

export function buildOpenCodeJobBoardContext(board, invocation, capture) {
  return mapLegacyRows(
    capture !== undefined
      ? buildCapturedJobBoardContext(capture, invocation)
      : buildJobBoardContext(board, invocation)
  )
}

function hasTerminalBoardAcknowledgement(contextText) {
  const text = contextText.trimEnd()
  const ownedPartEnd = `${JOB_BOARD_ACK}\n<!-- omagents-job-board-end -->`
  return text.endsWith(JOB_BOARD_ACK) || text.endsWith(ownedPartEnd)
}

export function matchOpenCodePresentedOutcomes(capture, contextText, invocation) {
  if (capture.outcomes.length === 0 || !hasTerminalBoardAcknowledgement(contextText)) return []

  const expected = mapLegacyRows(buildCapturedJobBoardContext(capture, invocation))
  const pendingHeading = expected.indexOf(JOB_BOARD_PENDING_HEADING)
  if (pendingHeading === -1 || !expected.endsWith(JOB_BOARD_ACK)) return []

  const acknowledgement = expected.length - JOB_BOARD_ACK.length
  const locations = []
  let searchFrom = pendingHeading + JOB_BOARD_PENDING_HEADING.length
  for (const { job } of capture.outcomes) {
    let publicJob
    try {
      publicJob = view(job, invocation, { now: job.updatedAt })
    } catch {
      return []
    }
    const row = `${legacyJobRow(publicJob)}\n`
    const start = expected.indexOf(row, searchFrom)
    if (start === -1 || start >= acknowledgement) return []
    locations.push(start)
    searchFrom = start + row.length
  }

  const presented = []
  let previousEnd = -1
  for (const [index, outcome] of capture.outcomes.entries()) {
    const end = locations[index + 1] ?? acknowledgement
    const block = expected.slice(locations[index], end)
    const actualStart = contextText.indexOf(block)
    if (block && actualStart !== -1) {
      if (actualStart < previousEnd) return []
      previousEnd = actualStart + block.length
      const presentedBlock = index === capture.outcomes.length - 1 ? block + JOB_BOARD_ACK : block
      if (contextText.startsWith(presentedBlock, actualStart)) {
        presented.push({ jobId: outcome.job.id, fingerprint: outcome.fingerprint })
      }
    }
  }
  return presented
}

export function buildTuiState(board) {
  const now = board.now()
  const jobs = board.list().map((job) => ({
    alias: job.alias,
    agent: job.agent,
    description: job.description,
    state: toLegacyExecutionState(job),
    elapsed: Math.max(0, (job.terminalAt ?? now) - job.launchedAt),
  }))

  return {
    version: 1,
    updatedAt: now,
    running: jobs.filter((job) => job.state === "running").length,
    completed: jobs.filter((job) => job.state === "completed" || job.state === "reconciled").length,
    error: jobs.filter((job) => job.state === "error").length,
    jobs,
  }
}
