import { spawn as spawnProcess } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

export const INSTALL_USAGE = "Usage: npx @omagents/omagents-pi [options]"

export const INSTALL_HELP = `${INSTALL_USAGE}

Install OmAgents for Pi without a positional host argument.

Options:
  --help     Show this help message
  --version  Show the package version`

function defaultSpawn(command, args, options) {
  return new Promise((resolve) => {
    const child = spawnProcess(command, args, options)
    child.on("error", (error) => resolve({ error }))
    child.on("exit", (status) => resolve({ status }))
  })
}

/**
 * Delegate installation to Pi's own package manager. Pi writes the settings
 * entry itself, so this never edits `settings.json` and never writes a
 * repository-relative resource path.
 */
export async function installPi({
  root = path.resolve(import.meta.dirname, ".."),
  env = process.env,
  spawn = defaultSpawn,
} = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
  const bin = env.OMAGENTS_PI_BIN || "pi"
  const source = env.OMAGENTS_PI_SOURCE || `npm:${manifest.name}@${manifest.version}`
  const outcome = await spawn(bin, ["install", source], { stdio: "inherit", env })

  if (outcome?.error) {
    throw new Error(
      `Install Pi first (https://pi.dev), then re-run \`npx @omagents/omagents-pi\`. ${outcome.error.message}`
    )
  }
  if (outcome?.status !== 0) {
    throw new Error(`pi install exited with status ${outcome?.status ?? "unknown"}`)
  }

  return { source, status: 0 }
}
