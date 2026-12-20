import { test } from "node:test"
import assert from "node:assert"
import fs from "node:fs"
import path from "node:path"
import * as prettier from "prettier"

const ROOT = path.resolve(import.meta.dirname, "..")
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"))

const CODE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx"])
const CONFIG_EXTENSIONS = new Set([".json", ".yml", ".yaml"])

// Repository-level authored source roots outside the workspace packages.
const GLOBAL_SOURCE_ROOTS = ["tests", "scripts", "evals", ".opencode/plugins"]

// Every workspace package must declare the directories that hold its authored
// source files. A new host package without an entry here fails the gate test,
// and an entry without matching root format globs fails as well.
const WORKSPACE_SOURCE_ROOTS = {
  core: ["src", "hooks", "scripts", "mcp-servers", "test"],
  opencode: ["src", "bin", "test"],
  codex: ["src", "bin", "test"],
  pi: ["src", "bin", "test"],
  dsh: ["src", "bin", "test", "."],
}

// Workspace-level configuration files (JSON/YAML) are only gated for DSH today.
const WORKSPACE_CONFIG_ROOTS = {
  dsh: ["."],
}

const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "skills", ".git"])

function collectFiles(relativeDirectory, extensions) {
  const absoluteDirectory = path.join(ROOT, relativeDirectory)
  const collected = []
  const walk = (directory) => {
    let entries
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue
        walk(path.join(directory, entry.name))
        continue
      }
      if (!entry.isFile()) continue
      if (!extensions.has(path.extname(entry.name))) continue
      collected.push(
        path.relative(ROOT, path.join(directory, entry.name)).split(path.sep).join("/")
      )
    }
  }
  if (fs.existsSync(absoluteDirectory)) walk(absoluteDirectory)
  return collected
}

function authoredSourceFiles() {
  const files = new Set()
  for (const root of GLOBAL_SOURCE_ROOTS) {
    for (const file of collectFiles(root, CODE_EXTENSIONS)) files.add(file)
  }
  for (const [workspace, roots] of Object.entries(WORKSPACE_SOURCE_ROOTS)) {
    for (const root of roots) {
      for (const file of collectFiles(
        path.posix.join("packages", workspace, root),
        CODE_EXTENSIONS
      )) {
        files.add(file)
      }
    }
  }
  return [...files].sort()
}

function authoredConfigFiles() {
  const files = new Set()
  for (const [workspace, roots] of Object.entries(WORKSPACE_CONFIG_ROOTS)) {
    for (const root of roots) {
      for (const file of collectFiles(
        path.posix.join("packages", workspace, root),
        CONFIG_EXTENSIONS
      )) {
        files.add(file)
      }
    }
  }
  return [...files].sort()
}

function formatScriptPatterns(scriptName, expectedFlag) {
  const tokens = MANIFEST.scripts[scriptName].trim().split(/\s+/)
  assert.equal(tokens.shift(), "prettier", `${scriptName} must invoke prettier`)
  const flag = tokens.shift()
  assert.equal(flag, expectedFlag, `${scriptName} must pass ${expectedFlag}`)
  return tokens.map((token) => token.replace(/^['"]|['"]$/g, ""))
}

function coveredFiles(patterns) {
  const covered = new Set()
  for (const pattern of patterns) {
    for (const match of fs.globSync(pattern, { cwd: ROOT })) {
      covered.add(match.split(path.sep).join("/"))
    }
  }
  return covered
}

const WRITE_PATTERNS = formatScriptPatterns("format", "--write")
const CHECK_PATTERNS = formatScriptPatterns("format:check", "--check")
const CHECK_COVERED = coveredFiles(CHECK_PATTERNS)

function missingFromGate(files) {
  return files.filter((file) => !CHECK_COVERED.has(file))
}

function describeMissing(missing, suffix) {
  return [
    `${missing.length} authored file(s) are outside the root format:check globs.`,
    "Add the missing globs to both the root format and format:check scripts:",
    ...missing.map((file) => `  - ${file}`),
  ].join(`\n${suffix ? `${suffix}\n` : ""}`)
}

test("the root format and format:check scripts target the same authored files", () => {
  assert.deepEqual(
    WRITE_PATTERNS,
    CHECK_PATTERNS,
    "format and format:check must stay aligned so --write and the gate cannot drift"
  )
})

test("every workspace authored source root is covered by the root format gate", () => {
  const missing = missingFromGate(authoredSourceFiles())
  assert.deepEqual(missing, [], describeMissing(missing))
})

test("every gated workspace configuration file is covered by the root format gate", () => {
  const missing = missingFromGate(authoredConfigFiles())
  assert.deepEqual(missing, [], describeMissing(missing))
})

test("generated DSH build output stays outside the root format gate", () => {
  const generated = path.posix.join("packages", "dsh", "dist")
  for (const pattern of CHECK_PATTERNS) {
    assert.ok(
      !pattern.includes(`${generated}/`) && !pattern.includes(`${generated}/**`),
      `format:check must not target generated build output: ${pattern}`
    )
  }
  const matched = [...CHECK_COVERED].filter((file) => file.startsWith(`${generated}/`))
  assert.deepEqual(matched, [], "generated DSH build output must never be formatted by the gate")
  assert.ok(
    fs.existsSync(path.join(ROOT, generated)),
    "expected generated DSH build output to exist in this checkout for the exclusion check"
  )
})

test("prettier does not ignore any authored source or gated configuration file", async () => {
  const files = [...authoredSourceFiles(), ...authoredConfigFiles()]
  const ignored = []
  for (const file of files) {
    const info = await prettier.getFileInfo(file, {
      ignorePath: path.join(ROOT, ".prettierignore"),
    })
    if (info.ignored) ignored.push(file)
  }
  assert.deepEqual(
    ignored,
    [],
    [
      `${ignored.length} authored file(s) are matched by the globs but ignored by .prettierignore.`,
      ...ignored.map((file) => `  - ${file}`),
    ].join("\n")
  )
})

test("every workspace package declares its authored source roots", () => {
  const workspaces = fs
    .readdirSync(path.join(ROOT, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => fs.existsSync(path.join(ROOT, "packages", entry.name, "package.json")))
    .map((entry) => entry.name)
    .sort()
  assert.deepEqual(
    workspaces,
    Object.keys(WORKSPACE_SOURCE_ROOTS).sort(),
    "declare authored source roots for every workspace package so a new host cannot escape the format gate"
  )
})
