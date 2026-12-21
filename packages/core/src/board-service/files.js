import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

export async function readJsonFile(filePath) {
  const contents = await fs.readFile(filePath, "utf8")
  return JSON.parse(contents)
}

/** Atomically replace a small private JSON record and fsync its file. */
export async function writeJsonFileAtomic(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  let handle
  try {
    handle = await fs.open(temporary, "wx", 0o600)
    await handle.writeFile(`${JSON.stringify(value)}\n`, "utf8")
    await handle.sync()
    await handle.close()
    handle = undefined
    await fs.rename(temporary, filePath)
  } catch (error) {
    try {
      await handle?.close()
    } catch {
      // Preserve the publication error.
    }
    await fs.rm(temporary, { force: true }).catch(() => {})
    throw error
  }

  // Some platforms cannot fsync a directory handle opened read-only. The
  // rename remains atomic; file fsync above is mandatory.
  let directoryHandle
  try {
    directoryHandle = await fs.open(path.dirname(filePath), "r")
    await directoryHandle.sync()
  } catch {
    // Directory fsync is best-effort on supported hosts.
  } finally {
    await directoryHandle?.close().catch(() => {})
  }
}

async function removeTemporaryResidue(directory, targetPath) {
  const prefix = `${path.basename(targetPath)}.`
  let entries
  try {
    entries = await fs.readdir(directory)
  } catch (error) {
    if (error?.code === "ENOENT") return
    throw error
  }
  await Promise.all(
    entries
      .filter((entry) => entry.startsWith(prefix) && entry.endsWith(".tmp"))
      .map((entry) => fs.rm(path.join(directory, entry), { force: true }))
  )
}

/** Called only after the kernel lock is owned by this service process. */
export async function cleanupBoardServiceResidue(paths, { platform = process.platform } = {}) {
  await fs.mkdir(paths.directory, { recursive: true, mode: 0o700 })
  await fs.rm(paths.endpointPath, { force: true })
  if (platform !== "win32") await fs.rm(paths.socketPath, { force: true })

  await Promise.all([
    removeTemporaryResidue(paths.directory, paths.endpointPath),
    removeTemporaryResidue(paths.directory, paths.lifecyclePath),
    // Rollback-mode locking does not use WAL. These can only be crash residue
    // once this process owns the exclusive transaction.
    fs.rm(`${paths.lockPath}-journal`, { force: true }),
    fs.rm(`${paths.lockPath}-wal`, { force: true }),
    fs.rm(`${paths.lockPath}-shm`, { force: true }),
  ])

  // Never unlink service.lock itself: another starter could open a new inode
  // and lock that instead, producing two owners. Its existence is deliberately
  // meaningless; only the held kernel transaction determines ownership.
}
