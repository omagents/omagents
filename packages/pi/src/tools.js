import { Type } from "typebox"

import { waitForJobs } from "./wait.js"

export const SUBAGENT_PARAMETERS = Type.Object({
  description: Type.String({
    description: "Short label for the background lane, shown on the Job Board.",
  }),
  prompt: Type.String({
    description:
      "Complete, self-contained instructions. The child starts with fresh context, so include every path, requirement, and expected output.",
  }),
  cwd: Type.Optional(
    Type.String({
      description: "Optional working directory. Defaults to the caller's working directory.",
    })
  ),
})

export const CANCEL_PARAMETERS = Type.Object({
  jobId: Type.String({ description: "Job Board ID or alias." }),
})

export const WAIT_PARAMETERS = Type.Object({
  jobIds: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Job Board IDs or aliases to wait for. Defaults to every running or cancelling job in this session.",
    })
  ),
  timeoutMs: Type.Optional(
    Type.Number({
      description:
        "Maximum wait in milliseconds. Defaults to 120000 and is clamped to 1000-900000.",
    })
  ),
})

function textResult(text, details = {}, isError = false) {
  return { content: [{ type: "text", text }], details, isError }
}

function sessionIdFrom(ctx, fallback) {
  try {
    return ctx?.sessionManager?.getSessionId?.() ?? fallback
  } catch {
    return fallback
  }
}

function cancellationText(job) {
  if (job.executionState === "cancelling") {
    return `Job ${job.alias} (${job.id}) is \`cancelling\`. It becomes \`cancelled\` only after the child process exits.`
  }
  return `Job ${job.alias} (${job.id}) is \`${job.executionState}\`. It already finished; no cancellation signal was sent.`
}

/**
 * Register the background execution tools. Pi gives every `subagent` call its
 * own child process and returns the Job Board ID immediately, so independent
 * lanes can run concurrently from one assistant message.
 */
export function registerPiTools(pi, { core, ensureBoard, getSessionId, waitTimers }) {
  if (typeof pi?.registerTool !== "function") return []

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description:
      "Start a real background Pi child session and return its Job Board ID immediately. Completion, failure, and cancellation arrive as Job Board outcomes, never as inline output. Continue independent work. For a join, call `wait_for_jobs`. In TUI you may end the turn and let wake-on-idle deliver completion; otherwise call `wait_for_jobs` before ending the turn. Never use sleep to poll.",
    parameters: SUBAGENT_PARAMETERS,
    async execute(toolCallId, params = {}, signal, onUpdate, ctx) {
      const board = await ensureBoard()
      const parentSessionId = sessionIdFrom(ctx, getSessionId())
      if (!parentSessionId) {
        return textResult("Cannot start a subagent before the Pi session is initialized.", {}, true)
      }

      const job = board.launch({
        parentSessionId,
        description: params.description,
        prompt: params.prompt,
        cwd: params.cwd ?? ctx?.cwd,
        model: ctx?.model,
        thinking: ctx?.thinkingLevel,
      })

      return textResult(
        `Started background subagent ${job.alias} (${job.id}). It runs in its own Pi process. Continue independent work. For a join, call \`wait_for_jobs\`. In TUI you may end the turn and let wake-on-idle deliver completion; otherwise call \`wait_for_jobs\` before ending the turn. Never use \`sleep\` to poll. Check \`parallel_status\` before relying on its result.`,
        { jobId: job.id, alias: job.alias, executionState: job.executionState }
      )
    },
  })

  pi.registerTool({
    name: "parallel_status",
    label: "Parallel status",
    description:
      "Read the canonical Job Board for this session: every retained job, execution state, notification state, elapsed time, and result summary. This is the authoritative read.",
    parameters: Type.Object({}),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const board = await ensureBoard()
      const parentSessionId = sessionIdFrom(ctx, getSessionId())
      const status = core.buildParallelStatus(board.board, { parentSessionId })
      return textResult(JSON.stringify(status, null, 2), status)
    },
  })

  pi.registerTool({
    name: "cancel_task",
    label: "Cancel task",
    description:
      "Request cancellation of a background job by Job Board ID or alias. Cancellation enters `cancelling`; only the child exit confirms `cancelled`. Repeated calls never send a second signal.",
    parameters: CANCEL_PARAMETERS,
    async execute(toolCallId, params = {}, signal, onUpdate, ctx) {
      const board = await ensureBoard()
      const job = board.cancel(params.jobId)
      if (!job) return textResult(`Unknown job: ${params.jobId}`, { jobId: params.jobId }, true)

      return textResult(cancellationText(job), {
        jobId: job.id,
        alias: job.alias,
        executionState: job.executionState,
      })
    },
  })

  pi.registerTool({
    name: "wait_for_jobs",
    label: "Wait for jobs",
    description:
      "Wait until selected background jobs reach terminal state, with live status while blocked. Use this for an explicit join instead of sleep polling. In TUI you may end the turn and let wake-on-idle deliver completion; otherwise call `wait_for_jobs` before ending the turn. Aborting stops only the wait; children continue.",
    parameters: WAIT_PARAMETERS,
    async execute(toolCallId, params = {}, signal, onUpdate, ctx) {
      const board = await ensureBoard()
      const parentSessionId = sessionIdFrom(ctx, getSessionId())
      if (!parentSessionId) {
        return textResult("Cannot wait for jobs before the Pi session is initialized.", {}, true)
      }

      try {
        const result = await waitForJobs({
          core,
          board,
          parentSessionId,
          jobIds: params.jobIds,
          timeoutMs: params.timeoutMs,
          signal,
          onUpdate,
          timers: waitTimers,
        })
        return textResult(result.text, result.details)
      } catch (error) {
        return textResult(
          error.message,
          {
            reason: "invalid-jobs",
            persistence: board.persistence,
            jobs: [],
            stillRunning: [],
            pendingOutcomes: [],
          },
          true
        )
      }
    },
  })

  return ["subagent", "parallel_status", "cancel_task", "wait_for_jobs"]
}
