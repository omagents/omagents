import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { createPiSessionStore } from "../src/session-store.js"
import { buildChildArgs } from "../src/runner.js"

async function fixture(t) {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "omagents-session-store-"))
  )
  const store = createPiSessionStore({ configDir: root })
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 })
  })
  return { root, store }
}

function assistant(id, parentId, { tools = false, stopReason = tools ? "toolUse" : "stop" } = {}) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(1).toISOString(),
    message: {
      role: "assistant",
      content: tools
        ? [{ type: "toolCall", id: `call-${id}`, name: "read", arguments: { path: "a" } }]
        : [{ type: "text", text: "done" }],
      stopReason,
    },
  }
}

function user(id, parentId, text = "work") {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(1).toISOString(),
    message: { role: "user", content: text },
  }
}

function toolResult(id, parentId, callId) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(1).toISOString(),
    message: { role: "toolResult", toolCallId: callId, content: "ok", isError: false },
  }
}

function system(id, parentId) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(1).toISOString(),
    message: { role: "system", content: "prompt", sections: {} },
  }
}

test("fresh and resume argv use persistent sessions while legacy stays ephemeral", async (t) => {
  const { store } = await fixture(t)
  const fresh = await store.fresh({ rootJobId: "job-1" })
  assert.deepEqual(buildChildArgs({ prompt: "hello", session: fresh }).slice(0, 6), [
    "--mode",
    "json",
    "-p",
    "--session-dir",
    fresh.sessionDir,
    "--session-id",
  ])
  assert.equal(buildChildArgs({ prompt: "hello" }).includes("--no-session"), true)
  assert.equal(buildChildArgs({ prompt: "hello", session: fresh }).at(-1), "hello")
  await assert.rejects(store.fresh({ rootJobId: "bad id" }), /session id|Session id/)
  await fs.writeFile(
    path.join(store.directory(), "existing_job-1.jsonl"),
    `${JSON.stringify({ type: "session", version: 3, id: "job-1" })}\n`
  )
  await assert.rejects(store.fresh({ rootJobId: "job-1" }), /already exists|ERR_PI_SESSION_EXISTS/)
})

test("session stores are isolated by parent session without path traversal", async (t) => {
  const { root } = await fixture(t)
  const first = createPiSessionStore({ configDir: root, parentSessionId: "parent-one" })
  const second = createPiSessionStore({ configDir: root, parentSessionId: "parent-two" })
  assert.equal(
    first.directory(),
    path.join(root, "omagents", "sessions", "parent-one", "subagents")
  )
  assert.equal(
    second.directory(),
    path.join(root, "omagents", "sessions", "parent-two", "subagents")
  )
  assert.notEqual(first.directory(), second.directory())
  assert.throws(
    () => createPiSessionStore({ configDir: root, parentSessionId: "../escape" }),
    /session id|Session id/
  )
})

test("resume resolves the exact session and rejects missing, duplicate, wrong-ID and symlink files", async (t) => {
  const { root, store } = await fixture(t)
  const dir = store.directory()
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, "2026-01-01T00-00-00-000Z_job-2.jsonl")
  await fs.writeFile(file, `${JSON.stringify({ type: "session", version: 3, id: "job-2" })}\n`)
  const resumed = await store.resume({ rootJobId: "job-2" })
  assert.equal(resumed.sessionFile, file)
  assert.deepEqual(buildChildArgs({ prompt: "next", session: resumed }).slice(-4), [
    "--session",
    file,
    "--",
    "next",
  ])

  await assert.rejects(store.resume({ rootJobId: "missing" }), /ERR_PI_SESSION_NOT_FOUND/)
  await fs.writeFile(
    path.join(dir, "other_job-2.jsonl"),
    `${JSON.stringify({ type: "session", version: 3, id: "job-2" })}\n`
  )
  await assert.rejects(store.resume({ rootJobId: "job-2" }), /ERR_PI_SESSION_DUPLICATE/)
  await fs.rm(path.join(dir, "other_job-2.jsonl"))
  await fs.writeFile(file, `${JSON.stringify({ type: "session", version: 3, id: "wrong" })}\n`)
  await assert.rejects(store.resume({ rootJobId: "job-2" }), /ERR_PI_SESSION_ID/)

  await fs.rm(file)
  const target = path.join(root, "target.jsonl")
  await fs.writeFile(target, `${JSON.stringify({ type: "session", version: 3, id: "job-2" })}\n`)
  await fs.symlink(target, file)
  await assert.rejects(store.resume({ rootJobId: "job-2" }), /symbolic link|regular file/)
})

test("prepareFork keeps only the completed turn and materializes a loadable v3 child", async (t) => {
  const { root, store } = await fixture(t)
  const parent = path.join(root, "parent.jsonl")
  await fs.writeFile(parent, `${JSON.stringify({ type: "session", version: 3, id: "parent" })}\n`)
  const branch = [
    system("s0", null),
    user("u1", "s0", "first"),
    assistant("a1", "u1"),
    user("u2", "a1", "second"),
    assistant("a2", "u2", { tools: true }),
    toolResult("r2", "a2", "call-a2"),
    assistant("a3", "r2", { tools: true }),
  ]
  const prepared = await store.prepareFork({
    isPersisted: true,
    parentSessionFile: parent,
    branchEntries: branch,
    cwd: root,
  })
  assert.deepEqual(
    prepared.entries.map((entry) => entry.id),
    ["s0", "u1", "a1"]
  )
  const child = await store.materializeFork({ rootJobId: "child-1", prepared })
  assert.match(child.sessionFile, /child-1\.jsonl$/)
  const lines = (await fs.readFile(child.sessionFile, "utf8")).trim().split("\n").map(JSON.parse)
  assert.equal(lines[0].type, "session")
  assert.equal(lines[0].version, 3)
  assert.equal(lines[0].id, "child-1")
  assert.equal(lines[0].parentSession, parent)
  assert.ok(Number.isFinite(Date.parse(lines[0].timestamp)))
  assert.deepEqual(
    lines.slice(1).map((entry) => entry.id),
    ["s0", "u1", "a1"]
  )
  assert.equal(
    lines.some(
      (entry) =>
        entry.message?.role === "assistant" &&
        entry.message.content?.some((block) => block.type === "toolCall")
    ),
    false
  )
})

test("fork drops unattended-goal control messages but preserves other custom entries", async (t) => {
  const { root, store } = await fixture(t)
  const parent = path.join(root, "parent.jsonl")
  await fs.writeFile(parent, `${JSON.stringify({ type: "session", version: 3, id: "parent" })}\n`)
  const branch = [
    system("s0", null),
    user("u1", "s0", "first"),
    assistant("a1", "u1"),
    {
      type: "compaction",
      id: "compact-1",
      parentId: "a1",
      firstKeptEntryId: "goal-1",
      summary: "earlier work",
    },
    { type: "custom_message", id: "goal-1", parentId: "compact-1", customType: "omagents-goal" },
    {
      type: "custom_message",
      id: "goal-2",
      parentId: "goal-1",
      customType: "omagents-goal-continuation",
    },
    { type: "custom_message", id: "custom-1", parentId: "goal-2", customType: "other" },
    {
      type: "context_edit",
      id: "edit-goal",
      parentId: "custom-1",
      targetId: "goal-1",
      replacement: null,
    },
    user("u2", "edit-goal", "second"),
    assistant("a2", "u2"),
  ]
  const prepared = await store.prepareFork({
    isPersisted: true,
    parentSessionFile: parent,
    branchEntries: branch,
    cwd: root,
  })
  assert.deepEqual(
    prepared.entries.map((entry) => entry.id),
    ["s0", "u1", "a1", "compact-1", "custom-1", "u2", "a2"]
  )
  assert.equal(prepared.entries[3].firstKeptEntryId, "compact-1")
})

test("first-turn fork keeps metadata only and invalid or incomplete sources fail before allocation", async (t) => {
  const { root, store } = await fixture(t)
  const parent = path.join(root, "parent.jsonl")
  await fs.writeFile(parent, `${JSON.stringify({ type: "session", version: 3, id: "parent" })}\n`)
  const branch = [
    system("s0", null),
    user("u1", "s0", "first"),
    assistant("a1", "u1", { tools: true }),
  ]
  const prepared = await store.prepareFork({
    isPersisted: true,
    parentSessionFile: parent,
    branchEntries: branch,
    cwd: root,
  })
  assert.deepEqual(
    prepared.entries.map((entry) => entry.id),
    ["s0"]
  )
  const child = await store.materializeFork({ rootJobId: "child-2", prepared })
  const childLines = (await fs.readFile(child.sessionFile, "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse)
  assert.equal(childLines[0].id, "child-2")
  assert.deepEqual(
    childLines.slice(1).map((entry) => entry.id),
    ["s0"]
  )
  await assert.rejects(
    store.materializeFork({ rootJobId: "child-3", prepared: { ...prepared, entries: branch } }),
    /unresolved|incomplete|ERR_PI_FORK/
  )

  await assert.rejects(
    store.prepareFork({
      isPersisted: false,
      parentSessionFile: parent,
      branchEntries: [],
      cwd: root,
    }),
    /persisted|ephemeral/
  )
  await assert.rejects(
    store.prepareFork({
      isPersisted: true,
      parentSessionFile: path.join(root, "missing.jsonl"),
      branchEntries: [],
      cwd: root,
    }),
    /ENOENT|file/
  )
})
