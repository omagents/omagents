import fs from "node:fs/promises"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

/**
 * Platforms with a proven kernel-lock mechanism. SQLite's rollback-journal VFS
 * maps the EXCLUSIVE transaction onto POSIX fcntl byte-range locks and Windows
 * LockFileEx, both of which the kernel releases when the process dies. Any other
 * platform is refused instead of being given a lock we cannot reason about.
 */
export const BOARD_SERVICE_KERNEL_LOCK_MECHANISMS = Object.freeze({
  linux: "fcntl",
  darwin: "fcntl",
  win32: "LockFileEx",
})

export function boardServiceKernelLockMechanism(platform = process.platform) {
  return BOARD_SERVICE_KERNEL_LOCK_MECHANISMS[platform] ?? null
}

function unsupportedPlatform(platform) {
  const error = new Error(
    `The Board Service has no proven kernel lock for platform ${JSON.stringify(platform)}`
  )
  error.code = "ERR_BOARD_SERVICE_UNSUPPORTED_PLATFORM"
  error.platform = platform
  return error
}

/**
 * How long one candidate keeps retrying after SQLITE_BUSY before concluding
 * that another live service owns the profile.
 *
 * A BUSY reply alone does not prove an owner exists: two processes creating a
 * fresh lock database at the same instant can both observe a transient
 * lock-upgrade conflict and both back off. Retrying over a bounded window (with
 * jittered backoff so candidates cannot stay in lockstep) lets exactly one of
 * them win; a real owner holds EXCLUSIVE for its whole lifetime, so a candidate
 * still seeing BUSY after the budget is the loser.
 */
export const BOARD_SERVICE_KERNEL_LOCK_RETRY_BUDGET_MS = 250
const RETRY_BACKOFF_MIN_MS = 2
const RETRY_BACKOFF_MAX_MS = 20

function isContention(error) {
  // SQLITE_BUSY (including its extended result codes) means the kernel lock
  // could not be taken right now; only the bounded retry loop decides whether
  // that is transient contention or another live owner. Other errors are never
  // liveness evidence.
  return error?.errcode === 5 || (error?.errcode & 0xff) === 5
}

/**
 * Hold one SQLite EXCLUSIVE transaction for the service lifetime.
 *
 * SQLite's rollback-journal VFS implements this with POSIX fcntl byte-range
 * locks and Windows LockFileEx. Those are kernel locks, not lockfile-existence
 * checks, and process death or power loss releases them without stale-owner
 * inspection. The transaction performs no database write.
 */
export async function acquireBoardServiceKernelLock({
  lockPath,
  platform = process.platform,
  Database = DatabaseSync,
  retryBudgetMs = BOARD_SERVICE_KERNEL_LOCK_RETRY_BUDGET_MS,
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random = Math.random,
  now = Date.now,
} = {}) {
  if (typeof lockPath !== "string" || lockPath.length === 0) {
    throw new TypeError("lockPath must be a non-empty string")
  }
  const mechanism = boardServiceKernelLockMechanism(platform)
  if (mechanism === null) throw unsupportedPlatform(platform)
  await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 })

  // A fresh opening never holds locks between attempts: the contended
  // connection is closed before the backoff, so a competing candidate can make
  // progress instead of the two starving each other.
  const deadline = now() + Math.max(0, retryBudgetMs)
  let attempts = 0
  while (true) {
    attempts += 1
    let database
    try {
      database = new Database(lockPath, { timeout: 0 })
      database.exec("PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE;")
      // A silently different journal mode means the file is not a rollback-journal
      // database we can hold an EXCLUSIVE kernel lock on (for example a WAL or
      // memory-backed database). Fail closed instead of advertising ownership.
      const journalMode = database.prepare("PRAGMA journal_mode").get()?.journal_mode
      if (typeof journalMode !== "string" || journalMode.toLowerCase() !== "delete") {
        const error = new Error(
          `The Board Service lock database does not support a rollback journal (mode ${JSON.stringify(journalMode)})`
        )
        error.code = "ERR_BOARD_SERVICE_LOCK_UNSUPPORTED_FILESYSTEM"
        throw error
      }
    } catch (error) {
      try {
        database?.close()
      } catch {
        // Preserve the acquisition error.
      }
      if (!isContention(error)) throw error
      const remaining = deadline - now()
      if (remaining <= 0) {
        return {
          owned: false,
          lockPath,
          mechanism,
          attempts,
          async release() {},
        }
      }
      const backoff = Math.min(
        remaining,
        RETRY_BACKOFF_MIN_MS + random() * (RETRY_BACKOFF_MAX_MS - RETRY_BACKOFF_MIN_MS)
      )
      await delay(backoff)
      continue
    }

    let released = false
    return {
      owned: true,
      lockPath,
      mechanism,
      attempts,
      async release() {
        if (released) return
        released = true
        let failure
        try {
          if (database.isTransaction) database.exec("ROLLBACK;")
        } catch (error) {
          failure = error
        }
        try {
          database.close()
        } catch (error) {
          failure ??= error
        }
        if (failure) throw failure
      },
    }
  }
}
