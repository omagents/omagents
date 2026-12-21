/**
 * Pi `lsp` adapter contract.
 *
 * The adapter is a thin host binding over the shared Core engine. Registration
 * happens from the host's real session lifecycle (`session_start`), so project
 * trust is proven by the actual context before a project configuration can
 * activate, and a workspace without a server exposes no tool and starts no
 * process. The model request never carries a principal, root, or grant, and a
 * real host without a proven secure mutation capability previews but never
 * applies.
 */

import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { test } from "node:test"

import * as core from "@omagents/core"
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
import { setupPiLsp } from "../src/lsp.js"

const SECURE_READS = isSecureFileReadSupported()

function createFakePi() {
  const tools = {}
  return {
    tools,
    registerTool(definition) {
      tools[definition.name] = definition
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

function piContext({ sessionId = "session-pi", cwd, trusted = false } = {}) {
  return {
    cwd,
    sessionManager: { getSessionId: () => sessionId },
    isProjectTrusted: () => trusted,
  }
}

function textOf(result) {
  return JSON.parse(result.content[0].text)
}

async function runTool(tool, args, ctx, signal) {
  return textOf(await tool.execute("call-1", args, signal, undefined, ctx))
}

function recordCounts(control) {
  const records = control.records()
  return {
    startups: records.filter((entry) => entry.method === "startup").length,
    shutdowns: records.filter((entry) => entry.method === "shutdown").length,
  }
}

test("no tool exists before a session, and none when the session workspace has no server", async (t) => {
  const root = makeTempDir(t)
  const home = path.join(root, "home")
  const pi = createFakePi()
  const lsp = setupPiLsp(pi, { home, env: {}, profileId: "profile-pi" })
  assert.deepEqual(Object.keys(pi.tools), [], "no tool before a real session context")
  assert.equal(await lsp.sessionStart(piContext({ cwd: root })), false)
  assert.deepEqual(Object.keys(pi.tools), [])
  await lsp.dispose()
})

test("the Pi lsp tool derives authority from the host context, not the request", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-pi-")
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

  const pi = createFakePi()
  const lsp = setupPiLsp(pi, { home, env: {}, profileId: "profile-pi" })
  t.after(() => lsp.dispose())
  const ctx = piContext({ cwd: root })
  assert.equal(await lsp.sessionStart(ctx), true)
  assert.deepEqual(Object.keys(pi.tools), ["lsp"])
  const tool = pi.tools.lsp
  assert.equal(typeof tool.description, "string")
  assert.equal(tool.parameters.type, "object")
  assert.equal(control.records().length, 0, "registration must not spawn a server")

  const result = await runTool(
    tool,
    { action: "definition", file, position: { line: 0, character: 13 } },
    ctx
  )
  if (!SECURE_READS) {
    assertError(result, "unsupported")
  } else {
    assertOk(result)
    assert.equal(result.serverResults[0].locations.length, 1)
    assert.equal(result.serverResults[0].filtered, 1)
  }

  const outsideRoot = makeTempDir(t, "omagents-lsp-pi-outside-")
  const outsideFile = writeFile(path.join(outsideRoot, "outside.ts"), "export const outside = 1\n")
  assertError(
    await runTool(
      tool,
      { action: "definition", file: outsideFile, position: { line: 0, character: 0 } },
      ctx
    ),
    // Without descriptor-relative reads the secure-read capability check
    // precedes path authorization, so the outside file surfaces as
    // unsupported rather than unauthorized.
    SECURE_READS ? "unauthorized" : "unsupported"
  )

  // A model-supplied principal/root/session/grant is never authority; the
  // closed shared schema rejects every one of them before any read.
  for (const forged of [
    { action: "status", root: "/" },
    { action: "status", principal: { host: "pi", sessionId: "other", profileId: "other" } },
    { action: "status", sessionId: "other" },
    { action: "status", trustedRoot: "/" },
    { action: "status", grant: { approvedPaths: ["/etc/passwd"] } },
    { action: "recovery", decision: "accept", transactionId: "0".repeat(32), grant: {} },
  ]) {
    assertError(await runTool(tool, forged, ctx), "invalid_request")
  }

  const anonymous = await runTool(tool, { action: "status" }, { cwd: root })
  assertError(anonymous, "unauthorized")
  assert.equal(anonymous.action, "status", "the local refusal keeps the requested action")

  const noWorkspace = await runTool(
    tool,
    { action: "status" },
    {
      ...ctx,
      cwd: "relative/workspace",
    }
  )
  assertError(noWorkspace, "unauthorized")
})

test("a missing Pi host grant is evaluated as unknown evidence, never synthesized", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-pi-grant-evidence-")
  const home = path.join(root, "home")
  const control = createControl(root, { mode: "basic", capabilities: { textDocumentSync: 1 } })
  userConfig(home, { fake: fakeEntry(control) })

  const evaluations = []
  const evaluatingCore = {
    ...core,
    evaluateEvidence(requirements, evidence) {
      const result = core.evaluateEvidence(requirements, evidence)
      if (requirements.anyOf?.includes("lsp:mutation-grant")) {
        evaluations.push({ requirements, evidence, result })
      }
      return result
    },
  }
  const pi = createFakePi()
  const lsp = setupPiLsp(pi, { home, env: {}, profileId: "profile-pi", core: evaluatingCore })
  t.after(() => lsp.dispose())
  const ctx = piContext({ cwd: root })
  assert.equal(await lsp.sessionStart(ctx), true)
  assertOk(await runTool(pi.tools.lsp, { action: "status" }, ctx))

  assert.equal(evaluations.length, 1, "the adapter routes its grant through the evaluator")
  assert.deepEqual(evaluations[0].requirements, {
    anyOf: ["lsp:mutation-grant", "lsp:recovery-grant"],
  })
  assert.deepEqual(evaluations[0].evidence, { lsp: {} })
  assert.equal(evaluations[0].result.status, "unknown")
})

test("a project Pi server registers only after the session proves trust", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-pi-trust-")
  const home = path.join(root, "home")
  const control = createControl(root, { mode: "basic", capabilities: { textDocumentSync: 1 } })
  projectConfig(root, { project: fakeEntry(control) })
  const commandAllowlist = [process.execPath]

  // Untrusted session: the project layer is never read, so no tool appears.
  const untrustedPi = createFakePi()
  const untrusted = setupPiLsp(untrustedPi, {
    home,
    env: {},
    profileId: "profile-pi",
    commandAllowlist,
  })
  assert.equal(await untrusted.sessionStart(piContext({ cwd: root })), false)
  assert.deepEqual(Object.keys(untrustedPi.tools), [])
  await untrusted.dispose()

  // Trusted session: registration happens now, from the real context.
  const pi = createFakePi()
  const lsp = setupPiLsp(pi, {
    home,
    env: {},
    profileId: "profile-pi",
    commandAllowlist,
  })
  t.after(() => lsp.dispose())
  assert.deepEqual(Object.keys(pi.tools), [], "no registration before the session")
  assert.equal(await lsp.sessionStart(piContext({ cwd: root, trusted: true })), true)
  assert.deepEqual(Object.keys(pi.tools), ["lsp"])

  const status = await runTool(
    pi.tools.lsp,
    { action: "status" },
    piContext({ cwd: root, trusted: true })
  )
  assertOk(status)
  assert.equal(status.serverResults[0].server, "project")
  assert.equal(control.records().length, 0, "status must not spawn the server")

  // A later session that loses trust fails closed instead of using the project
  // server it no longer approves.
  assertError(
    await runTool(pi.tools.lsp, { action: "status" }, piContext({ cwd: root, trusted: false })),
    "not_configured"
  )
})

test("a Pi child session is a distinct principal and writes need a proven capability", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-pi-child-")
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

  // A Pi child session is a separate process: it owns the same read capability
  // but a different, strictly weaker principal.
  const parentInvocations = []
  const parent = createFakePi()
  const parentLsp = setupPiLsp(parent, {
    home,
    env: {},
    profileId: "profile-pi",
    grantProvider: ({ invocation }) => {
      parentInvocations.push(invocation)
      return undefined
    },
  })
  t.after(() => parentLsp.dispose())
  const childInvocations = []
  const child = createFakePi()
  const childLsp = setupPiLsp(child, {
    home,
    env: { OMAGENTS_PI_ROLE: "subagent" },
    profileId: "profile-pi",
    grantProvider: ({ invocation }) => {
      childInvocations.push(invocation)
      return undefined
    },
  })
  t.after(() => childLsp.dispose())

  const parentCtx = piContext({ cwd: root })
  assert.equal(await parentLsp.sessionStart(parentCtx), true)
  assert.equal(await childLsp.sessionStart(parentCtx), true)
  assert.deepEqual(Object.keys(child.tools), ["lsp"])

  assertOk(await runTool(child.tools.lsp, { action: "status" }, parentCtx))
  assert.equal(childInvocations.at(-1).principal.kind, "subagent")
  assert.equal(childInvocations.at(-1).principal.sessionId, "session-pi")

  const preview = await runTool(
    parent.tools.lsp,
    {
      action: "format",
      apply: false,
      file,
      options: { tabSize: 2, insertSpaces: true },
    },
    parentCtx
  )
  assert.equal(parentInvocations.at(-1).principal.kind, "local")
  if (!SECURE_READS) {
    assertError(preview, "unsupported")
    return
  }
  assertOk(preview)
  assert.match(preview.applyToken, /^[A-Za-z0-9_-]{16,}$/)

  // A separate process never reaches another process's preview: the token is
  // unknown here instead of being silently usable across principals.
  const crossProcess = await runTool(
    child.tools.lsp,
    { action: "format", apply: true, applyToken: preview.applyToken },
    parentCtx
  )
  assertError(crossProcess, "token_invalid")

  const applied = await runTool(
    parent.tools.lsp,
    { action: "format", apply: true, applyToken: preview.applyToken },
    parentCtx
  )
  assertError(applied, "unsupported")
  assert.equal(fs.readFileSync(file, "utf8"), "const value=1\n", "apply never touched the file")
  assert.deepEqual(
    fs
      .readdirSync(path.join(root, ".omagents", "lsp", "transactions"))
      .filter((name) => name.endsWith(".json")),
    [],
    "no durable transaction is created for an unprovable mutation"
  )
})

test("a concurrent configuration change creates exactly one replacement engine", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-pi-generation-")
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

  const pi = createFakePi()
  const lsp = setupPiLsp(pi, { home, env: {}, profileId: "profile-pi" })
  t.after(() => lsp.dispose())
  const ctx = piContext({ cwd: root })
  await lsp.sessionStart(ctx)
  const tool = pi.tools.lsp
  const initial = textOf(
    await tool.execute("t", { action: "capabilities" }, undefined, undefined, ctx)
  )
  assertOk(initial)
  assert.deepEqual(recordCounts(first), { startups: 1, shutdowns: 0 })

  // Two calls race a configuration-generation change. A serialized replacement
  // creates one new engine; the unserialized variant created two.
  userConfig(home, { fake: fakeEntry(second) })
  const results = await Promise.all(
    [0, 1].map((index) =>
      tool.execute(`t-race-${index}`, { action: "capabilities" }, undefined, undefined, ctx)
    )
  )
  for (const result of results) assertOk(textOf(result))
  assert.deepEqual(recordCounts(first), { startups: 1, shutdowns: 1 })
  await waitUntil(() => recordCounts(second).startups === 1, {
    message: "one replacement language server",
  })

  const settled = textOf(
    await tool.execute("t-settled", { action: "capabilities" }, undefined, undefined, ctx)
  )
  assertOk(settled)
  assert.deepEqual(recordCounts(second), { startups: 1, shutdowns: 0 })
})

test("disposal during engine replacement never resurrects an engine", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-pi-dispose-race-")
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

  const pi = createFakePi()
  const lsp = setupPiLsp(pi, { home, env: {}, profileId: "profile-pi" })
  const ctx = piContext({ cwd: root })
  await lsp.sessionStart(ctx)
  const tool = pi.tools.lsp
  assertOk(textOf(await tool.execute("t", { action: "capabilities" }, undefined, undefined, ctx)))

  userConfig(home, { fake: fakeEntry(second) })
  const racing = tool.execute("t-race", { action: "capabilities" }, undefined, undefined, ctx)
  await lsp.dispose()
  const outcome = textOf(await racing)
  assert.equal(outcome.ok, false, "the call must not succeed through a resurrected engine")
  assert.equal(recordCounts(second).startups, 0, "no engine is created after disposal")

  // Every language server that did start is shut down: no leaked process.
  await waitUntil(() => recordCounts(first).shutdowns === 1, {
    message: "the started language server to shut down",
  })
  assert.deepEqual(recordCounts(first), { startups: 1, shutdowns: 1 })
  assert.deepEqual(recordCounts(second), { startups: 0, shutdowns: 0 })
})

test("disposing the Pi lsp registration shuts the engine down", async (t) => {
  const root = makeTempDir(t, "omagents-lsp-pi-disposed-")
  const home = path.join(root, "home")
  const control = createControl(root, { mode: "basic", capabilities: { textDocumentSync: 1 } })
  userConfig(home, { fake: fakeEntry(control) })
  const pi = createFakePi()
  const lsp = setupPiLsp(pi, { home, env: {}, profileId: "profile-pi" })
  const ctx = piContext({ cwd: root })
  await lsp.sessionStart(ctx)
  const tool = pi.tools.lsp
  assertOk(await runTool(tool, { action: "status" }, ctx))
  await lsp.dispose()
  assertError(await runTool(tool, { action: "status" }, ctx), "server_error")
})

test("the Pi engine registry evicts and shuts down the LRU root at its explicit bound", async (t) => {
  const firstRoot = makeTempDir(t, "omagents-lsp-pi-pool-first-")
  const secondRoot = makeTempDir(t, "omagents-lsp-pi-pool-second-")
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
  const pi = createFakePi()
  const lsp = setupPiLsp(pi, {
    home,
    env: {},
    profileId: "profile-pi",
    enginePoolLimits: { maxEngines: 1, idleMs: 0 },
  })
  t.after(() => lsp.dispose())
  await lsp.sessionStart(piContext({ cwd: firstRoot }))
  assertOk(await runTool(pi.tools.lsp, { action: "capabilities" }, piContext({ cwd: firstRoot })))
  assert.deepEqual(recordCounts(first), { startups: 1, shutdowns: 0 })

  userConfig(home, { fake: fakeEntry(second) })
  assertOk(await runTool(pi.tools.lsp, { action: "capabilities" }, piContext({ cwd: secondRoot })))
  assert.deepEqual(recordCounts(first), { startups: 1, shutdowns: 1 })
  assert.deepEqual(recordCounts(second), { startups: 1, shutdowns: 0 })
})
