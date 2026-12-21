import fs from "node:fs"
import path from "node:path"

import { AGENT_VENV, AGENT_VENV_BIN, getVenvPython } from "../../hooks/python-env.js"
import { getHostManifest } from "../hosts/host-manifest.js"
import { HOST_TOOL_HOSTS } from "../hosts/tool-policy.js"
import { applySkillDescriptionOverride } from "./description-overrides.js"

export const SKILL_HOSTS = HOST_TOOL_HOSTS

export const SUPERPOWERS_DOCS_PATH_PREFERENCE =
  "User documentation-path preference for every Superpowers skill: replace every `docs/superpowers` path prefix with `docs`, preserving all following directories (for example, `docs/specs/` and `docs/plans/`). Apply this rule to every current or future subdirectory. When the project already contains a legacy `docs/superpowers` tree, treat it as read-only history: new documents always go under the flattened `docs/` paths, and existing documents are never migrated or moved."

// Appended to every rendered Superpowers skill so the hosts that consume
// rendered content (OpenCode V2, Codex, DSH) carry the same documentation-path
// rule the OpenCode V1 adapter states through its system prompt. The note
// deliberately avoids the legacy root literal so rendered skills keep passing
// the no-residual-root sweep: a project with a pre-flattening tree must not
// lure the model into writing new documents into it.
const SUPERPOWERS_DOCS_PATH_NOTE =
  "\n\n---\n\n**Documentation path preference:** new design and plan documents always go under `docs/` (for example `docs/specs/` and `docs/plans/`). If the project already contains a legacy Superpowers documentation tree, treat it as read-only history: never write new documents into it, and never migrate, move, or delete existing documents."

const SUPERPOWERS_DOCS_ROOT = /(?<![\w-])docs\/superpowers(?![\w-])/g

const CORE_ROOT = path.resolve(import.meta.dirname, "..", "..")
const USING_SUPERPOWERS_OVERRIDE = path.join(
  CORE_ROOT,
  "skill-overrides",
  "using-superpowers",
  "SKILL.md"
)

// Literal rewrites are manifest data. Delegation prose references the same
// policy declaration there, so a host rewording cannot drift from its call form.
const TOOL_MAPPINGS = Object.fromEntries(
  SKILL_HOSTS.map((host) => [host, getHostManifest(host).skillMapping])
)

const SORTED_TOOL_NAMES = Object.fromEntries(
  SKILL_HOSTS.map((host) => [
    host,
    Object.keys(TOOL_MAPPINGS[host]).sort((a, b) => b.length - a.length),
  ])
)

function assertSkillHost(host) {
  if (!SKILL_HOSTS.includes(host)) {
    throw new RangeError(`Unsupported skill host: ${host}. Expected one of ${SKILL_HOSTS.join(", ")}`)
  }
}

export function selectSkillPath(directory, host) {
  assertSkillHost(host)
  const hostOverridePath = path.join(directory, `SKILL.${host}.md`)
  if (fs.existsSync(hostOverridePath)) return hostOverridePath
  if (path.basename(directory) === "using-superpowers" && fs.existsSync(USING_SUPERPOWERS_OVERRIDE)) {
    return USING_SUPERPOWERS_OVERRIDE
  }
  return path.join(directory, "SKILL.md")
}

/** Parse the small YAML frontmatter surface used by bundled skills. */
export function parseSkillFrontmatter(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) return { frontmatter: {}, body: raw }

  const frontmatter = {}
  let lastKey = null
  for (const rawLine of match[1].split("\n")) {
    const line = rawLine.replace(/\r$/, "")
    const colonIdx = line.indexOf(":")
    if (colonIdx > 0 && !/^\s/.test(line)) {
      const key = line.slice(0, colonIdx).trim()
      const value = line.slice(colonIdx + 1).trim()
      frontmatter[key] = /^(>[+-]?|\|[+-]?)$/.test(value) ? "" : value
      lastKey = key
    } else if (lastKey !== null && line.trim() !== "") {
      frontmatter[lastKey] = `${frontmatter[lastKey]} ${line.trim()}`.trim()
    }
  }

  for (const key of Object.keys(frontmatter)) {
    frontmatter[key] = frontmatter[key].replace(/^(["'])([\s\S]*)\1$/, "$2")
  }

  return { frontmatter, body: match[2] }
}

/**
 * The literal rewrites applied to skill text for one host: tool naming plus the
 * delegation prose Core owns. Exposed so parity tests can prove no key is stale.
 */
export function hostToolMapping(host, { registry } = {}) {
  if (registry !== undefined) return getHostManifest(host, { registry }).skillMapping
  assertSkillHost(host)
  return TOOL_MAPPINGS[host]
}

function applyToolMapping(content, host) {
  let rendered = content
  const mapping = TOOL_MAPPINGS[host]
  for (const toolName of SORTED_TOOL_NAMES[host]) {
    rendered = rendered.replaceAll(toolName, mapping[toolName])
  }
  return rendered
}

/**
 * Resolve packaged skill resources without assuming a cwd, PATH injection, or a
 * source checkout. Every rendered host consumes the same absolute Core, Python,
 * and packaged-file paths. Model-tool mappings stay separate from CLI commands.
 */
const PACKAGED_SCRIPT_PATH =
  String.raw`(?:\.\.\/[a-z0-9-]+\/scripts\/|(?:\.\/)?scripts\/)[a-z0-9_.-]+`
const PACKAGED_SCRIPT_TOKEN = `(["']?)(${PACKAGED_SCRIPT_PATH})\\1`
const BARE_PACKAGED_SCRIPT = new RegExp(
  `(?<![\\w/.-])(?<!\\\\)${PACKAGED_SCRIPT_TOKEN}`,
  "g"
)
const INTERPRETER_PACKAGED_SCRIPT = new RegExp(
  `\\b(bash|node|python3?) +(["']?)(${PACKAGED_SCRIPT_PATH})\\2`,
  "g"
)
const COMMAND_PREFIX = String.raw`^\s*(?:&\s+)?`
const INTERPRETER_COMMAND_START = new RegExp(
  `${COMMAND_PREFIX}(?:<python>|bash|node|python3?)\\s+`,
  "i"
)
const STANDALONE_COMMAND_START = new RegExp(
  `${COMMAND_PREFIX}${PACKAGED_SCRIPT_TOKEN}(?=\\s|$)`,
  "i"
)
const SHELL_FENCE_LANGUAGES = new Set([
  "bash",
  "console",
  "ksh",
  "powershell",
  "ps1",
  "pwsh",
  "sh",
  "shell",
  "shell-session",
  "zsh",
])
const POSIX_SAFE_PATH = /^[A-Za-z0-9_@%+=:,./-]+$/
const WINDOWS_SAFE_PATH = /^[A-Za-z0-9_@+=:./\\-]+$/

/** Quote a literal path for POSIX shells or, on Windows, Windows PowerShell. */
export function quoteShellPath(value, platform = process.platform) {
  const text = String(value)
  const safe = platform === "win32" ? WINDOWS_SAFE_PATH : POSIX_SAFE_PATH
  if (safe.test(text)) return text
  if (platform === "win32") return `'${text.replaceAll("'", "''")}'`
  return `'${text.replaceAll("'", "'\\''")}'`
}

function resolveScriptToken(token, relative, skillDirectory) {
  const absolute = path.resolve(skillDirectory, relative)
  return fs.existsSync(absolute) ? quoteShellPath(absolute) : token
}

function rewritePackagedCommandText(text, skillDirectory) {
  const python = getVenvPython(AGENT_VENV)
  const invoked = text.replace(
    INTERPRETER_PACKAGED_SCRIPT,
    (command, interpreter, oldQuote, relative) => {
      const absolute = path.resolve(skillDirectory, relative)
      if (!fs.existsSync(absolute)) return command
      const commandPython = interpreter.startsWith("python") ? python : interpreter
      return `${quoteShellPath(commandPython)} ${quoteShellPath(absolute)}`
    }
  )
  return invoked.replace(BARE_PACKAGED_SCRIPT, (token, oldQuote, relative) =>
    resolveScriptToken(token, relative, skillDirectory)
  )
}

function isNegatedInlineCommand(prefix) {
  const clause = prefix.match(/[^.!?;\r\n]*$/)[0]
  return /\b(?:do\s+not|don't|never|avoid)\b[^`]*\b(?:run|invoke|execute)\b[^`]*$/i.test(
    clause
  )
}

function isInlinePackagedCommand(command, prefix) {
  if (isNegatedInlineCommand(prefix)) return false
  if (INTERPRETER_COMMAND_START.test(command)) return true
  const standalone = command.match(STANDALONE_COMMAND_START)
  // A bare inline path without arguments is ordinarily a file reference. A
  // complete command line is handled separately and needs no arguments.
  return standalone !== null && standalone[0].length < command.length
}

/** Resolve only parsed command tokens that name existing packaged files. */
function resolvePackagedScriptCommands(content, skillDirectory) {
  let fence = null
  return content
    .split("\n")
    .map((line) => {
      const delimiter = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/)
      if (fence !== null) {
        if (
          delimiter &&
          delimiter[1][0] === fence.character &&
          delimiter[1].length >= fence.length &&
          delimiter[2].trim() === ""
        ) {
          fence = null
          return line
        }
        return fence.executable ? rewritePackagedCommandText(line, skillDirectory) : line
      }
      if (delimiter) {
        const language = delimiter[2].trim().split(/\s+/, 1)[0].toLowerCase()
        fence = {
          character: delimiter[1][0],
          length: delimiter[1].length,
          executable: SHELL_FENCE_LANGUAGES.has(language),
        }
        return line
      }
      if (
        INTERPRETER_COMMAND_START.test(line) ||
        STANDALONE_COMMAND_START.test(line)
      ) {
        return rewritePackagedCommandText(line, skillDirectory)
      }
      return line.replace(/`([^`\r\n]+)`/g, (span, command, offset, completeLine) => {
        if (!isInlinePackagedCommand(command, completeLine.slice(0, offset))) return span
        return `\`${rewritePackagedCommandText(command, skillDirectory)}\``
      })
    })
    .join("\n")
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Replace a complete placeholder path, including any suffix and old quotes. */
function replacePathPlaceholder(content, placeholder, absolute) {
  const suffix = String.raw`((?:[\\/][A-Za-z0-9_.<>-]+)*[\\/]?)`
  const pattern = new RegExp(`(["']?)${escapeRegex(placeholder)}${suffix}\\1`, "g")
  return content.replace(pattern, (match, oldQuote, relativeSuffix) => {
    const platformSuffix = relativeSuffix.replace(/[\\/]/g, path.sep)
    const complete = platformSuffix
      ? path.normalize(`${absolute}${platformSuffix}`)
      : absolute
    const quoted = quoteShellPath(complete)
    if (oldQuote && quoted === complete) return `${oldQuote}${complete}${oldQuote}`
    return quoted
  })
}

function applyPackagedResourceMapping(content, definition, skillPath) {
  const python = getVenvPython(AGENT_VENV)
  const skillDirectory = path.dirname(skillPath)
  const coreRoot =
    definition.source === "omagents"
      ? path.resolve(definition.directory, "..", "..")
      : CORE_ROOT
  const coreSkills = path.join(coreRoot, "skills")
  const loopEngine = path.join(coreSkills, "_shared", "scripts", "loop_engine.py")
  const deepResearch = path.join(coreSkills, "deep-research", "scripts", "deep_research.py")
  const preResearch = path.join(coreSkills, "deep-research", "scripts", "pre_research.py")
  let rendered = content

  rendered = rendered.replaceAll(
    "node ./render-graphs.js",
    `node ${quoteShellPath(path.join(skillDirectory, "render-graphs.js"))}`
  )
  rendered = resolvePackagedScriptCommands(rendered, skillDirectory)

  rendered = rendered
    .replace(
      /(?<![\w/\\])packages\/core\/skills\/deep-research\/scripts\/[a-z0-9_.-]+/g,
      (relative) =>
        quoteShellPath(path.join(path.dirname(deepResearch), path.basename(relative)))
    )
    .replace(
      /(?<![\w/\\])packages\/core\/skills\/_shared\/scripts\/loop_engine\.py/g,
      quoteShellPath(loopEngine)
    )

  for (const [name, absolute] of [
    ["loop_engine.py", loopEngine],
    ["deep_research.py", deepResearch],
    ["pre_research.py", preResearch],
  ]) {
    const bareInvocation = new RegExp(`(?<![\\w/\\\\.-])${name.replace(".", "\\.")}(?=\\s)`, "g")
    rendered = rendered.replace(
      bareInvocation,
      `${quoteShellPath(python)} ${quoteShellPath(absolute)}`
    )
  }

  if (definition.name === "markitdown-converter") {
    const executable = path.join(
      AGENT_VENV_BIN,
      process.platform === "win32" ? "markitdown.exe" : "markitdown"
    )
    rendered = rendered
      .replace(/^[ \t]*markitdown\s+/gm, `${quoteShellPath(executable)} `)
      .replaceAll("| markitdown ", `| ${quoteShellPath(executable)} `)
  }

  for (const [placeholder, absolute] of [
    ["<omagents-core>", coreRoot],
    ["<skill-dir>", skillDirectory],
    ["<python>", python],
    ["<base-venv>", AGENT_VENV],
  ]) {
    rendered = replacePathPlaceholder(rendered, placeholder, absolute)
  }
  return rendered
}

/**
 * Render one discovered skill for an explicit host. A SKILL.<host>.md file is
 * a complete replacement for SKILL.md, not a patch. `content` retains the full
 * Markdown document; `body` is provided for hosts that require no frontmatter.
 */
export function renderSkillForHost(definition, host) {
  assertSkillHost(host)
  if (!definition || typeof definition.directory !== "string") {
    throw new TypeError("A skill definition with a directory is required")
  }

  const skillPath = selectSkillPath(definition.directory, host)
  const effectiveDocument = applySkillDescriptionOverride(
    fs.readFileSync(skillPath, "utf8"),
    definition
  )
  let content = applyToolMapping(effectiveDocument, host)
  if (definition.source === "superpowers") {
    content = content.replace(SUPERPOWERS_DOCS_ROOT, "docs") + SUPERPOWERS_DOCS_PATH_NOTE
  }
  // OpenCode V1 reads the selected override directory directly. Every host that
  // consumes Core-rendered content receives the same absolute resource mapping.
  if (host !== "opencode-v1") {
    content = applyPackagedResourceMapping(content, definition, skillPath)
  }
  const { frontmatter, body } = parseSkillFrontmatter(content)

  return {
    ...definition,
    name: frontmatter.name || definition.name,
    description: frontmatter.description || definition.description,
    host,
    path: skillPath,
    content,
    body,
    frontmatter,
  }
}
