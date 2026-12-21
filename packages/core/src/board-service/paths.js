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

function posixSocketPath(profileId, uid) {
  // A fixed short base is independent of each client's TMPDIR and stays below
  // both Linux and macOS Unix-socket path limits.
  return path.join("/tmp", `oma-${uid}-${profileId.slice(0, 24)}.sock`)
}

/** Resolve all deterministic resources for exactly one canonical profile. */
export function resolveBoardServicePaths(
  profileRoot,
  {
    platform = process.platform,
    uid = typeof process.getuid === "function" ? process.getuid() : "user",
  } = {}
) {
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
    socketPath:
      platform === "win32"
        ? `\\\\.\\pipe\\omagents-board-service-${profileId.slice(0, 32)}`
        : posixSocketPath(profileId, uid),
  })
}
