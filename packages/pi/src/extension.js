import * as core from "@omagents/core"

import { injectContract } from "./contract.js"
import { registerPiMcp } from "./mcp.js"
import { injectPath, piConfigDir, provisionBasePython } from "./runtime.js"
import { materializePiSkills } from "./skills.js"

/**
 * Pi extension entry. Pi calls this factory with its ExtensionAPI object.
 *
 * The extension never injects skill bodies; `resources_discover` points Pi at
 * the rendered catalog and Pi loads a body only when the model asks for it.
 * MCP registration and PATH injection happen once at load; the Python base is
 * provisioned in the background on the first session and never blocks it.
 */
export default function omagentsPiExtension(pi, options = {}) {
  const env = options.env ?? process.env
  const configDir = options.configDir ?? piConfigDir(env)
  const coreModule = options.core ?? core

  injectPath(env, options.pathDirs ? { dirs: options.pathDirs } : undefined)

  try {
    registerPiMcp(pi, { env, core: coreModule })
  } catch (error) {
    // A bad provider setting degrades MCP only; the session still starts.
    console.error(`[omagents] MCP registration failed: ${error.message}`)
  }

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

  pi.on("context", async (event) => injectContract(event.messages))

  pi.on("session_start", async () => {
    void provisionBasePython(
      options.ensureBaseEnvironment ? { ensure: options.ensureBaseEnvironment } : undefined
    )
  })
}
