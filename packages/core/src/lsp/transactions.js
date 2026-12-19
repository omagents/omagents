/**
 * Durable LSP transaction journal.
 *
 * Every authorized WorkspaceEdit / file rename is recorded before the first
 * workspace mutation. The journal is the only durable source of truth for the
 * root transaction phase, per-operation intent/identity/hash, notification
 * intents, and the token/grant consumption boundary.
 *
 * State machine:
 *
 *   prepared -> authorized -> applying -> applied | partial
 *   applying | applied -> rolling_back -> rolled_back | rollback_failed
 *   anything unresolved -> recovery_required -> resolved
 *
 * A terminal journal is resolved only when it carries `resolvedAt` and every
 * notification intent is `sent` or `resynced` with an empty `resyncRequired`
 * set. A host restart never replays a mutation or a notification; it only
 * classifies durable evidence and, where required, hands control to a
 * grant-backed recovery decision.
 */

import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { boundedString, stableStringify } from "./results.js"

export const LSP_TRANSACTION_SCHEMA_VERSION = 1

export const LSP_TRANSACTION_PHASES = Object.freeze([
  "prepared",
  "authorized",
  "applying",
  "applied",
  "partial",
  "rolling_back",
  "rolled_back",
  "rollback_failed",
  "recovery_required",
  "resolved",
])

export const LSP_OPERATION_KINDS = Object.freeze(["replace", "create", "delete", "rename"])

export const LSP_OPERATION_STATES = Object.freeze([
  "pending",
  "staged",
  "backed_up",
  "applying",
  "applied",
  "failed",
  "unknown",
  "rolling_back",
  "rolled_back",
  "rollback_failed",
])

export const LSP_NOTIFICATION_STATES = Object.freeze([
  "pending",
  "sent",
  "failed",
  "unknown",
  "resynced",
])

export const LSP_TRANSACTION_OUTCOMES = Object.freeze([
  "accepted-applied",
  "accepted-partial",
  "accepted-rollback",
  "aborted-before-mutation",
])

export const LSP_TRANSACTION_LIMITS = Object.freeze({
  maxUnresolvedPerRoot: 64,
  gcRetentionMs: 7 * 24 * 60 * 60 * 1000,
  maxJournalBytes: 4 * 1024 * 1024,
})

export const LSP_TRANSACTION_ERROR_CODES = Object.freeze({
  NOT_FOUND: "ERR_LSP_TRANSACTION_NOT_FOUND",
  BUSY: "ERR_LSP_TRANSACTION_BUSY",
  CAPACITY: "ERR_LSP_TRANSACTION_CAPACITY",
  INVALID: "ERR_LSP_TRANSACTION_INVALID",
  CONFLICT: "ERR_LSP_TRANSACTION_CONFLICT",
  UNSUPPORTED: "ERR_LSP_TRANSACTION_UNSUPPORTED",
  UNAUTHORIZED: "ERR_LSP_TRANSACTION_UNAUTHORIZED",
  ALREADY_CONSUMED: "ERR_LSP_TRANSACTION_ALREADY_CONSUMED",
  ROLLBACK_FAILED: "ERR_LSP_TRANSACTION_ROLLBACK_FAILED",
  RECOVERY_REQUIRED: "ERR_LSP_TRANSACTION_RECOVERY_REQUIRED",
  CORRUPT: "ERR_LSP_TRANSACTION_CORRUPT",
})

export class LspTransactionError extends Error {
  constructor(code, message, { retryable = false, details, cause } = {}) {
    super(boundedString(message, 4096))
    this.name = "LspTransactionError"
    this.code = code
    this.retryable = retryable
    if (details !== undefined) this.details = details
    if (cause !== undefined) this.cause = cause
  }
}

const PHASE_SET = new Set(LSP_TRANSACTION_PHASES)
const OPERATION_KIND_SET = new Set(LSP_OPERATION_KINDS)
const OPERATION_STATE_SET = new Set(LSP_OPERATION_STATES)
const NOTIFICATION_STATE_SET = new Set(LSP_NOTIFICATION_STATES)
const OUTCOME_SET = new Set(LSP_TRANSACTION_OUTCOMES)
const TERMINAL_NOTIFICATION_STATES = new Set(["sent", "resynced"])

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex")
}

function randomId(bytes = 24) {
  return randomBytes(bytes).toString("hex")
}

function invalid(message, details) {
  return new LspTransactionError(LSP_TRANSACTION_ERROR_CODES.INVALID, message, { details })
}

function corrupt(message, details) {
  return new LspTransactionError(LSP_TRANSACTION_ERROR_CODES.CORRUPT, message, { details })
}

function notFound(transactionId) {
  return new LspTransactionError(
    LSP_TRANSACTION_ERROR_CODES.NOT_FOUND,
    "No authorized LSP transaction exists for this identity",
    { details: { transactionId: typeof transactionId === "string" ? transactionId : undefined } }
  )
}

function busy(message = "another root transaction holds the LSP transaction lock") {
  return new LspTransactionError(LSP_TRANSACTION_ERROR_CODES.BUSY, message, {
    retryable: true,
  })
}

/** Every journal/root-lock/staging location for one canonical root. */
export function lspTransactionPaths(root) {
  if (typeof root !== "string" || !path.isAbsolute(root)) {
    throw new TypeError("an LSP transaction journal requires an absolute root")
  }
  const base = path.join(path.resolve(root), ".omagents", "lsp", "transactions")
  return Object.freeze({
    root: path.resolve(root),
    base,
    lockDirectory: path.join(base, "root.lock"),
    lockOwner: path.join(base, "root.lock", "owner.json"),
    journalDirectory: base,
    stagingDirectory: base,
  })
}

export function transactionJournalPath(root, transactionId) {
  return path.join(lspTransactionPaths(root).journalDirectory, `${transactionId}.json`)
}

function normalizeNotificationIntents(intents) {
  if (intents === undefined) return []
  if (!Array.isArray(intents)) throw invalid("notificationIntents must be an array")
  return intents.map((intent) => {
    if (!isObject(intent) || typeof intent.server !== "string" || intent.server.length === 0) {
      throw invalid("a notification intent requires a server")
    }
    const state = intent.state ?? "pending"
    if (!NOTIFICATION_STATE_SET.has(state)) {
      throw invalid("the notification intent state is not supported")
    }
    return { server: intent.server, state }
  })
}

function normalizeOperationState(state) {
  return OPERATION_STATE_SET.has(state) ? state : "pending"
}

function normalizeOperations(operations) {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw invalid("an LSP transaction requires at least one operation")
  }
  return operations.map((operation, index) => {
    if (!isObject(operation)) throw invalid("an operation must be an object")
    const kind = operation.kind
    if (!OPERATION_KIND_SET.has(kind)) throw invalid("the operation kind is not supported")
    if (!nonEmptyString(operation.source) || !path.isAbsolute(operation.source)) {
      throw invalid("an operation requires an absolute source path")
    }
    if (
      operation.destination !== undefined &&
      (!nonEmptyString(operation.destination) || !path.isAbsolute(operation.destination))
    ) {
      throw invalid("an operation destination must be an absolute path")
    }
    if (kind === "rename" && operation.destination === undefined) {
      throw invalid("a rename operation requires a destination")
    }
    return {
      id:
        typeof operation.id === "string" && operation.id.length > 0 ? operation.id : `op-${index}`,
      kind,
      source: path.resolve(operation.source),
      ...(operation.destination === undefined
        ? {}
        : { destination: path.resolve(operation.destination) }),
      expectedHashes: isObject(operation.expectedHashes) ? { ...operation.expectedHashes } : {},
      expectedIdentities: isObject(operation.expectedIdentities)
        ? { ...operation.expectedIdentities }
        : {},
      mode: Number.isInteger(operation.mode) ? operation.mode : 0o644,
      stagingPath: typeof operation.stagingPath === "string" ? operation.stagingPath : null,
      ...(typeof operation.stagingHash === "string" ? { stagingHash: operation.stagingHash } : {}),
      ...(isObject(operation.stagingIdentity)
        ? { stagingIdentity: { ...operation.stagingIdentity } }
        : {}),
      ...(Number.isInteger(operation.stagingMode) ? { stagingMode: operation.stagingMode } : {}),
      backupPath: typeof operation.backupPath === "string" ? operation.backupPath : null,
      ...(typeof operation.backupHash === "string" ? { backupHash: operation.backupHash } : {}),
      ...(isObject(operation.backupIdentity)
        ? { backupIdentity: { ...operation.backupIdentity } }
        : {}),
      ...(Number.isInteger(operation.backupMode) ? { backupMode: operation.backupMode } : {}),
      state: normalizeOperationState(operation.state),
      ...(typeof operation.afterHash === "string" ? { afterHash: operation.afterHash } : {}),
      ...(isObject(operation.afterIdentity)
        ? { afterIdentity: { ...operation.afterIdentity } }
        : {}),
    }
  })
}

function normalizeJournal(raw) {
  if (!isObject(raw)) throw corrupt("the LSP transaction journal is not an object")
  if (raw.schemaVersion !== LSP_TRANSACTION_SCHEMA_VERSION) {
    throw corrupt("the LSP transaction journal schema version is not supported")
  }
  if (!nonEmptyString(raw.transactionId)) throw corrupt("the journal has no transaction id")
  if (!PHASE_SET.has(raw.phase)) throw corrupt("the journal phase is not supported")
  if (!nonEmptyString(raw.tokenHash)) throw corrupt("the journal has no token hash")
  if (!nonEmptyString(raw.root) || !path.isAbsolute(raw.root)) {
    throw corrupt("the journal has no absolute root")
  }
  if (!isObject(raw.principal)) throw corrupt("the journal has no principal")
  for (const field of ["host", "profileId", "sessionId"]) {
    if (!nonEmptyString(raw.principal[field])) throw corrupt(`the principal has no ${field}`)
  }
  return {
    schemaVersion: LSP_TRANSACTION_SCHEMA_VERSION,
    transactionId: raw.transactionId,
    tokenHash: raw.tokenHash,
    principal: {
      host: raw.principal.host,
      profileId: raw.principal.profileId,
      sessionId: raw.principal.sessionId,
      kind:
        typeof raw.principal.kind === "string" && raw.principal.kind.length > 0
          ? raw.principal.kind
          : "local",
    },
    sessionId: nonEmptyString(raw.sessionId) ? raw.sessionId : raw.principal.sessionId,
    root: path.resolve(raw.root),
    configGeneration: nonEmptyString(raw.configGeneration) ? raw.configGeneration : null,
    serverGeneration: isObject(raw.serverGeneration) ? { ...raw.serverGeneration } : {},
    operationKind: nonEmptyString(raw.operationKind) ? raw.operationKind : "workspace-edit",
    editDigest: nonEmptyString(raw.editDigest) ? raw.editDigest : null,
    grantDigest: nonEmptyString(raw.grantDigest) ? raw.grantDigest : null,
    operations: normalizeOperations(raw.operations),
    notificationIntents: normalizeNotificationIntents(raw.notificationIntents),
    reverseNotificationIntents: normalizeNotificationIntents(raw.reverseNotificationIntents),
    phase: raw.phase,
    ...(OUTCOME_SET.has(raw.outcome) ? { outcome: raw.outcome } : {}),
    ...(Number.isFinite(raw.resolvedAt) ? { resolvedAt: raw.resolvedAt } : {}),
    ...(nonEmptyString(raw.recoveryReason) ? { recoveryReason: raw.recoveryReason } : {}),
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : 0,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    journalRevision:
      Number.isInteger(raw.journalRevision) && raw.journalRevision >= 0 ? raw.journalRevision : 0,
    resyncRequired: Array.isArray(raw.resyncRequired)
      ? [...new Set(raw.resyncRequired.filter(nonEmptyString))]
      : [],
    ...(isObject(raw.selected) ? { selected: { ...raw.selected } } : {}),
  }
}

/** All notification intents, in stable order, including reverse intents. */
export function allNotificationIntents(journal) {
  return [...(journal.notificationIntents ?? []), ...(journal.reverseNotificationIntents ?? [])]
}

/**
 * The single resolved predicate. Anything else blocks new writes on this root.
 */
export function isJournalResolved(journal) {
  if (!isObject(journal)) return false
  if (!["applied", "rolled_back", "resolved"].includes(journal.phase)) return false
  if (!Number.isFinite(journal.resolvedAt)) return false
  if (Array.isArray(journal.resyncRequired) && journal.resyncRequired.length > 0) return false
  if (
    (journal.reverseNotificationIntents ?? []).some((intent) => intent.state === "resynced") &&
    !Number.isFinite(journal.selected?.reverseSyncRevision)
  ) {
    return false
  }
  return allNotificationIntents(journal).every((intent) =>
    TERMINAL_NOTIFICATION_STATES.has(intent.state)
  )
}

export function blocksNewWrites(journal) {
  if (!isJournalResolved(journal)) {
    return true
  }
  return false
}

function cloneJournal(journal) {
  return JSON.parse(JSON.stringify(journal))
}

/**
 * Normalize every non-terminal notification intent to `unknown` and require a
 * resync. `sent`/`resynced` never regress.
 */
function normalizeIntentsForRecovery(journal, resyncRequired) {
  let changed = false
  const next = []
  for (const intent of journal.notificationIntents) {
    if (intent.state === "sent" || intent.state === "resynced") {
      next.push(intent)
      continue
    }
    if (intent.state !== "unknown") changed = true
    next.push({ server: intent.server, state: "unknown" })
    if (!resyncRequired.has(intent.server)) {
      resyncRequired.add(intent.server)
      changed = true
    }
  }
  journal.notificationIntents = next
  return changed
}

function normalizeReverseIntentsForRecovery(journal, resyncRequired) {
  const next = []
  for (const intent of journal.reverseNotificationIntents ?? []) {
    if (intent.state === "sent" || intent.state === "resynced") {
      next.push(intent)
      continue
    }
    next.push({ server: intent.server, state: "unknown" })
    resyncRequired.add(intent.server)
  }
  journal.reverseNotificationIntents = next
}

/**
 * Pure startup transition for one durable journal. The caller applies staging
 * cleanup and persistence decisions; this function only classifies.
 */
export function transitionOnStartup(journal, { now = Date.now() } = {}) {
  const next = cloneJournal(journal)
  if (isJournalResolved(next)) return { journal: next, changed: false, cleanupStaging: false }

  const snapshot = (value) =>
    JSON.stringify({
      phase: value.phase,
      outcome: value.outcome ?? null,
      resolvedAt: value.resolvedAt ?? null,
      recoveryReason: value.recoveryReason ?? null,
      notificationIntents: value.notificationIntents,
      reverseNotificationIntents: value.reverseNotificationIntents ?? [],
      resyncRequired: [...(value.resyncRequired ?? [])].sort(),
      operationStates: value.operations.map((operation) => operation.state),
      reverseSyncRevision: value.selected?.reverseSyncRevision ?? null,
    })
  const beforeSnapshot = snapshot(next)
  const resyncRequired = new Set(next.resyncRequired ?? [])
  let changed = false
  const intents = [...next.notificationIntents, ...(next.reverseNotificationIntents ?? [])]
  const hasIntents = intents.length > 0

  if (hasIntents) {
    if (normalizeIntentsForRecovery(next, resyncRequired)) changed = true
    if (next.reverseNotificationIntents?.length > 0) {
      normalizeReverseIntentsForRecovery(next, resyncRequired)
    }
  }

  let cleanupStaging = false
  switch (next.phase) {
    case "prepared":
    case "authorized": {
      if (intents.length === 0) {
        next.phase = "rolled_back"
        next.outcome = "aborted-before-mutation"
        next.resolvedAt = now
        changed = true
        cleanupStaging = true
      } else {
        next.phase = "recovery_required"
        next.recoveryReason = "mutation-outcome-unknown"
        delete next.outcome
        delete next.resolvedAt
        changed = true
      }
      break
    }
    case "applying":
    case "rolling_back": {
      next.phase = "recovery_required"
      next.recoveryReason = "mutation-outcome-unknown"
      delete next.outcome
      delete next.resolvedAt
      changed = true
      break
    }
    case "partial":
    case "rollback_failed": {
      next.recoveryReason = "mutation-outcome-unknown"
      delete next.resolvedAt
      changed = true
      break
    }
    case "recovery_required": {
      next.recoveryReason = next.recoveryReason ?? "mutation-outcome-unknown"
      delete next.resolvedAt
      changed = true
      break
    }
    case "applied":
    case "rolled_back": {
      // A durable mutation decision is not a durable resolution. Even when all
      // notifications settle, only a grant-backed accept/rollback may write
      // `resolvedAt`; startup never resolves on the host's behalf.
      delete next.resolvedAt
      next.recoveryReason =
        resyncRequired.size > 0 ? "notification-resync-required" : "recovery-decision-required"
      changed = true
      break
    }
    case "resolved": {
      // A resolved journal without the predicate (e.g. a lost resync record)
      // becomes recovery_required rather than silently unblocking writes.
      if (!isJournalResolved(next)) {
        next.phase = "recovery_required"
        delete next.resolvedAt
        changed = true
      }
      break
    }
    default:
      break
  }

  next.resyncRequired = [...resyncRequired].sort()
  const stateChanged = snapshot(next) !== beforeSnapshot
  if (stateChanged) {
    next.journalRevision = (next.journalRevision ?? 0) + 1
    next.updatedAt = now
  } else {
    // Reconciliation is idempotent: an unchanged journal keeps its revision so
    // an issued recovery grant stays valid.
    next.journalRevision = journal.journalRevision
    next.updatedAt = journal.updatedAt
  }
  return { journal: next, changed: stateChanged, cleanupStaging }
}

/** Workspace-relative path for a sanitized recovery DTO. */
export function relativeJournalPath(root, target) {
  if (typeof target !== "string") return undefined
  const relative = path.relative(root, target)
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    return undefined
  }
  return relative.split(path.sep).join("/")
}

function sanitizeObservedSide(side) {
  if (!isObject(side)) return { state: "unreadable", exists: false }
  return {
    state: side.state,
    exists: side.exists === true,
    ...(side.contentHash === undefined ? {} : { contentHash: side.contentHash }),
    ...(side.identity === undefined ? {} : { identity: side.identity }),
    ...(side.mode === undefined ? {} : { mode: side.mode }),
  }
}

/** Sanitized recovery DTO: no principal internals, staging or backup paths. */
export function sanitizeTransaction(journal, { current = [], artifacts = [] } = {}) {
  const dto = {
    schemaVersion: LSP_TRANSACTION_SCHEMA_VERSION,
    transactionId: journal.transactionId,
    phase: journal.phase,
    journalRevision: journal.journalRevision,
    operationKind: journal.operationKind,
    editDigest: journal.editDigest,
    createdAt: journal.createdAt,
    updatedAt: journal.updatedAt,
    operations: journal.operations.map((operation) => ({
      id: operation.id,
      kind: operation.kind,
      source: relativeJournalPath(journal.root, operation.source),
      ...(operation.destination === undefined
        ? {}
        : { destination: relativeJournalPath(journal.root, operation.destination) }),
      state: operation.state,
      ...(operation.expectedHashes?.source === undefined
        ? {}
        : { beforeHash: operation.expectedHashes.source }),
      ...(operation.afterHash === undefined ? {} : { afterHash: operation.afterHash }),
      ...(operation.expectedIdentities?.source === undefined
        ? {}
        : { beforeIdentity: operation.expectedIdentities.source }),
      ...(operation.afterIdentity === undefined ? {} : { afterIdentity: operation.afterIdentity }),
      mode: operation.mode,
      beforeMode: operation.mode,
    })),
    notifications: allNotificationIntents(journal).map((intent) => ({
      server: intent.server,
      state: intent.state,
    })),
    resyncRequired: [...(journal.resyncRequired ?? [])],
    current: current.map((entry) => ({
      id: entry.id,
      state: entry.state,
      source: sanitizeObservedSide(entry.source),
      ...(entry.destination === undefined
        ? {}
        : { destination: sanitizeObservedSide(entry.destination) }),
    })),
    ...(journal.outcome === undefined ? {} : { outcome: journal.outcome }),
    ...(journal.resolvedAt === undefined ? {} : { resolvedAt: journal.resolvedAt }),
    ...(journal.recoveryReason === undefined ? {} : { recoveryReason: journal.recoveryReason }),
    artifacts,
  }
  return dto
}

function lockOwnerIsAlive(owner) {
  if (!isObject(owner)) return true
  if (owner.hostname !== os.hostname()) return true
  if (!Number.isInteger(owner.pid) || owner.pid <= 0) return true
  if (owner.pid === process.pid) return true
  try {
    process.kill(owner.pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

function readJsonFile(file) {
  let text
  try {
    text = fs.readFileSync(file, "utf8")
  } catch (error) {
    if (error.code === "ENOENT") return undefined
    throw error
  }
  try {
    return JSON.parse(text)
  } catch {
    throw corrupt("the LSP transaction journal is not valid JSON")
  }
}

/**
 * Create the durable journal store for one canonical root.
 *
 * `fault(stage, context)` is a deterministic test seam used to make crash
 * boundaries exact; it can throw to simulate a crash after a durable write or
 * between a mutation and its record.
 */
export function createLspTransactions({
  root,
  host,
  clock = Date.now,
  pid = process.pid,
  hostname = os.hostname(),
  fault,
  limits = {},
} = {}) {
  if (typeof root !== "string" || !path.isAbsolute(root)) {
    throw new TypeError("an LSP transaction journal requires an absolute root")
  }
  if (typeof host !== "string" || host.length === 0) {
    throw new TypeError("an LSP transaction journal requires a host")
  }
  const canonicalRoot = path.resolve(root)
  const paths = lspTransactionPaths(canonicalRoot)
  const bounds = { ...LSP_TRANSACTION_LIMITS, ...limits }
  let activeLock

  function runFault(stage, context) {
    if (typeof fault === "function") fault(stage, context)
  }

  function ensureDirectories() {
    fs.mkdirSync(paths.journalDirectory, { recursive: true, mode: 0o700 })
  }

  function durableWrite(filePath, journal) {
    ensureDirectories()
    const temp = `${filePath}.tmp-${randomId(8)}`
    const content = Buffer.from(`${JSON.stringify(journal)}\n`, "utf8")
    if (content.length > bounds.maxJournalBytes) {
      throw new LspTransactionError(
        LSP_TRANSACTION_ERROR_CODES.CAPACITY,
        "the LSP transaction journal exceeds its byte bound"
      )
    }
    let fd
    try {
      fd = fs.openSync(
        temp,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
        0o600
      )
      let offset = 0
      while (offset < content.length) {
        offset += fs.writeSync(fd, content, offset, content.length - offset, offset)
      }
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = undefined
      runFault("after-journal-fsync", {
        transactionId: journal.transactionId,
        phase: journal.phase,
        revision: journal.journalRevision,
      })
      fs.renameSync(temp, filePath)
      runFault("after-journal-rename", {
        transactionId: journal.transactionId,
        phase: journal.phase,
        revision: journal.journalRevision,
      })
      const directoryFd = fs.openSync(
        paths.journalDirectory,
        fs.constants.O_RDONLY | fs.constants.O_DIRECTORY
      )
      try {
        fs.fsyncSync(directoryFd)
      } catch {
        // Directory fsync is unsupported on some platforms/filesystems
        // (Windows cannot fsync a directory handle opened read-only).
      } finally {
        fs.closeSync(directoryFd)
      }
      runFault("after-journal-directory-fsync", {
        transactionId: journal.transactionId,
        phase: journal.phase,
        revision: journal.journalRevision,
      })
    } catch (error) {
      try {
        fs.rmSync(temp, { force: true })
      } catch {
        // A crash leftover temp file is harmless.
      }
      throw error
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd)
        } catch {
          // The descriptor is already unusable.
        }
      }
    }
  }

  function list() {
    let names
    try {
      names = fs.readdirSync(paths.journalDirectory)
    } catch (error) {
      if (error.code === "ENOENT") return []
      throw error
    }
    const journals = []
    for (const name of names) {
      if (!/^[0-9a-f]{48}\.json$/.test(name)) continue
      const file = path.join(paths.journalDirectory, name)
      const raw = readJsonFile(file)
      if (raw === undefined) continue
      journals.push(normalizeJournal(raw))
    }
    return journals.sort((left, right) => left.createdAt - right.createdAt)
  }

  function load(transactionId) {
    if (!/^[0-9a-f]{32,64}$/.test(transactionId ?? "")) {
      throw notFound(transactionId)
    }
    const file = transactionJournalPath(canonicalRoot, transactionId)
    const raw = readJsonFile(file)
    if (raw === undefined) throw notFound(transactionId)
    const journal = normalizeJournal(raw)
    if (journal.transactionId !== transactionId) {
      throw corrupt("the journal transaction id does not match its file")
    }
    return journal
  }

  function findByTokenHash(tokenHash) {
    if (typeof tokenHash !== "string" || tokenHash.length === 0) return undefined
    return list().find((journal) => journal.tokenHash === tokenHash)
  }

  function readLockOwner() {
    return readJsonFile(paths.lockOwner)
  }

  function lockIsHeld() {
    try {
      fs.lstatSync(paths.lockDirectory)
      return true
    } catch (error) {
      if (error.code === "ENOENT") return false
      throw error
    }
  }

  function acquireRootLock() {
    ensureDirectories()
    try {
      fs.mkdirSync(paths.lockDirectory, { mode: 0o700 })
    } catch (error) {
      if (error.code === "EEXIST") {
        const owner = readLockOwner()
        throw busy(
          lockOwnerIsAlive(owner)
            ? "another live process holds the LSP transaction root lock"
            : "the LSP transaction root lock is stale; a maintenance window is required"
        )
      }
      throw error
    }
    const token = randomId(24)
    const owner = {
      schemaVersion: 1,
      token,
      host,
      pid,
      hostname,
      acquiredAt: clock(),
    }
    try {
      const ownerFile = path.join(paths.lockDirectory, "owner.json")
      const fd = fs.openSync(
        ownerFile,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
        0o600
      )
      try {
        const content = Buffer.from(`${JSON.stringify(owner)}\n`, "utf8")
        let offset = 0
        while (offset < content.length) {
          offset += fs.writeSync(fd, content, offset, content.length - offset, offset)
        }
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      const directoryFd = fs.openSync(
        paths.lockDirectory,
        fs.constants.O_RDONLY | fs.constants.O_DIRECTORY
      )
      try {
        fs.fsyncSync(directoryFd)
      } catch {
        // Directory fsync is unsupported on some platforms/filesystems
        // (Windows cannot fsync a directory handle opened read-only).
      } finally {
        fs.closeSync(directoryFd)
      }
    } catch (error) {
      try {
        fs.rmSync(paths.lockDirectory, { recursive: true, force: true })
      } catch {
        // The lock directory is already unusable.
      }
      throw error
    }
    const lock = Object.freeze({
      token,
      pid,
      acquiredAt: owner.acquiredAt,
      assertHeld() {
        const current = readLockOwner()
        if (!isObject(current) || current.token !== token || current.pid !== pid) {
          throw busy("the LSP transaction root lock was lost or fenced")
        }
        return true
      },
      release() {
        try {
          const current = readLockOwner()
          if (!isObject(current) || current.token !== token) return
          fs.rmSync(paths.lockDirectory, { recursive: true, force: true })
        } catch {
          // A lock that cannot be removed is still fenced by its owner token.
        }
      },
    })
    activeLock = lock
    return lock
  }

  async function withRootLock(fn) {
    const lock = acquireRootLock()
    try {
      return await fn(lock)
    } finally {
      lock.release()
      if (activeLock === lock) activeLock = undefined
    }
  }

  function save(journal, { lock } = {}) {
    const owned = lock ?? activeLock
    if (!owned) throw busy("a durable LSP transaction write requires the root lock")
    owned.assertHeld()
    if (!PHASE_SET.has(journal.phase)) throw invalid("the journal phase is not supported")
    ensureDirectories()
    const next = {
      ...journal,
      schemaVersion: LSP_TRANSACTION_SCHEMA_VERSION,
      journalRevision: (journal.journalRevision ?? 0) + 1,
      updatedAt: clock(),
    }
    durableWrite(transactionJournalPath(canonicalRoot, next.transactionId), next)
    return next
  }

  function unresolvedJournals() {
    return list().filter((journal) => !isJournalResolved(journal))
  }

  function reserve({
    transactionId,
    tokenHash,
    principal,
    sessionId,
    configGeneration,
    serverGeneration,
    editDigest,
    grantDigest,
    operationKind,
    operations,
    notificationIntents,
    selected,
    lock,
  }) {
    const owned = lock ?? activeLock
    if (!owned) throw busy("reserving an LSP transaction requires the root lock")
    owned.assertHeld()
    if (typeof tokenHash !== "string" || tokenHash.length === 0) {
      throw invalid("a transaction requires a token hash")
    }
    if (unresolvedJournals().length >= bounds.maxUnresolvedPerRoot) {
      throw new LspTransactionError(
        LSP_TRANSACTION_ERROR_CODES.CAPACITY,
        "the root has too many unresolved LSP transaction journals",
        { retryable: true, details: { limit: bounds.maxUnresolvedPerRoot } }
      )
    }
    const now = clock()
    if (
      transactionId !== undefined &&
      (typeof transactionId !== "string" || !/^[0-9a-f]{16,64}$/.test(transactionId))
    ) {
      throw invalid("the transaction id is invalid")
    }
    const journal = {
      schemaVersion: LSP_TRANSACTION_SCHEMA_VERSION,
      transactionId: transactionId ?? randomId(24),
      tokenHash,
      principal: {
        host: principal.host,
        profileId: principal.profileId,
        sessionId: principal.sessionId,
        kind: principal.kind ?? "local",
      },
      sessionId: sessionId ?? principal.sessionId,
      root: canonicalRoot,
      configGeneration: configGeneration ?? null,
      serverGeneration: serverGeneration ?? {},
      operationKind: operationKind ?? "workspace-edit",
      editDigest: editDigest ?? null,
      grantDigest: grantDigest ?? null,
      operations: normalizeOperations(operations),
      notificationIntents: normalizeNotificationIntents(notificationIntents),
      reverseNotificationIntents: [],
      phase: "prepared",
      createdAt: now,
      updatedAt: now,
      journalRevision: 0,
      resyncRequired: [],
      ...(selected === undefined ? {} : { selected }),
    }
    const saved = {
      ...journal,
      journalRevision: 1,
    }
    durableWrite(transactionJournalPath(canonicalRoot, journal.transactionId), saved)
    return saved
  }

  function transition(journal, mutate, { lock } = {}) {
    const next = cloneJournal(journal)
    mutate(next)
    return save(next, { lock })
  }

  /**
   * Startup reconciliation. Returns the durable journals after their startup
   * transition; never replays a mutation or a notification.
   */
  async function reconcileStartup() {
    if (!lockIsHeld()) {
      try {
        return await withRootLock(async (lock) => reconcileStartupUnderLock(lock))
      } catch (error) {
        if (
          error instanceof LspTransactionError &&
          error.code === LSP_TRANSACTION_ERROR_CODES.BUSY
        ) {
          return { busy: true, journals: [] }
        }
        throw error
      }
    }
    const held = activeLock
    if (!held) return { busy: true, journals: [] }
    return reconcileStartupUnderLock(held)
  }

  function reconcileStartupUnderLock(lock) {
    const results = []
    for (const journal of list()) {
      const {
        journal: next,
        changed,
        cleanupStaging,
      } = transitionOnStartup(journal, {
        now: clock(),
      })
      if (cleanupStaging) {
        for (const operation of next.operations) {
          if (typeof operation.stagingPath === "string") {
            try {
              fs.rmSync(operation.stagingPath, { force: true })
            } catch {
              // Orphan staging cleanup is best effort.
            }
          }
        }
        try {
          fs.rmSync(path.join(paths.stagingDirectory, next.transactionId), {
            recursive: true,
            force: true,
          })
        } catch {
          // Orphan staging cleanup is best effort.
        }
      }
      if (changed) {
        results.push(save(next, { lock }))
      } else {
        results.push(next)
      }
    }
    return { busy: false, journals: results }
  }

  /** Remove resolved journals older than the 7-day GC window under the root lock. */
  function gc({ now = clock(), retentionMs = bounds.gcRetentionMs } = {}) {
    const lock = acquireRootLock()
    try {
      lock.assertHeld()
      return gcUnderLock({ now, retentionMs })
    } finally {
      lock.release()
    }
  }

  function gcUnderLock({ now, retentionMs }) {
    const removed = []
    for (const journal of list()) {
      if (!isJournalResolved(journal)) continue
      if (now - journal.resolvedAt < retentionMs) continue
      try {
        fs.rmSync(transactionJournalPath(canonicalRoot, journal.transactionId), { force: true })
        fs.rmSync(path.join(paths.stagingDirectory, journal.transactionId), {
          recursive: true,
          force: true,
        })
        removed.push(journal.transactionId)
      } catch {
        // A journal that cannot be removed remains for the next maintenance pass.
      }
    }
    return removed
  }

  return Object.freeze({
    root: canonicalRoot,
    host,
    paths,
    limits: Object.freeze({ ...bounds }),
    clock,
    list,
    load,
    findByTokenHash,
    acquireRootLock,
    withRootLock,
    save,
    reserve,
    transition,
    reconcileStartup,
    gc,
    lockIsHeld,
    readLockOwner,
    sha256Hex,
  })
}

export const createLspTransactionJournal = createLspTransactions
export const createTransactionJournal = createLspTransactions
export const openLspJournal = createLspTransactions

/** Deterministic digest of the durable journal, used by recovery grants. */
export function journalRevisionDigest(journal) {
  return sha256Hex(
    stableStringify({
      schemaVersion: journal.schemaVersion,
      transactionId: journal.transactionId,
      journalRevision: journal.journalRevision,
      phase: journal.phase,
    })
  )
}
