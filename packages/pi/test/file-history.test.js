import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import { test } from "node:test"

import { platformPath } from "@omagents/core"

import { removePiTempProfile } from "./remove-temp-profile.js"

import { registerPiFileHistory } from "../src/file-history.js"
import { openFileHistoryStore } from "../src/file-history-git.js"
import { buildGitEnvironment } from "../src/file-history-process.js"
import { parseLedgerEntries, resolveCurrentBinding } from "../src/file-history-ledger.js"

const path = platformPath(process.platform)

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => removePiTempProfile(dir))
  return dir
}

function git(cwd, args) {
  const result = spawnSync("git", args, {
    cwd,
    env: buildGitEnvironment(process.env, process.platform),
    encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

function setupRepo(t) {
  const root = tempDir(t, "omagents-fh-controller-")
  const repo = path.join(root, "repo")
  const configDir = path.join(root, "config")
  fs.mkdirSync(repo, { recursive: true })
  fs.mkdirSync(configDir, { recursive: true })
  git(repo, ["init", "-q"])
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n")
  git(repo, ["add", "a.txt"])
  git(repo, ["commit", "-qm", "initial"])
  return { root, repo, configDir }
}

function createFakePi() {
  const handlers = new Map()
  return {
    handlers,
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(handler)
    },
    async emit(event, ...args) {
      for (const handler of handlers.get(event) ?? []) {
        const result = await handler(...args)
        if (result !== undefined) return result
      }
      return undefined
    },
    appendEntry(customType, data) {
      const ctx = this._ctx
      const id = `ledger-${ctx.sessionManager.entries.length + 1}`
      const entry = {
        type: "custom",
        id,
        parentId: ctx.sessionManager.leaf,
        timestamp: new Date().toISOString(),
        customType,
        data,
      }
      ctx.sessionManager.entries.push(entry)
      ctx.sessionManager.leaf = id
      ctx.sessionManager.persist?.()
      return id
    },
  }
}

function createSession(repo, sessionId = "session-1") {
  const file = path.join(repo, "..", `${sessionId}.jsonl`)
  fs.writeFileSync(
    file,
    `${JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: repo })}\n`
  )
  let counter = 0
  return {
    file,
    sessionId,
    leaf: null,
    entries: [],
    header: { type: "session", version: 3, id: sessionId, cwd: repo },
    persist() {
      const lines = [
        JSON.stringify(this.header),
        ...this.entries.map((entry) => JSON.stringify(entry)),
      ]
      fs.writeFileSync(this.file, `${lines.join("\n")}\n`)
    },
    appendMessage(role, extra = {}) {
      const id = extra.id ?? `m-${++counter}`
      const message =
        role === "assistant"
          ? {
              role,
              content: extra.toolCalls
                ? [{ type: "toolCall", id: "call-1", name: "edit", arguments: {} }]
                : [{ type: "text", text: "ok" }],
              timestamp: Date.now(),
            }
          : role === "user"
            ? { role, content: [{ type: "text", text: "prompt" }], timestamp: Date.now() }
            : { role, toolCallId: "call-1", toolName: "edit", content: [], isError: false }
      const entry = {
        type: "message",
        id,
        parentId: this.leaf,
        timestamp: new Date().toISOString(),
        message,
      }
      this.entries.push(entry)
      this.leaf = id
      this.persist()
      return id
    },
    appendCustomEntry(customType, data, parentId = this.leaf) {
      const id = `x-${++counter}`
      this.entries.push({
        type: "custom",
        id,
        parentId,
        timestamp: new Date().toISOString(),
        customType,
        data,
      })
      this.leaf = id
      this.persist()
      return id
    },
    getEntries() {
      return [...this.entries]
    },
    getBranch(fromId = this.leaf) {
      const byId = new Map(this.entries.map((entry) => [entry.id, entry]))
      const branch = []
      let current = fromId ? byId.get(fromId) : undefined
      while (current) {
        branch.push(current)
        current = current.parentId ? byId.get(current.parentId) : undefined
      }
      return branch.reverse()
    },
    getLeafId() {
      return this.leaf
    },
    getSessionFile() {
      return this.file
    },
    getSessionId() {
      return this.sessionId
    },
    getCwd() {
      return repo
    },
    getHeader() {
      return this.header
    },
    setLeaf(id) {
      this.leaf = id
    },
  }
}

function makeCtx(session, repo, overrides = {}) {
  const notices = []
  return {
    cwd: repo,
    hasUI: true,
    isIdle: () => true,
    sessionManager: session,
    ui: {
      confirm: async () => true,
      notify: (message, level) => notices.push([message, level]),
    },
    notices,
    ...overrides,
  }
}

async function startController(t, options = {}) {
  const { repo, configDir } = setupRepo(t)
  const session = createSession(repo)
  const pi = createFakePi()
  const ctx = makeCtx(session, repo, options.ctx)
  pi._ctx = ctx
  const diagnostics = { record() {} }
  const controller = registerPiFileHistory(pi, {
    configDir,
    env: { PATH: process.env.PATH },
    enabled: true,
    diagnostics,
    report: (code, message) => {
      ctx.notices.push([`${code}: ${message}`, "error"])
    },
    ...(options.controller ?? {}),
  })
  t.after(() => controller.dispose())
  return { repo, configDir, session, pi, ctx, controller }
}

test("lifecycle binds pre-prompt, pre-tools, current and restores tree with confirmation", async (t) => {
  const { repo, session, pi, ctx, controller } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  await pi.emit("turn_start", { type: "turn_start" }, ctx)

  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  const afterPrompt = parseLedgerEntries(session.getEntries()).records
  assert.equal(afterPrompt.filter((record) => record.kind === "pre-prompt").length, 1)
  assert.equal(afterPrompt.find((record) => record.kind === "pre-prompt").anchorId, "u1")

  session.appendMessage("assistant", { id: "a1", toolCalls: true })
  const toolResult = await pi.emit("tool_call", { type: "tool_call", toolName: "edit" }, ctx)
  assert.equal(toolResult, undefined)
  let records = parseLedgerEntries(session.getEntries()).records
  assert.ok(records.some((record) => record.anchorId === "a1" && record.kind === "pre-tools"))

  fs.writeFileSync(path.join(repo, "a.txt"), "changed\n")
  session.appendMessage("toolResult", { id: "t1" })
  await pi.emit(
    "turn_end",
    { type: "turn_end", messageEntryId: "a1", toolResultEntryIds: ["t1"] },
    ctx
  )
  records = parseLedgerEntries(session.getEntries()).records
  assert.ok(records.some((record) => record.anchorId === "t1" && record.kind === "current"))

  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx)
  const before = await controller._debug.store.capture()
  const cancel = await pi.emit(
    "session_before_tree",
    {
      type: "session_before_tree",
      preparation: { targetId: "u1", userWantsSummary: false },
    },
    ctx
  )
  assert.equal(cancel, undefined)
  assert.notEqual(await controller._debug.store.capture().then((s) => s.tree), before.tree)
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "one\n")

  session.setLeaf(null)
  await pi.emit("session_tree", { type: "session_tree", newLeafId: null, oldLeafId: "t1" }, ctx)
  const resolved = resolveCurrentBinding(session.getEntries(), {
    storeId: controller._debug.store.workspace.storeId,
    workspaceId: controller._debug.store.workspaceId,
  })
  assert.equal(resolved.ok, true)
  assert.equal(controller._debug.pendingTransition, null)
})

test("headless forestalls diff restore while preserving equal-tree navigation", async (t) => {
  const { repo, session, pi, ctx, controller } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx)
  fs.writeFileSync(path.join(repo, "a.txt"), "later\n")
  const headless = makeCtx(session, repo, { hasUI: false })
  const result = await pi.emit(
    "session_before_tree",
    { type: "session_before_tree", preparation: { targetId: "u1", userWantsSummary: false } },
    headless
  )
  assert.deepEqual(result, { cancel: true })
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "later\n")
  assert.equal(controller._debug.pendingTransition, null)
})

test("summary plus nonempty diff is rejected; tool failures still bind pre-tools at turn_end", async (t) => {
  const { repo, session, pi, ctx } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)

  session.appendMessage("assistant", { id: "a1", toolCalls: false })
  fs.writeFileSync(path.join(repo, "a.txt"), "changed\n")
  await pi.emit("turn_end", { type: "turn_end", messageEntryId: "a1", toolResultEntryIds: [] }, ctx)
  const records = parseLedgerEntries(session.getEntries()).records
  assert.ok(records.some((record) => record.anchorId === "a1" && record.kind === "pre-tools"))

  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx)
  const cancelled = await pi.emit(
    "session_before_tree",
    {
      type: "session_before_tree",
      preparation: { targetId: "u1", userWantsSummary: true },
    },
    ctx
  )
  assert.deepEqual(cancelled, { cancel: true })
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "changed\n")
})

test("compaction captures a current binding for the compaction leaf", async (t) => {
  const { session, pi, ctx } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  const compactionId = session.appendCustomEntry("compaction", {
    summary: "summary",
    firstKeptEntryId: null,
  })
  await pi.emit(
    "session_compact",
    { type: "session_compact", compactionEntry: { id: compactionId } },
    ctx
  )
  const records = parseLedgerEntries(session.getEntries()).records
  assert.ok(records.some((record) => record.anchorId === compactionId && record.kind === "current"))
})

test("resume restores the target session's exact file state and finalizes on session_start", async (t) => {
  const { repo, session, pi, ctx, controller } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  const store = controller._debug.store
  const targetSnapshot = (await store.capture()).commit
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")

  const targetFile = path.join(repo, "..", "target-session.jsonl")
  const targetHeader = { type: "session", version: 3, id: "target-session", cwd: repo }
  const targetLedger = {
    type: "custom",
    id: "l-target",
    parentId: "u1",
    timestamp: new Date().toISOString(),
    customType: "omagents-file-history-state",
    data: {
      schemaVersion: 1,
      storeId: store.workspace.storeId,
      workspaceId: store.workspaceId,
      records: [{ bindingId: "t1", anchorId: "u1", snapshot: targetSnapshot, kind: "current" }],
    },
  }
  fs.writeFileSync(
    targetFile,
    `${JSON.stringify(targetHeader)}\n${JSON.stringify({
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: { role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 },
    })}\n${JSON.stringify(targetLedger)}\n`
  )
  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx)
  const result = await pi.emit(
    "session_before_switch",
    { type: "session_before_switch", reason: "resume", targetSessionFile: targetFile },
    ctx
  )
  assert.equal(result, undefined)
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "one\n")
  assert.equal(controller._debug.pendingTransition.journal.kind, "resume")
  await pi.emit("session_shutdown", { reason: "resume", targetSessionFile: targetFile }, ctx)
  await pi.emit("session_start", { reason: "resume", previousSessionFile: session.file }, ctx)
  assert.equal(controller._debug.pendingTransition, null)
})

test("CLI startup parity restores a different session's files only after confirmation", async (t) => {
  const { repo, session, pi, ctx, controller } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  const store = controller._debug.store
  const snapshot = await store.capture()
  const records = parseLedgerEntries(session.getEntries()).records
  await store.writeJsonAtomic(path.join(store.storeRoot, "activity.json"), {
    schemaVersion: 1,
    lastActiveSessionId: "other-session",
    lastActiveCommit: snapshot.commit,
    updatedAt: new Date().toISOString(),
  })
  // Add an explicit current binding for the session leaf from the target state.
  session.appendCustomEntry(
    "omagents-file-history-state",
    {
      schemaVersion: 1,
      storeId: store.workspace.storeId,
      workspaceId: store.workspaceId,
      records: [
        {
          bindingId: "cur-1",
          anchorId: "u1",
          snapshot: snapshot.commit,
          kind: "current",
        },
      ],
    },
    "u1"
  )
  void records
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
  const restarted = createFakePi()
  const restartedController = registerPiFileHistory(restarted, {
    configDir: controller._debug.store.storeRoot.split(path.sep).slice(0, -3).join(path.sep),
    env: { PATH: process.env.PATH },
    enabled: true,
    report() {},
  })
  t.after(() => restartedController.dispose())
  restarted._ctx = ctx
  await restarted.emit("session_start", { reason: "startup" }, ctx)
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "one\n")
})

test("fork restores the pre-prompt state and finalizes an unflushed root fork journal", async (t) => {
  const { repo, configDir, session, pi, ctx, controller } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx)
  const result = await pi.emit(
    "session_before_fork",
    { type: "session_before_fork", entryId: "u1", position: "before" },
    ctx
  )
  assert.equal(result, undefined)
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "one\n")
  assert.equal(controller._debug.pendingTransition.journal.kind, "fork")
  const childFile = path.join(repo, "..", "child-root.jsonl")
  await pi.emit("session_shutdown", { reason: "fork", targetSessionFile: childFile }, ctx)
  const journals = fs.readdirSync(controller._debug.store.operationsDir)
  assert.equal(journals.filter((name) => name.endsWith(".json")).length, 1)

  const childSession = createSession(repo, "child-root")
  childSession.file = childFile
  fs.rmSync(childFile, { force: true })
  const childPi = createFakePi()
  const childCtx = makeCtx(childSession, repo)
  childPi._ctx = childCtx
  const childController = registerPiFileHistory(childPi, {
    configDir,
    env: { PATH: process.env.PATH },
    enabled: true,
    report() {},
  })
  t.after(() => childController.dispose())
  await childPi.emit(
    "session_start",
    { reason: "fork", previousSessionFile: session.file },
    childCtx
  )
  const remaining = fs.readdirSync(controller._debug.store.operationsDir)
  assert.equal(remaining.filter((name) => name.endsWith(".json")).length, 0)
})

test("a cancelled native tree reconciles with a reverse diff and cleans operation evidence", async (t) => {
  const { repo, configDir, session, pi, ctx, controller } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx)
  await pi.emit(
    "session_before_tree",
    { type: "session_before_tree", preparation: { targetId: "u1", userWantsSummary: false } },
    ctx
  )
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "one\n")
  assert.equal(controller._debug.pendingTransition.journal.phase, "files-restored")

  const restartedPi = createFakePi()
  const restartedCtx = makeCtx(session, repo)
  restartedPi._ctx = restartedCtx
  const restarted = registerPiFileHistory(restartedPi, {
    configDir,
    env: { PATH: process.env.PATH },
    enabled: true,
    report() {},
  })
  t.after(() => restarted.dispose())
  await restartedPi.emit("session_start", { reason: "startup" }, restartedCtx)
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "two\n")
  assert.equal(restarted._debug.pendingTransition, null)
  const operationRefs = await controller._debug.store.listRefs("refs/omagents/operations/")
  assert.equal(operationRefs.length, 0)
})

test("late edits after an interrupted restore fail into recovery instead of being overwritten", async (t) => {
  const { repo, configDir, session, pi, ctx } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx)
  await pi.emit(
    "session_before_tree",
    { type: "session_before_tree", preparation: { targetId: "u1", userWantsSummary: false } },
    ctx
  )
  fs.writeFileSync(path.join(repo, "a.txt"), "late-edit\n")

  const restartedPi = createFakePi()
  const restartedCtx = makeCtx(session, repo)
  restartedPi._ctx = restartedCtx
  const restarted = registerPiFileHistory(restartedPi, {
    configDir,
    env: { PATH: process.env.PATH },
    enabled: true,
    report() {},
  })
  t.after(() => restarted.dispose())
  await restartedPi.emit("session_start", { reason: "startup" }, restartedCtx)
  assert.equal(restarted._debug.blockedReason, "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED")
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "late-edit\n")
})

test("operator recovery accepts one same-session completion tree and releases all operation refs", async (t) => {
  const { repo, configDir, session, pi, ctx, controller } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx)
  await pi.emit(
    "session_before_tree",
    { type: "session_before_tree", preparation: { targetId: "u1", userWantsSummary: false } },
    ctx
  )
  const journal = controller._debug.pendingTransition.journal
  const { applyRecovery } = await import("../src/file-history-maintenance.js")
  await applyRecovery({ store: controller._debug.store, decision: "accept", journal })

  const restartedPi = createFakePi()
  const restartedCtx = makeCtx(session, repo)
  restartedPi._ctx = restartedCtx
  const restarted = registerPiFileHistory(restartedPi, {
    configDir,
    env: { PATH: process.env.PATH },
    enabled: true,
    report() {},
  })
  t.after(() => restarted.dispose())
  await restartedPi.emit("session_start", { reason: "startup" }, restartedCtx)
  const result = await restartedPi.emit(
    "session_before_tree",
    { type: "session_before_tree", preparation: { targetId: "u1", userWantsSummary: false } },
    restartedCtx
  )
  assert.equal(result, undefined)
  session.setLeaf(null)
  await restartedPi.emit("session_tree", { type: "session_tree", newLeafId: null }, restartedCtx)
  const refs = await controller._debug.store.listRefs("refs/omagents/operations/")
  assert.equal(refs.length, 0)
  assert.equal(restarted._debug.pendingTransition, null)
})

test("active Board jobs and pending transitions block user bash and session transitions", async (t) => {
  const { repo, session, pi, ctx } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  const running = await pi.emit("user_bash", { type: "user_bash", command: "echo hi" }, ctx)
  assert.equal(running, undefined)
  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx)
  const controller = pi
  void controller

  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx)
  const result = await pi.emit(
    "session_before_tree",
    { type: "session_before_tree", preparation: { targetId: "u1", userWantsSummary: false } },
    ctx
  )
  assert.equal(result, undefined)
  const bash = await pi.emit("user_bash", { type: "user_bash", command: "echo blocked" }, ctx)
  assert.equal(bash.result.exitCode, 1)
})

test("non-Git workspaces preserve native tree behavior", async (t) => {
  const root = tempDir(t, "omagents-fh-nongit-")
  const configDir = path.join(root, "config")
  fs.mkdirSync(configDir, { recursive: true })
  const session = createSession(root)
  const pi = createFakePi()
  const ctx = makeCtx(session, root)
  pi._ctx = ctx
  const controller = registerPiFileHistory(pi, {
    configDir,
    env: { PATH: process.env.PATH },
    enabled: true,
    report() {},
  })
  t.after(() => controller.dispose())
  await pi.emit("session_start", { reason: "startup" }, ctx)
  const result = await pi.emit(
    "session_before_tree",
    { type: "session_before_tree", preparation: { targetId: null, userWantsSummary: false } },
    ctx
  )
  assert.equal(result, undefined)
})

test("tool execution is blocked when the optimistic capture cannot complete", async (t) => {
  const { repo, session, pi, ctx } = await startController(t, {
    controller: {
      runProcess: async (command, args, options) => {
        if (args.includes("hash-object")) {
          return {
            code: 1,
            stdout: Buffer.alloc(0),
            stderr: Buffer.from("injected capture failure"),
            killed: false,
            truncated: false,
          }
        }
        const { runProcess } = await import("../src/file-history-process.js")
        return runProcess(command, args, options)
      },
    },
  })
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  const result = await pi.emit("tool_call", { type: "tool_call", toolName: "edit" }, ctx)
  assert.equal(result.block, true)
})

test("active Board jobs reject a managed tree restore", async (t) => {
  const { repo, session, pi, ctx } = await startController(t, {
    controller: { hasActiveJobs: () => true },
  })
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx)
  const result = await pi.emit(
    "session_before_tree",
    { type: "session_before_tree", preparation: { targetId: "u1", userWantsSummary: false } },
    ctx
  )
  assert.deepEqual(result, { cancel: true })
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "two\n")
})

test("missing startup activity evidence fails closed for an existing managed session", async (t) => {
  const { repo, configDir, session, pi, ctx, controller } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  fs.rmSync(path.join(controller._debug.store.storeRoot, "activity.json"), { force: true })

  const restartedPi = createFakePi()
  const restartedCtx = makeCtx(session, repo)
  restartedPi._ctx = restartedCtx
  const restarted = registerPiFileHistory(restartedPi, {
    configDir,
    env: { PATH: process.env.PATH },
    enabled: true,
    report() {},
  })
  t.after(() => restarted.dispose())
  await restartedPi.emit("session_start", { reason: "startup" }, restartedCtx)
  assert.equal(restarted._debug.blockedReason, "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE")
})

test("fork inheritance copies only immutable bindings and disposal after fork is nonterminal", async (t) => {
  const { repo, configDir, session, pi, ctx, controller } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  session.appendMessage("assistant", { id: "a1", toolCalls: true })
  await pi.emit("tool_call", { type: "tool_call", toolName: "edit" }, ctx)
  session.appendMessage("toolResult", { id: "t1" })
  await pi.emit(
    "turn_end",
    { type: "turn_end", messageEntryId: "a1", toolResultEntryIds: ["t1"] },
    ctx
  )

  const childSession = createSession(repo, "child-session")
  childSession.entries = session.getEntries().filter((entry) => entry.type !== "custom")
  childSession.leaf = "a1"
  childSession.header.parentSession = session.file
  const childPi = createFakePi()
  const childCtx = makeCtx(childSession, repo)
  childPi._ctx = childCtx
  const childController = registerPiFileHistory(childPi, {
    configDir,
    env: { PATH: process.env.PATH },
    enabled: true,
    report() {},
  })
  t.after(() => childController.dispose())
  await childPi.emit(
    "session_start",
    { reason: "fork", previousSessionFile: session.file },
    childCtx
  )
  const inherited = parseLedgerEntries(childSession.getEntries()).records
  assert.ok(inherited.some((record) => record.kind === "pre-prompt"))
  assert.ok(inherited.some((record) => record.kind === "pre-tools"))
  assert.equal(
    inherited.filter((record) => record.kind === "current").length,
    1,
    "only the exact target position's current binding is inherited, not every current record"
  )

  await childController.dispose({ reason: "fork" })
  await childPi.emit("session_start", { reason: "startup" }, childCtx)
  assert.equal(childController.enabled, true)
  void controller
})

test("cross-worktree resume and not-yet-created imports are rejected without mutation", async (t) => {
  const { repo, session, pi, ctx } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  const other = tempDir(t, "omagents-fh-other-")
  const otherFile = path.join(other, "other.jsonl")
  fs.writeFileSync(
    otherFile,
    `${JSON.stringify({ type: "session", version: 3, id: "other", cwd: other })}\n`
  )
  const cross = await pi.emit(
    "session_before_switch",
    { type: "session_before_switch", reason: "resume", targetSessionFile: otherFile },
    ctx
  )
  assert.deepEqual(cross, { cancel: true })
  const missing = await pi.emit(
    "session_before_switch",
    {
      type: "session_before_switch",
      reason: "resume",
      targetSessionFile: path.join(other, "new-import.jsonl"),
    },
    ctx
  )
  assert.deepEqual(missing, { cancel: true })
})

test("an unmatched resolved journal blocks model tools and non-designated tree navigation", async (t) => {
  const { repo, configDir, session, pi, ctx } = await startController(t)
  const { createTransitionJournal, writeJournal } =
    await import("../src/file-history-transitions.js")
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const snapshot = await store.capture()
  const journal = await createTransitionJournal(store, {
    kind: "tree",
    sourceSessionId: "session-1",
    beforeCommit: snapshot.commit,
    targetCommit: snapshot.commit,
    expectedCurrentTree: snapshot.tree,
    targetEntryId: "designated",
    expectedTargetLeafId: null,
    writes: [],
    deletes: [],
  })
  journal.phase = "resolved"
  journal.resolution = {
    decision: "accept",
    sessionId: "session-1",
    entryId: "designated",
    expectedLeafId: null,
    commit: snapshot.commit,
  }
  await writeJournal(store, journal)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  const result = await pi.emit("tool_call", { type: "tool_call", toolName: "edit" }, ctx)
  assert.equal(result.block, true)
  const tree = await pi.emit(
    "session_before_tree",
    { type: "session_before_tree", preparation: { targetId: "other", userWantsSummary: false } },
    ctx
  )
  assert.deepEqual(tree, { cancel: true })
})

test("an unflushed root fork cannot finalize when the worktree no longer matches the target", async (t) => {
  const { repo, configDir, session, pi, ctx, controller } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx)
  await pi.emit(
    "session_before_fork",
    { type: "session_before_fork", entryId: "u1", position: "before" },
    ctx
  )
  const childFile = path.join(repo, "..", "child-mismatch.jsonl")
  await pi.emit("session_shutdown", { reason: "fork", targetSessionFile: childFile }, ctx)
  fs.writeFileSync(path.join(repo, "a.txt"), "late-after-fork\n")

  const childSession = createSession(repo, "child-mismatch")
  childSession.file = childFile
  fs.rmSync(childFile, { force: true })
  const childPi = createFakePi()
  const childCtx = makeCtx(childSession, repo)
  childPi._ctx = childCtx
  const childController = registerPiFileHistory(childPi, {
    configDir,
    env: { PATH: process.env.PATH },
    enabled: true,
    report() {},
  })
  t.after(() => childController.dispose())
  await childPi.emit(
    "session_start",
    { reason: "fork", previousSessionFile: session.file },
    childCtx
  )
  assert.equal(childController._debug.blockedReason, "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED")
  const journals = fs.readdirSync(controller._debug.store.operationsDir)
  assert.ok(journals.some((name) => name.endsWith(".json")))
})

test("a non-root fork finalizes only after inherited bindings arrive with the first prompt", async (t) => {
  const { repo, configDir, session, pi, ctx, controller } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  session.appendMessage("assistant", { id: "a1", toolCalls: true })
  await pi.emit("tool_call", { type: "tool_call", toolName: "edit" }, ctx)
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
  session.appendMessage("toolResult", { id: "t1" })
  await pi.emit(
    "turn_end",
    { type: "turn_end", messageEntryId: "a1", toolResultEntryIds: ["t1"] },
    ctx
  )
  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx)
  await pi.emit(
    "session_before_fork",
    { type: "session_before_fork", entryId: "a1", position: "at" },
    ctx
  )
  const childFile = path.join(repo, "..", "child-nonroot.jsonl")
  await pi.emit("session_shutdown", { reason: "fork", targetSessionFile: childFile }, ctx)

  const childSession = createSession(repo, "child-nonroot")
  childSession.file = childFile
  childSession.entries = session.getEntries().filter((entry) => entry.id !== "t1")
  childSession.leaf = "a1"
  childSession.header.parentSession = session.file
  fs.rmSync(childFile, { force: true })
  const childPi = createFakePi()
  const childCtx = makeCtx(childSession, repo)
  childPi._ctx = childCtx
  const childController = registerPiFileHistory(childPi, {
    configDir,
    env: { PATH: process.env.PATH },
    enabled: true,
    report() {},
  })
  t.after(() => childController.dispose())
  await childPi.emit(
    "session_start",
    { reason: "fork", previousSessionFile: session.file },
    childCtx
  )
  assert.notEqual(childController._debug.pendingTransition, null)

  childSession.appendMessage("user", { id: "u2" })
  childSession.setLeaf("u2")
  await childPi.emit("context", { type: "context", messages: [] }, childCtx)
  assert.equal(childController._debug.pendingTransition, null)
  const records = parseLedgerEntries(childSession.getEntries()).records
  assert.ok(records.some((record) => record.anchorId === "u2" && record.kind === "pre-prompt"))
  const refs = await controller._debug.store.listRefs("refs/omagents/operations/")
  assert.equal(refs.length, 0)
})

test("a resolved recovery with a changed tree is blocked instead of finalizing stale evidence", async (t) => {
  const { repo, configDir, session, pi, ctx, controller } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx)
  await pi.emit(
    "session_before_tree",
    { type: "session_before_tree", preparation: { targetId: "u1", userWantsSummary: false } },
    ctx
  )
  const journal = controller._debug.pendingTransition.journal
  const { applyRecovery } = await import("../src/file-history-maintenance.js")
  await applyRecovery({ store: controller._debug.store, decision: "accept", journal })
  fs.writeFileSync(path.join(repo, "a.txt"), "late-after-recovery\n")

  const restartedPi = createFakePi()
  const restartedCtx = makeCtx(session, repo)
  restartedPi._ctx = restartedCtx
  const restarted = registerPiFileHistory(restartedPi, {
    configDir,
    env: { PATH: process.env.PATH },
    enabled: true,
    report() {},
  })
  t.after(() => restarted.dispose())
  await restartedPi.emit("session_start", { reason: "startup" }, restartedCtx)
  assert.equal(restarted._debug.blockedReason, "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED")
})

test("rollback recovery finalizes the source commit rather than the abandoned target commit", async (t) => {
  const { repo, configDir, session, pi, ctx, controller } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx)
  await pi.emit(
    "session_before_tree",
    { type: "session_before_tree", preparation: { targetId: "u1", userWantsSummary: false } },
    ctx
  )
  const pending = controller._debug.pendingTransition.journal
  const { applyRecovery } = await import("../src/file-history-maintenance.js")
  await applyRecovery({ store: controller._debug.store, decision: "rollback", journal: pending })

  const restartedPi = createFakePi()
  const restartedCtx = makeCtx(session, repo)
  restartedPi._ctx = restartedCtx
  const restarted = registerPiFileHistory(restartedPi, {
    configDir,
    env: { PATH: process.env.PATH },
    enabled: true,
    report() {},
  })
  t.after(() => restarted.dispose())
  await restartedPi.emit("session_start", { reason: "startup" }, restartedCtx)
  const result = await restartedPi.emit(
    "session_before_tree",
    {
      type: "session_before_tree",
      preparation: { targetId: pending.sourceLeafId, userWantsSummary: false },
    },
    restartedCtx
  )
  assert.equal(result, undefined)
  session.setLeaf(pending.sourceLeafId)
  await restartedPi.emit(
    "session_tree",
    { type: "session_tree", newLeafId: pending.sourceLeafId },
    restartedCtx
  )
  const records = parseLedgerEntries(session.getEntries()).records
  assert.equal(records.at(-1).snapshot, pending.beforeCommit)
  assert.notEqual(records.at(-1).snapshot, pending.targetCommit)
})

test("one completed recovery cannot bypass another unresolved journal", async (t) => {
  const { repo, configDir, session, pi, ctx, controller } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  const store = controller._debug.store
  const snapshot = await store.capture()
  const { createTransitionJournal, writeJournal } =
    await import("../src/file-history-transitions.js")
  const resolved = await createTransitionJournal(store, {
    kind: "tree",
    sourceSessionId: "session-1",
    beforeCommit: snapshot.commit,
    targetCommit: snapshot.commit,
    expectedCurrentTree: snapshot.tree,
    targetEntryId: null,
    expectedTargetLeafId: null,
    writes: [],
    deletes: [],
  })
  resolved.phase = "resolved"
  resolved.resolution = {
    decision: "accept",
    sessionId: "session-1",
    entryId: null,
    expectedLeafId: null,
    commit: snapshot.commit,
  }
  fs.writeFileSync(path.join(repo, "a.txt"), "other\n")
  const other = await store.capture()
  const unresolved = await createTransitionJournal(store, {
    kind: "tree",
    sourceSessionId: "session-1",
    beforeCommit: snapshot.commit,
    targetCommit: other.commit,
    expectedCurrentTree: snapshot.tree,
    targetEntryId: "other",
    expectedTargetLeafId: "other",
    writes: [],
    deletes: [],
  })
  unresolved.phase = "files-restored"
  fs.writeFileSync(path.join(repo, "a.txt"), "third\n")
  await writeJournal(store, resolved)
  await writeJournal(store, unresolved)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  const result = await pi.emit("tool_call", { type: "tool_call", toolName: "edit" }, ctx)
  assert.equal(result.block, true)
})

test("finalization refuses a worktree changed after restore verification", async (t) => {
  const { repo, session, pi, ctx, controller } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx)
  await pi.emit(
    "session_before_tree",
    { type: "session_before_tree", preparation: { targetId: "u1", userWantsSummary: false } },
    ctx
  )
  fs.writeFileSync(path.join(repo, "a.txt"), "late-before-session-tree\n")
  session.setLeaf(null)
  await pi.emit("session_tree", { type: "session_tree", newLeafId: null }, ctx)
  assert.equal(controller._debug.blockedReason, "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED")
  assert.notEqual(controller._debug.pendingTransition, null)
})

test("reconciliation processes every unresolved journal instead of stopping after the first", async (t) => {
  const { repo, session, pi, ctx, controller } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  const store = controller._debug.store
  const snapshot = await store.capture()
  const { createTransitionJournal, writeJournal } =
    await import("../src/file-history-transitions.js")
  const first = await createTransitionJournal(store, {
    kind: "tree",
    sourceSessionId: "session-1",
    beforeCommit: snapshot.commit,
    targetCommit: snapshot.commit,
    expectedCurrentTree: snapshot.tree,
    targetEntryId: null,
    expectedTargetLeafId: null,
    writes: [],
    deletes: [],
  })
  first.phase = "files-restored"
  fs.writeFileSync(path.join(repo, "a.txt"), "other\n")
  const other = await store.capture()
  const second = await createTransitionJournal(store, {
    kind: "tree",
    sourceSessionId: "session-1",
    beforeCommit: snapshot.commit,
    targetCommit: other.commit,
    expectedCurrentTree: snapshot.tree,
    targetEntryId: "other",
    expectedTargetLeafId: "other",
    writes: [],
    deletes: [],
  })
  second.phase = "files-restored"
  fs.writeFileSync(path.join(repo, "a.txt"), "third\n")
  await writeJournal(store, first)
  await writeJournal(store, second)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  assert.equal(controller._debug.blockedReason, "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED")
  const { listJournals } = await import("../src/file-history-transitions.js")
  const journals = await listJournals(store)
  assert.ok(journals.some((journal) => journal.operationId === second.operationId))
})

test("a failed pending journal is never overwritten by a later matching journal", async (t) => {
  const { repo, session, pi, ctx, controller } = await startController(t)
  await pi.emit("session_start", { reason: "startup" }, ctx)
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  session.appendMessage("user", { id: "u1" })
  session.setLeaf("u1")
  await pi.emit("context", { type: "context", messages: [] }, ctx)
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx)
  await pi.emit(
    "session_before_tree",
    { type: "session_before_tree", preparation: { targetId: "u1", userWantsSummary: false } },
    ctx
  )
  const first = controller._debug.pendingTransition.journal
  const { createTransitionJournal, writeJournal } =
    await import("../src/file-history-transitions.js")
  const second = await createTransitionJournal(controller._debug.store, {
    kind: "tree",
    sourceSessionId: "session-1",
    beforeCommit: first.beforeCommit,
    targetCommit: first.targetCommit,
    expectedCurrentTree: first.expectedCurrentTree,
    targetEntryId: null,
    expectedTargetLeafId: null,
    writes: [],
    deletes: [],
  })
  second.phase = "files-restored"
  await writeJournal(controller._debug.store, second)
  fs.writeFileSync(path.join(repo, "a.txt"), "late-after-pending\n")
  await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx)
  assert.equal(controller._debug.pendingTransition.journal.operationId, first.operationId)
})
