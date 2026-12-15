const SUCCESSFUL_PRIMARY_HASH = "opencode-request-message-sha256-v1"

function requireFunction(value, name) {
  if (typeof value !== "function") throw new TypeError(`candidate host ${name} must be a function`)
}

// Validates an injected offline port only; this is not released-host feature detection.
export function assertCandidateHostPort(host) {
  if (host === null || typeof host !== "object" || Array.isArray(host)) {
    throw new TypeError("candidate host port must be an object")
  }
  if (typeof host.hostVersion !== "string" || host.hostVersion.trim() === "") {
    throw new TypeError("candidate host hostVersion must be a non-empty string")
  }

  requireFunction(host.getModelRef, "getModelRef")
  requireFunction(host.getCompactionEpoch, "getCompactionEpoch")
  requireFunction(host.synthetic, "synthetic")

  const capabilities = host.capabilities
  if (capabilities === null || typeof capabilities !== "object" || Array.isArray(capabilities)) {
    throw new TypeError("candidate host capabilities must be an object")
  }
  if (capabilities.successfulPrimaryHash !== SUCCESSFUL_PRIMARY_HASH) {
    throw new TypeError("candidate host lacks the successful primary request-hash capability")
  }
  if (capabilities.typedCapacityErrors !== true) {
    throw new TypeError("candidate host lacks typed capacity errors")
  }

  return host
}
