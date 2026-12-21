import fs from "node:fs/promises"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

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
  await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 })

  let database
  try {
    database = new Database(lockPath, { timeout: 0 })
    database.exec("PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE;")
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
        mechanism: platform === "win32" ? "LockFileEx" : "fcntl",
        async release() {},
      }
    }
    throw error
  }

  let released = false
  return {
    owned: true,
    lockPath,
    mechanism: platform === "win32" ? "LockFileEx" : "fcntl",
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
