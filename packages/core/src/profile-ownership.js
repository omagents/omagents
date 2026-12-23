import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import { dirname, join, resolve } from "node:path"

import { replaceWithRetry } from "./atomic-fs.js"

export const PROFILE_OWNERSHIP_SCHEMA_VERSION = 1
export const PROFILE_OWNERSHIP_PROTOCOL = "omagents-profile-tenure-v1"
const PROFILE_OWNER_FILE = "owner.json"

/** Suffix of the atomic recovery claim that sits beside a profile tenure. */
export const PROFILE_RECOVERY_CLAIM_SUFFIX = ".recovery-claim"

/**
 * How long a claim directory without a readable owner record is trusted as an
 * in-flight recoverer. `mkdir` and the owner-record write are separate syscalls,
 * so a second recoverer can observe the directory in between; without this
 * window it would clear a live claim and reintroduce two winners.
 */
export const PROFILE_RECOVERY_CLAIM_GRACE_MS = 5_000

async function claimAgeMs(claimDirectory, fsImpl, nowMs) {
  try {
    const stats = await fsImpl.stat(claimDirectory)
    return nowMs - stats.mtimeMs
  } catch {
    return 0
  }
}

export const PROFILE_OWNERSHIP_CODES = Object.freeze({
  NOT_OWNER: "ERR_PROFILE_NOT_OWNER",
  RECOVERY_REQUIRED: "ERR_PROFILE_RECOVERY_REQUIRED",
  OWNERSHIP_LOST: "ERR_PROFILE_OWNERSHIP_LOST",
  MAINTENANCE_WINDOW_REQUIRED: "ERR_PROFILE_MAINTENANCE_WINDOW_REQUIRED",
  UNSUPPORTED_WRITER: "ERR_PROFILE_WRITER_UNSUPPORTED",
  RECOVERY_RACED: "ERR_PROFILE_RECOVERY_RACED",
  INVALID_ACQUISITION: "ERR_PROFILE_ACQUISITION_INVALID",
})

export class ProfileOwnershipError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = "ProfileOwnershipError"
    this.code = code
    Object.assign(this, details)
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0
}

function normalizeClock(clock) {
  if (clock === undefined) return Date.now
  if (typeof clock === "function") return clock
  if (typeof clock?.now === "function") return () => clock.now()
  throw new TypeError("clock must be a function or an object with now()")
}

/** Liveness check that never throws; an unreadable PID counts as live. */
function defaultProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

function ownerValidationError(reason) {
  return { valid: false, reason }
}

function validateOwnerRecord(owner) {
  if (!isObject(owner)) return ownerValidationError("owner record must be an object")
  if (owner.schemaVersion !== PROFILE_OWNERSHIP_SCHEMA_VERSION) {
    if (
      Number.isInteger(owner.schemaVersion) &&
      owner.schemaVersion > PROFILE_OWNERSHIP_SCHEMA_VERSION
    ) {
      return ownerValidationError("owner record was written by a newer protocol")
    }
    return ownerValidationError("owner record schemaVersion is invalid")
  }
  if (owner.protocol !== PROFILE_OWNERSHIP_PROTOCOL) {
    return ownerValidationError("owner record protocol is unsupported")
  }
  if (!isNonEmptyString(owner.token)) return ownerValidationError("owner record token is invalid")
  if (!Number.isInteger(owner.pid) || owner.pid <= 0) {
    return ownerValidationError("owner record pid is invalid")
  }
  if (!isNonEmptyString(owner.hostname)) {
    return ownerValidationError("owner record hostname is invalid")
  }
  if (!isNonEmptyString(owner.acquiredAt)) {
    return ownerValidationError("owner record acquiredAt is invalid")
  }
  return { valid: true, owner }
}

/**
 * Read the tenure directory without mutating it. A directory that exists but
 * cannot be interpreted is `recovery_required`: this rollout never takes over a
 * stale lock automatically, because an unreadable owner may still be writing.
 */
export async function inspectProfileOwnership(lockDirectory, { fsImpl = fs } = {}) {
  const directory = resolve(lockDirectory)
  let stat
  try {
    stat = await fsImpl.stat(directory)
  } catch (error) {
    if (error.code === "ENOENT") return { status: "free", lockDirectory: directory }
    return {
      status: "recovery_required",
      lockDirectory: directory,
      reason: "ERR_PROFILE_OWNERSHIP_UNREADABLE",
      cause: error,
    }
  }
  if (!stat.isDirectory()) {
    return {
      status: "recovery_required",
      lockDirectory: directory,
      reason: "ERR_PROFILE_OWNERSHIP_NOT_DIRECTORY",
    }
  }

  let contents
  try {
    contents = await fsImpl.readFile(join(directory, PROFILE_OWNER_FILE), "utf8")
  } catch (error) {
    if (error.code === "ENOENT") {
      // A tenure directory without an owner record is an interrupted acquire.
      // It is never treated as free.
      return {
        status: "recovery_required",
        lockDirectory: directory,
        reason: "ERR_PROFILE_OWNER_MISSING",
      }
    }
    return {
      status: "recovery_required",
      lockDirectory: directory,
      reason: "ERR_PROFILE_OWNER_UNREADABLE",
      cause: error,
    }
  }

  let parsed
  try {
    parsed = JSON.parse(contents)
  } catch (error) {
    return {
      status: "recovery_required",
      lockDirectory: directory,
      reason: "ERR_PROFILE_OWNER_CORRUPT",
      cause: error,
    }
  }
  const validation = validateOwnerRecord(parsed)
  if (!validation.valid) {
    return {
      status: "recovery_required",
      lockDirectory: directory,
      reason: "ERR_PROFILE_OWNER_INVALID",
      detail: validation.reason,
      ...(Number.isInteger(parsed?.schemaVersion) &&
      parsed.schemaVersion > PROFILE_OWNERSHIP_SCHEMA_VERSION
        ? { futureSchemaVersion: parsed.schemaVersion }
        : {}),
    }
  }
  return { status: "held", lockDirectory: directory, owner: validation.owner }
}

async function writeOwnerRecord(directory, owner, { fsImpl = fs } = {}) {
  const temporaryPath = join(directory, `${PROFILE_OWNER_FILE}.${process.pid}.${owner.token}.tmp`)
  const handle = await fsImpl.open(temporaryPath, "wx", 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(owner)}\n`, "utf8")
    await handle.sync()
  } finally {
    await handle.close()
  }

  try {
    await replaceWithRetry(temporaryPath, join(directory, PROFILE_OWNER_FILE), { fsImpl })
  } catch (error) {
    await fsImpl.rm(temporaryPath, { force: true }).catch(() => {})
    throw error
  }

  // The tenure is only durable once the directory entry itself is on disk.
  // Directory fsync is best-effort: some platforms/filesystems cannot fsync a
  // directory handle opened read-only (Windows FlushFileBuffers requires write
  // access), and refusing ownership there would degrade every durable Board to
  // in-memory. The rename itself is already atomic.
  const directoryHandle = await fsImpl.open(directory, "r")
  try {
    await directoryHandle.sync()
  } catch {
    // Directory fsync is unsupported on some platforms/filesystems.
  } finally {
    await directoryHandle.close()
  }
}

async function releaseLegacyLock(legacyLock) {
  if (!legacyLock || typeof legacyLock.release !== "function") return
  await legacyLock.release()
}

/**
 * Claim an operator-confirmed recovery with an atomic `mkdir`.
 *
 * A directory rename is not a lock: Windows `MoveFileExW` can report success for
 * both racers, and a cross-directory directory move may be implemented as
 * copy + delete, so both "winners" can even observe their own quarantine
 * directory afterwards. `mkdir` is atomic on every supported platform and gives
 * every loser `EEXIST`, which is the property a claim actually needs.
 *
 * A claim left behind by a crashed recoverer names its owner, so the next
 * operator-confirmed attempt clears a dead claim instead of blocking forever. A
 * claim owned by another live process (or by a host whose PID cannot be
 * checked) is reported as a raced recovery, never silently stolen.
 */
async function claimProfileRecovery({
  directory,
  fsImpl = fs,
  pid = process.pid,
  hostname = os.hostname(),
  processAlive = defaultProcessAlive,
  idGenerator = randomUUID,
  clock,
  staleRetry = false,
} = {}) {
  const claimDirectory = `${directory}${PROFILE_RECOVERY_CLAIM_SUFFIX}`
  try {
    await fsImpl.mkdir(claimDirectory, { recursive: false })
  } catch (error) {
    if (error.code !== "EEXIST") throw error

    const observed = await inspectProfileOwnership(claimDirectory, { fsImpl })
    const retry = () =>
      claimProfileRecovery({
        directory,
        fsImpl,
        pid,
        hostname,
        processAlive,
        idGenerator,
        clock,
        staleRetry: true,
      })

    // The previous claim finished between our mkdir and this read.
    if (observed.status === "free" && !staleRetry) return retry()

    // A claim from another live writer, or from a host whose PID cannot be
    // checked, is never stolen: the operator's window covers this host only.
    let heldByLiveOwner =
      observed.status === "held"
        ? observed.owner.hostname !== hostname || Boolean(processAlive(observed.owner.pid))
        : false

    // A brand-new claim directory whose owner record is not written yet is a
    // recoverer in flight, not a crash: mkdir and the owner record are two
    // syscalls, and stealing that window is exactly the double-winner bug this
    // claim exists to prevent.
    if (!heldByLiveOwner && observed.status !== "held") {
      const ageMs = await claimAgeMs(claimDirectory, fsImpl, normalizeClock(clock)())
      if (ageMs < PROFILE_RECOVERY_CLAIM_GRACE_MS) heldByLiveOwner = true
    }

    // A crashed recoverer leaves a claim that names no live owner. The operator
    // already confirmed that nothing is writing, so clearing it is safe; the
    // single retry keeps a pathological loop from becoming an infinite one.
    if (!heldByLiveOwner && !staleRetry) {
      await fsImpl.rm(claimDirectory, { recursive: true, force: true }).catch(() => {})
      return retry()
    }

    throw new ProfileOwnershipError(
      PROFILE_OWNERSHIP_CODES.RECOVERY_RACED,
      "Another recovery operation already claimed the profile tenure",
      {
        lockDirectory: directory,
        claimDirectory,
        ...(observed.owner === undefined ? {} : { holder: observed.owner }),
        ...(observed.reason === undefined ? {} : { claimReason: observed.reason }),
      }
    )
  }

  try {
    await writeOwnerRecord(
      claimDirectory,
      {
        schemaVersion: PROFILE_OWNERSHIP_SCHEMA_VERSION,
        protocol: PROFILE_OWNERSHIP_PROTOCOL,
        pid,
        hostname,
        acquiredAt: new Date(normalizeClock(clock)()).toISOString(),
        token: idGenerator(),
      },
      { fsImpl }
    )
  } catch (error) {
    await fsImpl.rm(claimDirectory, { recursive: true, force: true }).catch(() => {})
    throw error
  }
  return claimDirectory
}

function notOwnerResult(lockDirectory, owner, reason) {
  return {
    status: "not_owner",
    owned: false,
    durable: false,
    lockDirectory,
    ...(owner === undefined ? {} : { owner }),
    ...(reason === undefined ? {} : { reason }),
  }
}

function createOwnershipHandle({ lockDirectory, owner, legacyLock, fsImpl }) {
  let state = "owned"
  let releasePromise
  const inFlight = new Set()
  const handleTouched = new Set()

  function ownershipLost(message) {
    state = "lost"
    return new ProfileOwnershipError(PROFILE_OWNERSHIP_CODES.OWNERSHIP_LOST, message, {
      lockDirectory,
      ownerToken: owner.token,
    })
  }

  const handle = {
    status: "owned",
    owned: true,
    durable: true,
    lockDirectory,
    owner: Object.freeze({ ...owner }),
    get admissionOpen() {
      return state === "owned"
    },
    get currentState() {
      return state
    },
    assertOwned() {
      if (state === "owned") return
      if (state === "lost") throw ownershipLost("Profile ownership was lost")
      throw new ProfileOwnershipError(
        PROFILE_OWNERSHIP_CODES.NOT_OWNER,
        `Profile ownership is not open for admission (state: ${state})`,
        { lockDirectory }
      )
    },
    async verify() {
      if (state !== "owned") handle.assertOwned()
      let inspected
      try {
        inspected = await inspectProfileOwnership(lockDirectory, { fsImpl })
      } catch (error) {
        throw ownershipLost(`Profile ownership could not be verified: ${error.message}`)
      }
      if (
        inspected.status !== "held" ||
        inspected.owner?.token !== owner.token ||
        inspected.owner?.pid !== owner.pid
      ) {
        throw ownershipLost("Profile tenure no longer names this writer")
      }
      return true
    },
    /**
     * Admit one mutation. Ownership covers operation admission, temp write,
     * fsync, atomic replace, directory fsync, flush, and readback: callers hold
     * this admission across the complete commit rather than releasing it early.
     */
    admit(operation) {
      if (typeof operation !== "function") {
        throw new TypeError("admit requires an operation function")
      }
      handle.assertOwned()
      const promise = Promise.resolve().then(operation)
      const tracked = promise.finally(() => {
        inFlight.delete(tracked)
        handleTouched.delete(tracked)
      })
      inFlight.add(tracked)
      handleTouched.add(tracked)
      return tracked
    },
    async close({ drain } = {}) {
      if (releasePromise) return releasePromise
      if (state === "closed") return
      state = "closing"
      releasePromise = (async () => {
        let failure
        try {
          if (typeof drain === "function") await drain()
        } catch (error) {
          failure = error
        }
        while (inFlight.size > 0) {
          await Promise.allSettled([...inFlight])
        }

        try {
          const inspected = await inspectProfileOwnership(lockDirectory, { fsImpl })
          if (inspected.owner?.token === owner.token) {
            await fsImpl.rm(lockDirectory, { recursive: true, force: true })
          }
        } catch (error) {
          failure ??= error
        }
        // Acquisition order is legacy lock then tenure; release is reversed.
        try {
          await releaseLegacyLock(legacyLock)
        } catch (error) {
          failure ??= error
        }
        state = "closed"
        if (failure) throw failure
      })()
      return releasePromise
    },
  }

  return handle
}

/**
 * Claim durable profile ownership with an atomic `mkdir` tenure.
 *
 * There is deliberately no stale-takeover branch: a pre-existing tenure returns
 * `not_owner`, and an unreadable one returns read-only `recovery_required` until
 * an operator confirms a quiescent maintenance window.
 *
 * `legacyLock` supports Pi's dual-lock ordering: the legacy lock file is claimed
 * first, then the tenure directory. Only holding both is durable ownership; a
 * failed tenure releases the legacy lock immediately and releases in reverse
 * order on close.
 */
export async function acquireProfileOwnership({
  lockDirectory,
  legacyLock,
  pid = process.pid,
  hostname = os.hostname(),
  clock,
  fsImpl = fs,
  idGenerator = randomUUID,
} = {}) {
  if (!isNonEmptyString(lockDirectory)) {
    throw new TypeError("acquireProfileOwnership requires a lockDirectory")
  }
  const directory = resolve(lockDirectory)
  const now = normalizeClock(clock)

  let claimedLegacy
  if (legacyLock) {
    if (typeof legacyLock.claim !== "function") {
      throw new TypeError("legacyLock must provide claim()")
    }
    const published = await legacyLock.claim()
    if (!published?.owned) {
      return notOwnerResult(
        directory,
        published?.owner,
        published?.reason ?? "legacy lock is held by another writer"
      )
    }
    claimedLegacy = legacyLock
  }

  try {
    await fsImpl.mkdir(dirname(directory), { recursive: true })
    await fsImpl.mkdir(directory, { recursive: false })
  } catch (error) {
    await releaseLegacyLock(claimedLegacy)
    if (error.code === "EEXIST") {
      const inspected = await inspectProfileOwnership(directory, { fsImpl })
      if (inspected.status === "held") {
        return notOwnerResult(directory, inspected.owner, "profile tenure is held")
      }
      return {
        status: "recovery_required",
        owned: false,
        durable: false,
        readOnly: true,
        lockDirectory: directory,
        reason: inspected.reason,
        ...(inspected.detail === undefined ? {} : { detail: inspected.detail }),
        ...(inspected.cause === undefined ? {} : { cause: inspected.cause }),
      }
    }
    throw error
  }

  const owner = {
    schemaVersion: PROFILE_OWNERSHIP_SCHEMA_VERSION,
    protocol: PROFILE_OWNERSHIP_PROTOCOL,
    pid,
    hostname,
    acquiredAt: new Date(now()).toISOString(),
    token: idGenerator(),
  }

  try {
    await writeOwnerRecord(directory, owner, { fsImpl })
  } catch (error) {
    await fsImpl.rm(directory, { recursive: true, force: true }).catch(() => {})
    await releaseLegacyLock(claimedLegacy)
    throw error
  }

  return createOwnershipHandle({
    lockDirectory: directory,
    owner,
    legacyLock: claimedLegacy,
    fsImpl,
  })
}

/**
 * Operator-only recovery of an unreadable/stale tenure. The caller must have
 * confirmed externally that every possible writer stopped; no model approval or
 * automatic path reaches this function. Renaming the directory first guarantees
 * a single recoverer, so two concurrent operators cannot both "recover".
 */
export async function recoverProfileOwnership({
  lockDirectory,
  confirmQuiescent,
  operator,
  clock,
  fsImpl = fs,
  pid = process.pid,
  hostname = os.hostname(),
  processAlive = defaultProcessAlive,
  idGenerator = randomUUID,
} = {}) {
  if (!isNonEmptyString(lockDirectory)) {
    throw new TypeError("recoverProfileOwnership requires a lockDirectory")
  }
  if (confirmQuiescent !== true) {
    throw new ProfileOwnershipError(
      PROFILE_OWNERSHIP_CODES.MAINTENANCE_WINDOW_REQUIRED,
      "Profile recovery requires an externally confirmed quiescent maintenance window",
      { lockDirectory }
    )
  }
  if (!isNonEmptyString(operator)) {
    throw new ProfileOwnershipError(
      PROFILE_OWNERSHIP_CODES.MAINTENANCE_WINDOW_REQUIRED,
      "Profile recovery requires a named external operator",
      { lockDirectory }
    )
  }

  const directory = resolve(lockDirectory)
  const inspected = await inspectProfileOwnership(directory, { fsImpl })
  if (inspected.status === "free") {
    return { recovered: false, reason: "free", lockDirectory: directory }
  }

  const claimDirectory = await claimProfileRecovery({
    directory,
    fsImpl,
    pid,
    hostname,
    processAlive,
    idGenerator,
    clock,
  })
  try {
    // The pre-claim inspection is advisory: another recoverer may have finished
    // between that read and the claim. Re-read under the claim so a "free"
    // result is reported as such instead of deleting something that is gone.
    const current = await inspectProfileOwnership(directory, { fsImpl })
    if (current.status === "free") {
      return { recovered: false, reason: "free", lockDirectory: directory }
    }
    await fsImpl.rm(directory, { recursive: true, force: true })
    return {
      recovered: true,
      lockDirectory: directory,
      previousOwner: current.owner ?? inspected.owner,
      previousStatus: current.status,
    }
  } finally {
    try {
      await fsImpl.rm(claimDirectory, { recursive: true, force: true })
    } catch {
      // A leftover claim is recoverable by the next operator-confirmed attempt.
    }
  }
}

export const PROFILE_WRITER_MARKER = "profile-writer.json"

function writerMarkerPath(boardPath) {
  return join(dirname(resolve(boardPath)), PROFILE_WRITER_MARKER)
}

/**
 * Inspect the durable Board and the sidecar writer marker. A Board without a
 * marker was produced by a legacy writer; a different protocol is a downgrade.
 */
export async function inspectProfileWriter({ boardPath, fsImpl = fs } = {}) {
  if (typeof boardPath !== "string" || boardPath.length === 0) {
    throw new TypeError("inspectProfileWriter requires a boardPath")
  }
  const markerPath = writerMarkerPath(boardPath)
  let hasBoard = false
  try {
    const stat = await fsImpl.stat(resolve(boardPath))
    hasBoard = stat.isFile()
  } catch (error) {
    if (error.code !== "ENOENT") return { hasBoard: true, protocol: undefined, unreadable: true }
  }
  let marker
  try {
    marker = JSON.parse(await fsImpl.readFile(markerPath, "utf8"))
  } catch (error) {
    if (error.code !== "ENOENT") return { hasBoard, protocol: undefined, unreadable: true }
  }
  return {
    hasBoard,
    markerPath,
    protocol: typeof marker?.protocol === "string" ? marker.protocol : undefined,
    markerHost: typeof marker?.host === "string" ? marker.host : undefined,
  }
}

/** Persist this process's writer protocol next to the Board after ownership wins. */
export async function writeProfileWriterMarker({ boardPath, host, clock, fsImpl = fs } = {}) {
  if (typeof boardPath !== "string" || boardPath.length === 0) {
    throw new TypeError("writeProfileWriterMarker requires a boardPath")
  }
  const markerPath = writerMarkerPath(boardPath)
  await fsImpl.mkdir(dirname(markerPath), { recursive: true })
  const temporary = `${markerPath}.${process.pid}.${randomUUID()}.tmp`
  const handle = await fsImpl.open(temporary, "wx", 0o600)
  try {
    await handle.writeFile(
      `${JSON.stringify({
        schemaVersion: PROFILE_OWNERSHIP_SCHEMA_VERSION,
        protocol: PROFILE_OWNERSHIP_PROTOCOL,
        host: host ?? "unknown",
        updatedAt: new Date(normalizeClock(clock)()).toISOString(),
      })}\n`,
      "utf8"
    )
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await replaceWithRetry(temporary, markerPath, { fsImpl })
  } catch (error) {
    await fsImpl.rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  return markerPath
}

/**
 * Enforce the upgrade/downgrade boundary at host startup. A legacy Board (no
 * writer marker) or a different writer protocol needs an externally confirmed
 * maintenance window before this process may become the durable writer.
 */
export async function assertProfileWriterWindow({
  boardPath,
  host,
  confirmMaintenanceWindow,
  fsImpl = fs,
} = {}) {
  const inspected = await inspectProfileWriter({ boardPath, fsImpl })
  const gate = assertWriterWindow({
    host,
    existing: {
      protocol: inspected.protocol,
      hasBoard: inspected.hasBoard,
    },
    target: { protocol: PROFILE_OWNERSHIP_PROTOCOL },
    confirmMaintenanceWindow,
  })
  return { ...inspected, gate }
}

/**
 * Refuse mixed-version concurrent writers. OpenCode and DSH have no compatible
 * cross-process lock in older releases, so both upgrading (legacy writer to
 * tenure writer) and downgrading (tenure writer to legacy writer) require a
 * maintenance window with every writer stopped. Pi uses its dual lock instead.
 */
export function assertWriterWindow({
  host,
  existing = { protocol: undefined, hasBoard: false },
  target = { protocol: PROFILE_OWNERSHIP_PROTOCOL },
  confirmMaintenanceWindow,
} = {}) {
  const existingProtocol = existing?.protocol
  const targetProtocol = target?.protocol
  const needsWindow =
    existing?.hasBoard === true
      ? existingProtocol !== targetProtocol || existingProtocol === undefined
      : existingProtocol !== undefined && existingProtocol !== targetProtocol

  if (!needsWindow) return { upgradeRequired: false, downgradeRequired: false }
  if (confirmMaintenanceWindow === true) {
    return {
      upgradeRequired:
        existingProtocol === undefined && targetProtocol === PROFILE_OWNERSHIP_PROTOCOL,
      downgradeRequired:
        existingProtocol === PROFILE_OWNERSHIP_PROTOCOL &&
        targetProtocol !== PROFILE_OWNERSHIP_PROTOCOL,
      confirmed: true,
    }
  }
  throw new ProfileOwnershipError(
    PROFILE_OWNERSHIP_CODES.UNSUPPORTED_WRITER,
    `Mixed-version ${host ?? "host"} profile writers are unsupported without a confirmed maintenance window`,
    {
      host,
      existingProtocol,
      targetProtocol,
      reason: PROFILE_OWNERSHIP_CODES.MAINTENANCE_WINDOW_REQUIRED,
    }
  )
}

const processRuntimes = new Map()

/**
 * One refcounted runtime per profile path in this process. A second runtime for
 * the same path joins the first instead of opening a second durable Board or
 * fighting over the tenure directory.
 */
export function acquireProcessProfileRuntime(key, factory) {
  if (!isNonEmptyString(key)) throw new TypeError("profile runtime key must be a non-empty string")
  if (typeof factory !== "function") throw new TypeError("factory must be a function")
  const existing = processRuntimes.get(key)
  if (existing) {
    existing.refs += 1
    return Promise.resolve(existing.runtime).then((runtime) => ({
      runtime,
      reused: true,
      release: releaseOnce(existing),
    }))
  }

  const entry = { refs: 1, runtime: undefined, settledRuntime: undefined, released: false }
  entry.runtime = Promise.resolve().then(factory)
  entry.runtime.then(
    (runtime) => {
      entry.settledRuntime = runtime
    },
    () => {}
  )
  processRuntimes.set(key, entry)

  const failed = (error) => {
    if (processRuntimes.get(key) === entry) processRuntimes.delete(key)
    throw error
  }
  // Observe the factory failure to avoid an unhandled rejection while still
  // surfacing the same error to every awaiting caller.
  entry.runtime.catch(failed).catch(() => {})

  return entry.runtime.then(
    (runtime) => ({ runtime, reused: false, release: releaseOnce(entry) }),
    (error) => {
      if (processRuntimes.get(key) === entry) processRuntimes.delete(key)
      throw error
    }
  )
}

function releaseOnce(entry) {
  let released = false
  return async () => {
    if (released) return
    released = true
    entry.refs -= 1
    if (entry.refs > 0) return
    for (const [key, candidate] of processRuntimes) {
      if (candidate === entry) processRuntimes.delete(key)
    }
    // A settled runtime is disposed synchronously so a host effect disposal
    // observes admission closure in the same turn.
    const runtime = entry.settledRuntime ?? (await entry.runtime)
    await runtime?.dispose?.()
    entry.released = true
  }
}
