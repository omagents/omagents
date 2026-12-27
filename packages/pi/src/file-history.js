import fs from "node:fs/promises"

import {
  buildLedgerPayload,
  createBindingRecord,
  effectiveAnchor,
  FILE_HISTORY_CUSTOM_TYPES,
  findNewPromptEntries,
  parseLedgerEntries,
  resolveCurrentBinding,
  resolveTargetBinding,
} from "./file-history-ledger.js"
import { hashSessionKey, openFileHistoryStore } from "./file-history-git.js"
import {
  beginTransitionTenure,
  createTransitionJournal,
  executeTransition,
  finalizeTransition,
  listJournals,
  markJournalRecoveryRequired,
  releaseTransitionTenure,
  rollbackInterruptedTransition,
  writeJournal,
} from "./file-history-transitions.js"

function boundSummary(text, maxBytes = 4000) {
  const value = String(text ?? "")
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value
  return `${Buffer.from(value, "utf8").subarray(0, maxBytes).toString("utf8")}…`
}

function expectedTargetLeafId(entry) {
  if (!entry) return null
  if (
    (entry.type === "message" && entry.message?.role === "user") ||
    entry.type === "custom_message"
  ) {
    return entry.parentId ?? null
  }
  return entry.id
}

function hasToolCalls(entry) {
  const content = entry?.type === "message" ? entry.message?.content : undefined
  return Array.isArray(content) && content.some((block) => block?.type === "toolCall")
}

async function parseSessionFile(file) {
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

export function registerPiFileHistory(pi, options = {}) {
  const env = options.env ?? process.env
  const enabled =
    options.enabled === true || (!options.enabled && env.OMAGENTS_PI_FILE_HISTORY === "1")
  if (!enabled) return { enabled: false, dispose: async () => {} }
  const configDir = options.configDir
  const report = options.report ?? (() => {})
  const diagnostics = options.diagnostics
  const storeOptions = {
    configDir,
    env,
    platform: options.platform,
    runProcess: options.runProcess,
    clock: options.clock,
  }

  let storePromise
  let store
  let storeFailed = false
  let sessionId
  let sessionFile
  let sessionKey
  let cursorLeafId = null
  let optimisticCapture = null
  let blockedReason = null
  let blockedRun = false
  let pendingTransition = null
  let deferredParentFile = null
  let disposed = false
  let agentRunning = false
  let userBashRunning = false
  let restoreInProgress = false

  function note(code, message, status) {
    report(code, message, status ? { status } : undefined)
    diagnostics?.record?.(code, message, { capability: "file-history", status })
  }

  function syncIdentity(ctx) {
    if (!ctx?.sessionManager) return
    sessionId = ctx.sessionManager.getSessionId?.() ?? sessionId
    sessionFile = ctx.sessionManager.getSessionFile?.() ?? sessionFile
    sessionKey = sessionId ? hashSessionKey(sessionId) : sessionKey
  }

  async function ensureStore(ctx) {
    if (store) return store
    if (storeFailed) return null
    if (!storePromise) {
      syncIdentity(ctx)
      const cwd = ctx?.sessionManager?.getCwd?.() ?? ctx?.cwd
      if (!cwd) {
        storeFailed = true
        return null
      }
      const sessionDir = ctx?.sessionManager?.getSessionDir?.()
      storePromise = openFileHistoryStore({
        ...storeOptions,
        cwd,
        sessionDirectories: sessionDir ? [sessionDir] : [],
        sessionFiles: sessionFile ? [sessionFile] : [],
      })
        .then((opened) => {
          store = opened
          return opened
        })
        .catch((error) => {
          storeFailed = true
          note(
            error?.code === "ERR_PI_FILE_HISTORY_UNSUPPORTED"
              ? "ERR_PI_FILE_HISTORY_UNSUPPORTED"
              : "ERR_PI_FILE_HISTORY_STORE",
            `File history is unavailable: ${error?.message ?? String(error)}`,
            "file-history: unavailable"
          )
          return null
        })
    }
    return storePromise
  }

  async function fileExists(file) {
    if (!file) return false
    try {
      return (await fs.stat(file)).isFile()
    } catch {
      return false
    }
  }

  async function writeRegistry() {
    if (!store || !sessionId || !sessionFile || !(await fileExists(sessionFile))) return false
    await store.writeJsonAtomic(store.path.join(store.sessionsDir, `${sessionKey}.json`), {
      schemaVersion: 1,
      sessionId,
      sessionKey,
      sessionFile,
      workspaceRoot: store.workspaceRoot,
      storeId: store.workspace.storeId,
      lastSeenAt: store.clock().toISOString(),
    })
    return true
  }

  async function writeActivity(commit) {
    if (!store || !sessionId) return
    await store.writeJsonAtomic(store.path.join(store.storeRoot, "activity.json"), {
      schemaVersion: 1,
      lastActiveSessionId: sessionId,
      lastActiveCommit: commit,
      updatedAt: store.clock().toISOString(),
    })
  }

  async function loadActivity() {
    if (!store) return null
    return store.readJson(store.path.join(store.storeRoot, "activity.json"))
  }

  async function appendBindings(records, customType = FILE_HISTORY_CUSTOM_TYPES.turn) {
    if (!store || !sessionKey || !sessionId || !(await fileExists(sessionFile))) return []
    const payload = buildLedgerPayload({
      storeId: store.workspace.storeId,
      workspaceId: store.workspaceId,
      records,
    })
    for (const record of records)
      await store.pinBinding(sessionKey, record.bindingId, record.snapshot)
    pi.appendEntry?.(customType, payload)
    const last = records.at(-1)
    if (last) {
      await writeActivity(last.snapshot)
      await writeRegistry()
    }
    return records
  }

  function startOptimisticCapture(ctx) {
    if (!store && !storePromise) void ensureStore(ctx)
    if (!optimisticCapture) {
      optimisticCapture = (async () => {
        const opened = await ensureStore(ctx)
        if (disposed || !opened) return null
        return opened.capture()
      })().catch((error) => {
        note("ERR_PI_FILE_HISTORY_CAPTURE", `File snapshot failed: ${error.message}`)
        return null
      })
    }
    return optimisticCapture
  }

  async function takeOptimisticCapture(ctx) {
    const candidate = optimisticCapture
      ? await optimisticCapture
      : await startOptimisticCapture(ctx)
    optimisticCapture = null
    const opened = await ensureStore(ctx)
    if (!opened) return null
    const current = await opened.capture()
    if (candidate && current.tree === candidate.tree) return candidate
    return current
  }

  function recordsForStore(entries) {
    if (!store) return []
    return parseLedgerEntries(entries).records.filter(
      (record) =>
        record.storeId === store.workspace.storeId && record.workspaceId === store.workspaceId
    )
  }

  function hasBinding(entries, { anchorId, kind }) {
    return recordsForStore(entries).some(
      (record) => record.anchorId === anchorId && record.kind === kind
    )
  }

  async function bindPendingPrompts(ctx) {
    if (!(await fileExists(sessionFile))) return true
    const branch = ctx.sessionManager.getBranch()
    if (deferredParentFile) {
      const parentFile = deferredParentFile
      deferredParentFile = null
      await materializeInheritedBindings(ctx, parentFile)
      if (
        pendingTransition &&
        (pendingTransition.kind === "fork" || pendingTransition.kind === "clone")
      ) {
        await finalizePending(ctx, {
          ledgerAnchorId: ctx.sessionManager.getLeafId?.() ?? null,
          customType: FILE_HISTORY_CUSTOM_TYPES.transition,
          bind: true,
        })
      }
    }
    const prompts = findNewPromptEntries(branch, cursorLeafId)
    if (prompts.length === 0) {
      cursorLeafId = branch.at(-1)?.id ?? cursorLeafId
      return true
    }
    let snapshot
    try {
      snapshot = await takeOptimisticCapture(ctx)
    } catch (error) {
      snapshot = null
      note("ERR_PI_FILE_HISTORY_CAPTURE", `File snapshot failed: ${error.message}`)
    }
    if (!snapshot) {
      blockedRun = true
      note("ERR_PI_FILE_HISTORY_CAPTURE", "File snapshot failed; tools are blocked for this run.")
      return false
    }
    const records = []
    for (const prompt of prompts) {
      if (hasBinding(ctx.sessionManager.getEntries(), { anchorId: prompt.id, kind: "pre-prompt" }))
        continue
      records.push(
        createBindingRecord({ anchorId: prompt.id, snapshot: snapshot.commit, kind: "pre-prompt" })
      )
    }
    if (records.length > 0) await appendBindings(records, FILE_HISTORY_CUSTOM_TYPES.turn)
    cursorLeafId = ctx.sessionManager.getBranch().at(-1)?.id ?? cursorLeafId
    return true
  }

  async function captureDeparture(ctx) {
    const opened = await ensureStore(ctx)
    if (!opened || !(await fileExists(sessionFile))) return null
    const snapshot = await opened.capture()
    const record = createBindingRecord({
      anchorId: effectiveAnchor(ctx.sessionManager.getBranch()),
      snapshot: snapshot.commit,
      kind: "current",
    })
    await appendBindings([record], FILE_HISTORY_CUSTOM_TYPES.state)
    return snapshot
  }

  async function materializeInheritedBindings(ctx, parentFile) {
    if (!store || !sessionKey || !sessionId || !parentFile || !(await fileExists(sessionFile)))
      return
    if (!(await fileExists(parentFile))) return
    const parent = await parseSessionFile(parentFile)
    const childIds = new Set(ctx.sessionManager.getEntries().map((entry) => entry.id))
    const records = []
    for (const record of parseLedgerEntries(parent.entries).records) {
      if (record.kind !== "pre-prompt" && record.kind !== "pre-tools") continue
      if (record.storeId !== store.workspace.storeId || record.workspaceId !== store.workspaceId)
        continue
      if (record.anchorId !== null && !childIds.has(record.anchorId)) continue
      records.push(
        createBindingRecord({
          anchorId: record.anchorId,
          snapshot: record.snapshot,
          kind: record.kind,
        })
      )
    }
    const childLeaf = ctx.sessionManager.getLeafId?.() ?? null
    const target = resolveCurrentBinding(parent.entries, {
      storeId: store.workspace.storeId,
      workspaceId: store.workspaceId,
      currentLeafId: childLeaf,
    })
    if (
      target.ok &&
      !hasBinding(ctx.sessionManager.getEntries(), { anchorId: childLeaf, kind: "current" })
    ) {
      records.push(
        createBindingRecord({
          anchorId: childLeaf,
          snapshot: target.record.snapshot,
          kind: "current",
        })
      )
    }
    if (records.length === 0) return false
    await appendBindings(records, FILE_HISTORY_CUSTOM_TYPES.transition)
    return true
  }

  async function confirmRestore(ctx, title, detail) {
    if (typeof ctx?.hasUI === "boolean" && !ctx.hasUI) return false
    if (typeof ctx?.ui?.confirm !== "function") return false
    return Boolean(await ctx.ui.confirm(title, detail))
  }

  function describePlan(plan, externalEdits) {
    const lines = [`Files: ${plan.writes.length} to write, ${plan.deletes.length} to delete`]
    const sample = [...plan.writes, ...plan.deletes].slice(0, 8)
    for (const file of sample) lines.push(`  ${file}`)
    if (sample.length < plan.writes.length + plan.deletes.length) {
      lines.push(`  … ${plan.writes.length + plan.deletes.length - sample.length} more`)
    }
    if (externalEdits.length > 0)
      lines.push(`${externalEdits.length} paths changed outside the last agent run.`)
    return boundSummary(lines.join("\n"), 1800)
  }

  async function targetTreeOrReject(commit) {
    if (!(await store.commitExists(commit))) {
      const error = new Error("target snapshot is unavailable")
      error.code = "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE"
      throw error
    }
    return store.treeOf(commit)
  }

  async function safeTargetTree(ctx, commit) {
    try {
      return await targetTreeOrReject(commit)
    } catch (error) {
      note(
        error?.code ?? "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE",
        error?.message ?? String(error),
        "file-history: unavailable"
      )
      return null
    }
  }

  async function buildPlan(ctx, kind, targetCommit, extra = {}) {
    const current = await store.capture()
    await safeTargetTree(ctx, targetCommit)
    const changes = await store.diff(current.commit, targetCommit)
    const plan = store.planFromChanges(changes)
    const currentBinding = resolveCurrentBinding(ctx.sessionManager.getEntries(), {
      storeId: store.workspace.storeId,
      workspaceId: store.workspaceId,
      currentLeafId: ctx.sessionManager.getLeafId?.() ?? null,
    })
    let externalEdits = []
    const baseline = currentBinding.ok ? currentBinding.record.snapshot : null
    if (baseline && baseline !== current.commit) {
      const baselineChanges = await store.diff(baseline, current.commit)
      const plannedPaths = new Set([...plan.writes, ...plan.deletes])
      externalEdits = baselineChanges
        .map((change) => change.path)
        .filter((file) => plannedPaths.has(file))
    }
    const journal = await createTransitionJournal(store, {
      kind,
      sourceSessionId: sessionId,
      sourceSessionFile: sessionFile,
      sourceLeafId: extra.sourceLeafId ?? ctx.sessionManager.getLeafId?.() ?? null,
      beforeCommit: current.commit,
      targetCommit,
      expectedCurrentTree: current.tree,
      writes: plan.writes,
      deletes: plan.deletes,
      externalEdits,
      ...extra,
    })
    return { plan, journal, current, changes }
  }

  function activeBoardJobsBlock() {
    try {
      return options.hasActiveJobs?.() === true
    } catch {
      // An unreadable Board cannot prove that no background writer exists.
      return true
    }
  }

  function activeWorkBlock() {
    return agentRunning || userBashRunning || restoreInProgress || activeBoardJobsBlock()
  }

  async function commitTransition(ctx, { kind, targetCommit, extra = {}, confirmTitle }) {
    const built = await buildPlan(ctx, kind, targetCommit, extra)
    const { plan, journal } = built
    const diffEmpty = plan.writes.length === 0 && plan.deletes.length === 0
    if (!diffEmpty) {
      const ok = await confirmRestore(
        ctx,
        confirmTitle ?? "Restore conversation and files?",
        describePlan(plan, journal.externalEdits)
      )
      if (!ok) return { cancelled: true, reason: "declined" }
    }
    restoreInProgress = true
    try {
      const tenureResult = await beginTransitionTenure(store)
      if (!tenureResult.ok) {
        note(
          "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED",
          "Another transition owner exists for this worktree.",
          "file-history: recovery required"
        )
        return { cancelled: true, reason: "locked" }
      }
      const transition = await executeTransition({
        store,
        journal,
        tenure: tenureResult.handle,
        mutate: !diffEmpty,
      })
      if (!transition.ok) {
        if (transition.journal.phase === "recovery_required") {
          blockedReason = "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED"
          note(
            "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED",
            transition.error?.message ?? "File restore failed; operator recovery is required.",
            "file-history: recovery required"
          )
        } else {
          note(
            "ERR_PI_FILE_HISTORY_RESTORE",
            transition.error?.message ?? "File restore cancelled."
          )
        }
        return { cancelled: true, reason: "failed" }
      }
      pendingTransition = { journal: transition.journal, tenure: transition.tenure, kind }
      return { cancelled: false, journal: transition.journal, plan }
    } finally {
      restoreInProgress = false
    }
  }

  async function finalizePending(
    ctx,
    { ledgerAnchorId, customType = FILE_HISTORY_CUSTOM_TYPES.state, bind = true, notify = true }
  ) {
    const pending = pendingTransition
    if (!pending) return
    const finalCommit = pending.journal.resolution?.commit ?? pending.journal.targetCommit
    const current = await store.capture()
    const finalTree = await safeTargetTree(ctx, finalCommit)
    if (finalTree === null || current.tree !== finalTree) {
      blockedReason = "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED"
      await markJournalRecoveryRequired(store, pending.journal, "FINAL_TREE_MISMATCH")
      note(
        "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED",
        "Files changed after restore verification; operator recovery is required.",
        "file-history: recovery required"
      )
      return
    }
    if (bind && store && (await fileExists(sessionFile))) {
      const record = createBindingRecord({
        anchorId: ledgerAnchorId ?? null,
        snapshot: finalCommit,
        kind: ledgerAnchorId === null ? "alias" : "current",
      })
      await appendBindings([record], customType)
    }
    await finalizeTransition(store, pending.journal, pending.tenure)
    pendingTransition = null
    await writeActivity(finalCommit)
    if (notify) ctx?.ui?.notify?.("Conversation and files restored.", "info")
  }

  async function finalizeResolvedIfMatched(ctx) {
    if (!store) return false
    const journals = await listJournals(store)
    for (const journal of journals) {
      if (journal.phase !== "resolved" || !journal.resolution) continue
      const resolution = journal.resolution
      if (resolution.sessionId && resolution.sessionId !== sessionId) continue
      const currentLeaf = ctx.sessionManager.getLeafId?.() ?? null
      const currentEntry = ctx.sessionManager.getEntry?.(currentLeaf)
      const resolutionEntry = ctx.sessionManager.getEntry?.(resolution.entryId)
      const generatedCompletionChild =
        currentEntry &&
        (currentEntry.type === "branch_summary" || currentEntry.type === "label") &&
        currentEntry.parentId === resolution.expectedLeafId
      const exactPosition = resolution.entryId
        ? resolutionEntry &&
          expectedTargetLeafId(resolutionEntry) === resolution.expectedLeafId &&
          resolution.expectedLeafId === currentLeaf
        : resolution.expectedLeafId === currentLeaf
      const matches =
        exactPosition || resolution.entryId === currentLeaf || generatedCompletionChild
      if (!matches) continue
      const current = await store.capture()
      if (current.tree !== (await safeTargetTree(ctx, resolution.commit))) {
        blockedReason = "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED"
        await markJournalRecoveryRequired(store, journal, "RECOVERY_TREE_MISMATCH")
        return false
      }
      pendingTransition = {
        journal,
        tenure: undefined,
        kind: journal.kind,
        recoveryCompletion: true,
      }
      await finalizePending(ctx, {
        ledgerAnchorId: currentLeaf,
        customType: FILE_HISTORY_CUSTOM_TYPES.transition,
        bind: true,
        notify: true,
      })
      return true
    }
    return false
  }

  async function reconcileJournalOnEntry(ctx) {
    if (!store) return
    await finalizeResolvedIfMatched(ctx)
    const journals = await listJournals(store)
    if (
      journals.some(
        (journal) => journal.phase === "recovery_required" || journal.phase === "resolved"
      )
    ) {
      blockedReason = "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED"
      return
    }
    const unresolvedJournals = journals.filter(
      (journal) => journal.phase === "files-restored" || journal.phase === "prepared"
    )
    for (const unresolved of unresolvedJournals) {
      if (pendingTransition?.journal?.operationId === unresolved.operationId) continue
      const currentLeaf = ctx.sessionManager.getLeafId?.() ?? null
      const currentEntry = ctx.sessionManager.getEntry?.(currentLeaf)
      const targetActive =
        (unresolved.kind === "tree" &&
          unresolved.targetSessionId === sessionId &&
          (unresolved.expectedTargetLeafId === currentLeaf ||
            ((currentEntry?.type === "branch_summary" || currentEntry?.type === "label") &&
              currentEntry.parentId === unresolved.expectedTargetLeafId))) ||
        (unresolved.kind !== "tree" &&
          unresolved.targetSessionFile &&
          unresolved.targetSessionFile === sessionFile) ||
        (unresolved.kind !== "tree" &&
          unresolved.targetSessionId &&
          unresolved.targetSessionId === sessionId)
      if (targetActive) {
        if (pendingTransition && pendingTransition.journal.operationId !== unresolved.operationId) {
          return
        }
        pendingTransition = { journal: unresolved, tenure: undefined, kind: unresolved.kind }
        await finalizePending(ctx, {
          ledgerAnchorId: currentLeaf,
          customType: FILE_HISTORY_CUSTOM_TYPES.transition,
          bind: true,
        })
        continue
      }
      const sourceActive =
        unresolved.sourceSessionId === sessionId ||
        (unresolved.sourceSessionFile && unresolved.sourceSessionFile === sessionFile)
      if (!sourceActive) {
        blockedReason = "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED"
        note(
          "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED",
          "An unresolved file-history transition requires operator recovery.",
          "file-history: recovery required"
        )
        return
      }
      try {
        const current = await store.capture()
        const beforeTree = await store.treeOf(unresolved.beforeCommit)
        if (current.tree === beforeTree) {
          await finalizeTransition(store, unresolved, undefined)
          continue
        }
        const rollback = await rollbackInterruptedTransition(store, unresolved)
        if (rollback.restored) {
          await finalizeTransition(store, unresolved, undefined)
        } else {
          blockedReason = "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED"
          await markJournalRecoveryRequired(store, unresolved, "LATE_EDIT")
          note(
            "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED",
            "Files changed after an interrupted transition; operator recovery is required.",
            "file-history: recovery required"
          )
        }
      } catch (error) {
        blockedReason = "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED"
        note("ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED", error.message)
      }
    }
  }

  async function startManagedTransition(ctx, { kind, targetCommit, extra, confirmTitle }) {
    try {
      return await commitTransition(ctx, { kind, targetCommit, extra, confirmTitle })
    } catch (error) {
      note(
        error?.code ?? "ERR_PI_FILE_HISTORY_RESTORE",
        error?.message ?? String(error),
        "file-history: unavailable"
      )
      return { cancelled: true, reason: "failed" }
    }
  }

  pi.on?.("session_start", async (event, ctx) => {
    if (disposed) return
    syncIdentity(ctx)
    const opened = await ensureStore(ctx)
    if (!opened) return
    if (!(await fileExists(sessionFile))) {
      if (event?.reason === "fork") {
        deferredParentFile =
          event.previousSessionFile ?? pendingTransition?.journal?.expectedParentSessionFile ?? null
        const journals = await listJournals(opened)
        const match = journals.find(
          (journal) =>
            (journal.kind === "fork" || journal.kind === "clone") &&
            journal.targetSessionFile === sessionFile &&
            (journal.phase === "files-restored" || journal.phase === "prepared")
        )
        if (match) {
          const current = await opened.capture()
          const targetTree = await safeTargetTree(ctx, match.targetCommit)
          if (current.tree !== targetTree) {
            blockedReason = "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED"
            return
          }
          const isRoot = match.expectedTargetLeafId === null
          if (!isRoot) {
            pendingTransition = { journal: match, tenure: undefined, kind: match.kind }
            return
          }
          await finalizeTransition(opened, match, undefined)
        }
      }
      return
    }
    await writeRegistry()
    if (event?.reason === "fork") {
      const parentFile =
        event.previousSessionFile ?? pendingTransition?.journal?.expectedParentSessionFile
      if (!pendingTransition) {
        const journals = await listJournals(store)
        const match = journals.find(
          (journal) =>
            (journal.kind === "fork" || journal.kind === "clone") &&
            (journal.targetSessionFile === sessionFile ||
              journal.expectedParentSessionFile === parentFile) &&
            (journal.phase === "files-restored" || journal.phase === "prepared")
        )
        if (match) pendingTransition = { journal: match, tenure: undefined, kind: match.kind }
      }
      if (pendingTransition) {
        const journal = pendingTransition.journal
        journal.targetSessionFile = sessionFile
        journal.targetSessionId = sessionId
        await writeJournal(store, journal)
        if (!(await materializeInheritedBindings(ctx, parentFile))) {
          blockedReason = "ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED"
          return
        }
      } else if (parentFile && !(await materializeInheritedBindings(ctx, parentFile))) {
        blockedReason = "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE"
        return
      }
      await reconcileJournalOnEntry(ctx)
      return
    }
    await reconcileJournalOnEntry(ctx)
    if (blockedReason) return
    const activity = await loadActivity()
    if (event?.reason === "resume" && pendingTransition) {
      await finalizePending(ctx, {
        ledgerAnchorId: ctx.sessionManager.getLeafId?.() ?? null,
        customType: FILE_HISTORY_CUSTOM_TYPES.transition,
        bind: false,
      })
      return
    }
    if (event?.reason === "startup" && ctx.sessionManager.getHeader?.()?.parentSession) {
      await materializeInheritedBindings(ctx, ctx.sessionManager.getHeader().parentSession)
    }
    if (event?.reason !== "startup") return
    const entries = ctx.sessionManager.getEntries()
    const existingBindings = recordsForStore(entries).length > 0
    if (activity?.lastActiveSessionId === sessionId) {
      const snapshot = await store.capture()
      const record = createBindingRecord({
        anchorId: effectiveAnchor(ctx.sessionManager.getBranch()),
        snapshot: snapshot.commit,
        kind: "current",
      })
      await appendBindings([record], FILE_HISTORY_CUSTOM_TYPES.state)
      return
    }
    if (!activity && !existingBindings) return
    const resolution = resolveCurrentBinding(entries, {
      storeId: store.workspace.storeId,
      workspaceId: store.workspaceId,
      currentLeafId: ctx.sessionManager.getLeafId?.() ?? null,
    })
    if (!resolution.ok) {
      blockedReason = "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE"
      note(
        "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE",
        "This session has no exact file-history binding for its current position.",
        "file-history: blocked"
      )
      return
    }
    const current = await store.capture()
    const targetTree = await safeTargetTree(ctx, resolution.record.snapshot)
    if (current.tree === targetTree) return
    const result = await startManagedTransition(ctx, {
      kind: "startup-resume",
      targetCommit: resolution.record.snapshot,
      extra: {
        targetSessionId: sessionId,
        targetSessionFile: sessionFile,
        targetEntryId: ctx.sessionManager.getLeafId?.() ?? null,
      },
      confirmTitle: "Restore conversation and files?",
    })
    if (result.cancelled) {
      blockedReason = "ERR_PI_FILE_HISTORY_MISMATCH"
      return
    }
    await finalizePending(ctx, {
      ledgerAnchorId: ctx.sessionManager.getLeafId?.() ?? null,
      bind: true,
    })
  })

  pi.on?.("before_agent_start", async (_event, ctx) => {
    if (disposed) return
    syncIdentity(ctx)
    agentRunning = true
    await reconcileJournalOnEntry(ctx)
    if (blockedReason) return
    cursorLeafId = ctx.sessionManager.getLeafId?.() ?? null
    optimisticCapture = null
    blockedRun = false
    startOptimisticCapture(ctx)
  })

  pi.on?.("turn_start", async (_event, ctx) => {
    if (disposed || blockedReason) return
    syncIdentity(ctx)
    if (!optimisticCapture) startOptimisticCapture(ctx)
  })

  pi.on?.("context", async (_event, ctx) => {
    if (disposed || blockedReason) return undefined
    syncIdentity(ctx)
    const opened = await ensureStore(ctx)
    if (!opened) return undefined
    await reconcileJournalOnEntry(ctx)
    if (blockedReason) return undefined
    await bindPendingPrompts(ctx)
    return undefined
  })

  pi.on?.("tool_call", async (_event, ctx) => {
    if (disposed) return undefined
    syncIdentity(ctx)
    if (blockedReason || blockedRun) {
      return {
        block: true,
        reason: "File history is blocked; snapshot or recovery is unavailable.",
      }
    }
    const opened = await ensureStore(ctx)
    if (!opened) return undefined
    await reconcileJournalOnEntry(ctx)
    if (blockedReason) return { block: true, reason: "File history recovery is required." }
    let bound
    try {
      bound = await bindPendingPrompts(ctx)
    } catch (error) {
      blockedRun = true
      note("ERR_PI_FILE_HISTORY_CAPTURE", `File snapshot failed: ${error.message}`)
      return { block: true, reason: "File snapshot failed; tool execution is blocked." }
    }
    if (!bound) return { block: true, reason: "File snapshot failed; tool execution is blocked." }
    const entries = ctx.sessionManager.getEntries()
    const branch = ctx.sessionManager.getBranch()
    let assistant
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      const entry = branch[index]
      if (entry.type === "message" && entry.message?.role === "assistant") {
        assistant = entry
        break
      }
    }
    if (!assistant || hasBinding(entries, { anchorId: assistant.id, kind: "pre-tools" }))
      return undefined
    try {
      const snapshot = await opened.capture()
      const record = createBindingRecord({
        anchorId: assistant.id,
        snapshot: snapshot.commit,
        kind: "pre-tools",
      })
      await appendBindings([record], FILE_HISTORY_CUSTOM_TYPES.turn)
    } catch (error) {
      blockedRun = true
      note("ERR_PI_FILE_HISTORY_CAPTURE", `File snapshot failed: ${error.message}`)
      return { block: true, reason: "File snapshot failed; tool execution is blocked." }
    }
    return undefined
  })

  pi.on?.("turn_end", async (event, ctx) => {
    if (disposed || blockedReason) return undefined
    syncIdentity(ctx)
    const opened = await ensureStore(ctx)
    if (!opened) return undefined
    const bound = await bindPendingPrompts(ctx)
    if (!bound) return undefined
    if (!(await fileExists(sessionFile))) return undefined
    const entries = ctx.sessionManager.getEntries()
    const branch = ctx.sessionManager.getBranch()
    const assistantId = event?.messageEntryId
    if (assistantId && !hasBinding(entries, { anchorId: assistantId, kind: "pre-tools" })) {
      try {
        const snapshot = await opened.capture()
        const record = createBindingRecord({
          anchorId: assistantId,
          snapshot: snapshot.commit,
          kind: "pre-tools",
        })
        await appendBindings([record], FILE_HISTORY_CUSTOM_TYPES.turn)
      } catch (error) {
        note("ERR_PI_FILE_HISTORY_CAPTURE", `File snapshot failed: ${error.message}`)
      }
    }
    const toolEntryIds = Array.isArray(event?.toolResultEntryIds) ? event.toolResultEntryIds : []
    const anchorId = toolEntryIds.at(-1) ?? assistantId ?? effectiveAnchor(branch)
    if (anchorId) {
      try {
        const snapshot = await opened.capture()
        const record = createBindingRecord({ anchorId, snapshot: snapshot.commit, kind: "current" })
        await appendBindings([record], FILE_HISTORY_CUSTOM_TYPES.state)
      } catch (error) {
        note("ERR_PI_FILE_HISTORY_CAPTURE", `File snapshot failed: ${error.message}`)
      }
    }
    return undefined
  })

  pi.on?.("agent_end", async () => {
    optimisticCapture = null
  })
  pi.on?.("agent_settled", async () => {
    agentRunning = false
    userBashRunning = false
  })
  pi.on?.("message_end", async (event) => {
    if (event?.message?.role === "bashExecution") userBashRunning = false
  })

  pi.on?.("session_compact", async (event, ctx) => {
    if (disposed || blockedReason) return
    syncIdentity(ctx)
    const opened = await ensureStore(ctx)
    if (!opened || !(await fileExists(sessionFile))) return
    const compactionId = event?.compactionEntry?.id
    if (!compactionId) return
    try {
      const snapshot = await opened.capture()
      const record = createBindingRecord({
        anchorId: compactionId,
        snapshot: snapshot.commit,
        kind: "current",
      })
      await appendBindings([record], FILE_HISTORY_CUSTOM_TYPES.state)
    } catch (error) {
      note("ERR_PI_FILE_HISTORY_CAPTURE", `Compaction snapshot failed: ${error.message}`)
    }
  })

  pi.on?.("session_before_tree", async (event, ctx) => {
    if (disposed) return undefined
    syncIdentity(ctx)
    const opened = await ensureStore(ctx)
    if (!opened) return undefined
    const journals = await listJournals(store)
    const recovery = journals.find(
      (journal) =>
        journal.phase === "resolved" &&
        journal.resolution?.sessionId === sessionId &&
        journal.resolution?.entryId === event?.preparation?.targetId
    )
    if (recovery) {
      if (event?.preparation?.userWantsSummary) return { cancel: true }
      const current = await store.capture()
      if (current.tree !== (await safeTargetTree(ctx, recovery.resolution.commit))) {
        return { cancel: true }
      }
      pendingTransition = {
        journal: recovery,
        tenure: undefined,
        kind: recovery.kind,
        recoveryCompletion: true,
      }
      return undefined
    }
    await reconcileJournalOnEntry(ctx)
    if (blockedReason) return { cancel: true }
    if (activeWorkBlock()) {
      ctx?.ui?.notify?.("Finish active work before restoring files.", "warning")
      return { cancel: true }
    }
    const entries = ctx.sessionManager.getEntries()
    const targetId = event?.preparation?.targetId
    const resolution = resolveTargetBinding(entries, {
      targetId,
      position: "tree",
      storeId: store.workspace.storeId,
      workspaceId: store.workspaceId,
      currentLeafId: ctx.sessionManager.getLeafId?.() ?? null,
    })
    if (!resolution.ok) {
      note(resolution.code, resolution.reason, "file-history: unavailable")
      ctx?.ui?.notify?.(
        `File history unavailable for this position: ${resolution.reason}`,
        "warning"
      )
      return { cancel: true }
    }
    const oldLeafId = event?.preparation?.oldLeafId ?? ctx.sessionManager.getLeafId?.() ?? null
    if (!(await captureDeparture(ctx))) return { cancel: true }
    const current = await store.capture()
    const targetTree = await safeTargetTree(ctx, resolution.record.snapshot)
    if (targetTree === null) return { cancel: true }
    const changes = await store.diff(current.commit, resolution.record.snapshot)
    if (event?.preparation?.userWantsSummary && current.tree !== targetTree && changes.length > 0) {
      ctx?.ui?.notify?.(
        'Select "No summary" to restore files with this navigation; summarization cannot be combined with a file restore.',
        "warning"
      )
      return { cancel: true }
    }
    if (current.tree === targetTree || changes.length === 0) return undefined
    const targetEntry = entries.find((entry) => entry.id === targetId)
    const result = await startManagedTransition(ctx, {
      kind: "tree",
      targetCommit: resolution.record.snapshot,
      extra: {
        sourceLeafId: oldLeafId,
        targetSessionId: sessionId,
        targetSessionFile: sessionFile,
        targetEntryId: targetId,
        expectedTargetLeafId: expectedTargetLeafId(targetEntry),
      },
      confirmTitle: "Restore conversation and files?",
    })
    if (result.cancelled) return { cancel: true }
    return undefined
  })

  pi.on?.("session_tree", async (event, ctx) => {
    if (disposed) return
    syncIdentity(ctx)
    if (pendingTransition) {
      await finalizePending(ctx, {
        ledgerAnchorId: event?.summaryEntry?.id ?? event?.newLeafId ?? null,
        customType: FILE_HISTORY_CUSTOM_TYPES.state,
        bind: true,
      })
      cursorLeafId = ctx.sessionManager.getLeafId?.() ?? null
    }
  })

  pi.on?.("session_before_fork", async (event, ctx) => {
    if (disposed) return undefined
    syncIdentity(ctx)
    const opened = await ensureStore(ctx)
    if (!opened) return undefined
    await reconcileJournalOnEntry(ctx)
    if (blockedReason) return { cancel: true }
    if (activeWorkBlock() || (typeof ctx?.isIdle === "function" && !ctx.isIdle())) {
      ctx?.ui?.notify?.("Finish active work before forking.", "warning")
      return { cancel: true }
    }
    const entries = ctx.sessionManager.getEntries()
    const targetEntry = entries.find((entry) => entry.id === event?.entryId)
    if (!targetEntry) return { cancel: true }
    const resolution = resolveTargetBinding(entries, {
      targetId: event.entryId,
      position: event?.position === "before" ? "fork-before" : "tree",
      storeId: store.workspace.storeId,
      workspaceId: store.workspaceId,
      currentLeafId: ctx.sessionManager.getLeafId?.() ?? null,
    })
    if (!resolution.ok) {
      note(resolution.code, resolution.reason, "file-history: unavailable")
      ctx?.ui?.notify?.(
        `File history unavailable for this fork target: ${resolution.reason}`,
        "warning"
      )
      return { cancel: true }
    }
    const oldLeafId = ctx.sessionManager.getLeafId?.() ?? null
    if (!(await captureDeparture(ctx))) return { cancel: true }
    const current = await store.capture()
    const targetTree = await safeTargetTree(ctx, resolution.record.snapshot)
    if (targetTree === null) return { cancel: true }
    const changes = await store.diff(current.commit, resolution.record.snapshot)
    if (current.tree === targetTree || changes.length === 0) return undefined
    const result = await startManagedTransition(ctx, {
      kind: event?.position === "before" ? "fork" : "clone",
      targetCommit: resolution.record.snapshot,
      extra: {
        sourceLeafId: oldLeafId,
        targetSessionId: null,
        targetSessionFile: null,
        targetEntryId: event.entryId,
        expectedParentSessionFile: sessionFile,
        expectedTargetLeafId: expectedTargetLeafId(targetEntry),
      },
      confirmTitle: "Restore conversation and files?",
    })
    if (result.cancelled) return { cancel: true }
    return undefined
  })

  pi.on?.("session_before_switch", async (event, ctx) => {
    if (disposed) return undefined
    syncIdentity(ctx)
    const opened = await ensureStore(ctx)
    if (!opened) return undefined
    await reconcileJournalOnEntry(ctx)
    if (blockedReason) return { cancel: true }
    if (activeWorkBlock() || (typeof ctx?.isIdle === "function" && !ctx.isIdle())) {
      ctx?.ui?.notify?.("Finish active work before switching sessions.", "warning")
      return { cancel: true }
    }
    if (event?.reason === "new") {
      if (await fileExists(sessionFile)) {
        if (!(await captureDeparture(ctx))) return { cancel: true }
      }
      return undefined
    }
    if (event?.reason !== "resume") return undefined
    const targetFile = event.targetSessionFile
    if (!targetFile || !(await fileExists(targetFile))) {
      ctx?.ui?.notify?.("Import is not supported by managed file history.", "warning")
      return { cancel: true }
    }
    const oldLeafId = ctx.sessionManager.getLeafId?.() ?? null
    if (!(await captureDeparture(ctx))) return { cancel: true }
    const parsed = await parseSessionFile(targetFile)
    let targetTop
    try {
      const topResult = await store.raw(["rev-parse", "--show-toplevel"], {
        cwd: parsed.header.cwd,
      })
      if (topResult.code !== 0) throw new Error("target is not a Git worktree")
      targetTop = await fs.realpath(topResult.stdout.toString("utf8").trim())
    } catch {
      note("ERR_PI_FILE_HISTORY_UNSUPPORTED", "Cross-worktree resume is unsupported.")
      return { cancel: true }
    }
    if (targetTop !== store.workspaceRoot) {
      note("ERR_PI_FILE_HISTORY_UNSUPPORTED", "Cross-worktree resume is unsupported.")
      return { cancel: true }
    }
    const resolution = resolveTargetBinding(parsed.entries, {
      targetId: parsed.entries.at(-1)?.id ?? null,
      position: "resume",
      storeId: store.workspace.storeId,
      workspaceId: store.workspaceId,
      currentLeafId: parsed.entries.at(-1)?.id ?? null,
    })
    if (!resolution.ok) {
      note(resolution.code, resolution.reason, "file-history: unavailable")
      return { cancel: true }
    }
    const current = await store.capture()
    const targetTree = await safeTargetTree(ctx, resolution.record.snapshot)
    if (targetTree === null) return { cancel: true }
    if (current.tree !== targetTree) {
      const result = await startManagedTransition(ctx, {
        kind: "resume",
        targetCommit: resolution.record.snapshot,
        extra: {
          sourceLeafId: oldLeafId,
          targetSessionId: parsed.header?.id ?? null,
          targetSessionFile: targetFile,
          targetEntryId: parsed.entries.at(-1)?.id ?? null,
          expectedTargetLeafId: parsed.entries.at(-1)?.id ?? null,
        },
        confirmTitle: "Restore conversation and files?",
      })
      if (result.cancelled) return { cancel: true }
    }
    return undefined
  })

  pi.on?.("session_shutdown", async (event, ctx) => {
    if (disposed) return
    if ((event?.reason === "quit" || event?.reason === "reload") && store) {
      syncIdentity(ctx)
      if (await fileExists(sessionFile)) await captureDeparture(ctx).catch(() => null)
    }
    if (event?.reason === "fork" && pendingTransition) {
      const journal = pendingTransition.journal
      if (event.targetSessionFile) {
        journal.targetSessionFile = event.targetSessionFile
        try {
          const parsed = await parseSessionFile(event.targetSessionFile)
          if (parsed.header?.id) journal.targetSessionId = parsed.header.id
        } catch {
          // A root fork may not have flushed its child JSONL yet.
        }
      }
      if (store) await writeJournal(store, journal)
    }
  })

  pi.on?.("input", async (_event, ctx) => {
    if (disposed) return undefined
    syncIdentity(ctx)
    if (store) await reconcileJournalOnEntry(ctx)
    return undefined
  })

  pi.on?.("user_bash", async (_event, ctx) => {
    if (disposed) return undefined
    syncIdentity(ctx)
    if (store) await reconcileJournalOnEntry(ctx)
    if (blockedReason || restoreInProgress || pendingTransition) {
      return {
        result: {
          output: "File history is blocked until the transition or recovery completes.",
          exitCode: 1,
          cancelled: false,
          truncated: false,
        },
      }
    }
    userBashRunning = true
    return undefined
  })

  async function dispose(event) {
    if (event?.reason === "quit" || event?.reason === "reload" || !event?.reason) {
      disposed = true
      const pendingCapture = optimisticCapture
      optimisticCapture = null
      await Promise.allSettled([pendingCapture, storePromise])
    }
  }

  return {
    enabled: true,
    dispose,
    _debug: {
      get store() {
        return store
      },
      get blockedReason() {
        return blockedReason
      },
      get pendingTransition() {
        return pendingTransition
      },
      get agentRunning() {
        return agentRunning
      },
      get userBashRunning() {
        return userBashRunning
      },
    },
  }
}

export { hasToolCalls, parseSessionFile }
