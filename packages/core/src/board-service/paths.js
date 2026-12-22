import { createHash } from "node:crypto"
import path from "node:path"

export const BOARD_SERVICE_SCHEMA_VERSION = 1
export const BOARD_SERVICE_PROTOCOL = "omagents-board-service-v1"

function canonicalProfileRoot(profileRoot) {
  if (typeof profileRoot !== "string" || profileRoot.length === 0) {
    throw new TypeError("profileRoot must be a non-empty string")
  }
  return path.resolve(profileRoot)
}

/**
 * The service listens on loopback TCP only. A loopback listener behaves the
 * same on Linux, macOS, and Windows, so there is no platform branch for a Unix
 * socket path or a Windows named pipe, and no path-length or pipe-handle
 * difference between hosts. The kernel lock, not the endpoint, decides which
 * process owns the profile.
 */
export const BOARD_SERVICE_LOOPBACK = "127.0.0.1"

/** Only a loopback peer may talk to the service, whatever the Host header says. */
export function isBoardServiceLoopbackAddress(address) {
  const value = String(address ?? "")
  return value === "127.0.0.1" || value === "::1" || value === "::ffff:127.0.0.1"
}

/** Resolve all deterministic resources for exactly one canonical profile. */
export function resolveBoardServicePaths(profileRoot) {
  const root = canonicalProfileRoot(profileRoot)
  const profileId = createHash("sha256").update(root).digest("hex")
  const directory = path.join(root, "omagents", "board-service")
  const lockPath = path.join(directory, "service.lock")
  return Object.freeze({
    profileRoot: root,
    profileId,
    directory,
    lockPath,
    endpointPath: path.join(directory, "endpoint.json"),
    lifecyclePath: path.join(directory, "lifecycle.json"),
  })
}
