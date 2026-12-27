import { randomUUID } from "node:crypto"

export const FILE_HISTORY_CUSTOM_TYPES = Object.freeze({
  turn: "omagents-file-history-turn",
  state: "omagents-file-history-state",
  transition: "omagents-file-history-transition",
})

export const FILE_HISTORY_BINDING_KINDS = Object.freeze([
  "pre-prompt",
  "pre-tools",
  "current",
  "alias",
])

const CUSTOM_TYPE_SET = new Set(Object.values(FILE_HISTORY_CUSTOM_TYPES))
const KIND_SET = new Set(FILE_HISTORY_BINDING_KINDS)
const HEX_SHA = /^[0-9a-f]{40,64}$/i

export function isFileHistoryCustomEntry(entry) {
  return entry?.type === "custom" && CUSTOM_TYPE_SET.has(entry.customType)
}

function isVisibleConversationEntry(entry) {
  if (!entry) return false
  if (
    entry.type === "compaction" ||
    entry.type === "branch_summary" ||
    entry.type === "custom_message"
  ) {
    return true
  }
  if (entry.type !== "message") return false
  const role = entry.message?.role
  return (
    role === "user" || role === "assistant" || role === "toolResult" || role === "bashExecution"
  )
}

function isMetadataOrSetupEntry(entry) {
  if (!entry) return true
  if (entry.type === "custom" || isFileHistoryCustomEntry(entry)) return true
  if (
    entry.type === "label" ||
    entry.type === "model_change" ||
    entry.type === "thinking_level_change" ||
    entry.type === "session_info" ||
    entry.type === "usage"
  ) {
    return true
  }
  return entry.type === "message" && entry.message?.role === "system"
}

export function effectiveAnchor(entries) {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (isVisibleConversationEntry(entry)) return entry.id
  }
  return null
}

export function effectiveVisibleEntry(entries) {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (isVisibleConversationEntry(entry)) return entry
  }
  return null
}

export function findNewPromptEntries(entries, cursorLeafId) {
  let start = 0
  if (cursorLeafId !== null && cursorLeafId !== undefined) {
    const index = entries.findIndex((entry) => entry.id === cursorLeafId)
    start = index >= 0 ? index + 1 : entries.length
  }
  const result = []
  for (let index = start; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry?.type === "message" && entry.message?.role === "user") result.push(entry)
    else if (entry?.type === "custom_message") result.push(entry)
  }
  return result
}

export function parseLedgerEntries(entries) {
  const records = []
  const errors = []
  let order = 0
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry?.type !== "custom" || !CUSTOM_TYPE_SET.has(entry.customType)) continue
    const data = entry.data
    if (
      !data ||
      data.schemaVersion !== 1 ||
      typeof data.storeId !== "string" ||
      typeof data.workspaceId !== "string" ||
      !Array.isArray(data.records)
    ) {
      errors.push({ entryId: entry.id, reason: "invalid-ledger-envelope" })
      continue
    }
    const parsed = []
    let valid = true
    for (const record of data.records) {
      if (
        !record ||
        typeof record.bindingId !== "string" ||
        (record.anchorId !== null && typeof record.anchorId !== "string") ||
        typeof record.snapshot !== "string" ||
        !HEX_SHA.test(record.snapshot) ||
        !KIND_SET.has(record.kind)
      ) {
        valid = false
        break
      }
      order += 1
      parsed.push({
        bindingId: record.bindingId,
        anchorId: record.anchorId,
        snapshot: record.snapshot,
        kind: record.kind,
        storeId: data.storeId,
        workspaceId: data.workspaceId,
        entryId: entry.id,
        entryIndex: index,
        order,
        customType: entry.customType,
      })
    }
    if (!valid) {
      errors.push({ entryId: entry.id, reason: "invalid-ledger-record" })
      continue
    }
    records.push(...parsed)
  }
  return { records, errors }
}

function filterRecords(records, { storeId, workspaceId, branchIds }) {
  return records.filter(
    (record) =>
      (!storeId || record.storeId === storeId) &&
      (!workspaceId || record.workspaceId === workspaceId) &&
      (!branchIds ||
        record.kind === "pre-prompt" ||
        record.kind === "pre-tools" ||
        record.anchorId === null ||
        branchIds.has(record.entryId))
  )
}

function branchEntriesFor(entries, targetId) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const result = []
  let current = byId.get(targetId)
  const seen = new Set()
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    result.push(current)
    current = current.parentId ? byId.get(current.parentId) : undefined
  }
  return result.reverse()
}

function latestRecord(records, predicate) {
  let best
  for (const record of records) {
    if (!predicate(record)) continue
    if (!best || record.order > best.order) best = record
  }
  return best
}

function hasToolCalls(entry) {
  if (entry?.type !== "message" || entry.message?.role !== "assistant") return false
  const content = entry.message.content
  return Array.isArray(content) && content.some((block) => block?.type === "toolCall")
}

function hasConversationDescendant(entries, targetId) {
  const byParent = new Map()
  for (const entry of entries) {
    if (!entry.parentId) continue
    if (!byParent.has(entry.parentId)) byParent.set(entry.parentId, [])
    byParent.get(entry.parentId).push(entry)
  }
  const queue = [...(byParent.get(targetId) ?? [])]
  const seen = new Set()
  while (queue.length > 0) {
    const entry = queue.shift()
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    if (isVisibleConversationEntry(entry)) return true
    queue.push(...(byParent.get(entry.id) ?? []))
  }
  return false
}

function firstPromptDescendantBinding(entries, targetId, records) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  for (const entry of entries) {
    const isPrompt =
      (entry.type === "message" && entry.message?.role === "user") ||
      entry.type === "custom_message"
    if (!isPrompt) continue
    let cursor = entry
    let matches = targetId === null
    const seen = new Set()
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id)
      if (cursor.id === targetId) {
        matches = true
        break
      }
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined
    }
    if (!matches) continue
    const record = latestRecord(
      records,
      (candidate) => candidate.kind === "pre-prompt" && candidate.anchorId === entry.id
    )
    if (record) return record
  }
  return undefined
}

function isPreConversationTarget(entries, target) {
  const targetIndex = target ? entries.findIndex((entry) => entry.id === target.id) : 0
  const before = targetIndex < 0 ? entries : entries.slice(0, targetIndex)
  return !before.some(isVisibleConversationEntry)
}

function exactCurrent(records, anchorId, { includeNull = false } = {}) {
  return latestRecord(
    records,
    (candidate) =>
      (candidate.kind === "current" || candidate.kind === "alias") &&
      (candidate.anchorId === anchorId || (includeNull && candidate.anchorId === null))
  )
}

function immutablePrompt(records, anchorId) {
  return latestRecord(
    records,
    (candidate) => candidate.kind === "pre-prompt" && candidate.anchorId === anchorId
  )
}

function immutableAssistant(records, anchorId) {
  return latestRecord(
    records,
    (candidate) => candidate.kind === "pre-tools" && candidate.anchorId === anchorId
  )
}

function resolveResume(entries, target, records) {
  const visible = effectiveVisibleEntry(target ? branchEntriesFor(entries, target.id) : [])
  if (!target) {
    const root = exactCurrent(records, null)
    if (root) return { ok: true, record: root }
    const leading = firstPromptDescendantBinding(entries, null, records)
    return leading
      ? { ok: true, record: leading }
      : {
          ok: false,
          code: "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE",
          reason: "no exact root binding",
        }
  }

  if (isMetadataOrSetupEntry(target)) {
    const anchored = exactCurrent(records, target.id)
    if (anchored) return { ok: true, record: anchored }
    const own = latestRecord(
      records,
      (candidate) =>
        (candidate.kind === "current" || candidate.kind === "alias") &&
        candidate.entryId === target.id
    )
    if (own) return { ok: true, record: own }
    if (visible) {
      const current = exactCurrent(records, visible.id)
      if (current) return { ok: true, record: current }
    }
    if (isPreConversationTarget(entries, target)) {
      const root = exactCurrent(records, null)
      if (root) return { ok: true, record: root }
      const leading = firstPromptDescendantBinding(entries, target.id, records)
      if (leading) return { ok: true, record: leading }
    }
    return {
      ok: false,
      code: "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE",
      reason: "no exact current binding for metadata leaf",
    }
  }

  const current = exactCurrent(records, target.id)
  if (current) return { ok: true, record: current }
  if (target.type === "custom_message") {
    const prompt = immutablePrompt(records, target.id)
    if (prompt) return { ok: true, record: prompt }
  }
  if (target.type === "message" && target.message?.role === "user") {
    const prompt = immutablePrompt(records, target.id)
    if (prompt) return { ok: true, record: prompt }
  }
  if (target.type === "message" && target.message?.role === "assistant") {
    const preTools = immutableAssistant(records, target.id)
    if (preTools) return { ok: true, record: preTools }
  }
  return {
    ok: false,
    code: "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE",
    reason: "no exact current binding",
  }
}

export function resolveTargetBinding(
  entries,
  { targetId = null, position = "tree", storeId, workspaceId, currentLeafId } = {}
) {
  const parsed = parseLedgerEntries(entries)
  if (parsed.errors.length > 0) {
    return { ok: false, code: "ERR_PI_FILE_HISTORY_LEDGER", reason: "invalid ledger evidence" }
  }
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const target = targetId ? byId.get(targetId) : undefined
  if (targetId && !target) {
    return {
      ok: false,
      code: "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE",
      reason: "target entry missing",
    }
  }
  const branch = target ? branchEntriesFor(entries, target.id) : []
  const activeBranch = branchEntriesFor(
    entries,
    currentLeafId === undefined ? entries.at(-1)?.id : currentLeafId
  )
  const activeBranchIds = new Set(activeBranch.map((entry) => entry.id))
  const records = filterRecords(parsed.records, {
    storeId,
    workspaceId,
    branchIds: activeBranchIds,
  })

  if (position === "resume") return resolveResume(entries, target, records)

  if (!target) {
    const root = exactCurrent(records, null)
    if (root) return { ok: true, record: root }
    const leading = firstPromptDescendantBinding(entries, null, records)
    return leading
      ? { ok: true, record: leading }
      : { ok: false, code: "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE", reason: "no root binding" }
  }

  if (position === "fork-before") {
    if (target.type !== "message" || target.message?.role !== "user") {
      return {
        ok: false,
        code: "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE",
        reason: "fork target is not a user prompt",
      }
    }
    const record = immutablePrompt(records, target.id)
    return record
      ? { ok: true, record }
      : {
          ok: false,
          code: "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE",
          reason: "no pre-prompt binding",
        }
  }

  if (target.type === "message" && target.message?.role === "user") {
    const record = immutablePrompt(records, target.id)
    return record
      ? { ok: true, record }
      : {
          ok: false,
          code: "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE",
          reason: "no pre-prompt binding",
        }
  }
  if (target.type === "custom_message") {
    const record = immutablePrompt(records, target.id)
    return record
      ? { ok: true, record }
      : {
          ok: false,
          code: "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE",
          reason: "no custom prompt binding",
        }
  }
  if (target.type === "message" && target.message?.role === "assistant") {
    if (!hasToolCalls(target) && !hasConversationDescendant(entries, target.id)) {
      const current = exactCurrent(records, target.id)
      if (current) return { ok: true, record: current }
    }
    const preTools = immutableAssistant(records, target.id)
    return preTools
      ? { ok: true, record: preTools }
      : {
          ok: false,
          code: "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE",
          reason: "no pre-tools binding",
        }
  }

  if (isMetadataOrSetupEntry(target)) {
    const anchored = exactCurrent(records, target.id)
    if (anchored) return { ok: true, record: anchored }
    const own = latestRecord(
      records,
      (candidate) =>
        (candidate.kind === "current" || candidate.kind === "alias") &&
        candidate.entryId === target.id
    )
    if (own) return { ok: true, record: own }
    const visible = effectiveVisibleEntry(branch)
    if (isPreConversationTarget(entries, target)) {
      const root = exactCurrent(records, null)
      if (root) return { ok: true, record: root }
      const leading = firstPromptDescendantBinding(entries, target.id, records)
      if (leading) return { ok: true, record: leading }
    }
    if (visible && !hasConversationDescendant(entries, target.id)) {
      const current = exactCurrent(records, visible.id)
      if (current) return { ok: true, record: current }
    }
    return {
      ok: false,
      code: "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE",
      reason: "no exact metadata/root binding",
    }
  }

  const exact = exactCurrent(records, target.id)
  return exact
    ? { ok: true, record: exact }
    : {
        ok: false,
        code: "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE",
        reason: "no exact current binding",
      }
}

export function resolveCurrentBinding(entries, { storeId, workspaceId, currentLeafId } = {}) {
  return resolveTargetBinding(entries, {
    targetId: currentLeafId === undefined ? (entries.at(-1)?.id ?? null) : currentLeafId,
    position: "resume",
    storeId,
    workspaceId,
    currentLeafId,
  })
}

export function createBindingRecord({ anchorId, snapshot, kind }) {
  if (!KIND_SET.has(kind)) throw new TypeError(`invalid binding kind: ${kind}`)
  if (anchorId !== null && typeof anchorId !== "string") {
    throw new TypeError("anchorId must be a string or null")
  }
  if (typeof snapshot !== "string" || !HEX_SHA.test(snapshot)) {
    throw new TypeError("snapshot must be a Git commit id")
  }
  return { bindingId: randomUUID(), anchorId, snapshot, kind }
}

export function buildLedgerPayload({ storeId, workspaceId, records }) {
  return {
    schemaVersion: 1,
    storeId,
    workspaceId,
    records: records.map((record) => ({
      bindingId: record.bindingId,
      anchorId: record.anchorId,
      snapshot: record.snapshot,
      kind: record.kind,
    })),
  }
}

export function ledgerBindingIds(entries) {
  const parsed = parseLedgerEntries(entries)
  return new Set(parsed.records.map((record) => record.bindingId))
}
