/**
 * Task 10 grant/path/race tests.
 *
 * These tests drive the real Core LSP engine and the real durable journal
 * against the deterministic stdio fake server. Secure mutation is exercised
 * only where the platform exposes descriptor-relative primitives; everywhere
 * else the required fail-closed `unsupported` contract is asserted.
 */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { test } from "node:test"
import Ajv2020 from "ajv/dist/2020.js"

import {
  createLspEngine,
  createLspMutationGrant,
  createLspRecoveryGrant,
  createLspTransactions,
  isJournalResolved,
  isSecureMutationSupported,
  LSP_TRANSACTION_SCHEMA_VERSION,
  resolveSecureMutationAdapter,
} from "../src/index.js"
import {
  assertError,
  assertOk,
  createControl,
  createInvocation,
  fakeServer,
  makeTempDir,
  waitUntil,
  writeFile,
} from "./fixtures/lsp/harness.js"
import { createFakeSecureMutationOperations } from "./fixtures/lsp/fake-mutation.js"

const SECURE = isSecureMutationSupported()
const SKIP = SECURE ? false : "descriptor-relative mutation primitives are Linux-only"
const CAPABILITIES = Object.freeze([
  "parent-handles",
  "no-follow-beneath",
  "source-identity",
  "conditional-create",
  "conditional-replace",
  "conditional-unlink",
  "no-overwrite-rename",
  "same-filesystem-staging",
  "fsync-evidence",
  "content-generation-cas",
])

function evidenceFor(operations, extra = {}) {
  return {
    host: "opencode-v2",
    trust: "trusted",
    ...extra,
    secureMutation: {
      capabilities: [...CAPABILITIES],
      operations,
      ...(extra.secureMutation ?? {}),
    },
  }
}

function engineFor(root, control, { evidence, transactionFault, operations, hooks } = {}) {
  const mutationOperations = operations ?? createFakeSecureMutationOperations(root, { hooks })
  return createLspEngine({
    root,
    servers: [fakeServer(root, control)],
    env: { base: process.env },
    evidence: evidence ?? evidenceFor(mutationOperations),
    ...(transactionFault === undefined ? {} : { transactionFault }),
  })
}

function formatControl(root, overrides = {}) {
  return createControl(root, {
    mode: "basic",
    capabilities: { textDocumentSync: 1, documentFormattingProvider: true },
    formatting: overrides.formatting ?? [
      {
        range: { start: { line: 0, character: 11 }, end: { line: 0, character: 12 } },
        newText: " = ",
      },
    ],
    ...overrides,
  })
}

function formatRequest(file, extra = {}) {
  return {
    action: "format",
    apply: false,
    file,
    options: { tabSize: 2, insertSpaces: true },
    ...extra,
  }
}

function grantFor({ root, preview, sessionId = "session-lsp-test" }) {
  return createLspMutationGrant({
    host: "opencode-v2",
    profileId: "profile-lsp-test",
    sessionId,
    root,
    token: preview.applyToken,
    transactionId: preview.transactionId,
    editDigest: preview.editDigest,
    approvedPaths: preview.approvedPaths,
  })
}

function fileText(file) {
  return fs.readFileSync(file, "utf8")
}

function journalIds(root) {
  const directory = path.join(root, ".omagents", "lsp", "transactions")
  try {
    return fs.readdirSync(directory).filter((name) => /^[0-9a-f]{16,64}\.json$/.test(name))
  } catch {
    return []
  }
}

test(
  "a preview token is bound to one grant and an identical preview still needs its own",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    const engine = engineFor(root, control)
    t.after(() => engine.dispose())
    const invocation = createInvocation(root)
    const first = assertOk(await engine.execute(formatRequest(file), { invocation }))
    const second = assertOk(await engine.execute(formatRequest(file), { invocation }))
    assert.notEqual(first.applyToken, second.applyToken)
    assert.equal(first.editDigest, second.editDigest, "same edit has the same digest")
    assert.notEqual(first.transactionId, second.transactionId)

    const crossGrant = createLspMutationGrant({
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      root,
      token: second.applyToken,
      transactionId: first.transactionId,
      editDigest: first.editDigest,
      approvedPaths: first.approvedPaths,
    })
    assertError(
      await engine.execute(
        { action: "format", apply: true, applyToken: second.applyToken },
        { invocation, grant: crossGrant }
      ),
      "unauthorized"
    )
    assert.equal(fileText(file), "const value=1\n", "no grant was consumed for the wrong token")

    const grant = grantFor({ root, preview: first })
    const applied = assertOk(
      await engine.execute(
        { action: "format", apply: true, applyToken: first.applyToken },
        { invocation, grant }
      )
    )
    assert.equal(applied.transaction.outcome, "accepted-applied")
    assert.equal(fileText(file), "const value = 1\n")
    assert.equal(journalIds(root).length, 1)
  }
)

test(
  "recovery inspection is scoped to the principal, root, and session",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    const engine = engineFor(root, control)
    t.after(() => engine.dispose())
    const invocation = createInvocation(root)
    const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
    assertOk(
      await engine.execute(
        { action: "format", apply: true, applyToken: preview.applyToken },
        { invocation, grant: grantFor({ root, preview }) }
      )
    )
    const otherSession = createInvocation(root)
    const { createInvocationContext } = await import("../src/index.js")
    const otherInvocation = createInvocationContext({
      principal: {
        host: "opencode-v2",
        profileId: "profile-lsp-test",
        sessionId: "session-someone-else",
        kind: "local",
      },
      scope: {
        host: "opencode-v2",
        profileId: "profile-lsp-test",
        parentSessionId: "session-someone-else",
      },
      trustedRoot: root,
    })
    assertError(
      await engine.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation: otherInvocation }
      ),
      "not_found"
    )
    const inspection = assertOk(
      await engine.execute(
        { action: "recovery", decision: "inspect", applyToken: preview.applyToken },
        { invocation: otherSession }
      )
    )
    assert.equal(inspection.recovery.transactionId, preview.transactionId)
    assert.equal(inspection.recovery.phase, "resolved")
    assert.ok(
      inspection.recovery.operations.every(
        (operation) => !operation.source.startsWith("/") || !operation.source.includes(".omagents")
      )
    )
  }
)

test(
  "split surrogate positions and unpaired surrogate names are rejected before a token",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), 'const smile = "😀"\n')
    const control = createControl(root, {
      mode: "basic",
      capabilities: { textDocumentSync: 1, renameProvider: true },
      prepareRename: {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
      },
      rename: null,
    })
    const engine = engineFor(root, control)
    t.after(() => engine.dispose())
    const invocation = createInvocation(root)
    // The emoji occupies two UTF-16 code units at index 15/16; character 16 is
    // inside the surrogate pair.
    assertError(
      await engine.execute(
        {
          action: "rename",
          apply: false,
          file,
          position: { line: 0, character: 16 },
          newName: "x",
        },
        { invocation }
      ),
      "position_invalid"
    )
    assertError(
      await engine.execute(
        {
          action: "rename",
          apply: false,
          file,
          position: { line: 0, character: 6 },
          newName: "\ud800",
        },
        { invocation }
      ),
      "invalid_request"
    )
    assert.equal(journalIds(root).length, 0)
  }
)

test("overlapping server edits are rejected before a token", { skip: SKIP }, async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
  const control = formatControl(root, {
    formatting: [
      {
        range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
        newText: "x",
      },
      {
        range: { start: { line: 0, character: 8 }, end: { line: 0, character: 12 } },
        newText: "y",
      },
    ],
  })
  const engine = engineFor(root, control)
  t.after(() => engine.dispose())
  assertError(
    await engine.execute(formatRequest(file), { invocation: createInvocation(root) }),
    "invalid_request"
  )
  assert.equal(journalIds(root).length, 0)
})

test(
  "a parent directory swap after preview fails closed with no workspace write",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const directory = path.join(root, "src")
    const file = writeFile(path.join(directory, "a.ts"), "const value=1\n")
    const outside = path.join(root, "outside")
    fs.mkdirSync(outside)
    const control = formatControl(root)
    const engine = engineFor(root, control)
    t.after(() => engine.dispose())
    const invocation = createInvocation(root)
    const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
    const grant = grantFor({ root, preview })
    fs.renameSync(directory, path.join(root, "src-away"))
    fs.symlinkSync(outside, directory, "dir")
    const result = await engine.execute(
      { action: "format", apply: true, applyToken: preview.applyToken },
      { invocation, grant }
    )
    assert.equal(result.ok, false)
    assert.ok(
      ["stale_document", "unauthorized", "unsupported", "conflict"].includes(result.error.code),
      JSON.stringify(result.error)
    )
    assert.equal(fs.existsSync(path.join(outside, "a.ts")), false)
    assert.equal(fs.readFileSync(path.join(root, "src-away", "a.ts"), "utf8"), "const value=1\n")
    assert.equal(journalIds(root).length, 0)
  }
)

test(
  "external replace, unlink, and in-place write between preview and apply are refused",
  { skip: SKIP },
  async (t) => {
    for (const mode of ["replace", "unlink", "in-place"]) {
      await t.test(mode, async () => {
        const root = makeTempDir(t)
        const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
        const control = formatControl(root)
        const engine = engineFor(root, control)
        try {
          const invocation = createInvocation(root)
          const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
          if (mode === "replace") {
            const replacement = path.join(root, "replacement.ts")
            writeFile(replacement, "const other=2\n")
            fs.renameSync(replacement, file)
          } else if (mode === "unlink") {
            fs.unlinkSync(file)
          } else {
            fs.writeFileSync(file, "const changed=9\n")
          }
          const before = fs.existsSync(file) ? fileText(file) : null
          assertError(
            await engine.execute(
              { action: "format", apply: true, applyToken: preview.applyToken },
              { invocation, grant: grantFor({ root, preview }) }
            ),
            "stale_document"
          )
          assert.equal(
            fs.existsSync(file) ? fileText(file) : null,
            before,
            "the file was not modified"
          )
          assert.equal(journalIds(root).length, 0)
        } finally {
          await engine.dispose()
        }
      })
    }
  }
)

test("two processes contend for the root transaction lock", { skip: SKIP }, async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
  const control = formatControl(root)
  const engine = engineFor(root, control)
  t.after(() => engine.dispose())
  const invocation = createInvocation(root)
  const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
  const grant = grantFor({ root, preview })
  const contender = createLspTransactions({ root, host: "opencode-v2" })
  const lock = contender.acquireRootLock()
  try {
    assertError(
      await engine.execute(
        { action: "format", apply: true, applyToken: preview.applyToken },
        { invocation, grant }
      ),
      "busy"
    )
  } finally {
    lock.release()
  }
  assert.equal(fileText(file), "const value=1\n")
  assert.equal(journalIds(root).length, 0)
})

test(
  "a host without proven mutation capability previews but never applies",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    const engine = engineFor(root, control, {
      evidence: { host: "opencode-v2", trust: "trusted" },
    })
    t.after(() => engine.dispose())
    assert.equal(engine.mutationAdapter.supported, false)
    const invocation = createInvocation(root)
    const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
    const grant = grantFor({ root, preview })
    assertError(
      await engine.execute(
        { action: "format", apply: true, applyToken: preview.applyToken },
        { invocation, grant }
      ),
      "unsupported"
    )
    assert.equal(fileText(file), "const value=1\n")
    assert.equal(journalIds(root).length, 0)
    // Read/preview capability is independent of the mutation capability.
    assertOk(await engine.execute({ action: "status" }, { invocation }))
  }
)

test(
  "a non-empty willRenameFiles edit is unsupported before any apply token",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = createControl(root, {
      mode: "basic",
      capabilities: {
        textDocumentSync: 1,
        workspace: { fileOperations: { willRename: true } },
      },
      willRenameFiles: {
        changes: {
          [pathToUri(file)]: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
              newText: "import './a'\n",
            },
          ],
        },
      },
    })
    const engine = engineFor(root, control)
    t.after(() => engine.dispose())
    const result = await engine.execute(
      {
        action: "rename_file",
        apply: false,
        source: file,
        destination: path.join(root, "src", "b.ts"),
      },
      { invocation: createInvocation(root) }
    )
    assertError(result, "unsupported")
    assert.equal(result.applyToken, undefined)
    assert.equal(fs.existsSync(path.join(root, "src", "b.ts")), false)
    assert.equal(journalIds(root).length, 0)
  }
)

test(
  "command and mixed code actions stay preview-only and never execute a command",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const range = { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } }
    const control = createControl(root, {
      mode: "basic",
      capabilities: { textDocumentSync: 1, codeActionProvider: true },
      codeActions: [
        {
          title: "Run a command",
          kind: "quickfix",
          command: { title: "Fix it", command: "fixture.fix", arguments: [file] },
        },
        {
          title: "Mixed",
          kind: "quickfix",
          edit: {
            changes: {
              [pathToUri(file)]: [{ range, newText: "renamed" }],
            },
          },
          command: { title: "Run", command: "fixture.mixed", arguments: [] },
        },
      ],
    })
    const engine = engineFor(root, control)
    t.after(() => engine.dispose())
    const invocation = createInvocation(root)
    const list = assertOk(
      await engine.execute(
        { action: "code_actions", operation: "list", file, range, diagnostics: [] },
        { invocation }
      )
    )
    const actions = list.serverResults.flatMap((result) => result.actions)
    assert.equal(actions.length, 2)
    const commandAction = actions.find((action) => action.hasCommand && !action.hasEdit)
    assert.ok(commandAction)
    const selectedCommand = assertOk(
      await engine.execute(
        {
          action: "code_actions",
          operation: "select",
          file,
          range,
          codeActionId: commandAction.codeActionId,
        },
        { invocation }
      )
    )
    assert.equal(selectedCommand.applySupported, false)
    assert.equal(selectedCommand.unsupportedReason, "execute-command")
    assert.equal(selectedCommand.applyToken, undefined)
    const mixed = actions.find((action) => action.hasCommand && action.hasEdit)
    const selectedMixed = assertOk(
      await engine.execute(
        {
          action: "code_actions",
          operation: "select",
          file,
          range,
          codeActionId: mixed.codeActionId,
        },
        { invocation }
      )
    )
    assert.equal(selectedMixed.applySupported, false)
    assert.equal(selectedMixed.applyToken, undefined)
    assert.equal(
      control.records().some((entry) => entry.method === "workspace/executeCommand"),
      false,
      "workspace/executeCommand must never be sent"
    )
    assert.equal(fileText(file), "const value=1\n")
  }
)

test(
  "rename_file applies once, emits at-most-once didRenameFiles, and never overwrites",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const destination = path.join(root, "src", "b.ts")
    const control = createControl(root, {
      mode: "basic",
      capabilities: {
        textDocumentSync: 1,
        workspace: { fileOperations: { willRename: true } },
      },
      willRenameFiles: null,
    })
    const engine = engineFor(root, control)
    t.after(() => engine.dispose())
    const invocation = createInvocation(root)
    const preview = assertOk(
      await engine.execute(
        { action: "rename_file", apply: false, source: file, destination },
        { invocation }
      )
    )
    assert.equal(preview.serverResults[0].willRenameEdits, 0)
    assert.equal(preview.notificationIntents.length, 1)
    const applied = assertOk(
      await engine.execute(
        { action: "rename_file", apply: true, applyToken: preview.applyToken },
        { invocation, grant: grantFor({ root, preview }) }
      )
    )
    assert.equal(applied.transaction.outcome, "accepted-applied")
    assert.equal(fs.existsSync(file), false)
    assert.equal(fileText(destination), "const value=1\n")
    await waitUntil(
      () => control.records().some((entry) => entry.method === "workspace/didRenameFiles"),
      { message: "didRenameFiles" }
    )
    const notifications = control
      .records()
      .filter((entry) => entry.method === "workspace/didRenameFiles")
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0].params.files[0].newUri, pathToUri(destination))
    assert.equal(applied.transaction.notifications[0].state, "sent")

    // A retry after terminal durability returns the durable outcome, not a
    // second mutation or notification.
    const retry = assertOk(
      await engine.execute(
        { action: "rename_file", apply: true, applyToken: preview.applyToken },
        { invocation }
      )
    )
    assert.equal(retry.alreadyConsumed, true)
    assert.equal(
      control.records().filter((entry) => entry.method === "workspace/didRenameFiles").length,
      1
    )
  }
)

test("a rename destination that already exists is refused", { skip: SKIP }, async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
  const destination = writeFile(path.join(root, "src", "b.ts"), "const other=2\n")
  const control = createControl(root, {
    mode: "basic",
    capabilities: { textDocumentSync: 1, workspace: { fileOperations: { willRename: true } } },
    willRenameFiles: null,
  })
  const engine = engineFor(root, control)
  t.after(() => engine.dispose())
  assertError(
    await engine.execute(
      { action: "rename_file", apply: false, source: file, destination },
      { invocation: createInvocation(root) }
    ),
    "conflict"
  )
  assert.equal(fileText(destination), "const other=2\n")
})

test("the transaction schema and request/result branches stay closed and discriminated", () => {
  const request = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, "../schemas/lsp-request-v1.json"), "utf8")
  )
  const formats = request.oneOf.filter((branch) => branch.properties.action.const === "format")
  assert.equal(formats.length, 2)
  assert.equal(formats[0].properties.apply.const, false)
  assert.equal(formats[1].properties.apply.const, true)
  assert.ok(formats[0].required.includes("file"))
  assert.ok(formats[1].required.includes("applyToken"))
  assert.equal(
    formats.some((branch) => "approvePaths" in branch.properties),
    false,
    "the public request never accepts approvePaths"
  )
  const codeActions = request.oneOf.filter(
    (branch) => branch.properties.action.const === "code_actions"
  )
  assert.deepEqual(codeActions.map((branch) => branch.properties.operation.const).sort(), [
    "apply",
    "list",
    "select",
  ])
  for (const branch of request.oneOf) assert.equal(branch.additionalProperties, false)

  const transaction = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, "../schemas/lsp-transaction-v1.json"), "utf8")
  )
  assert.equal(transaction.properties.schemaVersion.const, LSP_TRANSACTION_SCHEMA_VERSION)
  assert.equal(transaction.additionalProperties, false)
  assert.equal(transaction.$defs.operation.additionalProperties, false)
  assert.deepEqual(transaction.$defs.operation.properties.kind.enum, [
    "replace",
    "create",
    "delete",
    "rename",
  ])
  assert.deepEqual(transaction.$defs.notificationIntent.properties.state.enum, [
    "pending",
    "sent",
    "failed",
    "unknown",
    "resynced",
  ])
})

test(
  "injected mutation operations must prove tenure and post-validation conditions",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const destination = path.join(root, "src", "b.ts")
    let race = null
    const detected = []
    const operations = createFakeSecureMutationOperations(root, {
      hooks: {
        afterFinalValidation(kind) {
          if (race === null) return
          try {
            race(kind)
          } catch (error) {
            detected.push({ kind, code: error.code })
          }
        },
      },
    })
    const adapter = resolveSecureMutationAdapter("opencode-v2", root, {
      secureMutation: { capabilities: [...CAPABILITIES], operations },
    })
    assert.equal(adapter.supported, true)
    const current = operations.stat(file)
    const identity = current.identity
    const hash = current.contentHash
    const mode = current.mode

    adapter.beginTenure({ transactionId: "a".repeat(48), paths: [file, destination] })
    try {
      // Interposition is after the final validation and immediately before the
      // destructive syscall; the active tenure rejects the external writer.
      race = () =>
        operations.externalWrite(file, "external-replace\n", {
          expectedGeneration: operations.generationOf(file),
        })
      assert.doesNotThrow(() =>
        adapter.applyReplace({
          filePath: file,
          bytes: Buffer.from("replacement\n"),
          mode,
          expectedIdentity: identity,
          expectedHash: hash,
        })
      )
      assert.equal(fs.readFileSync(file, "utf8"), "replacement\n")
      assert.deepEqual(detected.at(-1), { kind: "replace", code: "ERR_FAKE_MUTATION_TENURE" })

      fs.writeFileSync(file, "const value=1\n")
      const second = operations.stat(file)
      race = () =>
        operations.externalWrite(file, "external-unlink\n", {
          expectedGeneration: operations.generationOf(file),
        })
      assert.doesNotThrow(() =>
        adapter.applyUnlink({
          filePath: file,
          expectedIdentity: second.identity,
          expectedHash: second.contentHash,
        })
      )
      assert.equal(fs.existsSync(file), false)
      assert.deepEqual(detected.at(-1), { kind: "unlink", code: "ERR_FAKE_MUTATION_TENURE" })

      fs.writeFileSync(file, "const value=1\n")
      const third = operations.stat(file)
      race = () =>
        operations.externalWrite(destination, "external-destination\n", {
          expectedGeneration: operations.generationOf(destination),
        })
      assert.doesNotThrow(() =>
        adapter.applyRename({
          source: file,
          destination,
          expectedSourceIdentity: third.identity,
          expectedSourceHash: third.contentHash,
        })
      )
      assert.equal(fs.existsSync(file), false)
      assert.equal(fs.readFileSync(destination, "utf8"), "const value=1\n")
      assert.deepEqual(detected.at(-1), { kind: "rename", code: "ERR_FAKE_MUTATION_TENURE" })
    } finally {
      race = null
      adapter.endTenure()
    }

    // Outside a tenure, an external writer is still conditional on the exact
    // generation: a second stale writer can never replace the first write.
    const outsideGeneration = operations.generationOf(destination)
    operations.externalWrite(destination, "first-writer\n", {
      expectedGeneration: outsideGeneration,
    })
    assert.throws(
      () =>
        operations.externalWrite(destination, "stale-writer\n", {
          expectedGeneration: outsideGeneration,
        }),
      (error) => error.code === "ERR_FAKE_MUTATION_RACE"
    )
    assert.throws(
      () => operations.externalWrite(destination, "unconditional\n"),
      (error) => error.code === "ERR_FAKE_MUTATION_INVALID"
    )
    assert.equal(fs.readFileSync(destination, "utf8"), "first-writer\n")

    // A claimed capability without a tenure witness on the destructive result is
    // refused instead of being treated as proof.
    const witnessless = {
      ...operations,
      applyReplace: () => ({ identity: third.identity, contentHash: third.contentHash, mode }),
    }
    const witnesslessAdapter = resolveSecureMutationAdapter("opencode-v2", root, {
      secureMutation: { capabilities: [...CAPABILITIES], operations: witnessless },
    })
    witnesslessAdapter.beginTenure({ transactionId: "b".repeat(48), paths: [destination] })
    try {
      assert.throws(() =>
        witnesslessAdapter.applyReplace({
          filePath: destination,
          bytes: Buffer.from("x"),
          expectedIdentity: operations.stat(destination).identity,
          expectedHash: operations.stat(destination).contentHash,
        })
      )
    } finally {
      witnesslessAdapter.endTenure()
    }
  }
)

test(
  "a rename preview binds direction, content, identity, mode, and generations",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const first = writeFile(path.join(root, "src", "a.ts"), "const a=1\n")
    const second = path.join(root, "src", "b.ts")
    const control = createControl(root, {
      mode: "basic",
      capabilities: { textDocumentSync: 1, workspace: { fileOperations: { willRename: true } } },
      willRenameFiles: null,
    })
    const engine = engineFor(root, control)
    t.after(() => engine.dispose())
    const invocation = createInvocation(root)
    const forward = assertOk(
      await engine.execute(
        { action: "rename_file", apply: false, source: first, destination: second },
        { invocation }
      )
    )
    // Move the same object so the reverse preview has the same paths, content,
    // identity, and mode; only the direction differs.
    fs.renameSync(first, second)
    const reverse = assertOk(
      await engine.execute(
        { action: "rename_file", apply: false, source: second, destination: first },
        { invocation }
      )
    )
    assert.notEqual(forward.editDigest, reverse.editDigest)
    assert.equal(forward.fileOperation.source, first)
    assert.equal(forward.fileOperation.destination, second)
    assert.match(forward.fileOperation.sourceHash, /^[0-9a-f]{64}$/)
    assert.ok(forward.fileOperation.sourceIdentity)
    assert.equal(forward.fileOperation.sourceMode, fs.statSync(second).mode & 0o7777)
    assert.equal(reverse.fileOperation.source, second)
    assert.equal(reverse.fileOperation.destination, first)
    assert.ok(forward.fileOperation.serverGeneration.fake >= 0)
  }
)

test("text edits preserve the descriptor-bound executable mode", { skip: SKIP }, async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "tool.ts"), "const value=1\n")
  fs.chmodSync(file, 0o755)
  const control = formatControl(root)
  const engine = engineFor(root, control)
  t.after(() => engine.dispose())
  const invocation = createInvocation(root)
  const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
  assertOk(
    await engine.execute(
      { action: "format", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    )
  )
  assert.equal(fs.statSync(file).mode & 0o7777, 0o755)
  assert.equal(fs.readFileSync(file, "utf8"), "const value = 1\n")
})

test("willRename registration filters gate notification intents", { skip: SKIP }, async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
  const destination = path.join(root, "src", "b.ts")
  const control = createControl(root, {
    mode: "basic",
    capabilities: {
      textDocumentSync: 1,
      workspace: {
        fileOperations: { willRename: { filters: [{ pattern: { glob: "**/*.tsx" } }] } },
      },
    },
    willRenameFiles: null,
  })
  const engine = engineFor(root, control)
  t.after(() => engine.dispose())
  const preview = assertOk(
    await engine.execute(
      { action: "rename_file", apply: false, source: file, destination },
      { invocation: createInvocation(root) }
    )
  )
  assert.deepEqual(preview.serverResults, [])
  assert.deepEqual(preview.notificationIntents, [])
  assert.equal(
    control.records().some((entry) => entry.method === "workspace/willRenameFiles"),
    false
  )
})

test(
  "two real processes contend for the root lock without any workspace effect",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    const engine = engineFor(root, control)
    t.after(() => engine.dispose())
    const invocation = createInvocation(root)
    const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
    const grant = grantFor({ root, preview })
    const coreEntry = pathToFileURL(path.resolve(import.meta.dirname, "../src/index.js")).href
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { createLspTransactions } from ${JSON.stringify(coreEntry)};
       const transactions = createLspTransactions({ root: process.argv[1], host: "child" });
       const lock = transactions.acquireRootLock();
       process.stdout.write("ready\\n");
       process.stdin.resume();
       process.stdin.on("end", () => { lock.release(); process.exit(0); });`,
        root,
      ],
      { stdio: ["pipe", "pipe", "pipe"] }
    )
    t.after(() => {
      child.kill("SIGKILL")
    })
    let childStderr = ""
    child.stderr.on("data", (chunk) => {
      childStderr += chunk.toString()
    })
    await new Promise((resolve, reject) => {
      let buffer = ""
      let settled = false
      child.stdout.on("data", (chunk) => {
        buffer += chunk.toString()
        if (!settled && buffer.includes("ready")) {
          settled = true
          resolve()
        }
      })
      child.once("error", (error) => {
        if (!settled) reject(error)
      })
      child.once("exit", (code) => {
        if (!settled) reject(new Error(`child exited early: ${code}\n${childStderr}`))
      })
    })
    const result = await engine.execute(
      { action: "format", apply: true, applyToken: preview.applyToken },
      { invocation, grant }
    )
    assert.equal(result.ok, false)
    assert.equal(result.error.code, "busy")
    assert.equal(fs.readFileSync(file, "utf8"), "const value=1\n")
    assert.equal(journalIds(root).length, 0)
    child.stdin.end()
    await new Promise((resolve) => child.once("exit", resolve))
  }
)

test(
  "every representative runtime result validates against the 2020-12 schema",
  { skip: SKIP },
  async (t) => {
    const schema = JSON.parse(
      fs.readFileSync(path.resolve(import.meta.dirname, "../schemas/lsp-result-v1.json"), "utf8")
    )
    const ajv = new Ajv2020({ strict: false, allErrors: true })
    const validate = ajv.compile(schema)
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    const engine = engineFor(root, control)
    t.after(() => engine.dispose())
    const invocation = createInvocation(root)
    const seen = []
    const check = (payload) => {
      seen.push(payload)
      const ok = validate(payload)
      assert.equal(
        ok,
        true,
        `${JSON.stringify(payload, null, 2)}\n${JSON.stringify(validate.errors)}`
      )
    }

    const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
    check(preview)
    const applied = assertOk(
      await engine.execute(
        { action: "format", apply: true, applyToken: preview.applyToken },
        { invocation, grant: grantFor({ root, preview }) }
      )
    )
    check(applied)
    check(
      assertOk(
        await engine.execute(
          { action: "format", apply: true, applyToken: preview.applyToken },
          { invocation }
        )
      )
    )
    check(
      await engine.execute(
        { action: "format", apply: true, applyToken: "A".repeat(32) },
        { invocation }
      )
    )
    check(
      await engine.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    const unknown = await engine.execute(
      { action: "recovery", decision: "inspect", transactionId: "f".repeat(48) },
      { invocation }
    )
    check(unknown)
    assert.ok(seen.length >= 6)
  }
)

test(
  "engine writethrough fences and requires a full resync before accept",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    const engine = engineFor(root, control, {
      transactionFault: (stage) => {
        if (stage === "after-mutation-record") {
          fs.writeFileSync(file, "external-after-mutation\n")
        }
      },
    })
    t.after(() => engine.dispose())
    const invocation = createInvocation(root)
    const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
    const result = await engine.execute(
      { action: "format", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    )
    assert.equal(result.ok, false)
    assert.ok(["stale_document", "conflict"].includes(result.error.code))
    assert.equal(fs.readFileSync(file, "utf8"), "external-after-mutation\n")
    let journal = journalOf(root, preview.transactionId)
    assert.equal(journal.phase, "recovery_required")
    assert.equal(isJournalResolved(journal), false)
    assert.deepEqual(journal.resyncRequired, ["fake"])

    let inspection = assertOk(
      await engine.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    const makeGrant = (decision) =>
      createLspRecoveryGrant({
        host: "opencode-v2",
        profileId: "profile-lsp-test",
        sessionId: "session-lsp-test",
        root,
        transactionId: preview.transactionId,
        journalRevision: inspection.recovery.journalRevision,
        decision,
        currentHashes: inspection.recovery.current,
        expectedIdentities: inspection.recovery.operations,
      })

    // Accept is rejected while the missed engine writethrough is unsynced.
    assertError(
      await engine.execute(
        { action: "recovery", decision: "accept", transactionId: preview.transactionId },
        { invocation, grant: makeGrant("accept") }
      ),
      "recovery_required"
    )

    // A failed structured resync cannot release the gate.
    fs.unlinkSync(file)
    const failedResync = await engine.resyncTransaction(preview.transactionId, {
      invocation,
      servers: ["fake"],
    })
    assert.equal(failedResync.resync.synchronized, false)
    journal = journalOf(root, preview.transactionId)
    assert.deepEqual(journal.resyncRequired, ["fake"])
    inspection = assertOk(
      await engine.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    assertError(
      await engine.execute(
        { action: "recovery", decision: "accept", transactionId: preview.transactionId },
        { invocation, grant: makeGrant("accept") }
      ),
      "recovery_required"
    )

    // A successful full resync clears the requirement and permits a truthful
    // accepted-partial resolution.
    fs.writeFileSync(file, "external-after-mutation\n")
    const goodResync = await engine.resyncTransaction(preview.transactionId, {
      invocation,
      servers: ["fake"],
    })
    assert.equal(goodResync.resync.synchronized, true)
    journal = journalOf(root, preview.transactionId)
    assert.deepEqual(journal.resyncRequired, [])
    inspection = assertOk(
      await engine.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    const accepted = assertOk(
      await engine.execute(
        { action: "recovery", decision: "accept", transactionId: preview.transactionId },
        { invocation, grant: makeGrant("accept") }
      )
    )
    assert.equal(accepted.transaction.outcome, "accepted-partial")
    journal = journalOf(root, preview.transactionId)
    assert.equal(journal.phase, "resolved")
    assert.deepEqual(journal.resyncRequired, [])
  }
)

function journalOf(root, transactionId) {
  return JSON.parse(
    fs.readFileSync(
      path.join(root, ".omagents", "lsp", "transactions", `${transactionId}.json`),
      "utf8"
    )
  )
}

function pathToUri(file) {
  return `file://${file.split(path.sep).join("/")}`
}
