/**
 * Bounded, host-neutral normalization of LSP payloads.
 *
 * Nothing here imports a vscode library: standard LSP DTOs are plain JSON, and
 * every field is validated, bounded, and stripped down to the documented subset
 * so a server can never inject an unbounded or non-standard payload into a model
 * response. Server-returned file locations are filtered through the caller's
 * authorization callback.
 */

import { createHash } from "node:crypto"

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex")
}

/** Stable key order so cursor identities and dedupe keys never depend on insertion order. */
export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(",")}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`
}

/** Truncate at a UTF-8 boundary, never in the middle of a code point. */
export function boundedString(value, maxBytes) {
  if (typeof value !== "string") return ""
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value
  let bytes = 0
  let output = ""
  for (const character of value) {
    const size = Buffer.byteLength(character, "utf8")
    if (bytes + size > maxBytes) break
    bytes += size
    output += character
  }
  return output
}

function boundedToken(value, maxLength) {
  if (typeof value !== "string") return undefined
  return boundedString(value, maxLength)
}

export const MAX_RESULT_COORDINATE = 10_000_000

function normalizePosition(raw) {
  if (
    !raw ||
    !Number.isInteger(raw.line) ||
    !Number.isInteger(raw.character) ||
    raw.line < 0 ||
    raw.character < 0 ||
    raw.line > MAX_RESULT_COORDINATE ||
    raw.character > MAX_RESULT_COORDINATE
  ) {
    return undefined
  }
  return { line: raw.line, character: raw.character }
}

function normalizeRange(raw) {
  if (!raw || typeof raw !== "object") return undefined
  const start = normalizePosition(raw.start)
  const end = normalizePosition(raw.end)
  if (!start || !end) return undefined
  return { start, end }
}

export function normalizeDiagnostics(rawItems, { maxItems = 200, maxMessageBytes = 4096 } = {}) {
  const items = Array.isArray(rawItems)
    ? rawItems
    : Array.isArray(rawItems?.items)
      ? rawItems.items
      : []
  const diagnostics = []
  let truncated = items.length > maxItems
  for (const raw of items) {
    if (diagnostics.length >= maxItems) break
    const range = normalizeRange(raw?.range)
    if (!range) {
      truncated = true
      continue
    }
    const diagnostic = { range, message: boundedString(raw?.message ?? "", maxMessageBytes) }
    if (Number.isInteger(raw?.severity) && raw.severity >= 1 && raw.severity <= 4) {
      diagnostic.severity = raw.severity
    }
    if (typeof raw?.code === "string") diagnostic.code = boundedString(raw.code, 128)
    else if (Number.isInteger(raw?.code)) diagnostic.code = raw.code
    if (typeof raw?.source === "string") diagnostic.source = boundedString(raw.source, 128)
    if (Array.isArray(raw?.tags)) {
      const tags = raw.tags.filter((tag) => tag === 1 || tag === 2).slice(0, 2)
      if (tags.length > 0) diagnostic.tags = tags
    }
    diagnostics.push(diagnostic)
  }
  return { diagnostics, truncated }
}

/**
 * Normalize a Location, LocationLink, or one of their arrays. `authorize` is
 * the only boundary check: a location the host cannot prove is dropped and
 * counted, never returned or used to read a file.
 */
export function normalizeLocations(raw, { authorize, maxItems = 200 } = {}) {
  const entries = raw === null || raw === undefined ? [] : Array.isArray(raw) ? raw : [raw]
  const locations = []
  let filtered = 0
  let truncated = entries.length > maxItems
  for (const entry of entries) {
    if (locations.length >= maxItems) break
    if (!entry || typeof entry !== "object") {
      filtered += 1
      continue
    }
    const linkUri = entry.targetUri
    const uri = typeof linkUri === "string" ? linkUri : entry.uri
    if (typeof uri !== "string" || !uri.startsWith("file:")) {
      filtered += 1
      continue
    }
    const range = normalizeRange(typeof linkUri === "string" ? entry.targetRange : entry.range)
    if (!range) {
      filtered += 1
      continue
    }
    if (typeof authorize === "function" && authorize(uri) !== true) {
      filtered += 1
      continue
    }
    if (typeof linkUri === "string") {
      const targetSelectionRange = normalizeRange(entry.targetSelectionRange)
      const location = { kind: "location-link", uri, range }
      if (targetSelectionRange) location.targetSelectionRange = targetSelectionRange
      else location.targetSelectionRange = range
      const originSelectionRange = normalizeRange(entry.originSelectionRange)
      if (originSelectionRange) location.originSelectionRange = originSelectionRange
      locations.push(location)
    } else {
      locations.push({ kind: "location", uri, range })
    }
  }
  return { locations, filtered, truncated }
}

/**
 * LSP `MarkedString` is either a plain string or `{language, value}`. Both are
 * valid 3.18 content and neither may be discarded; the object form is rendered
 * as a fenced Markdown code block.
 */
export function markedStringToMarkdown(entry) {
  if (typeof entry === "string") return entry
  if (entry && typeof entry === "object" && typeof entry.value === "string") {
    const language = typeof entry.language === "string" ? entry.language : ""
    return `\`\`\`${language}\n${entry.value}\n\`\`\``
  }
  return ""
}

export function normalizeHover(raw, { maxBytes = 64 * 1024 } = {}) {
  if (!raw || typeof raw !== "object") return null
  const contents =
    typeof raw.contents === "string"
      ? { kind: "plaintext", value: raw.contents }
      : Array.isArray(raw.contents)
        ? {
            kind: "markdown",
            value: raw.contents.map(markedStringToMarkdown).join("\n\n"),
          }
        : raw.contents && typeof raw.contents === "object"
          ? {
              kind: raw.contents.kind === "plaintext" ? "plaintext" : "markdown",
              value: typeof raw.contents.value === "string" ? raw.contents.value : "",
            }
          : undefined
  if (!contents) return null
  const hover = {
    contents: { kind: contents.kind, value: boundedString(contents.value, maxBytes) },
  }
  const range = normalizeRange(raw.range)
  if (range) hover.range = range
  return hover
}

function normalizeSymbolKind(value) {
  return Number.isInteger(value) && value >= 1 && value <= 26 ? value : undefined
}

function normalizeSymbolName(value) {
  return typeof value === "string" ? boundedString(value, 256) : undefined
}

function normalizeDocumentSymbol(raw, { depth, maxDepth, state }) {
  if (state.count >= state.limit) {
    state.truncated = true
    return undefined
  }
  const name = normalizeSymbolName(raw?.name)
  const kind = normalizeSymbolKind(raw?.kind)
  const range = normalizeRange(raw?.range)
  const selectionRange = normalizeRange(raw?.selectionRange)
  if (!name || !kind || !range || !selectionRange) return undefined
  state.count += 1
  const symbol = { name, kind, range, selectionRange }
  if (typeof raw.detail === "string") symbol.detail = boundedString(raw.detail, 512)
  if (Array.isArray(raw.children) && raw.children.length > 0) {
    if (depth >= maxDepth) {
      state.truncated = true
    } else {
      const children = []
      for (const child of raw.children) {
        const normalized = normalizeDocumentSymbol(child, {
          depth: depth + 1,
          maxDepth,
          state,
        })
        if (normalized) children.push(normalized)
      }
      if (children.length > 0) symbol.children = children
    }
  }
  return symbol
}

function normalizeSymbolInformation(raw, { authorize, state }) {
  if (state.count >= state.limit) {
    state.truncated = true
    return undefined
  }
  const name = normalizeSymbolName(raw?.name)
  const kind = normalizeSymbolKind(raw?.kind)
  if (!name || !kind || !raw.location || typeof raw.location !== "object") return undefined
  const locationRaw = raw.location
  if (typeof locationRaw.uri !== "string" || !locationRaw.uri.startsWith("file:")) {
    state.filtered += 1
    return undefined
  }
  if (typeof authorize === "function" && authorize(locationRaw.uri) !== true) {
    state.filtered += 1
    return undefined
  }
  const range = normalizeRange(locationRaw.range)
  if (!range) {
    state.filtered += 1
    return undefined
  }
  state.count += 1
  const symbol = {
    name,
    kind,
    location: { kind: "location", uri: locationRaw.uri, range },
  }
  if (typeof raw.containerName === "string") {
    symbol.containerName = boundedString(raw.containerName, 256)
  }
  return symbol
}

export function normalizeSymbols(raw, { authorize, maxItems = 200, maxDepth = 8 } = {}) {
  const entries = Array.isArray(raw) ? raw : raw === null || raw === undefined ? [] : [raw]
  const state = { count: 0, filtered: 0, truncated: entries.length > maxItems, limit: maxItems }
  const symbols = []
  for (const entry of entries) {
    if (state.count >= maxItems) break
    if (!entry || typeof entry !== "object") {
      state.filtered += 1
      continue
    }
    const isDocumentSymbol =
      entry.selectionRange !== undefined &&
      entry.range !== undefined &&
      entry.location === undefined
    const normalized = isDocumentSymbol
      ? normalizeDocumentSymbol(entry, { depth: 0, maxDepth, state })
      : normalizeSymbolInformation(entry, { authorize, state })
    if (normalized) symbols.push(normalized)
  }
  return { symbols, filtered: state.filtered, truncated: state.truncated }
}

/** Remove exact duplicate diagnostics from later servers, keeping order stable. */
export function dedupeDiagnostics(serverResults) {
  const seen = new Set()
  for (const result of serverResults) {
    const kept = []
    for (const diagnostic of result.diagnostics) {
      const key = stableStringify(diagnostic)
      if (seen.has(key)) continue
      seen.add(key)
      kept.push(diagnostic)
    }
    result.diagnostics = kept
  }
  return serverResults
}

export function sanitizeServerError(error, { messageBytes = 4096 } = {}) {
  const code =
    typeof error?.code === "string" && error.code.length <= 64 ? error.code : "server_error"
  const message = boundedString(
    typeof error?.message === "string" && error.message.length > 0
      ? error.message
      : "the language server rejected the request",
    messageBytes
  )
  return { code, message, retryable: error?.retryable === true }
}

const FRESHNESS_RANK = Object.freeze({ fresh: 0, unknown: 1, stale: 2, failed: 3 })

/** Aggregate freshness across servers: the worst status describes the answer. */
export function worstFreshness(statuses) {
  let worst = "fresh"
  for (const status of statuses) {
    if (FRESHNESS_RANK[status] > FRESHNESS_RANK[worst]) worst = status
  }
  return worst
}
