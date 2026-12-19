import { resolve } from "node:path"

export const JOB_SCOPE_SCHEMA_VERSION = 1
export const INVOCATION_CONTEXT_SCHEMA_VERSION = 1
export const INVOCATION_PRINCIPAL_KINDS = Object.freeze(["local", "subagent", "remote"])

const INVOCATION_BRAND = Symbol.for("omagents.invocationContext")
const TRUSTED_WRITER_BRAND = Symbol.for("omagents.trustedResultWriter")
const TRUSTED_WRITER_KINDS = new Set(["runner", "research-ingestion"])

export const RESULT_WRITER_CODES = Object.freeze({
  UNTRUSTED: "ERR_RESULT_WRITER_UNTRUSTED",
  SCOPE_MISMATCH: "ERR_RESULT_WRITER_SCOPE_MISMATCH",
})

export class AuthorizationError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = "AuthorizationError"
    // An unauthorized job and an unknown job are indistinguishable to callers.
    this.code = "ERR_JOB_NOT_AUTHORIZED"
    Object.assign(this, details)
  }
}

export class ResultWriterError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = "ResultWriterError"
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

function requireNonEmptyString(value, name) {
  if (!isNonEmptyString(value)) throw new TypeError(`${name} must be a non-empty string`)
}

/**
 * JobScope is derived from a real host invocation or trusted legacy adoption.
 * It is never accepted from model parameters, prompts, or Remote request bodies.
 */
export function normalizeJobScope(scope) {
  if (!isObject(scope)) throw new TypeError("scope must be an object")
  const unknown = Object.keys(scope).filter(
    (key) => !["host", "profileId", "parentSessionId"].includes(key)
  )
  if (unknown.length > 0) throw new TypeError(`scope accepts only host, profileId, parentSessionId`)
  requireNonEmptyString(scope.host, "scope.host")
  requireNonEmptyString(scope.profileId, "scope.profileId")
  requireNonEmptyString(scope.parentSessionId, "scope.parentSessionId")
  return Object.freeze({
    schemaVersion: JOB_SCOPE_SCHEMA_VERSION,
    host: scope.host,
    profileId: scope.profileId,
    parentSessionId: scope.parentSessionId,
  })
}

export function normalizePrincipal(principal) {
  if (!isObject(principal)) throw new TypeError("principal must be an object")
  const unknown = Object.keys(principal).filter(
    (key) => !["host", "profileId", "sessionId", "kind"].includes(key)
  )
  if (unknown.length > 0) {
    throw new TypeError("principal accepts only host, profileId, sessionId, kind")
  }
  requireNonEmptyString(principal.host, "principal.host")
  requireNonEmptyString(principal.profileId, "principal.profileId")
  requireNonEmptyString(principal.sessionId, "principal.sessionId")
  if (!INVOCATION_PRINCIPAL_KINDS.includes(principal.kind)) {
    throw new TypeError(`principal.kind must be one of ${INVOCATION_PRINCIPAL_KINDS.join(", ")}`)
  }
  return Object.freeze({
    host: principal.host,
    profileId: principal.profileId,
    sessionId: principal.sessionId,
    kind: principal.kind,
  })
}

/**
 * Build the only object `authorizeJob` accepts. The brand and freeze keep a
 * plain object decoded from model arguments from claiming manageAll or a
 * trusted root.
 */
export function createInvocationContext({ principal, scope, manageAll = false, trustedRoot } = {}) {
  const normalizedPrincipal = normalizePrincipal(principal)
  const normalizedScope = normalizeJobScope(scope)
  if (normalizedPrincipal.host !== normalizedScope.host) {
    throw new TypeError("principal.host must equal scope.host")
  }
  if (normalizedPrincipal.profileId !== normalizedScope.profileId) {
    throw new TypeError("principal.profileId must equal scope.profileId")
  }
  if (typeof manageAll !== "boolean") throw new TypeError("manageAll must be a boolean")
  if (manageAll && normalizedPrincipal.kind !== "local") {
    throw new TypeError("manageAll is a host-local capability and requires a local principal")
  }
  let canonicalTrustedRoot
  if (trustedRoot !== undefined) {
    requireNonEmptyString(trustedRoot, "trustedRoot")
    canonicalTrustedRoot = resolve(trustedRoot)
  }

  const invocation = {
    schemaVersion: INVOCATION_CONTEXT_SCHEMA_VERSION,
    principal: normalizedPrincipal,
    scope: normalizedScope,
    manageAll,
    ...(canonicalTrustedRoot === undefined ? {} : { trustedRoot: canonicalTrustedRoot }),
  }
  Object.defineProperty(invocation, INVOCATION_BRAND, { value: true, enumerable: false })
  return Object.freeze(invocation)
}

export function isInvocationContext(value) {
  return Boolean(isObject(value) && value[INVOCATION_BRAND] === true)
}

function assertInvocation(invocation) {
  if (!isInvocationContext(invocation)) {
    throw new TypeError("invocation must be created by createInvocationContext()")
  }
}

export function scopeForJob(job) {
  return {
    host: job?.host,
    profileId: job?.profileId,
    parentSessionId: job?.parentSessionId,
  }
}

function sameScopeIdentity(job, scope) {
  return (
    isNonEmptyString(job?.host) &&
    isNonEmptyString(job?.profileId) &&
    job.host === scope.host &&
    job.profileId === scope.profileId
  )
}

/**
 * Default authorization: host, profile, and parent session must all match. A
 * subagent principal is further bound to the child session it actually drives.
 * `manageAll` is only for host-local management surfaces and still cannot cross
 * host or profile.
 */
export function authorizeJob(job, invocation) {
  assertInvocation(invocation)
  if (!isObject(job)) throw new AuthorizationError("No authorized job exists for this identity")
  const { scope, principal, manageAll } = invocation
  if (!sameScopeIdentity(job, scope)) {
    throw new AuthorizationError("No authorized job exists for this identity")
  }
  if (manageAll) return true
  if (job.parentSessionId !== scope.parentSessionId) {
    throw new AuthorizationError("No authorized job exists for this identity")
  }
  if (principal.kind === "subagent" && job.hostTaskId !== principal.sessionId) {
    throw new AuthorizationError("No authorized job exists for this identity")
  }
  return true
}

export function isJobAuthorized(job, invocation) {
  try {
    return authorizeJob(job, invocation) === true
  } catch (error) {
    if (error instanceof AuthorizationError) return false
    throw error
  }
}

export function assertJobAuthorized(job, invocation) {
  if (!isJobAuthorized(job, invocation)) {
    throw new AuthorizationError("No authorized job exists for this identity")
  }
  return true
}

/**
 * Authorization health is a host-management surface: a local principal or an
 * explicitly host-approved principal only. Ordinary remote callers never see it.
 */
export function authorizeHealth(invocation, { hostApproved = false } = {}) {
  assertInvocation(invocation)
  if (hostApproved === true) return true
  const { principal, manageAll } = invocation
  if (principal.kind === "local") return true
  if (manageAll === true) return true
  return false
}

/**
 * Every artifact read is authorized at read time. A job-owned artifact is read
 * only through its job scope; an LSP recovery artifact requires the host's
 * trusted recovery authorizer. Unknown and unauthorized artifacts share one
 * not-found outcome.
 */
export function authorizeArtifactRead(artifact, invocation, { job, authorizeRecovery } = {}) {
  assertInvocation(invocation)
  const owner = artifact?.owner
  if (!isObject(owner)) return false
  if (owner.kind === "job") {
    if (!isObject(job)) return false
    return isJobAuthorized(job, invocation)
  }
  if (owner.kind === "lsp-transaction") {
    if (typeof authorizeRecovery !== "function") return false
    return authorizeRecovery(owner, invocation) === true
  }
  return false
}

/**
 * Host result writers are opaque branded capabilities created by trusted host
 * code. Model arguments cannot produce one, and the writer is bound to the
 * profile that created it.
 */
export function createTrustedResultWriter({ host, profileId, kind = "runner" } = {}) {
  requireNonEmptyString(host, "host")
  requireNonEmptyString(profileId, "profileId")
  if (!TRUSTED_WRITER_KINDS.has(kind)) {
    throw new TypeError(`writer.kind must be one of ${[...TRUSTED_WRITER_KINDS].join(", ")}`)
  }
  const writer = { host, profileId, kind }
  Object.defineProperty(writer, TRUSTED_WRITER_BRAND, { value: true, enumerable: false })
  return Object.freeze(writer)
}

export function assertTrustedResultWriter(writer, job) {
  if (!isObject(writer) || writer[TRUSTED_WRITER_BRAND] !== true) {
    throw new ResultWriterError(
      RESULT_WRITER_CODES.UNTRUSTED,
      "Typed job results may only be written by a trusted host result writer"
    )
  }
  if (!isObject(job) || writer.host !== job.host || job.profileId !== writer.profileId) {
    throw new ResultWriterError(
      RESULT_WRITER_CODES.SCOPE_MISMATCH,
      "The result writer is not bound to this job's host and profile"
    )
  }
  return true
}
