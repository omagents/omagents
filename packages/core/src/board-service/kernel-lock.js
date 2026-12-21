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

function isContention(error) {
  // SQLITE_BUSY (including its extended result codes) proves that another
  // connection holds the kernel lock. Other errors are not liveness evidence.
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
} = {}) {
  if (typeof lockPath !== "string" || lockPath.length === 0) {
    throw new TypeError("lockPath must be a non-empty string")
  }
  const mechanism = boardServiceKernelLockMechanism(platform)
  if (mechanism === null) throw unsupportedPlatform(platform)
  await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 })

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
    if (isContention(error)) {
      return {
        owned: false,
        lockPath,
        mechanism,
        async release() {},
      }
    }
    throw error
  }

  let released = false
  return {
    owned: true,
    lockPath,
    mechanism,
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
