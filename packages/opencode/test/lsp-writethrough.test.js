/**
 * OpenCode V2 writethrough and grant-binding tests.
 *
 * The public tool input never carries a principal, root, grant, or approved
 * paths. A grant is produced by host code and passed out-of-band to the engine;
 * it is bound to the exact preview token hash and transaction id. A host that
 * cannot prove the secure mutation capability still previews and lists actions
 * but every apply is `unsupported` with no external effect.
 */

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"

import {
  createInvocationContext,
  createLspMutationGrant,
  isSecureMutationSupported,
} from "@omagents/core"
import {
  createControl,
  FAKE_SERVER,
  makeTempDir,
  writeFile,
} from "../../core/test/fixtures/lsp/harness.js"
import { createFakeSecureMutationOperations } from "../../core/test/fixtures/lsp/fake-mutation.js"
import { setupOpenCodeLsp } from "../src/lsp.js"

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

function evidenceFor(root) {
  return {
    host: "opencode-v2",
    trust: "trusted",
    secureMutation: {
      capabilities: [...CAPABILITIES],
      operations: createFakeSecureMutationOperations(root),
    },
  }
}

function contextFor(
  root,
  { home, evidence, onEngine, grantProvider, profileId = "profile-opencode" }
) {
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
  return { ctx, tools, overrides: { evidence, onEngine, grantProvider } }
}

function userConfig(home, servers) {
  writeFile(
    path.join(home, ".omagents", "lsp.json"),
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

function toolContext(sessionID = "session-writethrough") {
  return { sessionID }
}

test(
  "a host without a secure mutation capability previews but cannot apply",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const home = path.join(root, "home")
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    userConfig(home, { fake: fakeEntry(control) })
    const { ctx, tools } = contextFor(root, {
      home,
      evidence: { host: "opencode-v2", trust: "untrusted" },
    })
    const dispose = await setupOpenCodeLsp(ctx, { evidence: ctx.omagents.lspEvidence })
    t.after(dispose)
    assert.equal(tools.length, 1)
    assert.equal(dispose.engine.mutationAdapter.supported, false)

    const preview = JSON.parse(
      (
        await tools[0].execute(
          {
            action: "format",
            apply: false,
            file,
            options: { tabSize: 2, insertSpaces: true },
          },
          toolContext()
        )
      ).content
    )
    assert.equal(preview.ok, true, JSON.stringify(preview.error))
    assert.ok(preview.applyToken)

    const applied = JSON.parse(
      (
        await tools[0].execute(
          { action: "format", apply: true, applyToken: preview.applyToken },
          toolContext()
        )
      ).content
    )
    assert.equal(applied.ok, false)
    assert.equal(applied.error.code, "unsupported")
    assert.equal(fs.readFileSync(file, "utf8"), "const value=1\n")
    const journalDirectory = path.join(root, ".omagents", "lsp", "transactions")
    assert.deepEqual(
      fs.existsSync(journalDirectory)
        ? fs.readdirSync(journalDirectory).filter((name) => name.endsWith(".json"))
        : [],
      []
    )
  }
)

test(
  "host grant binding, apply, writethrough, and a stale grant replay",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const home = path.join(root, "home")
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    userConfig(home, { fake: fakeEntry(control) })
    let engine
    let pendingGrant
    const { ctx, tools } = contextFor(root, {
      home,
      evidence: evidenceFor(root),
      onEngine: (value) => {
        engine = value
      },
      grantProvider: () => pendingGrant,
    })
    const dispose = await setupOpenCodeLsp(ctx, {
      evidence: evidenceFor(root),
      onEngine: (value) => {
        engine = value
      },
      grantProvider: () => pendingGrant,
    })
    t.after(dispose)
    assert.ok(engine)
    assert.equal(engine.mutationAdapter.supported, true)

    const preview = JSON.parse(
      (
        await tools[0].execute(
          {
            action: "format",
            apply: false,
            file,
            options: { tabSize: 2, insertSpaces: true },
          },
          toolContext()
        )
      ).content
    )
    assert.equal(preview.ok, true, JSON.stringify(preview.error))
    pendingGrant = createLspMutationGrant({
      host: "opencode-v2",
      profileId: "profile-opencode",
      sessionId: "session-writethrough",
      root,
      token: preview.applyToken,
      transactionId: preview.transactionId,
      editDigest: preview.editDigest,
      approvedPaths: preview.approvedPaths,
    })
    const applied = JSON.parse(
      (
        await tools[0].execute(
          { action: "format", apply: true, applyToken: preview.applyToken },
          toolContext()
        )
      ).content
    )
    assert.equal(applied.ok, true, JSON.stringify(applied.error))
    assert.equal(applied.transaction.outcome, "accepted-applied")
    assert.equal(fs.readFileSync(file, "utf8"), "const value = 1\n")

    // Engine-originated writethrough is an explicit, hash-checked integration.
    const invocation = createInvocationContext({
      principal: {
        host: "opencode-v2",
        profileId: "profile-opencode",
        sessionId: "session-writethrough",
        kind: "local",
      },
      scope: {
        host: "opencode-v2",
        profileId: "profile-opencode",
        parentSessionId: "session-writethrough",
      },
      trustedRoot: root,
    })
    const beforeHash = createHash("sha256").update("const value=1\n").digest("hex")
    const afterHash = applied.transaction.operations[0].afterHash
    assert.equal(
      engine.noteWritethrough(file, {
        beforeHash,
        afterHash: "b".repeat(64),
        transactionId: applied.transaction.transactionId,
        invocation,
      }),
      false
    )
    assert.equal(
      engine.noteWritethrough(file, {
        beforeHash,
        afterHash: "b".repeat(64),
        transactionId: "unknown-transaction",
        invocation,
      }),
      false,
      "a writethrough without the active transaction suppression token is refused"
    )
    assert.equal(
      engine.noteWritethrough(file, {
        beforeHash,
        afterHash,
        transactionId: applied.transaction.transactionId,
        invocation,
      }),
      true
    )

    // A second preview sees the new content through the same suppressed document
    // state, proving the client did not report the engine's own write as stale.
    const next = JSON.parse(
      (
        await tools[0].execute(
          {
            action: "format",
            apply: false,
            file,
            options: { tabSize: 2, insertSpaces: true },
          },
          toolContext()
        )
      ).content
    )
    assert.equal(next.ok, true, JSON.stringify(next.error))
    assert.equal(
      next.editDigest !== preview.editDigest || next.applyToken !== preview.applyToken,
      true
    )

    // A grant issued for the first token cannot authorize a different token.
    pendingGrant = createLspMutationGrant({
      host: "opencode-v2",
      profileId: "profile-opencode",
      sessionId: "session-writethrough",
      root,
      token: preview.applyToken,
      transactionId: preview.transactionId,
      editDigest: preview.editDigest,
      approvedPaths: preview.approvedPaths,
    })
    const replayed = JSON.parse(
      (
        await tools[0].execute(
          { action: "format", apply: true, applyToken: next.applyToken },
          toolContext()
        )
      ).content
    )
    assert.equal(replayed.ok, false)
    assert.equal(replayed.error.code, "unauthorized")
    assert.equal(fs.readFileSync(file, "utf8"), "const value = 1\n")
  }
)

test(
  "without a session the lsp tool is unauthorized for preview and apply",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const home = path.join(root, "home")
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    userConfig(home, { fake: fakeEntry(control) })
    const { ctx, tools } = contextFor(root, { home, evidence: evidenceFor(root) })
    const dispose = await setupOpenCodeLsp(ctx, { evidence: evidenceFor(root) })
    t.after(dispose)
    const result = JSON.parse((await tools[0].execute({ action: "status" }, {})).content)
    assert.equal(result.ok, false)
    assert.equal(result.error.code, "unauthorized")
    assert.equal(fs.readFileSync(file, "utf8"), "const value=1\n")
  }
)
