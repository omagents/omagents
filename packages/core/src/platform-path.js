import path from "node:path"

/**
 * Select the path implementation that matches an explicit platform value.
 *
 * Host code must use the host path module for real filesystem paths. A
 * platform-parameterized resolver instead compares or joins synthetic paths
 * whose syntax belongs to the requested platform, so using the host module
 * makes the same test pass on Linux/macOS and fail on Windows. Centralizing the
 * choice keeps that behavior identical on every host and gives tests one
 * deterministic source for POSIX and Windows path expectations.
 */
export function platformPath(platform = process.platform) {
  return platform === "win32" ? path.win32 : path.posix
}
