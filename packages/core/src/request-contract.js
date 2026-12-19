/**
 * Versioned request-manifest evidence.
 *
 * A manifest describes the request a host actually assembled: which resident
 * contract it carries, where the Job Board note sits, which workspace identity
 * and lifecycle capabilities were proven, and which skill/MCP catalog version
 * was loaded. Hosts and offline lifecycle evals compare it, so a cache claim is
 * backed by a stable identity instead of prose.
 *
 * The manifest is evidence, never request content: it is not injected into a
 * prompt and never carries message text, a physical path, an MCP URL/header, or
 * an environment value. Everything that is compared is hashed, and anything a
 * host cannot prove is the literal `unknown`. Raw caller fields (env, headers,
 * tokens, arbitrary objects) are never read or copied.
 */

import { createHash } from "node:crypto"
import { isAbsolute, resolve as resolvePath } from "node:path"

import { canonicalJson } from "./job-board/event-payload.js"

export const REQUEST_MANIFEST_SCHEMA_VERSION = 1

/** Honest absence: missing data is never inferred into a claim. */
export const REQUEST_MANIFEST_UNKNOWN = "unknown"

/** The lifecycle evidence a manifest may carry. */
export const REQUEST_LIFECYCLE_OPERATIONS = Object.freeze(["cancel", "continuation", "input"])

/**
 * Where a Job Board note really lives in a composed request.
 *
 * - `request-tail`: the note is carried by the final message of the request
 *   (Pi attaches it to the final user turn or appends a final user note).
 * - `final-user-turn`: the note is carried by the last user message, which may
 *   be mid-history when tool results follow it (OpenCode). The recorded index
 *   is the real position, and `atTail` is false in that case.
 * - `system-context`: the note is required system prompt context, not a message
 *   (DSH).
 */
export const REQUEST_BOARD_PLACEMENTS = Object.freeze([
  "request-tail",
  "final-user-turn",
  "system-context",
])

const MAX_NAME_BYTES = 64
const MAX_MARKER_BYTES = 128
const MAX_CONTRACT_BYTES = 1024 * 1024
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024
const MAX_MCP_SERVERS = 64
const MAX_VALUE_DEPTH = 32

const LIFECYCLE_STATUSES = new Set(["supported", "unsupported"])
const PLACEMENT_SET = new Set(REQUEST_BOARD_PLACEMENTS)

/**
 * Volatile time metadata never identifies a request: hosts regenerate it on
 * every assembly (Pi timestamps its transient notes, OpenCode stamps message
 * info), and a provider-visible prefix does not depend on it.
 */
const VOLATILE_KEYS = new Set([
  "timestamp",
  "time",
  "createdAt",
  "updatedAt",
  "created",
  "updated",
  "startedAt",
  "completedAt",
  "queuedAt",
])

/** Build a deterministic, frozen request-manifest for one assembled request. */
export function fingerprintRequestManifest(input = {}) {
  const parts = Object.freeze({
    host: namePart(readField(input, "host"), MAX_NAME_BYTES),
    hostVersion: namePart(readField(input, "hostVersion"), MAX_NAME_BYTES),
    contract: contractPart(readField(input, "contract")),
    workspace: workspacePart(readField(input, "cwd")),
    board: boardPart(readField(input, "board")),
    request: requestPart(readField(input, "messages")),
    lifecycle: lifecyclePart(readField(input, "capabilities")),
    skills: skillsPart(readField(input, "skills")),
    mcp: mcpPart(readField(input, "mcp")),
  })
  const hash = sha256(canonicalJson({ schemaVersion: REQUEST_MANIFEST_SCHEMA_VERSION, parts }))
  return Object.freeze({
    schemaVersion: REQUEST_MANIFEST_SCHEMA_VERSION,
    hash,
    parts,
  })
}

function readField(input, key) {
  if (input === null || typeof input !== "object") return undefined
  return input[key]
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function byteLength(value) {
  return Buffer.byteLength(value, "utf8")
}

/** A bounded, trimmed string or `unknown`; non-strings are never coerced. */
function namePart(value, maxBytes) {
  if (typeof value !== "string") return REQUEST_MANIFEST_UNKNOWN
  const trimmed = value.trim()
  if (trimmed.length === 0 || byteLength(trimmed) > maxBytes) return REQUEST_MANIFEST_UNKNOWN
  return trimmed
}

function contractPart(contract) {
  if (!isPlainObject(contract)) return REQUEST_MANIFEST_UNKNOWN
  const marker = namePart(contract.marker, MAX_MARKER_BYTES)
  const text = contract.text
  if (marker === REQUEST_MANIFEST_UNKNOWN || typeof text !== "string") {
    return REQUEST_MANIFEST_UNKNOWN
  }
  if (byteLength(text) > MAX_CONTRACT_BYTES) return REQUEST_MANIFEST_UNKNOWN
  const version =
    typeof contract.version === "string"
      ? namePart(contract.version, MAX_NAME_BYTES)
      : Number.isInteger(contract.version)
        ? contract.version
        : REQUEST_MANIFEST_UNKNOWN
  if (version === REQUEST_MANIFEST_UNKNOWN) return REQUEST_MANIFEST_UNKNOWN
  return Object.freeze({ marker, version, hash: sha256(text) })
}

/**
 * Only a real absolute working directory proves a workspace. The path itself
 * never enters the manifest; the identity is a hash of its canonical form.
 */
function workspacePart(cwd) {
  if (typeof cwd !== "string" || cwd.trim().length === 0) return REQUEST_MANIFEST_UNKNOWN
  if (!isAbsolute(cwd)) return REQUEST_MANIFEST_UNKNOWN
  let resolved
  try {
    resolved = resolvePath(cwd)
  } catch {
    return REQUEST_MANIFEST_UNKNOWN
  }
  return Object.freeze({
    identity: sha256(
      canonicalJson({ schemaVersion: REQUEST_MANIFEST_SCHEMA_VERSION, path: resolved })
    ),
  })
}

/**
 * Board evidence records both the note identity and its real position. A
 * mid-history placement is never relabelled as a request tail, so a consumer
 * can see that a Board update legitimately moves the recorded prefix.
 */
function boardPart(board) {
  if (!isPlainObject(board)) return REQUEST_MANIFEST_UNKNOWN
  if (typeof board.placement !== "string" || !PLACEMENT_SET.has(board.placement)) {
    return REQUEST_MANIFEST_UNKNOWN
  }
  if (typeof board.text !== "string") return REQUEST_MANIFEST_UNKNOWN
  const injected = board.text.length > 0
  const hash = sha256(board.text)

  if (board.placement === "system-context") {
    return Object.freeze({
      placement: board.placement,
      injected,
      hash,
      messageIndex: REQUEST_MANIFEST_UNKNOWN,
      atTail: false,
    })
  }

  const index = board.messageIndex
  const count = board.messageCount
  if (
    !Number.isInteger(index) ||
    !Number.isInteger(count) ||
    count <= 0 ||
    index < 0 ||
    index >= count
  ) {
    // A message placement without its real position is not evidence.
    return REQUEST_MANIFEST_UNKNOWN
  }
  const atTail = index === count - 1
  if (board.placement === "request-tail" && !atTail) {
    // A note that is not actually last must never be labelled a request tail.
    return REQUEST_MANIFEST_UNKNOWN
  }
  return Object.freeze({ placement: board.placement, injected, hash, messageIndex: index, atTail })
}

/**
 * Request evidence splits the transcript into a stable prefix (everything but
 * the final turn) and the mutable tail. A Board note carried by the final turn
 * can only move `tailHash`; a note carried by a mid-history final-user turn is
 * recorded with its real index and truthfully moves `prefixHash` as well.
 */
function requestPart(messages) {
  if (!Array.isArray(messages)) return REQUEST_MANIFEST_UNKNOWN
  let projected
  try {
    projected = messages.map((message) => projectValue(message, 0))
  } catch {
    return REQUEST_MANIFEST_UNKNOWN
  }
  let serialized
  try {
    serialized = canonicalJson(projected)
  } catch {
    return REQUEST_MANIFEST_UNKNOWN
  }
  if (byteLength(serialized) > MAX_MESSAGE_BYTES) return REQUEST_MANIFEST_UNKNOWN
  const prefix = projected.slice(0, Math.max(0, projected.length - 1))
  const tail = projected.slice(Math.max(0, projected.length - 1))
  return Object.freeze({
    messageCount: projected.length,
    prefixHash: sha256(canonicalJson(prefix)),
    tailHash: sha256(canonicalJson(tail)),
  })
}

function projectValue(value, depth) {
  if (depth > MAX_VALUE_DEPTH) throw new TypeError("request message is too deeply nested")
  if (value === null) return null
  if (typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("request message has a non-finite number")
    return value
  }
  if (value === undefined) return undefined
  if (Array.isArray(value)) return value.map((entry) => projectValue(entry, depth + 1))
  if (isPlainObject(value)) {
    const projected = {}
    for (const key of Object.keys(value).sort()) {
      if (VOLATILE_KEYS.has(key)) continue
      const entry = projectValue(value[key], depth + 1)
      if (entry !== undefined) projected[key] = entry
    }
    return projected
  }
  // Dates, class instances, functions, symbols, and bigints are not part of a
  // provider-visible message and must not silently enter the fingerprint.
  throw new TypeError("request message is not plain JSON data")
}

function lifecyclePart(capabilities) {
  const decisions = readField(capabilities, "capabilities")
  const status = (operation) => {
    const decision = readField(decisions, operation)
    const value = readField(decision, "status")
    return LIFECYCLE_STATUSES.has(value) ? value : REQUEST_MANIFEST_UNKNOWN
  }
  return Object.freeze({
    cancel: status("cancel"),
    continuation: status("continuation"),
    input: status("input"),
  })
}

function skillsPart(skills) {
  if (!isPlainObject(skills)) return REQUEST_MANIFEST_UNKNOWN
  const version = namePart(skills.version, MAX_NAME_BYTES)
  const count =
    Number.isInteger(skills.count) && skills.count >= 0 ? skills.count : REQUEST_MANIFEST_UNKNOWN
  // A host may prove the loaded catalog size without a package version.
  if (version === REQUEST_MANIFEST_UNKNOWN && count === REQUEST_MANIFEST_UNKNOWN) {
    return REQUEST_MANIFEST_UNKNOWN
  }
  return Object.freeze({ version, count })
}

/**
 * MCP evidence is the registered server-name set only. URLs, headers, argv, and
 * environment values can carry credentials and never enter the manifest.
 */
function mcpPart(mcp) {
  if (!isPlainObject(mcp) || !Array.isArray(mcp.servers)) return REQUEST_MANIFEST_UNKNOWN
  if (mcp.servers.length > MAX_MCP_SERVERS) return REQUEST_MANIFEST_UNKNOWN
  const names = new Set()
  for (const server of mcp.servers) {
    const name = namePart(server, MAX_NAME_BYTES)
    if (name === REQUEST_MANIFEST_UNKNOWN) return REQUEST_MANIFEST_UNKNOWN
    names.add(name)
  }
  return Object.freeze({ servers: Object.freeze([...names].sort()) })
}
