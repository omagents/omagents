export const GOAL_COMPLETE_MARKER = "<!-- OMAGENTS_GOAL_COMPLETE -->"
export const GOAL_CANCELLED_MARKER = "<!-- OMAGENTS_GOAL_CANCELLED -->"
export const GOAL_BLOCKED_MARKER = "<!-- OMAGENTS_GOAL_BLOCKED -->"

const DEFAULT_MAX_CONTINUATIONS = 64

function textContent(message) {
  const content = message?.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter((part) => part?.type === "text" || typeof part === "string")
    .map((part) => (typeof part === "string" ? part : part.text))
    .join("\n")
}

function lastAssistant(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "assistant") return messages[index]
  }
  return undefined
}

function goalDirective(text) {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  const markers = lines.filter((line) =>
    [GOAL_COMPLETE_MARKER, GOAL_CANCELLED_MARKER, GOAL_BLOCKED_MARKER].includes(line)
  )
  if (markers.length > 1) return { kind: "conflict" }
  if (markers.length === 1 && lines.at(-1) === markers[0]) {
    return { kind: "directive", marker: markers[0] }
  }
  return { kind: "none" }
}

function goalInstructions(task) {
  return `You are pursuing an explicit unattended goal: ${task}

Work autonomously until the goal is fully complete and verified. Use subagents for every coherent task that benefits from delegation: independent problem domains, codebase exploration, research, implementation, and review. Sequential dependencies do not prohibit delegation: delegate those tasks serially and hand forward only the required artifacts and evidence. Keep inline only trivial bounded actions, unresolved shared interfaces, and integration decisions that genuinely require the parent context.

Do not end with a progress summary while work remains. Context pressure is not completion: compact and resume, or hand off to a fresh subagent. When the goal is actually complete and all required checks pass, include ${GOAL_COMPLETE_MARKER} in your response. If the user explicitly cancels this goal, include ${GOAL_CANCELLED_MARKER}. If and only if a user decision or external approval is genuinely required, explain the exact blocker and include ${GOAL_BLOCKED_MARKER}. Never use these markers early.`
}

function continuationInstructions(goal) {
  return `The explicit goal remains active: ${goal.task}

Audit the current repository, ledger, and verification evidence against that goal, then continue with the next unfinished step instead of stopping at a progress summary. Use subagents for every coherent task that benefits from delegation, including serial tasks that need fresh context. Do not repeat completed work. Context pressure is not completion: compact and resume, or delegate to a fresh subagent.

Continuation ${goal.continuations} of ${goal.maxContinuations}. When the goal is actually complete and all required checks pass, include ${GOAL_COMPLETE_MARKER}. If the user explicitly cancels this goal, include ${GOAL_CANCELLED_MARKER}. If and only if a user decision or external approval is genuinely required, explain the exact blocker and include ${GOAL_BLOCKED_MARKER}. Never use these markers early.`
}

function statusText(state) {
  if (!state) return "No active goal. Usage: /goal <task> | /goal status | /goal cancel"
  const suffix = ` (${state.continuations} continuations)`
  if (state.status === "active") return `Goal active: ${state.task}${suffix}`
  return `Goal ${state.status}: ${state.task}${suffix}${state.reason ? ` · ${state.reason}` : ""}`
}

/**
 * A session-local, explicitly armed unattended-goal controller. It never infers
 * a goal from prose, never inherits one into a child/session replacement, and
 * requests continuation only at Pi's actionable pre-settlement boundary.
 */
export function createPiGoal({
  pi,
  currentSessionId,
  notify = () => {},
  hasActiveJobs = () => false,
  maxContinuations = DEFAULT_MAX_CONTINUATIONS,
} = {}) {
  const budget = Number.isFinite(maxContinuations)
    ? Math.max(0, Math.floor(maxContinuations))
    : DEFAULT_MAX_CONTINUATIONS
  let state
  let sequence = 0

  function tell(ctx, text, level) {
    try {
      notify(ctx, text, level)
    } catch {
      // UI notification failures never change goal execution.
    }
  }

  function jobsActive(parentSessionId) {
    try {
      return hasActiveJobs(parentSessionId) === true
    } catch {
      return false
    }
  }

  function pause(ctx, reason) {
    if (!state || state.status !== "active") return
    state.status = "paused"
    state.reason = reason
    tell(
      ctx,
      `Goal paused: ${reason}. Inspect /goal status before deciding how to continue.`,
      "warning"
    )
  }

  return {
    snapshot() {
      return state ? { ...state, maxContinuations: budget } : undefined
    },

    sessionStart() {
      state = undefined
    },

    shutdown() {
      state = undefined
    },

    agentSettled(event, _ctx) {
      // Pi skips agent_before_settle for aborted runs, so reconcile aborts at
      // the notification boundary instead of synthesizing a pre-settle abort.
      if (["starting", "active"].includes(state?.status) && event?.aborted) {
        state.status = "cancelled"
        state.reason = "aborted"
      }
    },

    async command(args, ctx) {
      const input = String(args ?? "").trim()
      if (!input || input === "status") return { message: statusText(state), level: "info" }
      if (input === "cancel") {
        if (!state || !["starting", "active"].includes(state.status)) {
          return { message: "No active goal to cancel.", level: "info" }
        }
        state.status = "cancelled"
        state.reason = "user-cancel"
        return { message: `Goal cancelled: ${state.task}`, level: "info" }
      }
      if (["starting", "active"].includes(state?.status)) {
        return {
          message: "A goal is already active. Use /goal status or /goal cancel first.",
          level: "warning",
        }
      }
      const parentSessionId = currentSessionId(ctx)
      if (!parentSessionId) {
        return { message: "Start a Pi session before starting a goal.", level: "warning" }
      }
      sequence += 1
      state = {
        id: `goal-${sequence}`,
        parentSessionId,
        task: input,
        status: "starting",
        reason: undefined,
        continuations: 0,
        maxContinuations: budget,
        lastSignature: undefined,
      }
      try {
        await pi.sendMessage(
          {
            customType: "omagents-goal",
            content: goalInstructions(input),
            display: true,
            details: { goalId: state.id, task: input },
          },
          { deliverAs: "steer", triggerTurn: true }
        )
      } catch (error) {
        state = undefined
        return { message: `Unable to start goal: ${error.message}`, level: "warning" }
      }
      return { message: `Goal queued: ${input}`, level: "info" }
    },

    context(event, _ctx) {
      if (state?.status !== "starting") return
      for (const message of event.messages ?? []) {
        if (message?.customType === "omagents-goal" && message.details?.goalId === state.id) {
          state.status = "active"
          return
        }
      }
    },

    beforeAgentStart(event, _ctx) {
      if (
        state?.status === "starting" &&
        event?.messageType === "custom" &&
        event.message?.customType === "omagents-goal" &&
        event.message.details?.goalId === state.id
      ) {
        state.status = "active"
      }
    },

    beforeSettle(event, ctx) {
      if (!state || state.status !== "active") return undefined
      if (currentSessionId(ctx) !== state.parentSessionId) {
        state = undefined
        return undefined
      }

      if (event.outcome === "aborted") {
        state.status = "cancelled"
        state.reason = "aborted"
        return undefined
      }
      if (event.outcome !== "completed") {
        pause(ctx, `outcome-${event.outcome ?? "unknown"}`)
        return undefined
      }

      const assistant = lastAssistant(event.context?.llmMessages ?? [])
      const text = textContent(assistant)
      const directive = goalDirective(text)
      if (directive.kind === "conflict") {
        pause(ctx, "conflicting-directives")
        return undefined
      }
      if (directive.marker === GOAL_COMPLETE_MARKER) {
        state.status = "completed"
        tell(ctx, `Goal completed: ${state.task}`, "info")
        return undefined
      }
      if (directive.marker === GOAL_CANCELLED_MARKER) {
        state.status = "cancelled"
        state.reason = "model-cancel"
        return undefined
      }
      if (directive.marker === GOAL_BLOCKED_MARKER) {
        state.status = "blocked"
        state.reason = "user-decision-required"
        tell(ctx, "Goal is blocked pending a user decision or external approval.", "warning")
        return undefined
      }

      if (jobsActive(state.parentSessionId)) {
        if (ctx?.mode === "tui") {
          // Let the ordinary Board wake path run. Waiting for a lane is not a
          // goal continuation and consumes neither budget nor no-progress proof.
          state.waiting = true
          return undefined
        }
        if (state.continuations >= budget) {
          pause(ctx, "continuation-budget")
          return undefined
        }
        state.continuations += 1
        return {
          entries: [
            ...(event.entries ?? []),
            {
              type: "custom_message",
              customType: "omagents-goal-continuation",
              content:
                `The goal is waiting on background lanes. Call wait_for_jobs for all required lane IDs. ` +
                "Do not launch duplicate work and do not stop at a waiting summary. " +
                continuationInstructions(state),
              display: false,
              details: { goalId: state.id, continuation: state.continuations },
            },
          ],
          continue: true,
        }
      }
      state.waiting = false

      const signature = text.replace(/\s+/g, " ").trim()
      const repeated = state.lastSignature !== undefined && signature === state.lastSignature
      state.lastSignature = signature
      if (repeated) {
        pause(ctx, "no-progress")
        return undefined
      }
      if (state.continuations >= budget) {
        pause(ctx, "continuation-budget")
        return undefined
      }

      state.continuations += 1
      return {
        entries: [
          ...(event.entries ?? []),
          {
            type: "custom_message",
            customType: "omagents-goal-continuation",
            content: continuationInstructions(state),
            display: false,
            details: { goalId: state.id, continuation: state.continuations },
          },
        ],
        continue: true,
      }
    },
  }
}
