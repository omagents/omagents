import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import path from "node:path"
import { test } from "node:test"

import {
  fingerprintRequestManifest,
  REQUEST_BOARD_PLACEMENTS,
  REQUEST_LIFECYCLE_OPERATIONS,
  REQUEST_MANIFEST_SCHEMA_VERSION,
  REQUEST_MANIFEST_UNKNOWN,
  resolveHostCapabilities,
} from "../src/index.js"

function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

function userMessage(text, extra = {}) {
  return { role: "user", content: [{ type: "text", text }], ...extra }
}

function assertFrozen(value) {
  assert.ok(Object.isFrozen(value))
}

test("a missing manifest is a frozen versioned unknown projection", () => {
  const manifest = fingerprintRequestManifest()

  assert.equal(manifest.schemaVersion, REQUEST_MANIFEST_SCHEMA_VERSION)
  assert.equal(manifest.schemaVersion, 1)
  assert.match(manifest.hash, /^[0-9a-f]{64}$/)
  assert.equal(REQUEST_MANIFEST_UNKNOWN, "unknown")
  assert.deepEqual(REQUEST_LIFECYCLE_OPERATIONS, ["cancel", "continuation", "input"])
  assert.deepEqual(REQUEST_BOARD_PLACEMENTS, ["request-tail", "final-user-turn", "system-context"])

  assertFrozen(manifest)
  assertFrozen(manifest.parts)
  for (const part of [
    "host",
    "hostVersion",
    "contract",
    "workspace",
    "board",
    "request",
    "skills",
    "mcp",
  ]) {
    assert.equal(manifest.parts[part], "unknown", `${part} is unknown without evidence`)
  }
  assert.deepEqual(manifest.parts.lifecycle, {
    cancel: "unknown",
    continuation: "unknown",
    input: "unknown",
  })
  assertFrozen(manifest.parts.lifecycle)

  assert.deepEqual(fingerprintRequestManifest(), manifest, "the manifest is deterministic")
})

test("host and version evidence is bounded and never invented", () => {
  assert.equal(
    fingerprintRequestManifest({ host: "  pi  ", hostVersion: " 1.12.4 " }).parts.host,
    "pi"
  )
  assert.equal(
    fingerprintRequestManifest({ host: "pi", hostVersion: "1.12.4" }).parts.hostVersion,
    "1.12.4"
  )
  for (const host of [undefined, null, 42, {}, "", "   "]) {
    assert.equal(
      fingerprintRequestManifest({ host }).parts.host,
      "unknown",
      `host ${JSON.stringify(host)} is unknown`
    )
  }
  for (const hostVersion of [undefined, null, 1.5, [], "", "x".repeat(200)]) {
    assert.equal(
      fingerprintRequestManifest({ hostVersion }).parts.hostVersion,
      "unknown",
      `version ${JSON.stringify(hostVersion)} is unknown`
    )
  }
})

test("the resident contract is versioned and hashed instead of copied", () => {
  const first = fingerprintRequestManifest({
    contract: { marker: "omagents:pi-routing-contract", version: 1, text: "resident text" },
  })
  const second = fingerprintRequestManifest({
    contract: { marker: "omagents:pi-routing-contract", version: 1, text: "other text" },
  })

  assert.deepEqual(first.parts.contract, {
    marker: "omagents:pi-routing-contract",
    version: 1,
    hash: sha256("resident text"),
  })
  assert.notEqual(first.parts.contract.hash, second.parts.contract.hash)
  assert.equal(first.parts.contract.text, undefined, "raw contract text never enters the manifest")
  assert.ok(!JSON.stringify(first).includes("resident text"))
  assert.notEqual(first.hash, second.hash)

  for (const contract of [
    undefined,
    null,
    {},
    { marker: "", text: "text" },
    { marker: "m" },
    { marker: "m", text: 42 },
    { marker: "x".repeat(200), text: "text" },
  ]) {
    assert.equal(
      fingerprintRequestManifest({ contract }).parts.contract,
      "unknown",
      `contract ${JSON.stringify(contract)} is unknown`
    )
  }
})

test("workspace evidence is a canonical hash of a real absolute cwd", () => {
  const cwd = path.resolve("/tmp/omagents-request-work")
  const first = fingerprintRequestManifest({ cwd })
  const reused = fingerprintRequestManifest({ cwd: path.join(cwd, "nested", "..") })
  const other = fingerprintRequestManifest({ cwd: path.resolve("/tmp/omagents-other-work") })

  assert.match(first.parts.workspace.identity, /^[0-9a-f]{64}$/)
  assert.equal(reused.parts.workspace.identity, first.parts.workspace.identity)
  assert.notEqual(other.parts.workspace.identity, first.parts.workspace.identity)
  assert.equal(first.parts.workspace.path, undefined)
  assert.ok(!JSON.stringify(first).includes(cwd), "the physical path never enters the manifest")

  for (const candidate of [undefined, null, 42, "", "relative/work", "./work"]) {
    assert.equal(
      fingerprintRequestManifest({ cwd: candidate }).parts.workspace,
      "unknown",
      `cwd ${JSON.stringify(candidate)} is not real evidence`
    )
  }
})

test("Board evidence records the note placement and its real message position", () => {
  const manifest = fingerprintRequestManifest({
    board: {
      placement: "request-tail",
      text: "### Background Job Board",
      messageIndex: 2,
      messageCount: 3,
    },
  })
  assert.deepEqual(manifest.parts.board, {
    placement: "request-tail",
    injected: true,
    hash: sha256("### Background Job Board"),
    messageIndex: 2,
    atTail: true,
  })
  assert.equal(manifest.parts.board.text, undefined)

  const midHistory = fingerprintRequestManifest({
    board: {
      placement: "final-user-turn",
      text: "### Background Job Board",
      messageIndex: 2,
      messageCount: 4,
    },
  })
  assert.deepEqual(midHistory.parts.board, {
    placement: "final-user-turn",
    injected: true,
    hash: sha256("### Background Job Board"),
    messageIndex: 2,
    atTail: false,
  })

  const tailUserTurn = fingerprintRequestManifest({
    board: {
      placement: "final-user-turn",
      text: "note",
      messageIndex: 3,
      messageCount: 4,
    },
  })
  assert.equal(tailUserTurn.parts.board.atTail, true)

  const system = fingerprintRequestManifest({
    board: { placement: "system-context", text: "snapshot" },
  })
  assert.deepEqual(system.parts.board, {
    placement: "system-context",
    injected: true,
    hash: sha256("snapshot"),
    messageIndex: "unknown",
    atTail: false,
  })

  const absent = fingerprintRequestManifest({
    board: { placement: "request-tail", text: "", messageIndex: 0, messageCount: 1 },
  })
  assert.deepEqual(absent.parts.board, {
    placement: "request-tail",
    injected: false,
    hash: sha256(""),
    messageIndex: 0,
    atTail: true,
  })

  // A message placement without a provable position is not evidence, and a
  // note that is not actually last is never relabelled as a request tail.
  for (const board of [
    undefined,
    { placement: "conversation-head", text: "x", messageIndex: 0, messageCount: 1 },
    { placement: "request-tail", text: 42, messageIndex: 0, messageCount: 1 },
    { text: "x", messageIndex: 0, messageCount: 1 },
    { placement: "final-user-turn", text: "x" },
    { placement: "final-user-turn", text: "x", messageIndex: 3, messageCount: 3 },
    { placement: "final-user-turn", text: "x", messageIndex: -1, messageCount: 2 },
    { placement: "request-tail", text: "x" },
    { placement: "request-tail", text: "x", messageIndex: 1, messageCount: 3 },
  ]) {
    assert.equal(
      fingerprintRequestManifest({ board }).parts.board,
      "unknown",
      `board ${JSON.stringify(board)} is unknown`
    )
  }
})

test("a mid-history Board note truthfully moves the recorded prefix", () => {
  const history = (board) => [
    { role: "user", content: [{ type: "text", text: "start" }] },
    { role: "assistant", content: [{ type: "text", text: "working" }] },
    {
      role: "user",
      content: [
        { type: "text", text: board },
        { type: "text", text: "now" },
      ],
    },
    { role: "tool", content: [{ type: "text", text: "tool output" }] },
  ]
  const boardOptions = (text) => ({
    placement: "final-user-turn",
    text,
    messageIndex: 2,
    messageCount: 4,
  })

  const first = fingerprintRequestManifest({
    messages: history("BOARD A"),
    board: boardOptions("BOARD A"),
  })
  const second = fingerprintRequestManifest({
    messages: history("BOARD B"),
    board: boardOptions("BOARD B"),
  })

  assert.equal(first.parts.board.messageIndex, 2)
  assert.equal(first.parts.board.atTail, false)
  // The Board-bearing turn is inside the recorded prefix, so the change is
  // reported truthfully instead of claiming a stable prefix.
  assert.notEqual(first.parts.request.prefixHash, second.parts.request.prefixHash)
  assert.notEqual(first.parts.board.hash, second.parts.board.hash)

  // The final-turn case really is tail-only: the prefix never moves.
  const tailHistory = (board) => [
    { role: "user", content: [{ type: "text", text: "start" }] },
    { role: "assistant", content: [{ type: "text", text: "working" }] },
    {
      role: "user",
      content: [
        { type: "text", text: board },
        { type: "text", text: "now" },
      ],
    },
  ]
  const tailOptions = (text) => ({
    placement: "final-user-turn",
    text,
    messageIndex: 2,
    messageCount: 3,
  })
  const tailFirst = fingerprintRequestManifest({
    messages: tailHistory("BOARD A"),
    board: tailOptions("BOARD A"),
  })
  const tailSecond = fingerprintRequestManifest({
    messages: tailHistory("BOARD B"),
    board: tailOptions("BOARD B"),
  })
  assert.equal(tailFirst.parts.board.atTail, true)
  assert.equal(tailFirst.parts.request.prefixHash, tailSecond.parts.request.prefixHash)
  assert.notEqual(tailFirst.parts.request.tailHash, tailSecond.parts.request.tailHash)
})

test("request evidence separates the stable prefix from the mutable tail", () => {
  const history = [userMessage("first"), { role: "assistant", content: "ok" }]
  const baseline = fingerprintRequestManifest({ messages: history })
  assert.equal(baseline.parts.request.messageCount, 2)
  assert.match(baseline.parts.request.prefixHash, /^[0-9a-f]{64}$/)
  assert.match(baseline.parts.request.tailHash, /^[0-9a-f]{64}$/)
  assert.notEqual(baseline.parts.request.prefixHash, baseline.parts.request.tailHash)

  const tailChanged = fingerprintRequestManifest({
    messages: [...history.slice(0, -1), { role: "assistant", content: "different" }],
  })
  assert.equal(
    tailChanged.parts.request.prefixHash,
    baseline.parts.request.prefixHash,
    "a tail-only change never moves the prefix"
  )
  assert.notEqual(tailChanged.parts.request.tailHash, baseline.parts.request.tailHash)

  const prefixChanged = fingerprintRequestManifest({
    messages: [userMessage("changed"), ...history.slice(1)],
  })
  assert.notEqual(prefixChanged.parts.request.prefixHash, baseline.parts.request.prefixHash)

  // Volatile time metadata is never part of the request identity.
  const stamped = history.map((message, index) => ({
    ...message,
    timestamp: 1_000 + index,
    time: { created: 1_000 + index },
  }))
  assert.deepEqual(
    fingerprintRequestManifest({ messages: stamped }).parts.request,
    baseline.parts.request
  )
  assert.ok(!JSON.stringify(baseline).includes("first"), "message text is only hashed")

  for (const messages of [undefined, null, "messages", {}]) {
    assert.equal(
      fingerprintRequestManifest({ messages }).parts.request,
      "unknown",
      `messages ${JSON.stringify(messages)} are unknown`
    )
  }
  const circular = { role: "user", content: [] }
  circular.self = circular
  assert.equal(fingerprintRequestManifest({ messages: [circular] }).parts.request, "unknown")
})

test("lifecycle evidence is the resolved host capability, fail closed", () => {
  const pi = resolveHostCapabilities({
    host: "pi",
    hostVersion: "1.12.4",
    evidence: {
      board: { status: "durable", writable: true, artifacts: true },
      ownership: "owned",
      os: { "process-group": true },
    },
  })
  const piManifest = fingerprintRequestManifest({ capabilities: pi })
  assert.deepEqual(piManifest.parts.lifecycle, {
    cancel: "supported",
    continuation: "unsupported",
    input: "unsupported",
  })

  const opencode = resolveHostCapabilities({
    host: "opencode-v2",
    hostVersion: "2.5.1",
    evidence: { hooks: { "session.interrupt": true, "session.followup": true } },
  })
  assert.equal(
    fingerprintRequestManifest({ capabilities: opencode }).parts.lifecycle.continuation,
    "supported",
    "OpenCode continuation is exposed only when the native follow-up is proven"
  )

  const unproven = resolveHostCapabilities({
    host: "opencode-v2",
    hostVersion: "2.5.1",
    evidence: { hooks: { "session.interrupt": true } },
  })
  assert.deepEqual(fingerprintRequestManifest({ capabilities: unproven }).parts.lifecycle, {
    cancel: "supported",
    continuation: "unknown",
    input: "unsupported",
  })

  const bogus = fingerprintRequestManifest({
    capabilities: { capabilities: { cancel: { status: "SUPPORTED" }, input: true } },
  })
  assert.deepEqual(bogus.parts.lifecycle, {
    cancel: "unknown",
    continuation: "unknown",
    input: "unknown",
  })
})

test("skill and MCP evidence is versioned, bounded, and secret free", () => {
  const manifest = fingerprintRequestManifest({
    skills: { version: "0.25.1", count: 31 },
    mcp: {
      servers: ["websearch", "agentmemory", "websearch"],
      headers: { Authorization: "Bearer sk-live-secret" },
      url: "https://user:sk-live-secret@example.invalid/mcp",
    },
    env: { EXA_API_KEY: "sk-live-secret" },
    apiKey: "sk-live-secret",
  })

  assert.deepEqual(manifest.parts.skills, { version: "0.25.1", count: 31 })
  assert.deepEqual(manifest.parts.mcp, { servers: ["agentmemory", "websearch"] })
  assert.ok(!JSON.stringify(manifest).includes("sk-live-secret"))
  assert.ok(!JSON.stringify(manifest).includes("example.invalid"))
  assert.ok(!JSON.stringify(manifest).includes("Authorization"))

  assert.equal(
    fingerprintRequestManifest({ skills: { version: "", count: -1 } }).parts.skills,
    "unknown"
  )
  assert.deepEqual(fingerprintRequestManifest({ skills: { version: "1.0.0" } }).parts.skills, {
    version: "1.0.0",
    count: "unknown",
  })
  assert.deepEqual(fingerprintRequestManifest({ skills: { count: 31 } }).parts.skills, {
    version: "unknown",
    count: 31,
  })
  for (const mcp of [undefined, {}, { servers: "websearch" }, { servers: [""] }]) {
    assert.equal(
      fingerprintRequestManifest({ mcp }).parts.mcp,
      "unknown",
      `mcp ${JSON.stringify(mcp)} is unknown`
    )
  }
})

test("the manifest hash covers every part and ignores caller-only fields", () => {
  const base = fingerprintRequestManifest({
    host: "pi",
    hostVersion: "1.12.4",
    cwd: path.resolve("/tmp/omagents-manifest"),
  })
  const changed = fingerprintRequestManifest({
    host: "pi",
    hostVersion: "1.13.0",
    cwd: path.resolve("/tmp/omagents-manifest"),
  })
  assert.notEqual(base.hash, changed.hash)
  assert.notEqual(base.parts.hostVersion, changed.parts.hostVersion)

  const extra = fingerprintRequestManifest({
    host: "pi",
    hostVersion: "1.12.4",
    cwd: path.resolve("/tmp/omagents-manifest"),
    unknownCallerField: { anything: true },
    secret: "sk-live-secret",
  })
  assert.equal(extra.hash, base.hash)
  assert.deepEqual(extra.parts, base.parts)
  assert.ok(!JSON.stringify(extra).includes("sk-live-secret"))
})
