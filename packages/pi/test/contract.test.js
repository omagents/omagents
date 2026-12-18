import assert from "node:assert/strict"
import { test } from "node:test"
import { SKILL_ROUTING_POLICY } from "@omagents/core"

import {
  buildPiContract,
  CONTRACT_MARKER,
  injectContract,
  insertNote,
  SUPERPOWERS_BOOTSTRAP_MARKER,
} from "../src/contract.js"

function userMessage(text) {
  return { role: "user", content: [{ type: "text", text }] }
}

function legacyBootstrapText() {
  return `<EXTREMELY_IMPORTANT>\n${SUPERPOWERS_BOOTSTRAP_MARKER}\n\nYou have superpowers.\n\nThe using-superpowers skill content is included below and is already loaded for this Pi session. Follow it now. Do not try to load using-superpowers again.\n\nInvoke every possibly relevant skill.\n\n## Pi tool mapping\n\nTreat older \`TodoWrite\` references as this task-tracking action.\n</EXTREMELY_IMPORTANT>`
}

test("the compact contract composes the shared guided policy and Pi tool mapping", () => {
  const contract = buildPiContract()

  assert.ok(contract.includes(SKILL_ROUTING_POLICY), "the exact Core policy must be resident")
  assert.ok(
    contract.includes(SUPERPOWERS_BOOTSTRAP_MARKER),
    "the upstream extension must suppress itself when OmAgents wins"
  )
  for (const required of [
    "mcp__<server>__<tool>",
    "tool_search",
    "parallel_status",
    "wait_for_jobs",
    "end the turn",
    "wake",
    "In TUI",
    "otherwise call `wait_for_jobs` before ending the turn",
    "sleep",
    "cancel_task",
    "`/ps`",
    "injected",
    "not acknowledged",
    "no `Task`",
    "SKILL.md",
  ]) {
    assert.ok(contract.includes(required), `contract must mention ${required}`)
  }
  assert.match(contract, /parallel_status[^\n]*authoritative/i)
  assert.match(contract, /explicit native skill invocations/i)
  assert.match(contract, /explicit user request to skip/i)
  assert.doesNotMatch(contract, /1%|might apply|BEFORE any response|ABSOLUTELY|EXTREMELY/i)
  assert.doesNotMatch(contract, /docs\/superpowers/)
})

test("injects one contract and refuses to duplicate it on the next request", () => {
  const messages = [userMessage("hi")]
  const once = injectContract(messages)

  assert.ok(once)
  assert.equal(once.messages.length, 2)
  assert.match(once.messages[0].content[0].text, new RegExp(CONTRACT_MARKER))
  assert.equal(injectContract(once.messages), undefined)
  assert.equal(messages.length, 1, "the original list is never mutated")
})

test("replaces a legacy upstream bootstrap instead of yielding to it", () => {
  const request = userMessage("keep this request")
  const injected = injectContract([userMessage(legacyBootstrapText()), request])

  assert.ok(injected)
  assert.equal(injected.messages.length, 2)
  assert.match(injected.messages[0].content[0].text, new RegExp(CONTRACT_MARKER))
  assert.equal(injected.messages[1], request)
  assert.doesNotMatch(JSON.stringify(injected.messages), /You have superpowers\./)
})

test("replaces an upstream-marked legacy body without the current wrapper", () => {
  const legacy = userMessage(
    `You have superpowers. ${SUPERPOWERS_BOOTSTRAP_MARKER}\nThe using-superpowers skill content is included below and is already loaded for this Pi session. Follow it now. Do not try to load using-superpowers again.\n\nInvoke every possibly relevant skill.\n\n## Pi tool mapping\n\nTreat older \`TodoWrite\` references as this task-tracking action.`
  )
  const injected = injectContract([legacy])

  assert.ok(injected)
  assert.equal(injected.messages.length, 1)
  assert.match(injected.messages[0].content[0].text, new RegExp(CONTRACT_MARKER))
  assert.doesNotMatch(injected.messages[0].content[0].text, /You have superpowers\./)
})

test("a stale upstream marker without the legacy body does not suppress the contract", () => {
  const stale = userMessage(`Historical marker only: ${SUPERPOWERS_BOOTSTRAP_MARKER}`)
  const injected = injectContract([stale])

  assert.ok(injected)
  assert.equal(injected.messages.length, 2)
  assert.match(injected.messages[0].content[0].text, new RegExp(CONTRACT_MARKER))
  assert.equal(injected.messages[1], stale)
})

test("preserves non-upstream content sharing a message with the legacy bootstrap", () => {
  const before = { type: "text", text: "BOARD NOTE" }
  const after = { type: "text", text: "keep this too" }
  const mixed = {
    role: "user",
    content: [before, { type: "text", text: legacyBootstrapText() }, after],
  }
  const injected = injectContract([mixed])

  assert.ok(injected)
  assert.equal(injected.messages.length, 2)
  assert.match(injected.messages[0].content[0].text, new RegExp(CONTRACT_MARKER))
  assert.deepEqual(injected.messages[1].content, [before, after])
})

test("preserves same-part prefix and suffix around a structurally valid legacy bootstrap", () => {
  const mixed = userMessage(`before\n${legacyBootstrapText()}\nafter`)
  const injected = injectContract([mixed])

  assert.ok(injected)
  assert.equal(injected.messages.length, 2)
  assert.equal(injected.messages[1].content[0].text.trim(), "before\n\nafter")
})

test("never removes arbitrary user text that merely quotes upstream markers", () => {
  const request = userMessage(
    `Please explain "You have superpowers." and "${SUPERPOWERS_BOOTSTRAP_MARKER}" without changing this sentence.`
  )
  const injected = injectContract([request])

  assert.ok(injected)
  assert.equal(injected.messages.length, 2)
  assert.equal(injected.messages[1], request)
})

test("does not cross an earlier closing tag to find bootstrap content", () => {
  const request = userMessage(
    `<EXTREMELY_IMPORTANT>\n${SUPERPOWERS_BOOTSTRAP_MARKER}\n</EXTREMELY_IMPORTANT>\nKEEP THIS USER TEXT\nYou have superpowers.\nKeep this too.\n</EXTREMELY_IMPORTANT>`
  )
  const injected = injectContract([request])

  assert.ok(injected)
  assert.equal(injected.messages.length, 2)
  assert.equal(injected.messages[1], request)
})

test("does not cross a closing tag in unwrapped legacy-looking content", () => {
  const request = userMessage(
    `You have superpowers. ${SUPERPOWERS_BOOTSTRAP_MARKER}\nThe using-superpowers skill content is included below and is already loaded for this Pi session. Follow it now. Do not try to load using-superpowers again.\n</EXTREMELY_IMPORTANT>\nKEEP THIS USER TEXT\n## Pi tool mapping\n\nTreat older \`TodoWrite\` references as this task-tracking action.`
  )
  const injected = injectContract([request])

  assert.ok(injected)
  assert.equal(injected.messages.length, 2)
  assert.equal(injected.messages[1], request)
})

test("does not strip unwrapped legacy-looking text with a prefix or suffix", () => {
  const legacy = `You have superpowers. ${SUPERPOWERS_BOOTSTRAP_MARKER}\nThe using-superpowers skill content is included below and is already loaded for this Pi session. Follow it now. Do not try to load using-superpowers again.\n\n## Pi tool mapping\n\nTreat older \`TodoWrite\` references as this task-tracking action.`
  for (const text of [`prefix\n${legacy}`, `${legacy}\nsuffix`]) {
    const request = userMessage(text)
    const injected = injectContract([request])
    assert.ok(injected)
    assert.equal(injected.messages[1], request)
  }
})

test("an existing compact contract does not strand a legacy upstream bootstrap", () => {
  const compact = injectContract([]).messages[0]
  const injected = injectContract([compact, userMessage(legacyBootstrapText())])

  assert.ok(injected)
  assert.deepEqual(injected.messages, [compact])
})

test("string content and block content are both inspected for markers", () => {
  assert.equal(injectContract([{ role: "user", content: CONTRACT_MARKER }]), undefined)
})

test("inserts after leading compaction summaries without dropping them", () => {
  const messages = [
    { role: "compactionSummary", content: [{ type: "text", text: "summary" }] },
    userMessage("continue"),
  ]
  const injected = injectContract(messages)

  assert.ok(injected)
  assert.equal(injected.messages.length, 3)
  assert.equal(injected.messages[0].role, "compactionSummary")
  assert.match(injected.messages[1].content[0].text, new RegExp(CONTRACT_MARKER))
  assert.equal(injected.messages[2], messages[1])
})

test("an empty history still receives the contract", () => {
  const injected = injectContract([])
  assert.ok(injected)
  assert.equal(injected.messages.length, 1)
  assert.match(injected.messages[0].content[0].text, new RegExp(CONTRACT_MARKER))
})

test("attaches the note to the final user turn so earlier messages never move", () => {
  const messages = [
    userMessage("first"),
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    userMessage("now"),
  ]

  const injected = insertNote(messages, "BOARD")

  assert.equal(injected.length, messages.length)
  assert.equal(injected[0], messages[0])
  assert.equal(injected[1], messages[1])
  assert.deepEqual(injected[2].content, [{ type: "text", text: "BOARD" }, ...messages[2].content])
  assert.equal(messages[2].content.length, 1, "the original message is never mutated")
})

test("a changed note leaves the cached history prefix byte-identical", () => {
  const messages = [
    userMessage("first"),
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    userMessage("now"),
  ]

  const first = insertNote(messages, "OUTCOME A")
  const second = insertNote(messages, "OUTCOME B")

  assert.deepEqual(first.slice(0, -1), messages.slice(0, -1))
  assert.deepEqual(second.slice(0, -1), messages.slice(0, -1))
  assert.deepEqual(first.at(-1).content.slice(1), messages.at(-1).content)
  assert.deepEqual(second.at(-1).content.slice(1), messages.at(-1).content)
  assert.notDeepEqual(first.at(-1), second.at(-1))
})

test("appends a trailing note when the last turn is a tool result", () => {
  const toolResult = { role: "toolResult", content: [{ type: "text", text: "done" }] }
  const messages = [
    userMessage("first"),
    { role: "assistant", content: [{ type: "text", text: "call" }] },
    toolResult,
  ]

  const injected = insertNote(messages, "BOARD")

  assert.equal(injected.length, messages.length + 1)
  assert.deepEqual(injected.slice(0, -1), messages)
  assert.equal(injected.at(-1).role, "user")
  assert.deepEqual(injected.at(-1).content, [{ type: "text", text: "BOARD" }])
  assert.equal(typeof injected.at(-1).timestamp, "number")
})

test("never merges the note into the injected routing contract", () => {
  const contract = injectContract([]).messages
  const injected = insertNote(contract, "BOARD")

  assert.equal(injected.length, 2)
  assert.equal(injected[0], contract[0])
  assert.match(injected[0].content[0].text, new RegExp(CONTRACT_MARKER))
  assert.deepEqual(injected[1].content, [{ type: "text", text: "BOARD" }])
})

test("wraps string user content when the note is attached", () => {
  const messages = [{ role: "user", content: "carry on" }]
  const injected = insertNote(messages, "BOARD")

  assert.equal(injected.length, 1)
  assert.deepEqual(injected[0].content, [
    { type: "text", text: "BOARD" },
    { type: "text", text: "carry on" },
  ])
})

test("adds the note when the history is empty", () => {
  const injected = insertNote([], "BOARD")

  assert.equal(injected.length, 1)
  assert.deepEqual(injected[0].content, [{ type: "text", text: "BOARD" }])
})
