#!/usr/bin/env node
/**
 * OmAgents Pi installer.
 *
 * Run via: npx @omagents/omagents-pi
 */

import fs from "node:fs"

import { INSTALL_HELP, INSTALL_USAGE, installPi } from "../src/install.js"

async function main(args) {
  if (args.length === 0) {
    const { source } = await installPi()
    console.log(`[omagents] Installed ${source} through pi install.`)
    console.log(
      "[omagents] Start a new Pi session to load OmAgents skills, MCP servers, and subagents."
    )
    return
  }

  if (args.length === 1 && args[0] === "--help") {
    console.log(INSTALL_HELP)
    return
  }

  if (args.length === 1 && args[0] === "--version") {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    console.log(pkg.version)
    return
  }

  console.error(`[omagents] Unknown or unexpected arguments: ${args.join(" ")}`)
  console.error(INSTALL_USAGE)
  process.exitCode = 1
}

main(process.argv.slice(2)).catch((err) => {
  console.error("[omagents]", err.message)
  process.exitCode = 1
})
