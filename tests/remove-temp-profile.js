import fs from "node:fs"

/** Remove a temporary directory after host resources have been closed. */
export async function removeTempProfile(directory) {
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
}
