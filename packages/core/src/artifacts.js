import { createHash, randomUUID } from "node:crypto"
import { AsyncLocalStorage } from "node:async_hooks"
import fs from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"

import { authorizeArtifactRead, isInvocationContext } from "./authorization.js"
import { replaceWithRetry } from "./atomic-fs.js"
import { canonicalJson } from "./job-board/event-payload.js"
import { isRegisteredJobBoard } from "./job-board-brand.js"
import { resultArtifacts } from "./job-board/result.js"
import { validateJobSnapshot } from "./storage/schema.js"
import {
  ARTIFACT_REF_SCHEMA_VERSION,
  toPublicArtifactRef,
  validateArtifactRef,
} from "./artifact-ref.js"

const ARTIFACT_STORE_SCHEMA_VERSION = 1
export { ARTIFACT_REF_SCHEMA_VERSION, toPublicArtifactRef, validateArtifactRef }

export const ARTIFACT_STATES = Object.freeze([
  "reserved",
  "link_pending",
  "referenced",
  "aborted",
  "unreferenced",
])
export const ARTIFACT_READ_MAX_BYTES = 65536

export const ARTIFACT_LIMITS = Object.freeze({
  // Long-running multi-lane parents legitimately retain many large child
  // stdout/stderr artifacts; these bounds keep one profile bounded without
  // failing completed work mid-campaign. A Pi child reserves both its stdout
  // and stderr blobs up front, so maxJobBytes leaves room for both reservations.
  maxBlobBytes: 128 * 1024 * 1024,
  maxJobArtifacts: 16,
  maxJobBytes: 384 * 1024 * 1024,
  maxParentBytes: 2 * 1024 * 1024 * 1024,
  maxRootBytes: 8 * 1024 * 1024 * 1024,
  maxRootArtifacts: 10000,
  maxInFlightReservations: 64,
  maxDiagnosticsPerJob: 100,
  maxDiagnosticBytes: 4096,
  maxReadBytes: ARTIFACT_READ_MAX_BYTES,
})

const SHA256_PATTERN = /^[0-9a-f]{64}$/
const ARTIFACT_ID_PATTERN = /^[0-9a-f]{64}$/
const ARTIFACT_STATE_SET = new Set(ARTIFACT_STATES)
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key)

export const ARTIFACT_CODES = Object.freeze({
  UNSUPPORTED: "ERR_ARTIFACT_UNSUPPORTED",
  NOT_FOUND: "ERR_ARTIFACT_NOT_FOUND",
  INVALID_INPUT: "ERR_ARTIFACT_INVALID_INPUT",
  QUOTA: "ERR_ARTIFACT_QUOTA",
  STATE: "ERR_ARTIFACT_STATE",
  CORRUPT: "ERR_ARTIFACT_STORE_CORRUPT",
  MAINTENANCE: "ERR_ARTIFACT_MAINTENANCE_REQUIRED",
  GC_ABORTED: "ERR_ARTIFACT_GC_ABORTED",
})

export class ArtifactStoreError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = "ArtifactStoreError"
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

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

function isNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0
}

function unsupported(message, cause) {
  return new ArtifactStoreError(ARTIFACT_CODES.UNSUPPORTED, message, {
    unsupported: true,
    ...(cause === undefined ? {} : { cause }),
  })
}

function notFound(artifactId) {
  return new ArtifactStoreError(
    ARTIFACT_CODES.NOT_FOUND,
    "No artifact exists for the supplied identity",
    { artifactId }
  )
}

function normalizeOwner(owner) {
  if (!isObject(owner))
    throw new ArtifactStoreError(ARTIFACT_CODES.INVALID_INPUT, "owner is required")
  if (owner.kind === "job") {
    const normalized = {
      kind: "job",
      host: owner.host,
      profileId: owner.profileId,
      parentSessionId: owner.parentSessionId,
      jobId: owner.jobId,
    }
    for (const [field, value] of Object.entries(normalized)) {
      if (field !== "kind" && !isNonEmptyString(value)) {
        throw new ArtifactStoreError(
          ARTIFACT_CODES.INVALID_INPUT,
          `owner.${field} must be a non-empty string`
        )
      }
    }
    return normalized
  }
  if (owner.kind === "lsp-transaction") {
    const normalized = {
      kind: "lsp-transaction",
      host: owner.host,
      profileId: owner.profileId,
      sessionId: owner.sessionId,
      root: owner.root,
      transactionId: owner.transactionId,
    }
    for (const [field, value] of Object.entries(normalized)) {
      if (field !== "kind" && !isNonEmptyString(value)) {
        throw new ArtifactStoreError(
          ARTIFACT_CODES.INVALID_INPUT,
          `owner.${field} must be a non-empty string`
        )
      }
    }
    return normalized
  }
  throw new ArtifactStoreError(
    ARTIFACT_CODES.INVALID_INPUT,
    "owner.kind must be job or lsp-transaction"
  )
}

function ownerParentKey(owner) {
  return owner.kind === "job" ? owner.parentSessionId : owner.sessionId
}

/**
 * ArtifactRef identity is deterministic: the same owner and binding-scoped
 * import key always produce the same opaque ID, so retries are stable and
 * different owners cannot collide on a shared blob.
 */
export function artifactIdFor(owner, importKey) {
  const normalizedOwner = normalizeOwner(owner)
  if (!isObject(importKey)) {
    throw new ArtifactStoreError(ARTIFACT_CODES.INVALID_INPUT, "importKey must be an object")
  }
  const digest = createHash("sha256")
    .update(
      canonicalJson({
        schemaVersion: ARTIFACT_REF_SCHEMA_VERSION,
        owner: normalizedOwner,
        importKey,
      }),
      "utf8"
    )
    .digest("hex")
  return digest
}

function serializeOwner(owner) {
  return canonicalJson(owner)
}

function emptyState() {
  return { schemaVersion: ARTIFACT_STORE_SCHEMA_VERSION, artifacts: {} }
}

function recordCharge(record) {
  if (record.state === "referenced" || record.state === "link_pending") {
    return (record.storedBytes ?? 0) + (record.metadataBytes ?? 0)
  }
  if (record.state === "reserved") {
    return (record.reservedBytes ?? 0) + (record.metadataBytes ?? 0)
  }
  return 0
}

function aggregateUsage(state, owner) {
  let jobCount = 0
  let jobBytes = 0
  let parentBytes = 0
  let rootArtifacts = 0
  let rootBytes = 0
  let inFlight = 0
  const parentKey = ownerParentKey(owner)
  for (const record of Object.values(state.artifacts)) {
    const charge = recordCharge(record)
    rootBytes += charge
    if (record.state !== "aborted" && record.state !== "unreferenced") rootArtifacts += 1
    if (record.state === "reserved") inFlight += 1
    if (record.owner?.parentSessionId === owner.parentSessionId && record.owner?.jobId) {
      if (record.owner.jobId === owner.jobId) {
        jobBytes += charge
        if (record.state !== "aborted" && record.state !== "unreferenced") jobCount += 1
      }
    }
    if (ownerParentKey(record.owner ?? {}) === parentKey) parentBytes += charge
  }
  return { jobCount, jobBytes, parentBytes, rootArtifacts, rootBytes, inFlight }
}

function quotaError(quota, message, details = {}) {
  return new ArtifactStoreError(ARTIFACT_CODES.QUOTA, message, { quota, ...details })
}

function safeObjectPath(root, objectName) {
  const objectsDirectory = resolve(root, "objects")
  const target = resolve(objectsDirectory, objectName)
  const relation = relative(objectsDirectory, target)
  if (relation.startsWith("..") || relation.includes(`..${sep}`) || relation === "") {
    throw new ArtifactStoreError(ARTIFACT_CODES.INVALID_INPUT, "Invalid artifact object path")
  }
  return target
}

async function writeAtomically(filePath, contents, fsImpl) {
  const directory = dirname(filePath)
  await fsImpl.mkdir(directory, { recursive: true })
  const temporary = join(directory, `.${process.pid}.${randomUUID()}.tmp`)
  const handle = await fsImpl.open(temporary, "wx", 0o600)
  try {
    await handle.writeFile(contents, "utf8")
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await replaceWithRetry(temporary, filePath, { fsImpl })
  } catch (error) {
    await fsImpl.rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  const directoryHandle = await fsImpl.open(directory, "r")
  try {
    await directoryHandle.sync()
  } catch {
    // Directory fsync is unsupported on some platforms/filesystems.
  } finally {
    await directoryHandle.close()
  }
}

const ABANDONMENT_BRAND = Symbol.for("omagents.artifactAbandonmentGrant")

/**
 * Only a trusted host ingestion path may decide that a link_pending artifact
 * will never receive its Board reference. The grant is opaque and profile-bound;
 * model arguments cannot create one.
 */
export function createArtifactAbandonmentGrant({ host, profileId, reason } = {}) {
  if (!isNonEmptyString(host) || !isNonEmptyString(profileId)) {
    throw new TypeError("abandonment grant requires host and profileId")
  }
  if (!isNonEmptyString(reason)) {
    throw new TypeError("abandonment grant requires a reason")
  }
  const grant = { host, profileId, reason }
  Object.defineProperty(grant, ABANDONMENT_BRAND, { value: true, enumerable: false })
  return Object.freeze(grant)
}

function assertAbandonmentGrant(grant, owner) {
  if (!isObject(grant) || grant[ABANDONMENT_BRAND] !== true) {
    throw new ArtifactStoreError(
      ARTIFACT_CODES.STATE,
      "Artifact abandonment requires a trusted host grant"
    )
  }
  if (grant.host !== owner.host || grant.profileId !== owner.profileId) {
    throw new ArtifactStoreError(
      ARTIFACT_CODES.STATE,
      "The abandonment grant is not bound to this artifact owner"
    )
  }
  return true
}

function cloneState(state) {
  return { schemaVersion: state.schemaVersion, artifacts: structuredClone(state.artifacts) }
}

function validateState(state) {
  if (!isObject(state) || state.schemaVersion !== ARTIFACT_STORE_SCHEMA_VERSION) {
    throw new ArtifactStoreError(ARTIFACT_CODES.CORRUPT, "Artifact store metadata is not supported")
  }
  if (!isObject(state.artifacts)) {
    throw new ArtifactStoreError(ARTIFACT_CODES.CORRUPT, "Artifact store metadata is corrupt")
  }
  for (const [artifactId, record] of Object.entries(state.artifacts)) {
    if (!ARTIFACT_ID_PATTERN.test(artifactId)) {
      throw new ArtifactStoreError(ARTIFACT_CODES.CORRUPT, "Artifact ID is invalid")
    }
    if (!isObject(record) || !ARTIFACT_STATE_SET.has(record.state)) {
      throw new ArtifactStoreError(ARTIFACT_CODES.CORRUPT, "Artifact record is corrupt")
    }
    if (record.artifactId !== artifactId) {
      throw new ArtifactStoreError(ARTIFACT_CODES.CORRUPT, "Artifact identity does not match")
    }
    if (!isObject(record.owner) || typeof record.ownerKey !== "string") {
      throw new ArtifactStoreError(ARTIFACT_CODES.CORRUPT, "Artifact owner record is corrupt")
    }
    if (!isNonEmptyString(record.mediaType)) {
      throw new ArtifactStoreError(ARTIFACT_CODES.CORRUPT, "Artifact media type is invalid")
    }
  }
  return state
}

function truncateBytes(value, maxBytes) {
  if (typeof value !== "string") return value
  const buffer = Buffer.from(value, "utf8")
  if (buffer.length <= maxBytes) return value
  return buffer
    .subarray(0, maxBytes)
    .toString("utf8")
    .replace(/\uFFFD$/, "")
}

/**
 * One serial mutation queue per profile. Board result/reference/prune mutations
 * and artifact reservation/link/refcount/GC mutations share it, so a result can
 * never be observed between a blob link and its Board reference. Re-entrant use
 * (a Board mutation calling into the artifact store) runs inline instead of
 * deadlocking on its own tail.
 */
export function createProfileMutationQueue() {
  const context = new AsyncLocalStorage()
  let tail = Promise.resolve()
  let pending = 0
  let admissionOpen = true
  let maintenance = false
  const token = Symbol("omagents-profile-mutation-queue")

  function enqueue(operation, { synchronousWhenIdle = false } = {}) {
    if (context.getStore() === token) {
      return synchronousWhenIdle ? operation() : Promise.resolve().then(operation)
    }
    if (!admissionOpen) {
      return Promise.reject(
        new ArtifactStoreError(
          ARTIFACT_CODES.MAINTENANCE,
          "The profile mutation queue has stopped admission for maintenance"
        )
      )
    }

    // Legacy Board pruning keeps its historical synchronous return only when
    // no profile mutation is in flight. A busy queue returns the normal Promise
    // and serializes the prune behind the admitted artifact/Board operation.
    if (synchronousWhenIdle && pending === 0) {
      pending += 1
      let result
      try {
        result = context.run(token, operation)
      } catch (error) {
        pending -= 1
        throw error
      }
      if (!result || typeof result.then !== "function") {
        pending -= 1
        return result
      }
      const run = Promise.resolve(result)
      tail = run.then(
        () => {
          pending -= 1
        },
        () => {
          pending -= 1
        }
      )
      return run
    }

    pending += 1
    const run = tail.then(() => context.run(token, operation))
    tail = run.then(
      () => {
        pending -= 1
      },
      () => {
        pending -= 1
      }
    )
    return run
  }

  return {
    run(operation) {
      if (typeof operation !== "function") throw new TypeError("run requires a function")
      return enqueue(operation)
    },
    runSyncWhenIdle(operation) {
      if (typeof operation !== "function") {
        throw new TypeError("runSyncWhenIdle requires a function")
      }
      return enqueue(operation, { synchronousWhenIdle: true })
    },
    /**
     * Stop new admission, drain every admitted mutation, then run one exclusive
     * maintenance operation. The same queue is re-entrant for that operation so
     * it can persist its own state while every other writer is blocked.
     */
    async quiesce(operation) {
      if (typeof operation !== "function") throw new TypeError("quiesce requires a function")
      if (maintenance) {
        throw new ArtifactStoreError(
          ARTIFACT_CODES.MAINTENANCE,
          "A profile maintenance window is already active"
        )
      }
      admissionOpen = false
      maintenance = true
      try {
        await tail
        return await context.run(token, operation)
      } finally {
        maintenance = false
        admissionOpen = true
      }
    },
    drain() {
      return tail
    },
    get admissionOpen() {
      return admissionOpen
    },
    get maintenance() {
      return maintenance
    },
    get reentrant() {
      return context.getStore() === token
    },
  }
}

/**
 * Create the profile-scoped artifact store. Every reservation, link, reference,
 * abandonment, and physical GC mutation runs through one serial queue; normal
 * writes never unlink a committed blob.
 */
export function createArtifactStore({
  root,
  ownership,
  authorize = {},
  limits = {},
  clock,
  fsImpl = fs,
  mutationQueue,
  idGenerator = randomUUID,
  id = idGenerator,
} = {}) {
  if (!isNonEmptyString(root)) throw new TypeError("createArtifactStore requires root")
  if (!ownership || typeof ownership.assertOwned !== "function") {
    throw new TypeError("createArtifactStore requires a profile ownership handle")
  }
  if (!isObject(authorize)) throw new TypeError("authorize must be an object")

  const store = {
    root: resolve(root),
    limits: Object.freeze({ ...ARTIFACT_LIMITS, ...limits }),
    now: normalizeClock(clock),
  }
  const statePath = join(store.root, "artifacts.json")
  const objectsDirectory = join(store.root, "objects")
  const temporaryDirectory = join(store.root, "tmp")
  const objectPathFor = (name) => safeObjectPath(store.root, name)

  let tail = Promise.resolve()
  const queue = mutationQueue ?? createProfileMutationQueue()
  let closed = false
  let loaded
  let state
  const diagnostics = []
  const writerHandles = new Set()

  function recordDiagnostic(code, message, details = {}) {
    diagnostics.push({
      code,
      message: truncateBytes(message, store.limits.maxDiagnosticBytes),
      ...details,
    })
    while (diagnostics.length > 100) diagnostics.shift()
  }

  function enqueue(operation) {
    return queue.run(operation)
  }

  function assertOpenOwner() {
    if (closed) throw unsupported("Artifact store is closed")
    if (ownership.status !== "owned" || ownership.admissionOpen !== true) {
      throw unsupported("This runtime is not the durable profile owner")
    }
    ownership.assertOwned()
  }

  async function assertWritable() {
    assertOpenOwner()
    if (typeof ownership.verify === "function") {
      try {
        await ownership.verify()
      } catch (error) {
        throw unsupported("Profile ownership could not be verified", error)
      }
    }
    // close() or an ownership transition may have completed during verify().
    // Recheck without another await so the very next operation cannot run
    // under a stale writable decision.
    assertOpenOwner()
  }

  async function loadState() {
    if (loaded) return state
    loaded = (async () => {
      try {
        const contents = await fsImpl.readFile(statePath, "utf8")
        return validateState(JSON.parse(contents))
      } catch (error) {
        if (error.code === "ENOENT") return emptyState()
        if (error instanceof ArtifactStoreError) throw error
        throw new ArtifactStoreError(
          ARTIFACT_CODES.CORRUPT,
          `Artifact store metadata could not be read: ${error.message}`,
          { cause: error }
        )
      }
    })()
    state = await loaded
    return state
  }

  async function persist(next) {
    await writeAtomically(statePath, `${JSON.stringify(next, null, 2)}\n`, fsImpl)
    state = next
  }

  async function abortRecord(next, artifactId, { removeObject = true } = {}) {
    const record = next.artifacts[artifactId]
    if (!record) return undefined
    if (record.state !== "reserved") return record
    const timestamp = store.now()
    record.state = "aborted"
    record.abortedAt = timestamp
    record.updatedAt = timestamp
    record.reservedBytes = 0
    if (record.objectName) {
      const stillReferenced = Object.values(next.artifacts).some(
        (candidate) =>
          candidate.artifactId !== artifactId &&
          candidate.objectName === record.objectName &&
          (candidate.state === "referenced" || candidate.state === "link_pending")
      )
      if (removeObject && !stillReferenced) {
        await fsImpl.rm(objectPathFor(record.objectName), { force: true }).catch(() => {})
      }
      record.objectName = undefined
    }
    if (record.tempName) {
      await fsImpl.rm(join(temporaryDirectory, record.tempName), { force: true }).catch(() => {})
      record.tempName = undefined
    }
    return record
  }

  function enforceQuotas(next, owner, metadataBytes, reservationBytes = store.limits.maxBlobBytes) {
    const usage = aggregateUsage(next, owner)
    if (usage.inFlight >= store.limits.maxInFlightReservations) {
      throw quotaError("maxInFlightReservations", "Artifact reservation capacity is exhausted", {
        usage,
      })
    }
    if (usage.jobCount >= store.limits.maxJobArtifacts) {
      throw quotaError("maxJobArtifacts", "This job has reached its artifact count limit", {
        usage,
      })
    }
    if (usage.rootArtifacts >= store.limits.maxRootArtifacts) {
      throw quotaError("maxRootArtifacts", "This profile has reached its artifact count limit", {
        usage,
      })
    }
    const reservedBytes = reservationBytes
    if (usage.jobBytes + reservedBytes + metadataBytes > store.limits.maxJobBytes) {
      throw quotaError("maxJobBytes", "This job has reached its artifact byte limit", { usage })
    }
    if (usage.parentBytes + reservedBytes + metadataBytes > store.limits.maxParentBytes) {
      throw quotaError("maxParentBytes", "This parent has reached its artifact byte limit", {
        usage,
      })
    }
    if (usage.rootBytes + reservedBytes + metadataBytes > store.limits.maxRootBytes) {
      throw quotaError("maxRootBytes", "This profile has reached its artifact byte limit", {
        usage,
      })
    }
    return usage
  }

  async function reserve({
    owner,
    importKey,
    mediaType,
    metadataBytes = 0,
    sourceBytes = null,
    reservationBytes = store.limits.maxBlobBytes,
  }) {
    const normalizedOwner = normalizeOwner(owner)
    if (
      !Number.isSafeInteger(reservationBytes) ||
      reservationBytes < 1 ||
      reservationBytes > store.limits.maxBlobBytes
    ) {
      throw new ArtifactStoreError(ARTIFACT_CODES.INVALID_INPUT, "reservationBytes is invalid")
    }
    if (!isNonEmptyString(mediaType)) {
      throw new ArtifactStoreError(ARTIFACT_CODES.INVALID_INPUT, "mediaType is required")
    }
    if (!isNonNegativeInteger(metadataBytes)) {
      throw new ArtifactStoreError(ARTIFACT_CODES.INVALID_INPUT, "metadataBytes is invalid")
    }
    const artifactId = artifactIdFor(normalizedOwner, importKey)
    const ownerKey = serializeOwner(normalizedOwner)
    const importKeyText = canonicalJson(importKey)
    const next = cloneState(await loadState())
    await fsImpl.mkdir(temporaryDirectory, { recursive: true })
    await fsImpl.mkdir(objectsDirectory, { recursive: true })

    const existing = next.artifacts[artifactId]
    if (existing) {
      if (existing.ownerKey !== ownerKey || existing.importKey !== importKeyText) {
        throw new ArtifactStoreError(
          ARTIFACT_CODES.STATE,
          "Artifact identity collides with a different binding"
        )
      }
      if (existing.state === "reserved") {
        return { artifactId, record: existing, reused: true, retry: true }
      }
      if (existing.state === "aborted" || existing.state === "unreferenced") {
        // A retry re-enters `reserved`, so it must pass every quota again.
        enforceQuotas(next, normalizedOwner, metadataBytes, reservationBytes)
        existing.state = "reserved"
        existing.reservedBytes = reservationBytes
        existing.metadataBytes = metadataBytes
        existing.sourceBytes = sourceBytes
        existing.sha256 = undefined
        existing.storedBytes = undefined
        existing.complete = false
        existing.objectName = undefined
        existing.tempName = undefined
        existing.abortedAt = undefined
        existing.unreferencedAt = undefined
        existing.updatedAt = store.now()
        await persist(next)
        return { artifactId, record: existing, reused: true, retry: true }
      }
      return { artifactId, record: existing, reused: true, retry: false }
    }

    enforceQuotas(next, normalizedOwner, metadataBytes, reservationBytes)
    const reservedBytes = reservationBytes

    const timestamp = store.now()
    const record = {
      artifactId,
      owner: normalizedOwner,
      ownerKey,
      importKey: importKeyText,
      mediaType,
      state: "reserved",
      reservedBytes,
      metadataBytes,
      sourceBytes,
      complete: false,
      createdAt: timestamp,
      updatedAt: timestamp,
      revision: 1,
    }
    next.artifacts[artifactId] = record
    await persist(next)
    return { artifactId, record, reused: false, retry: false }
  }

  async function finalizeBlob(record, bytes, { sourceBytes, complete }) {
    const storedBytes = bytes.length
    if (storedBytes > store.limits.maxBlobBytes) {
      throw quotaError("maxBlobBytes", "Artifact exceeds the single blob limit", { storedBytes })
    }
    const digest = sha256(bytes)
    const objectName = digest
    const objectPath = objectPathFor(objectName)
    await fsImpl.mkdir(objectsDirectory, { recursive: true })
    let exists = false
    try {
      const stat = await fsImpl.lstat(objectPath)
      exists = stat.isFile()
      if (!exists) {
        throw new ArtifactStoreError(
          ARTIFACT_CODES.CORRUPT,
          "Artifact object is not a regular file"
        )
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
    if (!exists) {
      const temporary = join(temporaryDirectory, `${record.artifactId}.${randomUUID()}.blob`)
      const handle = await fsImpl.open(temporary, "wx", 0o600)
      try {
        await handle.writeFile(bytes)
        await handle.sync()
      } finally {
        await handle.close()
      }
      try {
        await replaceWithRetry(temporary, objectPath, { fsImpl })
      } catch (error) {
        await fsImpl.rm(temporary, { force: true }).catch(() => {})
        throw error
      }
      const directoryHandle = await fsImpl.open(objectsDirectory, "r")
      try {
        await directoryHandle.sync()
      } catch {
        // Best-effort on platforms without directory fsync.
      } finally {
        await directoryHandle.close()
      }
    }

    const next = cloneState(await loadState())
    const target = next.artifacts[record.artifactId]
    if (!target) throw new ArtifactStoreError(ARTIFACT_CODES.STATE, "Reservation disappeared")
    if (target.state === "referenced" || target.state === "link_pending") {
      return toPublicArtifactRef(target)
    }
    if (target.state !== "reserved") {
      throw new ArtifactStoreError(ARTIFACT_CODES.STATE, "Reservation is not writable")
    }
    const resolvedSourceBytes = sourceBytes === undefined ? storedBytes : sourceBytes
    target.state = "link_pending"
    target.sha256 = digest
    target.objectName = objectName
    target.storedBytes = storedBytes
    target.sourceBytes = resolvedSourceBytes
    target.complete =
      complete === true &&
      resolvedSourceBytes !== null &&
      resolvedSourceBytes !== undefined &&
      resolvedSourceBytes === storedBytes
    target.reservedBytes = 0
    target.updatedAt = store.now()
    target.revision = (target.revision ?? 1) + 1
    await persist(next)
    return toPublicArtifactRef(target)
  }

  async function abortReservationInternal(artifactId) {
    const next = cloneState(await loadState())
    const record = next.artifacts[artifactId]
    if (!record) throw notFound(artifactId)
    if (record.state === "aborted") return { artifactId, state: "aborted", changed: false }
    if (record.state === "link_pending" || record.state === "referenced") {
      // A validated blob is protected; only an authorized abandonment decision
      // or a Board reference can move it. Pre-commit cleanup must not delete it.
      return { artifactId, state: record.state, changed: false }
    }
    if (record.state !== "reserved") {
      throw new ArtifactStoreError(ARTIFACT_CODES.STATE, "Reservation is not abortable")
    }
    await abortRecord(next, artifactId)
    await persist(next)
    return { artifactId, state: "aborted", changed: true }
  }

  const api = {
    get root() {
      return store.root
    },
    get diagnostics() {
      return diagnostics.map((diagnostic) => ({ ...diagnostic }))
    },
    get limits() {
      return store.limits
    },
    get mutationQueue() {
      return queue
    },
    now: store.now,

    artifactIdFor: (owner, importKey) => artifactIdFor(owner, importKey),

    /**
     * Write a complete in-memory payload. The reservation pre-charges the blob
     * allowance before the first temp byte, and every pre-commit failure goes
     * through one idempotent abort so a valid retry starts clean.
     */
    writeArtifact(owner, importKey, { mediaType, bytes, sourceBytes, metadataBytes = 0 } = {}) {
      return enqueue(async () => {
        await assertWritable()
        const payload =
          typeof bytes === "string"
            ? Buffer.from(bytes, "utf8")
            : Buffer.isBuffer(bytes)
              ? bytes
              : bytes instanceof Uint8Array
                ? Buffer.from(bytes)
                : undefined
        if (!payload) {
          throw new ArtifactStoreError(
            ARTIFACT_CODES.INVALID_INPUT,
            "writeArtifact requires string or byte content"
          )
        }
        if (payload.length > store.limits.maxBlobBytes) {
          throw quotaError("maxBlobBytes", "Artifact exceeds the single blob limit", {
            storedBytes: payload.length,
          })
        }
        const reservation = await reserve({
          owner,
          importKey,
          mediaType,
          metadataBytes,
          sourceBytes: sourceBytes === undefined ? payload.length : sourceBytes,
          reservationBytes: Math.max(1, payload.length),
        })
        if (reservation.reused && reservation.record.state === "referenced") {
          return toPublicArtifactRef(reservation.record)
        }
        let committed = false
        try {
          const ref = await finalizeBlob(reservation.record, payload, {
            sourceBytes: sourceBytes === undefined ? payload.length : sourceBytes,
            complete: true,
          })
          committed = true
          return ref
        } finally {
          if (!committed) {
            try {
              await abortReservationInternal(reservation.artifactId)
            } catch (error) {
              recordDiagnostic(
                ARTIFACT_CODES.STATE,
                `Unable to abort a failed artifact reservation: ${error.message}`,
                { artifactId: reservation.artifactId }
              )
            }
          }
        }
      })
    },

    /**
     * Streaming writer for host runners. The caller must finalize or abort; the
     * store aborts an unfinished reservation when the writer is abandoned.
     */
    createArtifactWriter(
      owner,
      importKey,
      { mediaType, sourceBytes = null, metadataBytes = 0 } = {}
    ) {
      let artifactId
      let record
      let handle
      let tempPath
      let storedBytes = 0
      let phase = "idle"
      let existingRef

      const closeTemp = async () => {
        if (handle) {
          await handle.close().catch(() => {})
          handle = undefined
        }
        if (tempPath) {
          await fsImpl.rm(tempPath, { force: true }).catch(() => {})
          tempPath = undefined
        }
      }

      const abortReserved = async ({ requireOwnership = true } = {}) => {
        await closeTemp()
        if (artifactId === undefined) return undefined
        return enqueue(async () => {
          if (requireOwnership) await assertWritable()
          return abortReservationInternal(artifactId)
        })
      }

      const writer = {
        get artifactId() {
          return artifactId
        },
        get storedBytes() {
          return storedBytes
        },
        get phase() {
          return phase
        },
        start() {
          return enqueue(async () => {
            if (phase !== "idle") {
              throw new ArtifactStoreError(ARTIFACT_CODES.STATE, "Writer was already started")
            }
            await assertWritable()
            const reservation = await reserve({
              owner,
              importKey,
              mediaType,
              metadataBytes,
              sourceBytes,
            })
            artifactId = reservation.artifactId
            record = reservation.record
            phase = "reserved"
            if (reservation.reused && reservation.record.state === "referenced") {
              existingRef = toPublicArtifactRef(reservation.record)
              phase = "settled"
              return writer
            }
            try {
              await fsImpl.mkdir(temporaryDirectory, { recursive: true })
              tempPath = join(temporaryDirectory, `${artifactId}.${randomUUID()}.stream`)
              handle = await fsImpl.open(tempPath, "wx", 0o600)
              writerHandles.add(writer)
              return writer
            } catch (error) {
              // A failed start is a pre-commit failure: abort the reservation and
              // remove any temp file before surfacing the source error.
              await abortReserved({ requireOwnership: false })
              phase = "failed"
              throw error
            }
          })
        },
        write(chunk) {
          return enqueue(async () => {
            if (phase !== "reserved") {
              throw new ArtifactStoreError(ARTIFACT_CODES.STATE, "Writer is not writable")
            }
            await assertWritable()
            const buffer =
              typeof chunk === "string"
                ? Buffer.from(chunk, "utf8")
                : Buffer.isBuffer(chunk)
                  ? chunk
                  : chunk instanceof Uint8Array
                    ? Buffer.from(chunk)
                    : undefined
            if (!buffer) {
              throw new ArtifactStoreError(ARTIFACT_CODES.INVALID_INPUT, "write requires bytes")
            }
            try {
              if (storedBytes + buffer.length > store.limits.maxBlobBytes) {
                throw quotaError("maxBlobBytes", "Artifact exceeds the single blob allowance", {
                  storedBytes: storedBytes + buffer.length,
                })
              }
              await handle.write(buffer)
              storedBytes += buffer.length
            } catch (error) {
              // Overflow and I/O failures guarantee an idempotent reserved→aborted
              // transition, temp cleanup, and charge release.
              await abortReserved({ requireOwnership: false })
              phase = "failed"
              throw error
            }
          })
        },
        finalize({ complete = true, sourceBytes: finalSourceBytes } = {}) {
          return enqueue(async () => {
            if (phase !== "reserved") {
              throw new ArtifactStoreError(ARTIFACT_CODES.STATE, "Writer is not finalizable")
            }
            writerHandles.delete(writer)
            if (existingRef) {
              phase = "settled"
              await closeTemp()
              return existingRef
            }
            try {
              await handle.sync()
              await handle.close()
              handle = undefined
              const bytes = await fsImpl.readFile(tempPath)
              const ref = await finalizeBlob(record, bytes, {
                sourceBytes: finalSourceBytes === undefined ? sourceBytes : finalSourceBytes,
                complete,
              })
              phase = "settled"
              return ref
            } catch (error) {
              await abortReserved({ requireOwnership: false })
              phase = "failed"
              throw error
            } finally {
              await closeTemp()
            }
          })
        },
        async abort() {
          if (phase === "settled") return { artifactId, state: "settled" }
          if (phase === "aborted") return { artifactId, state: "aborted" }
          if (phase === "failed") return { artifactId, state: "aborted" }
          phase = "aborted"
          writerHandles.delete(writer)
          return abortReserved()
        },
      }
      return writer
    },

    /**
     * Import bytes from a trusted staging path. The caller already validated the
     * staging identity; the store only accepts a regular file and verifies the
     * expected SHA-256 before creating the managed blob.
     */
    importArtifact(
      owner,
      importKey,
      {
        mediaType,
        stagingPath,
        expectedSha256,
        sourceBytes,
        metadataBytes = 0,
        bytes: provided,
      } = {}
    ) {
      return enqueue(async () => {
        await assertWritable()
        if (!isNonEmptyString(stagingPath)) {
          throw new ArtifactStoreError(ARTIFACT_CODES.INVALID_INPUT, "stagingPath is required")
        }
        const absolute = resolve(stagingPath)
        let bytes
        if (provided !== undefined) {
          // The trusted ingestion path already read and verified these exact
          // bytes from a securely opened descriptor.
          bytes =
            typeof provided === "string"
              ? Buffer.from(provided, "utf8")
              : Buffer.isBuffer(provided)
                ? provided
                : provided instanceof Uint8Array
                  ? Buffer.from(provided)
                  : undefined
          if (bytes === undefined) {
            throw new ArtifactStoreError(
              ARTIFACT_CODES.INVALID_INPUT,
              "Staging bytes must be strings or byte arrays"
            )
          }
        } else {
          const stat = await fsImpl.lstat(absolute)
          if (!stat.isFile()) {
            throw new ArtifactStoreError(
              ARTIFACT_CODES.INVALID_INPUT,
              "Staging evidence must be a regular file"
            )
          }
          bytes = await fsImpl.readFile(absolute)
        }
        if (expectedSha256 !== undefined && sha256(bytes) !== expectedSha256) {
          throw new ArtifactStoreError(
            ARTIFACT_CODES.INVALID_INPUT,
            "Staging evidence does not match its expected hash"
          )
        }
        if (bytes.length > store.limits.maxBlobBytes) {
          throw quotaError("maxBlobBytes", "Artifact exceeds the single blob limit")
        }
        const reservation = await reserve({
          owner,
          importKey,
          mediaType,
          metadataBytes,
          sourceBytes: sourceBytes === undefined ? bytes.length : sourceBytes,
        })
        if (reservation.reused && reservation.record.state === "referenced") {
          return toPublicArtifactRef(reservation.record)
        }
        let committed = false
        try {
          const ref = await finalizeBlob(reservation.record, bytes, {
            sourceBytes: sourceBytes === undefined ? bytes.length : sourceBytes,
            complete: true,
          })
          committed = true
          return ref
        } finally {
          if (!committed) {
            try {
              await abortReservationInternal(reservation.artifactId)
            } catch {
              // Diagnostics already bound the failure; the retry re-reserves.
            }
          }
        }
      })
    },

    abortReservation(artifactId) {
      return enqueue(async () => {
        await assertWritable()
        if (typeof artifactId !== "string" || !ARTIFACT_ID_PATTERN.test(artifactId)) {
          throw new ArtifactStoreError(ARTIFACT_CODES.INVALID_INPUT, "artifactId is invalid")
        }
        return abortReservationInternal(artifactId)
      })
    },

    /** After the Board result flush, promote validated link_pending blobs. */
    markReferenced(artifactIds) {
      return enqueue(async () => {
        await assertWritable()
        if (!Array.isArray(artifactIds)) {
          throw new ArtifactStoreError(ARTIFACT_CODES.INVALID_INPUT, "artifactIds must be an array")
        }
        const next = cloneState(await loadState())
        const referenced = []
        for (const artifactId of artifactIds) {
          const record = next.artifacts[artifactId]
          if (!record) continue
          if (record.state === "link_pending") {
            record.state = "referenced"
            record.referencedAt = store.now()
            record.updatedAt = store.now()
            record.revision = (record.revision ?? 1) + 1
            referenced.push(artifactId)
          } else if (record.state === "referenced") {
            referenced.push(artifactId)
          }
        }
        await persist(next)
        return referenced
      })
    },

    /**
     * Explicit, authorized abandonment of a durable link_pending blob whose Board
     * ingestion was decided against. A referenced blob is owned by its Board
     * reference and must be pruned/tombstoned instead; reserved work aborts.
     */
    abandonArtifact(artifactId, { grant, confirmAbandonment } = {}) {
      return enqueue(async () => {
        await assertWritable()
        if (confirmAbandonment !== true) {
          throw new ArtifactStoreError(
            ARTIFACT_CODES.STATE,
            "Artifact abandonment requires an explicit durable decision"
          )
        }
        if (typeof artifactId !== "string" || !ARTIFACT_ID_PATTERN.test(artifactId)) {
          throw notFound(artifactId)
        }
        const next = cloneState(await loadState())
        const record = next.artifacts[artifactId]
        if (!record) throw notFound(artifactId)
        assertAbandonmentGrant(grant, record.owner)
        if (record.state === "referenced") {
          throw new ArtifactStoreError(
            ARTIFACT_CODES.STATE,
            "A referenced artifact must be pruned through its Board tombstone"
          )
        }
        if (record.state === "reserved") {
          await abortRecord(next, artifactId)
          await persist(next)
          return { artifactId, state: "aborted", changed: true }
        }
        if (record.state === "unreferenced") {
          return { artifactId, state: "unreferenced", changed: false }
        }
        if (record.state !== "link_pending") {
          throw new ArtifactStoreError(ARTIFACT_CODES.STATE, "Artifact is not abandonable")
        }
        record.state = "unreferenced"
        record.unreferencedAt = store.now()
        record.updatedAt = store.now()
        record.abandonReason = grant.reason
        record.revision = (record.revision ?? 1) + 1
        await persist(next)
        return { artifactId, state: "unreferenced", changed: true }
      })
    },

    /**
     * Read-time authorization is mandatory on every call. A parent invocation
     * may read any visible job artifact in its scope; a job-bound child only its
     * own job. Unauthorized and unknown are the same not-found outcome.
     */
    readArtifact(
      { artifactId, offsetBytes = 0, maxBytes = store.limits.maxReadBytes } = {},
      invocation
    ) {
      return enqueue(async () => {
        if (!isInvocationContext(invocation)) {
          throw new ArtifactStoreError(
            ARTIFACT_CODES.INVALID_INPUT,
            "readArtifact requires a host-created invocation"
          )
        }
        if (typeof artifactId !== "string" || !ARTIFACT_ID_PATTERN.test(artifactId)) {
          throw notFound(artifactId)
        }
        if (!isNonNegativeInteger(offsetBytes)) {
          throw new ArtifactStoreError(ARTIFACT_CODES.INVALID_INPUT, "offsetBytes is invalid")
        }
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > ARTIFACT_READ_MAX_BYTES) {
          throw new ArtifactStoreError(
            ARTIFACT_CODES.INVALID_INPUT,
            `maxBytes must be between 1 and ${ARTIFACT_READ_MAX_BYTES}`
          )
        }
        try {
          await assertWritable()
        } catch (error) {
          if (error.code === ARTIFACT_CODES.UNSUPPORTED) throw error
          throw unsupported("Artifact reads require durable profile ownership", error)
        }
        const current = await loadState()
        const record = current.artifacts[artifactId]
        if (!record || (record.state !== "referenced" && record.state !== "link_pending")) {
          throw notFound(artifactId)
        }
        const job =
          record.owner.kind === "job" && typeof authorize.job === "function"
            ? await authorize.job(record.owner, invocation)
            : undefined
        const allowed = authorizeArtifactRead(record, invocation, {
          job,
          authorizeRecovery: authorize.recovery,
        })
        if (!allowed) throw notFound(artifactId)
        const objectPath = objectPathFor(record.objectName)
        const stat = await fsImpl.lstat(objectPath)
        if (!stat.isFile())
          throw new ArtifactStoreError(ARTIFACT_CODES.CORRUPT, "Artifact is missing")
        const handle = await fsImpl.open(objectPath, "r")
        let buffer
        try {
          const remaining = Math.max(0, stat.size - offsetBytes)
          const length = Math.min(maxBytes, remaining)
          buffer = Buffer.alloc(length)
          if (length > 0) await handle.read(buffer, 0, length, offsetBytes)
        } finally {
          await handle.close()
        }
        const nextOffsetBytes = offsetBytes + buffer.length
        return {
          artifact: toPublicArtifactRef(record),
          offsetBytes,
          bytes: buffer,
          byteLength: buffer.length,
          nextOffsetBytes,
          eof: nextOffsetBytes >= (record.storedBytes ?? 0),
          complete: record.complete === true,
        }
      })
    },

    /**
     * Maintenance reconciliation. This is the only physical GC path, and it runs
     * only after the caller confirms a quiescent window and supplies a Board
     * reference scan that succeeded. A future/corrupt/ambiguous Board aborts GC
     * without deleting anything.
     */
    /**
     * The only physical GC path. It runs inside an exclusive queue quiescence:
     * admission stops, every admitted Board/artifact mutation drains, the Board is
     * frozen and flushed, and the scan is validated inside that same window. A
     * caller-supplied scan object, an unsupported/future snapshot, or an ambiguous
     * reference aborts without deleting anything.
     */
    async reconcileMaintenance({ confirmQuiescent, board } = {}) {
      if (confirmQuiescent !== true) {
        throw new ArtifactStoreError(
          ARTIFACT_CODES.MAINTENANCE,
          "Artifact maintenance requires a confirmed quiescent window"
        )
      }
      // The Board must be the real Core Board, must share this store's one
      // mutation queue, and must expose the freeze/flush primitives. This is
      // checked synchronously before any admission change.
      if (
        !isRegisteredJobBoard(board) ||
        typeof board.beginMaintenance !== "function" ||
        typeof board.flush !== "function" ||
        typeof board.snapshot !== "function"
      ) {
        const aborted = {
          status: "aborted",
          code: ARTIFACT_CODES.GC_ABORTED,
          reason: "board-unverified",
          abortedReservations: 0,
          rolledForward: 0,
          collected: 0,
        }
        recordDiagnostic(aborted.code, "Artifact GC aborted without the real Core Board")
        return aborted
      }
      if (board.mutationQueue !== queue) {
        const aborted = {
          status: "aborted",
          code: ARTIFACT_CODES.GC_ABORTED,
          reason: "board-queue-mismatch",
          abortedReservations: 0,
          rolledForward: 0,
          collected: 0,
        }
        recordDiagnostic(aborted.code, "Artifact GC aborted on a different mutation queue")
        return aborted
      }

      // Freeze synchronous Board mutations before the queue stops admission, so
      // a legacy synchronous prune cannot slip into the window.
      const releaseMaintenance = board.beginMaintenance()
      const window = queue.quiesce(async () => {
        try {
          await assertWritable()
          try {
            await board.flush()
          } catch (error) {
            const aborted = {
              status: "aborted",
              code: ARTIFACT_CODES.GC_ABORTED,
              reason: "board-flush-failed",
              abortedReservations: 0,
              rolledForward: 0,
              collected: 0,
            }
            recordDiagnostic(aborted.code, `Artifact GC aborted: ${error.message}`)
            return aborted
          }
          await assertWritable()

          let snapshot
          try {
            snapshot = board.snapshot()
            validateJobSnapshot(snapshot)
          } catch (error) {
            const aborted = {
              status: "aborted",
              code: ARTIFACT_CODES.GC_ABORTED,
              reason:
                error?.code === "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION"
                  ? "board-unsupported-version"
                  : "board-unreadable",
              abortedReservations: 0,
              rolledForward: 0,
              collected: 0,
            }
            recordDiagnostic(aborted.code, `Artifact GC aborted: ${error.message}`)
            return aborted
          }

          const activeJobs = snapshot.jobs.filter(
            (job) => job.executionState === "running" || job.executionState === "cancelling"
          )

          const live = new Set()
          for (const job of snapshot.jobs) {
            for (const artifact of resultArtifacts(job)) live.add(artifact.id)
          }
          const tombstoned = new Set()
          for (const tombstone of snapshot.tombstones) {
            for (const artifactId of tombstone.artifactIds ?? []) tombstoned.add(artifactId)
          }

          const next = cloneState(await loadState())
          let abortedReservations = 0
          let rolledForward = 0

          for (const record of Object.values(next.artifacts)) {
            if (record.state === "link_pending" && live.has(record.artifactId)) {
              record.state = "referenced"
              record.referencedAt = store.now()
              record.updatedAt = store.now()
              record.revision = (record.revision ?? 1) + 1
              rolledForward += 1
            }
          }

          // Rolling a proven live Board reference forward is safe recovery, not
          // reclamation. Active jobs defer every destructive action: reserved
          // writers stay intact and no object is unlinked until a later window.
          if (activeJobs.length > 0) {
            await persist(next)
            const aborted = {
              status: "aborted",
              code: ARTIFACT_CODES.GC_ABORTED,
              reason: "active-jobs",
              activeJobs: activeJobs.length,
              abortedReservations: 0,
              rolledForward,
              collected: 0,
            }
            recordDiagnostic(
              aborted.code,
              "Artifact GC aborted because the Board still has active jobs"
            )
            return aborted
          }

          for (const record of Object.values(next.artifacts)) {
            if (record.state !== "reserved") continue
            await abortRecord(next, record.artifactId)
            abortedReservations += 1
          }

          for (const record of Object.values(next.artifacts)) {
            if (record.state !== "referenced") continue
            if (live.has(record.artifactId)) continue
            if (!tombstoned.has(record.artifactId)) {
              await persist(next)
              const aborted = {
                status: "aborted",
                code: ARTIFACT_CODES.GC_ABORTED,
                reason: "ambiguous-reference",
                abortedReservations,
                rolledForward,
                collected: 0,
              }
              recordDiagnostic(aborted.code, "Artifact GC aborted on an ambiguous reference")
              return aborted
            }
            record.state = "unreferenced"
            record.unreferencedAt = store.now()
            record.updatedAt = store.now()
            record.revision = (record.revision ?? 1) + 1
          }

          // Final scan inside the same frozen/quiescent window before any unlink.
          try {
            validateJobSnapshot(board.snapshot())
          } catch (error) {
            await persist(next)
            const aborted = {
              status: "aborted",
              code: ARTIFACT_CODES.GC_ABORTED,
              reason: "board-unreadable",
              abortedReservations,
              rolledForward,
              collected: 0,
            }
            recordDiagnostic(
              aborted.code,
              `Artifact GC aborted on the final scan: ${error.message}`
            )
            return aborted
          }

          // A close or ownership loss after the scan must stop before metadata
          // claims reclamation or any physical object is unlinked.
          await assertWritable()
          await persist(next)
          const collectedObjects = new Set()
          for (const record of Object.values(next.artifacts)) {
            if (record.state !== "unreferenced" || !record.objectName) continue
            const inUse = Object.values(next.artifacts).some(
              (candidate) =>
                candidate !== record &&
                candidate.objectName === record.objectName &&
                (candidate.state === "referenced" || candidate.state === "link_pending")
            )
            if (inUse) continue
            if (!collectedObjects.has(record.objectName)) {
              await assertWritable()
              await fsImpl.rm(objectPathFor(record.objectName), { force: true })
              collectedObjects.add(record.objectName)
            }
            record.objectName = undefined
          }
          await persist(next)
          let collected = collectedObjects.size

          let names = []
          try {
            names = await fsImpl.readdir(objectsDirectory)
          } catch (error) {
            if (error.code !== "ENOENT") throw error
          }
          const known = new Set(
            Object.values(next.artifacts)
              .map((record) => record.objectName)
              .filter((name) => typeof name === "string")
          )
          for (const name of names) {
            if (known.has(name)) continue
            await assertWritable()
            await fsImpl.rm(join(objectsDirectory, name), { force: true })
            collected += 1
          }

          return {
            status: "ok",
            abortedReservations,
            rolledForward,
            collected,
          }
        } finally {
          releaseMaintenance()
        }
      })
      return window.finally(() => releaseMaintenance())
    },

    async close() {
      if (closed) return
      // Writers are aborted while ownership and admission are still valid, so a
      // failed stream releases its reservation instead of leaving maintenance work.
      for (const writer of [...writerHandles]) {
        try {
          await writer.abort()
        } catch {
          // The reservation is recovered only by a later maintenance window.
        }
      }
      writerHandles.clear()
      closed = true
      await queue.drain()
    },
  }

  return api
}
