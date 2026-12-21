import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"

import { createTrustedResultWriter, isInvocationContext } from "./authorization.js"
import { buildJobResult, isFutureJobResult } from "./job-board/result.js"
import { isTerminalState } from "./job-board/records.js"
import {
  readPinnedFile,
  RESEARCH_ERROR_CODES,
  ResearchError,
  resolveRegisteredLayout,
  validateResearchRunId,
} from "./research-registration.js"
import { verifyBoardBinding, verifyDispatchAttempt } from "./research-dispatch.js"

/**
 * Deterministic Deep Research completion export and trusted Board ingestion.
 *
 * The manifest is always an untrusted hint. Ingestion re-runs the deterministic
 * findings reconstruction, securely reads the exact staged bytes, recomputes the
 * typed result and content hash, imports binding-scoped artifacts, and only then
 * writes through the trusted result writer.
 */
export const RESEARCH_COMPLETION_SCHEMA_VERSION = 1
export const RESEARCH_COMPLETION_ERROR_CODES = Object.freeze({
  DIGEST_CONFLICT: "ERR_RESEARCH_COMPLETION_DIGEST",
  EVIDENCE_PATH: "ERR_RESEARCH_COMPLETION_EVIDENCE_PATH",
  PARTIAL_GROUP: "ERR_RESEARCH_COMPLETION_PARTIAL_GROUP",
  NOT_TERMINAL: "ERR_RESEARCH_COMPLETION_NOT_TERMINAL",
  INVALID_STATE: RESEARCH_ERROR_CODES.INVALID_STATE,
  NOT_FOUND: RESEARCH_ERROR_CODES.NOT_FOUND,
  UNSUPPORTED: RESEARCH_ERROR_CODES.UNSUPPORTED,
})
export const RESEARCH_COMPLETION_CODES = RESEARCH_COMPLETION_ERROR_CODES
export const RESEARCH_EVIDENCE_MEDIA_TYPE = "application/json"

const SHA256_PATTERN = /^[0-9a-f]{64}$/
const TASK_OUTCOMES = new Set(["completed", "no_evidence"])
const MAX_TASK_SUMMARY_CHARS = 4096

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

function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

function completionError(code, message, details = {}) {
  return new ResearchError(code, message, details)
}

function assertAllowedFields(options, allowed, operation) {
  if (!isObject(options)) throw new TypeError(`${operation} requires an options object`)
  const unknown = Object.keys(options).filter((key) => !allowed.includes(key))
  if (unknown.length > 0) {
    throw new TypeError(`${operation} does not accept ${unknown.sort().join(", ")}`)
  }
}

function languageForCounts(tasks) {
  const completed = tasks.filter((task) => task.outcome === "completed").length
  const noEvidence = tasks.length - completed
  return `Research dispatch complete: ${completed} completed, ${noEvidence} no_evidence`
}

function safeEvidenceRelativePath(relativePath) {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw completionError(
      RESEARCH_COMPLETION_ERROR_CODES.EVIDENCE_PATH,
      "Every completion evidence record requires a run-relative path"
    )
  }
  if (
    relativePath.includes("\\") ||
    relativePath.includes("\0") ||
    isAbsolute(relativePath) ||
    /^[A-Za-z]:/.test(relativePath)
  ) {
    throw completionError(
      RESEARCH_COMPLETION_ERROR_CODES.EVIDENCE_PATH,
      "Completion evidence paths must be canonical run-relative paths"
    )
  }
  const segments = relativePath.split("/")
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw completionError(
      RESEARCH_COMPLETION_ERROR_CODES.EVIDENCE_PATH,
      "Completion evidence paths cannot traverse or be empty"
    )
  }
  return relativePath
}

function completionManifestOf(exported) {
  if (!isObject(exported) || !isObject(exported.manifest)) {
    throw completionError(
      RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
      "The completion engine did not return a manifest"
    )
  }
  return exported.manifest
}

function assertCompletionSchema(manifest) {
  if (manifest.schemaVersion === RESEARCH_COMPLETION_SCHEMA_VERSION) return
  if (
    Number.isInteger(manifest.schemaVersion) &&
    manifest.schemaVersion > RESEARCH_COMPLETION_SCHEMA_VERSION
  ) {
    throw completionError(
      RESEARCH_COMPLETION_ERROR_CODES.UNSUPPORTED,
      "The completion manifest was written by a newer version"
    )
  }
  throw completionError(
    RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
    "The completion manifest schema is unsupported"
  )
}

function assertCompletionIdentity(manifest, attempt, dispatchId) {
  for (const [field, expected] of [
    ["runId", attempt.resultBinding.runId],
    ["dispatchId", dispatchId],
    ["leaseGeneration", attempt.leaseGeneration],
    ["planSha256", attempt.planSha256],
    ["actionDigest", attempt.actionDigest],
    ["leaseDigest", attempt.leaseDigest],
  ]) {
    if (manifest[field] !== expected) {
      throw completionError(
        RESEARCH_COMPLETION_ERROR_CODES.DIGEST_CONFLICT,
        `The completion manifest ${field} does not match the trusted dispatch attempt`
      )
    }
  }
}

function assertCompletionCollections(manifest, exported) {
  if (!Array.isArray(manifest.tasks) || !Array.isArray(exported.files)) {
    throw completionError(
      RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
      "The completion manifest requires tasks and staged files"
    )
  }
}

// Task evidence is normalized in declaration order; every rejection names the
// exact array index so a caller can repair the deterministic export.
function normalizeCompletionTask(task, index, { attempt, expectedTaskIds, seen }) {
  assertCompletionTaskIdentity(task, index, expectedTaskIds, seen)
  assertCompletionTaskEvidence(task, attempt)
  return completionTaskView(task)
}

function assertCompletionTaskIdentity(task, index, expectedTaskIds, seen) {
  if (!isObject(task) || !isNonEmptyString(task.taskId)) {
    throw completionError(
      RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
      `completion.tasks[${index}] is invalid`
    )
  }
  if (seen.has(task.taskId)) {
    throw completionError(
      RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
      `completion.tasks[${index}] repeats ${task.taskId}`
    )
  }
  seen.add(task.taskId)
  if (!expectedTaskIds.includes(task.taskId)) {
    throw completionError(
      RESEARCH_COMPLETION_ERROR_CODES.PARTIAL_GROUP,
      `Completion task ${task.taskId} is not part of this dispatch`
    )
  }
}

function assertCompletionTaskEvidence(task, attempt) {
  if (!TASK_OUTCOMES.has(task.outcome)) {
    throw completionError(
      RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
      `Completion task ${task.taskId} has an invalid outcome`
    )
  }
  if (task.leaseAttempt !== attempt.leaseAttempts[task.taskId]) {
    throw completionError(
      RESEARCH_COMPLETION_ERROR_CODES.DIGEST_CONFLICT,
      `Completion task ${task.taskId} does not match its lease attempt`
    )
  }
  if (typeof task.evidenceSha256 !== "string" || !SHA256_PATTERN.test(task.evidenceSha256)) {
    throw completionError(
      RESEARCH_COMPLETION_ERROR_CODES.DIGEST_CONFLICT,
      `Completion task ${task.taskId} has an invalid evidence hash`
    )
  }
  if (
    task.summary !== undefined &&
    (typeof task.summary !== "string" || task.summary.length > MAX_TASK_SUMMARY_CHARS)
  ) {
    throw completionError(
      RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
      `Completion task ${task.taskId} has an invalid summary`
    )
  }
}

function completionTaskView(task) {
  return {
    taskId: task.taskId,
    outcome: task.outcome,
    summary:
      task.summary ??
      `${task.outcome === "completed" ? "Validated" : "No evidence for"} ${task.taskId}`,
    leaseAttempt: task.leaseAttempt,
    evidenceSha256: task.evidenceSha256,
    evidencePath: safeEvidenceRelativePath(task.evidencePath),
    usableFindings: Number.isInteger(task.usableFindings) ? task.usableFindings : 0,
    sourceCount: Number.isInteger(task.sourceCount) ? task.sourceCount : 0,
  }
}

function assertCompletionTaskCoverage(tasks, expectedTaskIds, seen) {
  if (
    tasks.length !== expectedTaskIds.length ||
    !expectedTaskIds.every((taskId) => seen.has(taskId))
  ) {
    throw completionError(
      RESEARCH_COMPLETION_ERROR_CODES.PARTIAL_GROUP,
      "A completion manifest must cover every task in the dispatch group exactly once"
    )
  }
}

// Staged evidence must stay inside the owner-reserved staging directory; the
// resolved absolute path is what the secure reader later pins.
function collectStagedCompletionFiles(exported, stagingDir) {
  const staged = new Map()
  for (const [index, file] of exported.files.entries()) {
    if (!isObject(file) || !isNonEmptyString(file.taskId)) {
      throw completionError(
        RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
        `completion.files[${index}] is invalid`
      )
    }
    if (staged.has(file.taskId)) {
      throw completionError(
        RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
        `completion.files[${index}] repeats ${file.taskId}`
      )
    }
    const relativePath = safeEvidenceRelativePath(file.relativePath)
    const absolute = resolve(stagingDir, relativePath)
    const relation = relative(stagingDir, absolute)
    if (relation.startsWith("..") || isAbsolute(relation) || relation === "") {
      throw completionError(
        RESEARCH_COMPLETION_ERROR_CODES.EVIDENCE_PATH,
        "Completion evidence must stay inside its owner-reserved staging directory"
      )
    }
    staged.set(file.taskId, { relativePath, absolute, mediaType: file.mediaType })
  }
  return staged
}

function assertStagedCompletionCoverage(staged, tasks, expectedTaskIds) {
  if (!expectedTaskIds.every((taskId) => staged.has(taskId)) || staged.size !== tasks.length) {
    throw completionError(
      RESEARCH_COMPLETION_ERROR_CODES.PARTIAL_GROUP,
      "Every completion task requires exactly one staged evidence file"
    )
  }
}

/**
 * Validate an untrusted completion manifest against the trusted attempt and the
 * exact bytes the engine staged. Any mismatch fails closed before a Board write.
 */
export function validateResearchCompletionManifest(
  exported,
  { attempt, dispatchId, stagingDir } = {}
) {
  const manifest = completionManifestOf(exported)
  assertCompletionSchema(manifest)
  assertCompletionIdentity(manifest, attempt, dispatchId)
  assertCompletionCollections(manifest, exported)

  const expectedTaskIds = Object.keys(attempt.leaseAttempts).sort()
  const seen = new Set()
  const tasks = manifest.tasks.map((task, index) =>
    normalizeCompletionTask(task, index, { attempt, expectedTaskIds, seen })
  )
  tasks.sort((left, right) => left.taskId.localeCompare(right.taskId))
  assertCompletionTaskCoverage(tasks, expectedTaskIds, seen)

  const staged = collectStagedCompletionFiles(exported, stagingDir)
  assertStagedCompletionCoverage(staged, tasks, expectedTaskIds)
  return { manifest, tasks, staged }
}

async function readSecureStagedFile(filePath, { fsImpl, maxBytes }) {
  try {
    return await readPinnedFile(filePath, {
      fsImpl,
      maxBytes,
      label: "Completion evidence",
    })
  } catch (error) {
    if (error instanceof ResearchError && error.code === RESEARCH_ERROR_CODES.UNSUPPORTED) {
      throw completionError(RESEARCH_COMPLETION_ERROR_CODES.UNSUPPORTED, error.message)
    }
    if (error instanceof ResearchError) {
      throw completionError(RESEARCH_COMPLETION_ERROR_CODES.EVIDENCE_PATH, error.message)
    }
    throw error
  }
}

function verifyStagedBytes(validated, { fsImpl }) {
  return Promise.all(
    validated.tasks.map(async (task) => {
      const staged = validated.staged.get(task.taskId)
      const bytes = await readSecureStagedFile(staged.absolute, {
        fsImpl,
        maxBytes: 64 * 1024 * 1024,
      })
      const digest = sha256(bytes)
      if (digest !== task.evidenceSha256) {
        throw completionError(
          RESEARCH_COMPLETION_ERROR_CODES.DIGEST_CONFLICT,
          `Completion evidence ${task.taskId} does not match its recomputed hash`
        )
      }
      return { ...task, bytes, mediaType: staged.mediaType ?? RESEARCH_EVIDENCE_MEDIA_TYPE }
    })
  )
}

function artifactImportKey(attempt, task) {
  return {
    schemaVersion: 1,
    runId: attempt.resultBinding.runId,
    dispatchId: attempt.dispatchId,
    leaseAttempt: task.leaseAttempt,
    taskId: task.taskId,
    artifactKind: "evidence",
    evidenceSha256: task.evidenceSha256,
  }
}

function typedResultFor(tasks, refsByTask) {
  const typedTasks = tasks.map((task) => ({
    taskId: task.taskId,
    outcome: task.outcome,
    summary: task.summary,
    attempts: task.leaseAttempt,
    artifacts: [refsByTask.get(task.taskId)],
  }))
  const artifacts = typedTasks.flatMap((task) => task.artifacts)
  return buildJobResult({
    summary: languageForCounts(tasks),
    tasks: typedTasks,
    artifacts,
  })
}

/**
 * Trusted host ingestion. The host owns Board and artifact stores; this module
 * never writes from Python or MCP, and every observation revalidates identity,
 * evidence bytes, and content hashes before a single Board mutation.
 */
export function createResearchIngestion({
  registrations,
  board,
  artifacts,
  engine,
  clock,
  stagingRoot,
  fsImpl = fs,
} = {}) {
  if (!registrations || typeof registrations.getRun !== "function") {
    throw new TypeError("createResearchIngestion requires a registration store")
  }
  if (!board || typeof board.recordResult !== "function" || typeof board.get !== "function") {
    throw new TypeError("createResearchIngestion requires a Job Board")
  }
  if (!artifacts || typeof artifacts.importArtifact !== "function") {
    throw new TypeError("createResearchIngestion requires an artifact store")
  }
  if (!isObject(engine) || typeof engine.exportCompletion !== "function") {
    throw new TypeError("createResearchIngestion requires a completion engine")
  }
  if (!isNonEmptyString(stagingRoot)) {
    throw new TypeError("createResearchIngestion requires a profile staging root")
  }
  const now = normalizeClock(clock)

  async function requireRun({ invocation, runId }) {
    if (!isInvocationContext(invocation)) {
      throw new TypeError("research ingestion requires a host-created invocation")
    }
    validateResearchRunId(runId)
    const registration = await registrations.getRun({ invocation, runId })
    if (!isObject(registration.seal)) {
      throw completionError(
        RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
        "A research run must be sealed before export"
      )
    }
    return registration
  }

  async function requireAttempt({ invocation, runId, dispatchId }) {
    const registration = await requireRun({ invocation, runId })
    const dispatch = registration.dispatches?.[dispatchId]
    const attempt = dispatch?.generations?.[String(dispatch?.currentGeneration)]
    if (!isObject(attempt)) {
      throw completionError(
        RESEARCH_COMPLETION_ERROR_CODES.NOT_FOUND,
        "No authorized research dispatch attempt exists for this identity"
      )
    }
    // The same digest verification the dispatcher uses; a tampered record
    // cannot reach export or ingestion.
    verifyDispatchAttempt(attempt, {
      dispatchId,
      planSha256: registration.seal.planSha256,
    })
    return { registration, dispatch, attempt }
  }

  async function exportCompletion({ invocation, runId, dispatchId } = {}) {
    const { registration, attempt } = await requireAttempt({ invocation, runId, dispatchId })
    const stagingDir = join(
      stagingRoot,
      registration.runId,
      dispatchId,
      String(attempt.leaseGeneration)
    )
    await registrations.assertDispatchEligible({ invocation, runId })
    const sealed = await registrations.readSealedPlan({ invocation, runId })
    await fsImpl.rm(stagingDir, { recursive: true, force: true })
    await fsImpl.mkdir(stagingDir, { recursive: true })
    const exported = await engine.exportCompletion({
      registration,
      layout: resolveRegisteredLayout(registration),
      dispatchId,
      attempt,
      sealedPlanBytes: sealed.bytes,
      stagingDir,
      taskIds: Object.keys(attempt.leaseAttempts).sort(),
    })
    const validated = validateResearchCompletionManifest(exported, {
      attempt,
      dispatchId,
      stagingDir,
    })
    const tasks = await verifyStagedBytes(validated, { fsImpl })
    return {
      registration,
      attempt,
      dispatchId,
      manifest: exported.manifest,
      tasks,
      stagingDir,
    }
  }

  return {
    exportCompletion,

    async ingestBoundResult(options) {
      assertAllowedFields(
        options,
        ["invocation", "runId", "dispatchId", "jobId", "evidenceOverride"],
        "ingestBoundResult"
      )
      const { invocation, runId, dispatchId, jobId } = options
      const { registration, attempt } = await requireAttempt({ invocation, runId, dispatchId })
      if (attempt.admission !== "admitted") {
        throw completionError(
          RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
          "Only an admitted research attempt can be ingested"
        )
      }
      if (attempt.jobId !== jobId) {
        throw completionError(
          RESEARCH_COMPLETION_ERROR_CODES.NOT_FOUND,
          "No authorized research job exists for this dispatch attempt"
        )
      }
      const job = board.get(jobId)
      if (!job) {
        throw completionError(
          RESEARCH_COMPLETION_ERROR_CODES.NOT_FOUND,
          "No authorized research job exists for this dispatch attempt"
        )
      }
      // Recompute the full binding from the trusted attempt: scope, attempt,
      // launch key, result binding, per-task lease attempts, and the canonical
      // launch request hash must all agree with the Board row.
      verifyBoardBinding({ attempt, registration, job })
      if (!isTerminalState(job.executionState)) {
        throw completionError(
          RESEARCH_COMPLETION_ERROR_CODES.NOT_TERMINAL,
          "Completion cannot be ingested before the native job reaches a terminal state"
        )
      }
      if (job.result !== undefined && isFutureJobResult(job.result)) {
        throw completionError(
          RESEARCH_COMPLETION_ERROR_CODES.UNSUPPORTED,
          "A future typed result can never be replaced by research ingestion"
        )
      }

      const exported = await exportCompletion({ invocation, runId, dispatchId })
      if (isObject(options.evidenceOverride)) {
        for (const [taskId, bytes] of Object.entries(options.evidenceOverride)) {
          const task = exported.tasks.find((candidate) => candidate.taskId === taskId)
          if (!task) {
            throw completionError(
              RESEARCH_COMPLETION_ERROR_CODES.DIGEST_CONFLICT,
              "An evidence override must address a staged task"
            )
          }
          await fsImpl.writeFile(
            join(exported.stagingDir, task.evidencePath),
            Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes), "utf8")
          )
        }
        // Re-verify every byte: an override that changes evidence fails closed.
        exported.tasks = await verifyStagedBytes(
          {
            tasks: exported.tasks,
            staged: new Map(
              exported.tasks.map((task) => [
                task.taskId,
                {
                  relativePath: task.evidencePath,
                  absolute: join(exported.stagingDir, task.evidencePath),
                  mediaType: task.mediaType,
                },
              ])
            ),
          },
          { fsImpl }
        )
      }

      await registrations.assertDispatchEligible({ invocation, runId })
      const owner = {
        kind: "job",
        host: registration.host,
        profileId: registration.profileId,
        parentSessionId: registration.parentSessionId,
        jobId,
      }
      const refsByTask = new Map()
      for (const task of exported.tasks) {
        const ref = await artifacts.importArtifact(owner, artifactImportKey(attempt, task), {
          mediaType: task.mediaType ?? RESEARCH_EVIDENCE_MEDIA_TYPE,
          stagingPath: join(exported.stagingDir, task.evidencePath),
          expectedSha256: task.evidenceSha256,
          sourceBytes: task.bytes.length,
          bytes: task.bytes,
        })
        refsByTask.set(task.taskId, ref)
      }
      const built = typedResultFor(exported.tasks, refsByTask)
      const refs = built.artifacts ?? []

      if (job.result !== undefined && job.result.contentHash === built.contentHash) {
        await artifacts.markReferenced(refs.map((ref) => ref.id))
        return { action: "unchanged", result: board.get(jobId).result, artifacts: refs }
      }

      const writer = createTrustedResultWriter({
        host: registration.host,
        profileId: registration.profileId,
        kind: "research-ingestion",
      })
      let written
      try {
        written = await board.recordResult(jobId, built, {
          writer,
          attemptId: job.launch.hostAttemptId,
        })
      } catch (error) {
        if (/conflict/i.test(error?.message ?? "")) {
          throw completionError(
            RESEARCH_COMPLETION_ERROR_CODES.DIGEST_CONFLICT,
            "A different typed result is already recorded for this job",
            { cause: error }
          )
        }
        throw error
      }
      await artifacts.markReferenced(refs.map((ref) => ref.id))
      return {
        action: "ingested",
        result: written?.result ?? board.get(jobId).result,
        artifacts: refs,
      }
    },

    now,
  }
}
