import assert from "node:assert"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"

import { DIRECT_NODE_PATH_BASELINE } from "./platform-path-baseline.js"

// Path failures kept reaching Windows CI from Linux-passing tests: hardcoded
// POSIX paths, simulated platforms resolved with the host path module, and
// `new URL(...).pathname` for filesystem paths. These checks keep the shared
// platform path helper and the file-URL boundary honest across every host.

const ROOT = path.resolve(import.meta.dirname, "..")
const SOURCE_ROOTS = [
  "packages/core/src",
  "packages/core/test",
  "packages/pi/src",
  "packages/pi/test",
  "packages/opencode/src",
  "packages/codex/src",
  "packages/dsh/src",
  "tests",
  "scripts",
  "evals",
]
const SOURCE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx"])
const IGNORED_DIRECTORIES = new Set(["node_modules", "dist", ".git", ".omagents", ".worktrees"])

function authoredFiles() {
  const files = []
  const visit = (relative) => {
    const absolute = path.join(ROOT, relative)
    let entries
    try {
      entries = fs.readdirSync(absolute, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name)) continue
        visit(path.join(relative, entry.name))
      } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
        files.push(path.join(relative, entry.name))
      }
    }
  }
  for (const root of SOURCE_ROOTS) visit(root)
  return files.sort()
}

test("authored code uses fileURLToPath instead of URL pathname for filesystem paths", () => {
  const violations = []
  for (const file of authoredFiles()) {
    const text = fs.readFileSync(path.join(ROOT, file), "utf8")
    const lines = text.split("\n")
    for (const [index, line] of lines.entries()) {
      const trimmed = line.trim()
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue
      if (/new\s+URL\s*\([^)\n]*\)\s*\.pathname\b/.test(line)) {
        violations.push(`${file}:${index + 1}: ${trimmed}`)
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    "Use fileURLToPath(new URL(...)) or pathToFileURL(...) instead of URL.pathname for filesystem paths"
  )
})

test("platform-aware runtime resolvers cover both win32 and POSIX path semantics", () => {
  const resolvers = [
    {
      file: "packages/core/src/board-service/client.js",
      test: "packages/core/test/board-service.test.js",
      markers: ['platform: "win32"', 'platform: "linux"', "platformPath("],
    },
    {
      file: "packages/pi/src/process-supervisor.js",
      test: "packages/pi/test/process-supervisor.test.js",
      markers: ['platform: "win32"', 'platform: "linux"', "platformPath("],
    },
  ]
  for (const entry of resolvers) {
    const source = fs.readFileSync(path.join(ROOT, entry.file), "utf8")
    const testSource = fs.readFileSync(path.join(ROOT, entry.test), "utf8")
    assert.ok(
      source.includes("platformPath("),
      `${entry.file} must use platformPath(platform) for synthetic path semantics`
    )
    for (const marker of entry.markers) {
      assert.ok(
        testSource.includes(marker),
        `${entry.test} must pin ${marker} so simulated platform paths cannot depend on the host OS`
      )
    }
  }
})

test("platformPath is the single platform-selection helper for runtime resolvers", () => {
  const helper = "packages/core/src/platform-path.js"
  const source = fs.readFileSync(path.join(ROOT, helper), "utf8")
  assert.ok(source.includes('platform === "win32" ? path.win32 : path.posix'))
  assert.ok(source.includes("export function platformPath"))
})

const PACKAGE_SOURCE_ROOTS = [
  "packages/core/src",
  "packages/pi/src",
  "packages/opencode/src",
  "packages/codex/src",
  "packages/dsh/src",
  "packages/core/bin",
  "packages/pi/bin",
  "packages/opencode/bin",
  "packages/codex/bin",
  "packages/dsh/bin",
  "packages/core/hooks",
  "packages/core/mcp-servers",
  "packages/core/skills",
  "packages/core/scripts",
]

function packageSourceFiles() {
  const files = []
  const visit = (relative) => {
    const absolute = path.join(ROOT, relative)
    let entries
    try {
      entries = fs.readdirSync(absolute, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name) || entry.name === "__pycache__") continue
        visit(path.join(relative, entry.name))
      } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
        files.push(path.join(relative, entry.name).split(path.sep).join("/"))
      }
    }
  }
  for (const root of PACKAGE_SOURCE_ROOTS) visit(root)
  return files.sort()
}

test("new package source obtains its path API from platformPath instead of node:path", () => {
  const direct = packageSourceFiles().filter((file) => {
    const text = fs.readFileSync(path.join(ROOT, file), "utf8")
    return /from\s+["']node:path(?:\/posix|\/win32)?["']/.test(text)
  })
  const allowed = new Set(DIRECT_NODE_PATH_BASELINE)
  const violations = direct.filter(
    (file) => !allowed.has(file) && file !== "packages/core/src/platform-path.js"
  )
  const stale = DIRECT_NODE_PATH_BASELINE.filter((file) => !direct.includes(file))
  assert.deepEqual(
    violations,
    [],
    "Use `const path = platformPath(process.platform)` from Core instead of importing node:path; only packages/core/src/platform-path.js may select node:path directly"
  )
  assert.deepEqual(
    stale,
    [],
    "Remove migrated files from tests/platform-path-baseline.js so the ratchet only shrinks"
  )
})
