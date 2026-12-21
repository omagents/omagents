/**
 * Host capability contract.
 *
 * `getHostCapabilities()` is static metadata: which operations a host adapter
 * can implement at all, and which runtime evidence each one needs.
 * `resolveHostCapabilities()` merges that metadata with real runtime evidence
 * (project trust, delayed capability activation, host hooks, OS process/FS
 * primitives, profile ownership, and Board durability). Anything that is not
 * proven stays `unknown`, and `assertCapability()` refuses `unknown` exactly
 * like `unsupported`, so an unproven capability is never a success claim.
 * Static metadata and evidence requirements live in declarative host manifests.
 */

import {
  boardEvidence,
  evaluateEvidence,
  normalizeBoardStatus,
  normalizeOwnership,
  normalizeTrust,
} from "./evidence.js"
import {
  CAPABILITY_OPERATIONS,
  DEFAULT_HOST_CAPABILITY_HOSTS,
  DEFAULT_HOST_MANIFEST_REGISTRY,
  findHostManifest,
  HOST_CAPABILITY_SCHEMA_VERSION,
} from "./hosts/host-manifest.js"

export { CAPABILITY_OPERATIONS, evaluateEvidence, HOST_CAPABILITY_SCHEMA_VERSION }

export const CAPABILITY_STATUSES = Object.freeze(["supported", "unsupported", "unknown"])

const OPERATION_SET = new Set(CAPABILITY_OPERATIONS)
const MAX_HOST_VERSION_BYTES = 64

export class UnsupportedCapabilityError extends Error {
  constructor(
    message,
    { code = "ERR_CAPABILITY_UNSUPPORTED", host, operation, status, reason } = {}
  ) {
    super(message)
    this.name = "UnsupportedCapabilityError"
    this.code = code
    this.host = host
    this.operation = operation
    this.status = status
    this.reason = reason
  }
}

/** Static host metadata only: no runtime verdict and no evidence are returned. */
export function getHostCapabilities(host, { registry = DEFAULT_HOST_MANIFEST_REGISTRY } = {}) {
  const metadata = findHostManifest(host, { registry })?.capabilities
  if (!metadata) {
    throw new UnsupportedCapabilityError(`Unknown host capability metadata: ${host}`, {
      code: "ERR_HOST_CAPABILITY_UNKNOWN_HOST",
      host: typeof host === "string" ? host : String(host),
    })
  }
  return metadata
}

/**
 * Resolve one host's runtime capability evidence.
 *
 * @param {object} [options]
 * @param {string} options.host Host identifier.
 * @param {string | undefined} [options.hostVersion] Host version evidence.
 * @param {object | undefined} [options.evidence] Runtime evidence (trust, ownership, board, proofs).
 * @param {object | undefined} [options.registry] Optional scoped host-manifest registry override.
 */
export function resolveHostCapabilities({
  host,
  hostVersion,
  evidence,
  registry = DEFAULT_HOST_MANIFEST_REGISTRY,
} = {}) {
  const metadata = getHostCapabilities(host, { registry })
  const version = parseHostVersion(hostVersion, metadata.versionSupport)
  const hostVersionStatus = version.supported ? "supported" : "unknown"
  const trust = normalizeTrust(evidence?.trust)
  const ownership = normalizeOwnership(evidence?.ownership)
  const board = normalizeBoard(evidence?.board)
  const proofs = evidence?.proofs ?? {}

  const capabilities = {}
  for (const operationId of CAPABILITY_OPERATIONS) {
    capabilities[operationId] = evaluateOperation({
      metadata,
      operationId,
      versionSupported: version.supported,
      evidence,
      proofs,
    })
  }

  return Object.freeze({
    schemaVersion: HOST_CAPABILITY_SCHEMA_VERSION,
    host: metadata.host,
    hostVersion: version.version,
    hostVersionStatus,
    trust,
    ownership,
    board,
    capabilities: Object.freeze(capabilities),
  })
}

/**
 * Fail closed: only a proven capability passes. `unknown` is not permission.
 */
export function assertCapability(resolved, operationId) {
  const decision = resolved?.capabilities?.[operationId]
  if (!OPERATION_SET.has(operationId) || decision === undefined) {
    throw new UnsupportedCapabilityError(`Unknown capability operation: ${operationId}`, {
      code: "ERR_CAPABILITY_UNKNOWN_OPERATION",
      host: resolved?.host,
      operation: typeof operationId === "string" ? operationId : String(operationId),
    })
  }
  if (decision.status === "supported") return decision
  throw new UnsupportedCapabilityError(
    `${resolved.host}: ${operationId} is ${decision.status} (${decision.reason})`,
    {
      host: resolved.host,
      operation: operationId,
      status: decision.status,
      reason: decision.reason,
    }
  )
}

/**
 * Bounded, sanitized diagnostics for host health records. Reasons are static
 * contract strings, so no path, credential, or caller text can leak here.
 */
export function capabilityDiagnostics(resolved) {
  const diagnostics = []
  for (const operationId of CAPABILITY_OPERATIONS) {
    const decision = resolved?.capabilities?.[operationId]
    if (!decision || decision.status === "supported") continue
    diagnostics.push({
      code:
        decision.status === "unsupported" ? "ERR_CAPABILITY_UNSUPPORTED" : "ERR_CAPABILITY_UNKNOWN",
      message: bounded(
        `${resolved.host}: ${operationId} is ${decision.status} (${decision.reason})`
      ),
    })
  }
  return diagnostics
}

/**
 * Board persistence evidence that withdraws durable launch admission, replay,
 * and artifact writes. Core records `ERR_JOB_BOARD_PERSIST` for every rejected
 * save/flush; store-level `ERR_JOB_STORE_*` diagnostics mean the same thing for
 * a host that reads the store directly.
 */
export function isJobBoardPersistenceDegraded(diagnostics) {
  if (!Array.isArray(diagnostics)) return false
  return diagnostics.some(
    (diagnostic) =>
      diagnostic?.code === "ERR_JOB_BOARD_PERSIST" ||
      (typeof diagnostic?.code === "string" && diagnostic.code.startsWith("ERR_JOB_STORE_"))
  )
}

export function isSupportedHostId(host, { registry = DEFAULT_HOST_MANIFEST_REGISTRY } = {}) {
  return findHostManifest(host, { registry }) !== undefined
}

export const HOST_CAPABILITY_HOSTS = DEFAULT_HOST_CAPABILITY_HOSTS

function bounded(text) {
  const bytes = Buffer.from(text, "utf8")
  if (bytes.length <= 512) return text
  return bytes
    .subarray(0, 512)
    .toString("utf8")
    .replace(/\uFFFD$/, "")
}

function parseHostVersion(hostVersion, versionSupport) {
  if (typeof hostVersion !== "string") return { version: null, supported: false }
  const normalized = bounded(hostVersion.trim(), MAX_HOST_VERSION_BYTES)
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-+][0-9A-Za-z.-]+)?$/.exec(normalized)
  if (!match) return { version: normalized, supported: false }
  const major = Number(match[1])
  const minor = Number(match[2])
  const supported =
    major === versionSupport.major &&
    minor >= versionSupport.minMinor &&
    (versionSupport.maxMinor === undefined || minor <= versionSupport.maxMinor)
  return { version: normalized, supported }
}

function normalizeBoard(board) {
  const status = normalizeBoardStatus(board)
  const evidence = boardEvidence(board, status)
  return Object.freeze({
    status,
    durable: status === "durable",
    writable: evidence.writable === true,
    artifacts: evidence.artifacts === true,
  })
}

function evaluateOperation({ metadata, operationId, versionSupported, evidence, proofs }) {
  const spec = metadata.operations[operationId]
  if (!spec.host) return Object.freeze({ status: "unsupported", reason: spec.reason })

  const requirement = evaluateEvidence(spec.requirements, evidence)
  if (requirement.status === "unsupported") {
    return Object.freeze({ status: "unsupported", reason: requirement.reason })
  }

  // Trust, OS, ownership, Board durability, hooks, and delayed activation are
  // never replaced by a caller proof: an unproven prerequisite stays unknown.
  if (requirement.status !== "supported") {
    return Object.freeze({ status: "unknown", reason: requirement.reason })
  }

  const proof = proofs?.[operationId]
  if (proof === false) {
    return Object.freeze({
      status: "unsupported",
      reason: "runtime evidence proved the operation unavailable",
    })
  }
  if (proof === true) {
    // A proven operation replaces only the host-version claim.
    return Object.freeze({ status: "supported", reason: "runtime evidence proved the operation" })
  }
  if (!versionSupported) {
    return Object.freeze({ status: "unknown", reason: "the host version is not proven" })
  }
  return Object.freeze({ status: "supported", reason: spec.reason })
}
