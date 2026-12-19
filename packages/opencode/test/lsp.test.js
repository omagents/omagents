import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"

import { isSecureFileReadSupported, loadLspRequestSchema } from "@omagents/core"
import {
  assertError,
  assertOk,
  createControl,
  FAKE_SERVER,
  makeTempDir,
  writeFile,
} from "../../core/test/fixtures/lsp/harness.js"
import { lspToolInputSchema, setupOpenCodeLsp } from "../src/lsp.js"

const SECURE_READS = isSecureFileReadSupported()

function userConfig(home, servers) {
  writeFile(
    path.join(home, ".omagents", "lsp.json"),
    JSON.stringify({ schemaVersion: 1, servers }, null, 2)
  )
}

function fakeEntry(control, root) {
  return {
    command: process.execPath,
    args: [FAKE_SERVER, "--control", control.controlPath],
    documentSelector: [{ language: "typescript", scheme: "file", pattern: "**/*.ts" }],
  }
}

function contextFor(root, { home, evidence, profileId = "profile-opencode" } = {}) {
  const tools = []
  const ctx = {
    location: { directory: root },
    tool: {
      async transform(apply) {
        apply({ add: (tool) => tools.push(tool) })
      },
    },
    omagents: {
      home,
      profileId,
      ...(evidence === undefined ? {} : { lspEvidence: evidence }),
    },
  }
  return { ctx, tools }
}

function toolContext(sessionID, signal) {
  return { sessionID, ...(signal === undefined ? {} : { signal }) }
}

test("without a configured server OpenCode registers no lsp tool and starts no process", async (t) => {
  const root = makeTempDir(t)
  const home = path.join(root, "home")
  const { ctx, tools } = contextFor(root, { home, evidence: { trust: "untrusted" } })
  const dispose = await setupOpenCodeLsp(ctx)
  assert.deepEqual(tools, [])
  assert.equal(typeof dispose, "function")
  await dispose()
})

test("the registered tool uses the closed Core request union", () => {
  const schema = lspToolInputSchema()
  const request = loadLspRequestSchema()
  assert.equal(schema.type, "object")
  assert.deepEqual(
    schema.oneOf.map((branch) => branch.properties.action.const).sort(),
    request.oneOf.map((branch) => branch.properties.action.const).sort()
  )
  for (const branch of schema.oneOf) {
    assert.equal(branch.additionalProperties, false)
  }
})

test("an OpenCode tool executes navigation under an out-of-band invocation", async (t) => {
  const root = makeTempDir(t)
  const home = path.join(root, "home")
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const control = createControl(root, {
    mode: "basic",
    capabilities: { textDocumentSync: 1, definitionProvider: true },
    definition: [
      {
        uri: `file://${file.split(path.sep).join("/")}`,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
      },
      {
        uri: "file:///etc/secret.ts",
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      },
    ],
  })
  userConfig(home, { fake: fakeEntry(control, root) })
  const { ctx, tools } = contextFor(root, { home, evidence: { trust: "untrusted" } })
  const dispose = await setupOpenCodeLsp(ctx)
  t.after(dispose)
  assert.equal(tools.length, 1)
  assert.equal(tools[0].name, "lsp")
  assert.equal(control.records().length, 0, "registration must not spawn a server")

  const result = JSON.parse(
    (
      await tools[0].execute(
        { action: "definition", file, position: { line: 0, character: 13 } },
        toolContext("session-1")
      )
    ).content
  )
  if (!SECURE_READS) {
    assert.equal(result.ok, false)
    assert.equal(result.error.code, "unsupported")
    return
  }
  assertOk(result)
  assert.equal(result.serverResults[0].locations.length, 1)
  assert.equal(result.serverResults[0].filtered, 1)

  const outsideRoot = makeTempDir(t, "omagents-lsp-opencode-outside-")
  const outsideFile = writeFile(path.join(outsideRoot, "outside.ts"), "export const outside = 1\n")
  const outside = JSON.parse(
    (
      await tools[0].execute(
        { action: "definition", file: outsideFile, position: { line: 0, character: 0 } },
        toolContext("session-1")
      )
    ).content
  )
  assertError(outside, "unauthorized")

  for (const [request, action] of [
    [{ action: "status" }, "status"],
    [{ action: "definition", file, position: { line: 0, character: 0 } }, "definition"],
  ]) {
    const anonymous = JSON.parse((await tools[0].execute(request, {})).content)
    assertError(anonymous, "unauthorized")
    assert.equal(anonymous.action, action, "the local error keeps the requested action")
  }
})

test("a project OpenCode LSP server requires trust and an approved command", async (t) => {
  const root = makeTempDir(t)
  const home = path.join(root, "home")
  fs.mkdirSync(home, { recursive: true })
  const control = createControl(root, {
    mode: "basic",
    capabilities: { textDocumentSync: 1 },
  })
  writeFile(
    path.join(root, ".omagents", "lsp.json"),
    JSON.stringify({
      schemaVersion: 1,
      servers: { project: fakeEntry(control, root) },
    })
  )

  const untrusted = contextFor(root, { home, evidence: { trust: "untrusted" } })
  const disposeUntrusted = await setupOpenCodeLsp(untrusted.ctx)
  assert.deepEqual(untrusted.tools, [])
  await disposeUntrusted()

  const denied = contextFor(root, {
    home,
    evidence: { trust: "trusted", commandAllowlist: ["/usr/bin/other"] },
  })
  const disposeDenied = await setupOpenCodeLsp(denied.ctx)
  assert.deepEqual(denied.tools, [])
  await disposeDenied()

  const trusted = contextFor(root, {
    home,
    evidence: { trust: "trusted", commandAllowlist: [process.execPath] },
  })
  const disposeTrusted = await setupOpenCodeLsp(trusted.ctx)
  t.after(disposeTrusted)
  assert.equal(trusted.tools.length, 1)
})

test("disposing the OpenCode registration shuts the engine down", async (t) => {
  const root = makeTempDir(t)
  const home = path.join(root, "home")
  const control = createControl(root, {
    mode: "basic",
    capabilities: { textDocumentSync: 1 },
    serverInfo: { name: "fake", version: "1" },
  })
  userConfig(home, { fake: fakeEntry(control, root) })
  const { ctx, tools } = contextFor(root, { home, evidence: { trust: "untrusted" } })
  const dispose = await setupOpenCodeLsp(ctx)
  const status = JSON.parse(
    (await tools[0].execute({ action: "capabilities" }, toolContext("session-1"))).content
  )
  assertOk(status)
  await dispose()
  const after = JSON.parse(
    (await tools[0].execute({ action: "capabilities" }, toolContext("session-1"))).content
  )
  assert.equal(after.ok, false)
  assert.equal(after.error.code, "server_error")
})
