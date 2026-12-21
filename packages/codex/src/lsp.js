/**
 * Codex LSP runtime materialization.
 *
 * Codex reaches the shared Core LSP engine through a stdio MCP server
 * (`mcp__lsp__lsp`). The plugin cache must therefore contain the whole runtime:
 * the Core entry, the modules it imports, the versioned schemas it validates
 * against, and the complete production dependency closure resolved from Core's
 * own package — never the source checkout, the npx cache, or a workspace
 * `node_modules`.
 *
 * The copied tree mirrors Core's own package layout, so the entry keeps its
 * ordinary relative imports and nothing is rewritten at install time:
 *
 *   <cache>/mcp-servers/lsp/index.mjs
 *   <cache>/src/lsp/*.js, <cache>/src/{authorization,env,evidence,secure-io}.js
 *   <cache>/schemas/lsp-*.json
 *   <cache>/node_modules/<production closure>
 */

import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"

/** Core modules the LSP entry's import graph requires. */
export const LSP_RUNTIME_MODULES = Object.freeze([
  "src/authorization.js",
  "src/env.js",
  "src/evidence.js",
  "src/secure-io.js",
  "src/lsp/config.js",
  "src/lsp/documents.js",
  "src/lsp/edits.js",
  "src/lsp/engine.js",
  "src/lsp/mutation-adapter.js",
  "src/lsp/paths.js",
  "src/lsp/protocol.js",
  "src/lsp/request-contract.js",
  "src/lsp/results.js",
  "src/lsp/transactions.js",
])

/** Versioned contracts the shared engine validates at runtime. */
export const LSP_RUNTIME_SCHEMAS = Object.freeze([
  "lsp-config-v1.json",
  "lsp-request-v1.json",
  "lsp-result-v1.json",
  "lsp-transaction-v1.json",
])

/** Production dependencies imported directly by the copied modules. */
const LSP_RUNTIME_DEPENDENCIES = Object.freeze(["vscode-jsonrpc"])

function readManifest(directory) {
  try {
    return JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"))
  } catch {
    return undefined
  }
}

/**
 * Resolve a package directory from an already-installed dependency graph. The
 * lookup starts at a real file, uses Node's own resolution (so hoisting is
 * honored wherever it put the package), and then walks up to the manifest that
 * actually names the package — `pkg/package.json` is not always exported.
 */
function resolvePackageDirectory(name, from) {
  const require = createRequire(from)
  let entry
  try {
    entry = require.resolve(name)
  } catch {
    try {
      entry = require.resolve(`${name}/package.json`)
    } catch {
      return undefined
    }
  }
  let directory = path.dirname(entry)
  for (;;) {
    const manifest = readManifest(directory)
    if (manifest?.name === name) return directory
    const parent = path.dirname(directory)
    if (parent === directory) return undefined
    directory = parent
  }
}

function segmentsOf(placement) {
  return placement === "" ? [] : placement.split("/")
}

function isPrefix(prefix, candidate) {
  if (candidate.length < prefix.length) return false
  return prefix.every((segment, index) => candidate[index] === segment)
}

/** `…/node_modules/<name>` lives inside this directory. */
function containerOf(placement) {
  const segments = segmentsOf(placement)
  return segments.slice(0, Math.max(0, segments.length - 2))
}

function dependencyPlacement(requirerPlacement, name) {
  return path.posix.join(requirerPlacement === "" ? "" : requirerPlacement, "node_modules", name)
}

/**
 * The place Node would actually pick for `name` from `requirerPlacement`: the
 * nearest ancestor `node_modules/<name>`, exactly as Node's own lookup. This is
 * what makes deduplication resolution-equivalent — a nearer same-named copy
 * shadows an ancestor copy instead of being silently bypassed.
 */
function nearestPlacement(entries, name, requirerPlacement) {
  const requirer = segmentsOf(requirerPlacement)
  let nearest
  for (const entry of entries) {
    if (entry.name !== name) continue
    const container = containerOf(entry.placement)
    if (!isPrefix(container, requirer)) continue
    if (nearest === undefined || container.length > nearest.containerLength) {
      nearest = { entry, containerLength: container.length }
    }
  }
  return nearest?.entry
}

function dependenciesOf(directory, cache) {
  if (cache.has(directory)) return cache.get(directory)
  const manifest = readManifest(directory) ?? {}
  const dependencies = []
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const resolved = resolvePackageDirectory(name, path.join(directory, "package.json"))
    if (!resolved) {
      throw new Error(
        `Unable to resolve the LSP runtime dependency ${name} required by ${directory}`
      )
    }
    dependencies.push({ name, directory: path.resolve(resolved) })
  }
  cache.set(directory, dependencies)
  return dependencies
}

/**
 * Full transitive production closure for the runtime, with a cache placement
 * that is resolution-equivalent to the installed graph. Every dependency is
 * resolved from the manifest that declares it (never from Core's manifest
 * alone), and a copy is reused only when it is the *nearest* visible placement
 * for that name and names the same physical package. A nearer same-named copy
 * therefore shadows an ancestor copy exactly as it does outside the cache, and
 * two required versions keep two directories instead of collapsing.
 *
 * The fixpoint pass re-checks every requirer after placements change, so a
 * nested copy added for one requirer can never silently redirect another.
 */
export function resolveLspRuntimeDependencies({ coreRoot, roots = LSP_RUNTIME_DEPENDENCIES } = {}) {
  const coreManifest = path.join(coreRoot, "package.json")
  const resolutionCache = new Map()
  const entries = []
  const placed = new Set()

  const place = (name, directory, placement) => {
    const key = `${directory}\u0000${placement}`
    if (placed.has(key)) return false
    placed.add(key)
    const manifest = readManifest(directory) ?? {}
    entries.push({
      name,
      directory,
      placement,
      version: typeof manifest.version === "string" ? manifest.version : undefined,
    })
    return true
  }

  for (const name of roots) {
    const resolved = resolvePackageDirectory(name, coreManifest)
    if (!resolved) {
      throw new Error(`Unable to resolve the LSP runtime dependency ${name} from Core`)
    }
    place(name, path.resolve(resolved), dependencyPlacement("", name))
  }

  // Resolve each requirer's own dependencies from the installed graph, then
  // ensure the copied graph resolves the same physical package from that
  // requirer's copied location.
  let rounds = 0
  for (;;) {
    let changed = false
    for (const entry of [...entries]) {
      for (const dependency of dependenciesOf(entry.directory, resolutionCache)) {
        const nearest = nearestPlacement(entries, dependency.name, entry.placement)
        if (nearest && nearest.directory === dependency.directory) continue
        const placement = dependencyPlacement(entry.placement, dependency.name)
        if (place(dependency.name, dependency.directory, placement)) changed = true
      }
    }
    if (!changed) break
    rounds += 1
    if (rounds > entries.length + 8) {
      throw new Error("Unable to build a resolution-equivalent LSP runtime closure")
    }
  }

  return entries
}

function copyFile(source, destination) {
  // Every directory this runtime creates stays private to the user, matching
  // the plugin cache contract for credentials and hooks.
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 })
  fs.copyFileSync(source, destination)
}

function copyDirectory(source, destination) {
  fs.mkdirSync(destination, { recursive: true, mode: 0o700 })
  fs.chmodSync(destination, 0o700)
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (entry.name === "__pycache__" || entry.name === ".DS_Store") continue
    const from = path.join(source, entry.name)
    const to = path.join(destination, entry.name)
    if (entry.isDirectory()) copyDirectory(from, to)
    else if (entry.isFile()) fs.copyFileSync(from, to)
  }
}

/**
 * Materialize one self-contained LSP runtime below `<cacheRoot>/mcp-servers/lsp`.
 * Returns the entry and everything that was copied.
 */
export function installCodexLspRuntime({ corePaths, cacheRoot }) {
  const destination = path.join(cacheRoot, "mcp-servers", "lsp")
  const entrySource =
    corePaths.lspMcpEntry ?? path.join(corePaths.root, "mcp-servers", "lsp", "index.mjs")
  if (!fs.existsSync(entrySource)) {
    throw new Error(`Core does not ship the LSP MCP entry at ${entrySource}`)
  }
  const entry = path.join(destination, "index.mjs")
  copyFile(entrySource, entry)

  const modules = []
  for (const relativePath of LSP_RUNTIME_MODULES) {
    const source = path.join(corePaths.root, ...relativePath.split("/"))
    const target = path.join(cacheRoot, ...relativePath.split("/"))
    if (!fs.existsSync(source)) throw new Error(`Core is missing the LSP module ${relativePath}`)
    copyFile(source, target)
    modules.push(target)
  }

  const schemasDirectory = corePaths.schemasDir ?? path.join(corePaths.root, "schemas")
  const schemas = []
  for (const name of LSP_RUNTIME_SCHEMAS) {
    const source = path.join(schemasDirectory, name)
    if (!fs.existsSync(source)) throw new Error(`Core is missing the LSP schema ${name}`)
    const target = path.join(cacheRoot, "schemas", name)
    copyFile(source, target)
    schemas.push(target)
  }

  const dependencies = []
  for (const { directory, placement } of resolveLspRuntimeDependencies({
    coreRoot: corePaths.root,
  })) {
    const target = path.join(cacheRoot, ...placement.split("/"))
    copyDirectory(directory, target)
    dependencies.push(target)
  }

  return { entry, modules, schemas, dependencies }
}

/** The Codex MCP entry for the copied runtime; it never names a source path. */
export function codexLspMcpEntry(entry) {
  return { command: "node", args: [entry] }
}
