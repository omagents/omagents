import fs from "node:fs"

/** Delete a temporary Pi profile after its resources have been closed. */
export async function removePiTempProfile(directory) {
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
}
