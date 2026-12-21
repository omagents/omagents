import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"

import {
  authorizeLspPath,
  createLspEngine,
  isSecureFileReadSupported,
  loadLspRequestSchema,
  LSP_ACTIONS,
  LSP_LIMITS,
  openAuthorizedFile,
  readAuthorizedFile,
  resolveLspConfig,
} from "../src/index.js"
import { BoundedMessageReader, createProtocolClient } from "../src/lsp/protocol.js"
import {
  decodeDocument,
  matchesDocumentSelector,
  offsetToPosition,
  pathToFileUri,
  positionToOffset,
} from "../src/lsp/documents.js"
import {
  assertError,
  assertOk,
  createControl,
  fakeServer,
  fakeTypescriptProject,
  makeInvocation,
  makeTempDir,
  typescriptLanguageServer,
  typescriptV6,
  typescriptV7,
  waitUntil,
  writeFile,
} from "./fixtures/lsp/harness.js"

const RANGE = { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }
const SECURE_READS = isSecureFileReadSupported()

const BASE_ENV = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  LANG: "C",
  SECRET_TOKEN: "do-not-inherit",
  NODE_OPTIONS: "--require /tmp/evil.js",
}

function engineFor(
  root,
  servers,
  { limits = {}, env = { base: BASE_ENV }, createClient, config = {} } = {}
) {
  return createLspEngine({
    root,
    servers,
    env,
    evidence: { trust: "trusted" },
    config,
    ...(createClient === undefined ? {} : { createClient }),
    limits: {
      initializeTimeoutMs: 10000,
      requestTimeoutMs: 5000,
      shutdownGraceMs: 500,
      shutdownExitMs: 2000,
      idleMs: 0,
      ...limits,
    },
  })
}

function basicControl(root, overrides = {}) {
  return createControl(root, {
    mode: "basic",
    capabilities: {
      textDocumentSync: 1,
      definitionProvider: true,
      typeDefinitionProvider: true,
      implementationProvider: true,
      referencesProvider: true,
      hoverProvider: true,
      documentSymbolProvider: true,
      workspaceSymbolProvider: true,
      diagnosticProvider: { interFileDependencies: true, workspaceDiagnostics: false },
    },
    definition: [],
    references: [],
    hover: null,
    documentSymbol: [],
    workspaceSymbol: [],
    ...overrides,
  })
}

test("LSP action union is the Task 10 preview/apply set and stays closed", () => {
  assert.deepEqual(
    [...LSP_ACTIONS],
    [
      "diagnostics",
      "definition",
      "type_definition",
      "implementation",
      "references",
      "hover",
      "symbols",
      "status",
      "capabilities",
      "reload",
      "format",
      "rename",
      "rename_file",
      "code_actions",
      "recovery",
    ]
  )
  const schema = loadLspRequestSchema()
  const actions = [...new Set(schema.oneOf.map((branch) => branch.properties.action.const))].sort()
  assert.deepEqual(actions, [...LSP_ACTIONS].sort())
  for (const branch of schema.oneOf) {
    assert.equal(branch.additionalProperties, false, "request branches must be closed")
    assert.ok(branch.required.includes("action"))
  }
})

test("the result union covers every read action with closed success and failure branches", () => {
  const schema = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, "../schemas/lsp-result-v1.json"), "utf8")
  )
  const actions = [...new Set(schema.oneOf.map((branch) => branch.properties.action.const))].sort()
  assert.deepEqual(actions, [...LSP_ACTIONS].sort())
  for (const action of LSP_ACTIONS) {
    const branches = schema.oneOf.filter((branch) => branch.properties.action.const === action)
    assert.equal(branches.length, 2, `${action} needs exactly one success and one failure branch`)
    const success = branches.find((branch) => branch.properties.ok.const === true)
    const failureBranch = branches.find((branch) => branch.properties.ok.const === false)
    assert.ok(success, `${action} has no success branch`)
    assert.ok(failureBranch, `${action} has no failure branch`)
    for (const key of ["serverResults", "truncated"]) {
      assert.ok(success.required.includes(key), `${action} success must require ${key}`)
    }
    assert.equal(success.additionalProperties, false)
    assert.equal(failureBranch.additionalProperties, false)
    assert.deepEqual(Object.keys(failureBranch.properties).sort(), [
      "action",
      "error",
      "ok",
      "schemaVersion",
    ])
  }
  const errorCodes = schema.$defs.error.properties.code.enum
  assert.ok(errorCodes.includes("unauthorized"))
  assert.ok(errorCodes.includes("frame_too_large"))
  assert.ok(errorCodes.includes("cursor_expired"))
  assert.equal(errorCodes.includes("applied"), false, "no apply result belongs to this task")
})

test("no configured or reliably detected binary creates no engine and no process", async (t) => {
  const root = makeTempDir(t)
  const marker = path.join(root, "spawned.marker")
  fakeTypescriptProject(root, { version: "8.0.0" })
  // A future version must never be executed, even when a plausible binary exists.
  writeFile(
    path.join(root, "node_modules", "typescript", "bin", "tsc"),
    `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned")\n`
  )
  const resolved = resolveLspConfig({
    root,
    home: path.join(root, "home"),
    env: { PATH: process.env.PATH },
    evidence: { trust: "trusted" },
  })
  assert.equal(resolved.servers.length, 0, "unknown TypeScript versions must not spawn")
  assert.deepEqual(
    resolved.diagnostics.map((entry) => entry.code),
    ["ERR_LSP_TYPESCRIPT_VERSION_UNSUPPORTED"]
  )
  await sleep(100)
  assert.equal(fs.existsSync(marker), false)

  assert.throws(
    () => createLspEngine({ root, servers: [], env: { base: BASE_ENV } }),
    (error) => error.code === "ERR_LSP_NOT_CONFIGURED"
  )
})

test("configuration merges defaults, user, and trusted project layers with closed DocumentFilters", (t) => {
  const root = makeTempDir(t)
  const home = path.join(root, "home")
  const server = (command) => ({
    command,
    args: ["--stdio"],
    documentSelector: [{ language: "typescript", scheme: "file", pattern: "**/*.{ts,tsx}" }],
  })
  writeFile(
    path.join(home, ".omagents", "lsp.json"),
    JSON.stringify({
      schemaVersion: 1,
      servers: { typescript: server(process.execPath), other: server(process.execPath) },
      diagnosticsOnWrite: false,
      formatOnWrite: true,
    })
  )
  writeFile(
    path.join(root, ".omagents", "lsp.json"),
    JSON.stringify({
      schemaVersion: 1,
      servers: { typescript: server(process.execPath) },
      diagnosticsOnWrite: true,
      deduplicateDiagnostics: false,
    })
  )
  const trusted = resolveLspConfig({
    root,
    home,
    env: { PATH: process.env.PATH },
    evidence: { trust: "trusted", commandAllowlist: [process.execPath] },
  })
  assert.deepEqual(trusted.servers.map((entry) => entry.name).sort(), ["other", "typescript"])
  assert.equal(trusted.config.formatOnWrite, true)
  assert.equal(trusted.config.diagnosticsOnWrite, true)
  assert.equal(trusted.config.deduplicateDiagnostics, false)
  assert.equal(trusted.servers.find((entry) => entry.name === "typescript").kind, "project")

  const untrusted = resolveLspConfig({
    root,
    home,
    env: { PATH: process.env.PATH },
    evidence: { trust: "untrusted" },
  })
  assert.deepEqual(untrusted.servers.map((entry) => entry.name).sort(), ["other", "typescript"])
  assert.equal(untrusted.servers.find((entry) => entry.name === "typescript").kind, "user")
  assert.equal(untrusted.config.formatOnWrite, true)
  assert.equal(untrusted.config.diagnosticsOnWrite, false)

  assert.equal(
    matchesDocumentSelector(path.join(root, "src", "a.tsx"), {
      language: "typescript",
      scheme: "file",
      pattern: "**/*.{ts,tsx}",
    }),
    false,
    "a .tsx document is typescriptreact, not typescript"
  )
  assert.equal(
    matchesDocumentSelector(path.join(root, "src", "a.tsx"), {
      language: "typescriptreact",
      scheme: "file",
      pattern: "**/*.{ts,tsx}",
    }),
    true
  )
  assert.equal(
    matchesDocumentSelector(path.join(root, "src", "a.js"), {
      language: "typescript",
      pattern: "**/*.{ts,tsx}",
    }),
    false
  )
  assert.equal(matchesDocumentSelector(path.join(root, "a.ts"), { pattern: "**/*.ts" }), true)

  const badHome = path.join(root, "bad-home")
  writeFile(
    path.join(badHome, ".omagents", "lsp.json"),
    JSON.stringify({ schemaVersion: 1, servers: { bad: { command: "" } } })
  )
  const invalid = resolveLspConfig({
    root,
    home: badHome,
    env: { PATH: process.env.PATH },
    evidence: { trust: "untrusted" },
  })
  assert.equal(invalid.servers.length, 0)
  assert.equal(invalid.diagnostics[0].code, "ERR_LSP_CONFIG_INVALID")
})

test("a project server requires trust and an approved command allowlist", (t) => {
  const root = makeTempDir(t)
  const home = path.join(root, "home")
  writeFile(
    path.join(root, ".omagents", "lsp.json"),
    JSON.stringify({
      schemaVersion: 1,
      servers: {
        project: {
          command: process.execPath,
          documentSelector: [{ language: "typescript", pattern: "**/*.ts" }],
        },
      },
    })
  )
  const untrusted = resolveLspConfig({ root, home, env: {}, evidence: { trust: "unknown" } })
  assert.equal(untrusted.servers.length, 0)
  const denied = resolveLspConfig({
    root,
    home,
    env: {},
    evidence: { trust: "trusted", commandAllowlist: ["/usr/bin/definitely-not-node"] },
  })
  assert.equal(denied.servers.length, 0)
  assert.equal(denied.diagnostics[0].code, "ERR_LSP_CONFIG_PROJECT_COMMAND")
})

test("server argv is exact and the child environment is minimized", async (t) => {
  const root = makeTempDir(t)
  writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const control = basicControl(root)
  const server = fakeServer(root, control)
  server.env = { OMAGENTS_FAKE_APPROVED: "yes" }
  const engine = engineFor(root, [server])
  t.after(() => engine.dispose())

  const result = assertOk(
    await engine.execute({ action: "capabilities" }, { invocation: makeInvocation({ root }) })
  )
  assert.equal(result.serverResults.length, 1)
  const startup = control.records().find((entry) => entry.method === "startup")
  assert.deepEqual(startup.argv.slice(0, 2), ["--control", control.controlPath])
  // macOS process.cwd() reports the physical path (mkdtemp under /var resolves
  // through the /private/var symlink), so compare realpaths, not spellings.
  assert.equal(fs.realpathSync(startup.cwd), fs.realpathSync(root))
  assert.ok(startup.env.includes("OMAGENTS_FAKE_APPROVED"))
  assert.equal(startup.envValues.OMAGENTS_FAKE_APPROVED, "yes")
  assert.equal(startup.env.includes("SECRET_TOKEN"), false)
  assert.equal(startup.env.includes("NODE_OPTIONS"), false)
})

test("definition normalizes Location and LocationLink and filters unauthorized targets", async (t) => {
  const root = makeTempDir(t)
  const inside = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  writeFile(path.join(root, "src", "b.ts"), "export const b = 2\n")
  const outside = makeTempDir(t, "omagents-lsp-outside-")
  writeFile(path.join(outside, "secret.ts"), "export const hidden = 3\n")
  const control = createControl(root, {
    mode: "basic",
    capabilities: { textDocumentSync: 1, definitionProvider: true, referencesProvider: true },
    definition: [
      { uri: pathToFileUri(path.join(root, "src", "b.ts")), range: RANGE },
      { uri: pathToFileUri(path.join(outside, "secret.ts")), range: RANGE },
      { uri: "https://example.com/remote.ts", range: RANGE },
    ],
    references: [
      {
        targetUri: pathToFileUri(path.join(root, "src", "b.ts")),
        targetRange: RANGE,
        targetSelectionRange: RANGE,
      },
    ],
  })
  const engine = engineFor(root, [fakeServer(root, control)])
  t.after(() => engine.dispose())
  const invocation = makeInvocation({ root })

  if (!SECURE_READS) {
    assertError(
      await engine.execute(
        { action: "definition", file: inside, position: { line: 0, character: 13 } },
        { invocation }
      ),
      "unsupported"
    )
    return
  }

  const definition = assertOk(
    await engine.execute(
      { action: "definition", file: inside, position: { line: 0, character: 13 } },
      { invocation }
    )
  )
  assert.equal(definition.serverResults[0].locations.length, 1)
  assert.equal(definition.serverResults[0].filtered, 2)
  assert.equal(definition.serverResults[0].locations[0].kind, "location")

  const references = assertOk(
    await engine.execute(
      {
        action: "references",
        file: inside,
        position: { line: 0, character: 13 },
        includeDeclaration: true,
      },
      { invocation }
    )
  )
  assert.equal(references.serverResults[0].locations[0].kind, "location-link")
  assert.deepEqual(references.serverResults[0].locations[0].targetSelectionRange, RANGE)

  const messages = control.records()
  assert.equal(
    messages.some(
      (entry) =>
        entry.method === "textDocument/didOpen" &&
        entry.params?.textDocument?.uri === pathToFileUri(path.join(outside, "secret.ts"))
    ),
    false,
    "an unauthorized file must never be sent to the server"
  )
})

test("a file outside the trusted root is refused before any disk read or server notification", async (t) => {
  const root = makeTempDir(t)
  writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const outside = makeTempDir(t, "omagents-lsp-outside-")
  const outsideFile = writeFile(path.join(outside, "secret.ts"), "export const hidden = 3\n")
  const control = basicControl(root)
  const engine = engineFor(root, [fakeServer(root, control)])
  t.after(() => engine.dispose())

  const result = await engine.execute(
    { action: "definition", file: outsideFile, position: { line: 0, character: 0 } },
    { invocation: makeInvocation({ root }) }
  )
  // Authorization itself is platform-independent; the read capability check is
  // evaluated first on a platform without a secure descriptor-relative open.
  assertError(result, SECURE_READS ? "unauthorized" : "unsupported")
  assert.equal(control.records().length, 0, "no server process may start for an unauthorized path")
  assert.throws(() => authorizeLspPath(outsideFile, makeInvocation({ root })), {
    code: "ERR_LSP_UNAUTHORIZED",
  })
})

test("secure open binds reads to the opened file descriptor across file and parent swaps", (t) => {
  if (!SECURE_READS) {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "a.ts"), "original\n")
    assert.throws(() => readAuthorizedFile(file, makeInvocation({ root })), {
      code: "ERR_LSP_UNSUPPORTED",
    })
    return
  }
  const root = makeTempDir(t)
  const directory = path.join(root, "src")
  const file = writeFile(path.join(directory, "a.ts"), "original\n")
  const invocation = makeInvocation({ root })

  const handle = openAuthorizedFile(file, invocation)
  fs.renameSync(file, path.join(directory, "a.ts.bak"))
  writeFile(file, "replaced\n")
  const original = handle.read()
  handle.close()
  assert.equal(original.toString("utf8"), "original\n")

  const before = readAuthorizedFile(file, invocation)
  fs.renameSync(directory, path.join(root, "src-moved"))
  const outside = makeTempDir(t, "omagents-lsp-outside-")
  writeFile(path.join(outside, "a.ts"), "outside\n")
  fs.symlinkSync(outside, directory, "dir")
  let after
  try {
    after = readAuthorizedFile(file, invocation)
  } catch (error) {
    assert.equal(error.code, "ERR_LSP_UNAUTHORIZED")
    return
  }
  assert.notEqual(after.identity.ino, before.identity.ino)
  assert.notEqual(after.contentHash, before.contentHash)
})

test("UTF-16 positions, BOM and CRLF bytes are preserved exactly", async (t) => {
  const root = makeTempDir(t)
  const raw = Buffer.from('\uFEFFconst s = "\u{1F600}x"\r\nconst y = 1\r\n', "utf8")
  const file = writeFile(path.join(root, "src", "unicode.ts"), raw)
  const snapshot = decodeDocument(raw)
  assert.equal(snapshot.text, raw.toString("utf8"), "the BOM and CRLF stay in the synced text")
  assert.equal(snapshot.rawBytes.length, raw.length)
  assert.equal(positionToOffset(snapshot, { line: 0, character: 0 }), 0)
  assert.deepEqual(offsetToPosition(snapshot, 0), { line: 0, character: 0 })
  assert.equal(snapshot.lineText(1), "const y = 1")
  assert.equal(
    positionToOffset(snapshot, { line: 1, character: 11 }),
    snapshot.text.indexOf("const y") + 11
  )
  assert.throws(() => positionToOffset(snapshot, { line: 1, character: 12 }), {
    code: "ERR_LSP_POSITION",
  })
  const emoji = snapshot.text.indexOf("\u{1F600}")
  assert.throws(() => positionToOffset(snapshot, offsetToPosition(snapshot, emoji + 1)), {
    code: "ERR_LSP_POSITION",
  })

  const control = basicControl(root, { hover: { contents: { kind: "markdown", value: "**y**" } } })
  const engine = engineFor(root, [fakeServer(root, control)])
  t.after(() => engine.dispose())
  if (!SECURE_READS) {
    assertError(
      await engine.execute(
        { action: "hover", file, position: offsetToPosition(snapshot, emoji + 2) },
        { invocation: makeInvocation({ root }) }
      ),
      "unsupported"
    )
    return
  }
  assertOk(
    await engine.execute(
      { action: "hover", file, position: offsetToPosition(snapshot, emoji + 2) },
      { invocation: makeInvocation({ root }) }
    )
  )
  const didOpen = control.records().find((entry) => entry.method === "textDocument/didOpen")
  assert.equal(didOpen.params.textDocument.text, raw.toString("utf8"))
  const hover = control.records().find((entry) => entry.method === "textDocument/hover")
  assert.equal(hover.params.position.character, offsetToPosition(snapshot, emoji + 2).character)

  const invalid = await engine.execute(
    { action: "hover", file, position: offsetToPosition(snapshot, emoji + 1) },
    { invocation: makeInvocation({ root }) }
  )
  if (SECURE_READS) {
    assertError(invalid, "position_invalid")
    assert.equal(
      control.records().filter((entry) => entry.method === "textDocument/hover").length,
      1,
      "an invalid position is rejected before the request"
    )
  }
})

test("large location sets paginate with opaque cursors bound to action, args, and principal", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const locations = Array.from({ length: 25 }, (_, index) => ({
    uri: pathToFileUri(file),
    range: { start: { line: 0, character: index }, end: { line: 0, character: index + 1 } },
  }))
  const control = basicControl(root, { references: locations })
  const engine = engineFor(root, [fakeServer(root, control)], {
    limits: { pageItems: 10, cursorTtlMs: 1000, cursorsPerPrincipal: 4 },
  })
  t.after(() => engine.dispose())
  const invocation = makeInvocation({ root })
  const request = {
    action: "references",
    file,
    position: { line: 0, character: 0 },
    includeDeclaration: false,
  }

  if (!SECURE_READS) {
    assertError(await engine.execute(request, { invocation }), "unsupported")
    return
  }

  const first = assertOk(await engine.execute(request, { invocation }))
  assert.equal(first.serverResults[0].locations.length, 10)
  assert.equal(first.truncated, false)
  assert.ok(first.nextCursor)

  const second = assertOk(
    await engine.execute({ ...request, cursor: first.nextCursor }, { invocation })
  )
  assert.equal(second.serverResults[0].locations.length, 10)
  assert.ok(second.nextCursor)
  const third = assertOk(
    await engine.execute({ ...request, cursor: second.nextCursor }, { invocation })
  )
  assert.equal(third.serverResults[0].locations.length, 5)
  assert.equal(third.nextCursor, undefined)

  // A cursor is bound to its original action and arguments.
  const mismatched = await engine.execute(
    { ...request, file, cursor: first.nextCursor, includeDeclaration: true },
    { invocation }
  )
  assertError(mismatched, "cursor_invalid")

  // Another principal cannot replay it.
  const otherPrincipal = await engine.execute(
    { ...request, cursor: first.nextCursor },
    { invocation: makeInvocation({ root, sessionId: "another-session" }) }
  )
  assertError(otherPrincipal, "cursor_invalid")

  const expired = assertOk(await engine.execute(request, { invocation }))
  assert.ok(expired.nextCursor)
  await sleep(1100)
  assertError(
    await engine.execute({ ...request, cursor: expired.nextCursor }, { invocation }),
    "cursor_expired"
  )
})

test("cursor allocation is bounded per principal and per engine", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const locations = Array.from({ length: 12 }, (_, index) => ({
    uri: pathToFileUri(file),
    range: { start: { line: 0, character: index }, end: { line: 0, character: index + 1 } },
  }))
  const control = basicControl(root, { references: locations })
  const engine = engineFor(root, [fakeServer(root, control)], {
    limits: { pageItems: 2, cursorsPerPrincipal: 2, cursorsPerEngine: 2 },
  })
  t.after(() => engine.dispose())
  const invocation = makeInvocation({ root })
  if (!SECURE_READS) {
    assertError(
      await engine.execute(
        {
          action: "references",
          file,
          position: { line: 0, character: 0 },
          includeDeclaration: true,
        },
        { invocation }
      ),
      "unsupported"
    )
    return
  }
  const base = {
    action: "references",
    file,
    includeDeclaration: false,
  }
  assertOk(await engine.execute({ ...base, position: { line: 0, character: 0 } }, { invocation }))
  const first = assertOk(
    await engine.execute({ ...base, position: { line: 0, character: 1 } }, { invocation })
  )
  assertError(
    await engine.execute({ ...base, position: { line: 0, character: 2 } }, { invocation }),
    "capacity"
  )
  assert.ok(first.nextCursor)
})

test("cancellation aborts a queued or in-flight request without a late success", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const control = basicControl(root, { responseDelayMs: 600, honorCancellation: true })
  const engine = engineFor(root, [fakeServer(root, control)], {
    limits: { concurrency: 1, pendingRequests: 2, requestTimeoutMs: 10000 },
  })
  t.after(() => engine.dispose())
  const invocation = makeInvocation({ root })
  if (!SECURE_READS) {
    assertError(
      await engine.execute(
        { action: "definition", file, position: { line: 0, character: 0 } },
        { invocation }
      ),
      "unsupported"
    )
    return
  }

  const controller = new AbortController()
  const pending = engine.execute(
    { action: "definition", file, position: { line: 0, character: 0 } },
    { invocation, signal: controller.signal }
  )
  await waitUntil(
    () => control.records().some((entry) => entry.method === "textDocument/definition"),
    { message: "the definition request" }
  )
  controller.abort()
  assertError(await pending, "cancelled")
  await waitUntil(() => control.records().some((entry) => entry.method === "fixture/cancelled"), {
    message: "the server-observed cancellation",
  })

  control.update({ responseDelayMs: 10000 })
  const queued = new AbortController()
  const first = engine.execute(
    { action: "definition", file, position: { line: 0, character: 1 } },
    { invocation }
  )
  const second = engine.execute(
    { action: "definition", file, position: { line: 0, character: 2 } },
    { invocation, signal: queued.signal }
  )
  queued.abort()
  assertError(await second, "cancelled")
  control.update({ responseDelayMs: 0 })
  await first
})

test("a full queue reports busy instead of unbounded waiting", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const control = basicControl(root, { responseDelayMs: 400 })
  const engine = engineFor(root, [fakeServer(root, control)], {
    limits: { concurrency: 1, pendingRequests: 1, requestTimeoutMs: 5000 },
  })
  t.after(() => engine.dispose())
  const invocation = makeInvocation({ root })
  if (!SECURE_READS) {
    assertError(
      await engine.execute(
        { action: "definition", file, position: { line: 0, character: 0 } },
        { invocation }
      ),
      "unsupported"
    )
    return
  }
  const first = engine.execute(
    { action: "definition", file, position: { line: 0, character: 0 } },
    { invocation }
  )
  await waitUntil(
    () => control.records().some((entry) => entry.method === "textDocument/definition"),
    { message: "the first request" }
  )
  const second = engine.execute(
    { action: "definition", file, position: { line: 0, character: 1 } },
    { invocation }
  )
  assertError(
    await engine.execute(
      { action: "definition", file, position: { line: 0, character: 2 } },
      { invocation }
    ),
    "busy"
  )
  assertOk(await first)
  assertOk(await second)
})

test("a frame larger than the bound fails before allocation and stops the server", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const control = createControl(root, { mode: "overflow" })
  const engine = engineFor(root, [fakeServer(root, control)])
  t.after(() => engine.dispose())
  if (!SECURE_READS) {
    assertError(
      await engine.execute(
        { action: "definition", file, position: { line: 0, character: 0 } },
        { invocation: makeInvocation({ root }) }
      ),
      "unsupported"
    )
    return
  }
  const result = await engine.execute(
    { action: "definition", file, position: { line: 0, character: 0 } },
    { invocation: makeInvocation({ root }) }
  )
  assertError(result, "frame_too_large")
  const status = assertOk(
    await engine.execute({ action: "status" }, { invocation: makeInvocation({ root }) })
  )
  assert.equal(status.serverResults[0].state, "failed")
})

test("a late response after timeout neither resolves nor corrupts the next request", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const control = basicControl(root, { definition: [{ uri: pathToFileUri(file), range: RANGE }] })
  const engine = engineFor(root, [fakeServer(root, control)], {
    limits: { requestTimeoutMs: 150 },
  })
  t.after(() => engine.dispose())
  const invocation = makeInvocation({ root })
  if (!SECURE_READS) {
    assertError(
      await engine.execute(
        { action: "definition", file, position: { line: 0, character: 0 } },
        { invocation }
      ),
      "unsupported"
    )
    return
  }
  control.update({ responseDelayMs: 600 })
  assertError(
    await engine.execute(
      { action: "definition", file, position: { line: 0, character: 0 } },
      { invocation }
    ),
    "timeout"
  )
  control.update({ responseDelayMs: 0 })
  await sleep(600)
  const next = assertOk(
    await engine.execute(
      { action: "definition", file, position: { line: 0, character: 1 } },
      { invocation }
    )
  )
  assert.equal(next.serverResults[0].locations.length, 1)
})

test("reload invalidates the old generation and status never starts a process", async (t) => {
  const root = makeTempDir(t)
  writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const control = basicControl(root, { serverInfo: { name: "fake-lsp", version: "1.0.0" } })
  const engine = engineFor(root, [fakeServer(root, control)])
  t.after(() => engine.dispose())
  const invocation = makeInvocation({ root })

  const idle = assertOk(await engine.execute({ action: "status" }, { invocation }))
  assert.equal(idle.serverResults[0].state, "not-started")
  assert.equal(idle.serverResults[0].generation, 0)
  assert.equal(idle.serverResults[0].documents, 0)
  assert.equal(control.records().length, 0)

  const capabilities = assertOk(await engine.execute({ action: "capabilities" }, { invocation }))
  assert.deepEqual(capabilities.serverResults[0].serverInfo, {
    name: "fake-lsp",
    version: "1.0.0",
  })
  assert.equal(capabilities.serverResults[0].capabilities.definition, true)
  assert.equal(capabilities.serverResults[0].generation, 1)

  const reloaded = assertOk(await engine.execute({ action: "reload" }, { invocation }))
  assert.equal(reloaded.serverResults[0].oldGeneration, 1)
  assert.equal(reloaded.serverResults[0].newGeneration, 2)
  assert.equal(reloaded.serverResults[0].state, "stopped")

  const after = assertOk(await engine.execute({ action: "capabilities" }, { invocation }))
  assert.equal(after.serverResults[0].generation, 2)
})

test("hover and symbols stay bounded and document symbols keep their hierarchy", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const control = basicControl(root, {
    hover: { contents: { kind: "markdown", value: "x".repeat(70000) }, range: RANGE },
    documentSymbol: [
      {
        name: "outer",
        kind: 12,
        range: RANGE,
        selectionRange: RANGE,
        children: [{ name: "inner", kind: 13, range: RANGE, selectionRange: RANGE }],
      },
    ],
  })
  const engine = engineFor(root, [fakeServer(root, control)])
  t.after(() => engine.dispose())
  const invocation = makeInvocation({ root })
  if (!SECURE_READS) {
    assertError(
      await engine.execute(
        { action: "hover", file, position: { line: 0, character: 0 } },
        { invocation }
      ),
      "unsupported"
    )
    return
  }
  const hover = assertOk(
    await engine.execute(
      { action: "hover", file, position: { line: 0, character: 0 } },
      { invocation }
    )
  )
  assert.equal(hover.serverResults[0].hover.contents.value.length, LSP_LIMITS.hoverBytes)

  const symbols = assertOk(await engine.execute({ action: "symbols", file }, { invocation }))
  assert.equal(symbols.serverResults[0].symbols[0].name, "outer")
  assert.equal(symbols.serverResults[0].symbols[0].children[0].name, "inner")
})

test("real TypeScript fixtures pin executable, initialize serverInfo, and version", async (t) => {
  if (!fs.existsSync(path.join(typescriptV7, "package.json"))) {
    t.skip("typescript-v7 fixture is not installed")
    return
  }
  const workspace = makeTempDir(t, "omagents-lsp-ts7-")
  fs.mkdirSync(path.join(workspace, "node_modules"), { recursive: true })
  fs.symlinkSync(typescriptV7, path.join(workspace, "node_modules", "typescript"), "junction")
  const source = writeFile(
    path.join(workspace, "src", "a.ts"),
    [
      'export const answer: number = "not a number"',
      "export function greet(name: string) {",
      "  return `hi ${name}`",
      "}",
    ].join("\n") + "\n"
  )
  const home = path.join(workspace, "home")
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C" }
  const resolved = resolveLspConfig({ root: workspace, home, env, evidence: { trust: "trusted" } })
  assert.equal(resolved.servers.length, 1)
  const ts7 = resolved.servers[0]
  assert.equal(ts7.kind, "detected")
  const tscBin = ts7.args[0]
  assert.match(tscBin, /node_modules[/\\]typescript[/\\]bin[/\\]tsc$/)
  const version = execFileSync(process.execPath, [tscBin, "--version"], { encoding: "utf8" }).trim()
  assert.equal(version, "Version 7.1.2")

  const engine = engineFor(workspace, [ts7], { limits: { pushTimeoutMs: 5000 } })
  t.after(() => engine.dispose())
  const invocation = makeInvocation({ root: workspace })
  const capabilities = assertOk(await engine.execute({ action: "capabilities" }, { invocation }))
  assert.deepEqual(capabilities.serverResults[0].serverInfo, {
    name: "typescript",
    version: "7.1.2",
  })
  assert.equal(capabilities.serverResults[0].capabilities.diagnosticsPull, true)

  if (!SECURE_READS) {
    assertError(
      await engine.execute(
        { action: "definition", file: source, position: { line: 2, character: 17 } },
        { invocation }
      ),
      "unsupported"
    )
    return
  }

  const definition = assertOk(
    await engine.execute(
      { action: "definition", file: source, position: { line: 2, character: 17 } },
      { invocation }
    )
  )
  const location = definition.serverResults[0].locations[0]
  assert.equal(location.uri, pathToFileUri(source))
  assert.deepEqual(location.range.start, { line: 1, character: 22 })

  const diagnostics = assertOk(
    await engine.execute({ action: "diagnostics", file: source }, { invocation })
  )
  assert.equal(diagnostics.serverResults[0].source, "pull")
  assert.equal(diagnostics.serverResults[0].status, "fresh")
  assert.equal(diagnostics.serverResults[0].diagnostics[0].code, 2322)
})

test("real TypeScript 6 uses typescript-language-server and reports unversioned push diagnostics", async (t) => {
  if (
    !fs.existsSync(path.join(typescriptV6, "package.json")) ||
    !fs.existsSync(path.join(typescriptLanguageServer, "package.json"))
  ) {
    t.skip("typescript-v6 or typescript-language-server fixture is not installed")
    return
  }
  const workspace = makeTempDir(t, "omagents-lsp-ts6-")
  fs.mkdirSync(path.join(workspace, "node_modules"), { recursive: true })
  fs.symlinkSync(typescriptV6, path.join(workspace, "node_modules", "typescript"), "junction")
  fs.symlinkSync(
    typescriptLanguageServer,
    path.join(workspace, "node_modules", "typescript-language-server"),
    "junction"
  )
  const source = writeFile(
    path.join(workspace, "src", "a.ts"),
    'export const answer: number = "not a number"\n'
  )
  const home = path.join(workspace, "home")
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C" }
  const resolved = resolveLspConfig({ root: workspace, home, env, evidence: { trust: "trusted" } })
  assert.equal(resolved.servers.length, 1)
  const ts6 = resolved.servers[0]
  assert.equal(ts6.kind, "detected")
  assert.match(ts6.args[0], /typescript-language-server[/\\]lib[/\\]cli\.mjs$/)
  const version = execFileSync(
    process.execPath,
    [path.join(typescriptV6, "bin", "tsc"), "--version"],
    { encoding: "utf8" }
  ).trim()
  assert.equal(version, "Version 6.0.3")

  const engine = engineFor(workspace, [ts6], { limits: { pushTimeoutMs: 20000 } })
  t.after(() => engine.dispose())
  const invocation = makeInvocation({ root: workspace })
  const capabilities = assertOk(await engine.execute({ action: "capabilities" }, { invocation }))
  assert.equal(capabilities.serverResults[0].serverInfo, null)
  assert.equal(capabilities.serverResults[0].capabilities.diagnosticsPush, true)

  if (!SECURE_READS) {
    assertError(
      await engine.execute({ action: "diagnostics", file: source }, { invocation }),
      "unsupported"
    )
    return
  }
  const diagnostics = assertOk(
    await engine.execute({ action: "diagnostics", file: source }, { invocation })
  )
  assert.equal(diagnostics.serverResults[0].source, "push")
  assert.equal(diagnostics.serverResults[0].status, "unknown")
  assert.equal(diagnostics.serverResults[0].diagnostics[0].code, 2322)
})

// --- bounded framing reader (I1) -------------------------------------------

function frameOf(value) {
  const body = Buffer.from(JSON.stringify(value), "utf8")
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body])
}

function readerFixture(t) {
  const stream = new PassThrough()
  const reader = new BoundedMessageReader(stream, {
    headerBytes: 8 * 1024,
    frameBytes: 1024 * 1024,
  })
  const messages = []
  const errors = []
  reader.listen((message) => messages.push(message))
  reader.onError((error) => errors.push(error))
  t.after(() => {
    reader.dispose()
    stream.destroy()
  })
  return { stream, reader, messages, errors }
}

test("the framing reader accepts fragmented headers and coalesced frames", async (t) => {
  const { stream, reader, messages } = readerFixture(t)
  const first = frameOf({ jsonrpc: "2.0", id: 1, result: "first" })
  const second = frameOf({ jsonrpc: "2.0", id: 2, result: "second" })

  const headerLength = first.indexOf("\r\n\r\n") + 4
  for (const byte of first.subarray(0, headerLength)) {
    stream.write(Buffer.from([byte]))
  }
  stream.write(first.subarray(headerLength))
  stream.write(Buffer.concat([second, second]))
  await sleep(20)

  assert.deepEqual(
    messages.map((message) => message.id),
    [1, 2, 2]
  )
  assert.equal(reader.statistics().bodyAllocations, 3)
})

test("an oversized declared frame is rejected before any body allocation or copy", async (t) => {
  const { stream, reader, messages, errors } = readerFixture(t)
  stream.write(Buffer.from("Content-Length: 2097152\r\n\r\n"))
  stream.write(Buffer.alloc(2 * 1024 * 1024, 0x41))
  await sleep(20)

  assert.equal(messages.length, 0)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].code, "ERR_LSP_FRAME_TOO_LARGE")
  const statistics = reader.statistics()
  assert.equal(statistics.bodyAllocations, 0, "the declared body must not be allocated")
  assert.ok(statistics.queuedBytes <= 2 * 1024 * 1024)
})

test("an oversized header remainder after a valid frame fails before a copy", async (t) => {
  const { stream, reader, messages, errors } = readerFixture(t)
  const valid = frameOf({ jsonrpc: "2.0", id: 1, result: "ok" })
  stream.write(Buffer.concat([valid, Buffer.from("X".repeat(9000))]))
  await sleep(20)

  assert.deepEqual(
    messages.map((message) => message.id),
    [1]
  )
  assert.equal(errors.length, 1)
  assert.equal(errors[0].code, "ERR_LSP_HEADER_INVALID")
})

// --- descriptor-relative open boundaries (C2) ------------------------------

function linkedWorkspace(t, swapKind) {
  const root = makeTempDir(t)
  const real = path.join(root, "real")
  const replacement = path.join(root, "replacement")
  fs.mkdirSync(real, { recursive: true })
  fs.mkdirSync(replacement, { recursive: true })
  writeFile(path.join(real, "a.ts"), "export const a = 1\n")
  writeFile(path.join(replacement, "a.ts"), "export const a = 2\n")
  if (swapKind === "ancestor") {
    const link = path.join(root, "link")
    fs.symlinkSync(real, link, "dir")
    return {
      root,
      file: path.join(link, "a.ts"),
      retarget() {
        fs.unlinkSync(link)
        fs.symlinkSync(replacement, link, "dir")
      },
    }
  }
  const realFile = writeFile(path.join(root, "real.ts"), "export const a = 1\n")
  const replacementFile = writeFile(path.join(root, "replacement.ts"), "export const a = 2\n")
  const linkFile = path.join(root, "link.ts")
  fs.symlinkSync(realFile, linkFile)
  return {
    root,
    file: linkFile,
    retarget() {
      fs.unlinkSync(linkFile)
      fs.symlinkSync(replacementFile, linkFile)
    },
  }
}

test("descriptor-relative open is anchored across a parent swap-and-restore", (t) => {
  if (!SECURE_READS) {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "a.ts"), "x\n")
    assert.throws(() => readAuthorizedFile(file, makeInvocation({ root })), {
      code: "ERR_LSP_UNSUPPORTED",
    })
    return
  }
  const root = makeTempDir(t)
  const directory = path.join(root, "dir")
  const moved = path.join(root, "dir-moved")
  const outside = makeTempDir(t, "omagents-lsp-open-outside-")
  writeFile(path.join(directory, "a.ts"), "original\n")
  writeFile(path.join(outside, "a.ts"), "outside\n")
  const invocation = makeInvocation({ root })
  const handle = openAuthorizedFile(path.join(directory, "a.ts"), invocation, {
    interpose(stage) {
      if (stage === "after-lstat") {
        fs.renameSync(directory, moved)
        fs.symlinkSync(outside, directory, "dir")
      }
      if (stage === "after-open") {
        fs.unlinkSync(directory)
        fs.renameSync(moved, directory)
      }
    },
  })
  try {
    assert.equal(handle.read().toString("utf8"), "original\n")
  } finally {
    handle.close()
  }
})

test("a final-component swap between lstat and open is rejected", (t) => {
  if (!SECURE_READS) return
  const root = makeTempDir(t)
  const directory = path.join(root, "dir")
  const file = writeFile(path.join(directory, "a.ts"), "original\n")
  const moved = path.join(directory, "a.ts.moved")
  const invocation = makeInvocation({ root })
  assert.throws(
    () =>
      openAuthorizedFile(file, invocation, {
        interpose(stage) {
          if (stage === "after-lstat") {
            fs.renameSync(file, moved)
            fs.writeFileSync(file, "replacement\n")
          }
          if (stage === "after-open") {
            fs.rmSync(file)
            fs.renameSync(moved, file)
          }
        },
      }),
    { code: "ERR_LSP_UNSUPPORTED" }
  )
})

// --- initialization options and config generation (I3) ---------------------

test("configured initializationOptions reach initialize and change generation", async (t) => {
  const root = makeTempDir(t)
  const control = basicControl(root)
  const server = fakeServer(root, control)
  server.initializationOptions = { expected: "task9-fix" }
  const engine = engineFor(root, [server])
  t.after(() => engine.dispose())
  assertOk(
    await engine.execute({ action: "capabilities" }, { invocation: makeInvocation({ root }) })
  )
  const initialize = control.records().find((entry) => entry.method === "initialize")
  assert.deepEqual(initialize.params.initializationOptions, { expected: "task9-fix" })

  const other = engineFor(root, [{ ...server, initializationOptions: { expected: "other" } }])
  t.after(() => other.dispose())
  assert.notEqual(engine.configGeneration, other.configGeneration)

  const home = path.join(root, "home")
  const writeConfig = (directory, options) => {
    writeFile(
      path.join(directory, ".omagents", "lsp.json"),
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          fake: {
            command: process.execPath,
            args: ["--control", control.controlPath],
            documentSelector: [{ language: "typescript", pattern: "**/*.ts" }],
            initializationOptions: options,
          },
        },
      })
    )
  }
  writeConfig(path.join(home, "a"), { phase: "a" })
  writeConfig(path.join(home, "b"), { phase: "b" })
  const first = resolveLspConfig({
    root,
    home: path.join(home, "a"),
    env: { PATH: process.env.PATH },
    evidence: { trust: "untrusted" },
  })
  const second = resolveLspConfig({
    root,
    home: path.join(home, "b"),
    env: { PATH: process.env.PATH },
    evidence: { trust: "untrusted" },
  })
  assert.notEqual(first.generation, second.generation)
})

// --- client creation lifecycle (I4) ---------------------------------------

test("a client-creation rejection clears the start promise and a later call retries", async (t) => {
  const root = makeTempDir(t)
  const control = basicControl(root, { serverInfo: { name: "fake", version: "1" } })
  let calls = 0
  const engine = engineFor(root, [fakeServer(root, control)], {
    createClient: async (options) => {
      calls += 1
      if (calls === 1) throw new Error("injected client creation failure")
      return createProtocolClient(options)
    },
  })
  t.after(() => engine.dispose())
  const invocation = makeInvocation({ root })

  assertError(await engine.execute({ action: "capabilities" }, { invocation }), "server_error")
  const failed = assertOk(await engine.execute({ action: "status" }, { invocation }))
  assert.equal(failed.serverResults[0].state, "failed")
  assert.ok(failed.serverResults[0].lastError)

  const retried = assertOk(await engine.execute({ action: "capabilities" }, { invocation }))
  assert.equal(calls, 2)
  assert.deepEqual(retried.serverResults[0].serverInfo, { name: "fake", version: "1" })
  const running = assertOk(await engine.execute({ action: "status" }, { invocation }))
  assert.equal(running.serverResults[0].state, "running")
})

// --- MarkedString hover (I5) ----------------------------------------------

test("MarkedString[] hover content preserves plain strings and language objects", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const control = basicControl(root, {
    hover: {
      contents: ["first line", { language: "ts", value: "const second = 2" }],
      range: RANGE,
    },
  })
  const engine = engineFor(root, [fakeServer(root, control)])
  t.after(() => engine.dispose())
  if (!SECURE_READS) {
    assertError(
      await engine.execute(
        { action: "hover", file, position: { line: 0, character: 0 } },
        { invocation: makeInvocation({ root }) }
      ),
      "unsupported"
    )
    return
  }
  const hover = assertOk(
    await engine.execute(
      { action: "hover", file, position: { line: 0, character: 0 } },
      { invocation: makeInvocation({ root }) }
    )
  )
  const contents = hover.serverResults[0].hover.contents
  assert.equal(contents.kind, "markdown")
  assert.match(contents.value, /first line/)
  assert.match(contents.value, /```ts\nconst second = 2\n```/)

  control.update({ hover: { contents: "plain hover" } })
  const plain = assertOk(
    await engine.execute(
      { action: "hover", file, position: { line: 0, character: 0 } },
      { invocation: makeInvocation({ root }) }
    )
  )
  assert.deepEqual(plain.serverResults[0].hover.contents, {
    kind: "plaintext",
    value: "plain hover",
  })

  control.update({ hover: { contents: ["y".repeat(70_000)] } })
  const truncated = assertOk(
    await engine.execute(
      { action: "hover", file, position: { line: 0, character: 0 } },
      { invocation: makeInvocation({ root }) }
    )
  )
  assert.equal(truncated.truncated, true)
  assert.equal(truncated.serverResults[0].hover.contents.value.length, LSP_LIMITS.hoverBytes)
})

// --- open/close and change kinds (M2) -------------------------------------

test("an incremental server receives a standard full-content change event", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const control = basicControl(root, {
    capabilities: { textDocumentSync: 2, definitionProvider: true },
    definition: [{ uri: pathToFileUri(file), range: RANGE }],
  })
  const engine = engineFor(root, [fakeServer(root, control)])
  t.after(() => engine.dispose())
  if (!SECURE_READS) return
  const invocation = makeInvocation({ root })
  const request = { action: "definition", file, position: { line: 0, character: 0 } }
  assertOk(await engine.execute(request, { invocation }))
  writeFile(file, "export const a = 2\n")
  assertOk(await engine.execute(request, { invocation }))
  const change = control.records().find((entry) => entry.method === "textDocument/didChange")
  assert.ok(change, "the incremental server must receive a change notification")
  assert.equal(change.params.contentChanges.length, 1)
  assert.equal(Object.hasOwn(change.params.contentChanges[0], "range"), false)
  assert.equal(change.params.contentChanges[0].text, "export const a = 2\n")
})

test("document sync capabilities distinguish openClose from the change kind", async (t) => {
  const cases = [
    [{ textDocumentSync: 0 }, "none"],
    [{ textDocumentSync: 1 }, "full"],
    [{ textDocumentSync: 2 }, "incremental"],
    [{ textDocumentSync: { openClose: true } }, "none"],
    [{ textDocumentSync: { openClose: true, change: 1 } }, "full"],
    [{ textDocumentSync: { openClose: false, change: 2 } }, "incremental"],
  ]
  for (const [capabilities, expected] of cases) {
    const root = makeTempDir(t)
    const control = basicControl(root, { capabilities })
    const engine = engineFor(root, [fakeServer(root, control)])
    try {
      const result = assertOk(
        await engine.execute({ action: "capabilities" }, { invocation: makeInvocation({ root }) })
      )
      assert.equal(
        result.serverResults[0].capabilities.documentSync,
        expected,
        JSON.stringify(capabilities)
      )
    } finally {
      await engine.dispose()
    }
  }
})

// --- result coordinate bounds (M3) ----------------------------------------

test("server coordinates beyond the result schema bound are filtered", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const huge = 10_000_001
  const hugeRange = {
    start: { line: huge, character: 0 },
    end: { line: huge, character: 1 },
  }
  const control = basicControl(root, {
    capabilities: {
      textDocumentSync: 1,
      definitionProvider: true,
      documentSymbolProvider: true,
      hoverProvider: true,
      diagnosticProvider: { interFileDependencies: true, workspaceDiagnostics: false },
    },
    definition: [{ uri: pathToFileUri(file), range: hugeRange }],
    documentSymbol: [{ name: "bad", kind: 12, range: hugeRange, selectionRange: hugeRange }],
    hover: { contents: "ok", range: hugeRange },
    pull: {
      kind: "full",
      resultId: "bounds",
      items: [{ range: hugeRange, message: "out of bounds" }],
    },
  })
  const engine = engineFor(root, [fakeServer(root, control)])
  t.after(() => engine.dispose())
  if (!SECURE_READS) {
    assertError(
      await engine.execute(
        { action: "definition", file, position: { line: 0, character: 0 } },
        { invocation: makeInvocation({ root }) }
      ),
      "unsupported"
    )
    return
  }
  const invocation = makeInvocation({ root })

  const definition = assertOk(
    await engine.execute(
      { action: "definition", file, position: { line: 0, character: 0 } },
      { invocation }
    )
  )
  assert.equal(definition.serverResults[0].locations.length, 0)
  assert.equal(definition.serverResults[0].filtered, 1)

  const diagnostics = assertOk(
    await engine.execute({ action: "diagnostics", file }, { invocation })
  )
  assert.equal(diagnostics.serverResults[0].diagnostics.length, 0)
  assert.equal(diagnostics.serverResults[0].truncated, true)

  const hover = assertOk(
    await engine.execute(
      { action: "hover", file, position: { line: 0, character: 0 } },
      { invocation }
    )
  )
  assert.equal(hover.serverResults[0].hover.contents.value, "ok")
  assert.equal(hover.serverResults[0].hover.range, undefined)

  const symbols = assertOk(await engine.execute({ action: "symbols", file }, { invocation }))
  assert.equal(symbols.serverResults[0].symbols.length, 0)
})

// --- navigation settlement across symlink swaps (C1) -----------------------

test("navigation settlement reauthorizes the requested path across symlink swaps", async (t) => {
  if (!SECURE_READS) return
  for (const swapKind of ["ancestor", "final"]) {
    const { root, file, retarget } = linkedWorkspace(t, swapKind)
    const control = basicControl(root, {
      responseGate: path.join(root, ".control", `nav-gate-${swapKind}`),
      definition: [
        {
          uri: pathToFileUri(writeFile(path.join(root, "target.ts"), "export const target = 0\n")),
          range: RANGE,
        },
      ],
    })
    const engine = engineFor(root, [fakeServer(root, control)])
    const invocation = makeInvocation({ root })
    try {
      const gate = control.read().responseGate
      const pending = engine.execute(
        { action: "definition", file, position: { line: 0, character: 0 } },
        { invocation }
      )
      await waitUntil(() => fs.existsSync(`${gate}.waiting`), { message: "the definition gate" })
      retarget()
      fs.writeFileSync(`${gate}.go`, "go")
      assertError(await pending, "stale_document")
    } finally {
      await engine.dispose()
    }
  }
})

// --- cursor runtime binding (I2) ------------------------------------------

test("cursors are invalidated by reload and by a server generation change", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const locations = Array.from({ length: 20 }, (_, index) => ({
    uri: pathToFileUri(file),
    range: { start: { line: 0, character: index }, end: { line: 0, character: index + 1 } },
  }))
  const control = basicControl(root, {
    references: locations,
    documentSymbol: [
      { name: "one", kind: 12, range: RANGE, selectionRange: RANGE },
      { name: "two", kind: 12, range: RANGE, selectionRange: RANGE },
      { name: "three", kind: 12, range: RANGE, selectionRange: RANGE },
    ],
  })
  const engine = engineFor(root, [fakeServer(root, control)], {
    limits: { pageItems: 2, idleMs: 0 },
  })
  const invocation = makeInvocation({ root })
  if (!SECURE_READS) {
    assertError(
      await engine.execute(
        {
          action: "references",
          file,
          position: { line: 0, character: 0 },
          includeDeclaration: false,
        },
        { invocation }
      ),
      "unsupported"
    )
    await engine.dispose()
    return
  }
  const referencesRequest = {
    action: "references",
    file,
    position: { line: 0, character: 0 },
    includeDeclaration: false,
  }
  try {
    const page = assertOk(await engine.execute(referencesRequest, { invocation }))
    const locationsCursor = page.nextCursor
    assert.ok(locationsCursor)
    assertOk(await engine.execute({ action: "reload" }, { invocation }))
    assertError(
      await engine.execute({ ...referencesRequest, cursor: locationsCursor }, { invocation }),
      "cursor_expired"
    )

    const symbolPage = assertOk(await engine.execute({ action: "symbols", file }, { invocation }))
    const symbolsCursor = symbolPage.nextCursor
    assert.ok(symbolsCursor)
    assertOk(await engine.execute({ action: "reload" }, { invocation }))
    assertError(
      await engine.execute({ action: "symbols", file, cursor: symbolsCursor }, { invocation }),
      "cursor_expired"
    )
  } finally {
    await engine.dispose()
  }
})

test("an idle stop invalidates an outstanding cursor", async (t) => {
  if (!SECURE_READS) return
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const locations = Array.from({ length: 10 }, (_, index) => ({
    uri: pathToFileUri(file),
    range: { start: { line: 0, character: index }, end: { line: 0, character: index + 1 } },
  }))
  const control = basicControl(root, { references: locations })
  const engine = engineFor(root, [fakeServer(root, control)], {
    limits: { pageItems: 2, idleMs: 40 },
  })
  const invocation = makeInvocation({ root })
  const request = {
    action: "references",
    file,
    position: { line: 0, character: 0 },
    includeDeclaration: false,
  }
  try {
    const page = assertOk(await engine.execute(request, { invocation }))
    assert.ok(page.nextCursor)
    await waitUntil(
      async () => {
        const status = assertOk(await engine.execute({ action: "status" }, { invocation }))
        return status.serverResults[0].state === "stopped"
      },
      { message: "the idle stop", timeoutMs: 5000 }
    )
    assertError(
      await engine.execute({ ...request, cursor: page.nextCursor }, { invocation }),
      "cursor_expired"
    )
  } finally {
    await engine.dispose()
  }
})

test("a document version change invalidates a cursor even at the same disk hash", async (t) => {
  if (!SECURE_READS) return
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const locations = Array.from({ length: 10 }, (_, index) => ({
    uri: pathToFileUri(file),
    range: { start: { line: 0, character: index }, end: { line: 0, character: index + 1 } },
  }))
  const control = basicControl(root, {
    capabilities: {
      textDocumentSync: 1,
      referencesProvider: true,
      diagnosticProvider: { interFileDependencies: true, workspaceDiagnostics: false },
    },
    references: locations,
    pull: { kind: "full", items: [], resultId: "version" },
  })
  const engine = engineFor(root, [fakeServer(root, control)], {
    limits: { pageItems: 2, idleMs: 0 },
  })
  const invocation = makeInvocation({ root })
  try {
    const page = assertOk(
      await engine.execute(
        {
          action: "references",
          file,
          position: { line: 0, character: 0 },
          includeDeclaration: false,
        },
        { invocation }
      )
    )
    assert.ok(page.nextCursor)
    writeFile(file, "export const a = 2\n")
    assertOk(await engine.execute({ action: "diagnostics", file }, { invocation }))
    writeFile(file, "export const a = 1\n")
    assertError(
      await engine.execute(
        {
          action: "references",
          file,
          position: { line: 0, character: 0 },
          includeDeclaration: false,
          cursor: page.nextCursor,
        },
        { invocation }
      ),
      "cursor_expired"
    )
  } finally {
    await engine.dispose()
  }
})

test("repeated cursor invalidation keeps page-bearing records and tombstones bounded", async (t) => {
  if (!SECURE_READS) return
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const locations = Array.from({ length: 10 }, (_, index) => ({
    uri: pathToFileUri(file),
    range: { start: { line: 0, character: index }, end: { line: 0, character: index + 1 } },
  }))
  const control = basicControl(root, { references: locations })
  const engine = engineFor(root, [fakeServer(root, control)], {
    limits: {
      pageItems: 1,
      cursorsPerPrincipal: 1,
      cursorsPerEngine: 1,
      cursorTombstones: 2,
      idleMs: 0,
    },
  })
  const invocation = makeInvocation({ root })
  const request = {
    action: "references",
    file,
    position: { line: 0, character: 0 },
    includeDeclaration: false,
  }
  const ids = []
  try {
    for (let cycle = 0; cycle < 4; cycle += 1) {
      const page = assertOk(await engine.execute(request, { invocation }))
      assert.ok(page.nextCursor, "each cycle creates a paginated cursor")
      const created = engine.statistics()
      assert.equal(
        created.cursors,
        1,
        "the hard per-engine bound admits exactly one page-bearing cursor"
      )
      assert.ok(created.cursorPages > 0)
      assert.ok(created.cursorPages <= LSP_LIMITS.maxCursorPages)
      ids.push(page.nextCursor)

      assertOk(await engine.execute({ action: "reload" }, { invocation }))
      const invalidated = engine.statistics()
      assert.equal(invalidated.cursors, 0, "invalidation releases the page-bearing record")
      assert.equal(invalidated.cursorPages, 0, "invalidation releases every cached page")
      assert.ok(
        invalidated.cursorTombstones <= 2,
        "page-free tombstones stay hard-bounded by cursorTombstones"
      )
    }

    const outcomes = []
    for (const id of ids) {
      const outcome = await engine.execute({ ...request, cursor: id }, { invocation })
      outcomes.push(outcome.ok ? "ok" : outcome.error.code)
    }
    assert.equal(
      outcomes.filter((outcome) => outcome === "cursor_expired").length,
      2,
      "only the bounded tombstones answer cursor_expired"
    )
    assert.equal(
      outcomes.filter((outcome) => outcome === "cursor_invalid").length,
      2,
      "evicted tombstones are indistinguishable from unknown cursors"
    )

    // A page-bearing cursor still consumes the full hard capacity.
    assert.ok(assertOk(await engine.execute(request, { invocation })).nextCursor)
    assertError(await engine.execute(request, { invocation }), "capacity")
    assert.equal(engine.statistics().cursors, 1)
  } finally {
    await engine.dispose()
  }
})

test("the LSP engine pool enforces its bound with LRU disposal", async (t) => {
  const { createLspEnginePool } = await import("../src/lsp/engine-pool.js").catch(() => ({}))
  assert.equal(typeof createLspEnginePool, "function")
  const root = makeTempDir(t, "omagents-lsp-pool-bound-")
  const pool = createLspEnginePool({ maxEngines: 2, idleMs: 0 })
  const created = []
  const disposed = []
  const factory = (id) => async () => {
    created.push(id)
    return {
      async dispose() {
        disposed.push(id)
      },
    }
  }
  const acquire = (name, generation = "generation-1") =>
    pool.acquire({
      root: path.join(root, name),
      generation,
      createEngine: factory(`${name}:${generation}`),
    })

  const first = await acquire("first")
  await first.release()
  const second = await acquire("second")
  await second.release()
  const firstAgain = await acquire("first")
  await firstAgain.release()
  const third = await acquire("third")
  await third.release()

  assert.deepEqual(disposed, ["second:generation-1"])
  assert.deepEqual(created, ["first:generation-1", "second:generation-1", "third:generation-1"])
  assert.deepEqual(pool.statistics(), {
    size: 2,
    retiring: 0,
    maxEngines: 2,
    created: 3,
    disposed: 1,
    evictions: 1,
    idleDisposals: 0,
    capacityRefusals: 0,
    peakEngines: 2,
  })

  await pool.dispose()
  assert.deepEqual(
    new Set(disposed),
    new Set(["first:generation-1", "second:generation-1", "third:generation-1"])
  )
  await assert.rejects(acquire("after-dispose"), /disposed/)
  assert.equal(created.includes("after-dispose:generation-1"), false)
})

test("the LSP engine pool refuses to exceed its bound while every engine is leased", async (t) => {
  const { createLspEnginePool } = await import("../src/lsp/engine-pool.js").catch(() => ({}))
  assert.equal(typeof createLspEnginePool, "function")
  const root = makeTempDir(t, "omagents-lsp-pool-active-")
  const pool = createLspEnginePool({ maxEngines: 1, idleMs: 0 })
  const first = await pool.acquire({
    root: path.join(root, "first"),
    generation: "generation-1",
    createEngine: async () => ({ dispose: async () => {} }),
  })
  await assert.rejects(
    pool.acquire({
      root: path.join(root, "second"),
      generation: "generation-1",
      createEngine: async () => ({ dispose: async () => {} }),
    }),
    (error) => error.code === "capacity"
  )
  assert.equal(pool.statistics().peakEngines, 1)
  assert.equal(pool.statistics().capacityRefusals, 1)
  await first.release()
  await pool.dispose()
})

test("the LSP engine pool disposes idle engines and never resurrects a disposed creation", async (t) => {
  const { createLspEnginePool } = await import("../src/lsp/engine-pool.js").catch(() => ({}))
  assert.equal(typeof createLspEnginePool, "function")
  const root = makeTempDir(t, "omagents-lsp-pool-idle-")
  const idlePool = createLspEnginePool({ maxEngines: 1, idleMs: 5 })
  let idleDisposals = 0
  const idle = await idlePool.acquire({
    root: path.join(root, "idle"),
    generation: "generation-1",
    createEngine: async () => ({
      async dispose() {
        idleDisposals += 1
      },
    }),
  })
  await idle.release()
  await waitUntil(() => idleDisposals === 1, { message: "idle engine disposal" })
  assert.equal(idlePool.statistics().idleDisposals, 1)
  assert.equal(idlePool.statistics().size, 0)
  await idlePool.dispose()

  const racingPool = createLspEnginePool({ maxEngines: 1, idleMs: 0 })
  let finishCreation
  let creationStarted
  const started = new Promise((resolve) => {
    creationStarted = resolve
  })
  const creationGate = new Promise((resolve) => {
    finishCreation = resolve
  })
  let racingDisposals = 0
  const racing = racingPool.acquire({
    root: path.join(root, "racing"),
    generation: "generation-1",
    createEngine: async () => {
      creationStarted()
      await creationGate
      return {
        async dispose() {
          racingDisposals += 1
        },
      }
    },
  })
  await started
  const disposing = racingPool.dispose()
  finishCreation()
  await assert.rejects(racing, /disposed/)
  await disposing
  assert.equal(racingDisposals, 1)
  assert.equal(racingPool.statistics().size, 0)
  await assert.rejects(
    racingPool.acquire({
      root: path.join(root, "after-dispose"),
      generation: "generation-1",
      createEngine: async () => ({ dispose: async () => {} }),
    }),
    /disposed/
  )
})
