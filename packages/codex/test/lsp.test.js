/**
 * Codex `mcp__lsp__lsp` contract.
 *
 * The Codex plugin ships a thin stdio MCP transport over the shared Core
 * engine, copied into the plugin cache with its production closure. A
 * functional tool exists only when the host explicitly attests that one stdio
 * connection serves exactly one session AND supplies a bounded session id, an
 * explicit session role, and a canonical workspace root. Static session/root
 * strings alone are not proof: without the attestation nothing is registered
 * and any call that still arrives is a closed `unsupported` failure with the
 * missing part named. Model-supplied principal/root/session/grant fields are
 * never authority.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { pathToFileURL } from "node:url"

import { getCorePaths, isSecureFileReadSupported } from "@omagents/core"

import {
  assertError,
  assertOk,
  createControl,
  FAKE_SERVER,
  makeTempDir,
  writeFile,
} from "../../core/test/fixtures/lsp/harness.js"
import { installCodex } from "../src/setup.js"
import {
  installCodexLspRuntime,
  LSP_RUNTIME_MODULES,
  LSP_RUNTIME_SCHEMAS,
  resolveLspRuntimeDependencies,
} from "../src/lsp.js"
import {
  createLspMcpServer,
  hostInvocation,
  LSP_CONNECTION_ATTESTATION,
  LSP_EVIDENCE_ENV,
  LSP_MCP_TOOL_NAME,
  readLspHostEvidence,
} from "../../core/mcp-servers/lsp/index.mjs"

const SECURE_READS = isSecureFileReadSupported()
const ROOT = path.resolve(import.meta.dirname, "..", "..", "..")
const CORE_ENTRY = path.join(getCorePaths().root, "mcp-servers", "lsp", "index.mjs")

// ─── in-process MCP harness ─────────────────────────────────────────────────

function createMessageReader(stream) {
  const messages = []
  const waiters = []
  let buffered = ""
  stream.setEncoding("utf8")
  stream.on("data", (chunk) => {
    buffered += chunk
    let newline
    while ((newline = buffered.indexOf("\n")) !== -1) {
      const line = buffered.slice(0, newline)
      buffered = buffered.slice(newline + 1)
      if (line.trim() === "") continue
      const message = JSON.parse(line)
      messages.push(message)
      for (let index = waiters.length - 1; index >= 0; index -= 1) {
        if (waiters[index].predicate(message)) waiters.splice(index, 1)[0].resolve(message)
      }
    }
  })
  return {
    messages,
    waitFor(predicate) {
      const existing = messages.find(predicate)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for a message")), 5_000)
        waiters.push({
          predicate,
          resolve: (message) => {
            clearTimeout(timer)
            resolve(message)
          },
        })
      })
    },
  }
}

function startServer(t, options) {
  const input = new PassThrough()
  const output = new PassThrough()
  const reader = createMessageReader(output)
  const server = createLspMcpServer({ input, output, ...options })
  t.after(async () => {
    await server.close()
    input.destroy()
    output.destroy()
  })
  let id = 0
  return {
    server,
    reader,
    request(method, params) {
      id += 1
      const message = { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }
      input.write(`${JSON.stringify(message)}\n`)
      return reader.waitFor((candidate) => candidate.id === id)
    },
  }
}

function userConfig(home, servers) {
  writeFile(
    path.join(home, ".omagents", "lsp.json"),
    JSON.stringify({ schemaVersion: 1, servers }, null, 2)
  )
}

function projectConfig(root, servers) {
  writeFile(
    path.join(root, ".omagents", "lsp.json"),
    JSON.stringify({ schemaVersion: 1, servers }, null, 2)
  )
}

function fakeEntry(control) {
  return {
    command: process.execPath,
    args: [FAKE_SERVER, "--control", control.controlPath],
    documentSelector: [{ language: "typescript", scheme: "file", pattern: "**/*.ts" }],
  }
}

/** `null` means "the host supplied no such evidence" for a required field. */
function binding({
  root,
  sessionId = "codex-session",
  home,
  trust = "untrusted",
  role = "primary",
  attestation = LSP_CONNECTION_ATTESTATION,
  allowlist,
} = {}) {
  return {
    OMAGENTS_LSP_HOST: "codex",
    ...(sessionId === null ? {} : { OMAGENTS_LSP_SESSION_ID: sessionId }),
    ...(root === null ? {} : { OMAGENTS_LSP_WORKSPACE_ROOT: root }),
    OMAGENTS_LSP_TRUST: trust,
    OMAGENTS_LSP_HOME: home,
    ...(role === null ? {} : { OMAGENTS_LSP_SESSION_ROLE: role }),
    ...(attestation === null ? {} : { OMAGENTS_LSP_ATTEST: attestation }),
    ...(allowlist === undefined
      ? {}
      : { OMAGENTS_LSP_COMMAND_ALLOWLIST: allowlist.join(path.delimiter) }),
  }
}

function toolText(response) {
  return JSON.parse(response.result.content[0].text)
}

async function initialize(harness) {
  await harness.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "codex-probe", version: "1" },
  })
}

// ─── connection-isolation and role evidence ─────────────────────────────────

test("session and root strings alone never expose a functional tool", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-codex-unattested-")
  const home = path.join(root, "home")
  const control = createControl(root, { mode: "basic", capabilities: { textDocumentSync: 1 } })
  userConfig(home, { fake: fakeEntry(control) })

  for (const attestation of [null, "", "one-connection-one-session/v0", "trust-me"]) {
    const env = binding({ root, home, attestation })
    const harness = startServer(t, { env, home })
    await initialize(harness)
    const list = await harness.request("tools/list")
    assert.deepEqual(
      list.result.tools,
      [],
      `an unattested binding (${String(attestation)}) exposes no functional tool`
    )
    const call = await harness.request("tools/call", {
      name: LSP_MCP_TOOL_NAME,
      arguments: { action: "status" },
    })
    assert.equal(call.result.isError, true)
    const failure = toolText(call)
    assertError(failure, "unsupported")
    assert.equal(failure.error.details.reason, "connection-isolation-unproven")
    assert.equal(control.records().length, 0, "no language server process is started")
    const snapshot = readLspHostEvidence(env, { home })
    assert.equal(snapshot.proven, false)
    assert.equal(
      snapshot.evaluation?.status,
      attestation === null ? "unknown" : "unsupported",
      "the shared evaluator distinguishes a missing attestation from a refuted one"
    )
  }
})

test("a session role and a canonical root are both required evidence", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-codex-role-")
  const home = path.join(root, "home")
  const control = createControl(root, { mode: "basic", capabilities: { textDocumentSync: 1 } })
  userConfig(home, { fake: fakeEntry(control) })

  const cases = [
    { env: binding({ root, home, role: null }), reason: "session-role-unproven" },
    { env: binding({ root, home, role: "root" }), reason: "session-role-unproven" },
    { env: binding({ root, home, sessionId: null }), reason: "host-session-binding-unproven" },
    { env: binding({ root, home, sessionId: "" }), reason: "host-session-binding-unproven" },
    { env: binding({ root: null, home }), reason: "workspace-root-unproven" },
    { env: binding({ root: "", home }), reason: "workspace-root-unproven" },
    { env: binding({ root: path.join(root, "missing"), home }), reason: "workspace-root-unproven" },
    { env: binding({ root: "relative/workspace", home }), reason: "workspace-root-unproven" },
  ]
  for (const { env, reason } of cases) {
    const harness = startServer(t, { env, home })
    await initialize(harness)
    assert.deepEqual((await harness.request("tools/list")).result.tools, [], reason)
    const call = await harness.request("tools/call", {
      name: LSP_MCP_TOOL_NAME,
      arguments: { action: "status" },
    })
    assertError(toolText(call), "unsupported")
    assert.equal(toolText(call).error.details.reason, reason)
  }
  assert.equal(control.records().length, 0)
})

test("the evidence snapshot keeps the host-proven session role", (t) => {
  const root = makeTempDir(t, "omagents-lsp-codex-role-map-")
  const home = path.join(root, "home")
  for (const [role, kind] of [
    ["primary", "local"],
    ["subagent", "subagent"],
  ]) {
    const evidence = readLspHostEvidence(binding({ root, home, role }), { home })
    assert.equal(evidence.proven, true)
    assert.equal(evidence.evaluation?.status, "supported")
    assert.equal(evidence.role, role)
    const invocation = hostInvocation(evidence)
    assert.equal(invocation.principal.kind, kind)
    assert.equal(invocation.principal.sessionId, "codex-session")
    assert.equal(invocation.principal.host, "codex")
    assert.equal(invocation.trustedRoot, fs.realpathSync(root))
    assert.equal(Object.hasOwn(evidence, "role"), true)
  }
  assert.equal(readLspHostEvidence({}, { home }).role, undefined)
})

test("a proven binding without a configured server registers no tool and starts no process", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-codex-noserver-")
  const home = path.join(root, "home")
  const harness = startServer(t, { env: binding({ root, home }), home })
  await initialize(harness)
  assert.deepEqual((await harness.request("tools/list")).result.tools, [])
  const call = await harness.request("tools/call", {
    name: LSP_MCP_TOOL_NAME,
    arguments: { action: "status" },
  })
  assert.equal(call.result.isError, true)
  assertError(toolText(call), "not_configured")
})

test("a trusted project configuration needs the host-attested command allowlist", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-codex-trust-")
  const home = path.join(root, "home")
  const control = createControl(root, { mode: "basic", capabilities: { textDocumentSync: 1 } })
  projectConfig(root, { project: fakeEntry(control) })

  // Untrusted: the project layer is never read.
  const untrusted = startServer(t, {
    env: binding({ root, home, trust: "untrusted", allowlist: [process.execPath] }),
    home,
  })
  await initialize(untrusted)
  assert.deepEqual((await untrusted.request("tools/list")).result.tools, [])

  // Trusted but no approved command: still fail closed.
  const denied = startServer(t, { env: binding({ root, home, trust: "trusted" }), home })
  await initialize(denied)
  assert.deepEqual((await denied.request("tools/list")).result.tools, [])

  // Trusted and approved: the project server is usable.
  const trusted = startServer(t, {
    env: binding({ root, home, trust: "trusted", allowlist: [process.execPath] }),
    home,
  })
  await initialize(trusted)
  assert.deepEqual(
    (await trusted.request("tools/list")).result.tools.map((tool) => tool.name),
    [LSP_MCP_TOOL_NAME]
  )
  const status = toolText(
    await trusted.request("tools/call", {
      name: LSP_MCP_TOOL_NAME,
      arguments: { action: "status" },
    })
  )
  assertOk(status)
  assert.equal(status.serverResults[0].server, "project")
  assert.equal(status.serverResults[0].kind, "project")
  assert.equal(control.records().length, 0, "status must not spawn the server")
})

test("two connections are isolated by their own session, role, and root", async (t) => {
  const rootA = makeTempDir(t, "omagents-lsp-codex-a-")
  const rootB = makeTempDir(t, "omagents-lsp-codex-b-")
  const homeA = path.join(rootA, "home")
  const homeB = path.join(rootB, "home")
  const fileA = writeFile(path.join(rootA, "src", "a.ts"), "export const a = 1\n")
  const controlA = createControl(rootA, {
    mode: "basic",
    capabilities: { textDocumentSync: 1, definitionProvider: true },
    definition: [
      {
        uri: pathToFileURL(fileA).href,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
      },
    ],
  })
  const controlB = createControl(rootB, {
    mode: "basic",
    capabilities: { textDocumentSync: 1 },
  })
  userConfig(homeA, { fake: fakeEntry(controlA) })
  userConfig(homeB, { fake: fakeEntry(controlB) })

  const envA = binding({ root: rootA, sessionId: "codex-a", home: homeA })
  const envB = binding({ root: rootB, sessionId: "codex-b", home: homeB, role: "subagent" })
  assert.notEqual(
    readLspHostEvidence(envA, { home: homeA }).connectionId,
    readLspHostEvidence(envB, { home: homeB }).connectionId,
    "each server instance owns a random connection identity"
  )

  const serverA = startServer(t, { env: envA, home: homeA })
  const serverB = startServer(t, { env: envB, home: homeB })
  assert.equal(serverA.server.evidence().role, "primary")
  assert.equal(serverB.server.evidence().role, "subagent")
  for (const harness of [serverA, serverB]) await initialize(harness)
  assert.deepEqual(
    (await serverA.request("tools/list")).result.tools.map((tool) => tool.name),
    [LSP_MCP_TOOL_NAME]
  )

  const statusA = toolText(
    await serverA.request("tools/call", {
      name: LSP_MCP_TOOL_NAME,
      arguments: { action: "status" },
    })
  )
  assertOk(statusA)
  assert.equal(statusA.serverResults[0].server, "fake")

  // Connection B never authorizes a path from connection A's root.
  assertError(
    toolText(
      await serverB.request("tools/call", {
        name: LSP_MCP_TOOL_NAME,
        arguments: { action: "definition", file: fileA, position: { line: 0, character: 0 } },
      })
    ),
    // Without descriptor-relative reads the secure-read capability check
    // precedes path authorization, so the outside file surfaces as
    // unsupported rather than unauthorized.
    SECURE_READS ? "unauthorized" : "unsupported"
  )

  if (SECURE_READS) {
    const definition = toolText(
      await serverA.request("tools/call", {
        name: LSP_MCP_TOOL_NAME,
        arguments: { action: "definition", file: fileA, position: { line: 0, character: 13 } },
      })
    )
    assertOk(definition)
    assert.equal(definition.serverResults[0].locations.length, 1)
  }
})

test("a parent preview token never authorizes a child connection", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-codex-parent-child-")
  const home = path.join(root, "home")
  const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
  const control = createControl(root, {
    mode: "basic",
    capabilities: { textDocumentSync: 1, documentFormattingProvider: true },
    formatting: [
      {
        range: { start: { line: 0, character: 11 }, end: { line: 0, character: 12 } },
        newText: " = ",
      },
    ],
  })
  userConfig(home, { fake: fakeEntry(control) })

  const parent = startServer(t, { env: binding({ root, home }), home })
  const child = startServer(t, {
    env: binding({ root, home, sessionId: "codex-child", role: "subagent" }),
    home,
  })
  await initialize(parent)
  await initialize(child)

  const preview = toolText(
    await parent.request("tools/call", {
      name: LSP_MCP_TOOL_NAME,
      arguments: {
        action: "format",
        apply: false,
        file,
        options: { tabSize: 2, insertSpaces: true },
      },
    })
  )
  if (!SECURE_READS) {
    assertError(preview, "unsupported")
    return
  }
  assertOk(preview)

  const childApply = toolText(
    await child.request("tools/call", {
      name: LSP_MCP_TOOL_NAME,
      arguments: { action: "format", apply: true, applyToken: preview.applyToken },
    })
  )
  assertError(childApply, "token_invalid")

  const parentApply = toolText(
    await parent.request("tools/call", {
      name: LSP_MCP_TOOL_NAME,
      arguments: { action: "format", apply: true, applyToken: preview.applyToken },
    })
  )
  assertError(parentApply, "unsupported")
  assert.equal(fs.readFileSync(file, "utf8"), "const value=1\n")
})

test("model-supplied authority fields never reach the invocation", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-codex-forged-")
  const otherRoot = makeTempDir(t, "omagents-lsp-codex-other-")
  const home = path.join(root, "home")
  const otherFile = writeFile(path.join(otherRoot, "secret.ts"), "export const s = 1\n")
  const control = createControl(root, { mode: "basic", capabilities: { textDocumentSync: 1 } })
  userConfig(home, { fake: fakeEntry(control) })

  const harness = startServer(t, { env: binding({ root, home }), home })
  await initialize(harness)
  for (const forged of [
    { action: "status", root: otherRoot },
    { action: "status", principal: { host: "codex", sessionId: "other", profileId: "other" } },
    { action: "status", sessionId: "other" },
    { action: "status", role: "subagent" },
    { action: "status", trustedRoot: otherRoot },
    { action: "status", trust: "trusted" },
    { action: "status", grant: { approvedPaths: [otherFile] } },
    { action: "definition", file: otherFile, position: { line: 0, character: 0 }, root: otherRoot },
  ]) {
    assertError(
      toolText(await harness.request("tools/call", { name: LSP_MCP_TOOL_NAME, arguments: forged })),
      "invalid_request"
    )
  }
  assertOk(
    toolText(
      await harness.request("tools/call", {
        name: LSP_MCP_TOOL_NAME,
        arguments: { action: "status" },
      })
    )
  )
})

test("Codex previews a workspace edit but never applies it without a host grant capability", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-codex-apply-")
  const home = path.join(root, "home")
  const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
  const control = createControl(root, {
    mode: "basic",
    capabilities: { textDocumentSync: 1, documentFormattingProvider: true },
    formatting: [
      {
        range: { start: { line: 0, character: 11 }, end: { line: 0, character: 12 } },
        newText: " = ",
      },
    ],
  })
  userConfig(home, { fake: fakeEntry(control) })

  const harness = startServer(t, { env: binding({ root, home }), home })
  await initialize(harness)
  const preview = toolText(
    await harness.request("tools/call", {
      name: LSP_MCP_TOOL_NAME,
      arguments: {
        action: "format",
        apply: false,
        file,
        options: { tabSize: 2, insertSpaces: true },
      },
    })
  )
  if (!SECURE_READS) {
    assertError(preview, "unsupported")
    return
  }
  assertOk(preview)
  assert.match(preview.applyToken, /^[A-Za-z0-9_-]{16,}$/)

  const applied = toolText(
    await harness.request("tools/call", {
      name: LSP_MCP_TOOL_NAME,
      arguments: { action: "format", apply: true, applyToken: preview.applyToken },
    })
  )
  assertError(applied, "unsupported")
  assert.equal(fs.readFileSync(file, "utf8"), "const value=1\n")
})

// ─── dependency closure ─────────────────────────────────────────────────────

function writeFixtureModule(directory, manifest) {
  writeFile(
    path.join(directory, "package.json"),
    JSON.stringify({ main: "index.js", ...manifest }, null, 2)
  )
  writeFile(path.join(directory, "index.js"), "export {}\n")
}

function manifestOf(directory) {
  return JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"))
}

/** The version Node actually resolves for `name` from `fromFile`. */
function resolveVersion(fromFile, name) {
  const resolved = createRequire(fromFile).resolve(name)
  let directory = path.dirname(resolved)
  for (;;) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"))
      if (manifest.name === name) return manifest.version
    } catch {
      // keep walking up
    }
    const parent = path.dirname(directory)
    if (parent === directory) throw new Error(`no package.json for ${name} from ${fromFile}`)
    directory = parent
  }
}

/** Copy exactly the returned entries, as the installer does. */
function materializeClosure(entries, cacheRoot) {
  for (const entry of entries) {
    const target = path.join(cacheRoot, ...entry.placement.split("/"))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.cpSync(entry.directory, target, { recursive: true })
  }
  return cacheRoot
}

function entryFile(cacheRoot, placement) {
  return path.join(cacheRoot, ...placement.split("/"), "index.js")
}

/**
 * Every copied requirer must resolve the same physical package (hence the same
 * version) as its source graph — not merely sit at an expected path.
 */
function assertResolutionEquivalence(entries, cacheRoot) {
  for (const entry of entries) {
    for (const dependency of Object.keys(manifestOf(entry.directory).dependencies ?? {})) {
      assert.equal(
        resolveVersion(entryFile(cacheRoot, entry.placement), dependency),
        resolveVersion(entryFile(entry.directory, "."), dependency),
        `${entry.placement} must resolve ${dependency} exactly as the installed graph does`
      )
    }
  }
}

test("the LSP dependency closure stays resolution-equivalent for nested and conflicting copies", (t) => {
  const fixture = makeTempDir(t, "omagents-lsp-closure-")
  const core = path.join(fixture, "core")
  writeFile(
    path.join(core, "package.json"),
    JSON.stringify(
      { name: "fixture-core", dependencies: { parent: "1.0.0", other: "1.0.0", shared: "1.0.0" } },
      null,
      2
    )
  )
  // A transitive dependency only visible below its parent, plus a second
  // required version of the same package.
  writeFixtureModule(path.join(core, "node_modules", "parent"), {
    name: "parent",
    version: "1.0.0",
    dependencies: { child: "1.0.0", shared: "1.0.0" },
  })
  writeFixtureModule(path.join(core, "node_modules", "other"), {
    name: "other",
    version: "1.0.0",
    dependencies: { child: "2.0.0" },
  })
  writeFixtureModule(path.join(core, "node_modules", "shared"), {
    name: "shared",
    version: "1.0.0",
  })
  writeFixtureModule(path.join(core, "node_modules", "parent", "node_modules", "child"), {
    name: "child",
    version: "1.0.0",
  })
  writeFixtureModule(path.join(core, "node_modules", "other", "node_modules", "child"), {
    name: "child",
    version: "2.0.0",
  })

  const entries = resolveLspRuntimeDependencies({
    coreRoot: core,
    roots: ["parent", "other", "shared"],
  })
  const placement = (name, version) =>
    entries.find((entry) => entry.name === name && entry.version === version)?.placement
  assert.equal(placement("parent", "1.0.0"), "node_modules/parent")
  assert.equal(placement("other", "1.0.0"), "node_modules/other")
  assert.equal(
    placement("child", "1.0.0"),
    "node_modules/parent/node_modules/child",
    "a dependency only its parent can see stays nested"
  )
  assert.equal(
    placement("child", "2.0.0"),
    "node_modules/other/node_modules/child",
    "two required versions never collapse into one directory"
  )
  assert.equal(
    placement("shared", "1.0.0"),
    "node_modules/shared",
    "an already-reachable placement is reused instead of duplicated"
  )

  const cache = materializeClosure(entries, path.join(fixture, "cache"))
  assertResolutionEquivalence(entries, cache)
})

test("a nearer same-named copy never redirects a relocated requirer", (t) => {
  // The reviewer's counterexample: hoisted `b` legitimately resolves x@1 at the
  // root while `a` has its own nested x@2. Any placement that puts `b` beneath
  // `a` must therefore also nest the x@1 that `b` resolves, or the nearest
  // lookup would silently hand `b` x@2.
  const fixture = makeTempDir(t, "omagents-lsp-shadow-")
  const core = path.join(fixture, "core")
  writeFile(
    path.join(core, "package.json"),
    JSON.stringify({ name: "fixture-core", dependencies: { a: "1.0.0", x: "1.0.0" } }, null, 2)
  )
  writeFixtureModule(path.join(core, "node_modules", "x"), { name: "x", version: "1.0.0" })
  writeFixtureModule(path.join(core, "node_modules", "a"), {
    name: "a",
    version: "1.0.0",
    dependencies: { x: "2.0.0", b: "1.0.0" },
  })
  writeFixtureModule(path.join(core, "node_modules", "a", "node_modules", "x"), {
    name: "x",
    version: "2.0.0",
  })
  // `b` is hoisted to the root and has no nested `x`.
  writeFixtureModule(path.join(core, "node_modules", "b"), {
    name: "b",
    version: "1.0.0",
    dependencies: { x: "1.0.0" },
  })

  assert.equal(
    resolveVersion(path.join(core, "node_modules", "b", "index.js"), "x"),
    "1.0.0",
    "the installed graph gives hoisted b x@1"
  )
  assert.equal(resolveVersion(path.join(core, "node_modules", "a", "index.js"), "x"), "2.0.0")

  const entries = resolveLspRuntimeDependencies({ coreRoot: core, roots: ["a", "x"] })
  const cache = materializeClosure(entries, path.join(fixture, "cache"))
  const bEntry = entries.find((entry) => entry.name === "b")
  const aEntry = entries.find((entry) => entry.name === "a")
  assert.ok(bEntry && aEntry)
  assert.equal(
    resolveVersion(entryFile(cache, bEntry.placement), "x"),
    "1.0.0",
    "the copied b still resolves its original x version"
  )
  assert.equal(resolveVersion(entryFile(cache, aEntry.placement), "x"), "2.0.0")
  assertResolutionEquivalence(entries, cache)
})

// ─── installer self-containment ─────────────────────────────────────────────

function importSpecifiers(filePath) {
  const source = fs.readFileSync(filePath, "utf8")
  const specifiers = new Set()
  for (const match of source.matchAll(
    /^\s*(?:import|export)\s+[\s\S]*?\bfrom\s*["']([^"']+)["']/gm
  )) {
    specifiers.add(match[1])
  }
  for (const match of source.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) {
    specifiers.add(match[1])
  }
  for (const match of source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    specifiers.add(match[1])
  }
  return [...specifiers]
}

function assertSelfContained(entry, cacheDir) {
  const cache = fs.realpathSync(cacheDir)
  const inside = (target) =>
    fs.existsSync(target) && fs.realpathSync(target).startsWith(`${cache}${path.sep}`)
  const queue = [entry]
  const seen = new Set()
  const bare = new Map()
  while (queue.length > 0) {
    const current = queue.shift()
    if (seen.has(current)) continue
    seen.add(current)
    assert.ok(inside(current), `${current} must live inside the plugin cache`)
    for (const specifier of importSpecifiers(current)) {
      if (specifier.startsWith("node:")) continue
      if (specifier.startsWith(".")) {
        const resolved = path.resolve(path.dirname(current), specifier)
        assert.ok(inside(resolved), `${specifier} must resolve inside the plugin cache`)
        queue.push(resolved)
        continue
      }
      const resolved = createRequire(current).resolve(specifier)
      assert.ok(inside(resolved), `${specifier} must resolve inside the plugin cache`)
      bare.set(specifier, resolved)
    }
  }
  return { files: [...seen], bare }
}

async function install(t, codexHome) {
  const home = codexHome ?? fs.mkdtempSync(path.join(os.tmpdir(), "omagents-codex-home-"))
  fs.mkdirSync(home, { recursive: true })
  if (codexHome === undefined) t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const previousError = console.error
  const previousLog = console.log
  console.log = () => {}
  console.error = () => {}
  try {
    await installCodex({ codexHome: home, env: { PATH: process.env.PATH } })
  } finally {
    console.log = previousLog
    console.error = previousError
  }
  return home
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "codex-packed-probe", version: "1" },
  },
}

/**
 * Drive the copied entry as a real stdio process. stdin stays open until the
 * interesting response arrives, so a call that is still working (for example a
 * protocol exchange) is never cancelled by an early end-of-input.
 */
function probeEntry(t, entry, { env, cwd, request }) {
  const childEnvironment = { PATH: process.env.PATH, NODE_PATH: "", NODE_OPTIONS: "" }
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === "string" && value.length > 0) childEnvironment[name] = value
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry], {
      cwd,
      env: childEnvironment,
      stdio: ["pipe", "pipe", "pipe"],
    })
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    })
    const messages = []
    let buffered = ""
    let stderr = ""
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill("SIGKILL")
      reject(new Error("the LSP MCP probe timed out; stderr: " + stderr))
    }, 60_000)
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      buffered += chunk
      let newline
      while ((newline = buffered.indexOf("\n")) !== -1) {
        const line = buffered.slice(0, newline)
        buffered = buffered.slice(newline + 1)
        if (line.trim() === "") continue
        const message = JSON.parse(line)
        messages.push(message)
        if (message.id === request.id) child.stdin.end()
      }
    })
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk) => {
      stderr += chunk
    })
    child.on("error", (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on("exit", (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ status: code, signal, stderr, messages })
    })
    child.stdin.write(
      [
        INITIALIZE,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        request,
      ]
        .map((message) => JSON.stringify(message))
        .join("\n") + "\n"
    )
  })
}

test("the Core LSP entry ships and the Codex installer copies the whole runtime", async (t) => {
  assert.equal(fs.existsSync(CORE_ENTRY), true, "Core must ship the LSP MCP entry")
  const home = await install(t)
  const pluginRoot = path.join(home, "plugins", "cache", "omagents", "omagents", "local")
  const entry = path.join(pluginRoot, "mcp-servers", "lsp", "index.mjs")
  assert.equal(fs.existsSync(entry), true)

  const mcp = JSON.parse(fs.readFileSync(path.join(pluginRoot, ".mcp.json"), "utf8"))
  assert.deepEqual(mcp.mcpServers.lsp, { command: "node", args: [entry] })
  const raw = fs.readFileSync(path.join(pluginRoot, ".mcp.json"), "utf8")
  assert.equal(raw.includes(ROOT), false, "the Codex config must never contain a source path")
  assert.equal(
    JSON.stringify(mcp.mcpServers.lsp).includes("npx"),
    false,
    "the LSP entry never resolves through the npx cache"
  )
  assert.equal(
    JSON.stringify(mcp.mcpServers.lsp).includes("OMAGENTS_LSP_"),
    false,
    "the installer never fabricates host evidence"
  )

  const { files, bare } = assertSelfContained(entry, pluginRoot)
  assert.ok(files.length >= 12, `expected the copied LSP closure, received ${files.length}`)
  assert.ok(
    files.some((file) => file.endsWith(path.join("src", "lsp", "engine.js"))),
    "the shared engine is copied"
  )
  for (const name of [
    "lsp-config-v1.json",
    "lsp-request-v1.json",
    "lsp-result-v1.json",
    "lsp-transaction-v1.json",
  ]) {
    assert.equal(fs.existsSync(path.join(pluginRoot, "schemas", name)), true, name)
  }
  assert.ok(
    bare.has("vscode-jsonrpc/node"),
    "the production dependency closure is copied, not hoisted from the workspace"
  )
  assert.ok(
    bare
      .get("vscode-jsonrpc/node")
      .startsWith(path.join(fs.realpathSync(pluginRoot), "node_modules")),
    "the dependency resolves from the cache, never from the source checkout"
  )
})

test("the copied Codex runtime initializes, lists tools, and answers offline", async (t) => {
  const home = await install(t)
  const pluginRoot = path.join(home, "plugins", "cache", "omagents", "omagents", "local")
  const entry = path.join(pluginRoot, "mcp-servers", "lsp", "index.mjs")
  const workspace = makeTempDir(t, "omagents-lsp-codex-workspace-")
  const configHome = path.join(workspace, "home")
  const control = createControl(workspace, {
    mode: "basic",
    capabilities: { textDocumentSync: 1 },
  })
  userConfig(configHome, { fake: fakeEntry(control) })
  const env = binding({ root: workspace, home: configHome })

  const statusRequest = {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: LSP_MCP_TOOL_NAME, arguments: { action: "status" } },
  }

  // No attested binding: initialization succeeds and exposes no tool.
  const unproven = await probeEntry(t, entry, { env: {}, cwd: workspace, request: statusRequest })
  assert.equal(unproven.status, 0, unproven.stderr)
  assert.equal(unproven.stderr, "")
  assert.equal(unproven.messages.length, 3)
  assert.equal(unproven.messages[0].result.protocolVersion, "2025-06-18")
  assert.deepEqual(unproven.messages[1].result.tools, [])
  assertError(JSON.parse(unproven.messages[2].result.content[0].text), "unsupported")

  // A proven binding plus a workspace-local user configuration exposes the
  // shared closed union and answers a real call. `status` never spawns a
  // language server, so this proves the runtime itself is self-contained.
  const bound = await probeEntry(t, entry, { env, cwd: workspace, request: statusRequest })
  assert.equal(bound.status, 0, bound.stderr)
  assert.equal(bound.stderr, "")
  assert.deepEqual(
    bound.messages[1].result.tools.map((tool) => tool.name),
    [LSP_MCP_TOOL_NAME]
  )
  const sharedSchema = JSON.parse(
    fs.readFileSync(path.join(getCorePaths().root, "schemas", "lsp-request-v1.json"), "utf8")
  )
  assert.equal(
    bound.messages[1].result.tools[0].inputSchema.oneOf.length,
    sharedSchema.oneOf.length
  )
  const status = JSON.parse(bound.messages[2].result.content[0].text)
  assertOk(status)
  assert.equal(status.serverResults[0].server, "fake")
  assert.equal(control.records().length, 0, "no language server process is started")

  const capabilitiesRequest = {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: LSP_MCP_TOOL_NAME, arguments: { action: "capabilities" } },
  }

  // A real protocol call works offline against the configured server, which
  // proves the copied entry, engine, and dependency closure all load.
  const capabilities = await probeEntry(t, entry, {
    env,
    cwd: workspace,
    request: capabilitiesRequest,
  })
  assert.equal(capabilities.status, 0, capabilities.stderr)
  assert.equal(capabilities.stderr, "")
  const capabilitiesPayload = JSON.parse(
    capabilities.messages.find((message) => message.id === 3).result.content[0].text
  )
  assertOk(capabilitiesPayload)
  assert.equal(capabilitiesPayload.serverResults[0].server, "fake")

  // The copied dependency closure is what makes that call work: hiding it
  // breaks the same call instead of silently borrowing another install.
  const modules = path.join(pluginRoot, "node_modules")
  const hidden = `${modules}.hidden`
  fs.renameSync(modules, hidden)
  try {
    const broken = await probeEntry(t, entry, { env, cwd: workspace, request: capabilitiesRequest })
    const brokenPayload = broken.messages.find((message) => message.id === 3)
    assert.ok(
      broken.status !== 0 ||
        brokenPayload === undefined ||
        brokenPayload.result?.isError === true ||
        brokenPayload.error !== undefined,
      "hiding the copied closure must break the runtime"
    )
  } finally {
    fs.renameSync(hidden, modules)
  }
})

test("a relocated runtime works without the original install", async (t) => {
  const home = await install(t)
  const pluginRoot = path.join(home, "plugins", "cache", "omagents", "omagents", "local")
  // Relocate the whole install, then delete the original copy. This is a
  // complementary isolation check; the literal source-hiding experiment is the
  // disposable-fixture test below.
  const relocatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-lsp-relocated-"))
  t.after(() => fs.rmSync(relocatedRoot, { recursive: true, force: true }))
  const relocated = path.join(relocatedRoot, "local")
  fs.cpSync(pluginRoot, relocated, { recursive: true })
  fs.rmSync(pluginRoot, { recursive: true, force: true })
  const entry = path.join(relocated, "mcp-servers", "lsp", "index.mjs")
  assert.equal(fs.realpathSync(entry).includes(fs.realpathSync(ROOT)), false)

  const workspace = path.join(relocatedRoot, "workspace")
  const configHome = path.join(workspace, "home")
  fs.mkdirSync(workspace, { recursive: true })
  // A never-spawned command keeps this probe independent of any fixture.
  userConfig(configHome, {
    standalone: {
      command: process.execPath,
      args: ["-e", ""],
      documentSelector: [{ language: "typescript", scheme: "file", pattern: "**/*.ts" }],
    },
  })
  const env = binding({ root: workspace, home: configHome })
  const statusRequest = {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: LSP_MCP_TOOL_NAME, arguments: { action: "status" } },
  }

  // The child workspace has no node_modules of its own.
  const probe = await probeEntry(t, entry, { env, cwd: workspace, request: statusRequest })
  assert.equal(probe.status, 0, probe.stderr)
  assert.equal(probe.stderr, "")
  assert.deepEqual(
    probe.messages[1].result.tools.map((tool) => tool.name),
    [LSP_MCP_TOOL_NAME],
    "initialize and tools/list still succeed with the source checkout hidden"
  )
  const status = JSON.parse(probe.messages[2].result.content[0].text)
  assertOk(status)
  assert.equal(status.serverResults[0].server, "standalone")
  assert.equal(status.serverResults[0].state, "not-started")
})

test("the runtime is self-contained once a disposable source tree is removed", async (t) => {
  // Build a disposable source checkout and install tree outside the repository,
  // then delete both before anything runs. Only the materialized cache survives,
  // so an accidental absolute import of the original source cannot succeed.
  const sourceRoot = makeTempDir(t, "omagents-lsp-source-")
  const sourceCore = path.join(sourceRoot, "core")
  fs.mkdirSync(path.join(sourceCore, "mcp-servers", "lsp"), { recursive: true })
  fs.writeFileSync(
    path.join(sourceCore, "package.json"),
    JSON.stringify({ name: "@omagents/core-fixture", type: "module" }, null, 2)
  )
  for (const relativePath of LSP_RUNTIME_MODULES) {
    const source = path.join(ROOT, "packages", "core", ...relativePath.split("/"))
    const target = path.join(sourceCore, ...relativePath.split("/"))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(source, target)
  }
  for (const name of LSP_RUNTIME_SCHEMAS) {
    const target = path.join(sourceCore, "schemas", name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(path.join(ROOT, "packages", "core", "schemas", name), target)
  }
  fs.copyFileSync(CORE_ENTRY, path.join(sourceCore, "mcp-servers", "lsp", "index.mjs"))
  // The disposable install tree: the real closure, placed as the installer would.
  for (const { directory, placement } of resolveLspRuntimeDependencies({
    coreRoot: path.join(ROOT, "packages", "core"),
  })) {
    fs.cpSync(directory, path.join(sourceCore, ...placement.split("/")), { recursive: true })
  }

  const cacheRoot = path.join(makeTempDir(t, "omagents-lsp-hidecache-"), "local")
  const runtime = installCodexLspRuntime({
    corePaths: {
      root: sourceCore,
      schemasDir: path.join(sourceCore, "schemas"),
      lspMcpEntry: path.join(sourceCore, "mcp-servers", "lsp", "index.mjs"),
    },
    cacheRoot,
  })
  for (const file of [runtime.entry, ...runtime.modules, ...runtime.schemas]) {
    assert.equal(
      fs.readFileSync(file, "utf8").includes(sourceRoot),
      false,
      `${file} names the source`
    )
  }

  // Hide the disposable source checkout and its original module installation.
  fs.rmSync(sourceRoot, { recursive: true, force: true })
  assert.equal(fs.existsSync(sourceRoot), false, "the disposable source tree is gone")

  const workspace = path.join(makeTempDir(t, "omagents-lsp-hidden-workspace-"), "workspace")
  const configHome = path.join(workspace, "home")
  fs.mkdirSync(workspace, { recursive: true })
  assert.equal(fs.existsSync(path.join(workspace, "node_modules")), false)
  userConfig(configHome, {
    standalone: {
      command: process.execPath,
      args: ["-e", ""],
      documentSelector: [{ language: "typescript", scheme: "file", pattern: "**/*.ts" }],
    },
  })
  const env = binding({ root: workspace, home: configHome })
  const statusRequest = {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: LSP_MCP_TOOL_NAME, arguments: { action: "status" } },
  }

  const probe = await probeEntry(t, runtime.entry, { env, cwd: workspace, request: statusRequest })
  assert.equal(probe.status, 0, probe.stderr)
  assert.equal(probe.stderr, "")
  assert.equal(probe.messages[0].result.protocolVersion, "2025-06-18")
  assert.deepEqual(
    probe.messages[1].result.tools.map((tool) => tool.name),
    [LSP_MCP_TOOL_NAME],
    "initialize and tools/list work with the source checkout gone"
  )
  const status = JSON.parse(probe.messages[2].result.content[0].text)
  assertOk(status)
  assert.equal(status.serverResults[0].server, "standalone")
  assert.equal(status.serverResults[0].state, "not-started")

  // Negative control: an accidental absolute import of the hidden source must
  // fail, proving the experiment really removed it.
  const brokenRoot = path.join(makeTempDir(t, "omagents-lsp-broken-"), "local")
  fs.cpSync(cacheRoot, brokenRoot, { recursive: true })
  const protocol = path.join(brokenRoot, "src", "lsp", "protocol.js")
  const absoluteImport = pathToFileURL(
    path.join(sourceRoot, "core", "src", "lsp", "results.js")
  ).href
  fs.writeFileSync(
    protocol,
    `import ${JSON.stringify(absoluteImport)}\n${fs.readFileSync(protocol, "utf8")}`
  )
  const broken = await probeEntry(t, path.join(brokenRoot, "mcp-servers", "lsp", "index.mjs"), {
    env,
    cwd: workspace,
    request: statusRequest,
  })
  assert.ok(
    broken.status !== 0 || broken.messages.length === 0,
    "an absolute import of the removed source must fail"
  )
})

test("reinstalling the Codex plugin refreshes a stale copied runtime", async (t) => {
  const home = await install(t)
  const pluginRoot = path.join(home, "plugins", "cache", "omagents", "omagents", "local")
  const engine = path.join(pluginRoot, "src", "lsp", "engine.js")
  const original = fs.readFileSync(engine, "utf8")
  fs.writeFileSync(engine, "// stale runtime\n")

  await install(t, home)
  assert.equal(fs.readFileSync(engine, "utf8"), original)
  const mcp = JSON.parse(fs.readFileSync(path.join(pluginRoot, ".mcp.json"), "utf8"))
  assert.deepEqual(mcp.mcpServers.lsp.args, [
    path.join(pluginRoot, "mcp-servers", "lsp", "index.mjs"),
  ])
})
