import assert from "node:assert/strict"
import { test } from "node:test"

import {
  buildLedgerPayload,
  createBindingRecord,
  effectiveAnchor,
  FILE_HISTORY_CUSTOM_TYPES,
  findNewPromptEntries,
  parseLedgerEntries,
  resolveCurrentBinding,
  resolveTargetBinding,
} from "../src/file-history-ledger.js"

const STORE = "store-1"
const WORKSPACE = "workspace-1"
const SHA_A = "a".repeat(40)
const SHA_B = "b".repeat(40)
const SHA_C = "c".repeat(40)

function ledger(records, entryId = "ledger-1", parentId = "t1") {
  return {
    type: "custom",
    id: entryId,
    parentId,
    timestamp: "2026-12-26T00:00:00.000Z",
    customType: FILE_HISTORY_CUSTOM_TYPES.state,
    data: buildLedgerPayload({ storeId: STORE, workspaceId: WORKSPACE, records }),
  }
}

function record(anchorId, snapshot, kind, id) {
  return { bindingId: id, anchorId, snapshot, kind }
}

function user(id, parentId = null) {
  return {
    type: "message",
    id,
    parentId,
    message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
  }
}

function assistant(id, parentId, toolCalls = false) {
  return {
    type: "message",
    id,
    parentId,
    message: {
      role: "assistant",
      content: toolCalls ? [{ type: "toolCall", id: "c1", name: "edit" }] : [],
      timestamp: 2,
    },
  }
}

function toolResult(id, parentId) {
  return {
    type: "message",
    id,
    parentId,
    message: {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "edit",
      content: [],
      isError: false,
    },
  }
}

test("ledger validates versioned records and finds new prompts after a cursor", () => {
  const entries = [
    user("u1", null),
    ledger([record("u1", SHA_A, "pre-prompt", "b1")], "l1", "u1"),
    assistant("a1", "l1", true),
  ]
  const parsed = parseLedgerEntries(entries)
  assert.equal(parsed.errors.length, 0)
  assert.equal(parsed.records.length, 1)
  assert.equal(effectiveAnchor(entries), "a1")
  assert.deepEqual(
    findNewPromptEntries([user("u1"), ledger([], "l1", "u1"), user("u2", "l1")], "l1").map(
      (e) => e.id
    ),
    ["u2"]
  )
  assert.equal(effectiveAnchor([{ type: "model_change", id: "m", parentId: null }]), null)
})

test("target resolution distinguishes pre-prompt, pre-tools, current, metadata, and setup roots", () => {
  const u1 = user("u1", "setup")
  const a1 = assistant("a1", "u1", true)
  const t1 = toolResult("t1", "a1")
  const entries = [
    { type: "model_change", id: "setup", parentId: null },
    u1,
    a1,
    t1,
    ledger(
      [
        record("u1", SHA_A, "pre-prompt", "b1"),
        record("a1", SHA_B, "pre-tools", "b2"),
        record("t1", SHA_C, "current", "b3"),
        record("t1", SHA_A, "current", "b4"),
      ],
      "l1",
      "t1"
    ),
  ]
  const options = { storeId: STORE, workspaceId: WORKSPACE }
  assert.equal(resolveTargetBinding(entries, { ...options, targetId: "u1" }).record.snapshot, SHA_A)
  const assistantResolved = resolveTargetBinding(entries, { ...options, targetId: "a1" })
  assert.equal(assistantResolved.record.snapshot, SHA_B)
  assert.equal(assistantResolved.record.kind, "pre-tools")
  const latestCurrent = resolveTargetBinding(entries, { ...options, targetId: "t1" })
  assert.equal(latestCurrent.record.snapshot, SHA_A)
  const resume = resolveCurrentBinding(entries, options)
  assert.equal(resume.ok, true)
  assert.equal(resume.record.snapshot, SHA_A)

  const toolOnly = [u1, a1, t1]
  assert.equal(
    resolveTargetBinding(toolOnly, { ...options, targetId: "t1" }).ok,
    false,
    "toolResult nodes need an exact current record"
  )

  const rootEntries = [
    { type: "model_change", id: "setup", parentId: null },
    user("u1", "setup"),
    ledger([record("u1", SHA_A, "pre-prompt", "b1")], "l1", "u1"),
  ]
  assert.equal(
    resolveTargetBinding(rootEntries, { ...options, targetId: "setup" }).record.snapshot,
    SHA_A
  )
})

test("tool-less assistant at the leaf prefers departure current; assistant with tools never does", () => {
  const u1 = user("u1")
  const a1 = assistant("a1", "u1", false)
  const options = { storeId: STORE, workspaceId: WORKSPACE }
  const entries = [
    u1,
    a1,
    ledger(
      [
        record("u1", SHA_A, "pre-prompt", "b1"),
        record("a1", SHA_B, "pre-tools", "b2"),
        record("a1", SHA_C, "current", "b3"),
      ],
      "l1",
      "a1"
    ),
  ]
  assert.equal(resolveTargetBinding(entries, { ...options, targetId: "a1" }).record.snapshot, SHA_C)

  const assistantWithTools = assistant("a2", "u1", true)
  const withToolLedger = [
    u1,
    assistantWithTools,
    ledger(
      [
        record("u1", SHA_A, "pre-prompt", "b1"),
        record("a2", SHA_B, "pre-tools", "b2"),
        record("a2", SHA_C, "current", "b3"),
      ],
      "l1",
      "a2"
    ),
  ]
  assert.equal(
    resolveTargetBinding(withToolLedger, { ...options, targetId: "a2" }).record.snapshot,
    SHA_B
  )
})

test("fork-before resolves the selected user prompt while metadata leaves resolve latest current", () => {
  const u1 = user("u1")
  const meta = {
    type: "custom",
    id: "meta",
    parentId: "u1",
    customType: "other-metadata",
    data: {},
  }
  const entries = [
    u1,
    meta,
    ledger(
      [record("u1", SHA_A, "pre-prompt", "b1"), record("u1", SHA_B, "current", "b2")],
      "l1",
      "meta"
    ),
  ]
  const options = { storeId: STORE, workspaceId: WORKSPACE }
  assert.equal(
    resolveTargetBinding(entries, { ...options, targetId: "u1", position: "fork-before" }).record
      .snapshot,
    SHA_A
  )
  const metaResolved = resolveTargetBinding(entries, { ...options, targetId: "meta" })
  assert.equal(metaResolved.ok, true)
  assert.equal(metaResolved.record.snapshot, SHA_B)
  assert.equal(
    createBindingRecord({ anchorId: null, snapshot: SHA_A, kind: "alias" }).anchorId,
    null
  )
})

test("current records stay on the active branch and resume never falls back to an ancestor prompt", () => {
  const u1 = user("u1")
  const a1 = assistant("a1", "u1", true)
  const t1 = toolResult("t1", "a1")
  const u2 = user("u2", "a1")
  const records = [
    record("u1", SHA_A, "pre-prompt", "b1"),
    record("a1", SHA_B, "pre-tools", "b2"),
    record("t1", SHA_C, "current", "b3"),
  ]
  const firstBranchLedger = ledger(records, "l1", "t1")
  const siblingCurrent = ledger([record("t1", SHA_A, "current", "b4")], "l2", "u2")
  const entries = [u1, a1, t1, firstBranchLedger, u2, siblingCurrent]
  const options = { storeId: STORE, workspaceId: WORKSPACE }
  const sibling = resolveTargetBinding(entries, {
    ...options,
    targetId: "l2",
    currentLeafId: "l2",
    position: "resume",
  })
  assert.equal(sibling.ok, true)
  assert.equal(sibling.record.snapshot, SHA_A)

  const original = resolveTargetBinding(entries, {
    ...options,
    targetId: "l1",
    currentLeafId: "l1",
    position: "resume",
  })
  assert.equal(original.ok, true)
  assert.equal(original.record.snapshot, SHA_C)

  const noExact = [u1, a1, t1, ledger(records.slice(0, 2), "l1", "t1")]
  assert.equal(
    resolveTargetBinding(noExact, {
      ...options,
      targetId: "t1",
      currentLeafId: "t1",
      position: "resume",
    }).ok,
    false,
    "resume must not silently fall back to pre-prompt or an older current"
  )
})

test("mid-conversation metadata and setup roots have distinct resolution semantics", () => {
  const setup = { type: "model_change", id: "setup", parentId: null }
  const u1 = user("u1", "setup")
  const a1 = assistant("a1", "u1", false)
  const mid = { type: "model_change", id: "mid", parentId: "a1" }
  const entries = [
    setup,
    u1,
    a1,
    mid,
    ledger(
      [
        record("u1", SHA_A, "pre-prompt", "b1"),
        record("a1", SHA_B, "pre-tools", "b2"),
        record("a1", SHA_C, "current", "b3"),
      ],
      "l1",
      "mid"
    ),
  ]
  const options = { storeId: STORE, workspaceId: WORKSPACE }
  assert.equal(
    resolveTargetBinding(entries, { ...options, targetId: "setup" }).record.snapshot,
    SHA_A
  )
  assert.equal(
    resolveTargetBinding(entries, { ...options, targetId: "mid" }).record.snapshot,
    SHA_C
  )
  const noMidBinding = entries.filter((entry) => entry.id !== "l1")
  assert.equal(resolveTargetBinding(noMidBinding, { ...options, targetId: "mid" }).ok, false)

  const aliasRoot = ledger([record(null, SHA_B, "alias", "root-b")], "root-ledger", null)
  assert.equal(
    resolveTargetBinding([aliasRoot], { ...options, targetId: null }).record.snapshot,
    SHA_B
  )
})

test("metadata prefers an exact anchor over visible-entry fallback and root aliases stay shared", () => {
  const u1 = user("u1")
  const meta = { type: "custom", id: "m", parentId: "u1", customType: "other", data: {} }
  const entries = [
    u1,
    meta,
    ledger(
      [record("u1", SHA_A, "current", "older"), record("m", SHA_B, "current", "exact")],
      "l1",
      "m"
    ),
  ]
  const options = { storeId: STORE, workspaceId: WORKSPACE }
  assert.equal(resolveTargetBinding(entries, { ...options, targetId: "m" }).record.snapshot, SHA_B)
  assert.equal(
    resolveTargetBinding(entries, { ...options, targetId: "m", position: "resume" }).record
      .snapshot,
    SHA_B
  )

  const rootA = ledger([record(null, SHA_B, "alias", "root-exact")], "root-a", null)
  const u2 = user("u2", "root-b")
  const rootB = ledger([record("u2", SHA_A, "pre-prompt", "other-prompt")], "root-b", null)
  assert.equal(
    resolveTargetBinding([rootA, u2, rootB], { ...options, targetId: null }).record.snapshot,
    SHA_B
  )
})
