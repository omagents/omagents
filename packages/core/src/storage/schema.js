import { EXECUTION_STATES, isTerminalState } from "../job-board/records.js"
import { isFutureJobResult, validateJobResult } from "../job-board/result.js"
import {
  isLaunchAdmission,
  isLaunchBinding,
  isLaunchHandoffState,
  isLaunchNativeProcess,
} from "../job-board/launch.js"

const EXECUTION_STATE_SET = new Set(EXECUTION_STATES)
const NOTIFICATION_STATE_SET = new Set(["pending", "injected", "acknowledged"])
const PARENT_MODE_SET = new Set(["legacy", "candidate"])
const DELIVERY_KIND_SET = new Set(["launched", "cancelling", "terminal", "result-backfill"])
const OUTCOME_KIND_SET = new Set(["terminal", "result-backfill"])
const ADMISSION_SET = new Set(["prepared", "admitted", "unknown", "failed"])
const BARRIER_KIND_SET = new Set(["ordinary-failure", "capacity"])
const CHECKPOINT_ENCODING = "omagents-checkpoint-utf8-json-v1"
const SHA256_PATTERN = /^[0-9a-f]{64}$/

export const SUPPORTED_JOB_SNAPSHOT_VERSIONS = Object.freeze([1, 2])
const LATEST_JOB_SNAPSHOT_VERSION = SUPPORTED_JOB_SNAPSHOT_VERSIONS.at(-1)

/**
 * A snapshot written by a newer Core is not corrupt: it is a valid record this
 * Core cannot interpret. Callers must fail closed instead of quarantining or
 * rewriting it with an older schema.
 */
export class UnsupportedJobSnapshotVersionError extends TypeError {
  constructor(version, supportedVersions = SUPPORTED_JOB_SNAPSHOT_VERSIONS) {
    super(
      `Invalid job snapshot: unsupported version: ${version} (supported versions: ${supportedVersions.join(", ")})`
    )
    this.name = "UnsupportedJobSnapshotVersionError"
    this.code = "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION"
    this.version = version
    this.supportedVersions = [...supportedVersions]
  }
}

/**
 * True for the specialized "a newer Core owns this file" error only. Corrupt,
 * malformed, and unknown versions stay corrupt: they are never conflated with a
 * future snapshot.
 */
export function isUnsupportedJobSnapshotVersionError(error) {
  return (
    error instanceof UnsupportedJobSnapshotVersionError ||
    error?.code === "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION"
  )
}

/**
 * Bounded, path-free description for host health records. The physical file
 * path, the raw cause, and any caller text never appear here.
 */
export function describeUnsupportedJobSnapshot(error) {
  const version = Number.isInteger(error?.version) ? error.version : null
  const supportedVersions = Array.isArray(error?.supportedVersions)
    ? [...error.supportedVersions]
    : [...SUPPORTED_JOB_SNAPSHOT_VERSIONS]
  return {
    code: "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION",
    version,
    supportedVersions,
    message:
      `This Job Board was written by a newer OmAgents Core (snapshot version ` +
      `${version ?? "unknown"}). It was preserved unchanged; this host cannot ` +
      `write, launch, or replay jobs from it.`,
  }
}

function invalid(message) {
  throw new TypeError(`Invalid job snapshot: ${message}`)
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function requireObject(value, path) {
  if (!isObject(value)) invalid(`${path} must be an object`)
}

function requireString(record, field, path, { optional = false, allowEmpty = false } = {}) {
  const value = record[field]
  if (optional && value === undefined) return
  if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
    invalid(`${path}.${field} must be ${allowEmpty ? "a" : "a non-empty"} string`)
  }
}

function requireTimestamp(record, field, path, { optional = false } = {}) {
  const value = record[field]
  if (optional && value === undefined) return
  if (typeof value !== "number" || !Number.isFinite(value)) {
    invalid(`${path}.${field} must be a finite number`)
  }
}

function requireInteger(record, field, path, { minimum = 0, optional = false } = {}) {
  const value = record[field]
  if (optional && value === undefined) return
  if (!Number.isInteger(value) || value < minimum) {
    invalid(`${path}.${field} must be an integer greater than or equal to ${minimum}`)
  }
}

function requireSafeInteger(record, field, path, { minimum = 0, optional = false } = {}) {
  const value = record[field]
  if (optional && value === undefined) return
  if (!Number.isSafeInteger(value) || value < minimum) {
    invalid(`${path}.${field} must be a safe integer greater than or equal to ${minimum}`)
  }
}

function requireHash(record, field, path) {
  if (typeof record[field] !== "string" || !SHA256_PATTERN.test(record[field])) {
    invalid(`${path}.${field} must be a lowercase SHA-256 hash`)
  }
}

const REAPING_DIRECT_EVIDENCE = new Set(["not_created", "exited", "unknown"])

function validateLaunchHandoff(handoff, path) {
  requireObject(handoff, path)
  if (!isLaunchHandoffState(handoff.state)) invalid(`${path}.state is invalid`)
  if (handoff.intent !== undefined && handoff.intent !== "cancel" && handoff.intent !== "dispose") {
    invalid(`${path}.intent is invalid`)
  }
  requireTimestamp(handoff, "at", path, { optional: true })
}

function validateLaunch(launch, path) {
  requireObject(launch, path)
  if (!Number.isInteger(launch.schemaVersion)) {
    invalid(`${path}.schemaVersion must be an integer`)
  }
  // A future sub-contract stays opaque JSON: this Core does not interpret,
  // repair, or delete it. Only the current version has a validated shape.
  if (launch.schemaVersion > 1) return
  if (launch.schemaVersion !== 1) invalid(`${path}.schemaVersion is unsupported`)
  requireString(launch, "hostAttemptId", path)

  // The minimal Task 3 shape stops here. Task 5 admission fields are optional
  // so snapshots written by an earlier Core remain readable.
  if (launch.launchKey !== undefined) {
    requireString(launch, "launchKey", path)
    requireHash(launch, "requestHash", path)
    requireTimestamp(launch, "issuedAt", path)
    requireTimestamp(launch, "expiresAt", path)
    if (launch.expiresAt < launch.issuedAt) {
      invalid(`${path}.expiresAt must not precede issuedAt`)
    }
  }
  if (launch.admission !== undefined) {
    if (!isLaunchAdmission(launch.admission)) invalid(`${path}.admission is invalid`)
    requireString(launch, "requestHash", path, { optional: true })
    if (launch.requestHash !== undefined) requireHash(launch, "requestHash", path)
    requireTimestamp(launch, "issuedAt", path, { optional: launch.launchKey === undefined })
    requireTimestamp(launch, "expiresAt", path, { optional: launch.launchKey === undefined })
    if (
      launch.expiresAt !== undefined &&
      launch.issuedAt !== undefined &&
      launch.expiresAt < launch.issuedAt
    ) {
      invalid(`${path}.expiresAt must not precede issuedAt`)
    }
    requireTimestamp(launch, "admittedAt", path, { optional: true })
  }
  if (launch.binding !== undefined) {
    if (!isLaunchBinding(launch.binding)) invalid(`${path}.binding is invalid`)
  }
  if (launch.previousJobId !== undefined) requireString(launch, "previousJobId", path)
  if (launch.resultBinding !== undefined) {
    requireObject(launch.resultBinding, `${path}.resultBinding`)
    if (launch.resultBinding.kind !== undefined) {
      requireString(launch.resultBinding, "kind", `${path}.resultBinding`)
    }
    requireString(launch.resultBinding, "runId", `${path}.resultBinding`)
    requireString(launch.resultBinding, "dispatchId", `${path}.resultBinding`)
    if (
      launch.resultBinding.leaseGeneration !== undefined &&
      !Number.isInteger(launch.resultBinding.leaseGeneration)
    ) {
      invalid(`${path}.resultBinding.leaseGeneration must be an integer`)
    }
  }
  if (launch.leaseAttempts !== undefined) {
    requireObject(launch.leaseAttempts, `${path}.leaseAttempts`)
    for (const [taskId, attempt] of Object.entries(launch.leaseAttempts)) {
      if (taskId.length === 0 || !Number.isInteger(attempt) || attempt < 1) {
        invalid(`${path}.leaseAttempts must map task ids to positive integers`)
      }
    }
  }
  if (launch.handoff !== undefined) validateLaunchHandoff(launch.handoff, `${path}.handoff`)
  if (launch.nativeProcess !== undefined && !isLaunchNativeProcess(launch.nativeProcess)) {
    invalid(`${path}.nativeProcess is invalid`)
  }
}

function validateTombstoneLaunch(launch, path) {
  requireObject(launch, path)
  requireString(launch, "key", path)
  requireHash(launch, "requestHash", path)
  requireString(launch, "attemptId", path)
  requireTimestamp(launch, "expiresAt", path)
  if (launch.admission !== undefined && !isLaunchAdmission(launch.admission)) {
    invalid(`${path}.admission is invalid`)
  }
  if (launch.nativeProcess !== undefined && !isLaunchNativeProcess(launch.nativeProcess)) {
    invalid(`${path}.nativeProcess is invalid`)
  }
}

const REAPING_STREAM_EVIDENCE = new Set(["clean", "timeout", "unknown"])
const REAPING_DESCENDANT_EVIDENCE = new Set(["unknown"])
const REAPING_SUPERVISOR_IPC = new Set(["clean", "failed", "unknown"])

function optionalBoolean(record, field, path) {
  if (record[field] !== undefined && typeof record[field] !== "boolean") {
    invalid(`${path}.${field} must be a boolean`)
  }
}

function optionalCodeList(record, field, path) {
  const value = record[field]
  if (value === undefined) return
  if (!Array.isArray(value)) invalid(`${path}.${field} must be an array`)
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== "string" || entry.length === 0) {
      invalid(`${path}.${field}[${index}] must be a non-empty string`)
    }
  }
}

function validateReapingArtifacts(artifacts, path) {
  requireObject(artifacts, path)
  for (const key of Object.keys(artifacts)) {
    if (key !== "stdout" && key !== "stderr") {
      invalid(`${path} contains an unsupported stream: ${key}`)
    }
  }
  for (const stream of ["stdout", "stderr"]) {
    const artifactId = artifacts[stream]
    if (artifactId === undefined) continue
    if (typeof artifactId !== "string" || !SHA256_PATTERN.test(artifactId)) {
      invalid(`${path}.${stream} must be a lowercase SHA-256 artifact id`)
    }
  }
}

function validateReapingSupervisor(supervisor, path) {
  requireObject(supervisor, path)
  if (supervisor.ipc !== undefined && !REAPING_SUPERVISOR_IPC.has(supervisor.ipc)) {
    invalid(`${path}.ipc is invalid`)
  }
  if (supervisor.deadman !== undefined && typeof supervisor.deadman !== "string") {
    invalid(`${path}.deadman must be a string`)
  }
  if (supervisor.error !== undefined) {
    requireObject(supervisor.error, `${path}.error`)
    requireString(supervisor.error, "code", `${path}.error`)
    requireString(supervisor.error, "message", `${path}.error`)
  }
  if (supervisor.exit === undefined) return
  requireObject(supervisor.exit, `${path}.exit`)
  const exitPath = `${path}.exit`
  const code = supervisor.exit.code
  if (code !== null && !Number.isInteger(code)) {
    invalid(`${exitPath}.code must be an integer or null`)
  }
  const signal = supervisor.exit.signal
  if (signal !== null && typeof signal !== "string") {
    invalid(`${exitPath}.signal must be a string or null`)
  }
  if (typeof supervisor.exit.expected !== "boolean") {
    invalid(`${exitPath}.expected must be a boolean`)
  }
}

/**
 * Validate the known v1 reaping evidence shape. A future sub-version stays
 * opaque JSON, so current code preserves it without interpreting or editing it.
 */
export function validateReaping(reaping, path) {
  requireObject(reaping, path)
  if (!Number.isInteger(reaping.schemaVersion)) {
    invalid(`${path}.schemaVersion must be an integer`)
  }
  if (reaping.schemaVersion > 1) return
  if (reaping.schemaVersion !== 1) invalid(`${path}.schemaVersion is unsupported`)
  if (reaping.direct !== undefined && !REAPING_DIRECT_EVIDENCE.has(reaping.direct)) {
    invalid(`${path}.direct is invalid`)
  }
  for (const stream of ["stdout", "stderr"]) {
    if (reaping[stream] !== undefined && !REAPING_STREAM_EVIDENCE.has(reaping[stream])) {
      invalid(`${path}.${stream} is invalid`)
    }
  }
  if (reaping.descendants !== undefined && !REAPING_DESCENDANT_EVIDENCE.has(reaping.descendants)) {
    invalid(`${path}.descendants is invalid`)
  }
  optionalBoolean(reaping, "parserEnded", path)
  optionalBoolean(reaping, "failedSafe", path)
  optionalCodeList(reaping, "problems", path)
  optionalCodeList(reaping, "evidence", path)
  if (
    reaping.lateBytes !== undefined &&
    (!Number.isSafeInteger(reaping.lateBytes) || reaping.lateBytes < 0)
  ) {
    invalid(`${path}.lateBytes must be a non-negative safe integer`)
  }
  if (reaping.artifacts !== undefined) {
    validateReapingArtifacts(reaping.artifacts, `${path}.artifacts`)
  }
  if (reaping.supervisor !== undefined) {
    validateReapingSupervisor(reaping.supervisor, `${path}.supervisor`)
  }
}

function validateResult(result, path) {
  requireObject(result, path)
  validateJobResult(result, path)
  if (isFutureJobResult(result)) return
}

function validateTombstoneArtifactIds(tombstone, path) {
  if (tombstone.artifactIds === undefined) return
  if (!Array.isArray(tombstone.artifactIds)) invalid(`${path}.artifactIds must be an array`)
  const seen = new Set()
  for (const [index, artifactId] of tombstone.artifactIds.entries()) {
    if (typeof artifactId !== "string" || !SHA256_PATTERN.test(artifactId)) {
      invalid(`${path}.artifactIds[${index}] must be a lowercase SHA-256 identifier`)
    }
    if (seen.has(artifactId)) invalid(`${path}.artifactIds contains a duplicate identifier`)
    seen.add(artifactId)
  }
}

function recordMaximum(maximums, key, value) {
  maximums.set(key, Math.max(maximums.get(key) ?? 0, value))
}

function validateJob(job, index, version) {
  const path = `jobs[${index}]`
  requireObject(job, path)

  for (const field of [
    "id",
    "host",
    "hostTaskId",
    "parentSessionId",
    "alias",
    "agent",
    "description",
  ]) {
    requireString(job, field, path)
  }
  requireString(job, "childName", path, { optional: true })
  requireString(job, "resultSummary", path, { optional: true, allowEmpty: true })
  requireString(job, "profileId", path, { optional: true })

  if (job.result !== undefined) validateResult(job.result, `${path}.result`)
  if (job.launch !== undefined) validateLaunch(job.launch, `${path}.launch`)
  if (job.reaping !== undefined) validateReaping(job.reaping, `${path}.reaping`)

  if (!EXECUTION_STATE_SET.has(job.executionState)) {
    invalid(`${path}.executionState is invalid: ${job.executionState}`)
  }

  requireTimestamp(job, "launchedAt", path)
  requireTimestamp(job, "updatedAt", path)
  requireTimestamp(job, "cancelRequestedAt", path, { optional: true })
  requireTimestamp(job, "terminalAt", path, { optional: true })
  requireInteger(job, "revision", path)

  if (version === 2) {
    requireSafeInteger(job, "semanticRevision", path)
    requireSafeInteger(job, "outcomeRevision", path, { minimum: 1, optional: true })
    if (job.semanticRevision === 0 && job.outcomeRevision !== undefined) {
      invalid(`${path}.outcomeRevision requires a candidate semantic revision`)
    }
  }

  if (isTerminalState(job.executionState)) {
    if (!NOTIFICATION_STATE_SET.has(job.notificationState)) {
      invalid(`${path}.notificationState is invalid for a terminal job`)
    }
    requireTimestamp(job, "terminalAt", path)
  } else {
    if (job.notificationState !== undefined) {
      invalid(`${path}.notificationState is only valid for a terminal job`)
    }
    if (version === 2 && job.outcomeRevision !== undefined) {
      invalid(`${path}.outcomeRevision is only valid for a terminal job`)
    }
  }
}

function validateParent(parent, index) {
  const path = `parents[${index}]`
  requireObject(parent, path)
  requireString(parent, "parentSessionId", path)
  if (!PARENT_MODE_SET.has(parent.mode)) invalid(`${path}.mode is invalid`)
  requireSafeInteger(parent, "nextSemanticRevision", path, { minimum: 1 })
  requireSafeInteger(parent, "checkpointSequence", path)
  requireTimestamp(parent, "activatedAt", path, { optional: true })

  if (parent.mode === "candidate") {
    requireTimestamp(parent, "activatedAt", path)
  } else {
    if (parent.activatedAt !== undefined) invalid(`${path}.activatedAt requires candidate mode`)
    if (parent.nextSemanticRevision !== 1) {
      invalid(`${path}.nextSemanticRevision must remain 1 in legacy mode`)
    }
    if (parent.checkpointSequence !== 0) {
      invalid(`${path}.checkpointSequence must remain 0 in legacy mode`)
    }
  }
}

function validateAttempt(attempt, segment, segmentPath, attemptIndex) {
  const path = `${segmentPath}.attempts[${attemptIndex}]`
  requireObject(attempt, path)
  requireString(attempt, "attemptId", path)
  if (attempt.segmentIndex !== segment.index) {
    invalid(`${path}.segmentIndex must equal ${segment.index}`)
  }
  requireString(attempt, "messageId", path, { optional: true })
  requireHash(attempt, "payloadHash", path)
  if (!ADMISSION_SET.has(attempt.admission)) invalid(`${path}.admission is invalid`)
  requireTimestamp(attempt, "deliveredAt", path, { optional: true })
  requireTimestamp(attempt, "acknowledgedAt", path, { optional: true })
  requireTimestamp(attempt, "invalidatedAt", path, { optional: true })
  requireString(attempt, "replacedByAttemptId", path, { optional: true })

  if (attempt.admission === "admitted" && attempt.messageId === undefined) {
    invalid(`${path}.messageId is required after admission`)
  }
  if (
    (attempt.admission === "prepared" || attempt.admission === "failed") &&
    attempt.messageId !== undefined
  ) {
    invalid(`${path}.messageId is invalid for ${attempt.admission} admission`)
  }
  if (attempt.deliveredAt !== undefined) {
    if (attempt.admission !== "admitted" && attempt.admission !== "unknown") {
      invalid(`${path}.deliveredAt requires admitted or unknown admission`)
    }
    if (attempt.messageId === undefined) invalid(`${path}.deliveredAt requires messageId`)
  }
  if (attempt.acknowledgedAt !== undefined) {
    if (attempt.deliveredAt === undefined) invalid(`${path}.acknowledgedAt requires deliveredAt`)
    if (attempt.acknowledgedAt < attempt.deliveredAt) {
      invalid(`${path}.acknowledgedAt must not precede deliveredAt`)
    }
  }
}

function validateRetryBarrier(segment, currentAttempt, segmentPath) {
  const barrier = segment.retryBarrier
  if (barrier === undefined) return
  const path = `${segmentPath}.retryBarrier`
  requireObject(barrier, path)
  if (!BARRIER_KIND_SET.has(barrier.kind)) invalid(`${path}.kind is invalid`)
  requireString(barrier, "failedAttemptId", path)
  requireHash(barrier, "payloadHash", path)
  if (!currentAttempt) invalid(`${path} requires a current attempt`)
  if (barrier.failedAttemptId !== segment.currentAttemptId) {
    invalid(`${path}.failedAttemptId must reference the current attempt`)
  }
  if (barrier.payloadHash !== currentAttempt.payloadHash) {
    invalid(`${path}.payloadHash must equal the current attempt payloadHash`)
  }
  if (currentAttempt.admission === "prepared") {
    invalid(`${path} requires an attempt that has left preparation`)
  }

  for (const field of ["modelRef", "hostVersion", "compactionEpoch"]) {
    requireString(barrier, field, path, { optional: barrier.kind !== "capacity" })
  }
}

function validateSegmentIdentity(
  segment,
  { delivery, expectedIndex, segmentCount, path, segmentKeys }
) {
  requireObject(segment, path)
  if (segment.index !== expectedIndex) invalid(`${path}.index must equal ${expectedIndex}`)
  if (segment.count !== segmentCount) invalid(`${path}.count must equal ${segmentCount}`)
  if (!NOTIFICATION_STATE_SET.has(segment.state)) invalid(`${path}.state is invalid`)
  if (!Array.isArray(segment.attempts)) invalid(`${path}.attempts must be an array`)
  requireString(segment, "currentAttemptId", path, { optional: true })

  const segmentKey = JSON.stringify([delivery.eventId, segment.index])
  if (segmentKeys.has(segmentKey)) invalid(`duplicate event segment: ${segmentKey}`)
  segmentKeys.add(segmentKey)
}

function indexSegmentAttempts(segment, path) {
  const attemptIds = new Set()
  const attemptsById = new Map()
  for (const [attemptIndex, attempt] of segment.attempts.entries()) {
    validateAttempt(attempt, segment, path, attemptIndex)
    if (attemptIds.has(attempt.attemptId)) {
      invalid(`${path}.attempts contains duplicate attempt ID: ${attempt.attemptId}`)
    }
    attemptIds.add(attempt.attemptId)
    attemptsById.set(attempt.attemptId, { attempt, attemptIndex })
  }
  return attemptsById
}

// Every non-current attempt must prove how it stopped being current, and a
// replacement link must always point at a later retained attempt.
function validateSegmentAttemptLinks(segment, path, attemptsById) {
  for (const [attemptIndex, attempt] of segment.attempts.entries()) {
    if (
      attempt.attemptId !== segment.currentAttemptId &&
      attempt.acknowledgedAt === undefined &&
      attempt.replacedByAttemptId === undefined &&
      attempt.invalidatedAt === undefined
    ) {
      invalid(
        `${path}.attempts[${attemptIndex}] must be acknowledged, replaced, or invalidated when non-current`
      )
    }
    if (attempt.replacedByAttemptId === undefined) continue
    const replacement = attemptsById.get(attempt.replacedByAttemptId)
    if (!replacement || replacement.attemptIndex <= attemptIndex) {
      invalid(
        `${path}.attempts[${attemptIndex}].replacedByAttemptId must reference a later attempt`
      )
    }
  }
}

function assertSegmentCurrentAttempt(segment, path, currentAttempt) {
  if (segment.currentAttemptId !== undefined && !currentAttempt) {
    invalid(`${path}.currentAttemptId must reference a segment attempt`)
  }
  if (
    currentAttempt &&
    (currentAttempt.replacedByAttemptId !== undefined || currentAttempt.invalidatedAt !== undefined)
  ) {
    invalid(`${path}.currentAttemptId must reference an eligible attempt`)
  }
}

// Segment state and current-attempt evidence must agree in both directions.
function assertSegmentStateEvidence(segment, path, currentAttempt) {
  if (segment.state === "acknowledged") {
    if (!currentAttempt || currentAttempt.acknowledgedAt === undefined) {
      invalid(`${path}.acknowledged state requires a current acknowledged attempt`)
    }
  } else if (currentAttempt?.acknowledgedAt !== undefined) {
    invalid(`${path}.acknowledged attempt requires acknowledged segment state`)
  }

  if (segment.state === "injected") {
    if (!currentAttempt || currentAttempt.deliveredAt === undefined) {
      invalid(`${path}.injected state requires a current delivered attempt`)
    }
  } else if (segment.state === "pending" && currentAttempt?.deliveredAt !== undefined) {
    invalid(`${path}.pending state cannot have a delivered current attempt`)
  }

  if (segment.state === "acknowledged" && segment.retryBarrier !== undefined) {
    invalid(`${path}.retryBarrier is invalid for an acknowledged segment`)
  }
}

function validateSegment(
  segment,
  delivery,
  expectedIndex,
  segmentCount,
  deliveryPath,
  segmentKeys
) {
  const path = `${deliveryPath}.segments[${expectedIndex}]`
  validateSegmentIdentity(segment, { delivery, expectedIndex, segmentCount, path, segmentKeys })
  const attemptsById = indexSegmentAttempts(segment, path)
  validateSegmentAttemptLinks(segment, path, attemptsById)

  const currentAttempt = attemptsById.get(segment.currentAttemptId)?.attempt
  assertSegmentCurrentAttempt(segment, path, currentAttempt)
  assertSegmentStateEvidence(segment, path, currentAttempt)
  validateRetryBarrier(segment, currentAttempt, path)
}

function aggregateDeliveryState(segments) {
  if (segments.every((segment) => segment.state === "acknowledged")) return "acknowledged"
  if (segments.every((segment) => segment.state !== "pending")) return "injected"
  return "pending"
}

function validateDelivery(delivery, index, context) {
  const path = `deliveries[${index}]`
  requireObject(delivery, path)
  for (const field of ["eventId", "parentSessionId", "jobId", "payloadText"]) {
    requireString(delivery, field, path)
  }
  requireSafeInteger(delivery, "semanticRevision", path, { minimum: 1 })
  if (!DELIVERY_KIND_SET.has(delivery.kind)) invalid(`${path}.kind is invalid`)
  requireHash(delivery, "semanticHash", path)
  if (!NOTIFICATION_STATE_SET.has(delivery.state)) invalid(`${path}.state is invalid`)
  requireSafeInteger(delivery, "generation", path)
  requireString(delivery, "supersededByEventId", path, { optional: true })
  if (!Array.isArray(delivery.segments) || delivery.segments.length === 0) {
    invalid(`${path}.segments must be a non-empty array`)
  }

  if (context.deliveriesById.has(delivery.eventId)) {
    invalid(`duplicate event ID: ${delivery.eventId}`)
  }
  if (delivery.eventId !== `${delivery.jobId}:${delivery.semanticRevision}`) {
    invalid(`${path}.eventId must identify its job and semantic revision`)
  }

  const job = context.jobsById.get(delivery.jobId)
  if (!job) invalid(`${path}.jobId must reference a retained job`)
  const parent = context.parentsById.get(delivery.parentSessionId)
  if (!parent) invalid(`${path}.parentSessionId must reference a parent`)
  if (job.parentSessionId !== delivery.parentSessionId) {
    invalid(`${path}.parentSessionId must own its job`)
  }
  if (parent.mode !== "candidate") invalid(`${path} requires a candidate parent`)
  recordMaximum(
    context.semanticHighWaterByParent,
    delivery.parentSessionId,
    delivery.semanticRevision
  )
  if (delivery.semanticRevision >= parent.nextSemanticRevision) {
    invalid(`${path}.semanticRevision exceeds the parent high-water mark`)
  }

  const revisionKey = JSON.stringify([delivery.parentSessionId, delivery.semanticRevision])
  if (context.parentSemanticRevisions.has(revisionKey)) {
    invalid(`duplicate parent semantic revision: ${revisionKey}`)
  }
  context.parentSemanticRevisions.add(revisionKey)

  for (const [segmentIndex, segment] of delivery.segments.entries()) {
    validateSegment(
      segment,
      delivery,
      segmentIndex,
      delivery.segments.length,
      path,
      context.segmentKeys
    )
  }
  if (delivery.state !== aggregateDeliveryState(delivery.segments)) {
    invalid(`${path}.state must aggregate its segment states`)
  }

  context.deliveriesById.set(delivery.eventId, delivery)
  const jobDeliveries = context.deliveriesByJob.get(delivery.jobId) ?? []
  jobDeliveries.push(delivery)
  context.deliveriesByJob.set(delivery.jobId, jobDeliveries)
}

function validateJobProtocolLinks(job, context) {
  const path = `jobs[${context.jobsById.get(job.id).index}]`
  const parent = context.parentsById.get(job.parentSessionId)
  if (!parent) invalid(`${path}.parentSessionId must reference a parent`)
  recordMaximum(context.semanticHighWaterByParent, job.parentSessionId, job.semanticRevision)
  if (job.semanticRevision >= parent.nextSemanticRevision && job.semanticRevision !== 0) {
    invalid(`${path}.semanticRevision exceeds the parent high-water mark`)
  }
  if (parent.mode === "legacy" && job.semanticRevision !== 0) {
    invalid(`${path}.semanticRevision must be 0 in legacy mode`)
  }

  const deliveries = context.deliveriesByJob.get(job.id) ?? []
  const terminal = isTerminalState(job.executionState)
  if (job.semanticRevision === 0) {
    if (deliveries.length !== 0)
      invalid(`${path} cannot have deliveries without semantic revisions`)
    if (parent.mode === "candidate" && (!terminal || job.notificationState !== "acknowledged")) {
      invalid(`${path} must have a candidate projection unless it is acknowledged legacy history`)
    }
    return
  }

  const latestRevision = Math.max(...deliveries.map((delivery) => delivery.semanticRevision), 0)
  if (latestRevision !== job.semanticRevision) {
    invalid(`${path}.semanticRevision must reference its latest retained delivery`)
  }
  const latest = deliveries.find((delivery) => delivery.semanticRevision === latestRevision)
  if (!latest) invalid(`${path}.semanticRevision must reference a delivery`)
  const outcomes = deliveries.filter((delivery) => OUTCOME_KIND_SET.has(delivery.kind))
  if (!terminal) {
    if (outcomes.length !== 0) invalid(`${path} cannot retain outcomes while active`)
    const expectedKind = job.executionState === "running" ? "launched" : "cancelling"
    if (latest.kind !== expectedKind) {
      invalid(`${path}.semanticRevision must match the active execution state`)
    }
    return
  }

  if (!OUTCOME_KIND_SET.has(latest.kind)) {
    invalid(`${path}.semanticRevision must reference an outcome for a terminal job`)
  }
  if (job.outcomeRevision === undefined) {
    invalid(`${path}.outcomeRevision is required for a candidate terminal job`)
  }
  if (job.outcomeRevision > job.semanticRevision) {
    invalid(`${path}.outcomeRevision must not exceed semanticRevision`)
  }
  const outcome = deliveries.find((delivery) => delivery.semanticRevision === job.outcomeRevision)
  if (!outcome || !OUTCOME_KIND_SET.has(outcome.kind)) {
    invalid(`${path}.outcomeRevision must reference a terminal or result-backfill delivery`)
  }
  const latestOutcomeRevision = Math.max(...outcomes.map((delivery) => delivery.semanticRevision))
  if (job.outcomeRevision !== latestOutcomeRevision) {
    invalid(`${path}.outcomeRevision must reference the latest outcome delivery`)
  }
  if (job.notificationState !== outcome.state) {
    invalid(`${path}.notificationState must project the latest outcome delivery`)
  }
}

function validateSupersession(context) {
  for (const [eventId, delivery] of context.deliveriesById) {
    if (delivery.state === "acknowledged") {
      if (delivery.supersededByEventId !== undefined) {
        invalid(`deliveries ${eventId} cannot be both acknowledged and superseded`)
      }
      continue
    }

    const laterAcknowledged = (context.deliveriesByJob.get(delivery.jobId) ?? []).filter(
      (candidate) =>
        candidate.semanticRevision > delivery.semanticRevision && candidate.state === "acknowledged"
    )
    if (delivery.supersededByEventId === undefined) {
      if (laterAcknowledged.length > 0) {
        invalid(`deliveries ${eventId} must reference the greatest later acknowledged full event`)
      }
      continue
    }

    const target = context.deliveriesById.get(delivery.supersededByEventId)
    if (
      !target ||
      target.jobId !== delivery.jobId ||
      target.parentSessionId !== delivery.parentSessionId ||
      target.semanticRevision <= delivery.semanticRevision ||
      target.state !== "acknowledged"
    ) {
      invalid(`deliveries ${eventId} has an invalid supersession reference`)
    }
    const greatestRevision = Math.max(
      ...laterAcknowledged.map((candidate) => candidate.semanticRevision)
    )
    if (target.semanticRevision !== greatestRevision) {
      invalid(`deliveries ${eventId} must reference the greatest later acknowledged event`)
    }
  }
}

function validateCheckpoint(checkpoint, index, context) {
  const path = `checkpoints[${index}]`
  requireObject(checkpoint, path)
  requireString(checkpoint, "parentSessionId", path)
  requireString(checkpoint, "checkpointId", path)
  requireSafeInteger(checkpoint, "checkpointSequence", path, { minimum: 1 })
  requireSafeInteger(checkpoint, "boardRevision", path)
  requireSafeInteger(checkpoint, "parentSemanticHighWater", path)
  requireHash(checkpoint, "payloadHash", path)
  requireSafeInteger(checkpoint, "shardCount", path, { minimum: 1 })
  if (checkpoint.encoding !== CHECKPOINT_ENCODING) invalid(`${path}.encoding is unsupported`)
  requireTimestamp(checkpoint, "createdAt", path)

  if (context.checkpointIds.has(checkpoint.checkpointId)) {
    invalid(`duplicate checkpoint ID: ${checkpoint.checkpointId}`)
  }
  context.checkpointIds.add(checkpoint.checkpointId)
  const sequenceKey = JSON.stringify([checkpoint.parentSessionId, checkpoint.checkpointSequence])
  if (context.checkpointSequences.has(sequenceKey)) {
    invalid(`duplicate parent checkpoint sequence: ${sequenceKey}`)
  }
  context.checkpointSequences.add(sequenceKey)

  const parent = context.parentsById.get(checkpoint.parentSessionId)
  if (!parent) invalid(`${path}.parentSessionId must reference a parent`)
  recordMaximum(
    context.checkpointHighWaterByParent,
    checkpoint.parentSessionId,
    checkpoint.checkpointSequence
  )
  if (parent.mode !== "candidate") invalid(`${path} requires a candidate parent`)
  if (checkpoint.checkpointSequence > parent.checkpointSequence) {
    invalid(`${path}.checkpointSequence exceeds the parent counter`)
  }
  if (checkpoint.boardRevision > context.snapshot.revision) {
    invalid(`${path}.boardRevision exceeds the snapshot revision`)
  }
  if (checkpoint.parentSemanticHighWater >= parent.nextSemanticRevision) {
    invalid(`${path}.parentSemanticHighWater exceeds the parent high-water mark`)
  }
}

function validateTombstone(tombstone, index, context) {
  const path = `tombstones[${index}]`
  requireObject(tombstone, path)
  for (const field of ["jobId", "alias", "host", "hostTaskId", "parentSessionId"]) {
    requireString(tombstone, field, path)
  }
  requireString(tombstone, "profileId", path, { optional: true })
  requireSafeInteger(tombstone, "terminalSemanticRevision", path)
  requireString(tombstone, "outcomeEventId", path, { optional: true })
  requireTimestamp(tombstone, "prunedAt", path)
  validateTombstoneArtifactIds(tombstone, path)
  if (tombstone.launch !== undefined) {
    validateTombstoneLaunch(tombstone.launch, `${path}.launch`)
  }

  const parent = context.parentsById.get(tombstone.parentSessionId)
  if (!parent) invalid(`${path}.parentSessionId must reference a parent`)
  recordMaximum(
    context.semanticHighWaterByParent,
    tombstone.parentSessionId,
    tombstone.terminalSemanticRevision
  )
  if (tombstone.terminalSemanticRevision >= parent.nextSemanticRevision) {
    invalid(`${path}.terminalSemanticRevision exceeds the parent high-water mark`)
  }
  if (tombstone.terminalSemanticRevision === 0) {
    if (tombstone.outcomeEventId !== undefined) {
      invalid(`${path}.outcomeEventId requires a candidate terminal revision`)
    }
  } else {
    if (tombstone.outcomeEventId !== `${tombstone.jobId}:${tombstone.terminalSemanticRevision}`) {
      invalid(`${path}.outcomeEventId must identify the terminal outcome`)
    }
    const revisionKey = JSON.stringify([
      tombstone.parentSessionId,
      tombstone.terminalSemanticRevision,
    ])
    if (context.parentSemanticRevisions.has(revisionKey)) {
      invalid(`duplicate parent semantic revision: ${revisionKey}`)
    }
    context.parentSemanticRevisions.add(revisionKey)
  }

  for (const identity of [tombstone.jobId, tombstone.alias]) {
    if (context.names.has(identity)) invalid(`duplicate job ID or alias: ${identity}`)
    context.names.add(identity)
  }
  const hostTask = JSON.stringify([tombstone.host, tombstone.hostTaskId])
  if (context.hostTasks.has(hostTask)) invalid(`duplicate host task: ${hostTask}`)
  context.hostTasks.add(hostTask)
}

function validateParentCounters(context) {
  for (const [index, parent] of context.snapshot.parents.entries()) {
    const maximumSemanticRevision =
      context.semanticHighWaterByParent.get(parent.parentSessionId) ?? 0
    if (parent.nextSemanticRevision !== maximumSemanticRevision + 1) {
      invalid(
        `parents[${index}].nextSemanticRevision must equal one plus the greatest retained semantic revision`
      )
    }
    const maximumCheckpointSequence =
      context.checkpointHighWaterByParent.get(parent.parentSessionId) ?? 0
    if (parent.checkpointSequence !== maximumCheckpointSequence) {
      invalid(
        `parents[${index}].checkpointSequence must equal the greatest retained checkpoint sequence`
      )
    }
  }
}

function validateCommonJobs(snapshot) {
  const context = {
    snapshot,
    names: new Set(),
    hostTasks: new Set(),
    launchKeys: new Set(),
    launchAttempts: new Set(),
    jobsById: new Map(),
    maximumJobRevision: 0,
  }

  for (const [index, job] of snapshot.jobs.entries()) {
    validateJob(job, index, snapshot.version)
    for (const identity of [job.id, job.alias]) {
      if (context.names.has(identity)) invalid(`duplicate job ID or alias: ${identity}`)
      context.names.add(identity)
    }
    const hostTask = JSON.stringify([job.host, job.hostTaskId])
    if (context.hostTasks.has(hostTask)) invalid(`duplicate host task: ${hostTask}`)
    context.hostTasks.add(hostTask)
    if (
      job.launch !== undefined &&
      Number.isInteger(job.launch.schemaVersion) &&
      job.launch.schemaVersion === 1
    ) {
      if (job.launch.launchKey !== undefined) {
        const launchKey = JSON.stringify([
          job.host,
          job.profileId ?? null,
          job.parentSessionId,
          job.launch.launchKey,
        ])
        if (context.launchKeys.has(launchKey)) {
          invalid(`duplicate launch key: ${job.launch.launchKey}`)
        }
        context.launchKeys.add(launchKey)
      }
      if (job.launch.hostAttemptId !== undefined) {
        const attempt = JSON.stringify([job.host, job.launch.hostAttemptId])
        if (context.launchAttempts.has(attempt)) {
          invalid(`duplicate launch attempt: ${job.launch.hostAttemptId}`)
        }
        context.launchAttempts.add(attempt)
      }
    }
    context.jobsById.set(job.id, { ...job, index })
    context.maximumJobRevision = Math.max(context.maximumJobRevision, job.revision)
  }

  if (snapshot.revision < context.maximumJobRevision) {
    invalid("revision must be greater than or equal to every job revision")
  }
  return context
}

export function emptyJobSnapshot() {
  return {
    version: 2,
    revision: 0,
    jobs: [],
    parents: [],
    deliveries: [],
    checkpoints: [],
    tombstones: [],
  }
}

export function validateJobSnapshot(snapshot) {
  if (
    isObject(snapshot) &&
    Number.isInteger(snapshot.version) &&
    snapshot.version > LATEST_JOB_SNAPSHOT_VERSION
  ) {
    throw new UnsupportedJobSnapshotVersionError(snapshot.version)
  }
  if (!isObject(snapshot)) invalid("snapshot must be an object")
  if (snapshot.version !== 1 && snapshot.version !== 2) {
    invalid(`unsupported version: ${snapshot.version}`)
  }
  if (!Number.isInteger(snapshot.revision) || snapshot.revision < 0) {
    invalid("revision must be a non-negative integer")
  }
  if (!Array.isArray(snapshot.jobs)) invalid("jobs must be an array")

  const common = validateCommonJobs(snapshot)
  if (snapshot.version === 1) return snapshot

  for (const field of ["parents", "deliveries", "checkpoints", "tombstones"]) {
    if (!Array.isArray(snapshot[field])) invalid(`${field} must be an array`)
  }

  const parentsById = new Map()
  for (const [index, parent] of snapshot.parents.entries()) {
    validateParent(parent, index)
    if (parentsById.has(parent.parentSessionId)) {
      invalid(`duplicate parent ID: ${parent.parentSessionId}`)
    }
    parentsById.set(parent.parentSessionId, parent)
  }

  const context = {
    ...common,
    jobsById: new Map(
      snapshot.jobs.map((job, index) => [
        job.id,
        Object.assign(Object.create(null), job, { index }),
      ])
    ),
    parentsById,
    deliveriesById: new Map(),
    deliveriesByJob: new Map(),
    parentSemanticRevisions: new Set(),
    semanticHighWaterByParent: new Map(),
    segmentKeys: new Set(),
    checkpointIds: new Set(),
    checkpointSequences: new Set(),
    checkpointHighWaterByParent: new Map(),
  }

  for (const [index, delivery] of snapshot.deliveries.entries()) {
    validateDelivery(delivery, index, context)
  }
  for (const job of snapshot.jobs) validateJobProtocolLinks(job, context)
  validateSupersession(context)
  for (const [index, checkpoint] of snapshot.checkpoints.entries()) {
    validateCheckpoint(checkpoint, index, context)
  }
  for (const [index, tombstone] of snapshot.tombstones.entries()) {
    validateTombstone(tombstone, index, context)
  }
  validateParentCounters(context)

  return snapshot
}

export function upgradeJobSnapshot(snapshot) {
  validateJobSnapshot(snapshot)
  if (snapshot.version === 2) return structuredClone(snapshot)

  const parents = []
  const parentIds = new Set()
  const jobs = snapshot.jobs.map((job) => {
    if (!parentIds.has(job.parentSessionId)) {
      parentIds.add(job.parentSessionId)
      parents.push({
        parentSessionId: job.parentSessionId,
        mode: "legacy",
        nextSemanticRevision: 1,
        checkpointSequence: 0,
      })
    }
    const upgradedJob = { ...structuredClone(job), semanticRevision: 0 }
    delete upgradedJob.outcomeRevision
    return upgradedJob
  })

  const upgraded = {
    version: 2,
    revision: snapshot.revision,
    jobs,
    parents,
    deliveries: [],
    checkpoints: [],
    tombstones: [],
  }
  return validateJobSnapshot(upgraded)
}
