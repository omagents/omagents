#!/usr/bin/env node

import path from "node:path"
import { pathToFileURL } from "node:url"
import { defaultRunner, ensureBaseEnvironment } from "./python-env.js"

const USAGE = "Usage: base-venv.js <ensure|python|pip|run> [-- <args...>]"

function parseArguments(argv) {
  const [command, ...rest] = argv
  if (!["ensure", "python", "pip", "run"].includes(command)) {
    throw new Error(USAGE)
  }

  const separator = rest.indexOf("--")
  const options = separator === -1 ? rest : rest.slice(0, separator)
  const args = separator === -1 ? [] : rest.slice(separator + 1)
  if (options.length !== 0) {
    throw new Error(`Unexpected options: ${options.join(" ")}. ${USAGE}`)
  }
  if (["ensure", "python"].includes(command) && separator !== -1) {
    throw new Error(`${command} does not accept trailing arguments. ${USAGE}`)
  }
  if (["pip", "run"].includes(command) && (separator === -1 || args.length === 0)) {
    throw new Error(`${command} requires arguments after --. ${USAGE}`)
  }

  return { command, args }
}

export async function main(argv, dependencies = {}) {
  const stdout = dependencies.stdout || ((line) => process.stdout.write(`${line}\n`))
  const stderr = dependencies.stderr || ((line) => process.stderr.write(`${line}\n`))
  let parsed
  try {
    parsed = parseArguments(argv)
  } catch (error) {
    stderr(error.message)
    return 1
  }

  const logger = dependencies.logger || ((message) => stderr(message))
  const env = { ...(dependencies.env || process.env) }
  // Base commands never run in project-only mode. Project dependencies belong
  // to project-venv.js pip, which is the only command that sets this variable.
  delete env.OMAGENTS_PROJECT_ONLY
  const runner = dependencies.runner || defaultRunner
  const ensure = dependencies.ensureBaseEnvironment || ensureBaseEnvironment
  const options = {
    env,
    cwd: dependencies.cwd ?? process.cwd(),
    logger,
    runner,
  }
  for (const key of ["venvPath", "pythonCommand", "corePackages", "withPip"]) {
    if (key in dependencies) options[key] = dependencies[key]
  }

  try {
    const base = await ensure(options)
    if (parsed.command === "ensure") {
      stdout(`${base.status} ${base.pythonPath}`)
      return 0
    }
    if (parsed.command === "python") {
      stdout(base.pythonPath)
      return 0
    }

    const args = parsed.command === "pip" ? ["-I", "-m", "pip", ...parsed.args] : parsed.args
    const result = await runner(base.pythonPath, args, {
      env,
      cwd: options.cwd,
      stdio: "inherit",
    })
    return result.code
  } catch (error) {
    stderr(error.message)
    return 1
  }
}

const isDirect =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isDirect) {
  process.exitCode = await main(process.argv.slice(2))
}
