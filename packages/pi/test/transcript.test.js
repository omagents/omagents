import assert from "node:assert/strict"
import { test } from "node:test"

import {
  createTranscriptHandle,
  encodeTranscriptDocument,
  formatActivity,
  formatFailureDigest,
  formatTranscriptEntry,
  MAX_TRANSCRIPT_DOCUMENT_BYTES,
  parseTranscriptDocument,
  redactCredentials,
  sanitizeTranscriptText,
  sliceTranscript,
  stripTerminalControls,
  truncateUtf8Bytes,
} from "../src/transcript.js"

function makeHandle(overrides = {}) {
  let clock = 100
  return createTranscriptHandle({
    jobId: "job-1",
    description: "scan repo",
    model: { provider: "p", id: "m" },
    thinking: "low",
    cwd: "/work",
    prompt: "do the work",
    now: () => (clock += 1),
    ...overrides,
  })
}

test("seed meta/user records are pinned, prompt deduped by sha, and ignored events stay out", () => {
  const handle = makeHandle()
  handle.record({
    type: "message_end",
    message: { role: "user", content: "do the work" },
  })
  handle.record({ type: "message_start", message: { role: "assistant", content: [] } })
  handle.record({ type: "turn_end", message: {}, toolResults: [] })
  handle.record({ type: "agent_end", messages: [{ role: "user", content: "do the work" }] })
  handle.record({
    type: "message_end",
    message: { role: "toolResult", content: "duplicate" },
  })
  handle.record({ type: "message_end", message: { role: "user", content: "a second prompt" } })
  const snapshot = handle.snapshot()
  assert.deepEqual(
    snapshot.entries.map((entry) => entry.kind),
    ["meta", "user", "user"]
  )
  assert.equal(snapshot.entries[0].pinned, true)
  assert.equal(snapshot.entries[1].pinned, true)
  assert.equal(snapshot.entries[1].promptSha256.length, 64)
  assert.equal(snapshot.entries[2].text, "a second prompt")
  assert.equal(handle.hasAssistantMessage(), false)
})

test("assistant streaming activity correlates concurrent toolcalls by contentIndex", () => {
  const handle = makeHandle()
  handle.record({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hello " },
  })
  assert.match(formatActivity(handle.activity()), /hello/)
  handle.record({
    type: "message_update",
    assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, id: "c1", toolName: "bash" },
  })
  handle.record({
    type: "message_update",
    assistantMessageEvent: { type: "toolcall_start", contentIndex: 2, id: "c2", toolName: "read" },
  })
  handle.record({
    type: "message_update",
    assistantMessageEvent: { type: "toolcall_delta", contentIndex: 2, delta: '{"path":' },
  })
  handle.record({
    type: "message_update",
    assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: '{"command":"ls"}' },
  })
  assert.equal(handle.activity().toolName, "bash")
  handle.record({
    type: "message_update",
    assistantMessageEvent: { type: "toolcall_delta", contentIndex: 2, delta: '"a.js"}' },
  })
  assert.equal(handle.activity().toolName, "read")
  assert.match(formatActivity(handle.activity()), /read/)
  handle.record({
    type: "tool_execution_start",
    toolCallId: "c1",
    toolName: "bash",
    args: { command: "ls" },
  })
  handle.record({
    type: "tool_execution_end",
    toolCallId: "c1",
    toolName: "bash",
    result: { content: [{ type: "text", text: "ok" }] },
    isError: false,
    durationMs: 12,
  })
  handle.record({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      stopReason: "stop",
      usage: { input: 3, output: 2 },
    },
  })
  const entries = handle.snapshot().entries
  assert.ok(entries.some((entry) => entry.kind === "tool_call" && entry.toolName === "bash"))
  assert.ok(entries.some((entry) => entry.kind === "tool_result" && entry.output === "ok"))
  const assistant = entries.find((entry) => entry.kind === "message")
  assert.equal(assistant.text, "done")
  assert.equal(assistant.stopReason, "stop")
  assert.equal(handle.hasAssistantMessage(), true)
  assert.match(formatActivity(handle.activity()), /done/)
})

test("stderr uses a non-fatal streaming decoder and stops after freeze", () => {
  const handle = makeHandle()
  handle.recordStderr(Buffer.from([0xff, 0xfe]))
  handle.recordStderr("line one\nline two\r\n")
  handle.endStderr()
  const stderr = handle.snapshot().entries.filter((entry) => entry.kind === "stderr")
  assert.ok(stderr.length >= 2)
  assert.match(stderr.map((entry) => entry.text).join("\n"), /line one/)
  handle.record({ type: "message_end", message: { role: "assistant", content: "x" } })
  handle.freeze()
  const count = handle.snapshot().entries.length
  handle.record({ type: "message_end", message: { role: "assistant", content: "late" } })
  handle.recordStderr("late stderr\n")
  assert.equal(handle.snapshot().entries.length, count)
})

test("ring eviction keeps pinned launch records and the document stays within 512 KiB", () => {
  const handle = makeHandle()
  for (let index = 0; index < 800; index += 1) {
    handle.record({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "x".repeat(600) }] },
    })
  }
  handle.setTerminal({ state: "failed", error: { code: "CHILD_EXIT", message: "boom" } })
  handle.freeze()
  const snapshot = handle.snapshot()
  assert.ok(snapshot.droppedEntries > 0)
  assert.ok(snapshot.entries.some((entry) => entry.kind === "meta" && entry.pinned))
  assert.ok(snapshot.entries.some((entry) => entry.kind === "user" && entry.pinned))
  const document = encodeTranscriptDocument(snapshot)
  assert.ok(document.length <= MAX_TRANSCRIPT_DOCUMENT_BYTES)
  const parsed = parseTranscriptDocument(document)
  assert.equal(parsed.entries.length, snapshot.entries.length)
  assert.equal(parsed.meta.description, "scan repo")
  assert.ok(parsed.droppedEntries >= snapshot.droppedEntries)
  const oversized = encodeTranscriptDocument({
    meta: { description: "big" },
    droppedEntries: 0,
    entries: Array.from({ length: 700 }, (_, index) => ({
      v: 1,
      seq: index,
      ts: 1,
      kind: "message",
      role: "assistant",
      text: "y".repeat(900),
    })),
  })
  assert.ok(oversized.length <= MAX_TRANSCRIPT_DOCUMENT_BYTES)
})

test("slice filters by kinds/cursor and meta stays separate", () => {
  const handle = makeHandle()
  handle.record({ type: "message_end", message: { role: "assistant", content: "a1" } })
  handle.record({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: {} })
  handle.record({
    type: "tool_execution_end",
    toolCallId: "c1",
    toolName: "bash",
    result: { content: "out" },
    isError: true,
  })
  handle.record({ type: "message_end", message: { role: "assistant", content: "a2" } })
  handle.noteProblem({ code: "JSONL_MALFORMED", message: "bad line" })
  handle.freeze()
  const snapshot = handle.snapshot()
  const all = sliceTranscript(snapshot, { tail: 3 })
  assert.equal(all.meta.description, "scan repo")
  assert.ok(all.hasMore)
  const tools = sliceTranscript(snapshot, { kinds: ["tool"], tail: 10 })
  assert.deepEqual(
    tools.entries.map((entry) => entry.kind),
    ["tool_call", "tool_result"]
  )
  const errors = sliceTranscript(snapshot, { kinds: ["error"], tail: 10 })
  assert.ok(errors.entries.some((entry) => entry.kind === "lifecycle" && entry.isProblem === true))
  const messages = sliceTranscript(snapshot, { kinds: ["message"], tail: 10 })
  assert.ok(messages.entries.some((entry) => entry.kind === "user"))
  const cursor = sliceTranscript(snapshot, { tail: 2, beforeSeq: all.lastSeq })
  assert.ok(cursor.entries.every((entry) => entry.seq < all.lastSeq))
  const every = sliceTranscript(snapshot, { all: true })
  assert.ok(every.entries.length >= 5)
})

test("display sanitation strips terminal escapes and redacts credentials without paths", () => {
  const injected = "\u001b[31mred\u001b[0m \u001b]0;title\u0007\u001b[2Jok\u0007"
  assert.equal(stripTerminalControls(injected), "red ok")
  const credentials = [
    "curl -H 'Authorization: Bearer abcdef123456' https://example.com",
    "https://user:pass@example.com/path",
    "api_key=supersecret token: tok123 password=pw secret=s3",
  ].join("\n")
  const redacted = sanitizeTranscriptText(credentials)
  assert.doesNotMatch(redacted, /abcdef123456/)
  assert.doesNotMatch(redacted, /user:pass/)
  assert.doesNotMatch(redacted, /supersecret|tok123|pw|s3/)
  assert.match(redacted, /https:\/\/\[redacted\]:\[redacted\]@example.com/)
  const withPath = redactCredentials("cat /home/user/project/secret.txt token=abc")
  assert.match(withPath, /\/home\/user\/project\/secret\.txt/)
  assert.doesNotMatch(withPath, /token=abc/)
})

test("failure digest is deterministic and bounded, and formats entries readably", () => {
  const handle = makeHandle()
  handle.record({
    type: "tool_execution_start",
    toolCallId: "c1",
    toolName: "bash",
    args: { command: "npm test" },
  })
  handle.record({
    type: "tool_execution_end",
    toolCallId: "c1",
    toolName: "bash",
    result: { content: [{ type: "text", text: "3 failing tests" }] },
    isError: true,
  })
  handle.recordStderr("TypeError: boom\n")
  handle.record({ type: "message_end", message: { role: "assistant", content: "tests failed" } })
  handle.setTerminal({ state: "failed", error: { code: "CHILD_EXIT", message: "status 1" } })
  handle.freeze()
  const snapshot = handle.snapshot()
  const digest = formatFailureDigest(snapshot, { code: "CHILD_EXIT", message: "status 1" })
  assert.match(digest, /CHILD_EXIT/)
  assert.match(digest, /bash/)
  assert.match(digest, /stderr: TypeError: boom/)
  assert.match(digest, /tests failed/)
  assert.match(digest, /subagent_log/)
  assert.ok(digest.split("\n").length <= 10)
  assert.ok(Buffer.byteLength(digest, "utf8") <= 1200)
  assert.ok(
    formatTranscriptEntry(snapshot.entries.find((entry) => entry.kind === "tool_call")).includes(
      "tool_call bash"
    )
  )
  assert.equal(truncateUtf8Bytes("héllo", 2).text.length > 0, true)
})
