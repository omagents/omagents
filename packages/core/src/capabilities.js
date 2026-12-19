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
 */

export const HOST_CAPABILITY_SCHEMA_VERSION = 1

export const CAPABILITY_STATUSES = Object.freeze(["supported", "unsupported", "unknown"])

export const CAPABILITY_OPERATIONS = Object.freeze([
  "cancel",
  "continuation",
  "input",
  "lsp",
  "process-tree",
  "secure-mutation",
  "keyed-dispatch",
  "artifact-write",
])

const OPERATION_SET = new Set(CAPABILITY_OPERATIONS)
const MAX_HOST_VERSION_BYTES = 64

/**
 * Requirement descriptors are static strings so evidence, reasons, and
 * diagnostics never contain paths, secrets, or caller-provided text.
 */
const REQUIREMENT_REASONS = Object.freeze({
  "hook:session.interrupt": "the host interrupt hook is not proven",
  "hook:subagents.interrupt": "the native subagent interrupt is not proven",
  "hook:session.followup": "native session continuation is not proven",
  "hook:session.input": "native input delivery is not proven",
  "os:process-group": "a verifiable process group is not proven",
  "os:process-direct": "a verifiable direct process handle is not proven",
  "os:secure-mutation": "a secure conditional mutation primitive is not proven",
  "activation:tools": "the tool capability is not active yet",
  "lsp:engine": "no LSP engine is active",
  "trust:trusted": "the project is not proven trusted",
  "ownership:owned": "this runtime is not the profile owner",
  "board:durable": "the Job Board is not durable",
  "board:writable": "the Job Board is not writable",
  "board:artifacts": "profile-scoped artifact writes are not proven",
})

const VERSION_SUPPORT = Object.freeze({
  "opencode-v2": Object.freeze({ major: 2, minMinor: 0 }),
  codex: Object.freeze({ major: 0, minMinor: 172 }),
  dsh: Object.freeze({ major: 0, minMinor: 3, maxMinor: 3 }),
  pi: Object.freeze({ major: 1, minMinor: 10 }),
})

function operation(host, reason, requirements) {
  return Object.freeze({
    host,
    reason,
    ...(requirements === undefined ? {} : { requirements: Object.freeze(requirements) }),
  })
}

const HOST_METADATA = Object.freeze({
  "opencode-v2": Object.freeze({
    schemaVersion: HOST_CAPABILITY_SCHEMA_VERSION,
    host: "opencode-v2",
    hostFamily: "opencode",
    displayName: "OpenCode 2.x",
    versionSupport: VERSION_SUPPORT["opencode-v2"],
    board: Object.freeze({ mode: "profile", ownership: "tenure", lock: "tenure" }),
    hooks: Object.freeze([
      "session.hook",
      "session.interrupt",
      "session.context",
      "tool.transform",
      "command.transform",
      "event.subscribe",
    ]),
    operations: Object.freeze({
      cancel: operation(true, "OpenCode interrupts the native child session", {
        anyOf: Object.freeze(["hook:session.interrupt"]),
      }),
      continuation: operation(true, "OpenCode keeps native session follow-up rounds", {
        allOf: Object.freeze(["hook:session.followup"]),
      }),
      input: operation(false, "OpenCode exposes no verified steer/input surface for a job"),
      lsp: operation(true, "OpenCode can host the Core LSP engine on its tool surface", {
        allOf: Object.freeze(["activation:tools", "lsp:engine"]),
      }),
      "process-tree": operation(
        false,
        "OpenCode owns child lifecycle without a verifiable whole-tree primitive"
      ),
      "secure-mutation": operation(
        true,
        "OpenCode can host the Core secure mutation adapter on a POSIX root",
        { allOf: Object.freeze(["trust:trusted", "os:secure-mutation"]) }
      ),
      "keyed-dispatch": operation(
        false,
        "generic keyed launch is unsupported; trusted research dispatch uses its own lease"
      ),
      "artifact-write": operation(true, "profile-owned artifact writes", {
        allOf: Object.freeze(["ownership:owned", "board:durable", "board:artifacts"]),
      }),
    }),
  }),
  dsh: Object.freeze({
    schemaVersion: HOST_CAPABILITY_SCHEMA_VERSION,
    host: "dsh",
    hostFamily: "dsh",
    displayName: "DeepSeek Harness 0.3.x",
    versionSupport: VERSION_SUPPORT.dsh,
    board: Object.freeze({ mode: "profile", ownership: "tenure", lock: "tenure" }),
    hooks: Object.freeze([
      "subagents.interrupt",
      "subagents.resolveName",
      "systemPrompt.section",
      "systemPrompt.context",
      "skills.registerProvider",
    ]),
    operations: Object.freeze({
      cancel: operation(true, "DSH interrupts the durable child session", {
        anyOf: Object.freeze(["hook:subagents.interrupt"]),
      }),
      continuation: operation(false, "DSH subagent runs are one-shot in this adapter"),
      input: operation(false, "DSH exposes no verified input delivery for a running child"),
      lsp: operation(true, "DSH can host the Core LSP engine as a native tool", {
        allOf: Object.freeze(["activation:tools", "lsp:engine"]),
      }),
      "process-tree": operation(false, "DSH owns child lifecycle without a verifiable tree"),
      "secure-mutation": operation(
        true,
        "DSH can host the Core secure mutation adapter on a POSIX root",
        { allOf: Object.freeze(["trust:trusted", "os:secure-mutation"]) }
      ),
      "keyed-dispatch": operation(
        false,
        "generic keyed launch is unsupported; trusted research dispatch uses its own lease"
      ),
      "artifact-write": operation(true, "profile-owned artifact writes", {
        allOf: Object.freeze(["ownership:owned", "board:durable", "board:artifacts"]),
      }),
    }),
  }),
  pi: Object.freeze({
    schemaVersion: HOST_CAPABILITY_SCHEMA_VERSION,
    host: "pi",
    hostFamily: "pi",
    displayName: "Pi 1.x",
    versionSupport: VERSION_SUPPORT.pi,
    board: Object.freeze({ mode: "profile", ownership: "tenure", lock: "legacy-and-tenure" }),
    hooks: Object.freeze([
      "resources_discover",
      "session_start",
      "context",
      "agent_start",
      "agent_settled",
      "session_shutdown",
    ]),
    operations: Object.freeze({
      cancel: operation(true, "the per-job supervisor owns the child process group", {
        anyOf: Object.freeze(["os:process-group", "os:process-direct"]),
      }),
      continuation: operation(false, "Pi child sessions are one-shot `-p --no-session` runs"),
      input: operation(false, "Pi exposes no verified input delivery for a running child"),
      lsp: operation(true, "Pi can host the Core LSP engine as a native tool", {
        allOf: Object.freeze(["activation:tools", "lsp:engine"]),
      }),
      "process-tree": operation(true, "the supervisor is a process group leader", {
        allOf: Object.freeze(["os:process-group"]),
      }),
      "secure-mutation": operation(
        true,
        "Pi can host the Core secure mutation adapter on a POSIX root",
        { allOf: Object.freeze(["trust:trusted", "os:secure-mutation"]) }
      ),
      "keyed-dispatch": operation(true, "Pi durably admits a preallocated host attempt", {
        allOf: Object.freeze(["ownership:owned", "board:durable", "board:writable"]),
      }),
      "artifact-write": operation(true, "profile-owned artifact writes", {
        allOf: Object.freeze(["ownership:owned", "board:durable", "board:artifacts"]),
      }),
    }),
  }),
  codex: Object.freeze({
    schemaVersion: HOST_CAPABILITY_SCHEMA_VERSION,
    host: "codex",
    hostFamily: "codex",
    displayName: "Codex CLI",
    versionSupport: VERSION_SUPPORT.codex,
    board: Object.freeze({ mode: "none", ownership: "none", lock: "host" }),
    hooks: Object.freeze(["session.start", "multi-agent"]),
    operations: Object.freeze({
      cancel: operation(false, "Codex has no Core Job Board or OmAgents cancellation tool"),
      continuation: operation(true, "Codex keeps native resume/follow-up agents", {
        allOf: Object.freeze(["hook:session.followup"]),
      }),
      input: operation(true, "Codex keeps native agent input delivery", {
        allOf: Object.freeze(["hook:session.input"]),
      }),
      lsp: operation(true, "Codex can host the Core LSP engine behind a stdio MCP server", {
        allOf: Object.freeze(["activation:tools", "lsp:engine"]),
      }),
      "process-tree": operation(false, "Codex owns child lifecycle without a verifiable tree"),
      "secure-mutation": operation(false, "Codex has no verified secure mutation primitive"),
      "keyed-dispatch": operation(false, "Codex has no Core Job Board"),
      "artifact-write": operation(false, "Codex has no profile-scoped artifact store"),
    }),
  }),
})

const HOST_IDS = Object.freeze(Object.keys(HOST_METADATA))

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
export function getHostCapabilities(host) {
  const metadata = HOST_METADATA[host]
  if (!metadata) {
    throw new UnsupportedCapabilityError(`Unknown host capability metadata: ${host}`, {
      code: "ERR_HOST_CAPABILITY_UNKNOWN_HOST",
      host: typeof host === "string" ? host : String(host),
    })
  }
  return metadata
}

export function resolveHostCapabilities({ host, hostVersion, evidence } = {}) {
  const metadata = getHostCapabilities(host)
  const version = parseHostVersion(hostVersion, metadata.versionSupport)
  const hostVersionStatus = version.supported ? "supported" : "unknown"
  const trust = normalizeTrust(evidence?.trust)
  const ownership = normalizeOwnership(evidence?.ownership)
  const board = normalizeBoard(evidence?.board)
  const boardState = boardEvidence(evidence?.board, board.status)
  const proofs = evidence?.proofs ?? {}

  const capabilities = {}
  for (const operationId of CAPABILITY_OPERATIONS) {
    capabilities[operationId] = evaluateOperation({
      metadata,
      operationId,
      versionSupported: version.supported,
      evidence,
      proofs,
      boardState,
      trust,
      ownership,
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

export function isSupportedHostId(host) {
  return typeof host === "string" && Object.hasOwn(HOST_METADATA, host)
}

export const HOST_CAPABILITY_HOSTS = HOST_IDS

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

function normalizeTrust(value) {
  return value === "trusted" || value === "untrusted" ? value : "unknown"
}

function normalizeOwnership(value) {
  return value === "owned" || value === "not-owner" || value === "recovery-required"
    ? value
    : "unknown"
}

function normalizeBoardStatus(board) {
  return board?.status === "durable" ||
    board?.status === "inline" ||
    board?.status === "unsupported"
    ? board.status
    : "unknown"
}

/**
 * Board evidence is tri-state: explicit `true` is proven, explicit `false` is
 * refuted, and a missing value is unknown. The public projection reports
 * booleans (so it stays JSON-stable and frozen), while requirement evaluation
 * uses this tri-state — a missing writability/artifact proof is never permission.
 */
function boardEvidence(board, status) {
  const durable = status === "durable"
  return {
    durable: status === "unknown" ? undefined : durable,
    writable: durable ? tri(board?.writable) : status === "unknown" ? undefined : false,
    artifacts: durable ? tri(board?.artifacts) : status === "unknown" ? undefined : false,
  }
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

function tri(value) {
  if (value === true) return true
  if (value === false) return false
  return undefined
}

function requirementState(descriptor, { evidence, boardState, trust, ownership }) {
  const separator = descriptor.indexOf(":")
  const scope = descriptor.slice(0, separator)
  const key = descriptor.slice(separator + 1)
  switch (scope) {
    case "hook":
      return tri(evidence?.hooks?.[key])
    case "activation":
      return tri(evidence?.activation?.[key])
    case "lsp":
      return tri(evidence?.lsp?.[key])
    case "os":
      return tri(evidence?.os?.[key])
    case "trust":
      return trust === "trusted" ? true : trust === "untrusted" ? false : undefined
    case "ownership":
      return ownership === "owned" ? true : ownership === "unknown" ? undefined : false
    case "board":
      if (key === "durable" || key === "writable" || key === "artifacts") {
        return boardState[key]
      }
      return undefined
    default:
      return undefined
  }
}

function evaluateRequirements(requirements, context) {
  if (!requirements) return { state: true }
  if (Array.isArray(requirements.allOf)) {
    let unknown
    for (const descriptor of requirements.allOf) {
      const state = requirementState(descriptor, context)
      if (state === false) {
        return { state: false, descriptor }
      }
      if (state === undefined) unknown ??= descriptor
    }
    return unknown === undefined ? { state: true } : { state: undefined, descriptor: unknown }
  }
  if (Array.isArray(requirements.anyOf)) {
    let unknown
    let refuted
    for (const descriptor of requirements.anyOf) {
      const state = requirementState(descriptor, context)
      if (state === true) return { state: true }
      if (state === undefined) unknown ??= descriptor
      else refuted ??= descriptor
    }
    return unknown === undefined
      ? { state: false, descriptor: refuted }
      : { state: undefined, descriptor: unknown }
  }
  return { state: true }
}

function evaluateOperation({
  metadata,
  operationId,
  versionSupported,
  evidence,
  proofs,
  boardState,
  trust,
  ownership,
}) {
  const spec = metadata.operations[operationId]
  if (!spec.host) return Object.freeze({ status: "unsupported", reason: spec.reason })

  const requirement = evaluateRequirements(spec.requirements, {
    evidence,
    boardState,
    trust,
    ownership,
  })
  if (requirement.state === false) {
    return Object.freeze({
      status: "unsupported",
      reason: REQUIREMENT_REASONS[requirement.descriptor] ?? "a required capability is unavailable",
    })
  }

  // Trust, OS, ownership, Board durability, hooks, and delayed activation are
  // never replaced by a caller proof: an unproven prerequisite stays unknown.
  if (requirement.state !== true) {
    return Object.freeze({
      status: "unknown",
      reason: REQUIREMENT_REASONS[requirement.descriptor] ?? "required runtime evidence is missing",
    })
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
