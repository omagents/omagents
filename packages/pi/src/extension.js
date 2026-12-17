import os from "node:os"
import path from "node:path"

import * as core from "@omagents/core"

import { materializePiSkills } from "./skills.js"

export function resolvePiConfigDir(env = process.env) {
  return env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent")
}

/**
 * Pi extension entry. Pi calls this factory with its ExtensionAPI object.
 *
 * The extension never injects skill bodies; `resources_discover` points Pi at
 * the rendered catalog and Pi loads a body only when the model asks for it.
 */
export default function omagentsPiExtension(pi, options = {}) {
  const configDir = options.configDir ?? resolvePiConfigDir()
  const coreModule = options.core ?? core

  pi.on("resources_discover", async () => {
    const { skillPaths, failures } = materializePiSkills({
      configDir,
      core: coreModule,
      version: options.version,
      onError(error, definition) {
        console.error(`[omagents] Pi skill ${definition.id} failed to render:`, error.message)
      },
    })
    for (const failure of failures) {
      console.error(`[omagents] Pi skill ${failure.id} is unavailable:`, failure.error.message)
    }
    return { skillPaths }
  })
}
