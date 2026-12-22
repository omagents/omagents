import fs from "node:fs"

import { stopBoardService } from "@omagents/core"

/**
 * Delete a temporary Pi profile. A Pi config directory *is* the service
 * profile, so a service that is still alive owns the files underneath it:
 * Windows refuses to delete them with EPERM until the service stops.
 */
export async function removePiTempProfile(directory) {
  await stopBoardService({ profileRoot: directory }).catch(() => {})
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
}
