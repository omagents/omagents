import { createHash } from "node:crypto"

import { AuthorizationError, authorizeJob, isJobAuthorized } from "./authorization.js"
import { canonicalJson } from "./job-board/event-payload.js"
import {
  isFutureJobResult,
  resultArtifacts,
  resultPreviewSource,
  resultProjectionConflict,
} from "./job-board/result.js"
import { toPublicArtifactRef } from "./artifact-ref.js"
import {
  PUBLIC_MESSAGE_MAX_BYTES,
  sanitizePublicError,
  truncatePublicText,
} from "./public-error.js"

export const JOB_DTO_SCHEMA_VERSION = 1
export const RESULT_PREVIEW_MAX_BYTES = 4096
export const ERROR_MESSAGE_MAX_BYTES = PUBLIC_MESSAGE_MAX_BYTES
export const ERROR_CODE_MAX_BYTES = 128

/**
 * The complete allowlist for every public Job DTO. Internal revision, physical
 * handles, owner metadata, launch/reaping history, raw diagnostics, and
 * profile-wide counters never leave the Core boundary.
 */
export const PUBLIC_JOB_DTO_FIELDS = Object.freeze([
  "schemaVersion",
  "id",
  "alias",
  "host",
  "parentSessionId",
  "agent",
  "description",
  "executionState",
  "notificationState",
  "launchedAt",
  "updatedAt",
  "terminalAt",
  "cancelRequestedAt",
  "elapsedSeconds",
  "resultPreview",
  "resultPreviewTruncated",
  "projectionConflict",
  "artifacts",
  "error",
])

export const PUBLIC_ARTIFACT_REF_FIELDS = Object.freeze([
  "schemaVersion",
  "id",
  "mediaType",
  "sha256",
  "sourceBytes",
  "storedBytes",
  "complete",
])

const EXECUTION_STATES = new Set([
  "running",
  "cancelling",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
])
const NOTIFICATION_STATES = new Set(["pending", "injected", "acknowledged"])

export function truncateUtf8(value, maxBytes) {
  return truncatePublicText(value, maxBytes)
}

function elapsedSeconds(job, now) {
  const launchedAt = Number(job.launchedAt)
  if (!Number.isFinite(launchedAt)) return 0
  const end = Number.isFinite(job.terminalAt) ? job.terminalAt : now
  return Math.max(0, Math.round((end - launchedAt) / 1000))
}

function boundedError(error) {
  // One shared public-error boundary: bounded code/message, no stack, details,
  // URI, credential, query, or physical path.
  return sanitizePublicError(error)
}

function publicArtifacts(job) {
  const artifacts = resultArtifacts(job)
  if (artifacts.length === 0) return []
  return artifacts.map((artifact) => {
    const ref = toPublicArtifactRef({
      artifactId: artifact.id,
      mediaType: artifact.mediaType,
      sha256: artifact.sha256,
      sourceBytes: artifact.sourceBytes,
      storedBytes: artifact.storedBytes,
      complete: artifact.complete,
    })
    return Object.freeze({ ...ref })
  })
}

/**
 * The only public Job projection boundary. `view()` authorizes the exact host,
 * profile, and parent scope of one retained record and then projects the single
 * allowlisted public DTO shape; an unauthorized or unknown record produces the
 * same authorization failure. Every host read path calls this (or
 * `viewMany`/`viewStatus`), so no adapter can invent a second projection or a
 * compatibility alias for internal fields.
 */
export function view(job, invocation, { now = Date.now() } = {}) {
  authorizeJob(job, invocation)
  if (!EXECUTION_STATES.has(job.executionState)) {
    throw new TypeError("Job execution state is not public")
  }

  const preview = truncateUtf8(resultPreviewSource(job) ?? "", RESULT_PREVIEW_MAX_BYTES)
  const projectionConflict = resultProjectionConflict(job)
  const artifacts = publicArtifacts(job)
  const error = boundedError(job.error)

  const dto = {
    schemaVersion: JOB_DTO_SCHEMA_VERSION,
    id: job.id,
    alias: job.alias,
    host: job.host,
    parentSessionId: job.parentSessionId,
    agent: job.agent,
    description: job.description,
    executionState: job.executionState,
    launchedAt: job.launchedAt,
    updatedAt: job.updatedAt,
    elapsedSeconds: elapsedSeconds(job, now),
    resultPreview: preview.value,
    resultPreviewTruncated: preview.truncated,
    projectionConflict,
    artifacts: Object.freeze(artifacts),
  }
  if (job.notificationState !== undefined) {
    if (!NOTIFICATION_STATES.has(job.notificationState)) {
      throw new TypeError("Job notification state is not public")
    }
    dto.notificationState = job.notificationState
  }
  if (Number.isFinite(job.terminalAt)) dto.terminalAt = job.terminalAt
  if (Number.isFinite(job.cancelRequestedAt)) dto.cancelRequestedAt = job.cancelRequestedAt
  if (error !== undefined) dto.error = error

  // Defensive allowlist: a future internal field cannot leak by being spread.
  for (const key of Object.keys(dto)) {
    if (!PUBLIC_JOB_DTO_FIELDS.includes(key)) delete dto[key]
  }
  return Object.freeze(dto)
}

/**
 * Plan-documented name for the same single projection boundary; it is the same
 * function object as `view`, never a second implementation.
 */
export const toPublicJobDto = view

export function viewMany(jobs, invocation, options = {}) {
  const dtos = []
  for (const job of jobs) {
    if (isJobAuthorized(job, invocation)) dtos.push(view(job, invocation, options))
  }
  return dtos
}

export const toPublicJobDtos = viewMany

/**
 * The public status projection is computed only from visible semantic DTOs. It
 * excludes elapsed time and every clock-derived value so hidden activity and
 * clock movement cannot change it.
 */
/**
 * The canonical scoped status read for every host tool and Remote surface.
 */
export const viewStatus = buildScopedJobStatus

export function hashJobProjection(jobs) {
  const projection = jobs.map((job) => {
    const { elapsedSeconds: _elapsed, ...semantic } = job
    return semantic
  })
  return createHash("sha256").update(canonicalJson(projection), "utf8").digest("hex")
}

export function buildScopedJobStatus(
  board,
  invocation,
  { now = board.now?.() ?? Date.now(), parentSessionId } = {}
) {
  const scoped = parentSessionId === undefined ? board.list() : board.list({ parentSessionId })
  const jobs = viewMany(scoped, invocation, { now })
  const counts = {
    running: 0,
    cancelling: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    interrupted: 0,
  }
  for (const job of jobs) counts[job.executionState] += 1

  return {
    schemaVersion: JOB_DTO_SCHEMA_VERSION,
    scopeProjectionHash: hashJobProjection(jobs),
    total: jobs.length,
    ...counts,
    pendingOutcomes: jobs.filter((job) => job.notificationState === "pending").length,
    ...(jobs.length === 0 ? { message: "No background tasks found." } : {}),
    tasks: jobs,
  }
}

/**
 * Watch frames are driven only by this stable projection hash. A time-only
 * change never produces a frame, and neither do invisible job mutations.
 */
export function stableWatchProjectionHash(jobs) {
  return hashJobProjection(jobs)
}

export function assertPublicJobDto(dto) {
  for (const key of Object.keys(dto)) {
    if (!PUBLIC_JOB_DTO_FIELDS.includes(key)) {
      throw new Error(`Public Job DTO contains an unsupported field: ${key}`)
    }
  }
  for (const artifact of dto.artifacts ?? []) {
    for (const key of Object.keys(artifact)) {
      if (!PUBLIC_ARTIFACT_REF_FIELDS.includes(key)) {
        throw new Error(`Public ArtifactRef contains an unsupported field: ${key}`)
      }
    }
  }
  return dto
}

export function assertJobVisibility(job, invocation) {
  if (!isJobAuthorized(job, invocation)) {
    throw new AuthorizationError("No authorized job exists for this identity")
  }
  return true
}

export { isFutureJobResult }
