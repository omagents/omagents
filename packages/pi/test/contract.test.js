import assert from "node:assert/strict"
import { test } from "node:test"

import {
  buildPiContract,
  CONTRACT_MARKER,
  injectContract,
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
