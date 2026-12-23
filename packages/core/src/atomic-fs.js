import fs from "node:fs/promises"

/**
 * Windows scanners, search indexers, and antivirus software can hold a short
 * lived handle on a freshly written temporary file or its destination. A
 * MoveFileEx-backed rename then fails with ERROR_ACCESS_DENIED (5),
 * ERROR_SHARING_VIOLATION (32), or ERROR_LOCK_VIOLATION (33) even though the
 * profile lock serializes every writer. Retry only those transient sharing
 * failures, with a bounded budget so a real permission problem still surfaces.
 */
export const ATOMIC_REPLACE_ATTEMPTS = 20
export const ATOMIC_REPLACE_INITIAL_DELAY_MS = 25
export const ATOMIC_REPLACE_MAX_DELAY_MS = 100
const TRANSIENT_REPLACE_CODES = new Set(["EACCES", "EPERM", "EBUSY", "EAGAIN"])

export function isTransientReplaceError(error) {
  return typeof error?.code === "string" && TRANSIENT_REPLACE_CODES.has(error.code)
}

/**
 * Rename a staged file over its target, tolerating transient Windows sharing
 * failures. Callers keep the temp-file cleanup on final failure; this helper
 * only decides whether the same rename may be attempted again.
 */
export async function replaceWithRetry(
  source,
  target,
  {
    fsImpl = fs,
    attempts = ATOMIC_REPLACE_ATTEMPTS,
    initialDelayMs = ATOMIC_REPLACE_INITIAL_DELAY_MS,
    maxDelayMs = ATOMIC_REPLACE_MAX_DELAY_MS,
    delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  } = {}
) {
  const limit = Number.isInteger(attempts) && attempts > 0 ? attempts : ATOMIC_REPLACE_ATTEMPTS
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fsImpl.rename(source, target)
    } catch (error) {
      if (attempt >= limit || !isTransientReplaceError(error)) throw error
      await delay(Math.min(initialDelayMs * 2 ** (attempt - 1), maxDelayMs))
    }
  }
}
