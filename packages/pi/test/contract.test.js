import assert from "node:assert/strict"
import { test } from "node:test"
import { fingerprintRequestManifest, SKILL_ROUTING_POLICY } from "@omagents/core"

import {
  appendPolicyToSystemPrompt,
  buildPiContract,
  buildPiPolicyBlock,
  CONTRACT_MARKER,
  injectContract,
  insertNote,
  PI_CHILD_LIFECYCLE,
  PI_CONTRACT_VERSION,
  PI_POLICY_MARKER,
  SUPERPOWERS_BOOTSTRAP_MARKER,
} from "../src/contract.js"

const CAPABILITY_PREFERENCE_RULE =
  "When a capability skill names a tool for the requested file type or operation, prefer that tool over an ad-hoc library script. Explicit user tool choices and documented project pipelines remain valid; otherwise, before falling back, verify that the installed capability cannot perform the operation and state the concrete reason."

function userMessage(text) {
  return { role: "user", content: [{ type: "text", text }] }
}

function legacyBootstrapText() {
  return `<EXTREMELY_IMPORTANT>\n${SUPERPOWERS_BOOTSTRAP_MARKER}\n\nYou have superpowers.\n\nThe using-superpowers skill content is included below and is already loaded for this Pi session. Follow it now. Do not try to load using-superpowers again.\n\nInvoke every possibly relevant skill.\n\n## Pi tool mapping\n\nTreat older \`TodoWrite\` references as this task-tracking action.\n</EXTREMELY_IMPORTANT>`
}

test("the compact contract composes the shared guided policy and Pi tool mapping", () => {
  const contract = buildPiContract()

  assert.ok(contract.includes(SKILL_ROUTING_POLICY), "the exact Core policy must be resident")
  assert.equal(CONTRACT_MARKER, "omagents:pi-routing-contract")
  assert.equal(PI_POLICY_MARKER, "omagents:pi-base-tool-policy")
  assert.equal(SUPERPOWERS_BOOTSTRAP_MARKER, "superpowers:using-superpowers bootstrap for pi")
  assert.ok(
    contract.includes(SUPERPOWERS_BOOTSTRAP_MARKER),
    "the upstream extension must suppress itself when OmAgents wins"
  )
  for (const required of [
    "mcp__<server>__<tool>",
    "tool_search",
    "parallel_status",
    "injected",
    "not acknowledged",
    "no `Task`",
    "SKILL.md",
  ]) {
    assert.ok(contract.includes(required), `contract must mention ${required}`)
  }
  // Pi has a real system channel, so the base-tool policy must not be duplicated
  // into the injected contract.
  assert.doesNotMatch(contract, /<Parallel_Execution>/)
  assert.doesNotMatch(contract, /Never a fixed-duration `sleep` loop/)
  assert.match(contract, /explicit native skill invocations/i)
  assert.match(contract, /explicit user request to skip/i)
  assert.match(contract, /Execute approved plans and multi-step tasks continuously/i)
  assert.doesNotMatch(contract, /1%|might apply|BEFORE any response|ABSOLUTELY|EXTREMELY/i)
  assert.doesNotMatch(contract, /docs\/superpowers/)
})

test("the capability-preference rule appears exactly once in the Pi controller contract", () => {
  const contract = buildPiContract()

  assert.equal(
    contract.split(CAPABILITY_PREFERENCE_RULE).length - 1,
    1,
    "the literal capability-preference rule is resident exactly once"
  )
})

test("child contracts disable nested delegation instead of inheriting the parent default", () => {
  const child = buildPiContract({ child: true })
  assert.match(child, /no Board tools or nested subagent surface/)
  assert.match(child, /Do all work inline/)
  assert.doesNotMatch(child, /Use subagents whenever/i)
  assert.doesNotMatch(child, /Default to delegation/i)

  const policy = buildPiPolicyBlock({ child: true })
  assert.match(policy, /Do all work inline/)
  assert.doesNotMatch(policy, /Default to delegation/i)
  assert.equal(appendPolicyToSystemPrompt(policy, { child: true }), policy)
})

test("the system-prompt policy tells the model when and how to run parallel lanes", () => {
  const contract = buildPiPolicyBlock()
  assert.match(contract, /^omagents:pi-base-tool-policy\n/)

  assert.match(contract, /<Parallel_Execution>/)
  assert.match(contract, /<\/Parallel_Execution>/)
  // The concurrency fact is what keeps a model from launching one lane per turn.
  assert.match(contract, /multiple `subagent` calls in one message run concurrently/i)
  assert.match(contract, /## When to delegate/)
  assert.match(contract, /## How to delegate/)
  assert.match(contract, /do not join after every dispatch or turn/i)
  assert.match(contract, /times out[^\n]*`parallel_status`/i)
  assert.match(contract, /inherits the caller's model and thinking level/i)
  assert.match(contract, /dependent work[^\n]*result in the next lane's prompt/i)
  // Every registered background/navigation tool must stay reachable from the
  // resident text; a tool a model never reads about is a tool it never calls.
  for (const tool of [
    "subagent",
    "wait_for_jobs",
    "parallel_status",
    "cancel_task",
    "read_artifact",
    "research_create_run",
    "research_seal_run",
    "research_dispatch",
    "research_status",
    "`lsp`",
  ]) {
    assert.ok(contract.includes(tool), `contract must mention ${tool}`)
  }
  // A child owns no Board tools, so nested lanes must stay explicitly refuted.
  assert.match(contract, /child role registers no Board tools/i)
  // The prohibition always ships with the sanctioned alternative.
  assert.match(contract, /Never a fixed-duration `sleep` loop/)
  assert.match(contract, /one blocking host command that exits with it/)
})

test("the policy block rides in the system prompt, chained and idempotent", () => {
  const base = "You are Pi."
  const extended = appendPolicyToSystemPrompt(base)
  assert.ok(extended.startsWith(base))
  assert.ok(extended.includes(PI_POLICY_MARKER))
  assert.ok(extended.includes("<Parallel_Execution>"))
  // A second extension pass or a resumed session must not duplicate the block.
  assert.equal(appendPolicyToSystemPrompt(extended), extended)
  // An empty system prompt still receives the block, without a blank prefix.
  assert.ok(appendPolicyToSystemPrompt(undefined).startsWith(PI_POLICY_MARKER))
  assert.ok(appendPolicyToSystemPrompt("").startsWith(PI_POLICY_MARKER))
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

function assistantMessage(text) {
  return { role: "assistant", content: [{ type: "text", text }] }
}

/** Drop transient assembly metadata exactly like the manifest fingerprint does. */
function providerVisible(messages) {
  return JSON.parse(
    JSON.stringify(messages, (key, value) => (key === "timestamp" ? undefined : value))
  )
}

function compose(messages, note) {
  const withContract = injectContract(messages)?.messages ?? messages
  return note === undefined ? withContract : insertNote(withContract, note)
}

test("the Pi contract states persisted lane attempts and queued follow-ups", () => {
  const contract = buildPiPolicyBlock()

  assert.equal(PI_CONTRACT_VERSION, 7)
  assert.deepEqual(PI_CHILD_LIFECYCLE, {
    continuation: "native",
    steer: "unsupported",
    resume: "native",
    input: "queued",
  })
  assert.match(contract, /persisted-attempt/i)
  assert.match(contract, /send_message/)
  assert.match(contract, /subagent_fork/)
  assert.match(contract, /never steers an in-flight process/i)
  assert.doesNotMatch(contract, /--no-session|there is no steer, resume, or input/i)
  assert.doesNotMatch(contract, /createWorkspace|create_workspace|new worktree/i)
})

test("a Board update only rewrites the request tail and keeps the cached prefix", () => {
  const history = [userMessage("start"), assistantMessage("ok"), userMessage("now")]
  const first = compose(history, "OUTCOME A")
  const second = compose(history, "OUTCOME B")

  assert.deepEqual(providerVisible(first.slice(0, -1)), providerVisible(second.slice(0, -1)))
  const board = (text, messages) => ({
    placement: "request-tail",
    text,
    messageIndex: messages.length - 1,
    messageCount: messages.length,
  })
  const firstManifest = fingerprintRequestManifest({
    messages: first,
    board: board("OUTCOME A", first),
  })
  const secondManifest = fingerprintRequestManifest({
    messages: second,
    board: board("OUTCOME B", second),
  })
  assert.equal(firstManifest.parts.request.prefixHash, secondManifest.parts.request.prefixHash)
  assert.notEqual(firstManifest.parts.request.tailHash, secondManifest.parts.request.tailHash)
  assert.notEqual(firstManifest.parts.board.hash, secondManifest.parts.board.hash)
  assert.notEqual(firstManifest.hash, secondManifest.hash)
})

test("a tool result appends the note without touching the retained transcript", () => {
  const transcript = [
    userMessage("start"),
    assistantMessage("call"),
    { role: "toolResult", content: [{ type: "text", text: "done" }] },
  ]
  const withContract = injectContract(transcript)?.messages ?? transcript
  const composed = insertNote(withContract, "BOARD")

  assert.deepEqual(composed.slice(0, -1), withContract, "only a new tail message is added")
  assert.equal(composed.at(-1).role, "user")
  const manifest = fingerprintRequestManifest({
    messages: composed,
    board: {
      placement: "request-tail",
      text: "BOARD",
      messageIndex: composed.length - 1,
      messageCount: composed.length,
    },
  })
  assert.equal(manifest.parts.board.placement, "request-tail")
  assert.equal(manifest.parts.board.injected, true)
})

test("a compaction summary stays at the head and the contract never rewrites it", () => {
  const summary = { role: "compactionSummary", content: [{ type: "text", text: "summary" }] }
  const history = [summary, userMessage("continue")]
  const first = compose(history, "OUTCOME A")
  const second = compose(history, "OUTCOME B")

  assert.equal(first[0], summary)
  assert.equal(second[0], summary)
  assert.deepEqual(providerVisible(first.slice(1, -1)), providerVisible(second.slice(1, -1)))
  assert.equal(
    fingerprintRequestManifest({ messages: first }).parts.request.prefixHash,
    fingerprintRequestManifest({ messages: second }).parts.request.prefixHash
  )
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
