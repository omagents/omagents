import { randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const HOST_RESTARTED = "HOST_RESTARTED"
export const JOB_BOARD_LOCK = "job-board.lock"

const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"])

// A zero-length or partial lock file is usually a publish in progress, so it is
// treated as held until this window has passed.
const LOCK_GRACE_MS = 2000

// Hard links are unavailable on some filesystems (FAT, some network mounts).
const LINK_UNSUPPORTED = new Set(["EPERM", "ENOSYS", "EXDEV", "EOPNOTSUPP", "ENOTSUP"])

// Two board instances in one process share a config directory, so the first
// claim owns the lock. Without this registry a second instance would treat the
// same-pid lock as its own and later delete it while the first still writes.
const heldLocks = new Set()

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

function sameLockOwner(left, right) {
  if (!left || !right) return !left && !right
  if (left.pid !== right.pid) return false
  if ((left.hostname ?? "") !== (right.hostname ?? "")) return false
  return (left.acquiredAt ?? "") === (right.acquiredAt ?? "")
}

function lockAgeMs(lockPath, nowMs) {
  try {
    return nowMs - fs.statSync(lockPath).mtimeMs
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/**
 * Publish a complete lock file without ever overwriting an existing one.
 *
 * `writeFileSync(..., { flag: "wx" })` creates the file before writing it, so a
 * competing starter can read an empty/partial lock and take it over. Linking a
 * fully-written temporary file makes publication atomic: `EEXIST` means a
 * complete lock already exists.
 */
function publishLockFile(lockPath, content) {
  const tempPath = `${lockPath}.${process.pid}.${randomUUID()}.tmp`
  fs.writeFileSync(tempPath, content, { mode: 0o600 })
  try {
    try {
      fs.linkSync(tempPath, lockPath)
      return true
    } catch (error) {
      if (error?.code === "EEXIST") return false
      if (!LINK_UNSUPPORTED.has(error?.code)) throw error
    }

    // Filesystems without hard links still get an exclusive create, and the
    // grace window covers the brief moment when the copy is incomplete.
    try {
      fs.copyFileSync(tempPath, lockPath, fs.constants.COPYFILE_EXCL)
      try {
        fs.chmodSync(lockPath, 0o600)
      } catch {
        // Mode is best-effort on Windows and exotic filesystems.
      }
      return true
    } catch (error) {
      if (error?.code === "EEXIST") return false
      throw error
    }
  } finally {
    try {
      fs.unlinkSync(tempPath)
    } catch {
      // The temporary file is disposable.
    }
  }
}

function isForeignOwner({ owner, pid, hostname, processAlive, lockPath }) {
  if (heldLocks.has(lockPath)) return true
  if (!owner) return false
  // Host identity is checked first: a shared profile can see the same PID on
  // two machines, and that PID is not this process.
  if (owner.hostname !== undefined && owner.hostname !== hostname) return true
  if (owner.pid === pid) return false
  return processAlive(owner.pid)
}

function moveLockForTakeover(lockPath) {
  const claimPath = `${lockPath}.${process.pid}.${randomUUID()}.claim`
  try {
    fs.renameSync(lockPath, claimPath)
  } catch (error) {
    if (error?.code === "ENOENT") return { moved: false }
    throw error
  }
  return { moved: true, claimPath, owner: readLockOwner(claimPath) }
}

function restoreLock(lockPath, claimPath) {
  // The moved lock belongs to a live writer that replaced the stale one between
  // our read and our rename. Put it back unconditionally: a newer claimant that
  // slipped into the gap keeps running, but its fenced store refuses to write
  // while the lock names the restored owner.
  try {
    fs.renameSync(claimPath, lockPath)
  } catch (error) {
    if (error?.code !== "ENOENT") throw error
  }
}

/**
 * Refuse to persist when the lock no longer names this process.
 *
 * A file lock cannot make removal and publication a single atomic step, so a
 * pathological three-way takeover can leave a Board that believes it owns the
 * profile while the lock names another writer. Checking ownership on every save
 * turns that case into a degraded, in-memory Board instead of a clobbered file.
 */
function createFencedStore(store, { lockPath, pid, hostname }) {
  function ownsLock() {
    const owner = readLockOwner(lockPath)
    return Boolean(
      owner && owner.pid === pid && (owner.hostname === undefined || owner.hostname === hostname)
    )
  }

  return {
    load: () => store.load(),
    save(snapshot) {
      if (!ownsLock()) {
        return Promise.reject(new Error("Pi Job Board lock is no longer held by this process"))
      }
      return store.save(snapshot)
    },
    flush: () => store.flush(),
    close: () => store.close(),
    get diagnostics() {
      return store.diagnostics
    },
  }
}

/**
 * Claim single-writer ownership of the profile Job Board.
 *
 * Two Pi processes sharing one config directory would otherwise reconcile each
 * other's live jobs to `interrupted` and overwrite each other's snapshots. The
 * lock makes one process the durable writer; every other process keeps an
 * in-memory board for the rest of its session. A lock whose owner is gone is
 * taken over atomically, so a crashed process never blocks the next one.
 */
export function claimJobBoardLock({
  lockPath,
  pid = process.pid,
  hostname = os.hostname(),
  processAlive = defaultProcessAlive,
  now = () => new Date().toISOString(),
  nowMs = () => Date.now(),
} = {}) {
  if (!lockPath) throw new TypeError("claimJobBoardLock requires lockPath")
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  const content = `${JSON.stringify({ pid, hostname, acquiredAt: now() })}\n`

  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (publishLockFile(lockPath, content)) {
      heldLocks.add(lockPath)
      return { owned: true, owner: { pid, hostname } }
    }

    const observed = readLockOwner(lockPath)
    if (!observed) {
      if (lockAgeMs(lockPath, nowMs()) < LOCK_GRACE_MS) {
        return { owned: false, owner: undefined, reason: "held" }
      }
    } else if (isForeignOwner({ owner: observed, pid, hostname, processAlive, lockPath })) {
      return { owned: false, owner: observed, reason: "held" }
    }

    // Move the stale lock out of the way atomically, then confirm that what we
    // moved is still the lock we judged stale. If another process replaced it in
    // between, restore it and stay a reader instead of clobbering a live writer.
    const moved = moveLockForTakeover(lockPath)
    if (!moved.moved) continue
    if (!sameLockOwner(moved.owner, observed)) {
      restoreLock(lockPath, moved.claimPath)
      return { owned: false, owner: moved.owner, reason: "held" }
    }
    try {
      fs.unlinkSync(moved.claimPath)
    } catch {
      // Already discarded.
    }
  }

  return { owned: false, owner: readLockOwner(lockPath), reason: "held" }
}

/** Release the lock only when it still names this process. */
export function releaseJobBoardLock(
  lockPath,
  { pid = process.pid, hostname = os.hostname() } = {}
) {
  heldLocks.delete(lockPath)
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
 * touches the profile file, so no second storage format is introduced. The same
 * fallback covers an unusable config directory, which is reported once.
 */
export async function createPiBoard({
  core,
  configDir,
  runner,
  onTerminal,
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
  let ownership
  let lockError = null
  try {
    ownership = claimJobBoardLock({ lockPath, pid, hostname, processAlive, now })
  } catch (error) {
    // A read-only or otherwise unusable config directory must not remove the
    // Board: fall back to the in-memory Board and report the reason once.
    ownership = { owned: false, owner: null, reason: "unavailable" }
    lockError = error
  }

  let board
  let store
  try {
    store = ownership.owned
      ? createFencedStore(
          new core.JsonJobStore({
            filePath: path.join(configDir, "omagents", "job-board.json"),
            clock,
          }),
          {
            lockPath,
            pid,
            hostname,
          }
        )
      : undefined
    board = store
      ? await core.JobBoard.open({ store, clock, idGenerator })
      : new core.JobBoard({ clock, idGenerator })

    // Only the lock owner may reconcile: another live Pi process is still
    // executing its children, so its `running` jobs are not orphans. A lock
    // whose owner is gone is claimed above, and its unfinished jobs become
    // `interrupted`; never infer success or reattach.
    if (ownership.owned) {
      for (const job of board.list()) {
        if (job.executionState !== "running" && job.executionState !== "cancelling") continue
        board.markTerminal(job.id, { state: "interrupted", error: restartError() })
      }
    }
  } catch (error) {
    if (ownership.owned) {
      try {
        releaseJobBoardLock(lockPath, { pid, hostname })
      } catch {
        // Preserve the original failure; a leftover lock is reported next time.
      }
    }
    throw error
  }

  const handles = new Map()
  let disposed
  let closed = false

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
    try {
      onTerminal?.(board.get(jobId))
    } catch (error) {
      console.error(`[omagents] Job Board terminal notification failed: ${error.message}`)
    }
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
      "For a join, call `wait_for_jobs`. In TUI you may end the turn and let wake-on-idle deliver completion; otherwise call `wait_for_jobs` before ending the turn. Never poll running jobs with `sleep`. Result bodies arrive in this Board note.",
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

      let failure
      try {
        await board.flush()
      } catch (error) {
        failure = error
      }
      try {
        await board.close()
      } catch (error) {
        failure ??= error
      }
      if (ownership.owned) {
        try {
          releaseJobBoardLock(lockPath, { pid, hostname })
        } catch (error) {
          failure ??= error
        }
      }
      if (failure) throw failure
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
    lockError,
    lockPath,
  }
}
