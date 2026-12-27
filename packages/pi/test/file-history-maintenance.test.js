import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import { test } from "node:test"

import { platformPath } from "@omagents/core"

import { removePiTempProfile } from "./remove-temp-profile.js"

import {
  applyGc,
  applyRecovery,
  forgetSession,
  inspectRecovery,
  planGc,
} from "../src/file-history-maintenance.js"
import { hashSessionKey, openFileHistoryStore } from "../src/file-history-git.js"
import { buildGitEnvironment } from "../src/file-history-process.js"
import {
  beginTransitionTenure,
  createTransitionJournal,
  executeTransition,
  releaseTransitionTenure,
} from "../src/file-history-transitions.js"

const path = platformPath(process.platform)
const CLI = path.resolve(import.meta.dirname, "..", "bin", "history.js")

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

function setup(t) {
  const root = tempDir(t, "omagents-fh-maint-")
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

function writeSessionFile(file, sessionId, records, repo) {
  const header = { type: "session", version: 3, id: sessionId, cwd: repo }
  const lines = [JSON.stringify(header)]
  for (const record of records) {
    lines.push(
      JSON.stringify({
        type: "custom",
        id: record.entryId ?? "ledger",
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: "omagents-file-history-turn",
        data: {
          schemaVersion: 1,
          storeId: record.storeId,
          workspaceId: record.workspaceId,
          records: record.records,
        },
      })
    )
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${lines.join("\n")}\n`)
}

test("GC plans keep live refs, collect aged orphan refs, and block unknown keys or operation refs", async (t) => {
  const { repo, configDir } = setup(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
    clock: () => new Date(),
  })
  const snapshot = await store.capture()
  const sessionId = "session-1"
  const key = hashSessionKey(sessionId)
  const sessionFile = path.join(configDir, "sessions", "--repo--", "session-1.jsonl")
  writeSessionFile(
    sessionFile,
    sessionId,
    [
      {
        storeId: store.workspace.storeId,
        workspaceId: store.workspaceId,
        records: [{ bindingId: "b1", anchorId: null, snapshot: snapshot.commit, kind: "alias" }],
      },
    ],
    repo
  )
  await store.writeJsonAtomic(path.join(store.sessionsDir, `${key}.json`), {
    schemaVersion: 1,
    sessionId,
    sessionKey: key,
    sessionFile,
    workspaceRoot: store.workspaceRoot,
    storeId: store.workspace.storeId,
    lastSeenAt: new Date().toISOString(),
  })
  await store.pinBinding(key, "b1", snapshot.commit)
  await store.pinBinding(key, "orphan", snapshot.commit)
  const nowFuture = store.nowSeconds() + 25 * 60 * 60
  let plan = await planGc({ store, configDir, nowSeconds: nowFuture })
  assert.equal(plan.blockers.length, 0)
  assert.equal(plan.collect.length, 1)
  assert.match(plan.collect[0].ref, /orphan$/)

  const unknown = "f".repeat(64)
  await store.pinBinding(unknown, "b9", snapshot.commit)
  plan = await planGc({ store, configDir, nowSeconds: nowFuture })
  assert.ok(plan.blockers.some((entry) => entry.includes("unaccounted-session-key")))
  const blocked = await applyGc({ store, plan })
  assert.equal(blocked.applied, false)
  await store.deleteRef(store.bindingRef(unknown, "b9"))
  plan = await planGc({ store, configDir, nowSeconds: nowFuture })
  const applied = await applyGc({ store, plan })
  assert.equal(applied.applied, true)
  assert.equal(applied.deleted, 1)
  const remaining = await store.listRefs()
  assert.ok(remaining.some((ref) => ref.ref.endsWith("/b1")))
  assert.ok(!remaining.some((ref) => ref.ref.endsWith("/orphan")))
})

test("forget requires the session file to be gone and releases its refs", async (t) => {
  const { repo, configDir } = setup(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const snapshot = await store.capture()
  const sessionId = "session-forget"
  const key = hashSessionKey(sessionId)
  const sessionFile = path.join(configDir, "sessions", "forget.jsonl")
  writeSessionFile(sessionFile, sessionId, [], repo)
  await store.writeJsonAtomic(path.join(store.sessionsDir, `${key}.json`), {
    schemaVersion: 1,
    sessionId,
    sessionKey: key,
    sessionFile,
    workspaceRoot: store.workspaceRoot,
    storeId: store.workspace.storeId,
    lastSeenAt: new Date().toISOString(),
  })
  await store.pinBinding(key, "b1", snapshot.commit)
  await assert.rejects(() => forgetSession({ store, configDir, sessionId }))
  fs.rmSync(sessionFile)
  const result = await forgetSession({ store, configDir, sessionId })
  assert.equal(result.forgotten, key)
  assert.equal(result.releasedRefs, 1)
})

test("recovery inspection reports interrupted journals and rollback resolves them", async (t) => {
  const { repo, configDir } = setup(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const before = await store.capture()
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
  const target = await store.capture()
  const journal = await createTransitionJournal(store, {
    kind: "tree",
    sourceSessionId: "s",
    sourceSessionFile: "s.jsonl",
    sourceLeafId: null,
    beforeCommit: before.commit,
    targetCommit: target.commit,
    expectedCurrentTree: target.tree,
    writes: ["a.txt"],
    deletes: [],
  })
  const tenure = await beginTransitionTenure(store)
  await executeTransition({
    store,
    journal: { ...journal, expectedCurrentTree: target.tree },
    tenure: tenure.handle,
    mutate: false,
  })
  const journals = await inspectRecovery(store)
  assert.equal(journals.length, 1)
  const resolved = await applyRecovery({ store, decision: "rollback", journal: journals[0] })
  assert.equal(resolved.journal.phase, "resolved")
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "one\n")
})

test("history CLI documents usage and validates arguments without touching the workspace", () => {
  const result = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /omagents-pi-history/)
  assert.match(result.stdout, /status --workspace <path>/)

  const bad = spawnSync(process.execPath, [CLI, "status"], { encoding: "utf8" })
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /--workspace <path> is required/)
})

test("failed apply rolls back only verified writes and cleans cancelled journal evidence", async (t) => {
  const { repo, configDir } = setup(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const before = await store.capture()
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
  fs.writeFileSync(path.join(repo, "created.txt"), "created\n")
  const target = await store.capture()
  const journal = await createTransitionJournal(store, {
    kind: "tree",
    sourceSessionId: "s",
    beforeCommit: before.commit,
    targetCommit: target.commit,
    expectedCurrentTree: target.tree,
    writes: ["a.txt", "created.txt"],
    deletes: [],
  })
  const originalApply = store.applyRestore
  let applyCalls = 0
  store.applyRestore = async (input) => {
    applyCalls += 1
    await originalApply(input)
    if (applyCalls === 1) throw new Error("injected post-apply failure")
  }
  const tenure = await beginTransitionTenure(store)
  const result = await executeTransition({ store, journal, tenure: tenure.handle })
  assert.equal(result.ok, false)
  assert.equal(result.journal.phase, "cancelled")
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "one\n")
  assert.equal(fs.existsSync(path.join(repo, "created.txt")), false)
  assert.equal((await store.listRefs("refs/omagents/operations/")).length, 0)
})

test("failed rollback preserves late edits and marks recovery_required without deleting evidence", async (t) => {
  const { repo, configDir } = setup(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const before = await store.capture()
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
  const target = await store.capture()
  const journal = await createTransitionJournal(store, {
    kind: "tree",
    sourceSessionId: "s",
    beforeCommit: before.commit,
    targetCommit: target.commit,
    expectedCurrentTree: target.tree,
    writes: ["a.txt"],
    deletes: [],
  })
  const originalApply = store.applyRestore
  let applyCalls = 0
  store.applyRestore = async (input) => {
    applyCalls += 1
    await originalApply(input)
    if (applyCalls === 1) {
      fs.writeFileSync(path.join(repo, "a.txt"), "late-edit\n")
      throw new Error("injected post-apply failure")
    }
  }
  const tenure = await beginTransitionTenure(store)
  const result = await executeTransition({ store, journal, tenure: tenure.handle })
  assert.equal(result.ok, false)
  assert.equal(result.journal.phase, "recovery_required")
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "late-edit\n")
  assert.ok((await store.listRefs("refs/omagents/operations/")).length > 0)
})

test("old-session deletion protects active, newest, named, labeled, and fork ancestors", async (t) => {
  const { repo, configDir } = setup(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const snapshot = await store.capture()
  const root = path.join(configDir, "sessions", "--repo--")
  const files = {}
  const makeSession = (
    id,
    { named = false, labeled = false, parentSession, ageDays = 10 } = {}
  ) => {
    const file = path.join(root, `${id}.jsonl`)
    const lines = [
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        cwd: repo,
        ...(parentSession ? { parentSession } : {}),
      }),
    ]
    if (named)
      lines.push(
        JSON.stringify({ type: "session_info", id: `${id}-name`, parentId: null, name: "keep me" })
      )
    if (labeled)
      lines.push(
        JSON.stringify({
          type: "label",
          id: `${id}-label`,
          parentId: null,
          targetId: "u",
          label: "pin",
        })
      )
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${lines.join("\n")}\n`)
    const old = Date.now() / 1000 - ageDays * 86400
    fs.utimesSync(file, old, old)
    files[id] = file
    return file
  }
  makeSession("active-current", { ageDays: 20 })
  makeSession("newest", { ageDays: 0 })
  makeSession("named-old", { named: true })
  makeSession("labeled-old", { labeled: true })
  const parent = makeSession("parent-old")
  writeSessionFile(
    parent,
    "parent-old",
    [
      {
        storeId: store.workspace.storeId,
        workspaceId: store.workspaceId,
        records: [
          { bindingId: "parent-ref", anchorId: null, snapshot: snapshot.commit, kind: "alias" },
        ],
      },
    ],
    repo
  )
  const parentOldTime = Date.now() / 1000 - 10 * 86400
  fs.utimesSync(parent, parentOldTime, parentOldTime)
  makeSession("fork-new", { parentSession: parent, ageDays: 0 })
  makeSession("disposable-old")
  await store.writeJsonAtomic(path.join(store.storeRoot, "activity.json"), {
    schemaVersion: 1,
    lastActiveSessionId: "active-current",
    lastActiveCommit: snapshot.commit,
  })
  const { planSessionDeletion } = await import("../src/file-history-maintenance.js")
  const plan = await planSessionDeletion({ store, configDir, olderThanDays: 1 })
  const ids = plan.candidates.map((candidate) => candidate.sessionId)
  assert.deepEqual(ids, ["disposable-old"])
  const { deleteOldSessions } = await import("../src/file-history-maintenance.js")
  await store.pinBinding(hashSessionKey("disposable-old"), "old-ref", snapshot.commit)
  await store.pinBinding(hashSessionKey("parent-old"), "parent-ref", snapshot.commit)
  const result = await deleteOldSessions({ store, plan })
  assert.deepEqual(result.deleted, [hashSessionKey("disposable-old")])
  const postDelete = await planGc({
    store,
    configDir,
    deletedSessionKeys: result.deleted,
    nowSeconds: store.nowSeconds() + 25 * 60 * 60,
  })
  assert.equal(postDelete.blockers.length, 0)
  assert.ok(postDelete.collect.some((ref) => ref.ref.endsWith("/old-ref")))
  assert.ok(!postDelete.collect.some((ref) => ref.ref.endsWith("/parent-ref")))
  for (const id of [
    "active-current",
    "newest",
    "named-old",
    "labeled-old",
    "parent-old",
    "fork-new",
  ]) {
    assert.equal(fs.existsSync(files[id]), true, `${id} must be retained`)
  }
  assert.equal(fs.existsSync(files["disposable-old"]), false)
})

test("GC blocks malformed JSONL, future ledger versions, and refs outside OmAgents", async (t) => {
  const { repo, configDir } = setup(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const malformed = path.join(configDir, "sessions", "bad.jsonl")
  fs.mkdirSync(path.dirname(malformed), { recursive: true })
  fs.writeFileSync(malformed, "{not-json}\n")
  let plan = await planGc({ store, configDir })
  assert.ok(plan.blockers.some((entry) => entry.includes("unreadable-session")))
  fs.rmSync(malformed)

  const future = path.join(configDir, "sessions", "future.jsonl")
  writeSessionFile(
    future,
    "future-session",
    [
      {
        storeId: store.workspace.storeId,
        workspaceId: store.workspaceId,
        records: [],
      },
    ],
    repo
  )
  const text = fs.readFileSync(future, "utf8").replace('"schemaVersion":1', '"schemaVersion":2')
  fs.writeFileSync(future, text)
  plan = await planGc({ store, configDir })
  assert.ok(plan.blockers.some((entry) => entry.includes("invalid-ledger")))
  fs.rmSync(future)

  const snapshot = await store.capture()
  await store.pinRef("refs/heads/unexpected", snapshot.commit)
  plan = await planGc({ store, configDir })
  assert.ok(plan.blockers.some((entry) => entry.includes("unexpected-ref")))
})

test("recovery clears a stale transition tenure and fork accept without a child is refused", async (t) => {
  const { repo, configDir } = setup(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const before = await store.capture()
  const target = before
  const journal = await createTransitionJournal(store, {
    kind: "fork",
    sourceSessionId: "source",
    beforeCommit: before.commit,
    targetCommit: target.commit,
    expectedCurrentTree: before.tree,
    targetSessionFile: null,
    targetSessionId: null,
    writes: [],
    deletes: [],
  })
  const tenure = await beginTransitionTenure(store)
  assert.equal(tenure.ok, true)
  await releaseTransitionTenure(tenure.handle)
  const transitionDirectory = path.join(store.locksDir, "transition")
  fs.mkdirSync(transitionDirectory, { recursive: true })
  fs.writeFileSync(
    path.join(transitionDirectory, "owner.json"),
    JSON.stringify({ token: "stale", pid: 99999999, startedAt: new Date(0).toISOString() })
  )
  await assert.rejects(
    () => applyRecovery({ store, decision: "accept", journal }),
    /without a child session file/
  )
  assert.equal(fs.existsSync(transitionDirectory), false)
})

test("forget refuses a session with an unresolved operation journal", async (t) => {
  const { repo, configDir } = setup(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const snapshot = await store.capture()
  const journal = await createTransitionJournal(store, {
    kind: "tree",
    sourceSessionId: "session-with-journal",
    beforeCommit: snapshot.commit,
    targetCommit: snapshot.commit,
    expectedCurrentTree: snapshot.tree,
    writes: [],
    deletes: [],
  })
  const { writeJournal } = await import("../src/file-history-transitions.js")
  await writeJournal(store, journal)
  await assert.rejects(
    () => forgetSession({ store, configDir, sessionId: "session-with-journal" }),
    /unresolved operation journal/
  )
  assert.ok(journal.operationId)
})

test("session deletion CLI is truthful in dry-run and recomputes GC after applying", async (t) => {
  const { repo, configDir } = setup(t)
  await openFileHistoryStore({ configDir, cwd: repo, env: { PATH: process.env.PATH } })
  const sessionDir = path.join(configDir, "sessions", "--repo--")
  fs.mkdirSync(sessionDir, { recursive: true })
  const oldFile = path.join(sessionDir, "old.jsonl")
  const newFile = path.join(sessionDir, "new.jsonl")
  for (const [file, id] of [
    [oldFile, "old"],
    [newFile, "new"],
  ]) {
    fs.writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id, cwd: repo })}\n`)
  }
  const recent = Date.now() / 1000 - 3600
  const old = Date.now() / 1000 - 10 * 86400
  fs.utimesSync(oldFile, old, old)
  fs.utimesSync(newFile, recent, recent)
  const dry = spawnSync(
    process.execPath,
    [CLI, "gc", "--workspace", repo, "--delete-sessions", "--older-than-days", "1"],
    {
      env: { ...process.env, PI_CODING_AGENT_DIR: configDir },
      encoding: "utf8",
    }
  )
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /Session candidates: 1/)
  assert.equal(fs.existsSync(oldFile), true)
  const apply = spawnSync(
    process.execPath,
    [
      CLI,
      "gc",
      "--workspace",
      repo,
      "--delete-sessions",
      "--older-than-days",
      "1",
      "--apply",
      "--yes",
    ],
    {
      env: { ...process.env, PI_CODING_AGENT_DIR: configDir },
      encoding: "utf8",
    }
  )
  assert.equal(apply.status, 0, apply.stderr + apply.stdout)
  assert.match(apply.stdout, /Deleted 1 session/)
  assert.match(apply.stdout, /GC applied/)
  assert.equal(fs.existsSync(oldFile), false)
  assert.equal(fs.existsSync(newFile), true)
})

test("old-session deletion never selects sessions from another worktree", async (t) => {
  const { repo, configDir } = setup(t)
  const other = tempDir(t, "omagents-fh-other-worktree-")
  git(other, ["init", "-q"])
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const write = (id, cwd, ageDays) => {
    const file = path.join(configDir, "sessions", `${id}.jsonl`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id, cwd })}\n`)
    const old = Date.now() / 1000 - ageDays * 86400
    fs.utimesSync(file, old, old)
    return file
  }
  write("ours", repo, 0)
  write("other", other, 20)
  const { planSessionDeletion } = await import("../src/file-history-maintenance.js")
  const plan = await planSessionDeletion({ store, configDir, olderThanDays: 1 })
  assert.deepEqual(
    plan.candidates.map((candidate) => candidate.sessionId),
    []
  )
})

test("forget refuses to release a ref used by a retained descendant ledger", async (t) => {
  const { repo, configDir } = setup(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const snapshot = await store.capture()
  const parentKey = hashSessionKey("parent")
  const childFile = path.join(configDir, "sessions", "child.jsonl")
  writeSessionFile(
    childFile,
    "child",
    [
      {
        storeId: store.workspace.storeId,
        workspaceId: store.workspaceId,
        records: [
          { bindingId: "shared", anchorId: null, snapshot: snapshot.commit, kind: "alias" },
        ],
      },
    ],
    repo
  )
  await store.pinBinding(parentKey, "shared", snapshot.commit)
  await assert.rejects(
    () => forgetSession({ store, configDir, sessionId: "parent" }),
    /still used by a retained descendant/
  )
  const refs = await store.listRefs()
  assert.ok(refs.some((ref) => ref.ref.endsWith("/shared")))
})

test("rollback hashes immutable target bytes, not an edit landing between publish and callback", async (t) => {
  const { repo, configDir } = setup(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const before = await store.capture()
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
  const target = await store.capture()
  const journal = await createTransitionJournal(store, {
    kind: "tree",
    sourceSessionId: "s",
    beforeCommit: before.commit,
    targetCommit: target.commit,
    expectedCurrentTree: target.tree,
    writes: ["a.txt"],
    deletes: [],
  })
  const originalApply = store.applyRestore
  let calls = 0
  store.applyRestore = async (input) => {
    calls += 1
    await originalApply({
      ...input,
      onPath: async (event) => {
        if (calls === 1) {
          fs.writeFileSync(path.join(repo, "a.txt"), "late-during-callback\n")
          throw new Error("injected callback-window failure")
        }
        await input.onPath?.(event)
      },
    })
  }
  const tenure = await beginTransitionTenure(store)
  const result = await executeTransition({ store, journal, tenure: tenure.handle })
  assert.equal(result.ok, false)
  assert.equal(result.journal.phase, "recovery_required")
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "late-during-callback\n")
})

test("session deletion removes only the current worktree copy of a duplicated session id", async (t) => {
  const { repo, configDir } = setup(t)
  const other = tempDir(t, "omagents-fh-duplicate-worktree-")
  git(other, ["init", "-q"])
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const oursFile = path.join(configDir, "sessions", "ours.jsonl")
  const otherFile = path.join(configDir, "sessions", "other.jsonl")
  for (const [file, cwd] of [
    [oursFile, repo],
    [otherFile, other],
  ]) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(
      file,
      `${JSON.stringify({ type: "session", version: 3, id: "duplicate", cwd })}\n`
    )
    const old = Date.now() / 1000 - 10 * 86400
    fs.utimesSync(file, old, old)
  }
  const newestFile = path.join(configDir, "sessions", "newest.jsonl")
  fs.writeFileSync(
    newestFile,
    `${JSON.stringify({ type: "session", version: 3, id: "newest", cwd: repo })}\n`
  )
  const { planSessionDeletion, deleteOldSessions } =
    await import("../src/file-history-maintenance.js")
  const plan = await planSessionDeletion({ store, configDir, olderThanDays: 1 })
  assert.deepEqual(
    plan.candidates.map((candidate) => candidate.files),
    [[oursFile]]
  )
  await deleteOldSessions({ store, plan })
  assert.equal(fs.existsSync(oursFile), false)
  assert.equal(fs.existsSync(otherFile), true)
})

test("session deletion blocks when a session has no canonical cwd evidence", async (t) => {
  const { repo, configDir } = setup(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const file = path.join(configDir, "sessions", "missing-cwd.jsonl")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "missing-cwd" })}\n`)
  const { planSessionDeletion } = await import("../src/file-history-maintenance.js")
  const plan = await planSessionDeletion({ store, configDir, olderThanDays: 1 })
  assert.ok(plan.blockers.some((entry) => entry.includes("unknown-workspace-session")))
})

test("forget leaves a tombstone so later GC can distinguish released refs from unknown sessions", async (t) => {
  const { repo, configDir } = setup(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const snapshot = await store.capture()
  const sessionId = "forgotten-parent"
  const key = hashSessionKey(sessionId)
  await store.pinBinding(key, "released", snapshot.commit)
  await forgetSession({ store, configDir, sessionId })
  await store.pinBinding(key, "orphan-after-forget", snapshot.commit)
  const plan = await planGc({ store, configDir, nowSeconds: store.nowSeconds() + 25 * 60 * 60 })
  assert.equal(plan.blockers.length, 0)
  assert.ok(plan.collect.some((ref) => ref.ref.endsWith("/orphan-after-forget")))

  const childFile = path.join(configDir, "sessions", "child-live.jsonl")
  writeSessionFile(
    childFile,
    "child-live",
    [
      {
        storeId: store.workspace.storeId,
        workspaceId: store.workspaceId,
        records: [{ bindingId: "live", anchorId: null, snapshot: snapshot.commit, kind: "alias" }],
      },
    ],
    repo
  )
  await store.pinBinding(key, "live", snapshot.commit)
  const retained = await planGc({ store, configDir, nowSeconds: store.nowSeconds() + 25 * 60 * 60 })
  assert.ok(retained.keep.some((ref) => ref.ref.endsWith("/live")))
})

test("interrupted rollback rechecks target parity after reading immutable target blobs", async (t) => {
  const { repo, configDir } = setup(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const before = await store.capture()
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
  const target = await store.capture()
  const journal = await createTransitionJournal(store, {
    kind: "tree",
    sourceSessionId: "s",
    beforeCommit: before.commit,
    targetCommit: target.commit,
    expectedCurrentTree: target.tree,
    writes: ["a.txt"],
    deletes: [],
  })
  const originalRead = store.readBlob
  let reads = 0
  store.readBlob = async (commit, relativePath) => {
    reads += 1
    if (reads === 1) fs.writeFileSync(path.join(repo, "a.txt"), "late-during-blob-read\n")
    return originalRead(commit, relativePath)
  }
  const { rollbackInterruptedTransition } = await import("../src/file-history-transitions.js")
  const result = await rollbackInterruptedTransition(store, journal)
  assert.equal(result.restored, false)
  assert.equal(result.conflict, true)
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "late-during-blob-read\n")
})

test("GC blocks unreadable registry and explicitly supplied missing session roots", async (t) => {
  const { repo, configDir } = setup(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const missing = path.join(configDir, "missing-sessions")
  const plan = await planGc({ store, configDir, sessionRoots: [missing] })
  assert.ok(plan.blockers.some((entry) => entry.includes("unreadable-session-root")))

  fs.rmSync(store.operationsDir, { recursive: true, force: true })
  const operationsFile = path.join(store.operationsDir)
  fs.writeFileSync(operationsFile, "{}\n")
  await assert.rejects(
    () => planGc({ store, configDir }),
    (error) =>
      error.code === "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED" ||
      /cannot enumerate/.test(error.message)
  )
})
