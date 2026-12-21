/**
 * Composable runtime evidence.
 *
 * Requirement descriptors are the host-manifest contract: `scope:key` strings
 * grouped by `allOf` and/or `anyOf`. Concrete evidence is tri-state (`true`,
 * `false`, or missing), while the public verdict is `supported`, `unsupported`,
 * or `unknown`. No static host metadata is read here, and an unproven value is
 * never promoted to proof.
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
  "lsp:connection-attestation": "one-connection-one-session attestation is not proven",
  "lsp:session-binding": "the host session binding is not proven",
  "lsp:session-role": "the host session role is not proven",
  "lsp:workspace-root": "the canonical workspace root is not proven",
  "lsp:mutation-grant": "a trusted host mutation grant is not proven",
  "lsp:recovery-grant": "a trusted host recovery grant is not proven",
  "trust:trusted": "the project is not proven trusted",
  "ownership:owned": "this runtime is not the profile owner",
  "board:durable": "the Job Board is not durable",
  "board:writable": "the Job Board is not writable",
  "board:artifacts": "profile-scoped artifact writes are not proven",
  "barrier:durable-admission": "durable pre-start admission is not proven",
  "barrier:attempt-binding": "pre-start admission is not bound to the exact attempt",
  "barrier:crash-reconciliation": "crash-unknown reconciliation is not proven",
  "authorization:principal-binding": "host-derived principal binding is not proven",
  "authorization:scope-enforcement": "authorization scope enforcement is not proven",
  "authorization:action-binding": "authorization is not bound to the exact action",
  "authorization:denial-semantics": "fail-closed authorization denial is not proven",
})

/** Evaluate concrete evidence against manifest-compatible requirements. */
export function evaluateEvidence(requirements, evidence) {
  const trust = normalizeTrust(evidence?.trust)
  const ownership = normalizeOwnership(evidence?.ownership)
  const boardState = boardEvidence(evidence?.board, normalizeBoardStatus(evidence?.board))
  const requirement = evaluateRequirements(requirements, {
    evidence,
    boardState,
    trust,
    ownership,
  })
  const status =
    requirement.state === true
      ? "supported"
      : requirement.state === false
        ? "unsupported"
        : "unknown"
  return Object.freeze({
    status,
    ...(requirement.descriptor === undefined ? {} : { descriptor: requirement.descriptor }),
    reason:
      status === "supported"
        ? "concrete runtime evidence satisfied the requirements"
        : status === "unsupported"
          ? (REQUIREMENT_REASONS[requirement.descriptor] ?? "a required capability is unavailable")
          : (REQUIREMENT_REASONS[requirement.descriptor] ?? "required runtime evidence is missing"),
  })
}

export function normalizeTrust(value) {
  return value === "trusted" || value === "untrusted" ? value : "unknown"
}

export function normalizeOwnership(value) {
  return value === "owned" || value === "not-owner" || value === "recovery-required"
    ? value
    : "unknown"
}

export function normalizeBoardStatus(board) {
  return board?.status === "durable" ||
    board?.status === "inline" ||
    board?.status === "unsupported"
    ? board.status
    : "unknown"
}

/**
 * Board evidence is tri-state: explicit `true` is proven, explicit `false` is
 * refuted, and a missing value is unknown. The public capability projection
 * reports booleans while this evaluator retains the unproven state.
 */
export function boardEvidence(board, status) {
  const durable = status === "durable"
  return {
    durable: status === "unknown" ? undefined : durable,
    writable: durable ? tri(board?.writable) : status === "unknown" ? undefined : false,
    artifacts: durable ? tri(board?.artifacts) : status === "unknown" ? undefined : false,
  }
}

export function tri(value) {
  if (value === true) return true
  if (value === false) return false
  return undefined
}

function requirementState(descriptor, { evidence, boardState, trust, ownership }) {
  if (typeof descriptor !== "string") return undefined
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
    case "barrier":
      return tri(evidence?.barrier?.[key])
    case "authorization":
      return tri(evidence?.authorization?.[key])
    default:
      return undefined
  }
}

function evaluateDescriptorGroup(descriptors, mode, context) {
  let unknown
  let refuted
  for (const descriptor of descriptors) {
    const state = requirementState(descriptor, context)
    if (mode === "allOf") {
      if (state === false) return { state: false, descriptor }
      if (state === undefined) unknown ??= descriptor
    } else {
      if (state === true) return { state: true }
      if (state === undefined) unknown ??= descriptor
      else refuted ??= descriptor
    }
  }
  if (mode === "allOf") {
    return unknown === undefined ? { state: true } : { state: undefined, descriptor: unknown }
  }
  return unknown === undefined
    ? { state: false, descriptor: refuted }
    : { state: undefined, descriptor: unknown }
}

function evaluateRequirements(requirements, context) {
  if (requirements === null || typeof requirements !== "object" || Array.isArray(requirements)) {
    return { state: undefined }
  }
  const groups = []
  for (const mode of ["allOf", "anyOf"]) {
    if (requirements[mode] === undefined) continue
    const descriptors = requirements[mode]
    if (!Array.isArray(descriptors) || descriptors.length === 0) return { state: undefined }
    groups.push(evaluateDescriptorGroup(descriptors, mode, context))
  }
  if (groups.length === 0) return { state: undefined }
  return (
    groups.find((group) => group.state === false) ??
    groups.find((group) => group.state === undefined) ?? { state: true }
  )
}
