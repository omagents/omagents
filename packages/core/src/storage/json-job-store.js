import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import { basename, dirname, resolve } from "node:path"

import {
  emptyJobSnapshot,
  SUPPORTED_JOB_SNAPSHOT_VERSIONS,
  UnsupportedJobSnapshotVersionError,
  upgradeJobSnapshot,
  validateJobSnapshot,
} from "./schema.js"
import { replaceWithRetry } from "../atomic-fs.js"

const MAX_DIAGNOSTICS = 100

const LATEST_JOB_SNAPSHOT_VERSION = SUPPORTED_JOB_SNAPSHOT_VERSIONS.at(-1)

/**
 * Read-only identification of a snapshot version.
 *
 * Hosts call this before any writer-window, ownership, or marker fallback so a
 * file written by a newer Core always surfaces the specialized unsupported
 * diagnosis instead of being hidden behind a writer-protocol check. It never
 * writes, renames, quarantines, or opens a store, and every non-version outcome
 * is deliberately uninformative so the normal load path stays authoritative.
 */
export async function inspectJobSnapshotVersion(filePath) {
  let contents
  try {
    contents = await fs.readFile(filePath, "utf8")
  } catch (error) {
    return { status: error?.code === "ENOENT" ? "missing" : "unreadable" }
  }
  let snapshot
  try {
    snapshot = JSON.parse(contents)
  } catch {
    return { status: "corrupt" }
  }
  const version = snapshot?.version
  if (!Number.isInteger(version)) return { status: "corrupt" }
  if (version > LATEST_JOB_SNAPSHOT_VERSION) return { status: "unsupported", version }
  return { status: "supported", version }
}

function normalizeClock(clock) {
  if (clock === undefined) return Date.now
  if (typeof clock === "function") return clock
  if (typeof clock?.now === "function") return () => clock.now()
  throw new TypeError("clock must be a function or an object with now()")
}

function portableTimestamp(value) {
  const timestamp = String(value).replace(/[<>:"/\\|?*.]/g, "-")
  return timestamp || "unknown"
}

export class JsonJobStore {
  #filePath
  #clock
  #diagnostics = []
  #tail = Promise.resolve()
  #writeFailure
  #readFailure
  #closed = false
  #closePromise

  constructor({ filePath, clock } = {}) {
    if (typeof filePath !== "string" || filePath.length === 0) {
      throw new TypeError("filePath must be a non-empty string")
    }
    this.#filePath = resolve(filePath)
    this.#clock = normalizeClock(clock)
  }

  get filePath() {
    return this.#filePath
  }

  get diagnostics() {
    return this.#diagnostics.map((diagnostic) => ({ ...diagnostic }))
  }

  async load() {
    await this.flush()

    let contents
    try {
      contents = await fs.readFile(this.#filePath, "utf8")
    } catch (error) {
      if (error.code === "ENOENT") return emptyJobSnapshot()
      throw error
    }

    try {
      return upgradeJobSnapshot(JSON.parse(contents))
    } catch (error) {
      if (error instanceof UnsupportedJobSnapshotVersionError) {
        // Permanently fail closed: a newer Core owns this file, so it must keep its exact
        // bytes and this store must never quarantine, rewrite, or replace it.
        this.#readFailure ??= error
        const unsupported = {
          code: "ERR_JOB_STORE_UNSUPPORTED_VERSION",
          message: `Unsupported job snapshot version ${error.version} preserved at ${this.#filePath}: ${error.message}`,
          version: error.version,
          supportedVersions: error.supportedVersions,
          filePath: this.#filePath,
          cause: error,
        }
        this.#recordDiagnostic(unsupported)
        console.warn(`[JsonJobStore] ${unsupported.message}`)
        throw this.#readFailure
      }
      const backupPath = await this.#preserveCorruptFile()
      const diagnostic = {
        code: "ERR_JOB_STORE_CORRUPT",
        message: `Corrupt job store preserved at ${backupPath}: ${error.message}`,
        backupPath,
        cause: error,
      }
      this.#recordDiagnostic(diagnostic)
      console.warn(`[JsonJobStore] ${diagnostic.message}`)
      return emptyJobSnapshot()
    }
  }

  save(snapshot) {
    if (this.#closed) {
      return Promise.reject(new Error("Cannot save a closed JsonJobStore"))
    }
    if (this.#readFailure) return Promise.reject(this.#readFailure)

    let serialized
    try {
      validateJobSnapshot(snapshot)
    } catch (error) {
      this.#recordWriteFailure(error, { phase: "validation", snapshot })
      return Promise.reject(error)
    }

    try {
      serialized = `${JSON.stringify(snapshot, null, 2)}\n`
    } catch (error) {
      this.#recordWriteFailure(error, { phase: "serialization", snapshot })
      return Promise.reject(error)
    }

    const write = this.#tail.then(() => this.#replace(serialized))
    this.#tail = write.catch((error) => {
      this.#recordWriteFailure(error, { phase: "io", snapshot })
    })
    return write
  }

  async flush() {
    await this.#tail
    if (this.#readFailure) throw this.#readFailure
    if (this.#writeFailure) throw this.#writeFailure
  }

  close() {
    if (this.#closePromise) return this.#closePromise
    this.#closed = true
    this.#closePromise = this.flush()
    return this.#closePromise
  }

  #recordWriteFailure(error, { phase, snapshot }) {
    this.#writeFailure ??= error
    this.#recordDiagnostic({
      code: "ERR_JOB_STORE_WRITE",
      operation: "save",
      phase,
      snapshotRevision: snapshot?.revision,
      message: `Job store ${phase} failure: ${error.message}`,
      cause: error,
    })
  }

  #recordDiagnostic(diagnostic) {
    const existing = this.#diagnostics.find(
      (entry) =>
        entry.code === diagnostic.code &&
        entry.operation === diagnostic.operation &&
        entry.phase === diagnostic.phase &&
        entry.message === diagnostic.message
    )
    if (existing) {
      existing.occurrences += 1
      existing.lastAt = this.#clock()
      return
    }

    this.#diagnostics.push({
      ...diagnostic,
      occurrences: 1,
      lastAt: this.#clock(),
    })
    while (this.#diagnostics.length > MAX_DIAGNOSTICS) {
      const index = this.#diagnostics.findIndex((entry) => entry.code !== "ERR_JOB_STORE_CORRUPT")
      this.#diagnostics.splice(index < 0 ? 0 : index, 1)
    }
  }

  async #replace(serialized) {
    const directory = dirname(this.#filePath)
    await fs.mkdir(directory, { recursive: true })
    const temporaryPath = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`

    try {
      await fs.writeFile(temporaryPath, serialized, { encoding: "utf8", flag: "wx" })
      await replaceWithRetry(temporaryPath, this.#filePath)
    } catch (error) {
      try {
        await fs.unlink(temporaryPath)
      } catch (cleanupError) {
        if (cleanupError.code !== "ENOENT") error.cleanupError = cleanupError
      }
      throw error
    }
  }

  async #preserveCorruptFile() {
    const directory = dirname(this.#filePath)
    const timestamp = portableTimestamp(this.#clock())
    const basePath = `${this.#filePath}.corrupt-${timestamp}`
    let backupPath = basePath

    for (let suffix = 1; ; suffix += 1) {
      try {
        await fs.access(backupPath)
        backupPath = `${basePath}-${suffix}`
      } catch (error) {
        if (error.code !== "ENOENT") throw error
        break
      }
    }

    if (dirname(backupPath) !== directory || basename(backupPath) === basename(this.#filePath)) {
      throw new Error("Invalid corrupt-file backup path")
    }
    await replaceWithRetry(this.#filePath, backupPath)
    return backupPath
  }
}
