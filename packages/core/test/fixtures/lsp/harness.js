import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { createInvocationContext } from "../../../src/index.js"

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const FAKE_SERVER = path.join(HERE, "fake-lsp-server.mjs")
export const REPO_ROOT = path.resolve(HERE, "../../../../..")

// node:test runs `t.after` hooks in registration order, so a temp directory
// created before an engine is cleaned up BEFORE the engine's disposal hook —
// while the spawned language-server child still holds the directory as its
// cwd. Linux allows removing such a directory; Windows returns EPERM. Keep
// the failed removals for a process-exit sweep, when every child is gone.
const pendingDirectoryRemovals = new Set()
process.on("exit", () => {
  for (const directory of pendingDirectoryRemovals) {
    try {
      fs.rmSync(directory, { recursive: true, force: true })
    } catch {
      // An orphaned grandchild (for example a real tsserver) may still hold
      // the directory as its cwd; the runner's temp root owns the rest.
    }
  }
})

export function makeTempDir(t, prefix = "omagents-lsp-") {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  pendingDirectoryRemovals.add(directory)
  t.after(() => {
    try {
      fs.rmSync(directory, { recursive: true, force: true })
      pendingDirectoryRemovals.delete(directory)
    } catch (error) {
      if (error.code !== "EPERM" && error.code !== "EBUSY" && error.code !== "ENOTEMPTY") {
        pendingDirectoryRemovals.delete(directory)
        throw error
      }
      // Windows: a live child still holds this directory as its cwd; the
      // process-exit sweep retries after the later disposal hooks have run.
    }
  })
  return directory
}

export function writeFile(filePath, contents) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, contents)
  return filePath
}

export function readJsonLines(filePath) {
  try {
    return fs
      .readFileSync(filePath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

export function makeInvocation({
  root,
  sessionId = "session-lsp-test",
  profileId = "profile-lsp-test",
  host = "opencode-v2",
  trustedRoot = root,
} = {}) {
  return createInvocationContext({
    principal: { host, profileId, sessionId, kind: "local" },
    scope: { host, profileId, parentSessionId: sessionId },
    trustedRoot,
  })
}

export function createControl(root, overrides = {}, id = "control") {
  const directory = path.join(root, ".control", id)
  fs.mkdirSync(directory, { recursive: true })
  const recordPath = path.join(directory, "record.jsonl")
  const controlPath = path.join(directory, "control.json")
  const control = {
    root,
    recordPath,
    ...overrides,
  }
  fs.writeFileSync(controlPath, `${JSON.stringify(control, null, 2)}\n`)
  return {
    controlPath,
    recordPath,
    update(next) {
      const merged = { ...readControl(controlPath), ...next }
      fs.writeFileSync(controlPath, `${JSON.stringify(merged, null, 2)}\n`)
      return merged
    },
    read() {
      return readControl(controlPath)
    },
    records() {
      return readJsonLines(recordPath)
    },
  }
}

export function readControl(controlPath) {
  try {
    return JSON.parse(fs.readFileSync(controlPath, "utf8"))
  } catch {
    return {}
  }
}

export function fakeServer(root, control, { name = "fake", documentSelector } = {}) {
  return {
    name,
    command: process.execPath,
    args: [FAKE_SERVER, "--control", control.controlPath],
    documentSelector: documentSelector ?? [
      { language: "typescript", scheme: "file", pattern: "**/*.{ts,tsx}" },
    ],
    env: {},
    kind: "user",
    version: "fake",
  }
}

export function assertOk(result) {
  assert.equal(result.ok, true, JSON.stringify(result.error ?? result))
  return result
}

export function assertError(result, code) {
  assert.equal(result.ok, false, `expected a ${code} failure, received a success`)
  assert.equal(result.error.code, code, JSON.stringify(result.error))
  return result.error
}

export async function waitUntil(predicate, { timeoutMs = 5000, message = "condition" } = {}) {
  const started = Date.now()
  for (;;) {
    if (await predicate()) return
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${message}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

export function createInvocation(root) {
  return makeInvocation({ root })
}

export function fakeTypescriptProject(root, { version, serverCommand, serverArgs = [] } = {}) {
  const tsDirectory = path.join(root, "node_modules", "typescript")
  fs.mkdirSync(path.join(tsDirectory, "lib"), { recursive: true })
  fs.writeFileSync(path.join(tsDirectory, "package.json"), `${JSON.stringify({ version })}\n`)
  fs.writeFileSync(path.join(tsDirectory, "lib", "tsserver.js"), "// fixture\n")
  if (serverCommand) {
    const serverDirectory = path.join(root, "node_modules", "typescript-language-server")
    fs.mkdirSync(path.join(serverDirectory, "lib"), { recursive: true })
    fs.writeFileSync(
      path.join(serverDirectory, "package.json"),
      `${JSON.stringify({ name: "typescript-language-server", version: "6.1.0", type: "module", bin: { "typescript-language-server": "lib/cli.mjs" } })}\n`
    )
    fs.writeFileSync(path.join(serverDirectory, "lib", "cli.mjs"), "// fixture\n")
  }
  return tsDirectory
}

export const typescriptV6 = path.join(REPO_ROOT, "node_modules", "typescript-v6")
export const typescriptV7 = path.join(REPO_ROOT, "node_modules", "typescript-v7")
export const typescriptLanguageServer = path.join(
  REPO_ROOT,
  "node_modules",
  "typescript-language-server"
)
