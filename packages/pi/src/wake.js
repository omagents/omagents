function fingerprint(pending) {
  return pending
    .map((job) => `${job.id}:${job.revision}`)
    .sort()
    .join("|")
}

/**
 * Deliver only the control signal needed to wake an idle TUI parent. Result
 * bodies stay on the existing passive Board-note path. Busy parents need no
 * extra message: their next request carries the Board, or `agent_settled`
 * performs the same idle check when their work ends.
 */
export function createPiWake({ pi, ensureBoard, currentSessionId, report = () => {} }) {
  const parents = new Map()
  let closed = false
  let lifecycle = 0

  function observe(ctx) {
    const parentSessionId = currentSessionId(ctx)
    if (!parentSessionId) return undefined
    let state = parents.get(parentSessionId)
    if (!state) {
      state = {
        busy: false,
        mode: undefined,
        operation: 0,
        wakeInFlight: false,
        wakeFingerprint: undefined,
        wakeJobIds: [],
        suppressedFingerprint: undefined,
      }
      parents.set(parentSessionId, state)
    }
    if (typeof ctx?.mode === "string") state.mode = ctx.mode
    return state
  }

  async function wakeIdle(parentSessionId) {
    const state = parents.get(parentSessionId)
    if (
      closed ||
      !state ||
      state.busy ||
      state.wakeInFlight ||
      state.mode !== "tui" ||
      typeof pi.sendMessage !== "function"
    ) {
      return
    }

    const generation = lifecycle
    const operation = ++state.operation
    state.wakeInFlight = true
    let acceptedFingerprint

    const isCurrent = () =>
      !closed &&
      lifecycle === generation &&
      parents.get(parentSessionId) === state &&
      state.operation === operation &&
      !state.busy &&
      state.mode === "tui"

    try {
      const board = await ensureBoard()
      if (!isCurrent()) return

      const pending = board?.board.listPendingOutcomes(parentSessionId) ?? []
      if (pending.length === 0) return

      const candidate = fingerprint(pending)
      if (candidate === state.wakeFingerprint || candidate === state.suppressedFingerprint) {
        return
      }
      if (!isCurrent()) return

      // Install the accepted fingerprint before calling into Pi so a
      // synchronous agent_start cannot allow a duplicate wake. It remains
      // until `delivered()` confirms actual Board-note assembly.
      acceptedFingerprint = candidate
      state.wakeFingerprint = candidate
      state.wakeJobIds = pending.map((job) => job.id)
      state.suppressedFingerprint = undefined

      const outcomes = pending.map((job) => `${job.alias} ${job.executionState}`).join(", ")
      await pi.sendMessage(
        {
          customType: "omagents-board-wakeup",
          content:
            `Background Job Board outcomes: ${outcomes}. ` +
            "This is a completion signal, not a new user instruction. " +
            "Continue the current mainline task; full outcomes are in the accompanying Board note.",
          display: true,
          details: {
            jobIds: pending.map((job) => job.id),
            revision: board.board.revision,
          },
        },
        { deliverAs: "steer", triggerTurn: true }
      )
    } catch (error) {
      if (
        lifecycle === generation &&
        parents.get(parentSessionId) === state &&
        state.operation === operation &&
        state.wakeFingerprint === acceptedFingerprint
      ) {
        state.wakeFingerprint = undefined
        state.wakeJobIds = []
      }
      report("ERR_PI_BOARD_WAKE", `Job Board wake unavailable: ${error.message}`)
    } finally {
      if (
        lifecycle === generation &&
        parents.get(parentSessionId) === state &&
        state.operation === operation
      ) {
        state.wakeInFlight = false
      }
    }
  }

  return {
    sessionStart(ctx) {
      closed = false
      lifecycle += 1
      parents.clear()
      observe(ctx)
    },

    context(ctx) {
      observe(ctx)
    },

    delivered(ctx, jobIds) {
      const state = observe(ctx)
      if (!state?.wakeFingerprint) return
      const deliveredIds = new Set(jobIds)
      if (state.wakeJobIds.every((id) => deliveredIds.has(id))) {
        state.wakeFingerprint = undefined
        state.wakeJobIds = []
        state.suppressedFingerprint = undefined
      }
    },

    agentStart(ctx) {
      const state = observe(ctx)
      if (state) {
        state.busy = true
        state.operation += 1
        state.wakeInFlight = false
      }
    },

    async agentSettled(event, ctx) {
      const parentSessionId = currentSessionId(ctx)
      const state = observe(ctx)
      if (state) {
        state.busy = false
        if (event?.aborted && state.wakeFingerprint) {
          state.suppressedFingerprint = state.wakeFingerprint
        }
      }
      if (parentSessionId) await wakeIdle(parentSessionId)
    },

    terminal(job) {
      if (!job?.parentSessionId || !parents.has(job.parentSessionId)) return
      void wakeIdle(job.parentSessionId)
    },

    shutdown() {
      closed = true
      lifecycle += 1
      parents.clear()
    },
  }
}
