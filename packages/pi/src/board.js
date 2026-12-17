import { randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const HOST_RESTARTED = "HOST_RESTARTED"
export const JOB_BOARD_LOCK = "job-board.lock"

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

function defaultProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

function readLockOwner(lockPath) {
  try {
    const owner = JSON.parse(fs.readFileSync(lockPath, "utf8"))
    return Number.isInteger(owner?.pid) ? owner : undefined
  } catch {
    return undefined
  }
}

function isForeignOwner({ owner, pid, hostname, processAlive }) {
  if (!owner || owner.pid === pid) return false
  // A lock from another host cannot be checked for liveness; treat it as live.
  if (owner.hostname !== undefined && owner.hostname !== hostname) return true
  return processAlive(owner.pid)
}

/**
 * Claim single-writer ownership of the profile Job Board.
 *
 * Two Pi processes sharing one config directory would otherwise reconcile each
 * other's live jobs to `interrupted` and overwrite each other's snapshots. The
 * lock makes one process the durable writer; every other process keeps an
 * in-memory board for the rest of its session. A lock whose owner is gone is
 * taken over, so a crashed process never blocks the next one.
 */
export function claimJobBoardLock({
  lockPath,
  pid = process.pid,
  hostname = os.hostname(),
  processAlive = defaultProcessAlive,
  now = () => new Date().toISOString(),
} = {}) {
  if (!lockPath) throw new TypeError("claimJobBoardLock requires lockPath")
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockPath, `${JSON.stringify({ pid, hostname, acquiredAt: now() })}\n`, {
        flag: "wx",
        mode: 0o600,
      })
      return { owned: true, owner: { pid, hostname } }
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
    }

    const owner = readLockOwner(lockPath)
    if (isForeignOwner({ owner, pid, hostname, processAlive })) {
      return { owned: false, owner }
    }
    try {
      fs.unlinkSync(lockPath)
    } catch (error) {
      if (error?.code !== "ENOENT") throw error
    }
  }

  return { owned: false, owner: readLockOwner(lockPath) }
}

/** Release the lock only when it still names this process. */
export function releaseJobBoardLock(
  lockPath,
  { pid = process.pid, hostname = os.hostname() } = {}
) {
  const owner = readLockOwner(lockPath)
  if (
    owner &&
    (owner.pid !== pid || (owner.hostname !== undefined && owner.hostname !== hostname))
  ) {
    return false
  }
  try {
    fs.unlinkSync(lockPath)
    return true
  } catch (error) {
    if (error?.code === "ENOENT") return false
    throw error
  }
}

/**
 * Open the durable Pi Job Board and adapt a child runner to Core's lifecycle.
 *
 * `runner.start` is asynchronous in the real adapter: this call only records the
 * job, so the model receives the Board ID immediately. Completion, failure, and
 * cancellation always come from the child outcome, never from inactivity.
 * Pi has no acknowledgement boundary, so this adapter only ever marks an
 * outcome `injected` and never `acknowledged`.
 *
 * A secondary process (someone else owns the profile lock) still gets a working
 * Board for its own children through Core's store-less `JobBoard`; it just never
 * touches the profile file, so no second storage format is introduced.
 */
export async function createPiBoard({
  core,
  configDir,
  runner,
  clock,
  idGenerator = randomUUID,
  pid = process.pid,
  hostname = os.hostname(),
  processAlive = defaultProcessAlive,
  now,
} = {}) {
  if (!configDir) throw new TypeError("createPiBoard requires configDir")
  if (!runner?.start) throw new TypeError("createPiBoard requires a runner")
  if (!core?.JobBoard || !core?.JsonJobStore) throw new TypeError("createPiBoard requires core")

  const lockPath = path.join(configDir, "omagents", JOB_BOARD_LOCK)
  const ownership = claimJobBoardLock({ lockPath, pid, hostname, processAlive, now })
  const store = ownership.owned
    ? new core.JsonJobStore({
        filePath: path.join(configDir, "omagents", "job-board.json"),
        clock,
      })
    : undefined

  let board
  try {
    board = store
      ? await core.JobBoard.open({ store, clock, idGenerator })
      : new core.JobBoard({ clock, idGenerator })
  } catch (error) {
    if (ownership.owned) releaseJobBoardLock(lockPath, { pid, hostname })
    throw error
  }

  const handles = new Map()
  let disposed
  let closed = false

  // Only the lock owner may reconcile: another live Pi process is still
  // executing its children, so its `running` jobs are not orphans. A lock whose
  // owner is gone is claimed above, and its unfinished jobs become
  // `interrupted`; never infer success or reattach.
  if (ownership.owned) {
    for (const job of board.list()) {
      if (job.executionState !== "running" && job.executionState !== "cancelling") continue
      board.markTerminal(job.id, { state: "interrupted", error: restartError() })
    }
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
        try {
          await board.close()
        } finally {
          if (ownership.owned) releaseJobBoardLock(lockPath, { pid, hostname })
        }
      }
    })()
    return disposed
  }

  return {
    board,
    store,
    launch,
    cancel,
    markInjected,
    snapshotText,
    contextBlock,
    dispose,
    persistence: ownership.owned ? "durable" : "isolated",
    owner: ownership.owner ?? null,
    lockPath,
  }
}
