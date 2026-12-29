import fs from "node:fs/promises"

import { platformPath } from "@omagents/core"

const SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/
const HEADER_READ_BYTES = 64 * 1024

function fail(code, message) {
  const error = new Error(message)
  error.code = code
  error.message = `${code}: ${message}`
  return error
}

function validSessionId(value) {
  return typeof value === "string" && SESSION_ID.test(value)
}

function assertSessionId(value) {
  if (!validSessionId(value)) {
    throw fail("ERR_PI_SESSION_ID", `Invalid Pi session id: ${String(value)}`)
  }
}

function isTurnEndingAssistant(entry) {
  if (entry?.type !== "message" || entry.message?.role !== "assistant") return false
  if (entry.message.stopReason === "toolUse") return false
  const content = Array.isArray(entry.message.content) ? entry.message.content : []
  return !content.some((block) => block?.type === "toolCall" || block?.type === "tool_call")
}

function isTurnStart(entry) {
  return (
    (entry?.type === "message" && entry.message?.role === "user") ||
    entry?.type === "custom_message"
  )
}

function isConversationMessage(entry) {
  if (entry?.type === "custom_message") return true
  if (entry?.type !== "message") return false
  return ["user", "assistant", "toolResult"].includes(entry.message?.role)
}

function isGoalControlEntry(entry) {
  return entry?.customType === "omagents-goal" || entry?.customType === "omagents-goal-continuation"
}

/** Return a strict contiguous prefix that cannot contain an in-flight turn or an inherited goal. */
export function completedForkEntries(branchEntries) {
  const droppedGoalIds = new Set(
    (Array.isArray(branchEntries) ? branchEntries : [])
      .filter(isGoalControlEntry)
      .map((entry) => entry.id)
  )
  const entries = Array.isArray(branchEntries)
    ? branchEntries.filter((entry) => entry && !isGoalControlEntry(entry))
    : []
  let lastAssistant = -1
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (isTurnEndingAssistant(entries[index])) {
      lastAssistant = index
      break
    }
  }

  let cutoff = entries.length
  if (lastAssistant >= 0) {
    const nextTurn = entries.findIndex(
      (entry, index) => index > lastAssistant && isTurnStart(entry)
    )
    if (nextTurn >= 0) {
      cutoff = nextTurn
    } else {
      const trailing = entries.findIndex(
        (entry, index) => index > lastAssistant && isConversationMessage(entry)
      )
      if (trailing >= 0) cutoff = trailing
    }
  } else {
    const firstConversation = entries.findIndex(isConversationMessage)
    if (firstConversation >= 0) cutoff = firstConversation
  }
  // Removing goal control entries must not leave the retained chain pointing
  // at a dropped parent. Re-link only the copied prefix; source entries are
  // immutable session history and are never rewritten. A compaction that kept
  // from a dropped goal becomes self-retaining.
  const retained = entries
    .slice(0, cutoff)
    .filter((entry) => !(entry.type === "context_edit" && droppedGoalIds.has(entry.targetId)))
  return retained.map((entry, index) => {
    const next = { ...entry, parentId: index === 0 ? null : retained[index - 1].id }
    if (entry.type === "compaction" && droppedGoalIds.has(entry.firstKeptEntryId)) {
      next.firstKeptEntryId = entry.id
    }
    return next
  })
}

function validateEntries(entries) {
  const ids = new Set()
  const results = new Set()
  const calls = []
  let previousId
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || typeof entry.id !== "string") {
      throw fail("ERR_PI_FORK_LINK", "A fork entry has no valid id")
    }
    if (entry.parentId !== previousId && previousId !== undefined) {
      throw fail("ERR_PI_FORK_LINK", `A fork entry breaks the parent chain: ${entry.id}`)
    }
    if (entry.type === "compaction" && entry.firstKeptEntryId !== undefined) {
      if (!ids.has(entry.firstKeptEntryId) && entry.firstKeptEntryId !== entry.id) {
        throw fail("ERR_PI_FORK_LINK", `A compaction reference is incomplete: ${entry.id}`)
      }
    }
    ids.add(entry.id)
    previousId = entry.id

    const message = entry.message
    if (message?.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type === "toolCall" || block?.type === "tool_call") {
          calls.push(block.id ?? block.toolCallId)
        }
      }
    } else if (message?.role === "toolResult" && message.toolCallId) {
      results.add(message.toolCallId)
    }
  }
  const unresolved = calls.filter((id) => id && !results.has(id))
  if (unresolved.length > 0) {
    throw fail(
      "ERR_PI_FORK_INCOMPLETE_TURN",
      `The completed fork prefix contains unresolved tool calls: ${unresolved.join(", ")}`
    )
  }
}

async function readHeader(file) {
  const handle = await fs.open(file, "r")
  try {
    const buffer = Buffer.alloc(HEADER_READ_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const first = buffer.toString("utf8", 0, bytesRead).split("\n", 1)[0]
    try {
      return JSON.parse(first)
    } catch {
      throw fail("ERR_PI_SESSION_HEADER", `Invalid session header: ${file}`)
    }
  } finally {
    await handle.close()
  }
}

export function createPiSessionStore({
  configDir,
  parentSessionId,
  platform = process.platform,
} = {}) {
  if (typeof configDir !== "string" || configDir.length === 0) {
    throw new TypeError("createPiSessionStore requires a config directory")
  }
  if (parentSessionId !== undefined) assertSessionId(parentSessionId)
  const path = platformPath(platform)
  const directory =
    parentSessionId === undefined
      ? path.join(configDir, "omagents", "subagent-sessions")
      : path.join(configDir, "omagents", "sessions", parentSessionId, "subagents")

  async function ensureDirectory() {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    return directory
  }

  async function candidates(rootJobId) {
    await ensureDirectory()
    const names = await fs.readdir(directory)
    return names.filter((name) => name.endsWith(`_${rootJobId}.jsonl`)).sort()
  }

  async function fresh({ rootJobId }) {
    assertSessionId(rootJobId)
    if ((await candidates(rootJobId)).length > 0) {
      throw fail("ERR_PI_SESSION_EXISTS", `A child session already exists for ${rootJobId}`)
    }
    return { mode: "fresh", sessionDir: directory, sessionId: rootJobId }
  }

  async function resume({ rootJobId }) {
    assertSessionId(rootJobId)
    const matches = await candidates(rootJobId)
    if (matches.length === 0) {
      throw fail("ERR_PI_SESSION_NOT_FOUND", `No persisted child session for ${rootJobId}`)
    }
    if (matches.length > 1) {
      throw fail("ERR_PI_SESSION_DUPLICATE", `Multiple child sessions match ${rootJobId}`)
    }
    const candidate = path.join(directory, matches[0])
    const stat = await fs.lstat(candidate)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw fail("ERR_PI_SESSION_NOT_FILE", `Session is not a regular file: ${candidate}`)
    }
    const sessionFile = await fs.realpath(candidate)
    const realDirectory = await fs.realpath(directory)
    if (path.dirname(sessionFile) !== realDirectory) {
      throw fail("ERR_PI_SESSION_ESCAPE", `Session resolves outside its private root: ${candidate}`)
    }
    const header = await readHeader(sessionFile)
    if (header?.type !== "session" || header.id !== rootJobId) {
      throw fail("ERR_PI_SESSION_ID", `Session header does not match ${rootJobId}`)
    }
    return {
      mode: "resume",
      sessionDir: directory,
      sessionId: rootJobId,
      sessionFile,
      ...(typeof header.cwd === "string" ? { cwd: header.cwd } : {}),
    }
  }

  async function prepareFork({ isPersisted, parentSessionFile, branchEntries, cwd }) {
    if (isPersisted !== true) {
      throw fail("ERR_PI_FORK_EPHEMERAL", "Cannot fork an ephemeral parent session")
    }
    if (typeof parentSessionFile !== "string" || parentSessionFile.length === 0) {
      throw fail("ERR_PI_FORK_SOURCE", "A persisted parent session file is required")
    }
    const stat = await fs.lstat(parentSessionFile)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw fail("ERR_PI_FORK_SOURCE", `Parent session is not a regular file: ${parentSessionFile}`)
    }
    const source = await fs.realpath(parentSessionFile)
    const header = await readHeader(source)
    if (header?.type !== "session" || typeof header.id !== "string") {
      throw fail("ERR_PI_FORK_SOURCE", `Parent session has no valid header: ${source}`)
    }
    const entries = completedForkEntries(branchEntries)
    validateEntries(entries)
    return { entries, cwd, parentSessionFile: source }
  }

  async function materializeFork({ rootJobId, prepared }) {
    assertSessionId(rootJobId)
    if (!prepared || !Array.isArray(prepared.entries) || typeof prepared.cwd !== "string") {
      throw fail("ERR_PI_FORK_SOURCE", "A validated prepared fork is required")
    }
    validateEntries(prepared.entries)
    const sessionDir = await ensureDirectory()
    const timestamp = new Date().toISOString()
    const fileTimestamp = timestamp.replace(/[:.]/g, "-")
    const sessionFile = path.join(sessionDir, `${fileTimestamp}_${rootJobId}.jsonl`)
    const header = {
      type: "session",
      version: 3,
      id: rootJobId,
      timestamp,
      cwd: prepared.cwd,
      parentSession: prepared.parentSessionFile,
    }
    const content =
      [header, ...prepared.entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n"
    await fs.writeFile(sessionFile, content, { flag: "wx", mode: 0o600 })
    return { mode: "resume", sessionDir, sessionId: rootJobId, sessionFile }
  }

  return { directory: () => directory, fresh, resume, prepareFork, materializeFork }
}
