import assert from "node:assert/strict"
import { test } from "node:test"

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

test("the compact contract carries the routing rules and Pi tool mapping", () => {
  const contract = buildPiContract()

  for (const required of [
    "You have superpowers",
    "brainstorming",
    "systematic-debugging",
    "Announce the skill",
    "mcp__<server>__<tool>",
    "tool_search",
    "parallel_status",
    "cancel_task",
    "`/ps`",
    "injected",
    "not acknowledged",
    "no `Task`",
    "SKILL.md",
  ]) {
    assert.ok(contract.includes(required), `contract must mention ${required}`)
  }
  assert.match(contract, /explicit user instructions win/i)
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

test("skips the contract when another Superpowers Pi bootstrap is present", () => {
  const upstream = [userMessage(`You have superpowers. ${SUPERPOWERS_BOOTSTRAP_MARKER}`)]
  assert.equal(injectContract(upstream), undefined)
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
