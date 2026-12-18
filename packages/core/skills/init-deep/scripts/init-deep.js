#!/usr/bin/env node

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const MANIFEST_PATH = ".omagents/init-deep/manifest.json"
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 120_000
const HASH_PATTERN = /^[a-f0-9]{64}$/

class InputError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function hashBytes(value) {
  return createHash("sha256").update(value).digest("hex")
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate)
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function assertAbsolutePathSafety(value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new InputError("invalid-path", "path must be a non-empty string without NUL bytes")
  }
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) {
    throw new InputError("invalid-path", `absolute paths are not allowed: ${value}`)
  }
}

function pathParts(value) {
  return value.replaceAll("\\", "/").split("/")
}

function resolveManifestPath(root, value) {
  assertAbsolutePathSafety(value)
  if (pathParts(value).includes("..")) {
    throw new InputError("invalid-path", `parent traversal is not allowed: ${value}`)
  }
  const candidate = path.resolve(root, ...pathParts(value))
  if (!isInside(root, candidate)) {
    throw new InputError("invalid-path", `path escapes the project root: ${value}`)
  }
  return candidate
}

function resolveLinkPath(root, baseDirectory, value) {
  assertAbsolutePathSafety(value)
  const candidate = path.resolve(baseDirectory, ...pathParts(value))
  if (!isInside(root, candidate)) {
    throw new InputError("invalid-path", `link escapes the project root: ${value}`)
  }
  return candidate
}

function assertRealPathInside(rootReal, candidate, displayPath) {
  const real = fs.realpathSync(candidate)
  if (!isInside(rootReal, real)) {
    throw new InputError("invalid-path", `resolved path escapes the project root: ${displayPath}`)
  }
  return real
}

function relativeName(root, candidate) {
  const relative = path.relative(root, candidate)
  return relative === "" ? "." : relative.split(path.sep).join("/")
}

function listingDigest(root, directory) {
  const serialized = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.name !== "AGENTS.md" &&
        entry.name !== ".git" &&
        !(directory === root && entry.name === ".omagents")
    )
    .map((entry) => ({
      name: entry.name,
      type: entry.isDirectory()
        ? "directory"
        : entry.isFile()
          ? "file"
          : entry.isSymbolicLink()
            ? "symlink"
            : "other",
    }))
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    .map((entry) => `${entry.type}:${entry.name}\n`)
    .join("")
  return hashBytes(serialized)
}

export function fingerprintPath(projectRoot, relativePath, requestedKind) {
  const root = path.resolve(projectRoot)
  const rootReal = fs.realpathSync(root)
  const candidate = resolveManifestPath(root, relativePath)
  const real = assertRealPathInside(rootReal, candidate, relativePath)
  const stat = fs.statSync(real)
  const actualKind = stat.isFile() ? "file" : stat.isDirectory() ? "listing" : null
  if (!actualKind) {
    throw new InputError("invalid-path", `source is neither a regular file nor a directory: ${relativePath}`)
  }
  const kind = requestedKind ?? actualKind
  if (kind !== "file" && kind !== "listing") {
    throw new InputError("invalid-manifest", `unknown fingerprint kind: ${kind}`)
  }
  if (kind !== actualKind) {
    throw new InputError("invalid-manifest", `${relativePath} is ${actualKind}, not ${kind}`)
  }
  return {
    path: relativeName(root, candidate),
    kind,
    sha256: kind === "file" ? hashBytes(fs.readFileSync(real)) : listingDigest(rootReal, real),
  }
}

const MARKDOWN_ESCAPABLE = new Set([..."!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"])

function isEscaped(value, index) {
  let backslashes = 0
  for (let cursor = index - 1; cursor >= 0 && value[cursor] === "\\"; cursor -= 1) backslashes += 1
  return backslashes % 2 === 1
}

function unescapeMarkdown(value) {
  let result = ""
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === "\\" && MARKDOWN_ESCAPABLE.has(value[index + 1])) {
      index += 1
      result += value[index]
    } else {
      result += value[index]
    }
  }
  return result
}

function normalizedReferenceLabel(value) {
  return unescapeMarkdown(value).trim().replace(/\s+/g, " ").toLowerCase()
}

function maskMarkdownCode(content) {
  // Replace code with spaces, never delete it: reference ranges and diagnostic
  // slices continue to use the original string's offsets and line starts.
  const masked = content.split("")
  const maskRange = (start, end) => {
    for (let index = start; index < end; index += 1) {
      if (masked[index] !== "\n" && masked[index] !== "\r") masked[index] = " "
    }
  }

  let fence = null
  let lineStart = 0
  while (lineStart < content.length) {
    const newline = content.indexOf("\n", lineStart)
    const lineEnd = newline === -1 ? content.length : newline
    const line = content.slice(lineStart, lineEnd)
    if (fence) {
      const closing = /^ {0,3}(`+|~+)[ \t]*\r?$/.exec(line)
      maskRange(lineStart, lineEnd)
      if (closing && closing[1][0] === fence.character && closing[1].length >= fence.length) fence = null
    } else {
      const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (opening && !(opening[1][0] === "`" && opening[2].includes("`"))) {
        fence = { character: opening[1][0], length: opening[1].length }
        maskRange(lineStart, lineEnd)
      } else if (/^(?: {4}|\t)/.test(line)) {
        maskRange(lineStart, lineEnd)
      }
    }
    lineStart = newline === -1 ? content.length : lineEnd + 1
  }

  for (let index = 0; index < content.length; ) {
    if (masked[index] !== "`" || isEscaped(content, index)) {
      index += 1
      continue
    }
    let openingEnd = index + 1
    while (masked[openingEnd] === "`") openingEnd += 1
    const delimiterLength = openingEnd - index
    let closingStart = -1
    let closingEnd = -1
    for (let cursor = openingEnd; cursor < content.length; ) {
      if (masked[cursor] !== "`") {
        cursor += 1
        continue
      }
      let runEnd = cursor + 1
      while (masked[runEnd] === "`") runEnd += 1
      if (runEnd - cursor === delimiterLength) {
        closingStart = cursor
        closingEnd = runEnd
        break
      }
      cursor = runEnd
    }
    if (closingStart === -1) {
      index = openingEnd
    } else {
      maskRange(index, closingEnd)
      index = closingEnd
    }
  }
  return masked.join("")
}

function closingDelimiter(value, start, opening, closing) {
  let depth = 0
  for (let index = start; index < value.length; index += 1) {
    if (isEscaped(value, index)) continue
    if (value[index] === opening) depth += 1
    if (value[index] === closing) {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

function localLinkTarget(rawTarget) {
  const trimmed = rawTarget.trim()
  if (!trimmed || trimmed.startsWith("#")) return null
  let target
  if (trimmed.startsWith("<")) {
    let end = -1
    for (let index = 1; index < trimmed.length; index += 1) {
      if (trimmed[index] === ">" && !isEscaped(trimmed, index)) {
        end = index
        break
      }
    }
    if (end === -1) throw new InputError("invalid-link", `unclosed angle-bracket link destination: ${trimmed}`)
    target = trimmed.slice(1, end)
  } else {
    let end = 0
    let parentheses = 0
    for (; end < trimmed.length; end += 1) {
      const character = trimmed[end]
      if (isEscaped(trimmed, end)) continue
      if (/\s/.test(character) && parentheses === 0) break
      if (character === "(") parentheses += 1
      if (character === ")" && parentheses > 0) parentheses -= 1
    }
    target = trimmed.slice(0, end)
  }
  target = unescapeMarkdown(target)
  if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) return null
  target = target.split("#")[0].split("?")[0]
  if (!target) return null
  try {
    return decodeURIComponent(target)
  } catch {
    throw new InputError("invalid-link", `invalid percent-encoding in link: ${target}`)
  }
}

function validateLocalLink(root, rootReal, generated, rawTarget, issues) {
  const baseDirectory = path.dirname(generated.absolutePath)
  let target
  try {
    target = localLinkTarget(rawTarget)
    if (!target) return
    const linkedPath = resolveLinkPath(root, baseDirectory, target)
    const display = `${generated.relativePath} -> ${target}`
    const real = assertRealPathInside(rootReal, linkedPath, display)
    if (!fs.existsSync(real)) {
      issues.push({
        code: "missing-link",
        path: generated.relativePath,
        target,
        message: `linked path does not exist: ${target}`,
      })
    }
  } catch (error) {
    if (error.code === "ENOENT") {
      issues.push({
        code: "missing-link",
        path: generated.relativePath,
        target: target ?? rawTarget,
        message: `linked path does not exist: ${target ?? rawTarget}`,
      })
    } else {
      issues.push({
        code: error.code ?? "invalid-link",
        path: generated.relativePath,
        target: target ?? rawTarget,
        message: error.message,
      })
    }
  }
}

function collectReferenceDefinitions(root, rootReal, generated, content, issues) {
  const definitions = new Set()
  const skippedRanges = new Map()
  let lineStart = 0
  for (const line of content.split("\n")) {
    const indent = line.match(/^ {0,3}/)[0].length
    if (line[indent] === "[") {
      const close = closingDelimiter(line, indent, "[", "]")
      if (close !== -1 && line[close + 1] === ":") {
        const label = line.slice(indent + 1, close)
        const normalized = normalizedReferenceLabel(label)
        const rawTarget = line.slice(close + 2).trim()
        skippedRanges.set(lineStart + indent, lineStart + line.length)
        if (!normalized || !rawTarget || normalized.startsWith("^")) {
          issues.push({
            code: "invalid-link",
            path: generated.relativePath,
            target: line.trim(),
            message: "unsupported or malformed local reference definition",
          })
        } else {
          definitions.add(normalized)
          validateLocalLink(root, rootReal, generated, rawTarget, issues)
        }
      }
    }
    lineStart += line.length + 1
  }
  return { definitions, skippedRanges }
}

function checkMarkdownLinks(root, rootReal, generated, content, issues) {
  const scannable = maskMarkdownCode(content)
  const { definitions, skippedRanges } = collectReferenceDefinitions(root, rootReal, generated, scannable, issues)
  for (let index = 0; index < scannable.length; ) {
    if (skippedRanges.has(index)) {
      index = skippedRanges.get(index) + 1
      continue
    }
    if (scannable[index] !== "[" || isEscaped(scannable, index)) {
      index += 1
      continue
    }
    const close = closingDelimiter(scannable, index, "[", "]")
    if (close === -1) {
      index += 1
      continue
    }
    const label = scannable.slice(index + 1, close)
    if (scannable[close + 1] === "(") {
      const end = closingDelimiter(scannable, close + 1, "(", ")")
      if (end === -1) {
        issues.push({
          code: "invalid-link",
          path: generated.relativePath,
          target: content.slice(index),
          message: "unclosed inline link destination",
        })
        break
      }
      validateLocalLink(root, rootReal, generated, content.slice(close + 2, end), issues)
      index = end + 1
      continue
    }
    if (scannable[close + 1] === "[") {
      const referenceEnd = closingDelimiter(scannable, close + 1, "[", "]")
      if (referenceEnd === -1) {
        issues.push({
          code: "invalid-link",
          path: generated.relativePath,
          target: content.slice(index),
          message: "unclosed reference-style link",
        })
        break
      }
      const referenceLabel = scannable.slice(close + 2, referenceEnd) || label
      if (!definitions.has(normalizedReferenceLabel(referenceLabel))) {
        issues.push({
          code: "invalid-link",
          path: generated.relativePath,
          target: content.slice(index, referenceEnd + 1),
          message: `undefined reference label: ${referenceLabel}`,
        })
      }
      index = referenceEnd + 1
      continue
    }
    // A shortcut reference uses the bracket label itself. Its definition target
    // was already validated above; ordinary bracketed text needs no definition.
    index = close + 1
  }
}

function inheritedDirectories(directory) {
  if (directory === ".") return ["."]
  const parts = directory.split("/")
  return [".", ...parts.map((_, index) => parts.slice(0, index + 1).join("/"))]
}

const CONTEXT_SCAN_IGNORED_DIRECTORIES = new Set([".git", ".omagents", "node_modules"])

function discoverContextFiles(root, issues) {
  const discovered = []
  function visit(absoluteDirectory, relativeDirectory) {
    let entries
    try {
      entries = fs.readdirSync(absoluteDirectory, { withFileTypes: true })
    } catch (error) {
      issues.push({
        code: "context-read",
        path: relativeDirectory,
        message: `cannot discover inherited context: ${error.message}`,
      })
      return
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      const relativePath = relativeDirectory === "." ? entry.name : `${relativeDirectory}/${entry.name}`
      if (entry.name === "AGENTS.md") {
        discovered.push({ relativePath, directory: relativeDirectory })
      } else if (entry.isDirectory() && !CONTEXT_SCAN_IGNORED_DIRECTORIES.has(entry.name)) {
        visit(path.join(absoluteDirectory, entry.name), relativePath)
      }
    }
  }
  visit(root, ".")
  return discovered
}

function collectContexts(root, rootReal, generatedFiles, issues) {
  const candidates = [...generatedFiles]
  const seen = new Set(generatedFiles.map((entry) => entry.relativePath))
  for (const discovered of discoverContextFiles(root, issues)) {
    if (!seen.has(discovered.relativePath)) {
      candidates.push(discovered)
      seen.add(discovered.relativePath)
    }
  }
  const leaves = candidates.filter(
    (candidate) =>
      !candidates.some(
        (other) =>
          other !== candidate &&
          candidate.directory !== other.directory &&
          (candidate.directory === "." || other.directory.startsWith(`${candidate.directory}/`))
      )
  )
  const contexts = []
  for (const leaf of leaves) {
    const files = []
    let bytes = 0
    let readable = true
    for (const directory of inheritedDirectories(leaf.directory)) {
      const relativePath = directory === "." ? "AGENTS.md" : `${directory}/AGENTS.md`
      const absolutePath = path.join(root, ...relativePath.split("/"))
      if (!fs.existsSync(absolutePath)) continue
      try {
        const real = assertRealPathInside(rootReal, absolutePath, relativePath)
        const stat = fs.statSync(real)
        if (!stat.isFile()) throw new Error("not a regular file")
        const content = fs.readFileSync(real)
        files.push(relativePath)
        bytes += content.byteLength
      } catch (error) {
        readable = false
        issues.push({
          code: "context-read",
          path: relativePath,
          message: `cannot include inherited context in budget: ${error.message}`,
        })
      }
    }
    contexts.push({ directory: leaf.directory, files, bytes, readable })
  }
  contexts.sort(
    (left, right) =>
      left.bytes - right.bytes || (left.directory < right.directory ? -1 : left.directory > right.directory ? 1 : 0)
  )
  return contexts
}

function validateCommand(root, rootReal, command, index, issues) {
  const label = `validationCommands[${index}]`
  if (!command || typeof command !== "object" || Array.isArray(command)) {
    issues.push({ code: "invalid-manifest", path: label, message: "command must be an object" })
    return null
  }
  let cwd
  try {
    cwd = resolveManifestPath(root, command.cwd ?? ".")
    const real = assertRealPathInside(rootReal, cwd, command.cwd ?? ".")
    if (!fs.statSync(real).isDirectory()) throw new Error("cwd is not a directory")
    cwd = real
  } catch (error) {
    issues.push({
      code: error.code ?? "invalid-path",
      path: label,
      message: error.message,
    })
    return null
  }
  if (
    !Array.isArray(command.argv) ||
    command.argv.length === 0 ||
    command.argv.some((argument) => typeof argument !== "string" || argument.length === 0 || argument.includes("\0"))
  ) {
    issues.push({
      code: "invalid-manifest",
      path: label,
      message: "argv must contain non-empty strings without NUL bytes",
    })
    return null
  }
  const timeoutMs = command.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const expectedExitCode = command.expectedExitCode ?? 0
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    issues.push({
      code: "invalid-manifest",
      path: label,
      message: `timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}`,
    })
    return null
  }
  if (!Number.isInteger(expectedExitCode) || expectedExitCode < 0 || expectedExitCode > 255) {
    issues.push({
      code: "invalid-manifest",
      path: label,
      message: "expectedExitCode must be an integer from 0 to 255",
    })
    return null
  }
  return { cwd, displayCwd: relativeName(root, cwd), argv: [...command.argv], timeoutMs, expectedExitCode }
}

const PACKAGE_MANAGER_CLI_ENTRIES = {
  npm: ["node_modules/npm/bin/npm-cli.js"],
  npx: ["node_modules/npm/bin/npx-cli.js"],
  pnpm: ["node_modules/pnpm/bin/pnpm.cjs", "node_modules/pnpm/bin/pnpm.js"],
  yarn: ["node_modules/yarn/bin/yarn.js", "node_modules/yarn/bin/yarn.cjs"],
}

function packageManagerName(executable) {
  const basename = path.win32.basename(executable).toLowerCase()
  return /^(npm|npx|pnpm|yarn)(?:\.cmd)?$/.exec(basename)?.[1] ?? null
}

function packageManagerDirectories(executable, execPath, env, platform) {
  const directories = []
  if (executable.includes("/") || executable.includes("\\")) directories.push(path.dirname(executable))
  const pathEntries = (env.PATH ?? "").split(platform === "win32" ? ";" : ":").filter(Boolean)
  directories.push(...pathEntries)
  if (env.APPDATA) directories.push(path.join(env.APPDATA, "npm"))
  if (env.NPM_CONFIG_PREFIX) directories.push(env.NPM_CONFIG_PREFIX)
  directories.push(path.dirname(execPath))
  return [...new Set(directories.map((directory) => path.normalize(directory)))]
}

function resolvePackageManagerCli(executable, execPath, env, platform) {
  const name = packageManagerName(executable)
  if (!name) return null
  for (const directory of packageManagerDirectories(executable, execPath, env, platform)) {
    for (const entry of PACKAGE_MANAGER_CLI_ENTRIES[name]) {
      const candidate = path.join(directory, ...entry.split("/"))
      try {
        if (fs.statSync(candidate).isFile()) return candidate
      } catch {
        // Try the next standard package-manager installation location.
      }
    }
  }
  throw new InputError(
    "PACKAGE_MANAGER_CLI_NOT_FOUND",
    `cannot resolve ${executable} to a JavaScript CLI for shell:false validation on Windows; ` +
      `set argv to ["<absolute Node executable>", "<absolute ${name} JavaScript CLI>", ...original arguments] ` +
      `or install ${name} in a standard Node/global package location`
  )
}

function validationExecution(argv, runtime) {
  if (runtime.platform !== "win32" || !packageManagerName(argv[0])) {
    return { executable: argv[0], args: argv.slice(1), resolvedArgv: null }
  }
  const cli = resolvePackageManagerCli(argv[0], runtime.execPath, runtime.env, runtime.platform)
  return {
    executable: runtime.execPath,
    args: [cli, ...argv.slice(1)],
    resolvedArgv: [runtime.execPath, cli, ...argv.slice(1)],
  }
}

export function runValidationCommands(commands, runtime = {}) {
  const selectedRuntime = {
    platform: runtime.platform ?? process.platform,
    execPath: runtime.execPath ?? process.execPath,
    env: runtime.env ?? process.env,
  }
  return commands.map((command) => {
    const record = {
      cwd: command.displayCwd,
      argv: [...command.argv],
      attempts: 1,
      status: null,
      expectedExitCode: command.expectedExitCode,
      ok: false,
    }
    let execution
    try {
      execution = validationExecution(command.argv, selectedRuntime)
    } catch (error) {
      record.error = error.code ?? "VALIDATION_RESOLUTION_ERROR"
      record.errorMessage = error.message
      return record
    }
    if (execution.resolvedArgv) record.resolvedArgv = execution.resolvedArgv
    const result = spawnSync(execution.executable, execution.args, {
      cwd: command.cwd,
      shell: false,
      stdio: "ignore",
      timeout: command.timeoutMs,
      windowsHide: true,
    })
    record.status = result.status
    record.ok = !result.error && result.status === command.expectedExitCode
    if (result.error) {
      record.error = result.error.code ?? "SPAWN_ERROR"
      record.errorMessage = result.error.message
    }
    return record
  })
}

function sortIssues(issues) {
  return issues.sort(
    (left, right) =>
      left.code.localeCompare(right.code) ||
      String(left.path ?? "").localeCompare(String(right.path ?? "")) ||
      left.message.localeCompare(right.message)
  )
}

export function checkProject(projectRoot) {
  const root = path.resolve(projectRoot)
  const issues = []
  const commandResults = []
  let manifest
  let rootReal
  try {
    rootReal = fs.realpathSync(root)
    if (!fs.statSync(rootReal).isDirectory()) throw new Error("project root is not a directory")
  } catch (error) {
    issues.push({ code: "invalid-root", path: ".", message: error.message })
    return {
      status: "stale",
      root,
      manifest: MANIFEST_PATH,
      checkedFiles: 0,
      maxContext: { directory: ".", files: [], bytes: 0, budgetBytes: 0 },
      contexts: [],
      validationCommands: [],
      issues: sortIssues(issues),
    }
  }

  const manifestAbsolutePath = resolveManifestPath(root, MANIFEST_PATH)
  try {
    assertRealPathInside(rootReal, manifestAbsolutePath, MANIFEST_PATH)
    manifest = JSON.parse(fs.readFileSync(manifestAbsolutePath, "utf8"))
  } catch (error) {
    issues.push({ code: "invalid-manifest", path: MANIFEST_PATH, message: error.message })
  }

  const contextBudgetBytes = manifest?.contextBudgetBytes
  if (!Number.isInteger(contextBudgetBytes) || contextBudgetBytes < 1) {
    issues.push({
      code: "invalid-manifest",
      path: "contextBudgetBytes",
      message: "contextBudgetBytes must be a positive integer",
    })
  }
  if (manifest?.schemaVersion !== 1) {
    issues.push({ code: "invalid-manifest", path: "schemaVersion", message: "schemaVersion must be 1" })
  }
  if (!Array.isArray(manifest?.files)) {
    issues.push({ code: "invalid-manifest", path: "files", message: "files must be an array" })
  }

  const generatedFiles = []
  const seenFiles = new Set()
  const files = Array.isArray(manifest?.files) ? manifest.files : []
  files.forEach((entry, index) => {
    const label = `files[${index}]`
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      issues.push({ code: "invalid-manifest", path: label, message: "file entry must be an object" })
      return
    }
    let absolutePath
    let relativePath
    try {
      absolutePath = resolveManifestPath(root, entry.path)
      relativePath = relativeName(root, absolutePath)
      if (path.basename(absolutePath) !== "AGENTS.md") {
        throw new InputError("invalid-manifest", `generated file must be named AGENTS.md: ${entry.path}`)
      }
      if (seenFiles.has(relativePath)) {
        throw new InputError("invalid-manifest", `duplicate generated file: ${relativePath}`)
      }
      seenFiles.add(relativePath)
    } catch (error) {
      issues.push({ code: error.code ?? "invalid-path", path: entry.path ?? label, message: error.message })
      return
    }
    if (!HASH_PATTERN.test(entry.sha256 ?? "")) {
      issues.push({ code: "invalid-manifest", path: relativePath, message: "file sha256 must be 64 lowercase hex digits" })
    }
    const generated = {
      absolutePath,
      relativePath,
      directory: relativeName(root, path.dirname(absolutePath)),
    }
    generatedFiles.push(generated)
    try {
      const real = assertRealPathInside(rootReal, absolutePath, relativePath)
      if (!fs.statSync(real).isFile()) throw new Error("generated output is not a regular file")
      const contentBuffer = fs.readFileSync(real)
      if (HASH_PATTERN.test(entry.sha256 ?? "") && hashBytes(contentBuffer) !== entry.sha256) {
        issues.push({
          code: "modified-output",
          path: relativePath,
          message: "generated AGENTS.md differs from the manifest hash; preserve it and review a diff",
        })
      }
      checkMarkdownLinks(root, rootReal, generated, contentBuffer.toString("utf8"), issues)
    } catch (error) {
      issues.push({
        code: error.code === "ENOENT" ? "missing-output" : (error.code ?? "invalid-path"),
        path: relativePath,
        message: error.message,
      })
    }

    if (!Array.isArray(entry.sources)) {
      issues.push({ code: "invalid-manifest", path: relativePath, message: "sources must be an array" })
      return
    }
    entry.sources.forEach((source, sourceIndex) => {
      const sourceLabel = `${relativePath}.sources[${sourceIndex}]`
      if (!source || typeof source !== "object" || Array.isArray(source)) {
        issues.push({ code: "invalid-manifest", path: sourceLabel, message: "source must be an object" })
        return
      }
      if (source.kind !== "file" && source.kind !== "listing") {
        issues.push({ code: "invalid-manifest", path: sourceLabel, message: "source kind must be file or listing" })
        return
      }
      if (!HASH_PATTERN.test(source.sha256 ?? "")) {
        issues.push({ code: "invalid-manifest", path: sourceLabel, message: "source sha256 must be 64 lowercase hex digits" })
        return
      }
      try {
        const current = fingerprintPath(root, source.path, source.kind)
        if (current.sha256 !== source.sha256) {
          issues.push({
            code: "stale-source",
            path: relativePath,
            source: current.path,
            message: `source changed since generation: ${current.path}`,
          })
        }
      } catch (error) {
        issues.push({
          code: error.code === "ENOENT" ? "stale-source" : (error.code ?? "invalid-path"),
          path: error.code === "invalid-manifest" ? sourceLabel : (source.path ?? sourceLabel),
          message: error.message,
        })
      }
    })
  })

  const contexts = collectContexts(root, rootReal, generatedFiles, issues)
  for (const context of contexts) {
    if (Number.isInteger(contextBudgetBytes) && contextBudgetBytes > 0 && context.bytes > contextBudgetBytes) {
      issues.push({
        code: "context-budget",
        path: context.directory === "." ? "AGENTS.md" : `${context.directory}/AGENTS.md`,
        directory: context.directory,
        files: context.files,
        bytes: context.bytes,
        budgetBytes: contextBudgetBytes,
        message: `inherited AGENTS.md context is ${context.bytes} bytes, over the ${contextBudgetBytes}-byte budget`,
      })
    }
  }

  const commands = []
  const declaredCommands = manifest?.validationCommands ?? []
  if (!Array.isArray(declaredCommands)) {
    issues.push({
      code: "invalid-manifest",
      path: "validationCommands",
      message: "validationCommands must be an array",
    })
  } else {
    declaredCommands.forEach((command, index) => {
      const valid = validateCommand(root, rootReal, command, index, issues)
      if (valid) commands.push(valid)
    })
  }

  // Never execute commands from a stale or structurally invalid manifest.
  if (issues.length === 0) {
    commandResults.push(...runValidationCommands(commands))
    commandResults.forEach((result, index) => {
      if (!result.ok) {
        issues.push({
          code: "validation-command",
          path: `validationCommands[${index}]`,
          message:
            result.errorMessage ??
            `validation command failed after one attempt (status ${result.status}, expected ${result.expectedExitCode})`,
        })
      }
    })
  }

  const maxContext = contexts.at(-1) ?? { directory: ".", files: [], bytes: 0, readable: true }
  const { readable: _maxReadable, ...publicMaxContext } = maxContext
  const publicContexts = contexts.map(({ readable: _readable, ...context }) => context)
  return {
    status: issues.length === 0 ? "ok" : "stale",
    root,
    manifest: MANIFEST_PATH,
    checkedFiles: generatedFiles.length,
    maxContext: { ...publicMaxContext, budgetBytes: contextBudgetBytes ?? 0 },
    contexts: publicContexts,
    validationCommands: commandResults,
    issues: sortIssues(issues),
  }
}

function usage() {
  return `Usage:\n  node scripts/init-deep.js --check [project-root] [--json]\n  node scripts/init-deep.js fingerprint <project-root> <relative-path> [file|listing]\n  node scripts/init-deep.js --help\n\nCheck exits 0 when fresh, 1 for stale/invalid state, and 2 for usage errors. Help is standalone; unsupported options remain usage errors when combined with help.\n`
}

export function runCli(args) {
  if (args.length === 0) {
    process.stdout.write(usage())
    return 2
  }
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    process.stdout.write(usage())
    return 0
  }
  if (args[0] === "fingerprint") {
    if (args.length < 3 || args.length > 4 || args.slice(1).some((argument) => argument.startsWith("-"))) {
      process.stderr.write(usage())
      return 2
    }
    try {
      const result = fingerprintPath(args[1], args[2], args[3])
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return 0
    } catch (error) {
      process.stderr.write(`init-deep: ${error.code ?? "error"}: ${error.message}\n`)
      return 1
    }
  }
  if (args[0] === "--check") {
    let json = false
    let root
    for (const argument of args.slice(1)) {
      if (argument === "--json") json = true
      else if (argument.startsWith("-")) {
        process.stderr.write(usage())
        return 2
      } else if (!root) root = argument
      else {
        process.stderr.write(usage())
        return 2
      }
    }
    const result = checkProject(root ?? process.cwd())
    if (json) {
      // Undefined values are deliberately omitted for a stable JSON contract.
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    } else if (result.status === "ok") {
      process.stdout.write(
        `init-deep: OK (${result.checkedFiles} generated files; maximum inherited context ${result.maxContext.bytes}/${result.maxContext.budgetBytes} bytes at ${result.maxContext.directory})\n`
      )
    } else {
      process.stdout.write(`init-deep: STALE\n`)
      for (const issue of result.issues) {
        process.stdout.write(`${issue.code} ${issue.path ?? "."}: ${issue.message}\n`)
      }
    }
    return result.status === "ok" ? 0 : 1
  }
  process.stderr.write(usage())
  return 2
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = runCli(process.argv.slice(2))
}
