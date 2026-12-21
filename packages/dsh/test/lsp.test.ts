/**
 * DSH native `lsp` tool contract.
 *
 * `registerDshLsp` owns no protocol: it registers one native tool over the
 * shared Core engine, conditions registration on a resolvable server, and
 * derives the invocation from the real tool-call agent. The Agent's canonical
 * workspace is required — a lexical alias, a missing header, or a symlinked
 * duplicate never becomes a second engine. Trust cannot be proven by DSH today,
 * so the project configuration layer stays off unless the host passes explicit
 * evidence.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { isSecureFileReadSupported } from "@omagents/core"

import {
  assertError,
  assertOk,
  createControl,
  FAKE_SERVER,
  makeTempDir,
  waitUntil,
  writeFile,
} from "../../core/test/fixtures/lsp/harness.js"
import { createHealthRecords } from "../dist/host/health.js"
import { setDshCapabilityDiagnostics } from "../dist/host/health.js"
import { canonicalWorkspaceRoot, registerDshLsp } from "../dist/host/register-lsp.js"

const SECURE_READS = isSecureFileReadSupported()

function createToolRegistry() {
  const definitions = new Map()
  return {
    definitions,
    register(definition) {
      definitions.set(definition.name, definition)
      return () => definitions.delete(definition.name)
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

function execFor({ sessionId = "session-dsh", cwd, origin = "local" } = {}) {
  return {
    agent: {
      id: sessionId,
      session: { id: sessionId, header: { cwd, origin } },
    },
  }
}

function recordCounts(control) {
  const records = control.records()
  return {
    startups: records.filter((entry) => entry.method === "startup").length,
    shutdowns: records.filter((entry) => entry.method === "shutdown").length,
  }
}

test("without a configured server DSH registers no lsp tool and starts no process", () => {
  const registry = createToolRegistry()
  const health = createHealthRecords(() => [])
  const root = makeTempDir({ after() {} }, "omagents-lsp-dsh-")
  try {
    const dispose = registerDshLsp({ tools: registry }, health, {
      cwd: root,
      home: path.join(root, "home"),
      env: {},
      profileId: "profile-dsh",
    })
    assert.deepEqual([...registry.definitions.keys()], [])
    assert.equal(health.tools.status, "ready")
    assert.equal(health.tools.diagnostics.length, 0)
    assert.equal(health.lsp, undefined, "no new health capability is invented")
    dispose()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("the DSH lsp tool scopes every call to the tool-call agent", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-dsh-")
  const home = path.join(root, "home")
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const control = createControl(root, {
    mode: "basic",
    capabilities: { textDocumentSync: 1, definitionProvider: true },
    definition: [
      {
        uri: pathToFileURL(file).href,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
      },
      {
        uri: "file:///etc/secret.ts",
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      },
    ],
  })
  userConfig(home, { fake: fakeEntry(control) })

  const registry = createToolRegistry()
  const health = createHealthRecords(() => [])
  const dispose = registerDshLsp({ tools: registry }, health, {
    cwd: root,
    home,
    env: {},
    profileId: "profile-dsh",
  })
  t.after(dispose)
  assert.deepEqual([...registry.definitions.keys()], ["lsp"])
  assert.equal(control.records().length, 0, "registration must not spawn a server")

  const definition = registry.definitions.get("lsp")
  assert.equal(definition.isConcurrencySafe({ action: "status" }), true)
  assert.doesNotMatch(definition.description, /\btask\s*\(|background\s*:/)

  const exec = execFor({ cwd: root })
  const result = await definition.execute(
    { action: "definition", file, position: { line: 0, character: 13 } },
    exec
  )
  if (!SECURE_READS) {
    assertError(result, "unsupported")
  } else {
    assertOk(result)
    assert.equal(result.serverResults[0].locations.length, 1)
    assert.equal(result.serverResults[0].filtered, 1)
  }

  const outsideRoot = makeTempDir(t, "omagents-lsp-dsh-outside-")
  const outsideFile = writeFile(path.join(outsideRoot, "outside.ts"), "export const outside = 1\n")
  assertError(
    await definition.execute(
      { action: "definition", file: outsideFile, position: { line: 0, character: 0 } },
      exec
    ),
    // Without descriptor-relative reads the secure-read capability check
    // precedes path authorization, so the outside file surfaces as
    // unsupported rather than unauthorized.
    SECURE_READS ? "unauthorized" : "unsupported"
  )

  for (const forged of [
    { action: "status", root: "/" },
    { action: "status", principal: { host: "dsh", sessionId: "other", profileId: "other" } },
    { action: "status", sessionId: "other" },
    { action: "status", trustedRoot: "/" },
    { action: "status", grant: { approvedPaths: ["/etc/passwd"] } },
  ]) {
    assertError(await definition.execute(forged, exec), "invalid_request")
  }

  // A host-local call without an Agent session is not a synthesized principal.
  assertError(await definition.execute({ action: "status" }, {}), "unauthorized")
  assertOk(await definition.execute({ action: "status" }, exec))

  // A missing or non-canonical Agent workspace refuses the call: the adapter
  // never borrows the process cwd or a lexical alias.
  for (const cwd of [undefined, "relative/workspace", path.join(root, "missing")]) {
    assertError(await definition.execute({ action: "status" }, execFor({ cwd })), "unauthorized")
  }
})

test("a canonical Agent workspace owns one engine across symlink and dotdot aliases", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-dsh-alias-")
  const home = path.join(root, "home")
  const control = createControl(root, { mode: "basic", capabilities: { textDocumentSync: 1 } })
  userConfig(home, { fake: fakeEntry(control) })
  fs.mkdirSync(path.join(root, "nested", "deeper"), { recursive: true })
  const symlink = path.join(root, "alias")
  fs.symlinkSync(root, symlink, process.platform === "win32" ? "junction" : "dir")
  const dotdot = path.join(root, "nested", "deeper", "..", "..")

  assert.equal(canonicalWorkspaceRoot(symlink), canonicalWorkspaceRoot(root))
  assert.equal(canonicalWorkspaceRoot(dotdot), canonicalWorkspaceRoot(root))

  const registry = createToolRegistry()
  const dispose = registerDshLsp({ tools: registry }, undefined, {
    cwd: root,
    home,
    env: {},
    profileId: "profile-dsh",
  })
  t.after(dispose)
  const definition = registry.definitions.get("lsp")
  for (const cwd of [root, symlink, dotdot, path.join(root, "nested", "..")]) {
    const result = await definition.execute({ action: "capabilities" }, execFor({ cwd }))
    assertOk(result)
  }
  assert.deepEqual(
    recordCounts(control),
    { startups: 1, shutdowns: 0 },
    "every alias resolves to the one canonical engine and connection"
  )
})

test("a project DSH server needs explicit trust evidence and preserves other tool health", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-dsh-trust-")
  const home = path.join(root, "home")
  const control = createControl(root, { mode: "basic", capabilities: { textDocumentSync: 1 } })
  projectConfig(root, { project: fakeEntry(control) })

  const untrusted = createToolRegistry()
  const disposeUntrusted = registerDshLsp({ tools: untrusted }, undefined, {
    cwd: root,
    home,
    env: {},
    profileId: "profile-dsh",
  })
  assert.deepEqual([...untrusted.definitions.keys()], [])
  disposeUntrusted()

  const registry = createToolRegistry()
  const health = createHealthRecords(() => [])
  // Another registrar already reported a Board/tool failure in this slot.
  const foreign = { code: "ERR_DSH_TOOL_REGISTRATION", message: "parallel_status unavailable" }
  setDshCapabilityDiagnostics(health, "tools", [foreign])
  const dispose = registerDshLsp({ tools: registry }, health, {
    cwd: root,
    home,
    env: {},
    profileId: "profile-dsh",
    trust: "trusted",
    commandAllowlist: [process.execPath],
  })
  t.after(dispose)
  const definition = registry.definitions.get("lsp")
  const status = await definition.execute({ action: "status" }, execFor({ cwd: root }))
  assertOk(status)
  assert.equal(status.serverResults[0].server, "project")
  assert.equal(control.records().length, 0, "status must not spawn the server")

  // The independent failure survives the successful LSP registration.
  assert.equal(health.tools.diagnostics.length, 1)
  assert.equal(health.tools.diagnostics[0].message, foreign.message)
  assert.equal(health.tools.status, "degraded")

  dispose()
  assert.equal(health.tools.diagnostics.length, 1, "disposal only removes LSP-owned evidence")
  assert.equal(health.tools.diagnostics[0].message, foreign.message)
})

test("a DSH subagent is a weaker principal and apply is never supported", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-dsh-child-")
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

  const invocations: any[] = []
  const registry = createToolRegistry()
  const dispose = registerDshLsp({ tools: registry }, undefined, {
    cwd: root,
    home,
    env: {},
    profileId: "profile-dsh",
    grantProvider: ({ invocation }: { invocation: any }) => {
      invocations.push(invocation)
      return undefined
    },
  })
  t.after(dispose)
  const definition = registry.definitions.get("lsp")

  assertOk(await definition.execute({ action: "status" }, execFor({ cwd: root })))
  assert.equal(invocations.at(-1).principal.kind, "local")

  assertOk(
    await definition.execute(
      { action: "status" },
      execFor({ cwd: root, sessionId: "child-session", origin: "subagent" })
    )
  )
  assert.equal(invocations.at(-1).principal.kind, "subagent")
  assert.equal(invocations.at(-1).principal.sessionId, "child-session")

  const preview = await definition.execute(
    { action: "format", apply: false, file, options: { tabSize: 2, insertSpaces: true } },
    execFor({ cwd: root })
  )
  if (!SECURE_READS) {
    assertError(preview, "unsupported")
    return
  }
  assertOk(preview)

  // One host process shares one engine per workspace, so the token itself must
  // carry the principal: a subagent never inherits a parent's approval.
  const childApply = await definition.execute(
    { action: "format", apply: true, applyToken: preview.applyToken },
    execFor({ cwd: root, sessionId: "child-session", origin: "subagent" })
  )
  assertError(childApply, "unauthorized")

  const applied = await definition.execute(
    { action: "format", apply: true, applyToken: preview.applyToken },
    execFor({ cwd: root })
  )
  assertError(applied, "unsupported")
  assert.equal(fs.readFileSync(file, "utf8"), "const value=1\n")
})

test("a concurrent DSH configuration change creates exactly one replacement engine", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-dsh-generation-")
  const home = path.join(root, "home")
  const first = createControl(
    root,
    { mode: "basic", capabilities: { textDocumentSync: 1 } },
    "first"
  )
  const second = createControl(
    root,
    { mode: "basic", capabilities: { textDocumentSync: 1 } },
    "second"
  )
  userConfig(home, { fake: fakeEntry(first) })
  const registry = createToolRegistry()
  const dispose = registerDshLsp({ tools: registry }, undefined, {
    cwd: root,
    home,
    env: {},
    profileId: "profile-dsh",
  })
  t.after(dispose)
  const definition = registry.definitions.get("lsp")
  assertOk(await definition.execute({ action: "capabilities" }, execFor({ cwd: root })))
  assert.deepEqual(recordCounts(first), { startups: 1, shutdowns: 0 })

  userConfig(home, { fake: fakeEntry(second) })
  const results = await Promise.all(
    [0, 1].map(() => definition.execute({ action: "capabilities" }, execFor({ cwd: root })))
  )
  for (const result of results) assertOk(result)
  assert.deepEqual(recordCounts(first), { startups: 1, shutdowns: 1 })
  await waitUntil(() => recordCounts(second).startups === 1, {
    message: "one replacement language server",
  })
  assertOk(await definition.execute({ action: "capabilities" }, execFor({ cwd: root })))
  assert.deepEqual(recordCounts(second), { startups: 1, shutdowns: 0 })
})

test("DSH disposal during a replacement never resurrects an engine", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-dsh-dispose-race-")
  const home = path.join(root, "home")
  const first = createControl(
    root,
    { mode: "basic", capabilities: { textDocumentSync: 1 } },
    "first"
  )
  const second = createControl(
    root,
    { mode: "basic", capabilities: { textDocumentSync: 1 } },
    "second"
  )
  userConfig(home, { fake: fakeEntry(first) })
  const registry = createToolRegistry()
  const dispose = registerDshLsp({ tools: registry }, undefined, {
    cwd: root,
    home,
    env: {},
    profileId: "profile-dsh",
  })
  const definition = registry.definitions.get("lsp")
  assertOk(await definition.execute({ action: "capabilities" }, execFor({ cwd: root })))

  userConfig(home, { fake: fakeEntry(second) })
  const racing = definition.execute({ action: "capabilities" }, execFor({ cwd: root }))
  dispose()
  const outcome = await racing
  assert.equal(outcome.ok, false, "the call must not succeed through a resurrected engine")
  assert.equal(recordCounts(second).startups, 0, "no engine is created after disposal")
  await waitUntil(() => recordCounts(first).shutdowns === 1, {
    message: "the started language server to shut down",
  })
  assert.deepEqual(recordCounts(first), { startups: 1, shutdowns: 1 })
  assert.deepEqual(recordCounts(second), { startups: 0, shutdowns: 0 })
})

test("disposing the DSH lsp registration unregisters the tool and closes the engine", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-dsh-disposed-")
  const home = path.join(root, "home")
  const control = createControl(root, { mode: "basic", capabilities: { textDocumentSync: 1 } })
  userConfig(home, { fake: fakeEntry(control) })
  const registry = createToolRegistry()
  const dispose = registerDshLsp({ tools: registry }, undefined, {
    cwd: root,
    home,
    env: {},
    profileId: "profile-dsh",
  })
  const definition = registry.definitions.get("lsp")
  assertOk(await definition.execute({ action: "status" }, execFor({ cwd: root })))
  dispose()
  dispose()
  assert.equal(registry.definitions.size, 0)
  assertError(
    await definition.execute({ action: "status" }, execFor({ cwd: root })),
    "server_error"
  )
})

test("the DSH engine registry evicts and shuts down the LRU root at its explicit bound", async (t) => {
  const firstRoot = makeTempDir(t, "omagents-lsp-dsh-pool-first-")
  const secondRoot = makeTempDir(t, "omagents-lsp-dsh-pool-second-")
  const home = path.join(firstRoot, "home")
  const first = createControl(firstRoot, {
    mode: "basic",
    capabilities: { textDocumentSync: 1 },
  })
  const second = createControl(secondRoot, {
    mode: "basic",
    capabilities: { textDocumentSync: 1 },
  })
  userConfig(home, { fake: fakeEntry(first) })
  const registry = createToolRegistry()
  const dispose = registerDshLsp({ tools: registry }, undefined, {
    cwd: firstRoot,
    home,
    env: {},
    profileId: "profile-dsh",
    enginePoolLimits: { maxEngines: 1, idleMs: 0 },
  })
  t.after(dispose)
  const definition = registry.definitions.get("lsp")
  assertOk(await definition.execute({ action: "capabilities" }, execFor({ cwd: firstRoot })))
  assert.deepEqual(recordCounts(first), { startups: 1, shutdowns: 0 })

  userConfig(home, { fake: fakeEntry(second) })
  assertOk(await definition.execute({ action: "capabilities" }, execFor({ cwd: secondRoot })))
  assert.deepEqual(recordCounts(first), { startups: 1, shutdowns: 1 })
  assert.deepEqual(recordCounts(second), { startups: 1, shutdowns: 0 })
})
