import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { getCorePaths } from "../paths.js"

export const CREDENTIAL_ENV_KEYS = Object.freeze([
  "CONTEXT7_API_KEY",
  "EXA_API_KEY",
  "GITHUB_TOKEN",
  "KEENABLE_API_KEY",
  "YDC_API_KEY",
])

export function credentialSecrets(env = process.env) {
  return CREDENTIAL_ENV_KEYS.map((key) => env[key]).filter(
    (value) => typeof value === "string" && value.length > 0
  )
}

/** Credential presence only; no values are retained in the returned entries. */
export function credentialSnapshot(env = process.env) {
  const provider = env.OMAGENTS_SEARCH_PROVIDER || "auto"
  const entries = [
    {
      id: "GITHUB_TOKEN",
      present: Boolean(env.GITHUB_TOKEN),
      fallbackAvailable: true,
      required: false,
      fallback: "grep_app",
    },
    {
      id: "CONTEXT7_API_KEY",
      present: Boolean(env.CONTEXT7_API_KEY),
      fallbackAvailable: true,
      required: false,
      fallback: "anonymous",
    },
  ]
  const searchCredentials = {
    auto: ["EXA_API_KEY", "KEENABLE_API_KEY", "YDC_API_KEY"],
    exa: ["EXA_API_KEY"],
    keenable: ["KEENABLE_API_KEY"],
    youcom: ["YDC_API_KEY"],
  }
  for (const id of searchCredentials[provider] ?? []) {
    entries.push({
      id,
      present: Boolean(env[id]),
      fallbackAvailable: true,
      required: false,
      fallback: provider === "auto" ? "search_proxy_fallback" : "anonymous_or_public_route",
    })
  }
  return entries
}

export function resolveCoreVersion() {
  const manifest = path.join(getCorePaths().root, "package.json")
  return JSON.parse(fs.readFileSync(manifest, "utf8")).version
}

export function isDirectExecution(moduleUrl) {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(moduleUrl))
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(moduleUrl))
  }
}

function stripJsonComments(raw) {
  let output = ""
  let inString = false
  let escaped = false
  for (let index = 0; index < raw.length; index += 1) {
    const character = raw[index]
    if (inString) {
      output += character
      if (escaped) escaped = false
      else if (character === "\\") escaped = true
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') {
      inString = true
      output += character
    } else if (character === "/" && raw[index + 1] === "/") {
      while (index < raw.length && raw[index] !== "\n") index += 1
      if (index < raw.length) output += "\n"
    } else if (character === "/" && raw[index + 1] === "*") {
      index += 2
      while (index < raw.length && !(raw[index] === "*" && raw[index + 1] === "/")) {
        if (raw[index] === "\n") output += "\n"
        index += 1
      }
      index += 1
    } else output += character
  }
  return output
}

function stripTrailingCommas(raw) {
  return raw.replace(/,\s*([}\]])/g, "$1")
}

export function readJsonOrJsonc(filePath) {
  const raw = fs.readFileSync(filePath, "utf8")
  try {
    return JSON.parse(raw)
  } catch {
    return JSON.parse(stripTrailingCommas(stripJsonComments(raw)))
  }
}
