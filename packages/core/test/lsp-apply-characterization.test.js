/**
 * Characterization tests for the durable apply pipeline in `lsp/edits.js`.
 *
 * These pin the observable outcomes of the apply-under-root-lock phases before
 * that callback is decomposed into focused helpers: an abort before any
 * mutation rolls the transaction back, an abort that still owes notification
 * intents gates the root instead, a pre-existing unresolved transaction blocks
 * new writes, and a cancellation observed between operations leaves a
 * recovery-required transaction. Nothing here asserts an internal structure.
 */

import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"

import {
  createLspEngine,
  createLspMutationGrant,
  isJournalResolved,
  isSecureMutationSupported,
} from "../src/index.js"
import {
  assertError,
  assertOk,
  createControl,
  createInvocation,
  fakeServer,
  makeTempDir,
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

function evidenceFor(operations) {
  return {
    host: "opencode-v2",
    trust: "trusted",
    secureMutation: { capabilities: [...CAPABILITIES], operations },
  }
}

function engineFor(root, control, { operations, transactionFault } = {}) {
  const mutationOperations = operations ?? createFakeSecureMutationOperations(root)
  return createLspEngine({
    root,
    servers: [fakeServer(root, control)],
    env: { base: process.env },
    evidence: evidenceFor(mutationOperations),
    ...(transactionFault === undefined ? {} : { transactionFault }),
  })
}

function formatControl(root) {
  return createControl(root, {
    mode: "basic",
    capabilities: { textDocumentSync: 1, documentFormattingProvider: true },
    formatting: [
      {
        range: { start: { line: 0, character: 11 }, end: { line: 0, character: 12 } },
        newText: " = ",
      },
    ],
  })
}

function formatRequest(file) {
  return {
    action: "format",
    apply: false,
    file,
    options: { tabSize: 2, insertSpaces: true },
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

function journalOf(root, transactionId) {
  return JSON.parse(
    fs.readFileSync(
      path.join(root, ".omagents", "lsp", "transactions", `${transactionId}.json`),
      "utf8"
    )
  )
}

function journalIds(root) {
  try {
    return fs
      .readdirSync(path.join(root, ".omagents", "lsp", "transactions"))
      .filter((name) => /^[0-9a-f]{16,64}\.json$/.test(name))
  } catch {
    return []
  }
}

function pathToUri(file) {
  return `file://${file.split(path.sep).join("/")}`
}

test(
  "an apply aborted before staging rolls the transaction back without a mutation",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    const abort = new AbortController()
    const engine = engineFor(root, control, {
      transactionFault: (stage) => {
        // The staging phase records this fault before the before-image read and
        // the post-staging abort check.
        if (stage === "before-staging") abort.abort()
      },
    })
    t.after(() => engine.dispose())
    const invocation = createInvocation(root)
    const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
    const applied = assertOk(
      await engine.execute(
        { action: "format", apply: true, applyToken: preview.applyToken },
        { invocation, grant: grantFor({ root, preview }), signal: abort.signal }
      )
    )
    assert.equal(applied.aborted, true)
    assert.equal(applied.transaction.outcome, "aborted-before-mutation")
    assert.equal(applied.transaction.phase, "rolled_back")
    assert.deepEqual(
      applied.transaction.operations.map((operation) => operation.state),
      ["rolled_back"]
    )
    assert.equal(fs.readFileSync(file, "utf8"), "const value=1\n")
    const journal = journalOf(root, preview.transactionId)
    assert.equal(journal.phase, "rolled_back")
    assert.equal(isJournalResolved(journal), true)
  }
)

test(
  "an apply aborted while notification intents are owed gates the root instead of rolling back",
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
    const abort = new AbortController()
    const operations = createFakeSecureMutationOperations(root)
    const engine = engineFor(root, control, {
      // The tenure begins inside the root-lock callback, immediately before the
      // first abort check, so this abort is observed while intents are owed.
      operations: {
        ...operations,
        beginTenure(args) {
          abort.abort()
          return operations.beginTenure(args)
        },
      },
    })
    t.after(() => engine.dispose())
    const invocation = createInvocation(root)
    const preview = assertOk(
      await engine.execute(
        { action: "rename_file", apply: false, source: file, destination },
        { invocation }
      )
    )
    assert.equal(preview.notificationIntents.length, 1)
    const applied = assertOk(
      await engine.execute(
        { action: "rename_file", apply: true, applyToken: preview.applyToken },
        { invocation, grant: grantFor({ root, preview }), signal: abort.signal }
      )
    )
    assert.notEqual(applied.aborted, true)
    assert.equal(applied.transaction.phase, "recovery_required")
    assert.equal(fs.existsSync(file), true, "no mutation ran")
    assert.equal(fs.existsSync(destination), false)
    const journal = journalOf(root, preview.transactionId)
    assert.equal(journal.phase, "recovery_required")
    assert.equal(journal.recoveryReason, "aborted-with-notification-intents")
    assert.equal(isJournalResolved(journal), false)
  }
)

test(
  "an unresolved transaction blocks a new apply on the same root before any mutation",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const first = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const second = writeFile(path.join(root, "src", "b.ts"), "const other=2\n")
    const control = formatControl(root)
    const engine = engineFor(root, control, {
      transactionFault: (stage) => {
        if (stage === "after-mutation-record") {
          fs.writeFileSync(first, "external-after-mutation\n")
        }
      },
    })
    t.after(() => engine.dispose())
    const invocation = createInvocation(root)
    const blocking = assertOk(await engine.execute(formatRequest(first), { invocation }))
    const blockedApply = await engine.execute(
      { action: "format", apply: true, applyToken: blocking.applyToken },
      { invocation, grant: grantFor({ root, preview: blocking }) }
    )
    assert.equal(blockedApply.ok, false)
    assert.equal(journalOf(root, blocking.transactionId).phase, "recovery_required")

    const next = assertOk(await engine.execute(formatRequest(second), { invocation }))
    const refused = await engine.execute(
      { action: "format", apply: true, applyToken: next.applyToken },
      { invocation, grant: grantFor({ root, preview: next }) }
    )
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, "recovery_required")
    assert.match(refused.error.message, /another unresolved LSP transaction blocks new writes/)
    assert.equal(refused.error.details.transactionId, blocking.transactionId)
    assert.equal(refused.error.details.phase, "recovery_required")
    assert.equal(
      fs.readFileSync(second, "utf8"),
      "const other=2\n",
      "the blocked file is untouched"
    )
    assert.equal(journalIds(root).length, 1, "the blocked apply reserved no journal")
  }
)

test(
  "a cancellation observed before the second operation records a recovery-required transaction",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const one = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const two = writeFile(path.join(root, "src", "b.ts"), "const other=2\n")
    const range = { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } }
    const control = createControl(root, {
      mode: "basic",
      capabilities: { textDocumentSync: 1, codeActionProvider: true },
      codeActions: [
        {
          title: "Rewrite both files",
          kind: "quickfix",
          edit: {
            changes: {
              [pathToUri(one)]: [{ range, newText: "first" }],
              [pathToUri(two)]: [{ range, newText: "second" }],
            },
          },
        },
      ],
    })
    const abort = new AbortController()
    const engine = engineFor(root, control, {
      transactionFault: (stage) => {
        if (stage === "before-mutation") abort.abort()
      },
    })
    t.after(() => engine.dispose())
    const invocation = createInvocation(root)
    const list = assertOk(
      await engine.execute(
        { action: "code_actions", operation: "list", file: one, range, diagnostics: [] },
        { invocation }
      )
    )
    const [action] = list.serverResults.flatMap((result) => result.actions)
    const preview = assertOk(
      await engine.execute(
        {
          action: "code_actions",
          operation: "select",
          file: one,
          range,
          codeActionId: action.codeActionId,
        },
        { invocation }
      )
    )
    assert.equal(preview.approvedPaths.length, 2)
    const applied = await engine.execute(
      { action: "code_actions", operation: "apply", applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }), signal: abort.signal }
    )
    assert.equal(applied.ok, false)
    // The engine maps every cancelled edit to one bounded public message; the
    // durable journal is the evidence that the cancellation came after a
    // mutation started.
    assert.equal(applied.error.code, "cancelled")
    assert.equal(applied.error.retryable, true)
    const journal = journalOf(root, preview.transactionId)
    assert.equal(journal.phase, "recovery_required")
    assert.equal(journal.recoveryReason, "aborted-after-mutation")
    assert.equal(isJournalResolved(journal), false)
    assert.equal(
      fs.readFileSync(two, "utf8"),
      "const other=2\n",
      "the second file was never mutated"
    )
  }
)

test(
  "an apply replayed against a resolved journal returns the durable outcome",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    const engine = engineFor(root, control)
    t.after(() => engine.dispose())
    const invocation = createInvocation(root)
    const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
    const applied = assertOk(
      await engine.execute(
        { action: "format", apply: true, applyToken: preview.applyToken },
        { invocation, grant: grantFor({ root, preview }) }
      )
    )
    assert.equal(applied.alreadyConsumed, false)
    const replay = assertOk(
      await engine.execute(
        { action: "format", apply: true, applyToken: preview.applyToken },
        { invocation }
      )
    )
    assert.equal(replay.alreadyConsumed, true)
    assert.equal(replay.transactionId, applied.transactionId)
    assert.equal(replay.transaction.outcome, "accepted-applied")
    assert.equal(fs.readFileSync(file, "utf8"), "const value = 1\n")
    assert.equal(journalIds(root).length, 1)
  }
)

test(
  "an unresolved journal refuses a second apply of the same token",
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
    const applied = await engine.execute(
      { action: "format", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    )
    assert.equal(applied.ok, false)
    assert.equal(journalOf(root, preview.transactionId).phase, "recovery_required")
    assertError(
      await engine.execute(
        { action: "format", apply: true, applyToken: preview.applyToken },
        { invocation }
      ),
      "already_consumed"
    )
  }
)
