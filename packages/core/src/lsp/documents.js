/**
 * Host-neutral document model for the Core LSP engine.
 *
 * Raw bytes are the source of truth: they are hashed for freshness checks and
 * decoded as strict UTF-8 without rewriting a BOM or CRLF sequences, so the
 * text sent to a language server and the positions a model supplies always use
 * the same zero-based UTF-16 coordinates as LSP 3.18.
 */

import { createHash } from "node:crypto"
import path from "node:path"

export const DOCUMENT_ERROR_CODES = Object.freeze({
  TOO_LARGE: "ERR_LSP_DOCUMENT_TOO_LARGE",
  INVALID: "ERR_LSP_DOCUMENT_INVALID",
  POSITION: "ERR_LSP_POSITION",
})

export class LspDocumentError extends TypeError {
  constructor(code, message, details = {}) {
    super(message)
    this.name = "LspDocumentError"
    this.code = code
    Object.assign(this, details)
  }
}

const LANGUAGE_BY_EXTENSION = Object.freeze({
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "typescriptreact",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascriptreact",
  ".json": "json",
  ".jsonc": "jsonc",
  ".css": "css",
  ".scss": "scss",
  ".html": "html",
  ".md": "markdown",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".c": "c",
  ".h": "c",
  ".cpp": "cpp",
  ".hpp": "cpp",
})

export function guessLanguage(filePath) {
  return LANGUAGE_BY_EXTENSION[path.extname(filePath).toLowerCase()]
}

export function contentHashForBytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

/**
 * Strict decode: invalid UTF-8 and a NUL byte are rejected, while a leading BOM
 * stays part of the text (LSP positions count it like any other UTF-16 unit).
 */
export function decodeDocument(rawBytes, { maxBytes = 1024 * 1024 } = {}) {
  if (!Buffer.isBuffer(rawBytes)) throw new TypeError("rawBytes must be a Buffer")
  if (rawBytes.length > maxBytes) {
    throw new LspDocumentError(
      DOCUMENT_ERROR_CODES.TOO_LARGE,
      "the document exceeds the configured byte bound",
      { limit: maxBytes, observed: rawBytes.length }
    )
  }
  let text
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBytes)
  } catch {
    throw new LspDocumentError(DOCUMENT_ERROR_CODES.INVALID, "the document is not valid UTF-8")
  }
  if (text.includes("\u0000")) {
    throw new LspDocumentError(DOCUMENT_ERROR_CODES.INVALID, "the document contains a NUL byte")
  }
  const lineStarts = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) lineStarts.push(index + 1)
  }
  const contentHash = contentHashForBytes(rawBytes)
  return Object.freeze({
    rawBytes,
    text,
    contentHash,
    byteLength: rawBytes.length,
    utf16Length: text.length,
    lineStarts,
    hasBom: text.charCodeAt(0) === 0xfeff,
    lineText(line) {
      const start = lineStarts[line]
      if (start === undefined) return undefined
      return text.slice(start, lineContentEnd(text, lineStarts, line))
    },
  })
}

function lineContentEnd(text, lineStarts, line) {
  const start = lineStarts[line]
  const next = lineStarts[line + 1]
  let end = next === undefined ? text.length : next - 1
  if (end > start && text.charCodeAt(end - 1) === 13) end -= 1
  return end
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff
}

/**
 * Convert a zero-based UTF-16 LSP position to a string offset. A position in
 * the middle of a surrogate pair is rejected rather than silently rounded.
 */
export function positionToOffset(snapshot, position) {
  if (
    !position ||
    !Number.isInteger(position.line) ||
    !Number.isInteger(position.character) ||
    position.line < 0 ||
    position.character < 0
  ) {
    throw new LspDocumentError(
      DOCUMENT_ERROR_CODES.POSITION,
      "the position is not a valid LSP position"
    )
  }
  if (position.line >= snapshot.lineStarts.length) {
    throw new LspDocumentError(DOCUMENT_ERROR_CODES.POSITION, "the line is outside the document")
  }
  const start = snapshot.lineStarts[position.line]
  const end = lineContentEnd(snapshot.text, snapshot.lineStarts, position.line)
  const offset = start + position.character
  if (position.character > end - start) {
    throw new LspDocumentError(DOCUMENT_ERROR_CODES.POSITION, "the character is outside the line")
  }
  if (
    offset > start &&
    offset < end &&
    isHighSurrogate(snapshot.text.charCodeAt(offset - 1)) &&
    isLowSurrogate(snapshot.text.charCodeAt(offset))
  ) {
    throw new LspDocumentError(
      DOCUMENT_ERROR_CODES.POSITION,
      "the position splits a surrogate pair"
    )
  }
  return offset
}

export function offsetToPosition(snapshot, offset) {
  if (!Number.isInteger(offset) || offset < 0 || offset > snapshot.text.length) {
    throw new LspDocumentError(DOCUMENT_ERROR_CODES.POSITION, "the offset is outside the document")
  }
  let low = 0
  let high = snapshot.lineStarts.length - 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (snapshot.lineStarts[middle] <= offset) low = middle
    else high = middle - 1
  }
  return { line: low, character: offset - snapshot.lineStarts[low] }
}

/** `file:` URIs only: no authority, no query, no fragment, percent-decoded paths. */
export function pathToFileUri(filePath) {
  const resolved = path.resolve(filePath)
  const normalized = resolved.split(path.sep).join("/")
  const prefixed = normalized.startsWith("/") ? normalized : `/${normalized}`
  const encoded = prefixed
    .split("/")
    .map((segment, index) => (index === 0 ? segment : encodeURIComponent(segment)))
    .join("/")
  return `file://${encoded}`
}

export function fileUriToPath(uri) {
  if (typeof uri !== "string" || !uri.startsWith("file:")) return undefined
  let parsed
  try {
    parsed = new URL(uri)
  } catch {
    return undefined
  }
  if (parsed.protocol !== "file:") return undefined
  if (parsed.host !== "" && parsed.host !== "localhost") return undefined
  if (parsed.search !== "" || parsed.hash !== "") return undefined
  let decoded
  try {
    decoded = decodeURIComponent(parsed.pathname)
  } catch {
    return undefined
  }
  if (decoded.includes("\u0000")) return undefined
  if (process.platform === "win32" && /^\/[A-Za-z]:/.test(decoded)) decoded = decoded.slice(1)
  return path.normalize(decoded)
}

export function matchesDocumentSelector(filePath, filter, { language } = {}) {
  if (!filter || typeof filter !== "object") return false
  if (filter.scheme !== undefined && filter.scheme !== "file") return false
  if (filter.language !== undefined) {
    const actual = language ?? guessLanguage(filePath)
    if (actual !== filter.language) return false
  }
  if (filter.pattern !== undefined) {
    const normalized = path.resolve(filePath).split(path.sep).join("/")
    const regex = globToRegExp(filter.pattern)
    if (!regex.test(normalized)) return false
  }
  return true
}

const GLOB_CACHE = new Map()

export function globToRegExp(pattern, { maxLength = 256 } = {}) {
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > maxLength) {
    throw new LspDocumentError(DOCUMENT_ERROR_CODES.INVALID, "the document pattern is invalid")
  }
  const cached = GLOB_CACHE.get(pattern)
  if (cached !== undefined) return cached
  let source = "^"
  let index = 0
  while (index < pattern.length) {
    const character = pattern[index]
    if (character === "*") {
      if (pattern[index + 1] === "*") {
        if (pattern[index + 2] === "/") {
          source += "(?:.*/)?"
          index += 3
          continue
        }
        source += ".*"
        index += 2
        continue
      }
      source += "[^/]*"
      index += 1
      continue
    }
    if (character === "?") {
      source += "[^/]"
      index += 1
      continue
    }
    if (character === "{") {
      const end = pattern.indexOf("}", index)
      if (end > index) {
        const alternatives = pattern
          .slice(index + 1, end)
          .split(",")
          .map((entry) => entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        source += `(?:${alternatives.join("|")})`
        index = end + 1
        continue
      }
    }
    source += character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    index += 1
  }
  source += "$"
  const regex = new RegExp(source)
  GLOB_CACHE.set(pattern, regex)
  return regex
}
