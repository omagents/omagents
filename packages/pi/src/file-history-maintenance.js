import fs from "node:fs/promises"

import { hashSessionKey, openFileHistoryStore } from "./file-history-git.js"
import { parseLedgerEntries } from "./file-history-ledger.js"
import {
  beginTransitionTenure,
  listJournals,
  releaseTransitionTenure,
  removeJournal,
  writeJournal,
} from "./file-history-transitions.js"

export const FILE_HISTORY_ORPHAN_GRACE_SECONDS = 24 * 60 * 60

function defaultConfigDir(env, path, os) {
  return env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent")
}

async function parseJsonl(file) {
  const text = await fs.readFile(file, "utf8")
  let header = null
  const entries = []
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    const parsed = JSON.parse(line)
    if (parsed?.type === "session") header = parsed
    else if (parsed && typeof parsed === "object") entries.push(parsed)
  }
  if (!header?.id) throw new Error("session header is missing")
  return { header, entries }
}

async function walkJsonl(path, directory, blockers, { allowMissing = false } = {}, output = []) {
  let entries
  try {
    entries = await fs.readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error?.code !== "ENOENT" || !allowMissing) {
      blockers.push(`unreadable-session-root:${directory}`)
    }
    return output
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) await walkJsonl(path, full, blockers, { allowMissing }, output)
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) output.push(full)
  }
  return output
}

async function scanSessionInventory(store, configDir, { sessionRoots = [] } = {}) {
  const sessions = new Map()
  const blockers = []
  const visitedFiles = new Set()
  const worktreeByCwd = new Map()
  const canonicalWorktree = async (cwd) => {
    if (typeof cwd !== "string" || cwd.trim() === "") return null
    if (worktreeByCwd.has(cwd)) return worktreeByCwd.get(cwd)
    let result = null
    try {
      const top = await store.raw(["rev-parse", "--show-toplevel"], { cwd })
      if (top.code === 0) result = await fs.realpath(top.stdout.toString("utf8").trim())
    } catch {
      result = null
    }
    worktreeByCwd.set(cwd, result)
    return result
  }

  const addFile = async (file) => {
    if (visitedFiles.has(file)) return
    visitedFiles.add(file)
    let parsed
    try {
      parsed = await parseJsonl(file)
    } catch (error) {
      blockers.push(`unreadable-session:${file}`)
      return
    }
    const sessionKey = hashSessionKey(parsed.header.id)
    const ledger = parseLedgerEntries(parsed.entries)
    for (const error of ledger.errors) {
      blockers.push(`invalid-ledger:${file}:${error.reason}`)
    }
    const stats = await fs.stat(file).catch(() => null)
    const worktreeRoot = await canonicalWorktree(parsed.header.cwd)
    if (!worktreeRoot) blockers.push(`unknown-workspace-session:${file}`)
    const existing = sessions.get(sessionKey) ?? {
      sessionKey,
      sessionId: parsed.header.id,
      worktreeRoot,
      inWorkspace: worktreeRoot === store.workspaceRoot,
      files: [],
      fileRecords: [],
      parents: [],
      bindingIds: new Set(),
      snapshots: new Set(),
      hasName: false,
      hasLabels: false,
      lastModifiedMs: 0,
    }
    if (!existing.files.includes(file)) existing.files.push(file)
    if (!existing.fileRecords.some((record) => record.file === file)) {
      existing.fileRecords.push({
        file,
        worktreeRoot,
        inWorkspace: worktreeRoot === store.workspaceRoot,
      })
    }
    if (worktreeRoot === store.workspaceRoot) existing.inWorkspace = true
    if (parsed.header.parentSession) existing.parents.push(parsed.header.parentSession)
    if (stats && worktreeRoot === store.workspaceRoot) {
      existing.lastModifiedMs = Math.max(existing.lastModifiedMs, stats.mtimeMs)
    }
    for (const record of ledger.records) {
      if (record.storeId !== store.workspace.storeId || record.workspaceId !== store.workspaceId)
        continue
      existing.bindingIds.add(record.bindingId)
      existing.snapshots.add(record.snapshot)
    }
    for (const entry of parsed.entries) {
      if (entry.type === "session_info" && entry.name) existing.hasName = true
      if (entry.type === "label" && entry.label) existing.hasLabels = true
    }
    sessions.set(sessionKey, existing)
    if (parsed.header.parentSession) await addFile(parsed.header.parentSession)
  }

  const defaultSessionRoot = store.path.join(configDir, "sessions")
  const roots = [defaultSessionRoot, ...sessionRoots]
  for (const root of roots) {
    const allowMissing = root === defaultSessionRoot
    for (const file of await walkJsonl(store.path, root, blockers, { allowMissing })) {
      await addFile(file)
    }
  }

  let registryNames = []
  try {
    registryNames = await fs.readdir(store.sessionsDir)
  } catch (error) {
    if (error?.code !== "ENOENT") blockers.push(`unreadable-session-registry:${store.sessionsDir}`)
    registryNames = []
  }
  const registry = []
  for (const name of registryNames) {
    if (!name.endsWith(".json")) continue
    const row = await store.readJson(store.path.join(store.sessionsDir, name))
    if (!row) continue
    const exists = await fs
      .stat(row.sessionFile)
      .then((stats) => stats.isFile())
      .catch(() => false)
    const session = sessions.get(row.sessionKey)
    registry.push({
      ...row,
      exists,
      hasName: session?.hasName === true,
      hasLabels: session?.hasLabels === true,
      lastModifiedMs: session?.lastModifiedMs ?? 0,
    })
    if (exists) await addFile(row.sessionFile)
  }
  return { sessions, registry, blockers }
}

function parseBindingRef(ref) {
  const match = /^refs\/omagents\/bindings\/([0-9a-f]{64})\/([^/]+)$/.exec(ref)
  return match ? { sessionKey: match[1], bindingId: match[2] } : null
}

export async function planGc({
  store,
  configDir,
  nowSeconds = store.nowSeconds(),
  sessionRoots = [],
  deletedSessionKeys = [],
}) {
  const journals = await listJournals(store)
  const blockers = []
  if (journals.some((journal) => journal.phase !== "completed" && journal.phase !== "resolved")) {
    blockers.push("active-or-unresolved-operation-journal")
  }
  const {
    sessions,
    registry,
    blockers: inventoryBlockers,
  } = await scanSessionInventory(store, configDir, { sessionRoots })
  blockers.push(...inventoryBlockers)
  for (const row of registry) {
    if (!row.exists && !row.forgotten) blockers.push(`ambiguous-session:${row.sessionKey}`)
  }
  const retainedBindings = new Set()
  for (const session of sessions.values()) {
    for (const bindingId of session.bindingIds) retainedBindings.add(bindingId)
  }
  const refs = await store.listRefs()
  const keep = []
  const collect = []
  for (const ref of refs) {
    if (ref.ref.startsWith("refs/omagents/operations/")) {
      blockers.push(`operation-ref:${ref.ref}`)
      continue
    }
    if (!ref.ref.startsWith("refs/omagents/bindings/")) {
      blockers.push(`unexpected-ref:${ref.ref}`)
      continue
    }
    const parsed = parseBindingRef(ref.ref)
    if (!parsed) {
      blockers.push(`malformed-binding-ref:${ref.ref}`)
      continue
    }
    const session = sessions.get(parsed.sessionKey)
    const registryEntry = registry.find((row) => row.sessionKey === parsed.sessionKey)
    const explicitlyDeleted =
      deletedSessionKeys.includes(parsed.sessionKey) || registryEntry?.forgotten === true
    const retained = retainedBindings.has(parsed.bindingId)
    if (retained) {
      keep.push(ref)
      continue
    }
    if (!session && !explicitlyDeleted) {
      blockers.push(`unaccounted-session-key:${parsed.sessionKey}`)
      continue
    }
    if (nowSeconds - (ref.date || 0) < FILE_HISTORY_ORPHAN_GRACE_SECONDS) {
      keep.push(ref)
      continue
    }
    collect.push(ref)
  }
  return {
    blockers: [...new Set(blockers)],
    keep,
    collect,
    sessions: [...sessions.values()],
    registry,
    journals,
  }
}

async function clearStaleTenure(store) {
  const lockDirectory = store.path.join(store.locksDir, "transition")
  const existed = await fs.stat(lockDirectory).then(
    () => true,
    () => false
  )
  const tenure = await beginTransitionTenure(store)
  if (!tenure.ok)
    throw new Error("Cannot run file-history maintenance while a transition is active.")
  await releaseTransitionTenure(tenure.handle)
  return { recovered: existed }
}

export async function applyGc({ store, plan, prune = "24.hours.ago" }) {
  if (plan.blockers.length > 0) return { applied: false, blockers: plan.blockers }
  await clearStaleTenure(store)
  for (const ref of plan.collect) await store.deleteRef(ref.ref)
  await store.gitChecked(["gc", `--prune=${prune}`])
  return { applied: true, deleted: plan.collect.length }
}

export async function forgetSession({ store, configDir, sessionId, sessionRoots = [] }) {
  const sessionKey = hashSessionKey(sessionId)
  const journals = await listJournals(store)
  if (
    journals.some(
      (journal) =>
        journal.phase !== "completed" &&
        (journal.sourceSessionId === sessionId || journal.targetSessionId === sessionId)
    )
  ) {
    throw new Error("Cannot forget a session with an unresolved operation journal.")
  }
  const { sessions, registry, blockers } = await scanSessionInventory(store, configDir, {
    sessionRoots,
  })
  if (blockers.length > 0) throw new Error(`Cannot prove session inventory: ${blockers.join(", ")}`)
  const existing = sessions.get(sessionKey)
  if (existing?.files.length > 0) {
    throw new Error("Session files still exist; remove them before forgetting the identity.")
  }
  if (registry.some((row) => row.sessionKey === sessionKey && row.exists)) {
    throw new Error("A session file for this identity still exists.")
  }
  const retainedBindingIds = new Set()
  for (const session of sessions.values()) {
    for (const bindingId of session.bindingIds) retainedBindingIds.add(bindingId)
  }
  const refs = (await store.listRefs())
    .filter((ref) => parseBindingRef(ref.ref)?.sessionKey === sessionKey)
    .map((ref) => ref.ref)
  for (const ref of refs) {
    const bindingId = parseBindingRef(ref).bindingId
    if (retainedBindingIds.has(bindingId)) {
      throw new Error(`Cannot forget: binding ${bindingId} is still used by a retained descendant.`)
    }
  }
  for (const ref of refs) await store.deleteRef(ref)
  await store.writeJsonAtomic(store.path.join(store.sessionsDir, `${sessionKey}.json`), {
    schemaVersion: 1,
    sessionId,
    sessionKey,
    forgotten: true,
    deletedAt: new Date().toISOString(),
  })
  return { forgotten: sessionKey, releasedRefs: refs.length }
}

export async function inspectRecovery(store) {
  const journals = await listJournals(store)
  return journals.filter((journal) => journal.phase !== "completed")
}

export async function applyRecovery({
  store,
  decision,
  journal,
  nowSeconds = store.nowSeconds(),
  onPlan,
}) {
  if (!["accept", "rollback"].includes(decision))
    throw new Error("decision must be accept or rollback")
  await clearStaleTenure(store)
  if (decision === "accept" && (journal.kind === "fork" || journal.kind === "clone")) {
    const exists = journal.targetSessionFile
      ? await fs.stat(journal.targetSessionFile).then(
          () => true,
          () => false
        )
      : false
    if (!exists)
      throw new Error("Cannot accept a fork/clone without a child session file; rollback instead.")
  }
  const targetCommit = decision === "accept" ? journal.targetCommit : journal.beforeCommit
  const current = await store.capture()
  await store.pinRef(
    store.operationRef(journal.operationId, `recovery-${nowSeconds}`),
    current.commit
  )
  const targetTree = await store.treeOf(targetCommit)
  let changes = []
  if (current.tree !== targetTree) {
    changes = await store.diff(current.commit, targetCommit)
    const plan = store.planFromChanges(changes)
    await onPlan?.({ currentCommit: current.commit, targetCommit, changes, plan })
    await store.applyRestore({
      targetCommit,
      currentCommit: current.commit,
      deletes: plan.deletes,
      writes: plan.writes,
    })
  }
  const verified = await store.capture()
  if (verified.tree !== targetTree) {
    await writeJournal(store, {
      ...journal,
      phase: "recovery_required",
      failure: "RESTORE_VERIFY_FAILED",
    })
    throw new Error("Recovery restore did not produce the selected snapshot tree.")
  }
  const resolution =
    decision === "accept"
      ? {
          decision,
          sessionId: journal.targetSessionId ?? journal.sourceSessionId,
          sessionFile: journal.targetSessionFile ?? journal.sourceSessionFile,
          entryId: journal.targetEntryId,
          expectedLeafId: journal.expectedTargetLeafId,
          commit: targetCommit,
        }
      : {
          decision,
          sessionId: journal.sourceSessionId,
          sessionFile: journal.sourceSessionFile,
          entryId: journal.sourceLeafId,
          expectedLeafId: journal.sourceLeafId,
          commit: targetCommit,
        }
  const resolved = { ...journal, phase: "resolved", resolution }
  await writeJournal(store, resolved)
  return { journal: resolved, changes }
}

export async function openStoreForWorkspace({
  workspace,
  configDir,
  env,
  path,
  os,
  runProcess,
  clock,
  readOnly = false,
}) {
  const resolvedConfigDir = configDir ?? defaultConfigDir(env ?? process.env, path, os)
  return openFileHistoryStore({
    configDir: resolvedConfigDir,
    cwd: workspace,
    env: env ?? process.env,
    runProcess,
    clock,
    readOnly,
  })
}

export async function scanSessions(store, configDir) {
  return scanSessionInventory(store, configDir)
}

export async function planSessionDeletion({
  store,
  configDir,
  olderThanDays,
  nowMs = Date.now(),
  sessionRoots = [],
}) {
  if (!Number.isSafeInteger(olderThanDays) || olderThanDays < 1) {
    throw new Error("--older-than-days must be a positive integer")
  }
  const cutoff = nowMs - olderThanDays * 24 * 60 * 60 * 1000
  const { sessions, registry, blockers } = await scanSessionInventory(store, configDir, {
    sessionRoots,
  })
  const activity = await store.readJson(store.path.join(store.storeRoot, "activity.json"))
  const sorted = [...sessions.values()]
    .filter((session) => session.inWorkspace)
    .sort((a, b) => b.lastModifiedMs - a.lastModifiedMs)
  const protectedKeys = new Set([sorted[0]?.sessionKey].filter(Boolean))
  if (activity?.lastActiveSessionId) protectedKeys.add(hashSessionKey(activity.lastActiveSessionId))
  for (const session of sessions.values()) {
    if (session.hasName || session.hasLabels) protectedKeys.add(session.sessionKey)
  }
  const candidates = []
  for (const session of sorted) {
    if (!session.inWorkspace) continue
    if (protectedKeys.has(session.sessionKey) || session.lastModifiedMs > cutoff) continue
    const files = session.fileRecords
      .filter((record) => record.inWorkspace)
      .map((record) => record.file)
    if (files.length > 0) candidates.push({ ...session, files })
  }
  const retained = new Set(
    [...sessions.keys()].filter((key) => !candidates.some((c) => c.sessionKey === key))
  )
  const fileToKey = new Map()
  for (const session of sessions.values()) {
    for (const file of session.files) fileToKey.set(file, session.sessionKey)
  }
  const queue = [...retained]
  while (queue.length > 0) {
    const key = queue.shift()
    const session = sessions.get(key)
    if (!session) continue
    for (const parent of session.parents) {
      const parentKey = fileToKey.get(parent)
      if (parentKey && !retained.has(parentKey)) {
        retained.add(parentKey)
        queue.push(parentKey)
      }
    }
  }
  const finalCandidates = candidates.filter((candidate) => !retained.has(candidate.sessionKey))
  return {
    candidates: finalCandidates,
    protectedKeys: [...retained],
    blockers,
    registry,
  }
}

export async function deleteOldSessions({ store, plan }) {
  if (plan.blockers.length > 0) return { deleted: [], blockers: plan.blockers }
  const deleted = []
  for (const candidate of plan.candidates) {
    for (const file of candidate.files) await fs.rm(file, { force: true })
    await store.writeJsonAtomic(
      store.path.join(store.sessionsDir, `${candidate.sessionKey}.json`),
      {
        schemaVersion: 1,
        sessionId: candidate.sessionId,
        sessionKey: candidate.sessionKey,
        forgotten: true,
        deletedAt: new Date().toISOString(),
      }
    )
    deleted.push(candidate.sessionKey)
  }
  return { deleted, blockers: [] }
}

export { removeJournal }
