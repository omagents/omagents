import { createHash } from "node:crypto"
import { resolve as resolvePath } from "node:path"

import { canonicalJson } from "./event-payload.js"
import { isTerminalState } from "./records.js"

export const LAUNCH_SCHEMA_VERSION = 1
export const LAUNCH_REQUEST_SCHEMA_VERSION = 1

/** A reserved launch key outlives the attempt for thirty days. */
export const LAUNCH_KEY_TTL_MS = 30 * 24 * 60 * 60 * 1000

export const LAUNCH_ADMISSIONS = Object.freeze([
  "prepared",
  "starting",
  "admitted",
  "unknown",
  "failed-safe",
])

export const LAUNCH_BINDINGS = Object.freeze(["preallocated", "host-assigned"])

export const LAUNCH_HANDOFF_STATES = Object.freeze(["pending", "sent", "unknown"])

export const LAUNCH_NATIVE_PROCESS = Object.freeze(["not_created", "exited", "unknown"])

export const LAUNCH_ERROR_CODES = Object.freeze({
  KEY_CONFLICT: "LAUNCH_KEY_CONFLICT",
  KEY_EXPIRED: "LAUNCH_KEY_EXPIRED",
  ATTEMPT_CONFLICT: "LAUNCH_ATTEMPT_CONFLICT",
  UNSUPPORTED: "LAUNCH_UNSUPPORTED",
  READBACK_FAILED: "LAUNCH_READBACK_FAILED",
  NOT_FAILED_SAFE: "LAUNCH_NOT_FAILED_SAFE",
  REQUEST_HASH_MISMATCH: "LAUNCH_REQUEST_HASH_MISMATCH",
  ILLEGAL_TRANSITION: "LAUNCH_ILLEGAL_TRANSITION",
  RETRY_LINKAGE: "LAUNCH_RETRY_LINKAGE",
})

const ADMISSION_SET = new Set(LAUNCH_ADMISSIONS)
const BINDING_SET = new Set(LAUNCH_BINDINGS)
const HANDOFF_SET = new Set(LAUNCH_HANDOFF_STATES)
const NATIVE_PROCESS_SET = new Set(LAUNCH_NATIVE_PROCESS)
const SHA256_PATTERN = /^[0-9a-f]{64}$/

export class LaunchError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = "LaunchError"
    this.code = code
    Object.assign(this, details)
  }
}

export function isLaunchAdmission(value) {
  return ADMISSION_SET.has(value)
}

export function isLaunchBinding(value) {
  return BINDING_SET.has(value)
}

export function isLaunchHandoffState(value) {
  return HANDOFF_SET.has(value)
}

export function isLaunchNativeProcess(value) {
  return NATIVE_PROCESS_SET.has(value)
}

const RETRY_GRANT_BRAND = Symbol.for("omagents.authoritativeTerminalRetry")

/**
 * Trusted research requeue authorizes one fresh generation after an
 * authoritative native terminal outcome. Only host code holding the Research
 * dispatcher can create one; a model argument, prompt, or dispatch JSON cannot.
 */
export function createAuthoritativeTerminalRetryGrant({
  runId,
  dispatchId,
  leaseGeneration,
  previousJobId,
} = {}) {
  if (
    !isNonEmptyString(runId) ||
    !isNonEmptyString(dispatchId) ||
    !isNonEmptyString(previousJobId)
  ) {
    throw new TypeError("a retry grant requires runId, dispatchId, and previousJobId")
  }
  if (!Number.isInteger(leaseGeneration) || leaseGeneration < 2) {
    throw new TypeError("a retry grant requires a lease generation of at least 2")
  }
  const grant = { schemaVersion: 1, runId, dispatchId, leaseGeneration, previousJobId }
  Object.defineProperty(grant, RETRY_GRANT_BRAND, { value: true, enumerable: false })
  return Object.freeze(grant)
}

export function isAuthoritativeTerminalRetryGrant(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    value[RETRY_GRANT_BRAND] === true &&
    value.schemaVersion === 1 &&
    isNonEmptyString(value.runId) &&
    isNonEmptyString(value.dispatchId) &&
    Number.isInteger(value.leaseGeneration) &&
    value.leaseGeneration >= 2 &&
    isNonEmptyString(value.previousJobId)
  )
}

/** Validate one grant against the exact launch key generation and predecessor. */
export function assertAuthoritativeTerminalRetryGrant(grant, { launchKey, previousJobId } = {}) {
  if (!isAuthoritativeTerminalRetryGrant(grant)) {
    throw new LaunchError(
      LAUNCH_ERROR_CODES.RETRY_LINKAGE,
      "An authoritative terminal retry requires a trusted host grant"
    )
  }
  const generation = parseLaunchGeneration(launchKey)
  if (
    !generation ||
    generation.prefix !== grant.dispatchId ||
    generation.generation !== grant.leaseGeneration ||
    previousJobId !== grant.previousJobId
  ) {
    throw new LaunchError(
      LAUNCH_ERROR_CODES.RETRY_LINKAGE,
      "The retry grant does not match the launch generation and predecessor",
      { launchKey, previousJobId }
    )
  }
  return true
}

export function isLaunchHash(value) {
  return typeof value === "string" && SHA256_PATTERN.test(value)
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0
}

function requireField(launch, field) {
  if (!isNonEmptyString(launch?.[field])) {
    throw new TypeError(`canonicalLaunchRequest requires a non-empty ${field}`)
  }
  return launch[field]
}

function optionalObject(value, field) {
  if (value === undefined) return undefined
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`canonicalLaunchRequest requires ${field} to be an object when present`)
  }
  return value
}

/**
 * Canonical request identity for one launch attempt.
 *
 * The canonical object deliberately remains in memory only. Board persistence
 * stores the resulting SHA-256, never the prompt, cwd, model, or environment
 * values that produced it. Secrets supplied through `env` therefore take part
 * in conflict detection without ever being logged or persisted.
 */
export function canonicalLaunchRequest(launch) {
  if (launch === null || typeof launch !== "object" || Array.isArray(launch)) {
    throw new TypeError("canonicalLaunchRequest requires a launch object")
  }
  const host = requireField(launch, "host")
  const parentSessionId = requireField(launch, "parentSessionId")
  const prompt = requireField(launch, "prompt")
  const hostAttemptId = requireField(launch, "hostAttemptId")
  const agent = isNonEmptyString(launch.agent) ? launch.agent : "unknown"

  const canonical = {
    schemaVersion: LAUNCH_REQUEST_SCHEMA_VERSION,
    host,
    ...(isNonEmptyString(launch.profileId) ? { profileId: launch.profileId } : {}),
    parentSessionId,
    agent,
    prompt,
    ...(typeof launch.cwd === "string" && launch.cwd.length > 0
      ? { cwd: resolvePath(launch.cwd) }
      : {}),
    ...(launch.model === undefined ? {} : { model: launch.model }),
    ...(launch.thinking === undefined ? {} : { thinking: launch.thinking }),
    ...(launch.resultBinding === undefined
      ? {}
      : { resultBinding: optionalObject(launch.resultBinding, "resultBinding") }),
    ...(launch.leaseAttempts === undefined
      ? {}
      : { leaseAttempts: optionalObject(launch.leaseAttempts, "leaseAttempts") }),
    ...(launch.env === undefined ? {} : { env: optionalObject(launch.env, "env") }),
    ...(launch.retryGrant === undefined
      ? {}
      : {
          retry: {
            runId: launch.retryGrant.runId,
            dispatchId: launch.retryGrant.dispatchId,
            leaseGeneration: launch.retryGrant.leaseGeneration,
            previousJobId: launch.retryGrant.previousJobId,
          },
        }),
    hostAttemptId,
  }

  const serialized = canonicalJson(canonical)
  return {
    schemaVersion: LAUNCH_REQUEST_SCHEMA_VERSION,
    hashAlgorithm: "sha256",
    canonical,
    requestHash: createHash("sha256").update(serialized).digest("hex"),
  }
}

/** The Board key namespace is host, profile, parent session, and launch key. */
export function launchKeyNamespace({ host, profileId, parentSessionId, launchKey }) {
  if (!isNonEmptyString(host)) throw new TypeError("launch key requires a host")
  if (!isNonEmptyString(parentSessionId)) {
    throw new TypeError("launch key requires a parentSessionId")
  }
  if (!isNonEmptyString(launchKey)) throw new TypeError("launch key requires a launchKey")
  return canonicalJson([host, profileId ?? null, parentSessionId, launchKey])
}

/**
 * Classify a same-key retry from durable admission state plus the process-local
 * start gate. `replay:"safe"` is claimed only for an in-process prepared join
 * or a proven failed-safe not_created record; every other path reconciles or
 * reuses the original record without starting a second native attempt.
 */
export function classifyLaunchRetry({ job, gate, now }) {
  const launch = job?.launch ?? {}
  if (launch.expiresAt !== undefined && launch.expiresAt <= now) {
    return { action: "expired", replay: "never", admission: launch.admission ?? "admitted" }
  }
  const admission = launch.admission ?? "admitted"
  if (isTerminalState(job.executionState)) {
    if (admission === "failed-safe") return { action: "reuse", replay: "safe", admission }
    if (admission === "admitted") return { action: "reuse", replay: "never", admission }
    if (admission === "prepared" && launch.nativeProcess === "not_created") {
      return { action: "reuse", replay: "never", admission }
    }
    // A terminal record that never reached a trustworthy admission (prepared,
    // starting, or unknown) is effects-unknown: never start it again.
    return { action: "reconcile", replay: "never", admission }
  }
  if (admission === "prepared") {
    if (gate && gate.attemptId === launch.hostAttemptId) {
      if (gate.state === "prepared") {
        return { action: "reuse", replay: "safe", admission }
      }
      if (gate.state === "starting" || gate.state === "started") {
        return { action: "reuse", replay: "never", admission, effects: "pending" }
      }
    }
    return { action: "reconcile", replay: "never", admission }
  }
  if (admission === "starting") {
    if (gate && gate.attemptId === launch.hostAttemptId) {
      return { action: "reuse", replay: "never", admission, effects: "pending" }
    }
    return { action: "reconcile", replay: "never", admission }
  }
  if (admission === "failed-safe") return { action: "reuse", replay: "safe", admission }
  if (admission === "unknown") return { action: "reconcile", replay: "never", admission }
  return { action: "reuse", replay: "never", admission }
}

// The Board owns the durable transactions; these wrappers keep the required
// launch interface in one importable module.
export function prepareLaunch(board, launch) {
  return board.prepareLaunch(launch)
}

/**
 * A failed-safe admission needs structured creation evidence from the trusted
 * runner: direct not_created, no spawn, no creation, a proven ENOENT, no
 * artifact, and the runner's own failed-safe verdict. A caller-supplied
 * classification label alone is never accepted.
 */
export function isTrustedFailedSafeEvidence(evidence) {
  return Boolean(
    evidence &&
    evidence.schemaVersion === 1 &&
    evidence.direct === "not_created" &&
    evidence.spawn === "not_created" &&
    evidence.creation === "not_created" &&
    evidence.creationError === "ENOENT" &&
    evidence.artifacts === "none" &&
    evidence.failedSafe === true
  )
}

/**
 * Parse the plan's generation-qualified launch key shape (`dispatch:generation`)
 * so an explicit retry can prove it advances the predecessor generation.
 */
export function parseLaunchGeneration(launchKey) {
  if (typeof launchKey !== "string") return undefined
  const separator = launchKey.lastIndexOf(":")
  if (separator <= 0 || separator === launchKey.length - 1) return undefined
  const prefix = launchKey.slice(0, separator)
  const generation = Number(launchKey.slice(separator + 1))
  if (!Number.isSafeInteger(generation) || generation < 1) return undefined
  return { prefix, generation }
}

export function enterLaunchGate(board, jobId, attemptId, options) {
  return board.enterLaunchGate(jobId, attemptId, options)
}

export function recordLaunchAdmission(board, input) {
  return board.recordLaunchAdmission(input)
}

export function bindHostTask(board, input) {
  return board.bindHostTask(input)
}

export function readbackLaunch(board, input) {
  return board.readbackLaunch(input)
}
