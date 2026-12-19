import { createHash } from "node:crypto"

import { validateArtifactRef } from "../artifact-ref.js"
import { EXECUTION_STATES } from "./records.js"
import { canonicalJson } from "./event-payload.js"

export const JOB_RESULT_SCHEMA_VERSION = 1
export const RESULT_TASK_OUTCOMES = Object.freeze(["completed", "failed", "no_evidence", "skipped"])
export const RESULT_DIAGNOSTIC_LEVELS = Object.freeze(["info", "warning", "error"])

const EXECUTION_STATE_SET = new Set(EXECUTION_STATES)
const TASK_OUTCOME_SET = new Set(RESULT_TASK_OUTCOMES)
const DIAGNOSTIC_LEVEL_SET = new Set(RESULT_DIAGNOSTIC_LEVELS)
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key)

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function invalid(message) {
  throw new TypeError(`Invalid job result: ${message}`)
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0
}

function requireString(record, field, path, { optional = false, allowEmpty = false } = {}) {
  const value = record[field]
  if (optional && value === undefined) return
  if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
    invalid(`${path}.${field} must be ${allowEmpty ? "a" : "a non-empty"} string`)
  }
}

function requireNonNegativeInteger(record, field, path, optional = false) {
  const value = record[field]
  if (optional && value === undefined) return
  if (!Number.isSafeInteger(value) || value < 0) {
    invalid(`${path}.${field} must be a non-negative safe integer`)
  }
}

function validateTask(task, index, path) {
  if (!isObject(task)) invalid(`${path}.tasks[${index}] must be an object`)
  const taskPath = `${path}.tasks[${index}]`
  requireString(task, "taskId", taskPath)
  if (!TASK_OUTCOME_SET.has(task.outcome)) {
    invalid(`${taskPath}.outcome is invalid: ${task.outcome}`)
  }
  requireString(task, "summary", taskPath, { optional: true, allowEmpty: true })
  if (task.artifacts !== undefined) {
    if (!Array.isArray(task.artifacts)) invalid(`${taskPath}.artifacts must be an array`)
    for (const [artifactIndex, artifact] of task.artifacts.entries()) {
      validateArtifactRef(artifact, `${taskPath}.artifacts[${artifactIndex}]`)
    }
  }
  requireNonNegativeInteger(task, "attempts", taskPath, true)
}

function validateDiagnostic(diagnostic, index, path) {
  if (!isObject(diagnostic)) invalid(`${path}.diagnostics[${index}] must be an object`)
  const diagnosticPath = `${path}.diagnostics[${index}]`
  requireString(diagnostic, "code", diagnosticPath)
  requireString(diagnostic, "message", diagnosticPath)
  if (diagnostic.level !== undefined && !DIAGNOSTIC_LEVEL_SET.has(diagnostic.level)) {
    invalid(`${diagnosticPath}.level is invalid`)
  }
  if (diagnostic.jobId !== undefined) requireString(diagnostic, "jobId", diagnosticPath)
}

function validateLegacyProjection(projection, path) {
  if (!isObject(projection)) invalid(`${path}.legacyProjection must be an object`)
  const projectionPath = `${path}.legacyProjection`
  requireString(projection, "resultSummary", projectionPath, { optional: true, allowEmpty: true })
  if (
    projection.executionState !== undefined &&
    !EXECUTION_STATE_SET.has(projection.executionState)
  ) {
    invalid(`${projectionPath}.executionState is invalid`)
  }
}

/**
 * The typed content hash covers exactly the authoritative typed payload. The
 * legacy projection is synchronization metadata and is deliberately excluded so
 * old readers writing summaries cannot change typed identity.
 */
export function computeResultContentHash(result) {
  if (!isObject(result)) throw new TypeError("result must be an object")
  const cover = {
    schemaVersion: result.schemaVersion,
    ...(result.summary === undefined ? {} : { summary: result.summary }),
    ...(result.tasks === undefined ? {} : { tasks: result.tasks }),
    ...(result.artifacts === undefined ? {} : { artifacts: result.artifacts }),
    ...(result.diagnostics === undefined ? {} : { diagnostics: result.diagnostics }),
  }
  return createHash("sha256").update(canonicalJson(cover), "utf8").digest("hex")
}

export function isFutureJobResult(result) {
  return isObject(result) && Number.isInteger(result.schemaVersion) && result.schemaVersion > 1
}

/**
 * Validate a known result schema. A future sub-version is preserved as opaque
 * JSON for the current code; it is never interpreted, repaired, or deleted.
 */
export function validateJobResult(result, path = "result") {
  if (!isObject(result)) invalid(`${path} must be an object`)
  if (!Number.isInteger(result.schemaVersion)) {
    invalid(`${path}.schemaVersion must be an integer`)
  }
  if (result.schemaVersion > JOB_RESULT_SCHEMA_VERSION) return result
  if (result.schemaVersion !== JOB_RESULT_SCHEMA_VERSION) {
    invalid(`${path}.schemaVersion is unsupported: ${result.schemaVersion}`)
  }

  requireString(result, "summary", path, { optional: true, allowEmpty: true })
  if (typeof result.contentHash !== "string" || !SHA256_PATTERN.test(result.contentHash)) {
    invalid(`${path}.contentHash must be a lowercase SHA-256 hash`)
  }
  if (result.tasks !== undefined) {
    if (!Array.isArray(result.tasks)) invalid(`${path}.tasks must be an array`)
    for (const [index, task] of result.tasks.entries()) validateTask(task, index, path)
  }
  if (result.artifacts !== undefined) {
    if (!Array.isArray(result.artifacts)) invalid(`${path}.artifacts must be an array`)
    for (const [index, artifact] of result.artifacts.entries()) {
      validateArtifactRef(artifact, `${path}.artifacts[${index}]`)
    }
  }
  if (result.diagnostics !== undefined) {
    if (!Array.isArray(result.diagnostics)) invalid(`${path}.diagnostics must be an array`)
    for (const [index, diagnostic] of result.diagnostics.entries()) {
      validateDiagnostic(diagnostic, index, path)
    }
  }
  if (result.legacyProjection !== undefined) {
    validateLegacyProjection(result.legacyProjection, path)
  }
  const expected = computeResultContentHash(result)
  if (expected !== result.contentHash) {
    invalid(`${path}.contentHash does not match its typed content`)
  }
  return result
}

/**
 * Build a canonical result record from a trusted writer's typed payload. The
 * caller may supply a contentHash; a mismatch fails closed.
 */
export function buildJobResult(input, { legacyProjection } = {}) {
  if (!isObject(input)) throw new TypeError("result input must be an object")
  if (input.schemaVersion !== undefined && input.schemaVersion !== JOB_RESULT_SCHEMA_VERSION) {
    if (Number.isInteger(input.schemaVersion) && input.schemaVersion > JOB_RESULT_SCHEMA_VERSION) {
      return structuredClone(input)
    }
    throw new TypeError(`Unsupported job result schemaVersion: ${input.schemaVersion}`)
  }
  const result = {
    schemaVersion: JOB_RESULT_SCHEMA_VERSION,
    ...(input.summary === undefined ? {} : { summary: input.summary }),
    ...(input.tasks === undefined ? {} : { tasks: input.tasks }),
    ...(input.artifacts === undefined ? {} : { artifacts: input.artifacts }),
    ...(input.diagnostics === undefined ? {} : { diagnostics: input.diagnostics }),
    ...(legacyProjection === undefined ? {} : { legacyProjection }),
  }
  const computed = computeResultContentHash(result)
  if (input.contentHash !== undefined && input.contentHash !== computed) {
    throw new TypeError("result.contentHash does not match its typed content")
  }
  result.contentHash = computed
  return validateJobResult(result)
}

/**
 * Legacy projections never pollute typed fields. When a typed result exists and
 * a legacy reader supplies a different summary, record the new projection on the
 * result (outside typed content) and let readers see the conflict instead of
 * pretending they agree.
 */
export function projectLegacyResult(result, { resultSummary, executionState } = {}) {
  if (!isObject(result) || isFutureJobResult(result)) return result
  const legacyProjection = {
    ...(result.legacyProjection ?? {}),
    ...(resultSummary === undefined ? {} : { resultSummary }),
    ...(executionState === undefined ? {} : { executionState }),
  }
  return { ...result, legacyProjection }
}

export function resultProjectionConflict(job) {
  const result = job?.result
  if (!isObject(result) || isFutureJobResult(result)) return false
  const typed = result.summary
  const projected = result.legacyProjection?.resultSummary
  if (typed !== undefined && projected !== undefined) return typed !== projected
  if (typed !== undefined && job.resultSummary !== undefined) return typed !== job.resultSummary
  return false
}

export function resultPreviewSource(job) {
  const result = job?.result
  if (isObject(result) && !isFutureJobResult(result) && result.summary !== undefined) {
    return result.summary
  }
  if (isObject(result) && isFutureJobResult(result)) return undefined
  return job?.resultSummary
}

/**
 * Every artifact reference the result owns, including task-level refs. IDs are
 * deterministic, so duplicate top-level/task references de-duplicate cleanly.
 */
export function resultArtifacts(job) {
  const result = job?.result
  if (!isObject(result) || isFutureJobResult(result)) return []
  const refs = []
  const seen = new Set()
  const add = (artifact) => {
    if (!isObject(artifact) || typeof artifact.id !== "string") return
    if (seen.has(artifact.id)) return
    seen.add(artifact.id)
    refs.push(artifact)
  }
  if (Array.isArray(result.artifacts)) result.artifacts.forEach(add)
  if (Array.isArray(result.tasks)) {
    for (const task of result.tasks) {
      if (Array.isArray(task?.artifacts)) task.artifacts.forEach(add)
    }
  }
  return refs
}

export function resultFingerprint(job) {
  const result = job?.result
  if (!isObject(result)) return null
  return {
    schemaVersion: result.schemaVersion,
    contentHash: typeof result.contentHash === "string" ? result.contentHash : null,
  }
}

export function hasOwnResult(job) {
  return hasOwn(job ?? {}, "result")
}
