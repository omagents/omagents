/**
 * Task 10 durable journal crash/abort/outcome tests.
 *
 * Every durable phase is driven through the real journal and the real engine.
 * A crash is simulated by throwing from the documented fault seam at an exact
 * durable boundary; a fresh engine then performs the startup reconciliation and
 * (where required) grant-backed recovery.
 */

import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"

import {
  allNotificationIntents,
  createInvocationContext,
  createLspEngine,
  createLspMutationGrant,
  createLspRecoveryGrant,
  createLspTransactions,
  isJournalResolved,
  isSecureMutationSupported,
  LSP_TRANSACTION_LIMITS,
  LSP_TRANSACTION_PHASES,
  LSP_TRANSACTION_SCHEMA_VERSION,
  lspTransactionPaths,
  transactionJournalPath,
  transitionOnStartup,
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
const HASH = "a".repeat(64)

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

function renameFileControl(root) {
  return createControl(root, {
    mode: "basic",
    capabilities: { textDocumentSync: 1, workspace: { fileOperations: { willRename: true } } },
    willRenameFiles: null,
  })
}

function formatRequest(file) {
  return { action: "format", apply: false, file, options: { tabSize: 2, insertSpaces: true } }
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

function crashOn(stage) {
  return (name) => {
    if (name !== stage) return
    const error = new Error(`simulated crash: ${stage}`)
    error.simulatedCrash = true
    throw error
  }
}

function pathToUri(file) {
  return `file://${file.split(path.sep).join("/")}`
}

function journalOf(root, transactionId) {
  return JSON.parse(fs.readFileSync(transactionJournalPath(root, transactionId), "utf8"))
}

function makeJournal(overrides = {}) {
  return {
    schemaVersion: LSP_TRANSACTION_SCHEMA_VERSION,
    transactionId: "d".repeat(48),
    tokenHash: HASH,
    principal: {
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      kind: "local",
    },
    sessionId: "session-lsp-test",
    root: "/tmp/omagents-journal-root",
    configGeneration: null,
    serverGeneration: {},
    operationKind: "workspace-edit",
    editDigest: HASH,
    grantDigest: null,
    operations: [
      {
        id: "op-0",
        kind: "replace",
        source: "/tmp/omagents-journal-root/a.ts",
        expectedHashes: { source: HASH },
        expectedIdentities: { source: { dev: 1, ino: 2 } },
        mode: 0o644,
        state: "pending",
      },
    ],
    notificationIntents: [],
    reverseNotificationIntents: [],
    phase: "prepared",
    createdAt: 1000,
    updatedAt: 1000,
    journalRevision: 1,
    resyncRequired: [],
    ...overrides,
  }
}

test("startup classification covers every phase and never regresses sent/resynced", () => {
  const aborted = transitionOnStartup(makeJournal({ phase: "prepared" }), { now: 2000 })
  assert.equal(aborted.journal.phase, "rolled_back")
  assert.equal(aborted.journal.outcome, "aborted-before-mutation")
  assert.equal(aborted.journal.resolvedAt, 2000)
  assert.equal(isJournalResolved(aborted.journal), true)

  for (const phase of ["applying", "rolling_back"]) {
    const result = transitionOnStartup(makeJournal({ phase }), { now: 2000 })
    assert.equal(result.journal.phase, "recovery_required")
    assert.equal(isJournalResolved(result.journal), false)
  }

  const mixed = transitionOnStartup(
    makeJournal({
      phase: "authorized",
      notificationIntents: [
        { server: "alpha", state: "sent" },
        { server: "beta", state: "resynced" },
        { server: "gamma", state: "pending" },
        { server: "delta", state: "failed" },
        { server: "epsilon", state: "unknown" },
      ],
    }),
    { now: 2000 }
  )
  assert.equal(mixed.journal.phase, "recovery_required")
  const states = Object.fromEntries(
    mixed.journal.notificationIntents.map((intent) => [intent.server, intent.state])
  )
  assert.deepEqual(states, {
    alpha: "sent",
    beta: "resynced",
    gamma: "unknown",
    delta: "unknown",
    epsilon: "unknown",
  })
  assert.deepEqual(mixed.journal.resyncRequired, ["delta", "epsilon", "gamma"])

  for (const phase of ["partial", "rollback_failed"]) {
    const result = transitionOnStartup(makeJournal({ phase }), { now: 2000 })
    assert.equal(result.journal.phase, phase)
    assert.equal(result.journal.resolvedAt, undefined)
    assert.equal(isJournalResolved(result.journal), false)
  }

  // A settled applied/rolled_back journal still requires a grant-backed
  // recovery decision; startup only classifies durable evidence.
  const applied = transitionOnStartup(
    makeJournal({
      phase: "applied",
      notificationIntents: [{ server: "alpha", state: "sent" }],
    }),
    { now: 2000 }
  )
  assert.equal(applied.journal.phase, "applied")
  assert.equal(applied.journal.resolvedAt, undefined)
  assert.equal(applied.journal.recoveryReason, "recovery-decision-required")
  assert.equal(isJournalResolved(applied.journal), false)

  const rolledBack = transitionOnStartup(
    makeJournal({ phase: "rolled_back", notificationIntents: [] }),
    { now: 2000 }
  )
  assert.equal(rolledBack.journal.phase, "rolled_back")
  assert.equal(rolledBack.journal.resolvedAt, undefined)
  assert.equal(isJournalResolved(rolledBack.journal), false)

  // A resolved journal never regresses and never loses sent/resynced evidence.
  const resolved = makeJournal({
    phase: "resolved",
    outcome: "accepted-applied",
    resolvedAt: 1500,
    notificationIntents: [{ server: "alpha", state: "resynced" }],
  })
  const stable = transitionOnStartup(resolved, { now: 3000 })
  assert.equal(stable.changed, false)
  assert.equal(stable.journal.phase, "resolved")
  assert.equal(stable.journal.notificationIntents[0].state, "resynced")
})

test("the resolved predicate gates every non-terminal phase", () => {
  for (const phase of LSP_TRANSACTION_PHASES) {
    const journal = makeJournal({ phase, resolvedAt: 1000 })
    const resolved = ["applied", "rolled_back", "resolved"].includes(phase)
    assert.equal(isJournalResolved(journal), resolved, `${phase}`)
  }
  const unsettled = makeJournal({
    phase: "applied",
    resolvedAt: 1000,
    notificationIntents: [{ server: "alpha", state: "unknown" }],
    resyncRequired: ["alpha"],
  })
  assert.equal(isJournalResolved(unsettled), false)
})

test(
  "a durable prepared/authorized journal with no intents aborts directly",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    const transactions = createLspTransactions({ root, host: "opencode-v2" })
    const transactionId = "b".repeat(48)
    await transactions.withRootLock(async (lock) => {
      const prepared = transactions.reserve({
        transactionId,
        tokenHash: HASH,
        principal: {
          host: "opencode-v2",
          profileId: "profile-lsp-test",
          sessionId: "session-lsp-test",
        },
        operations: [
          {
            id: "op-0",
            kind: "replace",
            source: file,
            expectedHashes: { source: "c".repeat(64) },
            expectedIdentities: { source: { dev: 1, ino: 2 } },
            mode: 0o644,
          },
        ],
        notificationIntents: [],
        lock,
      })
      transactions.transition(
        prepared,
        (draft) => {
          draft.phase = "authorized"
        },
        { lock }
      )
    })
    const engine = engineFor(root, control)
    t.after(() => engine.dispose())
    const startup = await engine.recoveryOnStartup()
    assert.equal(startup.busy, false)
    const journal = journalOf(root, transactionId)
    assert.equal(journal.phase, "rolled_back")
    assert.equal(journal.outcome, "aborted-before-mutation")
    assert.ok(Number.isFinite(journal.resolvedAt))
    assert.equal(fs.readFileSync(file, "utf8"), "const value=1\n")
    assert.equal(fs.existsSync(path.join(lspTransactionPaths(root).base, transactionId)), false)
  }
)

test(
  "a crash before mutation reconciles as recovery_required and accepts the before state",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    const engine = engineFor(root, control, { transactionFault: crashOn("before-mutation") })
    const invocation = createInvocation(root)
    const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
    const failed = await engine.execute(
      { action: "format", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    )
    assert.equal(failed.ok, false)
    await engine.dispose()

    const restarted = engineFor(root, control)
    t.after(() => restarted.dispose())
    await restarted.recoveryOnStartup()
    let journal = journalOf(root, preview.transactionId)
    assert.equal(journal.phase, "recovery_required")
    assert.equal(fs.readFileSync(file, "utf8"), "const value=1\n")

    const inspection = assertOk(
      await restarted.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    assert.equal(inspection.recovery.current[0].state, "before")
    assert.equal(JSON.stringify(inspection.recovery).includes(".backup"), false)
    assert.equal(JSON.stringify(inspection.recovery).includes(".stage"), false)

    const recoveryGrant = createLspRecoveryGrant({
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      root,
      transactionId: preview.transactionId,
      journalRevision: inspection.recovery.journalRevision,
      decision: "accept",
      currentHashes: inspection.recovery.current,
      expectedIdentities: inspection.recovery.operations,
    })
    const accepted = assertOk(
      await restarted.execute(
        { action: "recovery", decision: "accept", transactionId: preview.transactionId },
        { invocation, grant: recoveryGrant }
      )
    )
    assert.equal(accepted.transaction.outcome, "accepted-rollback")
    assert.equal(accepted.transaction.phase, "resolved")
    journal = journalOf(root, preview.transactionId)
    assert.equal(isJournalResolved(journal), true)
  }
)

test(
  "a crash after the mutation but before its record is only accepted as partial",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    const engine = engineFor(root, control, { transactionFault: crashOn("after-mutation") })
    const invocation = createInvocation(root)
    const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
    await engine.execute(
      { action: "format", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    )
    assert.equal(fs.readFileSync(file, "utf8"), "const value = 1\n", "the mutation really happened")
    await engine.dispose()

    const restarted = engineFor(root, control)
    t.after(() => restarted.dispose())
    await restarted.recoveryOnStartup()
    const journal = journalOf(root, preview.transactionId)
    assert.equal(journal.phase, "recovery_required")
    const inspection = assertOk(
      await restarted.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    assert.equal(inspection.recovery.current[0].state, "mismatch")
    const grant = createLspRecoveryGrant({
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      root,
      transactionId: preview.transactionId,
      journalRevision: inspection.recovery.journalRevision,
      decision: "accept",
      currentHashes: inspection.recovery.current,
      expectedIdentities: inspection.recovery.operations,
    })
    const accepted = assertOk(
      await restarted.execute(
        { action: "recovery", decision: "accept", transactionId: preview.transactionId },
        { invocation, grant }
      )
    )
    assert.equal(accepted.transaction.outcome, "accepted-partial")
  }
)

test(
  "grant-backed rollback restores the durable before-image and resolves",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    const engine = engineFor(root, control, { transactionFault: crashOn("after-mutation-record") })
    const invocation = createInvocation(root)
    const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
    await engine.execute(
      { action: "format", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    )
    await engine.dispose()

    const restarted = engineFor(root, control)
    t.after(() => restarted.dispose())
    await restarted.recoveryOnStartup()
    const staged = journalOf(root, preview.transactionId)
    assert.equal(staged.phase, "recovery_required")
    assert.match(staged.operations[0].stagingHash, /^[0-9a-f]{64}$/)
    assert.ok(staged.operations[0].stagingIdentity)
    assert.equal(staged.operations[0].stagingMode, fs.statSync(file).mode & 0o7777)
    const inspection = assertOk(
      await restarted.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    const grant = createLspRecoveryGrant({
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      root,
      transactionId: preview.transactionId,
      journalRevision: inspection.recovery.journalRevision,
      decision: "rollback",
      currentHashes: inspection.recovery.current,
      expectedIdentities: inspection.recovery.operations,
    })
    const rolledBack = assertOk(
      await restarted.execute(
        { action: "recovery", decision: "rollback", transactionId: preview.transactionId },
        { invocation, grant }
      )
    )
    assert.equal(rolledBack.transaction.outcome, "accepted-rollback")
    assert.equal(rolledBack.transaction.phase, "resolved")
    assert.equal(fs.readFileSync(file, "utf8"), "const value=1\n")
  }
)

test(
  "a failed rollback is preserved on restart and never becomes accepted-rollback",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    const engine = engineFor(root, control, { transactionFault: crashOn("after-mutation-record") })
    const invocation = createInvocation(root)
    const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
    await engine.execute(
      { action: "format", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    )
    await engine.dispose()

    const restarted = engineFor(root, control, {
      transactionFault: (stage) => {
        if (stage !== "before-rollback") return
        throw new Error("rollback syscall failed")
      },
    })
    t.after(() => restarted.dispose())
    await restarted.recoveryOnStartup()
    const inspection = assertOk(
      await restarted.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    const grant = createLspRecoveryGrant({
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      root,
      transactionId: preview.transactionId,
      journalRevision: inspection.recovery.journalRevision,
      decision: "rollback",
      currentHashes: inspection.recovery.current,
      expectedIdentities: inspection.recovery.operations,
    })
    assertError(
      await restarted.execute(
        { action: "recovery", decision: "rollback", transactionId: preview.transactionId },
        { invocation, grant }
      ),
      "rollback_failed"
    )
    assert.equal(journalOf(root, preview.transactionId).phase, "rollback_failed")

    const third = engineFor(root, control)
    t.after(() => third.dispose())
    await third.recoveryOnStartup()
    assert.equal(journalOf(root, preview.transactionId).phase, "rollback_failed")
    // Force the actual file back to the before state; a rollback_failed journal
    // must still not be accepted as a clean rollback.
    fs.writeFileSync(file, "const value=1\n")
    const thirdInspection = assertOk(
      await third.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    const acceptGrant = createLspRecoveryGrant({
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      root,
      transactionId: preview.transactionId,
      journalRevision: thirdInspection.recovery.journalRevision,
      decision: "accept",
      currentHashes: thirdInspection.recovery.current,
      expectedIdentities: thirdInspection.recovery.operations,
    })
    // With proven before evidence, a rollback_failed journal may be accepted as
    // an accepted-rollback; without proven evidence it must stay unresolved.
    const accepted = assertOk(
      await third.execute(
        { action: "recovery", decision: "accept", transactionId: preview.transactionId },
        { invocation, grant: acceptGrant }
      )
    )
    assert.equal(accepted.transaction.outcome, "accepted-rollback")
    assert.equal(accepted.transaction.phase, "resolved")
    assert.equal(journalOf(root, preview.transactionId).phase, "resolved")
  }
)

test(
  "a durable identity mismatch after a crash resolves only as partial",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    const engine = engineFor(root, control, { transactionFault: crashOn("after-mutation-record") })
    const invocation = createInvocation(root)
    const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
    await engine.execute(
      { action: "format", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    )
    await engine.dispose()
    // Same bytes, different inode: a hash-only recovery would claim success.
    const replacement = path.join(root, "replacement.ts")
    fs.writeFileSync(replacement, fs.readFileSync(file))
    fs.renameSync(replacement, file)

    const restarted = engineFor(root, control)
    t.after(() => restarted.dispose())
    await restarted.recoveryOnStartup()
    const inspection = assertOk(
      await restarted.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    assert.notEqual(inspection.recovery.current[0].state, "after")
    const grant = createLspRecoveryGrant({
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      root,
      transactionId: preview.transactionId,
      journalRevision: inspection.recovery.journalRevision,
      decision: "accept",
      currentHashes: inspection.recovery.current,
      expectedIdentities: inspection.recovery.operations,
    })
    const accepted = assertOk(
      await restarted.execute(
        { action: "recovery", decision: "accept", transactionId: preview.transactionId },
        { invocation, grant }
      )
    )
    assert.notEqual(accepted.transaction.outcome, "accepted-applied")
  }
)

test(
  "notification crashes follow unknown -> resynced -> resolved without replay",
  { skip: SKIP },
  async (t) => {
    for (const stage of ["before-notification", "after-notification"]) {
      await t.test(stage, async () => {
        const root = makeTempDir(t)
        const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
        const destination = path.join(root, "src", "b.ts")
        const control = renameFileControl(root)
        const engine = engineFor(root, control, { transactionFault: crashOn(stage) })
        const invocation = createInvocation(root)
        const preview = assertOk(
          await engine.execute(
            { action: "rename_file", apply: false, source: file, destination },
            { invocation }
          )
        )
        await engine.execute(
          { action: "rename_file", apply: true, applyToken: preview.applyToken },
          { invocation, grant: grantFor({ root, preview }) }
        )
        await engine.dispose()

        const restarted = engineFor(root, control)
        try {
          await restarted.recoveryOnStartup()
          let journal = journalOf(root, preview.transactionId)
          assert.ok(["applied", "recovery_required"].includes(journal.phase), journal.phase)
          assert.equal(isJournalResolved(journal), false)
          assert.deepEqual(journal.resyncRequired, ["fake"])
          assert.equal(journal.notificationIntents[0].state, "unknown")
          assert.equal(fs.existsSync(destination), true)

          const inspection = assertOk(
            await restarted.execute(
              { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
              { invocation }
            )
          )
          // An unresolved notification blocks a grant-backed decision.
          const blockedGrant = createLspRecoveryGrant({
            host: "opencode-v2",
            profileId: "profile-lsp-test",
            sessionId: "session-lsp-test",
            root,
            transactionId: preview.transactionId,
            journalRevision: inspection.recovery.journalRevision,
            decision: "accept",
            currentHashes: inspection.recovery.current,
            expectedIdentities: inspection.recovery.operations,
          })
          assertError(
            await restarted.execute(
              { action: "recovery", decision: "accept", transactionId: preview.transactionId },
              { invocation, grant: blockedGrant }
            ),
            "recovery_required"
          )

          const resynced = await restarted.resyncTransaction(preview.transactionId, {
            invocation,
            servers: ["fake"],
          })
          assert.equal(resynced.transaction.notifications[0].state, "resynced")
          assert.deepEqual(resynced.transaction.resyncRequired, [])
          journal = journalOf(root, preview.transactionId)
          assert.equal(journal.phase, "applied")
          assert.equal(isJournalResolved(journal), false, "resync alone never resolves")
          assert.equal(
            journal.notificationIntents[0].state,
            "resynced",
            "resynced must never be rewritten to sent"
          )
          const settledInspection = assertOk(
            await restarted.execute(
              { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
              { invocation }
            )
          )
          const acceptGrant = createLspRecoveryGrant({
            host: "opencode-v2",
            profileId: "profile-lsp-test",
            sessionId: "session-lsp-test",
            root,
            transactionId: preview.transactionId,
            journalRevision: settledInspection.recovery.journalRevision,
            decision: "accept",
            currentHashes: settledInspection.recovery.current,
            expectedIdentities: settledInspection.recovery.operations,
          })
          const settled = assertOk(
            await restarted.execute(
              { action: "recovery", decision: "accept", transactionId: preview.transactionId },
              { invocation, grant: acceptGrant }
            )
          )
          assert.equal(settled.transaction.outcome, "accepted-applied")
          assert.equal(settled.transaction.phase, "resolved")
          journal = journalOf(root, preview.transactionId)
          assert.equal(journal.notificationIntents[0].state, "resynced")
          const count = () =>
            control.records().filter((entry) => entry.method === "workspace/didRenameFiles").length
          const before = count()
          await waitUntil(() => count() >= before, { message: "notification count" })
          assert.equal(count(), before, "no notification is replayed by resync")
        } finally {
          await restarted.dispose()
        }
      })
    }
  }
)

test(
  "a notification recorded before a crash stays sent and resolves on restart",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const destination = path.join(root, "src", "b.ts")
    const control = renameFileControl(root)
    const engine = engineFor(root, control, {
      transactionFault: crashOn("after-notification-record"),
    })
    const invocation = createInvocation(root)
    const preview = assertOk(
      await engine.execute(
        { action: "rename_file", apply: false, source: file, destination },
        { invocation }
      )
    )
    await engine.execute(
      { action: "rename_file", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    )
    await engine.dispose()
    const restarted = engineFor(root, control)
    t.after(() => restarted.dispose())
    await restarted.recoveryOnStartup()
    let journal = journalOf(root, preview.transactionId)
    assert.equal(journal.notificationIntents[0].state, "sent")
    assert.equal(journal.phase, "applied")
    assert.equal(isJournalResolved(journal), false)
    const inspection = assertOk(
      await restarted.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    const grant = createLspRecoveryGrant({
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      root,
      transactionId: preview.transactionId,
      journalRevision: inspection.recovery.journalRevision,
      decision: "accept",
      currentHashes: inspection.recovery.current,
      expectedIdentities: inspection.recovery.operations,
    })
    const accepted = assertOk(
      await restarted.execute(
        { action: "recovery", decision: "accept", transactionId: preview.transactionId },
        { invocation, grant }
      )
    )
    assert.equal(accepted.transaction.outcome, "accepted-applied")
    journal = journalOf(root, preview.transactionId)
    assert.equal(journal.notificationIntents[0].state, "sent")
    assert.equal(journal.phase, "resolved")
    assert.equal(isJournalResolved(journal), true)
  }
)

test("an unresolved journal blocks new writes on the same root", { skip: SKIP }, async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
  const control = formatControl(root)
  const transactions = createLspTransactions({ root, host: "opencode-v2" })
  await transactions.withRootLock(async (lock) => {
    const prepared = transactions.reserve({
      transactionId: "e".repeat(48),
      tokenHash: HASH,
      principal: {
        host: "opencode-v2",
        profileId: "profile-lsp-test",
        sessionId: "session-lsp-test",
      },
      operations: [
        {
          id: "op-0",
          kind: "replace",
          source: file,
          expectedHashes: { source: HASH },
          expectedIdentities: { source: { dev: 1, ino: 2 } },
          mode: 0o644,
        },
      ],
      notificationIntents: [],
      lock,
    })
    transactions.transition(
      prepared,
      (draft) => {
        draft.phase = "authorized"
      },
      { lock }
    )
  })
  const engine = engineFor(root, control)
  t.after(() => engine.dispose())
  const invocation = createInvocation(root)
  const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
  assertError(
    await engine.execute(
      { action: "format", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    ),
    "recovery_required"
  )
  assert.equal(fs.readFileSync(file, "utf8"), "const value=1\n")
})

test(
  "a crash after staging aborts directly and removes orphan staging",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    const engine = engineFor(root, control, { transactionFault: crashOn("after-staging") })
    const invocation = createInvocation(root)
    const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
    await engine.execute(
      { action: "format", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    )
    await engine.dispose()
    const authorized = journalOf(root, preview.transactionId)
    assert.equal(authorized.phase, "authorized")
    assert.equal(authorized.notificationIntents.length, 0)

    const restarted = engineFor(root, control)
    t.after(() => restarted.dispose())
    await restarted.recoveryOnStartup()
    const journal = journalOf(root, preview.transactionId)
    assert.equal(journal.phase, "rolled_back")
    assert.equal(journal.outcome, "aborted-before-mutation")
    assert.equal(fs.readFileSync(file, "utf8"), "const value=1\n")
    const transactionDirectory = path.join(lspTransactionPaths(root).base, preview.transactionId)
    assert.equal(fs.existsSync(transactionDirectory), false)
  }
)

test(
  "a rollback after a sent rename notification sends the reverse notice at most once",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const destination = path.join(root, "src", "b.ts")
    const control = renameFileControl(root)
    const engine = engineFor(root, control, {
      transactionFault: (stage) => {
        if (stage !== "before-finalize") return
        const error = new Error("simulated crash before finalize")
        error.simulatedCrash = true
        throw error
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
    await engine.execute(
      { action: "rename_file", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    )
    const pending = journalOf(root, preview.transactionId)
    assert.equal(pending.phase, "applied")
    assert.equal(pending.notificationIntents[0].state, "sent")
    assert.equal(pending.resolvedAt, undefined)
    assert.equal(fs.existsSync(destination), true)

    const inspection = assertOk(
      await engine.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    const grant = createLspRecoveryGrant({
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      root,
      transactionId: preview.transactionId,
      journalRevision: inspection.recovery.journalRevision,
      decision: "rollback",
      currentHashes: inspection.recovery.current,
      expectedIdentities: inspection.recovery.operations,
    })
    const rolledBack = assertOk(
      await engine.execute(
        { action: "recovery", decision: "rollback", transactionId: preview.transactionId },
        { invocation, grant }
      )
    )
    assert.equal(rolledBack.transaction.outcome, "accepted-rollback")
    assert.equal(rolledBack.transaction.phase, "resolved")
    assert.equal(fs.existsSync(destination), false)
    assert.equal(fs.readFileSync(file, "utf8"), "const value=1\n")
    await waitUntil(
      () =>
        control.records().filter((entry) => entry.method === "workspace/didRenameFiles").length >=
        2,
      { message: "reverse didRenameFiles" }
    )
    const notifications = control
      .records()
      .filter((entry) => entry.method === "workspace/didRenameFiles")
    assert.equal(notifications.length, 2)
    assert.equal(notifications[1].params.files[0].oldUri, pathToUri(destination))
    assert.equal(notifications[1].params.files[0].newUri, pathToUri(file))
    const journal = journalOf(root, preview.transactionId)
    assert.equal(journal.reverseNotificationIntents[0].state, "sent")
    assert.equal(isJournalResolved(journal), true)
  }
)

test(
  "startup reconciliation of an unchanged journal keeps its revision",
  { skip: SKIP },
  async () => {
    const journal = makeJournal({ phase: "applied", notificationIntents: [] })
    const first = transitionOnStartup(journal, { now: 2000 })
    assert.equal(first.changed, true)
    const revision = first.journal.journalRevision
    const second = transitionOnStartup(first.journal, { now: 3000 })
    assert.equal(second.changed, false)
    assert.equal(second.journal.journalRevision, revision)
    assert.equal(second.journal.updatedAt, first.journal.updatedAt)
  }
)

test(
  "an in-progress rollback is recovered as recovery_required after a crash",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    const engine = engineFor(root, control, { transactionFault: crashOn("after-mutation-record") })
    const invocation = createInvocation(root)
    const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
    await engine.execute(
      { action: "format", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    )
    await engine.dispose()

    const restartA = engineFor(root, control, {
      transactionFault: crashOn("after-rollback-mutation"),
    })
    await restartA.recoveryOnStartup()
    const inspection = assertOk(
      await restartA.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    const rollbackGrant = createLspRecoveryGrant({
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      root,
      transactionId: preview.transactionId,
      journalRevision: inspection.recovery.journalRevision,
      decision: "rollback",
      currentHashes: inspection.recovery.current,
      expectedIdentities: inspection.recovery.operations,
    })
    const crashed = await restartA.execute(
      { action: "recovery", decision: "rollback", transactionId: preview.transactionId },
      { invocation, grant: rollbackGrant }
    )
    assert.equal(crashed.ok, false)
    await restartA.dispose()
    const rolling = journalOf(root, preview.transactionId)
    assert.equal(rolling.phase, "rolling_back")
    assert.ok(rolling.operations.every((operation) => operation.state === "rolling_back"))
    assert.equal(fs.readFileSync(file, "utf8"), "const value=1\n")

    const restartB = engineFor(root, control)
    t.after(() => restartB.dispose())
    await restartB.recoveryOnStartup()
    assert.equal(journalOf(root, preview.transactionId).phase, "recovery_required")
    const secondInspection = assertOk(
      await restartB.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    const acceptGrant = createLspRecoveryGrant({
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      root,
      transactionId: preview.transactionId,
      journalRevision: secondInspection.recovery.journalRevision,
      decision: "accept",
      currentHashes: secondInspection.recovery.current,
      expectedIdentities: secondInspection.recovery.operations,
    })
    const accepted = assertOk(
      await restartB.execute(
        { action: "recovery", decision: "accept", transactionId: preview.transactionId },
        { invocation, grant: acceptGrant }
      )
    )
    assert.equal(accepted.transaction.outcome, "accepted-rollback")
  }
)

test(
  "a pre-rollback resync is not final for a later rollback mutation",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const destination = path.join(root, "src", "b.ts")
    const control = renameFileControl(root)
    const forward = engineFor(root, control, {
      transactionFault: crashOn("before-finalize"),
    })
    const invocation = createInvocation(root)
    const preview = assertOk(
      await forward.execute(
        { action: "rename_file", apply: false, source: file, destination },
        { invocation }
      )
    )
    await forward.execute(
      { action: "rename_file", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    )
    await forward.dispose()

    const firstRollback = engineFor(root, control, {
      transactionFault: crashOn("before-rollback"),
    })
    await firstRollback.recoveryOnStartup()
    let inspection = assertOk(
      await firstRollback.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    let grant = createLspRecoveryGrant({
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      root,
      transactionId: preview.transactionId,
      journalRevision: inspection.recovery.journalRevision,
      decision: "rollback",
      currentHashes: inspection.recovery.current,
      expectedIdentities: inspection.recovery.operations,
    })
    await firstRollback.execute(
      { action: "recovery", decision: "rollback", transactionId: preview.transactionId },
      { invocation, grant }
    )
    await firstRollback.dispose()
    let journal = journalOf(root, preview.transactionId)
    assert.equal(journal.phase, "rolling_back")
    assert.equal(journal.reverseNotificationIntents[0].state, "pending")

    const restarted = engineFor(root, control)
    t.after(() => restarted.dispose())
    await restarted.recoveryOnStartup()
    journal = journalOf(root, preview.transactionId)
    assert.equal(journal.phase, "recovery_required")
    assert.equal(journal.reverseNotificationIntents[0].state, "unknown")
    assert.deepEqual(journal.resyncRequired, ["fake"])

    const preSync = await restarted.resyncTransaction(preview.transactionId, {
      invocation,
      servers: ["fake"],
    })
    assert.equal(preSync.resync.synchronized, true)
    journal = journalOf(root, preview.transactionId)
    assert.equal(
      journal.reverseNotificationIntents[0].state,
      "unknown",
      "a pre-rollback resync must not mark the reverse intent resynced"
    )
    assert.deepEqual(journal.resyncRequired, [])

    inspection = assertOk(
      await restarted.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    grant = createLspRecoveryGrant({
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      root,
      transactionId: preview.transactionId,
      journalRevision: inspection.recovery.journalRevision,
      decision: "rollback",
      currentHashes: inspection.recovery.current,
      expectedIdentities: inspection.recovery.operations,
    })
    const retried = assertOk(
      await restarted.execute(
        { action: "recovery", decision: "rollback", transactionId: preview.transactionId },
        { invocation, grant }
      )
    )
    assert.equal(retried.transaction.phase, "rolled_back")
    assert.equal(retried.transaction.resolvedAt, undefined)
    assert.deepEqual(retried.transaction.resyncRequired, ["fake"])
    assert.equal(fs.readFileSync(file, "utf8"), "const value=1\n")

    const postSync = await restarted.resyncTransaction(preview.transactionId, {
      invocation,
      servers: ["fake"],
    })
    assert.equal(postSync.resync.synchronized, true)
    journal = journalOf(root, preview.transactionId)
    assert.equal(journal.phase, "resolved")
    assert.equal(journal.outcome, "accepted-rollback")
    assert.equal(journal.reverseNotificationIntents[0].state, "sent")
    assert.equal(
      control.records().filter((entry) => entry.method === "workspace/didRenameFiles").length,
      2,
      "sent reverse notices are not replayed"
    )
  }
)

test(
  "a between-operation rollback crash resumes from durable operation state",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const first = writeFile(path.join(root, "src", "a.ts"), "const alpha=1\n")
    const second = writeFile(path.join(root, "src", "b.ts"), "const beta=2\n")
    const control = createControl(root, {
      mode: "basic",
      capabilities: { textDocumentSync: 1, renameProvider: true },
      prepareRename: {
        range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
      },
      rename: {
        changes: {
          [pathToUri(first)]: [
            {
              range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
              newText: "renamed",
            },
          ],
          [pathToUri(second)]: [
            {
              range: { start: { line: 0, character: 6 }, end: { line: 0, character: 10 } },
              newText: "renamed",
            },
          ],
        },
      },
    })
    const engine = engineFor(root, control, { transactionFault: crashOn("before-finalize") })
    const invocation = createInvocation(root)
    const preview = assertOk(
      await engine.execute(
        {
          action: "rename",
          apply: false,
          file: first,
          position: { line: 0, character: 6 },
          newName: "renamed",
        },
        { invocation }
      )
    )
    assert.equal(preview.serverResults[0].documents.length, 2)
    await engine.execute(
      { action: "rename", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    )
    await engine.dispose()

    const rollback = engineFor(root, control, {
      transactionFault: crashOn("after-rollback-record"),
    })
    await rollback.recoveryOnStartup()
    let inspection = assertOk(
      await rollback.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    let grant = createLspRecoveryGrant({
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      root,
      transactionId: preview.transactionId,
      journalRevision: inspection.recovery.journalRevision,
      decision: "rollback",
      currentHashes: inspection.recovery.current,
      expectedIdentities: inspection.recovery.operations,
    })
    await rollback.execute(
      { action: "recovery", decision: "rollback", transactionId: preview.transactionId },
      { invocation, grant }
    )
    await rollback.dispose()
    let journal = journalOf(root, preview.transactionId)
    assert.equal(journal.phase, "rolling_back")
    assert.deepEqual(journal.operations.map((operation) => operation.state).sort(), [
      "rolled_back",
      "rolling_back",
    ])

    const restarted = engineFor(root, control)
    t.after(() => restarted.dispose())
    await restarted.recoveryOnStartup()
    assert.equal(journalOf(root, preview.transactionId).phase, "recovery_required")
    const preSync = await restarted.resyncTransaction(preview.transactionId, {
      invocation,
      servers: ["fake"],
    })
    assert.equal(preSync.resync.synchronized, true)
    inspection = assertOk(
      await restarted.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    grant = createLspRecoveryGrant({
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      root,
      transactionId: preview.transactionId,
      journalRevision: inspection.recovery.journalRevision,
      decision: "rollback",
      currentHashes: inspection.recovery.current,
      expectedIdentities: inspection.recovery.operations,
    })
    const retried = assertOk(
      await restarted.execute(
        { action: "recovery", decision: "rollback", transactionId: preview.transactionId },
        { invocation, grant }
      )
    )
    assert.equal(retried.transaction.outcome, "accepted-rollback")
    assert.equal(fs.readFileSync(first, "utf8"), "const alpha=1\n")
    assert.equal(fs.readFileSync(second, "utf8"), "const beta=2\n")
    journal = journalOf(root, preview.transactionId)
    assert.ok(journal.operations.every((operation) => operation.state === "rolled_back"))
  }
)

test(
  "a repeated rollback never replays a terminal reverse notification",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const destination = path.join(root, "src", "b.ts")
    const control = renameFileControl(root)
    const engine = engineFor(root, control, { transactionFault: crashOn("before-finalize") })
    const invocation = createInvocation(root)
    const preview = assertOk(
      await engine.execute(
        { action: "rename_file", apply: false, source: file, destination },
        { invocation }
      )
    )
    await engine.execute(
      { action: "rename_file", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    )
    await engine.dispose()

    const firstRollback = engineFor(root, control, {
      transactionFault: crashOn("after-rollback-notifications"),
    })
    await firstRollback.recoveryOnStartup()
    const inspection = assertOk(
      await firstRollback.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    const rollbackGrant = createLspRecoveryGrant({
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      root,
      transactionId: preview.transactionId,
      journalRevision: inspection.recovery.journalRevision,
      decision: "rollback",
      currentHashes: inspection.recovery.current,
      expectedIdentities: inspection.recovery.operations,
    })
    await firstRollback.execute(
      { action: "recovery", decision: "rollback", transactionId: preview.transactionId },
      { invocation, grant: rollbackGrant }
    )
    await firstRollback.dispose()
    await waitUntil(
      () =>
        control.records().filter((entry) => entry.method === "workspace/didRenameFiles").length >=
        2,
      { message: "forward and reverse notifications" }
    )
    let journal = journalOf(root, preview.transactionId)
    assert.equal(journal.phase, "rolled_back")
    assert.equal(journal.resolvedAt, undefined)
    assert.equal(journal.reverseNotificationIntents[0].state, "sent")

    const secondRollback = engineFor(root, control)
    t.after(() => secondRollback.dispose())
    await secondRollback.recoveryOnStartup()
    const secondInspection = assertOk(
      await secondRollback.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    const secondGrant = createLspRecoveryGrant({
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      root,
      transactionId: preview.transactionId,
      journalRevision: secondInspection.recovery.journalRevision,
      decision: "rollback",
      currentHashes: secondInspection.recovery.current,
      expectedIdentities: secondInspection.recovery.operations,
    })
    const resolved = assertOk(
      await secondRollback.execute(
        { action: "recovery", decision: "rollback", transactionId: preview.transactionId },
        { invocation, grant: secondGrant }
      )
    )
    assert.equal(resolved.transaction.outcome, "accepted-rollback")
    assert.equal(resolved.transaction.phase, "resolved")
    journal = journalOf(root, preview.transactionId)
    assert.equal(journal.reverseNotificationIntents[0].state, "sent")
    assert.equal(
      control.records().filter((entry) => entry.method === "workspace/didRenameFiles").length,
      2,
      "a terminal reverse notice is never replayed"
    )
  }
)

test(
  "unreadable recovery evidence never resolves or releases the gate",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    const engine = engineFor(root, control, { transactionFault: crashOn("after-mutation-record") })
    const invocation = createInvocation(root)
    const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
    await engine.execute(
      { action: "format", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    )
    await engine.dispose()

    const operations = createFakeSecureMutationOperations(root)
    const originalStat = operations.stat.bind(operations)
    operations.stat = (target) => {
      if (path.resolve(target) === path.resolve(file)) {
        const error = new Error("permission denied")
        error.code = "EACCES"
        throw error
      }
      return originalStat(target)
    }
    const restarted = engineFor(root, control, { operations })
    t.after(() => restarted.dispose())
    await restarted.recoveryOnStartup()
    const inspection = assertOk(
      await restarted.execute(
        { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
        { invocation }
      )
    )
    assert.equal(inspection.recovery.current[0].state, "unreadable")
    const grant = createLspRecoveryGrant({
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "session-lsp-test",
      root,
      transactionId: preview.transactionId,
      journalRevision: inspection.recovery.journalRevision,
      decision: "accept",
      currentHashes: inspection.recovery.current,
      expectedIdentities: inspection.recovery.operations,
    })
    assertError(
      await restarted.execute(
        { action: "recovery", decision: "accept", transactionId: preview.transactionId },
        { invocation, grant }
      ),
      "unsupported"
    )
    assert.equal(isJournalResolved(journalOf(root, preview.transactionId)), false)
  }
)

test("a tampered before-image is never restored", { skip: SKIP }, async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
  const control = formatControl(root)
  const engine = engineFor(root, control, { transactionFault: crashOn("after-mutation-record") })
  const invocation = createInvocation(root)
  const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
  await engine.execute(
    { action: "format", apply: true, applyToken: preview.applyToken },
    { invocation, grant: grantFor({ root, preview }) }
  )
  await engine.dispose()
  const journal = journalOf(root, preview.transactionId)
  fs.writeFileSync(journal.operations[0].backupPath, "tampered-before-image\n")

  const restarted = engineFor(root, control)
  t.after(() => restarted.dispose())
  await restarted.recoveryOnStartup()
  const inspection = assertOk(
    await restarted.execute(
      { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
      { invocation }
    )
  )
  const grant = createLspRecoveryGrant({
    host: "opencode-v2",
    profileId: "profile-lsp-test",
    sessionId: "session-lsp-test",
    root,
    transactionId: preview.transactionId,
    journalRevision: inspection.recovery.journalRevision,
    decision: "rollback",
    currentHashes: inspection.recovery.current,
    expectedIdentities: inspection.recovery.operations,
  })
  const result = await restarted.execute(
    { action: "recovery", decision: "rollback", transactionId: preview.transactionId },
    { invocation, grant }
  )
  assert.equal(result.ok, false)
  assert.ok(["rollback_failed", "unsupported"].includes(result.error.code))
  assert.equal(fs.readFileSync(file, "utf8"), "const value = 1\n")
})

test(
  "a failed document resync leaves intents unknown and resyncRequired",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const destination = path.join(root, "src", "b.ts")
    const control = renameFileControl(root)
    const engine = engineFor(root, control, { transactionFault: crashOn("before-notification") })
    const invocation = createInvocation(root)
    const preview = assertOk(
      await engine.execute(
        { action: "rename_file", apply: false, source: file, destination },
        { invocation }
      )
    )
    await engine.execute(
      { action: "rename_file", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    )
    await engine.dispose()
    fs.unlinkSync(destination)

    const restarted = engineFor(root, control)
    t.after(() => restarted.dispose())
    await restarted.recoveryOnStartup()
    const result = await restarted.resyncTransaction(preview.transactionId, {
      invocation,
      servers: ["fake"],
    })
    assert.equal(result.resync.synchronized, false)
    const journal = journalOf(root, preview.transactionId)
    assert.equal(journal.notificationIntents[0].state, "unknown")
    assert.deepEqual(journal.resyncRequired, ["fake"])
  }
)

test(
  "a terminal fsync with a lost response retries as already_consumed",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
    const control = formatControl(root)
    const engine = engineFor(root, control, { transactionFault: crashOn("after-terminal-fsync") })
    const invocation = createInvocation(root)
    const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
    const crashed = await engine.execute(
      { action: "format", apply: true, applyToken: preview.applyToken },
      { invocation, grant: grantFor({ root, preview }) }
    )
    // The failure is indistinguishable from a lost response, but the durable
    // outcome is already terminal.
    assert.equal(crashed.ok, false)
    const content = fs.readFileSync(file, "utf8")
    const retried = assertOk(
      await engine.execute(
        { action: "format", apply: true, applyToken: preview.applyToken },
        { invocation }
      )
    )
    assert.equal(retried.alreadyConsumed, true)
    assert.equal(retried.transaction.transactionId, preview.transactionId)
    assert.equal(fs.readFileSync(file, "utf8"), content)
    await engine.dispose()
  }
)

test("token outcome lookup is durable, then removed by the 7-day GC", { skip: SKIP }, async (t) => {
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
  const lookup = engine.lookupTransaction(preview.applyToken, { invocation })
  assert.equal(lookup.transaction.transactionId, preview.transactionId)
  assert.equal(lookup.transaction.outcome, "accepted-applied")

  const journal = journalOf(root, preview.transactionId)
  const removed = engine.transactions.gc({
    now: journal.resolvedAt + LSP_TRANSACTION_LIMITS.gcRetentionMs + 1,
  })
  assert.deepEqual(removed, [preview.transactionId])
  assert.throws(() => engine.lookupTransaction(preview.applyToken, { invocation }))
})

test("unresolved journals are capacity-bounded per root", { skip: SKIP }, async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
  const transactions = createLspTransactions({
    root,
    host: "opencode-v2",
    limits: { maxUnresolvedPerRoot: 2 },
  })
  const operation = {
    id: "op-0",
    kind: "replace",
    source: file,
    expectedHashes: { source: HASH },
    expectedIdentities: { source: { dev: 1, ino: 2 } },
    mode: 0o644,
  }
  await transactions.withRootLock(async (lock) => {
    for (let index = 0; index < 2; index += 1) {
      transactions.reserve({
        transactionId: `${index}`.repeat(48).slice(0, 48),
        tokenHash: HASH,
        principal: {
          host: "opencode-v2",
          profileId: "profile-lsp-test",
          sessionId: "session-lsp-test",
        },
        operations: [operation],
        notificationIntents: [],
        lock,
      })
    }
    assert.throws(
      () =>
        transactions.reserve({
          transactionId: "f".repeat(48),
          tokenHash: HASH,
          principal: {
            host: "opencode-v2",
            profileId: "profile-lsp-test",
            sessionId: "session-lsp-test",
          },
          operations: [operation],
          notificationIntents: [],
          lock,
        }),
      (error) => error.code === "ERR_LSP_TRANSACTION_CAPACITY"
    )
  })
})

test("a durable write requires a live root lock", { skip: SKIP }, async (t) => {
  const root = makeTempDir(t)
  const transactions = createLspTransactions({ root, host: "opencode-v2" })
  const journal = makeJournal({ root })
  assert.throws(
    () => transactions.save(journal),
    (error) => error.code === "ERR_LSP_TRANSACTION_BUSY"
  )
  let heldLock
  await transactions.withRootLock(async (lock) => {
    heldLock = lock
    const saved = transactions.save({ ...journal, createdAt: 1, updatedAt: 1 }, { lock })
    assert.equal(saved.journalRevision, 2)
  })
  assert.throws(
    () => transactions.save({ ...journal }, { lock: heldLock }),
    (error) => error.code === "ERR_LSP_TRANSACTION_BUSY"
  )
})

test(
  "startup defers to a live lock owner instead of taking the root over",
  { skip: SKIP },
  async (t) => {
    const root = makeTempDir(t)
    const control = formatControl(root)
    const engine = engineFor(root, control)
    t.after(() => engine.dispose())
    const contender = createLspTransactions({ root, host: "opencode-v2" })
    const lock = contender.acquireRootLock()
    try {
      const startup = await engine.recoveryOnStartup()
      assert.equal(startup.busy, true)
    } finally {
      lock.release()
    }
  }
)

test("all durable notification intents are enumerable only from the journal", () => {
  const journal = makeJournal({
    phase: "applied",
    resolvedAt: 500,
    notificationIntents: [{ server: "fake", state: "resynced" }],
    reverseNotificationIntents: [{ server: "fake", state: "sent" }],
  })
  assert.deepEqual(
    allNotificationIntents(journal).map((intent) => `${intent.server}:${intent.state}`),
    ["fake:resynced", "fake:sent"]
  )
})

test("a cross-session recovery decision is not found", { skip: SKIP }, async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "const value=1\n")
  const control = formatControl(root)
  const engine = engineFor(root, control, { transactionFault: crashOn("after-mutation-record") })
  const invocation = createInvocation(root)
  const preview = assertOk(await engine.execute(formatRequest(file), { invocation }))
  await engine.execute(
    { action: "format", apply: true, applyToken: preview.applyToken },
    { invocation, grant: grantFor({ root, preview }) }
  )
  await engine.dispose()
  const restarted = engineFor(root, control)
  t.after(() => restarted.dispose())
  await restarted.recoveryOnStartup()
  const other = createInvocationContext({
    principal: {
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      sessionId: "other-session",
      kind: "local",
    },
    scope: {
      host: "opencode-v2",
      profileId: "profile-lsp-test",
      parentSessionId: "other-session",
    },
    trustedRoot: root,
    manageAll: false,
  })
  assertError(
    await restarted.execute(
      { action: "recovery", decision: "inspect", transactionId: preview.transactionId },
      { invocation: other }
    ),
    "not_found"
  )
  assertError(
    await restarted.execute(
      { action: "recovery", decision: "accept", transactionId: preview.transactionId },
      { invocation: other, grant: {} }
    ),
    "not_found"
  )
})
