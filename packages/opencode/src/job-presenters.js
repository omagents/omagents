import {
  buildCapturedJobBoardContext,
  buildJobBoardContext,
  buildParallelStatus,
  JOB_BOARD_ACK,
  JOB_BOARD_PENDING_HEADING,
} from "../../core/src/index.js"

export function toLegacyExecutionState(job) {
  if (job.notificationState === "acknowledged") return "reconciled"
  if (job.executionState === "failed") return "error"
  return job.executionState
}

function serializeDiagnostic(diagnostic) {
  return {
    code: diagnostic.code,
    message: diagnostic.message,
    ...(diagnostic.operation ? { operation: diagnostic.operation } : {}),
    ...(diagnostic.phase ? { phase: diagnostic.phase } : {}),
    ...(diagnostic.backupPath ? { backupPath: diagnostic.backupPath } : {}),
    ...(diagnostic.occurrences !== undefined ? { occurrences: diagnostic.occurrences } : {}),
    ...(diagnostic.lastAt !== undefined ? { lastAt: diagnostic.lastAt } : {}),
  }
}

export function buildLegacyParallelStatus(board, sessionId, candidateDiagnostics = []) {
  const scope = sessionId || undefined
  const status = buildParallelStatus(board, scope)
  const tasks = status.tasks.map((job) => ({
    ...job,
    task_id: job.hostTaskId,
    state: toLegacyExecutionState(job),
    elapsed_s: job.elapsedSeconds,
    result: job.resultSummary?.slice(0, 200),
  }))

  return {
    ...status,
    running: tasks.filter((job) => job.state === "running").length,
    completed: tasks.filter((job) => job.state === "completed" || job.state === "reconciled")
      .length,
    error: tasks.filter((job) => job.state === "error").length,
    tasks,
    diagnostics: [...board.diagnostics, ...candidateDiagnostics].map(serializeDiagnostic),
  }
}

function legacyJobRow(job) {
  return `- ${job.alias} / ${job.hostTaskId} / ${job.agent} / ${toLegacyExecutionState(job)}`
}

function replaceCoreRows(context, jobs) {
  for (const job of jobs) {
    const coreLine = `- ${job.alias} / ${job.id} / ${job.agent} / ${job.executionState}`
    context = context.replace(coreLine, legacyJobRow(job))
  }
  return context
}

function buildCapturedOpenCodeJobBoardContext(capture) {
  return replaceCoreRows(buildCapturedJobBoardContext(capture), [
    ...capture.active,
    ...capture.outcomes.map(({ job }) => job),
  ])
}

export function buildOpenCodeJobBoardContext(board, parentSessionId, capture) {
  if (capture !== undefined) return buildCapturedOpenCodeJobBoardContext(capture)
  return replaceCoreRows(
    buildJobBoardContext(board, parentSessionId),
    board.list({ parentSessionId })
  )
}

function hasTerminalBoardAcknowledgement(contextText) {
  const text = contextText.trimEnd()
  const ownedPartEnd = `${JOB_BOARD_ACK}\n<!-- omagents-job-board-end -->`
  return text.endsWith(JOB_BOARD_ACK) || text.endsWith(ownedPartEnd)
}

export function matchOpenCodePresentedOutcomes(capture, contextText) {
  if (capture.outcomes.length === 0 || !hasTerminalBoardAcknowledgement(contextText)) return []

  const expected = buildCapturedOpenCodeJobBoardContext(capture)
  const pendingHeading = expected.indexOf(JOB_BOARD_PENDING_HEADING)
  if (pendingHeading === -1 || !expected.endsWith(JOB_BOARD_ACK)) return []

  const acknowledgement = expected.length - JOB_BOARD_ACK.length
  const locations = []
  let searchFrom = pendingHeading + JOB_BOARD_PENDING_HEADING.length
  for (const { job } of capture.outcomes) {
    const row = `${legacyJobRow(job)}\n`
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
