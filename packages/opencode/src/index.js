/**
 * OmAgents plugin for OpenCode.ai
 *
 * Auto-registers bundled skills, MCP servers, parallel execution, and
 * superpowers (imported as a dependency) so users can install with a
 * single line in opencode.json.
 */

import path from "path"
import fs from "fs"
import crypto from "crypto"
import { isDeepStrictEqual } from "util"
import { fileURLToPath, pathToFileURL } from "url"
import { createParallelHooks, setRequestEvidence, setupParallelV2 } from "./parallel.js"
import { getRenderedSkillsDirectory } from "./job-store-paths.js"
import { setupOpenCodeLsp } from "./lsp.js"

// Import Core through the bare specifier, falling back to the sibling source
// tree. The host runtime caches failed module resolutions for the whole
// process lifetime, so a development worktree whose `npm install` has not
// finished when the project-local plugin first loads would stay broken until
// the host restarts even after the install completes; the sibling source is
// checked into git and always loadable. In published installs (including the
// host's npx cache layout) both specifiers resolve to the same installed
// Core package, so import semantics are unchanged — the same relative form
// already ships in job-presenters.js.
let core
try {
  core = await import("@omagents/core")
} catch {
  core = await import("../../core/src/index.js")
}
const {
  AGENT_VENV,
  AGENT_VENV_BIN,
  ensureBaseEnvironment,
  getCorePaths,
  getVenvPython,
  listSkillDefinitions,
  renderSkillForHost,
  resolveMcpServers,
  SKILL_ROUTING_POLICY,
  SUPERPOWERS_DOCS_PATH_PREFERENCE,
} = core

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const OMAGENTS_DIR = path.resolve(__dirname, "../../..")
const CORE_PATHS = getCorePaths()
const SKILLS_DIR = CORE_PATHS.skillsDir
const SKILL_OVERRIDES_DIR = path.join(CORE_PATHS.root, "skill-overrides")
const V1_SKILL_COUNT = 31
const V1_SKILL_MANIFEST = ".manifest.json"
const V1_SKILL_SOURCES = Object.freeze({
  "agents-python-tools": "omagents",
  "ast-grep": "omagents",
  brainstorming: "superpowers",
  "deep-research": "omagents",
  "diagnosing-superpowers": "superpowers",
  "dispatching-parallel-agents": "superpowers",
  "executing-plans": "superpowers",
  "finishing-a-development-branch": "superpowers",
  "github-triage": "omagents",
  hyperplan: "omagents",
  "init-deep": "omagents",
  "markitdown-converter": "omagents",
  officecli: "omagents",
  "playwright-web-scraping": "omagents",
  "pre-publish-review": "omagents",
  "privilege-escalation": "omagents",
  "receiving-code-review": "superpowers",
  refactor: "omagents",
  "remove-ai-slops": "omagents",
  "remove-deadcode": "omagents",
  "requesting-code-review": "superpowers",
  "subagent-driven-development": "superpowers",
  "systematic-debugging": "superpowers",
  "tech-debt-audit": "omagents",
  "test-driven-development": "superpowers",
  "using-git-worktrees": "superpowers",
  "using-superpowers": "superpowers",
  "verification-before-completion": "superpowers",
  "work-with-pr": "omagents",
  "writing-plans": "superpowers",
  "writing-skills": "superpowers",
})

// Directories containing skill helper scripts to expose on PATH
const SKILL_SCRIPT_DIRS = [
  path.join(SKILLS_DIR, "deep-research", "scripts"),
  path.join(SKILLS_DIR, "init-deep", "scripts"),
  path.join(SKILLS_DIR, "markitdown-converter", "scripts"),
  path.join(SKILLS_DIR, "playwright-web-scraping", "scripts"),
  path.join(SKILLS_DIR, "_shared", "scripts"),
]

// Built-in MCP servers bundled by this plugin. Core resolves the canonical
// catalog; OpenCode V1 serialization adds `enabled` at this adapter boundary.
const BUILTIN_MCPS = {}
for (const [name, def] of Object.entries(resolveMcpServers())) {
  BUILTIN_MCPS[name] = { ...def, enabled: true }
}

function warnIfDebug(...args) {
  if (process.env.OMAGENTS_DEBUG === "1") {
    console.warn(...args)
  }
}

/**
 * Prepend the agent venv and skill script dirs to a PATH-like string.
 * Shared by the V1 `shell.env` hook and the V2 `shell "create.before"` hook.
 * Idempotent: entries already present are not duplicated.
 */
function buildPathWithAgentTools(currentPath) {
  const current = currentPath || process.env.PATH || ""
  const existing = current.split(path.delimiter)

  const parts = []
  if (!existing.includes(AGENT_VENV_BIN)) parts.push(AGENT_VENV_BIN)
  for (const dir of SKILL_SCRIPT_DIRS) {
    if (fs.existsSync(dir) && !existing.includes(dir)) {
      parts.push(dir)
    }
  }
  parts.push(current)

  return parts.join(path.delimiter)
}

// Extra context appended to compaction requests (V1 experimental.session
// .compacting / V2 session "compaction" hook) so the agent can resume work.
const COMPACTION_NOTE =
  "## OmAgents State Preservation\n" +
  "If you were processing a loop_engine task queue, run:\n" +
  "  loop_engine.py status <skill>\n" +
  "  loop_engine.py next <skill>\n" +
  "to resume where you left off.\n" +
  "If you had background tasks running, use parallel_status to check their state."

const SKILL_ROUTING_BOOTSTRAP_MARKER = "<OmAgents_Skill_Routing>"

function buildSkillRoutingBootstrap(toolMapping) {
  return `${SKILL_ROUTING_BOOTSTRAP_MARKER}\n\n${SKILL_ROUTING_POLICY}${
    toolMapping ? `\n\n${toolMapping}` : ""
  }\n\n</OmAgents_Skill_Routing>`
}

function hasSkillRoutingBootstrap(parts) {
  return (parts || []).some(
    (part) =>
      part?.type === "text" &&
      typeof part.text === "string" &&
      part.text.startsWith(SKILL_ROUTING_BOOTSTRAP_MARKER)
  )
}

// Controller workflows belong to top-level sessions. Cache the immutable
// parentID decision per plugin instance, failing open on transient lookups.
function createChildSessionDetector(fetchSession) {
  const cache = new Map()
  return async (sessionID) => {
    if (!sessionID || typeof fetchSession !== "function") return false
    if (cache.has(sessionID)) return cache.get(sessionID)

    try {
      const result = await fetchSession(sessionID)
      if (!result || typeof result !== "object" || Array.isArray(result)) {
        throw new Error("Session lookup returned no usable record")
      }
      if (result.error != null || result.response?.ok === false) {
        throw new Error("Session lookup was unsuccessful")
      }
      const session = "data" in result ? result.data : result
      if (
        !session ||
        typeof session !== "object" ||
        Array.isArray(session) ||
        session.id !== sessionID
      ) {
        throw new Error("Session lookup returned an invalid session identity")
      }
      if (
        session.parentID !== undefined &&
        (typeof session.parentID !== "string" || session.parentID.length === 0)
      ) {
        throw new Error("Session lookup returned an invalid parent identity")
      }
      const isChild = session.parentID !== undefined
      if (cache.size >= 512) {
        let toDrop = 128
        for (const key of cache.keys()) {
          cache.delete(key)
          if (--toDrop <= 0) break
        }
      }
      cache.set(sessionID, isChild)
      return isChild
    } catch (error) {
      warnIfDebug("[omagents] session lookup failed, treating session as top-level:", error.message)
      return false
    }
  }
}

// Provisioning runs at most once per process, no matter how many times the
// host invokes the plugin entry point (V1 may call both the named export and
// default.server; V2 calls setup once).
let _provisioning = null

/**
 * Ensure the dedicated agent venv exists and has the required Python packages.
 * If Python 3 is not found, logs a clear warning with install instructions.
 * Never rejects.
 */
function ensurePythonDependencies(provisionBase = ensureBaseEnvironment) {
  if (_provisioning) return _provisioning
  _provisioning = (async () => {
    try {
      await provisionBase({
        logger: (message) => warnIfDebug(`[omagents] ${message}`),
      })
    } catch (error) {
      warnIfDebug(
        "[omagents] Python dependency check failed:",
        error.message,
        "\n  OmAgents requires Python 3.11+ for Python skills." +
          "\n  Install Python: https://www.python.org/downloads/" +
          "\n  After installing, restart OpenCode."
      )
    }
  })()
  return _provisioning
}

// ─── Load Superpowers (graceful degradation if unavailable) ──────────────────
//
// superpowers >= 6.4 ships a dual entry point: default export is
// { id, server, setup } where .server is the V1 plugin function and .setup is
// the V2 setup function. superpowers <= 6.3 exports the V1 plugin function
// directly. Resolve the V1 plugin and both native mappings once; V2 never calls
// upstream setup because Core owns registration and guided bootstrap injection.

let _superpowers = null // null = not tried, false = unavailable, resolved exports

async function loadSuperpowers() {
  if (_superpowers !== null) return _superpowers
  if (!CORE_PATHS.superpowersDir) {
    _superpowers = false
    warnIfDebug(
      "[omagents] superpowers not available, skipping (install with: bun add superpowers)"
    )
    return null
  }
  try {
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(CORE_PATHS.superpowersDir, "package.json"), "utf8")
    )
    const pluginEntry = path.join(CORE_PATHS.superpowersDir, packageJson.main || "index.js")
    const mod = await import(pathToFileURL(pluginEntry).href)
    const d = mod.default
    const server =
      typeof d === "function"
        ? d
        : typeof d?.server === "function"
          ? d.server
          : typeof mod.SuperpowersPlugin === "function"
            ? mod.SuperpowersPlugin
            : null
    const setup = typeof d?.setup === "function" ? d.setup : null
    const v1Mapping = typeof mod.V1_MAPPING === "string" ? mod.V1_MAPPING : ""
    const v2Mapping = typeof mod.V2_MAPPING === "string" ? mod.V2_MAPPING : ""
    _superpowers = server || setup ? { server, setup, v1Mapping, v2Mapping } : false
    if (!_superpowers) {
      warnIfDebug("[omagents] superpowers module found but no plugin export")
    }
  } catch {
    _superpowers = false // mark as tried-and-failed (distinct from null=not-tried)
    warnIfDebug(
      "[omagents] superpowers not available, skipping (install with: bun add superpowers)"
    )
  }
  return _superpowers || null
}

// ─── OpenCode V1 rendered skill cache ────────────────────────────────────────
//
// V1 discovers SKILL.md files from directories rather than accepting rendered
// skill bodies. Materialize Core's complete host-rendered catalog as derived
// state in OmAgents' existing storage directory. Source/package assets are
// never modified, and an incomplete catalog is never registered as a fallback.

const V1_BARE_PACKAGED_SCRIPT =
  /(?<![\w/\\.-])(?:\.\.\/[a-z0-9-]+\/scripts\/|scripts\/)[a-z0-9_.-]+/g
const V1_POSIX_SAFE_PATH = /^[A-Za-z0-9_@%+=:,./-]+$/
const V1_WINDOWS_SAFE_PATH = /^[A-Za-z0-9_@+=:,./\\-]+$/

/** Quote a literal path for POSIX shells or, on Windows, Windows PowerShell. */
function quoteV1ShellPath(value, platform = process.platform) {
  const text = String(value)
  const safe = platform === "win32" ? V1_WINDOWS_SAFE_PATH : V1_POSIX_SAFE_PATH
  if (safe.test(text)) return text
  if (platform === "win32") return `'${text.replaceAll("'", "''")}'`
  return `'${text.replaceAll("'", "'\\''")}'`
}

function quoteV1CommandPath(value, platform = process.platform) {
  const quoted = quoteV1ShellPath(value, platform)
  return platform === "win32" && quoted !== String(value) ? `& ${quoted}` : quoted
}

function isV1PackagedScriptCommand(lines, index) {
  const line = lines[index]
  const previous = index > 0 ? lines[index - 1] : ""
  return (
    /\b(?:run|invoke|execute)\b/i.test(line) ||
    (/\b(?:run|invoke|execute)\b/i.test(previous) && /^\s*[`"']/.test(line)) ||
    /^\s*[`"']?\s*(?:(?:<python>|bash|node|python3?)\s+)?(?:scripts\/|\.\.\/[a-z0-9-]+\/scripts\/)/i.test(
      line
    )
  )
}

function resolveV1BarePackagedScripts(content, skillDirectory) {
  const lines = content.split("\n")
  return lines
    .map((line, index) => {
      if (!isV1PackagedScriptCommand(lines, index)) return line
      return line.replace(V1_BARE_PACKAGED_SCRIPT, (script, offset) => {
        const absolute = path.resolve(skillDirectory, script)
        if (!fs.existsSync(absolute)) return script
        const isArgument = /(?:<python>|bash|node|python3?)\s+$/i.test(line.slice(0, offset))
        return isArgument ? quoteV1ShellPath(absolute) : quoteV1CommandPath(absolute)
      })
    })
    .join("\n")
}

function escapeV1Regex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function isV1CommandPosition(content, offset) {
  const lineStart = content.lastIndexOf("\n", offset - 1) + 1
  const prefix = content.slice(lineStart, offset)
  return /^\s*(?:[`"']+\s*)?(?:run\s+[`"']+\s*)?$/i.test(prefix)
}

/** Replace a complete placeholder path, including any suffix and old quotes. */
function replaceV1PathPlaceholder(content, placeholder, absolute, commandName = false) {
  const suffix = String.raw`((?:[\\/][A-Za-z0-9_.<>-]+)*[\\/]?)`
  const pattern = new RegExp(`(["']?)${escapeV1Regex(placeholder)}${suffix}\\1`, "g")
  return content.replace(pattern, (match, oldQuote, relativeSuffix, offset) => {
    const platformSuffix = relativeSuffix.replace(/[\\/]/g, path.sep)
    const complete = platformSuffix ? path.normalize(`${absolute}${platformSuffix}`) : absolute
    const quoted =
      commandName && isV1CommandPosition(content, offset)
        ? quoteV1CommandPath(complete)
        : quoteV1ShellPath(complete)
    if (oldQuote && quoted === complete) return `${oldQuote}${complete}${oldQuote}`
    return quoted
  })
}

// Moving a SKILL.md away from its packaged directory would otherwise break
// relative helper commands. Resolve only references to real packaged files;
// project examples, hypothetical script names, and existing absolute paths are
// deliberately preserved. This also makes the pass safe when Core has already
// rendered a resource to its absolute path.
function resolveV1PackagedResources(content, definition, skillPath) {
  const python = getVenvPython(AGENT_VENV)
  const skillDirectory = path.dirname(skillPath)
  const coreRoot =
    definition.source === "omagents"
      ? path.resolve(definition.directory, "..", "..")
      : CORE_PATHS.root
  const coreSkills = path.join(coreRoot, "skills")
  const loopEngine = path.join(coreSkills, "_shared", "scripts", "loop_engine.py")
  const deepResearch = path.join(coreSkills, "deep-research", "scripts", "deep_research.py")
  const preResearch = path.join(coreSkills, "deep-research", "scripts", "pre_research.py")
  let rendered = content

  for (const interpreter of ["bash", "node", "python", "python3"]) {
    const commandPython = interpreter.startsWith("python") ? python : interpreter
    const invocation = new RegExp(`\\b${interpreter} ((?:\\./)?scripts/[a-z0-9_.-]+)`, "g")
    rendered = rendered.replace(invocation, (command, relative) => {
      const absolute = path.resolve(skillDirectory, relative)
      return fs.existsSync(absolute)
        ? `${quoteV1CommandPath(commandPython)} ${quoteV1ShellPath(absolute)}`
        : command
    })
  }
  rendered = rendered.replaceAll(
    "node ./render-graphs.js",
    `node ${quoteV1ShellPath(path.join(skillDirectory, "render-graphs.js"))}`
  )
  rendered = resolveV1BarePackagedScripts(rendered, skillDirectory)

  rendered = rendered
    .replace(
      /(?<![\w/\\])packages\/core\/skills\/deep-research\/scripts\/[a-z0-9_.-]+/g,
      (relative) => quoteV1ShellPath(path.join(path.dirname(deepResearch), path.basename(relative)))
    )
    .replace(
      /(?<![\w/\\])packages\/core\/skills\/_shared\/scripts\/loop_engine\.py/g,
      quoteV1ShellPath(loopEngine)
    )

  for (const [name, absolute] of [
    ["loop_engine.py", loopEngine],
    ["deep_research.py", deepResearch],
    ["pre_research.py", preResearch],
  ]) {
    const bareInvocation = new RegExp(`(?<![\\w/\\\\.-])${name.replace(".", "\\.")}(?=\\s)`, "g")
    rendered = rendered.replace(
      bareInvocation,
      `${quoteV1CommandPath(python)} ${quoteV1ShellPath(absolute)}`
    )
  }

  if (definition.name === "markitdown-converter") {
    const executable = path.join(
      AGENT_VENV_BIN,
      process.platform === "win32" ? "markitdown.exe" : "markitdown"
    )
    rendered = rendered
      .replace(/^[ \t]*markitdown\s+/gm, `${quoteV1CommandPath(executable)} `)
      .replaceAll("| markitdown ", `| ${quoteV1CommandPath(executable)} `)
  }

  for (const [placeholder, absolute] of [
    ["<omagents-core>", coreRoot],
    ["<skill-dir>", skillDirectory],
    ["<python>", python],
    ["<base-venv>", AGENT_VENV],
  ]) {
    rendered = replaceV1PathPlaceholder(rendered, placeholder, absolute, placeholder === "<python>")
  }
  return rendered
}

function hashV1Content(content) {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex")
}

const V1_SKIPPED_RESOURCE_DIRECTORIES = new Set(["__pycache__", "node_modules", ".git"])
const V1_ROOT_SKILL_DOCUMENT = /^SKILL(?:\.[A-Za-z0-9-]+)*\.md$/

function collectV1Resources(skillPath) {
  const sourceRoot = path.dirname(skillPath)
  const resources = []

  function visit(directory) {
    const entries = fs
      .readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name)
      if (entry.isSymbolicLink()) {
        throw new Error(`Packaged skill resources must not be symlinks: ${absolute}`)
      }
      if (entry.isDirectory()) {
        if (!V1_SKIPPED_RESOURCE_DIRECTORIES.has(entry.name)) visit(absolute)
        continue
      }
      if (!entry.isFile() || entry.name.endsWith(".pyc")) continue
      if (directory === sourceRoot && V1_ROOT_SKILL_DOCUMENT.test(entry.name)) continue

      const content = fs.readFileSync(absolute)
      resources.push({
        path: path.relative(sourceRoot, absolute).split(path.sep).join("/"),
        content,
        digest: hashV1Content(content),
      })
    }
  }

  visit(sourceRoot)
  return resources
}

function normalizeV1CanonicalPath(entry) {
  const normalized = path.normalize(entry)
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

function canonicalV1RealPath(entry) {
  return normalizeV1CanonicalPath(fs.realpathSync(entry))
}

function sameV1Path(left, right) {
  return normalizeV1CanonicalPath(left) === normalizeV1CanonicalPath(right)
}

function lstatV1Optional(target) {
  try {
    return fs.lstatSync(target)
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null
    throw error
  }
}

function assertV1RealDirectory(target, description) {
  const stat = lstatV1Optional(target)
  if (!stat?.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`${description} must be a real directory, not a symlink or file: ${target}`)
  }
}

function ensureV1CacheRoot(versionDirectory) {
  const renderedRoot = path.dirname(versionDirectory)
  fs.mkdirSync(renderedRoot, { recursive: true })
  assertV1RealDirectory(renderedRoot, "The rendered skill cache root")
  if (!lstatV1Optional(versionDirectory)) {
    try {
      fs.mkdirSync(versionDirectory)
    } catch (error) {
      if (error.code !== "EEXIST") throw error
    }
  }
  assertV1RealDirectory(versionDirectory, "The versioned rendered skill cache")

  const renderedReal = canonicalV1RealPath(renderedRoot)
  const versionReal = canonicalV1RealPath(versionDirectory)
  if (!sameV1Path(path.dirname(versionReal), renderedReal)) {
    throw new Error(
      `The versioned rendered skill cache escapes its managed root: ${versionDirectory}`
    )
  }
  return versionReal
}

function resolveV1OutputPath(directory, relative) {
  if (
    typeof relative !== "string" ||
    relative.length === 0 ||
    relative.includes("\\") ||
    relative.startsWith("/") ||
    relative.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error(`Invalid rendered skill output path: ${relative}`)
  }
  const target = path.resolve(directory, ...relative.split("/"))
  const containment = path.relative(directory, target)
  if (!containment || containment.startsWith(`..${path.sep}`) || path.isAbsolute(containment)) {
    throw new Error(`Rendered skill output escapes its generation: ${relative}`)
  }
  return target
}

function inspectV1Generation(directory) {
  const root = lstatV1Optional(directory)
  if (!root?.isDirectory() || root.isSymbolicLink()) return null
  const files = []
  const directories = []
  const pending = [[directory, ""]]
  while (pending.length > 0) {
    const [current, relativeDirectory] = pending.pop()
    for (const entry of fs.readdirSync(current)) {
      const absolute = path.join(current, entry)
      const relative = relativeDirectory ? `${relativeDirectory}/${entry}` : entry
      const stat = fs.lstatSync(absolute)
      if (stat.isSymbolicLink()) return null
      if (stat.isDirectory()) {
        directories.push(relative)
        pending.push([absolute, relative])
      } else if (stat.isFile()) {
        files.push(relative)
      } else {
        return null
      }
    }
  }
  return { files: files.sort(), directories: directories.sort() }
}

function v1FileMatches(target, digest) {
  try {
    const stat = fs.lstatSync(target)
    if (!stat.isFile() || stat.isSymbolicLink()) return false
    return hashV1Content(fs.readFileSync(target)) === digest
  } catch {
    return false
  }
}

function validateV1Generation(directory, catalog, versionReal) {
  try {
    const tree = inspectV1Generation(directory)
    if (!tree) return false
    if (versionReal && !sameV1Path(path.dirname(canonicalV1RealPath(directory)), versionReal)) {
      return false
    }
    if (!isDeepStrictEqual(tree.files, [...catalog.expectedFiles].sort())) return false
    if (!isDeepStrictEqual(tree.directories, [...catalog.expectedDirectories].sort())) return false

    const manifestPath = path.join(directory, V1_SKILL_MANIFEST)
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return false
    if (
      !isDeepStrictEqual(Object.keys(manifest).sort(), [
        "contentDigest",
        "coreVersion",
        "host",
        "resources",
        "schemaVersion",
        "skills",
      ])
    ) {
      return false
    }
    if (
      manifest.schemaVersion !== 2 ||
      manifest.coreVersion !== getV1CoreVersion() ||
      manifest.host !== "opencode-v1" ||
      manifest.contentDigest !== catalog.contentDigest ||
      !isDeepStrictEqual(manifest.skills, catalog.skills) ||
      !isDeepStrictEqual(manifest.resources, catalog.resources)
    ) {
      return false
    }
    return catalog.files.every((file) =>
      v1FileMatches(resolveV1OutputPath(directory, file.path), file.digest)
    )
  } catch {
    return false
  }
}

function removeV1TreeWithoutFollowingLinks(target) {
  const stat = lstatV1Optional(target)
  if (!stat) return
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    fs.unlinkSync(target)
    return
  }
  for (const entry of fs.readdirSync(target)) {
    removeV1TreeWithoutFollowingLinks(path.join(target, entry))
  }
  fs.rmdirSync(target)
}

function removeV1DerivedEntry(target) {
  try {
    removeV1TreeWithoutFollowingLinks(target)
  } catch {
    // Abandoned derived state is never registered; cleanup remains best effort.
  }
}

function v1ProcessIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

function recoverV1InterruptedStaging(versionDirectory) {
  for (const entry of fs.readdirSync(versionDirectory)) {
    const match = /^\.staging-(\d+)-/.exec(entry)
    if (!match || v1ProcessIsAlive(Number(match[1]))) continue
    removeV1DerivedEntry(path.join(versionDirectory, entry))
  }
}

function readV1PublicationLock(lockPath) {
  const stat = lstatV1Optional(lockPath)
  if (!stat) return null
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`The rendered skill publication lock must be a regular file: ${lockPath}`)
  }
  return { stat, owner: fs.readFileSync(lockPath, "utf8") }
}

function recoverV1PublicationLock(lockPath) {
  const first = readV1PublicationLock(lockPath)
  if (!first) return
  const pid = Number(/^(\d+)\n?$/.exec(first.owner)?.[1])
  if (v1ProcessIsAlive(pid)) return
  if (!pid && Date.now() - first.stat.mtimeMs < 1000) return

  // Do not remove a lock that changed while it was being inspected. The
  // unique quarantine name also ensures recovery never follows a planted link.
  const second = readV1PublicationLock(lockPath)
  if (
    !second ||
    second.stat.dev !== first.stat.dev ||
    second.stat.ino !== first.stat.ino ||
    second.stat.mtimeMs !== first.stat.mtimeMs ||
    second.owner !== first.owner
  ) {
    return
  }
  const quarantine = `${lockPath}.stale-${process.pid}-${crypto.randomUUID()}`
  try {
    fs.renameSync(lockPath, quarantine)
  } catch (error) {
    if (error.code === "ENOENT") return
    throw error
  }
  removeV1DerivedEntry(quarantine)
}

function pauseV1Publication(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

function acquireV1PublicationLock(lockPath, directory, catalog, versionReal) {
  const deadline = Date.now() + 30_000
  for (;;) {
    if (validateV1Generation(directory, catalog, versionReal)) return null
    recoverV1PublicationLock(lockPath)
    let created = false
    try {
      const descriptor = fs.openSync(lockPath, "wx", 0o600)
      created = true
      try {
        fs.writeFileSync(descriptor, `${process.pid}\n`, "utf8")
        const identity = fs.fstatSync(descriptor)
        return { path: lockPath, dev: identity.dev, ino: identity.ino }
      } finally {
        fs.closeSync(descriptor)
      }
    } catch (error) {
      if (created) removeV1DerivedEntry(lockPath)
      if (error.code !== "EEXIST") throw error
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for rendered skill publication: ${lockPath}`)
    }
    pauseV1Publication(10)
  }
}

function releaseV1PublicationLock(lock) {
  if (!lock) return
  const stat = lstatV1Optional(lock.path)
  if (stat?.isFile() && !stat.isSymbolicLink() && stat.dev === lock.dev && stat.ino === lock.ino) {
    fs.unlinkSync(lock.path)
  }
}

function writeV1CompleteStaging(staging, catalog, versionReal) {
  const stagingReal = canonicalV1RealPath(staging)
  if (!sameV1Path(path.dirname(stagingReal), versionReal)) {
    throw new Error(`Rendered skill staging escapes its managed root: ${staging}`)
  }
  for (const file of catalog.files) {
    const target = resolveV1OutputPath(staging, file.path)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const parentReal = canonicalV1RealPath(path.dirname(target))
    const containment = path.relative(stagingReal, parentReal)
    if (containment.startsWith(`..${path.sep}`) || path.isAbsolute(containment)) {
      throw new Error(`Rendered skill output escapes staging: ${file.path}`)
    }
    fs.writeFileSync(target, file.content, { flag: "wx", mode: 0o600 })
  }
  fs.writeFileSync(
    path.join(staging, V1_SKILL_MANIFEST),
    `${JSON.stringify(catalog.manifest, null, 2)}\n`,
    { flag: "wx", mode: 0o600 }
  )
  if (!validateV1Generation(staging, catalog, versionReal)) {
    throw new Error("Fresh rendered skill staging failed complete-tree validation")
  }
}

function getV1CoreVersion() {
  // Keep module import usable in the sibling-source fallback before a fresh
  // worktree has installed (or even materialized) Core's package metadata.
  try {
    return JSON.parse(fs.readFileSync(path.join(CORE_PATHS.root, "package.json"), "utf8")).version
  } catch {
    return "unknown"
  }
}

function getV1RenderedDirectory(ctx) {
  // Tests and embedders that inject an isolated Board path keep the derived
  // cache in the same isolated storage root. Normal V1 installs use the shared
  // OpenCode OmAgents storage directory from job-store-paths.js.
  const storageDirectory = ctx?.omagents?.jobStorePath
    ? path.dirname(path.resolve(ctx.omagents.jobStorePath))
    : undefined
  return getRenderedSkillsDirectory(getV1CoreVersion(), storageDirectory)
}

function materializeV1Skills(versionDirectory) {
  const definitions = listSkillDefinitions({ host: "opencode-v1" })
  if (definitions.length !== V1_SKILL_COUNT) {
    throw new Error(
      `Core returned ${definitions.length} opencode-v1 skills; expected the complete ${V1_SKILL_COUNT}-skill catalog`
    )
  }

  // Render and inventory everything before touching the cache. The static
  // ID+source catalog prevents a same-sized partial or substituted Core result
  // from becoming a valid generation.
  const renderedSkills = definitions
    .map((definition) => {
      const rendered = renderSkillForHost(definition, "opencode-v1")
      if (typeof rendered.content !== "string" || rendered.content.length === 0) {
        throw new Error(`Skill "${definition.id}" rendered no SKILL.md content`)
      }
      return {
        id: definition.id,
        source: definition.source,
        content: resolveV1PackagedResources(rendered.content, definition, rendered.path),
        resources: collectV1Resources(rendered.path),
      }
    })
    .sort((a, b) => a.id.localeCompare(b.id))

  const ids = new Set()
  const skills = {}
  const resources = {}
  const files = []
  const expectedFiles = new Set([V1_SKILL_MANIFEST])
  const catalogHash = crypto.createHash("sha256")
  const addFile = (file) => {
    resolveV1OutputPath(versionDirectory, file.path)
    if (expectedFiles.has(file.path)) {
      throw new Error(`Duplicate rendered skill output path: ${file.path}`)
    }
    expectedFiles.add(file.path)
    files.push(file)
  }

  for (const rendered of renderedSkills) {
    if (
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(rendered.id) ||
      ids.has(rendered.id) ||
      V1_SKILL_SOURCES[rendered.id] !== rendered.source
    ) {
      throw new Error(`Invalid, duplicate, or wrongly sourced opencode-v1 skill: ${rendered.id}`)
    }
    ids.add(rendered.id)
    const digest = hashV1Content(rendered.content)
    skills[rendered.id] = { source: rendered.source, digest }
    addFile({ path: `${rendered.id}/SKILL.md`, content: rendered.content, digest })
    catalogHash.update(rendered.id, "utf8").update("\0", "utf8")
    catalogHash.update(rendered.source, "utf8").update("\0", "utf8")
    catalogHash.update(rendered.content, "utf8").update("\0", "utf8")

    for (const resource of rendered.resources) {
      const relative = `${rendered.id}/${resource.path}`
      resources[relative] = resource.digest
      addFile({ path: relative, content: resource.content, digest: resource.digest })
      catalogHash.update(relative, "utf8").update("\0", "utf8")
      catalogHash.update(resource.content).update("\0", "utf8")
    }
  }
  if (
    ids.size !== V1_SKILL_COUNT ||
    Object.keys(V1_SKILL_SOURCES).some((id) => !ids.has(id)) ||
    Object.keys(V1_SKILL_SOURCES).length !== V1_SKILL_COUNT
  ) {
    throw new Error("Core did not return the exact 31-skill ID and source catalog")
  }

  const contentDigest = catalogHash.digest("hex")
  const manifest = {
    schemaVersion: 2,
    coreVersion: getV1CoreVersion(),
    host: "opencode-v1",
    contentDigest,
    skills,
    resources,
  }
  const expectedDirectories = new Set()
  for (const relative of expectedFiles) {
    const parts = relative.split("/")
    for (let index = 1; index < parts.length; index += 1) {
      expectedDirectories.add(parts.slice(0, index).join("/"))
    }
  }
  const catalog = {
    contentDigest,
    skills,
    resources,
    files,
    expectedFiles,
    expectedDirectories,
    manifest,
  }
  const directory = path.join(versionDirectory, contentDigest)
  const lockPath = path.join(versionDirectory, `.${contentDigest}.lock`)
  const versionReal = ensureV1CacheRoot(versionDirectory)
  recoverV1InterruptedStaging(versionDirectory)
  recoverV1PublicationLock(lockPath)
  if (validateV1Generation(directory, catalog, versionReal)) return directory

  // Every write happens in a new sibling staging directory. An invalid target,
  // including a symlink to an external tree, is never used as a write parent.
  const staging = fs.mkdtempSync(path.join(versionDirectory, `.staging-${process.pid}-`))
  assertV1RealDirectory(staging, "Rendered skill staging")
  let quarantine = null
  try {
    writeV1CompleteStaging(staging, catalog, versionReal)
    const lock = acquireV1PublicationLock(lockPath, directory, catalog, versionReal)
    if (!lock) return directory
    try {
      if (validateV1Generation(directory, catalog, versionReal)) return directory
      if (lstatV1Optional(directory)) {
        quarantine = path.join(
          versionDirectory,
          `.invalid-${contentDigest}-${process.pid}-${crypto.randomUUID()}`
        )
        fs.renameSync(directory, quarantine)
      }

      // The per-digest lock makes rename a no-replace publication among
      // OmAgents writers. If an external writer wins anyway, only its complete
      // validated generation is acceptable; a partial winner is never returned.
      if (lstatV1Optional(directory)) {
        if (validateV1Generation(directory, catalog, versionReal)) return directory
        throw new Error("A concurrent rendered skill publication is incomplete")
      }
      try {
        fs.renameSync(staging, directory)
      } catch (error) {
        if (!validateV1Generation(directory, catalog, versionReal)) throw error
      }
      if (!validateV1Generation(directory, catalog, versionReal)) {
        throw new Error("Published rendered skill generation failed complete-tree validation")
      }
      return directory
    } finally {
      releaseV1PublicationLock(lock)
      if (quarantine) removeV1DerivedEntry(quarantine)
    }
  } finally {
    removeV1DerivedEntry(staging)
  }
}

function canonicalV1Path(entry) {
  const resolved = path.resolve(entry)
  try {
    return normalizeV1CanonicalPath(fs.realpathSync(resolved))
  } catch {
    return normalizeV1CanonicalPath(resolved)
  }
}

// ─── Plugin ──────────────────────────────────────────────────────────────────

export const OmagentsPlugin = async (ctx) => {
  // Inside the OmAgents source repo the published package yields to the
  // auto-discovered local checkout (see "Self-repo dedup guard" below).
  if (shouldYieldToLocalCheckout(ctx?.directory)) {
    return {}
  }

  // Load superpowers and run its V1 plugin function to get its hooks
  let superHooks = {}
  const sp = await loadSuperpowers()
  if (sp && sp.server) {
    try {
      superHooks = (await sp.server(ctx)) || {}
    } catch (err) {
      warnIfDebug("[omagents] superpowers plugin failed to initialize:", err.message)
    }
  }
  const routingBootstrap = buildSkillRoutingBootstrap(sp?.v1Mapping)
  const isChildSession = createChildSessionDetector(
    ctx?.client?.session?.get
      ? (sessionID) => ctx.client.session.get({ path: { id: sessionID } })
      : undefined
  )

  // Get parallel execution hooks
  const parallelHooks = createParallelHooks(ctx)

  // OmAgents config: register the rendered V1 catalog + MCPs. Superpowers runs
  // first and contributes its raw path; remove that path and both raw Core paths
  // rather than relying on duplicate-skill precedence. Every other path belongs
  // to the user or another plugin and remains untouched.
  const omagentsConfig = async (config) => {
    config.skills = config.skills || {}
    config.skills.paths = config.skills.paths || []
    const renderedDirectory = getV1RenderedDirectory(ctx)
    const rawBundledPaths = new Set(
      [
        SKILLS_DIR,
        SKILL_OVERRIDES_DIR,
        CORE_PATHS.superpowersDir ? path.join(CORE_PATHS.superpowersDir, "skills") : null,
      ]
        .filter(Boolean)
        .map((entry) => canonicalV1Path(entry))
    )
    const renderedPath = canonicalV1Path(renderedDirectory)
    config.skills.paths = config.skills.paths.filter((entry) => {
      if (typeof entry !== "string") return true
      const resolved = canonicalV1Path(entry)
      const isPriorGeneration = path.dirname(resolved) === renderedPath
      return !rawBundledPaths.has(resolved) && resolved !== renderedPath && !isPriorGeneration
    })

    try {
      const materializedDirectory = materializeV1Skills(renderedDirectory)
      config.skills.paths.push(materializedDirectory)
    } catch (error) {
      console.error("[omagents] V1 skill materialization failed:", error)
      throw new Error(`V1 skill materialization failed: ${error.message}`, { cause: error })
    }

    config.mcp = config.mcp || {}
    for (const [name, mcpConfig] of Object.entries(BUILTIN_MCPS)) {
      if (!config.mcp[name]) {
        config.mcp[name] = mcpConfig
      }
    }
  }

  // Merged config: superpowers first (register skills), then omagents, then parallel
  const mergedConfig = async (config) => {
    if (superHooks.config) await superHooks.config(config)
    await omagentsConfig(config)
    if (parallelHooks.config) await parallelHooks.config(config)
  }

  // V1 reads the materialized Superpowers skills from disk, so retain the
  // equivalent documentation-root preference in its system prompt as well.
  const mergedSystemTransform = async (input, output) => {
    if (superHooks["experimental.chat.system.transform"]) {
      await superHooks["experimental.chat.system.transform"](input, output)
    }
    if (parallelHooks["experimental.chat.system.transform"]) {
      await parallelHooks["experimental.chat.system.transform"](input, output)
    }
    output.system = output.system || []
    if (!output.system.includes(SUPERPOWERS_DOCS_PATH_PREFERENCE)) {
      output.system.push(SUPERPOWERS_DOCS_PATH_PREFERENCE)
    }
  }

  // Compact guided routing first; the parallel hook then owns its Board part.
  // Upstream's messages hook is deliberately not called because it would embed
  // the complete legacy using-superpowers body.
  const mergedMessagesTransform = async (input, output) => {
    const messages = output.messages || []
    const firstUser = messages.find((message) => message.info?.role === "user")
    if (
      firstUser?.parts?.length > 0 &&
      !hasSkillRoutingBootstrap(firstUser.parts) &&
      !(await isChildSession(firstUser.info.sessionID))
    ) {
      firstUser.parts.unshift({
        ...firstUser.parts[0],
        type: "text",
        text: routingBootstrap,
      })
    }
    if (parallelHooks["experimental.chat.messages.transform"]) {
      await parallelHooks["experimental.chat.messages.transform"](input, output)
    }
  }

  // Merged event: superpowers events first (if any), then parallel events
  const mergedEvent = async (input) => {
    if (superHooks.event) {
      await superHooks.event(input)
    }
    if (parallelHooks.event) {
      await parallelHooks.event(input)
    }
  }

  // Merged tool.execute.before
  const mergedToolBefore = async (input, output) => {
    if (superHooks["tool.execute.before"]) {
      await superHooks["tool.execute.before"](input, output)
    }
    if (parallelHooks["tool.execute.before"]) {
      await parallelHooks["tool.execute.before"](input, output)
    }
  }

  // Merged tool.execute.after
  const mergedToolAfter = async (input, output) => {
    if (superHooks["tool.execute.after"]) {
      await superHooks["tool.execute.after"](input, output)
    }
    if (parallelHooks["tool.execute.after"]) {
      await parallelHooks["tool.execute.after"](input, output)
    }
  }

  // Merge custom tools (superpowers tools + omagents tools)
  const mergedTools = {
    ...(superHooks.tool || {}),
    ...(parallelHooks.tool || {}),
  }

  const plugin = {
    config: mergedConfig,

    "session.created": async () => {
      if (superHooks["session.created"]) await superHooks["session.created"]()
      await ensurePythonDependencies()
    },

    "shell.env": async (input, output) => {
      // Run superpowers shell.env if present
      if (superHooks["shell.env"]) {
        await superHooks["shell.env"](input, output)
      }
      // Then prepend our venv + skill scripts to PATH (deduped: the host may
      // invoke this hook twice when both plugin entry points are picked up)
      output.env = output.env || {}
      output.env.PATH = buildPathWithAgentTools(output.env.PATH)
    },

    // Merged hooks
    "tool.execute.before": mergedToolBefore,
    "tool.execute.after": mergedToolAfter,
    "experimental.chat.messages.transform": mergedMessagesTransform,
    "experimental.chat.system.transform": mergedSystemTransform,
    "experimental.session.compacting": async (_input, output) => {
      output.context = output.context || []
      if (
        output.context.some(
          (c) => typeof c === "string" && c.includes("OmAgents State Preservation")
        )
      )
        return
      output.context.push(COMPACTION_NOTE)
    },
    event: mergedEvent,

    // Custom tools
    tool: mergedTools,
  }
  // Non-enumerable lifecycle hook: the V1 host surface enumerates hook names,
  // while embedders and tests need an explicit way to close the shared service
  // connection instead of holding the event loop open.
  let disposal
  Object.defineProperty(plugin, "dispose", {
    enumerable: false,
    value: async () => {
      disposal ??= parallelHooks.dispose?.()
      return disposal
    },
  })
  return plugin
}

// ─── OpenCode V2 ─────────────────────────────────────────────────────────────
//
// V2 (opencode 2.x) loads the default export's { id, setup } descriptor and
// never calls the V1 plugin function. setup() registers everything through
// the V2 plugin context: skills/MCP/commands/tools via domain transforms,
// shell env via ctx.shell.hook("create.before"), prompt context via
// ctx.session.hook("context"/"compaction"/"generate"), and lifecycle via
// ctx.event.subscribe().

function collectSkillInfos() {
  const skills = []
  for (const definition of listSkillDefinitions({ host: "opencode-v2" })) {
    try {
      const rendered = renderSkillForHost(definition, "opencode-v2")
      skills.push({
        id: rendered.id,
        name: rendered.name,
        ...(rendered.description ? { description: rendered.description } : {}),
        path: rendered.path,
        content: rendered.body,
      })
    } catch (err) {
      warnIfDebug(`[omagents] failed to read skill "${definition.id}":`, err.message)
    }
  }
  return skills
}

// npx-based local MCP servers download their package on first run, which can
// exceed the host's default MCP startup timeout on a cold npx cache. Worse,
// a killed download never populates the cache, so every startup then fails
// identically. Give local servers a generous startup timeout (V2 shape).
const LOCAL_MCP_STARTUP_TIMEOUT_MS = 180_000

// Convert the V1-shaped built-in MCP definitions ({ type, command|url,
// enabled, ... }) to the V2 Mcp.ServerConfig shape (no `enabled` field, and
// no `protocol` pin either: the Search Proxy negotiates the initialize
// protocol revision itself, so every server keeps automatic host
// negotiation).
function toV2McpConfig(def) {
  const { enabled, ...rest } = def
  if (def.type === "local" && !rest.timeout) {
    rest.timeout = { startup: LOCAL_MCP_STARTUP_TIMEOUT_MS }
  }
  return rest
}

// ─── Self-repo dedup guard ───────────────────────────────────────────────────
//
// When OpenCode runs inside the OmAgents source repo itself, the repo's own
// `.opencode/plugins/*.js` are auto-discovered as project plugins in addition
// to any globally-installed `@omagents/omagents` from the user's config. Both
// would register the same skills/MCPs/tools/hooks twice. The installed package
// detects this situation and yields, so the local checkout is the single
// active copy — which is also what a developer editing the working tree wants.

// True when this module is the published package (loaded from node_modules)
// rather than a source checkout.
const IS_INSTALLED_PACKAGE = (() => {
  const segments = __dirname.split(path.sep)
  for (let i = 0; i + 2 < segments.length; i++) {
    if (
      segments[i] === "node_modules" &&
      segments[i + 1] === "@omagents" &&
      segments[i + 2] === "omagents"
    ) {
      return true
    }
  }
  return false
})()

// True when `dir` is (or is inside) the OmAgents source repo, meaning its
// project-local `.opencode/plugins/index.js` will also be loaded by the host.
function isInsideOmagentsSourceRepo(dir) {
  let current = dir
  for (let depth = 0; depth < 10 && current; depth++) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(current, "package.json"), "utf8"))
      if (
        pkg.name === "@omagents/omagents" &&
        fs.existsSync(path.join(current, ".opencode", "plugins", "index.js")) &&
        path.resolve(current) !== path.resolve(OMAGENTS_DIR)
      ) {
        return true
      }
    } catch {
      // no readable package.json at this level — keep walking up
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return false
}

// The installed package yields when running inside the OmAgents source repo.
// All entry points funnel through here before registering anything.
function shouldYieldToLocalCheckout(projectDir) {
  return IS_INSTALLED_PACKAGE && !!projectDir && isInsideOmagentsSourceRepo(projectDir)
}

async function setupV2(ctx) {
  // V1 hosts may also invoke default.setup with a V1-shaped context (observed
  // on opencode 1.18.x). Detect it and return quietly — V1 is served entirely
  // by the server() entry point.
  if (
    !ctx ||
    typeof ctx.session?.hook !== "function" ||
    typeof ctx.skill?.transform !== "function" ||
    typeof ctx.tool?.transform !== "function"
  ) {
    return
  }

  // Inside the OmAgents source repo the published package yields to the
  // auto-discovered local checkout (see "Self-repo dedup guard" above).
  if (shouldYieldToLocalCheckout(ctx.location?.project?.directory || ctx.location?.directory)) {
    return
  }

  // Reuse only upstream's native tool mapping. Core owns skill registration,
  // and the compact guided bootstrap below replaces upstream setup entirely.
  const sp = await loadSuperpowers()
  const routingBootstrap = buildSkillRoutingBootstrap(sp?.v2Mapping)
  const isChildSession = createChildSessionDetector(
    typeof ctx.session.get === "function"
      ? (sessionID) => ctx.session.get({ sessionID })
      : undefined
  )

  // Register all bundled skills as native V2 skills through Core rendering.
  // Evidence counts only the skills the host actually exposed.
  let exposedSkillCount
  try {
    const skills = collectSkillInfos()
    let exposed = 0
    if (skills.length > 0) {
      await ctx.skill.transform((editor) => {
        for (const skill of skills) {
          // editor.add() decodes against the host Skill.Info schema and throws
          // on mismatch; contain per skill so one bad payload skips that skill
          // instead of disabling the whole plugin.
          try {
            editor.add(skill)
            exposed += 1
          } catch (err) {
            console.error(`[omagents] skill "${skill.id}" rejected by host, skipping:`, err)
          }
        }
      })
    }
    exposedSkillCount = exposed
  } catch (err) {
    // An aggregate transform failure proves nothing about the final catalog.
    exposedSkillCount = undefined
    console.error("[omagents] v2 skill registration failed:", err)
  }

  // Register built-in MCP servers (user config takes precedence). Evidence
  // stays unknown after an aggregate transform failure: a partial or empty list
  // would falsely claim the final server set.
  let registeredMcpNames
  try {
    const names = []
    await ctx.mcp.transform((editor) => {
      for (const [name, def] of Object.entries(BUILTIN_MCPS)) {
        try {
          if (!editor.get(name)) {
            editor.set(name, toV2McpConfig(def))
            names.push(name)
          }
        } catch (err) {
          console.error(`[omagents] MCP server "${name}" rejected by host, skipping:`, err)
        }
      }
    })
    registeredMcpNames = names
  } catch (err) {
    registeredMcpNames = undefined
    console.error("[omagents] v2 MCP registration failed:", err)
  }

  // PATH injection for the agent venv + skill helper scripts
  try {
    await ctx.shell.hook("create.before", (event) => {
      try {
        event.env = event.env || {}
        event.env.PATH = buildPathWithAgentTools(event.env.PATH)
      } catch (err) {
        warnIfDebug("[omagents] v2 shell hook failed:", err.message)
      }
    })
  } catch (err) {
    console.error("[omagents] v2 shell hook registration failed:", err)
  }

  // Keep one stable compact bootstrap across primary, compaction, and generate
  // requests. The parallel context hook runs later and puts its Board part first.
  const injectRoutingBootstrap = async (event) => {
    try {
      if (!Array.isArray(event.messages) || event.messages.length === 0) return
      const firstUser = event.messages.find((message) => message.role === "user")
      if (firstUser && (!firstUser.content || firstUser.content.length === 0)) return
      if (hasSkillRoutingBootstrap(firstUser?.content)) return
      if (await isChildSession(event.sessionID)) return

      if (firstUser) {
        firstUser.content.unshift({ type: "text", text: routingBootstrap })
      } else {
        // Native compaction can leave only an opaque checkpoint; preserve it.
        event.messages.push({
          role: "user",
          content: [{ type: "text", text: routingBootstrap }],
        })
      }
    } catch (err) {
      warnIfDebug("[omagents] v2 guided routing hook failed:", err.message)
    }
  }
  for (const hookName of ["context", "compaction", "generate"]) {
    try {
      await ctx.session.hook(hookName, injectRoutingBootstrap)
    } catch (err) {
      console.error(`[omagents] v2 session hook registration failed (${hookName}):`, err)
    }
  }

  // State-preservation note on compaction requests
  try {
    await ctx.session.hook("compaction", (event) => {
      try {
        event.system = event.system || []
        if (
          event.system.some(
            (p) => p && typeof p.text === "string" && p.text.includes("OmAgents State Preservation")
          )
        )
          return
        event.system.push({ type: "text", text: COMPACTION_NOTE })
      } catch (err) {
        warnIfDebug("[omagents] v2 compaction hook failed:", err.message)
      }
    })
  } catch (err) {
    console.error("[omagents] v2 compaction hook registration failed:", err)
  }

  // Parallel execution engine (tools, hooks, /ps command, event subscription)
  let cleanupParallel
  try {
    // Request-manifest evidence: the resident contract and the catalog this
    // process registered. The sink is read from the host injection namespace so
    // production keeps the pinned single-argument parallel setup call.
    setRequestEvidence(ctx, {
      contractMarker: SKILL_ROUTING_BOOTSTRAP_MARKER,
      stateNote: COMPACTION_NOTE,
      skills: exposedSkillCount === undefined ? undefined : { count: exposedSkillCount },
      mcp: registeredMcpNames === undefined ? undefined : { servers: registeredMcpNames },
    })
    cleanupParallel = await setupParallelV2(ctx)
  } catch (err) {
    console.error("[omagents] v2 parallel engine registration failed:", err)
  }

  // Core LSP engine behind the native `lsp` tool. It registers only when a real
  // server was resolved, starts nothing at setup, and is disposed with the
  // plugin; a context without a server gets no tool and no process.
  let cleanupLsp
  try {
    cleanupLsp = await setupOpenCodeLsp(ctx)
  } catch (err) {
    console.error("[omagents] v2 LSP registration failed:", err)
  }

  // Provision the Python venv in the background (never blocks plugin load)
  void ensurePythonDependencies(ctx.omagents?.ensureBaseEnvironment)

  return async () => {
    try {
      await cleanupParallel?.()
    } catch {
      // best-effort
    }
    try {
      await cleanupLsp?.()
    } catch {
      // best-effort
    }
  }
}

/**
 * Dual V1/V2 entry point.
 *
 * - V2 (opencode 2.x) reads `id` + `setup`.
 * - V1 (opencode 1.18.29+) calls `server()`.
 * - Older V1 releases scan named exports and call `OmagentsPlugin`.
 */
export default {
  id: "omagents",
  server: OmagentsPlugin,
  setup: setupV2,
}
