import fs from "node:fs"
import path from "node:path"

import { stopBoardService } from "@omagents/core"

/**
 * Every Board Service endpoint that lives inside `root`, as profile roots.
 *
 * A host derives the service profile from the job-store path, not from the
 * directory the test created (an OpenCode store under `<data>/opencode/storage`
 * owns a service at `<data>/opencode/storage`, not at `<data>`). Stopping the
 * wrong root leaves the real service holding the files, which Windows then
 * refuses to delete.
 */
function profileRootsUnder(root, depth = 0) {
  if (depth > 6) return []
  let entries
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const roots = []
  for (const entry of entries) {
    const full = path.join(root, entry.name)
    if (
      entry.isFile() &&
      entry.name === "endpoint.json" &&
      path.basename(root) === "board-service"
    ) {
      roots.push(path.dirname(path.dirname(root)))
      continue
    }
    if (entry.isDirectory()) roots.push(...profileRootsUnder(full, depth + 1))
  }
  return roots
}

/**
 * Remove a temporary directory whose hosts may still own Board Services.
 *
 * Servers are stopped first because a profile directory contains the service's
 * lock database: POSIX tolerates unlinking it, Windows refuses with EPERM until
 * the process is gone. The removal then retries while the processes exit, so a
 * stuck service fails the test instead of hanging the runner.
 */
export async function removeTempProfile(directory) {
  for (const profileRoot of new Set(profileRootsUnder(directory))) {
    await stopBoardService({ profileRoot }).catch(() => {})
  }
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
}
