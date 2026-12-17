import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { AGENT_VENV_BIN, ensureBaseEnvironment, getCorePaths } from "@omagents/core"

export function piConfigDir(env = process.env) {
  return env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent")
}

/**
 * Packaged skill script directories. Pi has no equivalent of the OpenCode shell
 * hook, so the adapter exposes these on PATH itself.
 */
export function skillScriptDirectories() {
  const skillsDir = getCorePaths().skillsDir
  return [
    path.join(skillsDir, "deep-research", "scripts"),
    path.join(skillsDir, "markitdown-converter", "scripts"),
    path.join(skillsDir, "playwright-web-scraping", "scripts"),
    path.join(skillsDir, "_shared", "scripts"),
  ].filter((dir) => fs.existsSync(dir))
}

function pathKey(env) {
  if (env.PATH !== undefined) return "PATH"
  if (env.Path !== undefined) return "Path"
  return "PATH"
}

/**
 * Prepend the Python base bin directory and packaged script directories once,
 * preserving order and never duplicating an entry. Mutates and returns the PATH.
 */
export function injectPath(env = process.env, { dirs } = {}) {
  const key = pathKey(env)
  const current = env[key] ?? ""
  const existing = current.split(path.delimiter).filter((entry) => entry.length > 0)
  const parts = []

  for (const dir of [...(dirs ?? [AGENT_VENV_BIN, ...skillScriptDirectories()]), ...existing]) {
    if (!parts.includes(dir)) parts.push(dir)
  }

  env[key] = parts.join(path.delimiter)
  return env[key]
}

let baseProvisioning = null

/**
 * Provision the persistent Python base at most once per process. A failure is
 * reported and cleared so a later session can retry; it never rejects and never
 * blocks the current session.
 */
export function provisionBasePython({ ensure = ensureBaseEnvironment, logger } = {}) {
  if (!baseProvisioning) {
    const report = logger ?? ((message) => console.error(message))
    baseProvisioning = Promise.resolve()
      .then(() => ensure())
      .then(() => "ready")
      .catch((error) => {
        report(`[omagents] Python base provisioning failed: ${error.message}`)
        baseProvisioning = null
        return "failed"
      })
  }
  return baseProvisioning
}

export function resetBaseProvisioningForTests() {
  baseProvisioning = null
}
