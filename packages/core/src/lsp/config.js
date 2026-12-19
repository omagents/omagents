/**
 * Versioned LSP configuration resolution.
 *
 * Precedence is defaults < user (~/.omagents/lsp.json) < trusted project
 * (<root>/.omagents/lsp.json). A same-named project server completely replaces
 * its user entry and project booleans override user booleans. Any project
 * server, project-local environment value, or project-local binary requires a
 * proven trusted project and an approved command allowlist; unknown or
 * unproven input fails closed and never starts a process.
 *
 * TypeScript auto-detection is deliberately narrow: only verified 6.0.x (via an
 * installed typescript-language-server) and 7.1.x (via `tsc --lsp --stdio`) are
 * accepted. Every other version, including future ones, is unsupported and is
 * never executed.
 */

import fs from "node:fs"
import path from "node:path"

import { isDangerousEnvName } from "../env.js"
import { matchesDocumentSelector } from "./documents.js"
import { boundedString, sha256Hex, stableStringify } from "./results.js"

export const LSP_CONFIG_SCHEMA_VERSION = 1

export const LSP_CONFIG_DIAGNOSTIC_CODES = Object.freeze({
  INVALID: "ERR_LSP_CONFIG_INVALID",
  READ: "ERR_LSP_CONFIG_READ",
  PROJECT_COMMAND: "ERR_LSP_CONFIG_PROJECT_COMMAND",
  COMMAND_NOT_FOUND: "ERR_LSP_CONFIG_COMMAND_NOT_FOUND",
  DUPLICATE_SERVER: "ERR_LSP_CONFIG_DUPLICATE_SERVER",
  TYPESCRIPT_VERSION: "ERR_LSP_TYPESCRIPT_VERSION_UNSUPPORTED",
  TYPESCRIPT_SERVER: "ERR_LSP_TYPESCRIPT_SERVER_MISSING",
})

export const LSP_CONFIG_DEFAULTS = Object.freeze({
  schemaVersion: LSP_CONFIG_SCHEMA_VERSION,
  servers: Object.freeze({}),
  formatOnWrite: false,
  diagnosticsOnWrite: true,
  diagnosticsOnEdit: false,
  deduplicateDiagnostics: true,
})

const BOOLEAN_KEYS = [
  "formatOnWrite",
  "diagnosticsOnWrite",
  "diagnosticsOnEdit",
  "deduplicateDiagnostics",
]
const SERVER_KEYS = new Set(["command", "args", "documentSelector", "initializationOptions", "env"])
const FILTER_KEYS = new Set(["language", "scheme", "pattern"])
const SERVER_NAME = /^[a-z][a-z0-9_-]{0,31}$/
const MAX_CONFIG_BYTES = 64 * 1024
const MAX_SERVERS = 16
const MAX_SELECTORS = 16
const MAX_ARGS = 32
const MAX_ARG_BYTES = 1024
const MAX_ENV_ENTRIES = 32
const MAX_ENV_VALUE_BYTES = 4096

const TYPESCRIPT_SELECTOR = Object.freeze([
  { language: "typescript", scheme: "file", pattern: "**/*.{ts,tsx}" },
  { language: "typescriptreact", scheme: "file", pattern: "**/*.{ts,tsx}" },
  { language: "javascript", scheme: "file", pattern: "**/*.{js,jsx}" },
  { language: "javascriptreact", scheme: "file", pattern: "**/*.{js,jsx}" },
])

export class LspConfigError extends Error {
  constructor(code, message) {
    super(message)
    this.name = "LspConfigError"
    this.code = code
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function diagnostic(code, message) {
  return { code, message: boundedString(message, 512) }
}

function invalid(message) {
  return new LspConfigError(LSP_CONFIG_DIAGNOSTIC_CODES.INVALID, message)
}

function validateEnv(env) {
  if (env === undefined) return {}
  if (!isPlainObject(env)) throw invalid("server env must be an object")
  const names = Object.keys(env)
  if (names.length > MAX_ENV_ENTRIES) throw invalid("server env has too many entries")
  const output = {}
  for (const name of names) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,255}$/.test(name)) {
      throw invalid("server env contains an invalid variable name")
    }
    if (isDangerousEnvName(name)) throw invalid("server env contains a rejected loader variable")
    if (
      typeof env[name] !== "string" ||
      Buffer.byteLength(env[name], "utf8") > MAX_ENV_VALUE_BYTES
    ) {
      throw invalid("server env values must be bounded strings")
    }
    output[name] = env[name]
  }
  return output
}

function validateSelector(selector) {
  if (!Array.isArray(selector) || selector.length === 0 || selector.length > MAX_SELECTORS) {
    throw invalid("documentSelector must be a non-empty bounded array")
  }
  return selector.map((filter) => {
    if (!isPlainObject(filter)) throw invalid("a document filter must be an object")
    for (const key of Object.keys(filter)) {
      if (!FILTER_KEYS.has(key)) throw invalid("a document filter has an unknown field")
    }
    const output = {}
    let fields = 0
    if (filter.language !== undefined) {
      if (
        typeof filter.language !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9_+.-]{0,63}$/.test(filter.language)
      ) {
        throw invalid("a document filter language is invalid")
      }
      output.language = filter.language
      fields += 1
    }
    if (filter.scheme !== undefined) {
      if (typeof filter.scheme !== "string" || !/^[A-Za-z][A-Za-z0-9+.-]*$/.test(filter.scheme)) {
        throw invalid("a document filter scheme is invalid")
      }
      output.scheme = filter.scheme
      fields += 1
    }
    if (filter.pattern !== undefined) {
      if (
        typeof filter.pattern !== "string" ||
        filter.pattern.length === 0 ||
        filter.pattern.length > 256
      ) {
        throw invalid("a document filter pattern is invalid")
      }
      // Compile once here so an invalid glob never reaches a request.
      matchesDocumentSelector("/lsp-pattern-check.ts", { pattern: filter.pattern })
      output.pattern = filter.pattern
      fields += 1
    }
    if (fields === 0) throw invalid("a document filter must declare at least one field")
    return output
  })
}

function validateServer(name, entry, { layer, evidence }) {
  if (!isPlainObject(entry)) throw invalid("an LSP server entry must be an object")
  for (const key of Object.keys(entry)) {
    if (!SERVER_KEYS.has(key)) throw invalid("an LSP server entry has an unknown field")
  }
  if (
    typeof entry.command !== "string" ||
    entry.command.length === 0 ||
    entry.command.length > 1024
  ) {
    throw invalid("an LSP server command must be a non-empty string")
  }
  let args = []
  if (entry.args !== undefined) {
    if (!Array.isArray(entry.args) || entry.args.length > MAX_ARGS) {
      throw invalid("server args must be a bounded array")
    }
    args = entry.args.map((arg) => {
      if (typeof arg !== "string" || Buffer.byteLength(arg, "utf8") > MAX_ARG_BYTES) {
        throw invalid("every server argument must be a bounded string")
      }
      return arg
    })
  }
  const documentSelector = validateSelector(entry.documentSelector)
  if (entry.initializationOptions !== undefined && !isPlainObject(entry.initializationOptions)) {
    throw invalid("initializationOptions must be an object")
  }
  const env = validateEnv(entry.env)
  const command = resolveCommand(entry.command, { platform: evidence?.platform })
  if (!command) {
    throw new LspConfigError(
      LSP_CONFIG_DIAGNOSTIC_CODES.COMMAND_NOT_FOUND,
      "the configured LSP command could not be found"
    )
  }
  if (layer === "project" && !isAllowedCommand(command, evidence)) {
    throw new LspConfigError(
      LSP_CONFIG_DIAGNOSTIC_CODES.PROJECT_COMMAND,
      "the project LSP command is not approved"
    )
  }
  return Object.freeze({
    name,
    command,
    args: Object.freeze(args),
    documentSelector: Object.freeze(documentSelector),
    initializationOptions: Object.freeze({ ...(entry.initializationOptions ?? {}) }),
    env: Object.freeze(env),
    kind: layer,
    version: undefined,
  })
}

function readConfigFile(filePath, { layer }) {
  let stats
  try {
    stats = fs.lstatSync(filePath)
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null
    throw new LspConfigError(
      LSP_CONFIG_DIAGNOSTIC_CODES.READ,
      "the LSP configuration cannot be read"
    )
  }
  if (stats.isSymbolicLink() || !stats.isFile() || stats.size > MAX_CONFIG_BYTES) {
    throw new LspConfigError(
      LSP_CONFIG_DIAGNOSTIC_CODES.READ,
      `${layer} LSP configuration is not a readable regular file`
    )
  }
  let bytes
  try {
    bytes = fs.readFileSync(filePath)
  } catch {
    throw new LspConfigError(
      LSP_CONFIG_DIAGNOSTIC_CODES.READ,
      "the LSP configuration cannot be read"
    )
  }
  let text
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    throw new LspConfigError(
      LSP_CONFIG_DIAGNOSTIC_CODES.READ,
      "the LSP configuration is not valid UTF-8"
    )
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new LspConfigError(
      LSP_CONFIG_DIAGNOSTIC_CODES.READ,
      "the LSP configuration is not valid JSON"
    )
  }
  return parsed
}

function normalizeConfigLayer(value) {
  if (!isPlainObject(value)) throw invalid("the LSP configuration must be an object")
  for (const key of Object.keys(value)) {
    if (key === "schemaVersion" || key === "servers" || BOOLEAN_KEYS.includes(key)) continue
    throw invalid("the LSP configuration has an unknown field")
  }
  if (value.schemaVersion !== LSP_CONFIG_SCHEMA_VERSION) {
    throw invalid("the LSP configuration schemaVersion is not supported")
  }
  const config = { schemaVersion: LSP_CONFIG_SCHEMA_VERSION, servers: {} }
  for (const key of BOOLEAN_KEYS) {
    if (value[key] === undefined) continue
    if (typeof value[key] !== "boolean") throw invalid(`${key} must be a boolean`)
    config[key] = value[key]
  }
  if (value.servers !== undefined) {
    if (!isPlainObject(value.servers)) throw invalid("servers must be an object")
    const names = Object.keys(value.servers)
    if (names.length > MAX_SERVERS) throw invalid("too many LSP servers are configured")
    config.servers = value.servers
  }
  return config
}

/**
 * Resolve one command to an absolute executable. An absolute command is
 * canonicalized; a bare name is resolved on the approved PATH only.
 */
export function resolveCommand(command, { platform = process.platform, env = process.env } = {}) {
  const verify = (candidate) => {
    try {
      const real = fs.realpathSync(candidate)
      const stats = fs.statSync(real)
      if (!stats.isFile()) return undefined
      if (platform !== "win32" && (stats.mode & 0o111) === 0) return undefined
      return real
    } catch {
      return undefined
    }
  }
  if (path.isAbsolute(command)) return verify(command)
  const pathValue = env.PATH ?? env.Path ?? ""
  const extensions =
    platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean) : [""]
  for (const directory of pathValue.split(path.delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = path.join(directory, command + extension)
      const resolved = verify(candidate)
      if (resolved) return resolved
    }
  }
  return undefined
}

function isAllowedCommand(command, evidence) {
  const allowlist = evidence?.commandAllowlist
  if (!Array.isArray(allowlist) || allowlist.length === 0) return false
  const canonical = canonicalizeOrResolve(command)
  return allowlist.some((entry) => {
    if (typeof entry !== "string" || entry.length === 0) return false
    return canonicalizeOrResolve(entry) === canonical
  })
}

function canonicalizeOrResolve(value) {
  try {
    return fs.realpathSync(value)
  } catch {
    return path.resolve(value)
  }
}

function readPackageJson(filePath) {
  try {
    const stats = fs.statSync(filePath)
    if (!stats.isFile() || stats.size > MAX_CONFIG_BYTES) return null
    return JSON.parse(fs.readFileSync(filePath, "utf8"))
  } catch {
    return null
  }
}

function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

/**
 * Detect only the verified TypeScript layouts. The detected descriptor is
 * host-owned: it is never built from project-controlled configuration.
 */
export function detectTypeScriptServer({ root, platform = process.platform } = {}) {
  const typescriptDirectory = path.join(root, "node_modules", "typescript")
  const manifest = readPackageJson(path.join(typescriptDirectory, "package.json"))
  if (!manifest || typeof manifest.version !== "string") return { server: null, diagnostic: null }
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(manifest.version)
  if (!match) return { server: null, diagnostic: null }
  const major = Number(match[1])
  const minor = Number(match[2])
  const supported = (major === 6 && minor === 0) || (major === 7 && minor === 1)
  if (!supported) {
    return {
      server: null,
      diagnostic: diagnostic(
        LSP_CONFIG_DIAGNOSTIC_CODES.TYPESCRIPT_VERSION,
        `TypeScript ${major}.${minor}.x has no verified LSP layout; no server was started`
      ),
    }
  }
  if (major === 6) {
    if (!isRegularFile(path.join(typescriptDirectory, "lib", "tsserver.js"))) {
      return {
        server: null,
        diagnostic: diagnostic(
          LSP_CONFIG_DIAGNOSTIC_CODES.TYPESCRIPT_SERVER,
          "the installed TypeScript 6.0.x package has no tsserver"
        ),
      }
    }
    const languageServerDirectory = path.join(root, "node_modules", "typescript-language-server")
    const languageServerManifest = readPackageJson(
      path.join(languageServerDirectory, "package.json")
    )
    if (!languageServerManifest) {
      return {
        server: null,
        diagnostic: diagnostic(
          LSP_CONFIG_DIAGNOSTIC_CODES.TYPESCRIPT_SERVER,
          "typescript-language-server is not installed for TypeScript 6.0.x"
        ),
      }
    }
    const bin =
      typeof languageServerManifest.bin === "string"
        ? languageServerManifest.bin
        : languageServerManifest.bin?.["typescript-language-server"]
    const cli = path.join(languageServerDirectory, bin ?? "lib/cli.mjs")
    if (!isRegularFile(cli)) {
      return {
        server: null,
        diagnostic: diagnostic(
          LSP_CONFIG_DIAGNOSTIC_CODES.TYPESCRIPT_SERVER,
          "the installed typescript-language-server has no executable entry"
        ),
      }
    }
    return {
      server: {
        name: "typescript",
        command: process.execPath,
        args: [cli, "--stdio"],
        documentSelector: TYPESCRIPT_SELECTOR,
        initializationOptions: {},
        env: {},
        kind: "detected",
        version: manifest.version,
      },
      diagnostic: null,
    }
  }
  const tsc = path.join(typescriptDirectory, "bin", "tsc")
  if (!isRegularFile(tsc)) {
    return {
      server: null,
      diagnostic: diagnostic(
        LSP_CONFIG_DIAGNOSTIC_CODES.TYPESCRIPT_SERVER,
        "the installed TypeScript 7.1.x package has no tsc entry"
      ),
    }
  }
  return {
    server: {
      name: "typescript",
      command: process.execPath,
      args: [tsc, "--lsp", "--stdio"],
      documentSelector: TYPESCRIPT_SELECTOR,
      initializationOptions: {},
      env: {},
      kind: "detected",
      version: manifest.version,
    },
    diagnostic: null,
  }
}

/**
 * Resolve defaults, user, and trusted project configuration plus host-owned
 * TypeScript detection into the exact server descriptors used by one engine.
 */
export function resolveLspConfig({ root, home, env = {}, evidence = {} } = {}) {
  const diagnostics = []
  const canonicalRoot = path.resolve(root)
  const trust = evidence.trust
  const projectLayer = trust === "trusted"
  const userConfig = home ? path.join(home, ".omagents", "lsp.json") : undefined
  const projectConfig = path.join(canonicalRoot, ".omagents", "lsp.json")

  const layers = []
  if (userConfig) {
    try {
      const parsed = readConfigFile(userConfig, { layer: "user" })
      if (parsed) layers.push({ layer: "user", config: normalizeConfigLayer(parsed), evidence })
    } catch (error) {
      diagnostics.push(
        diagnostic(
          error.code ?? LSP_CONFIG_DIAGNOSTIC_CODES.INVALID,
          "the user LSP configuration was ignored"
        )
      )
    }
  }
  if (projectLayer) {
    try {
      const parsed = readConfigFile(projectConfig, { layer: "project" })
      if (parsed) layers.push({ layer: "project", config: normalizeConfigLayer(parsed), evidence })
    } catch (error) {
      diagnostics.push(
        diagnostic(
          error.code ?? LSP_CONFIG_DIAGNOSTIC_CODES.INVALID,
          "the project LSP configuration was ignored"
        )
      )
    }
  }

  const config = {
    schemaVersion: LSP_CONFIG_SCHEMA_VERSION,
    servers: {},
    formatOnWrite: LSP_CONFIG_DEFAULTS.formatOnWrite,
    diagnosticsOnWrite: LSP_CONFIG_DEFAULTS.diagnosticsOnWrite,
    diagnosticsOnEdit: LSP_CONFIG_DEFAULTS.diagnosticsOnEdit,
    deduplicateDiagnostics: LSP_CONFIG_DEFAULTS.deduplicateDiagnostics,
  }
  const serverEntries = new Map()
  for (const layer of layers) {
    for (const key of BOOLEAN_KEYS) {
      if (layer.config[key] !== undefined) config[key] = layer.config[key]
    }
    for (const [name, entry] of Object.entries(layer.config.servers)) {
      if (!SERVER_NAME.test(name)) {
        diagnostics.push(
          diagnostic(LSP_CONFIG_DIAGNOSTIC_CODES.INVALID, "an LSP server name was rejected")
        )
        continue
      }
      try {
        serverEntries.set(name, validateServer(name, entry, { layer: layer.layer, evidence }))
      } catch (error) {
        diagnostics.push(
          diagnostic(
            error.code ?? LSP_CONFIG_DIAGNOSTIC_CODES.INVALID,
            `the LSP server "${name}" was ignored`
          )
        )
      }
    }
  }
  for (const [name, entry] of serverEntries) config.servers[name] = entry

  const servers = [...serverEntries.values()]
  if (projectLayer && !serverEntries.has("typescript")) {
    const detected = detectTypeScriptServer({ root: canonicalRoot })
    if (detected.diagnostic) diagnostics.push(detected.diagnostic)
    if (detected.server) servers.push(detected.server)
  }
  servers.sort((left, right) => left.name.localeCompare(right.name))

  const generation = sha256Hex(
    stableStringify({
      schemaVersion: LSP_CONFIG_SCHEMA_VERSION,
      servers: servers.map((entry) => ({
        name: entry.name,
        command: entry.command,
        args: entry.args,
        documentSelector: entry.documentSelector,
        initializationOptions: entry.initializationOptions,
        env: entry.env,
        kind: entry.kind,
      })),
      formatOnWrite: config.formatOnWrite,
      diagnosticsOnWrite: config.diagnosticsOnWrite,
      diagnosticsOnEdit: config.diagnosticsOnEdit,
      deduplicateDiagnostics: config.deduplicateDiagnostics,
    })
  )

  return Object.freeze({
    config: Object.freeze({ ...config, servers: Object.freeze(config.servers) }),
    servers: Object.freeze(servers),
    generation,
    diagnostics: Object.freeze(diagnostics),
    home,
    root: canonicalRoot,
    trust,
  })
}

/** OpenCode and other hosts use this closed union as their native tool input. */
export function lspToolInputSchema() {
  return loadLspRequestSchema()
}

let cachedRequestSchema

export function loadLspRequestSchema({ schemaRoot } = {}) {
  if (cachedRequestSchema && schemaRoot === undefined) return cachedRequestSchema
  const directory = schemaRoot ?? path.resolve(import.meta.dirname, "..", "..", "schemas")
  const parsed = JSON.parse(fs.readFileSync(path.join(directory, "lsp-request-v1.json"), "utf8"))
  const schema = { ...parsed, type: "object" }
  if (schemaRoot === undefined) cachedRequestSchema = schema
  return schema
}
