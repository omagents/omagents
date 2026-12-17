import { randomUUID } from "node:crypto"
import path from "node:path"

export const HOST_RESTARTED = "HOST_RESTARTED"

const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"])

function restartError() {
  return {
    code: HOST_RESTARTED,
    message: "HOST_RESTARTED: the Pi process ended before this job settled",
  }
}

function formatError(error) {
  if (error === undefined) return undefined
  return typeof error === "string" ? error : JSON.stringify(error)
}

/**
 * Open the durable Pi Job Board and adapt a child runner to Core's lifecycle.
 *
 * `runner.start` is asynchronous in the real adapter: this call only records the
 * job, so the model receives the Board ID immediately. Completion, failure, and
 * cancellation always come from the child outcome, never from inactivity.
 * Pi has no acknowledgement boundary, so this adapter only ever marks an
 * outcome `injected` and never `acknowledged`.
 */
export async function createPiBoard({
  core,
  configDir,
  runner,
  clock,
  idGenerator = randomUUID,
} = {}) {
  if (!configDir) throw new TypeError("createPiBoard requires configDir")
  if (!runner?.start) throw new TypeError("createPiBoard requires a runner")
  if (!core?.JobBoard || !core?.JsonJobStore) throw new TypeError("createPiBoard requires core")

  const store = new core.JsonJobStore({
    filePath: path.join(configDir, "omagents", "job-board.json"),
    clock,
  })
  const board = await core.JobBoard.open({ store, clock, idGenerator })
  const handles = new Map()
  let disposed
  let closed = false

  // A previous Pi process cannot still be executing its children. Reconcile its
  // unfinished jobs to `interrupted`; never infer success or reattach.
  for (const job of board.list()) {
    if (job.executionState !== "running" && job.executionState !== "cancelling") continue
    board.markTerminal(job.id, { state: "interrupted", error: restartError() })
  }

  function settle(jobId, event) {
    if (closed) return
    const job = board.get(jobId)
    if (!job || TERMINAL.has(job.executionState)) return
    const state = job.executionState === "cancelling" ? "cancelled" : event.state
    board.markTerminal(jobId, {
      state,
      ...(event.resultSummary === undefined ? {} : { resultSummary: event.resultSummary }),
      ...(event.error === undefined ? {} : { error: event.error }),
    })
    handles.delete(jobId)
  }

  function launch({ parentSessionId, description, prompt, cwd, model, thinking, onEvent }) {
    const job = board.registerLaunch({
      host: "pi",
      hostTaskId: idGenerator(),
      parentSessionId,
      agent: "pi",
      description,
    })
    const handle =
      runner.start({
        description,
        prompt,
        cwd,
        model,
        thinking,
        onEvent,
        onExit: (event) => settle(job.id, event),
      }) ?? {}
    handles.set(job.id, handle)
    return job
  }

  function cancel(idOrAlias) {
    const before = board.get(idOrAlias)
    const wasRunning = before?.executionState === "running"
    const job = board.requestCancellation(idOrAlias)
    if (!job) return job
    if (wasRunning && job.executionState === "cancelling") {
      handles.get(job.id)?.cancel?.()
    }
    return board.get(job.id)
  }

  function markInjected(ids) {
    board.markInjected(ids)
  }

  /**
   * One complete provider-visible block for active work and newly terminal
   * outcomes. Only `pending` outcomes are delivered; the caller marks their IDs
   * injected right after the returned block is placed in the request. Pi has no
   * acknowledgement boundary, so injected outcomes are never re-delivered or
   * promoted to `acknowledged`.
   */
  function contextBlock(parentSessionId) {
    const jobs = board.list({ parentSessionId })
    const active = jobs.filter(
      (job) => job.executionState === "running" || job.executionState === "cancelling"
    )
    const pending = jobs.filter(
      (job) => TERMINAL.has(job.executionState) && job.notificationState === "pending"
    )
    if (active.length === 0 && pending.length === 0) return { text: "", pendingIds: [] }

    const lines = [
      core.JOB_BOARD_HEADING,
      core.JOB_BOARD_SENTINEL,
      "Do not poll running jobs. Outcomes are delivered here when the child exits.",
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

    if (pending.length > 0) {
      lines.push(core.JOB_BOARD_PENDING_HEADING)
      for (const job of pending) {
        lines.push(`- ${job.alias} / ${job.id} / ${job.agent} / ${job.executionState}`)
        lines.push(`  Objective: ${job.description}`)
        if (job.resultSummary !== undefined) {
          lines.push(`  Result: ${String(job.resultSummary).slice(0, 2000)}`)
        }
        const error = formatError(job.error)
        if (error !== undefined) lines.push(`  Error: ${error}`)
      }
      lines.push(
        "",
        "These outcomes were delivered once. Pi has no acknowledgement boundary: use `parallel_status` before relying on a result."
      )
    }

    return { text: lines.join("\n"), pendingIds: pending.map((job) => job.id) }
  }

  /**
   * Complete human-readable read for `/ps` and the model. `buildPsText` is the
   * canonical tabular view; pending and injected outcomes add their result or
   * error so a reader never has to guess why a job ended.
   */
  function snapshotText(parentSessionId) {
    const lines = [core.buildPsText(board, parentSessionId)]
    const details = board
      .list({ parentSessionId })
      .filter(
        (job) =>
          TERMINAL.has(job.executionState) &&
          (job.notificationState === "pending" || job.notificationState === "injected")
      )

    if (details.length > 0) {
      lines.push("", "Outcomes")
      for (const job of details) {
        lines.push(`- ${job.alias} / ${job.id} / ${job.executionState} / ${job.notificationState}`)
        if (job.resultSummary !== undefined) {
          lines.push(`  Result: ${String(job.resultSummary).slice(0, 500)}`)
        }
        const error = formatError(job.error)
        if (error !== undefined) lines.push(`  Error: ${error}`)
      }
    }

    return lines.join("\n")
  }

  function dispose() {
    disposed ??= (async () => {
      closed = true
      for (const job of board.list()) {
        if (job.executionState !== "running" && job.executionState !== "cancelling") continue
        handles.get(job.id)?.cancel?.()
        board.markTerminal(job.id, { state: "interrupted", error: restartError() })
      }
      handles.clear()
      try {
        await board.flush()
      } finally {
        await board.close()
      }
    })()
    return disposed
  }

  return { board, store, launch, cancel, markInjected, snapshotText, contextBlock, dispose }
}
