import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs/promises"

import { FileHistoryError } from "./file-history-git.js"

export const FILE_HISTORY_JOURNAL_VERSION = 1

export function journalPath(store, operationId) {
  return store.path.join(store.operationsDir, `${operationId}.json`)
}

export async function writeJournal(store, journal) {
  journal.updatedAt = new Date(store.nowSeconds() * 1000).toISOString()
  await store.writeJsonAtomic(journalPath(store, journal.operationId), journal)
}

export async function listJournals(store) {
  let names = []
  try {
    names = await fs.readdir(store.operationsDir)
  } catch (error) {
    if (error?.code === "ENOENT") return []
    throw new FileHistoryError(
      "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED",
      `cannot enumerate file-history journals: ${error.message}`
    )
  }
  const journals = []
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    const value = await store.readJson(store.path.join(store.operationsDir, name))
    if (!value) continue
    if (value.schemaVersion === FILE_HISTORY_JOURNAL_VERSION) journals.push(value)
    else {
      journals.push({
        operationId: name.slice(0, -5),
        phase: "recovery_required",
        failure: "UNSUPPORTED_JOURNAL_VERSION",
        schemaVersion: value.schemaVersion,
      })
    }
  }
  return journals
}

export async function removeJournal(store, operationId) {
  await fs.rm(journalPath(store, operationId), { force: true })
}

function livePid(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== "ESRCH"
  }
}

export async function beginTransitionTenure(store) {
  const directory = store.path.join(store.locksDir, "transition")
  const ownerFile = store.path.join(directory, "owner.json")
  const token = randomUUID()
  try {
    await fs.mkdir(directory, { recursive: false, mode: 0o700 })
    await fs.writeFile(
      ownerFile,
      `${JSON.stringify({ token, pid: process.pid, startedAt: store.clock().toISOString() })}\n`,
      { flag: "wx", mode: 0o600 }
    )
    return {
      ok: true,
      handle: {
        async close() {
          try {
            const current = JSON.parse(await fs.readFile(ownerFile, "utf8"))
            if (current.token !== token) return
            await fs.rm(ownerFile, { force: true })
            await fs.rmdir(directory)
          } catch {
            // Closing is idempotent and never steals another transition's lock.
          }
        },
      },
    }
  } catch (error) {
    if (error?.code !== "EEXIST") throw error
    try {
      const owner = JSON.parse(await fs.readFile(ownerFile, "utf8"))
      if (Number.isInteger(owner.pid) && livePid(owner.pid)) {
        return { ok: false, status: "busy" }
      }
    } catch {
      // A dead, unreadable, or half-written lock is advisory residue.
    }
    await fs.rm(directory, { recursive: true, force: true })
    return beginTransitionTenure(store)
  }
}

export async function releaseTransitionTenure(handle) {
  if (!handle || typeof handle.close !== "function") return
  await handle.close().catch(() => {})
}

export async function createTransitionJournal(store, input) {
  const now = store.clock()
  return {
    schemaVersion: FILE_HISTORY_JOURNAL_VERSION,
    operationId: randomUUID(),
    kind: input.kind,
    phase: "planned",
    sourceSessionId: input.sourceSessionId ?? null,
    sourceSessionFile: input.sourceSessionFile ?? null,
    sourceLeafId: input.sourceLeafId ?? null,
    targetSessionId: input.targetSessionId ?? null,
    targetSessionFile: input.targetSessionFile ?? null,
    targetEntryId: input.targetEntryId ?? null,
    expectedParentSessionFile: input.expectedParentSessionFile ?? null,
    expectedTargetLeafId: input.expectedTargetLeafId ?? null,
    beforeCommit: input.beforeCommit,
    targetCommit: input.targetCommit,
    expectedCurrentTree: input.expectedCurrentTree,
    writes: input.writes ?? [],
    deletes: input.deletes ?? [],
    externalEdits: input.externalEdits ?? [],
    createdAt: now.toISOString(),
  }
}

async function cleanupOperationEvidence(store, operationId) {
  const refs = await store.listRefs(`refs/omagents/operations/${operationId}/`)
  for (const ref of refs) await store.deleteRef(ref.ref)
}

export async function finalizeTransition(store, journal, tenure) {
  await removeJournal(store, journal.operationId)
  await cleanupOperationEvidence(store, journal.operationId)
  await releaseTransitionTenure(tenure)
  return { ...journal, phase: "completed" }
}

async function rollbackTransition({ store, journal, applied, requireTargetTree }) {
  const current = await store.capture()
  if (requireTargetTree && current.tree !== requireTargetTree) {
    return { restored: false, conflict: true, current }
  }
  const beforeTree = await store.treeOf(journal.beforeCommit)
  if (current.tree === beforeTree) return { restored: true, current }
  const changes = await store.diff(current.commit, journal.beforeCommit)
  const plan = store.planFromChanges(changes)
  const writes = []
  const deletes = []
  let conflict = false
  const appliedWrites = applied?.writes ?? new Map()
  const appliedDeletes = applied?.deletes ?? new Set()

  for (const relativePath of plan.deletes) {
    if (!appliedWrites.has(relativePath)) continue
    const currentHash = await store.hashFile(store.toNative(relativePath))
    if (currentHash !== appliedWrites.get(relativePath)) {
      conflict = true
      continue
    }
    deletes.push(relativePath)
  }
  for (const relativePath of plan.writes) {
    const currentHash = await store.hashFile(store.toNative(relativePath))
    if (appliedWrites.has(relativePath)) {
      if (currentHash !== appliedWrites.get(relativePath)) {
        conflict = true
        continue
      }
      writes.push(relativePath)
      continue
    }
    if (!appliedDeletes.has(relativePath)) continue
    if (currentHash !== null) {
      conflict = true
      continue
    }
    writes.push(relativePath)
  }
  if (writes.length > 0 || deletes.length > 0) {
    await store.applyRestore({
      targetCommit: journal.beforeCommit,
      currentCommit: current.commit,
      writes,
      deletes,
    })
  }
  const verified = await store.capture()
  const restored = !conflict && verified.tree === beforeTree
  return { restored, current: verified, conflict }
}

export async function executeTransition({ store, journal, tenure, mutate = true }) {
  await writeJournal(store, { ...journal, phase: "prepared" })
  await store.pinRef(store.operationRef(journal.operationId, "before"), journal.beforeCommit)
  await store.pinRef(store.operationRef(journal.operationId, "target"), journal.targetCommit)
  if (!mutate) {
    const ready = { ...journal, phase: "files-restored" }
    await writeJournal(store, ready)
    await releaseTransitionTenure(tenure)
    return { ok: true, journal: ready, tenure: undefined }
  }
  const applied = { writes: new Map(), deletes: new Set() }
  try {
    const current = await store.capture()
    if (current.tree !== journal.expectedCurrentTree) {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_STALE",
        "worktree changed after confirmation; retry the transition"
      )
    }
    await store.applyRestore({
      targetCommit: journal.targetCommit,
      currentCommit: current.commit,
      deletes: journal.deletes,
      writes: journal.writes,
      onPath: async (event) => {
        if (event.kind === "write") applied.writes.set(event.path, event.sha256)
        else applied.deletes.add(event.path)
      },
    })
    const verified = await store.capture()
    const targetTree = await store.treeOf(journal.targetCommit)
    if (verified.tree !== targetTree) {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_RESTORE",
        "restored worktree does not match target snapshot"
      )
    }
    const ready = { ...journal, phase: "files-restored" }
    await writeJournal(store, ready)
    await releaseTransitionTenure(tenure)
    return { ok: true, journal: ready, tenure: undefined }
  } catch (error) {
    const rollback = await rollbackTransition({ store, journal, applied })
    const failed = {
      ...journal,
      phase: rollback.restored ? "cancelled" : "recovery_required",
      failure: error?.code ?? "ERR_PI_FILE_HISTORY_RESTORE",
    }
    await writeJournal(store, failed)
    if (rollback.restored) {
      await finalizeTransition(store, failed, tenure)
    } else {
      await releaseTransitionTenure(tenure)
    }
    return { ok: false, error, journal: failed, tenure: undefined }
  }
}

export async function rollbackInterruptedTransition(store, journal) {
  const current = await store.capture()
  const targetTree = await store.treeOf(journal.targetCommit)
  if (current.tree !== targetTree) {
    return { restored: false, conflict: true, current }
  }
  const applied = { writes: new Map(), deletes: new Set(journal.deletes) }
  for (const relativePath of journal.writes) {
    const { data } = await store.readBlob(journal.targetCommit, relativePath)
    applied.writes.set(relativePath, createHash("sha256").update(data).digest("hex"))
  }
  return rollbackTransition({
    store,
    journal,
    applied,
    requireTargetTree: targetTree,
  })
}

export async function markJournalRecoveryRequired(store, journal, reason) {
  const next = { ...journal, phase: "recovery_required", failure: reason }
  await writeJournal(store, next)
  return next
}
