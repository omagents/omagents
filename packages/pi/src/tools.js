import { Type } from "typebox"

import { waitForJobs } from "./wait.js"

const SUBAGENT_PARAMETERS = Type.Object({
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

const CANCEL_PARAMETERS = Type.Object({
  jobId: Type.String({ description: "Job Board ID or alias." }),
})

const WAIT_PARAMETERS = Type.Object({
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

function invocationFor(core, board, parentSessionId) {
  const profileId = board?.board?.profileId ?? board?.profileId
  if (!parentSessionId || !profileId || typeof core?.createInvocationContext !== "function") {
    return undefined
  }
  return core.createInvocationContext({
    principal: {
      host: "pi",
      profileId,
      sessionId: parentSessionId,
      kind: "local",
    },
    scope: { host: "pi", profileId, parentSessionId },
  })
}

function toPublic(core, job, invocation) {
  // The shared Core projection boundary: authorization and the single public DTO
  // shape happen in one place, and an invisible record stays invisible.
  const project = typeof core?.view === "function" ? core.view : core?.toPublicJobDto
  if (!job || !invocation || typeof project !== "function") return undefined
  try {
    return project(job, invocation, { now: Date.now() })
  } catch {
    return undefined
  }
}

function sessionIdFrom(ctx, fallback) {
  try {
    return ctx?.sessionManager?.getSessionId?.() ?? fallback
  } catch {
    return fallback
  }
}

/**
 * A Board that cannot be opened (most importantly a newer, unsupported durable
 * snapshot) refuses every Board operation instead of presenting an empty Board
 * as if nothing were there.
 */
function sanitizeHostError(core, error) {
  const message = error?.message ?? String(error ?? "")
  return typeof core?.sanitizePublicText === "function"
    ? core.sanitizePublicText(message)
    : "the Job Board reported an internal failure"
}

function boardUnavailableResult(core, error) {
  return textResult(
    `Job Board unavailable: ${sanitizeHostError(core, error) ?? "the Job Board could not be opened"}`,
    {
      ...(error?.code === undefined ? {} : { code: error.code }),
      ...(error?.version === undefined ? {} : { version: error.version }),
      ...(error?.capabilities === undefined ? {} : { capabilities: error.capabilities }),
    },
    true
  )
}

function cancellationText(job) {
  if (job.executionState === "cancelling") {
    return `Job ${job.alias} (${job.id}) is \`cancelling\`. It becomes \`cancelled\` only after the child process exits.`
  }
  if (job.executionState === "running") {
    return `Job ${job.alias} (${job.id}) is still \`running\`: this host cannot prove a safe cancellation path, so no signal was sent.`
  }
  return `Job ${job.alias} (${job.id}) is \`${job.executionState}\`. It already finished; no cancellation signal was sent.`
}

/**
 * Register the background execution tools. Pi gives every `subagent` call its
 * own child process and returns the Job Board ID immediately, so independent
 * lanes can run concurrently from one assistant message.
 */
export function registerPiTools(pi, { core, ensureBoard, getSessionId, waitTimers, diagnostics }) {
  if (typeof pi?.registerTool !== "function") return []

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description:
      "Start a real background Pi child session and return its Job Board ID immediately. Multiple `subagent` calls in one message run concurrently, so launch every useful, ready independent lane together. Completion, failure, and cancellation arrive as Job Board outcomes, never as inline output. Continue independent work. For a join, call `wait_for_jobs`. In TUI you may end the turn and let wake-on-idle deliver completion; otherwise call `wait_for_jobs` before ending the turn. Never use sleep to poll.",
    parameters: SUBAGENT_PARAMETERS,
    async execute(toolCallId, params = {}, signal, onUpdate, ctx) {
      let board
      try {
        board = await ensureBoard()
      } catch (failure) {
        return boardUnavailableResult(core, failure)
      }
      const parentSessionId = sessionIdFrom(ctx, getSessionId())
      if (!parentSessionId) {
        return textResult("Cannot start a subagent before the Pi session is initialized.", {}, true)
      }

      const job = await board.launch({
        parentSessionId,
        description: params.description,
        prompt: params.prompt,
        cwd: params.cwd ?? ctx?.cwd,
        model: ctx?.model,
        thinking: ctx?.thinkingLevel,
      })

      const inlineOnly =
        board.durable === false
          ? " This session is in-memory only: results are bounded previews, no shared artifacts are written, and jobs are not persisted across hosts."
          : ""
      return textResult(
        `Started background subagent ${job.alias} (${job.id}). It runs in its own Pi process. Continue independent work. For a join, call \`wait_for_jobs\`. In TUI you may end the turn and let wake-on-idle deliver completion; otherwise call \`wait_for_jobs\` before ending the turn. Never use \`sleep\` to poll. Check \`parallel_status\` before relying on its result.${inlineOnly}`,
        {
          jobId: job.id,
          alias: job.alias,
          executionState: job.executionState,
          persistence: board.persistence,
          replay: "never",
        }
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
      let board
      try {
        board = await ensureBoard()
      } catch (failure) {
        const result = boardUnavailableResult(core, failure)
        const health = diagnostics?.health?.() ?? {}
        result.details.health = health
        if (Object.keys(health).length > 0) {
          result.content[0].text += `\n\nCapability health:\n${JSON.stringify(health, null, 2)}`
        }
        return result
      }
      const parentSessionId = sessionIdFrom(ctx, getSessionId())
      const invocation = invocationFor(core, board, parentSessionId)
      if (!invocation || typeof core.buildScopedJobStatus !== "function") {
        return textResult(
          "Error: parallel_status requires a real session-scoped invocation.",
          {},
          true
        )
      }
      const status = core.buildScopedJobStatus(board.board, invocation, {
        now: board.board.now(),
      })
      // Runtime capability evidence travels with the authoritative read so a
      // caller can see what this host can actually prove right now, and the
      // Board's own persistence mode travels with it so "are these jobs saved?"
      // never needs a second lookup.
      const persistence = {
        mode: board.persistence,
        owner: board.owner ?? null,
        ...(board.persistence === "isolated"
          ? {
              reason:
                typeof core.sanitizePublicText === "function"
                  ? core.sanitizePublicText(
                      board.lockError?.message ??
                        "the profile Board Service is unavailable or not admitting mutations"
                    )
                  : "the profile Board Service is unavailable or not admitting mutations",
            }
          : {}),
      }
      const health = diagnostics?.health?.() ?? {}
      return textResult(
        JSON.stringify(
          { ...status, capabilities: board.capabilities ?? null, persistence, health },
          null,
          2
        ),
        { ...status, persistence, health }
      )
    },
  })

  pi.registerTool({
    name: "cancel_task",
    label: "Cancel task",
    description:
      "Request cancellation of a background job by Job Board ID or alias. Cancellation enters `cancelling`; only the child exit confirms `cancelled`. Repeated calls never send a second signal.",
    parameters: CANCEL_PARAMETERS,
    async execute(toolCallId, params = {}, signal, onUpdate, ctx) {
      let board
      try {
        board = await ensureBoard()
      } catch (failure) {
        return boardUnavailableResult(core, failure)
      }
      const parentSessionId = sessionIdFrom(ctx, getSessionId())
      const invocation = invocationFor(core, board, parentSessionId)
      const candidate = board.board.get(params.jobId)
      const before = toPublic(core, candidate, invocation)
      if (!candidate || !before) {
        // Authorization happens before the side effect; unknown and invisible
        // identities return the same error.
        return textResult(`Unknown job: ${params.jobId}`, { jobId: params.jobId }, true)
      }
      const job = await board.cancel(params.jobId)
      // Post-side-effect authorization must fail closed; a revoked response is
      // never replaced with the pre-cancellation snapshot.
      const projected = toPublic(core, job, invocation)
      if (!job || !projected) {
        return textResult(`Unknown job: ${params.jobId}`, { jobId: params.jobId }, true)
      }

      return textResult(cancellationText(projected), {
        jobId: projected.id,
        alias: projected.alias,
        executionState: projected.executionState,
      })
    },
  })

  pi.registerTool({
    name: "read_artifact",
    label: "Read artifact",
    description:
      "Read one authorized result artifact by opaque ID. Every call re-checks the job scope, offsets are byte-based, and a single read returns at most 65536 bytes. Results that do not exist or are outside your scope return the same not-found error.",
    parameters: Type.Object({
      artifactId: Type.String({ description: "Opaque ArtifactRef id from parallel_status." }),
      offsetBytes: Type.Optional(
        Type.Number({ description: "Non-negative byte offset. Defaults to 0." })
      ),
      maxBytes: Type.Optional(
        Type.Number({ description: "Maximum bytes to read (1-65536). Defaults to 65536." })
      ),
    }),
    async execute(toolCallId, params = {}, signal, onUpdate, ctx) {
      let board
      try {
        board = await ensureBoard()
      } catch (failure) {
        return boardUnavailableResult(core, failure)
      }
      const parentSessionId = sessionIdFrom(ctx, getSessionId())
      const invocation = invocationFor(core, board, parentSessionId)
      if (!invocation || !board.artifacts) {
        return textResult("Artifact reads are unavailable for this runtime.", {}, true)
      }
      try {
        const read = await board.artifacts.readArtifact(
          {
            artifactId: params.artifactId,
            offsetBytes: params.offsetBytes ?? 0,
            maxBytes: params.maxBytes ?? 65536,
          },
          invocation
        )
        return textResult(read.bytes.toString("utf8"), {
          artifact: read.artifact,
          offsetBytes: read.offsetBytes,
          nextOffsetBytes: read.nextOffsetBytes,
          eof: read.eof,
          complete: read.complete,
          encoding: "utf-8",
        })
      } catch (error) {
        return textResult(
          `Artifact read failed: ${sanitizeHostError(core, error)}`,
          { code: error.code },
          true
        )
      }
    },
  })

  pi.registerTool({
    name: "wait_for_jobs",
    label: "Wait for jobs",
    description:
      "Wait until selected background jobs reach terminal state, with live status while blocked. Use this for an explicit join after launching every independent lane, instead of sleep polling. In TUI you may end the turn and let wake-on-idle deliver completion; otherwise call `wait_for_jobs` before ending the turn. Aborting stops only the wait; children continue.",
    parameters: WAIT_PARAMETERS,
    async execute(toolCallId, params = {}, signal, onUpdate, ctx) {
      let board
      try {
        board = await ensureBoard()
      } catch (failure) {
        return boardUnavailableResult(core, failure)
      }
      const parentSessionId = sessionIdFrom(ctx, getSessionId())
      if (!parentSessionId) {
        return textResult("Cannot wait for jobs before the Pi session is initialized.", {}, true)
      }

      try {
        const invocation = invocationFor(core, board, parentSessionId)
        const result = await waitForJobs({
          core,
          board,
          parentSessionId,
          invocation,
          jobIds: params.jobIds,
          timeoutMs: params.timeoutMs,
          signal,
          onUpdate,
          timers: waitTimers,
        })
        return textResult(result.text, result.details)
      } catch (error) {
        return textResult(
          sanitizeHostError(core, error),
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

  return ["subagent", "parallel_status", "cancel_task", "read_artifact", "wait_for_jobs"]
}
