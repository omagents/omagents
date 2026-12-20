/**
 * Core LSP engine.
 *
 * One engine owns a canonical root, a fixed set of resolved servers, and the
 * bounded request/result contract. Every execution receives the host's
 * out-of-band InvocationContext; every file read is authorized and read through
 * `openAuthorizedFile`; every response is settled by re-reading the same file
 * and comparing its identity and content hash. No server means no tool and no
 * process, and no verified platform primitive means `unsupported`, never a
 * pathname fallback.
 */

import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { isInvocationContext } from "../authorization.js"
import { buildRestrictedEnv } from "../env.js"
import {
  decodeDocument,
  fileUriToPath,
  guessLanguage,
  matchesDocumentSelector,
  pathToFileUri,
  positionToOffset,
} from "./documents.js"
import {
  authorizeLspMutationPath,
  isAuthorizedServerPath,
  isSecureFileReadSupported,
  LspPathError,
  LSP_PATH_ERROR_CODES,
  readAuthorizedFile,
  statAuthorizedMutationTarget,
} from "./paths.js"
import {
  boundedString,
  dedupeDiagnostics,
  markedStringToMarkdown,
  normalizeDiagnostics,
  normalizeHover,
  normalizeLocations,
  normalizeSymbols,
  sanitizeServerError,
  sha256Hex,
  stableStringify,
} from "./results.js"
import { createProtocolClient, PROTOCOL_ERROR_CODES } from "./protocol.js"
import {
  createLspEdits,
  LspEditError,
  normalizeTextEdits,
  applyTextEditsToText,
  flattenWorkspaceEdit,
} from "./edits.js"
import { SecureMutationError, resolveSecureMutationAdapter } from "./mutation-adapter.js"
import {
  createLspTransactions,
  LspTransactionError,
  LSP_TRANSACTION_ERROR_CODES,
} from "./transactions.js"

export const LSP_ACTIONS = Object.freeze([
  "diagnostics",
  "definition",
  "type_definition",
  "implementation",
  "references",
  "hover",
  "symbols",
  "status",
  "capabilities",
  "reload",
  "format",
  "rename",
  "rename_file",
  "code_actions",
  "recovery",
])

const MUTATION_ACTIONS = new Set(["format", "rename", "rename_file", "code_actions"])
const MAX_CODE_ACTION_ID_BYTES = 256

export const LSP_LIMITS = Object.freeze({
  headerBytes: 8 * 1024,
  frameBytes: 1024 * 1024,
  documentBytes: 1024 * 1024,
  syncFrameBytes: 1024 * 1024,
  concurrency: 8,
  pendingRequests: 64,
  pageItems: 200,
  pageBytes: 256 * 1024,
  maxCursorPages: 8,
  cursorsPerPrincipal: 64,
  cursorsPerEngine: 256,
  // Invalidated cursors are replaced with page-free tombstones so a resume can
  // still report cursor_expired; tombstones are bounded independently and never
  // retain cached pages.
  cursorTombstones: 256,
  cursorTtlMs: 5 * 60 * 1000,
  hoverBytes: 64 * 1024,
  stderrBytes: 64 * 1024,
  initializeTimeoutMs: 30 * 1000,
  requestTimeoutMs: 30 * 1000,
  pushTimeoutMs: 30 * 1000,
  shutdownGraceMs: 2000,
  shutdownExitMs: 5000,
  idleMs: 5 * 60 * 1000,
  messageBytes: 4096,
})

const ACTION_SET = new Set(LSP_ACTIONS)
const SERVER_NAME = /^[a-z][a-z0-9_-]{0,31}$/
const MAX_SERVERS = 64
const MAX_POSITION = 10_000_000
const MAX_CURSOR_BYTES = 256
// The closed request union fixes these alphabets and bounds; the runtime gate
// must accept exactly what the schema accepts, never more.
const APPLY_TOKEN = /^[A-Za-z0-9_-]{16,256}$/
const TRANSACTION_ID = /^[0-9a-f]{16,64}$/
const MAX_DIAGNOSTIC_MESSAGE_CHARS = 4096
const MAX_DIAGNOSTIC_FIELD_CHARS = 128
const DIAGNOSTIC_FIELDS = new Set(["range", "message", "severity", "code", "source"])

export class LspEngineError extends Error {
  constructor(code, message, { retryable = false, details } = {}) {
    super(boundedString(message, LSP_LIMITS.messageBytes))
    this.name = "LspEngineError"
    this.code = code
    this.retryable = retryable
    if (details !== undefined) this.details = details
  }
}

export class LspUnavailableError extends LspEngineError {
  constructor(message, details) {
    super("not_configured", message, { retryable: false, details })
    this.name = "LspUnavailableError"
    this.code = "ERR_LSP_NOT_CONFIGURED"
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function documentKey(filePath, platform = process.platform) {
  const resolved = path.resolve(filePath)
  return platform === "win32" ? resolved.toLowerCase() : resolved
}

function sameIdentity(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino)
}

function normalizeServers(servers) {
  if (servers === undefined || servers === null) return []
  const entries = Array.isArray(servers)
    ? servers
    : Object.entries(servers).map(([name, entry]) => ({ ...entry, name }))
  if (entries.length > MAX_SERVERS) throw new TypeError("too many LSP servers were provided")
  const seen = new Set()
  const output = []
  for (const entry of entries) {
    if (!isPlainObject(entry)) throw new TypeError("an LSP server must be an object")
    if (typeof entry.name !== "string" || !SERVER_NAME.test(entry.name)) {
      throw new TypeError("an LSP server name is invalid")
    }
    if (seen.has(entry.name)) throw new TypeError("duplicate LSP server name")
    seen.add(entry.name)
    if (typeof entry.command !== "string" || !path.isAbsolute(entry.command)) {
      throw new TypeError("an LSP server command must be an absolute path")
    }
    const args = entry.args ?? []
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
      throw new TypeError("LSP server args must be strings")
    }
    const documentSelector = entry.documentSelector
    if (!Array.isArray(documentSelector) || documentSelector.length === 0) {
      throw new TypeError("an LSP server needs a documentSelector")
    }
    output.push(
      Object.freeze({
        name: entry.name,
        command: entry.command,
        args: Object.freeze([...args]),
        documentSelector: Object.freeze(documentSelector.map((filter) => ({ ...filter }))),
        initializationOptions: Object.freeze({ ...(entry.initializationOptions ?? {}) }),
        env: Object.freeze({ ...(entry.env ?? {}) }),
        kind: entry.kind ?? "user",
        version: entry.version,
      })
    )
  }
  return output.sort((left, right) => left.name.localeCompare(right.name))
}

function normalizeServerInfo(raw) {
  if (!isPlainObject(raw) || typeof raw.name !== "string") return null
  const info = { name: boundedString(raw.name, 128) }
  if (typeof raw.version === "string") info.version = boundedString(raw.version, 64)
  return info
}

/**
 * Open/close notifications and the content-change kind are independent LSP
 * capabilities: `openClose:true` never advertises full-content changes, and a
 * full change kind is only TextDocumentSyncKind.Full (1).
 */
function normalizeSyncInfo(raw = {}) {
  const caps = isPlainObject(raw) ? raw : {}
  const sync = caps.textDocumentSync
  if (typeof sync === "number") {
    return {
      // TextDocumentSyncKind.None (0) advertises no synchronization at all;
      // only Full/Incremental imply open/close notifications.
      openClose: sync === 1 || sync === 2,
      changeKind: sync === 2 ? "incremental" : sync === 1 ? "full" : "none",
    }
  }
  if (isPlainObject(sync)) {
    return {
      openClose: sync.openClose === true,
      changeKind: sync.change === 2 ? "incremental" : sync.change === 1 ? "full" : "none",
    }
  }
  return { openClose: false, changeKind: "none" }
}

function normalizeCapabilities(raw = {}) {
  const caps = isPlainObject(raw) ? raw : {}
  const { changeKind } = normalizeSyncInfo(caps)
  const documentSync = changeKind
  const pull = Boolean(caps.diagnosticProvider)
  return {
    definition: Boolean(caps.definitionProvider),
    typeDefinition: Boolean(caps.typeDefinitionProvider),
    implementation: Boolean(caps.implementationProvider),
    references: Boolean(caps.referencesProvider),
    hover: Boolean(caps.hoverProvider),
    documentSymbol: Boolean(caps.documentSymbolProvider),
    workspaceSymbol: Boolean(caps.workspaceSymbolProvider),
    diagnosticsPull: pull,
    diagnosticsPush: !pull,
    rename: Boolean(caps.renameProvider),
    codeAction: Boolean(caps.codeActionProvider),
    codeActionResolve: Boolean(caps.codeActionProvider?.resolveProvider),
    formatting: Boolean(caps.documentFormattingProvider),
    rangeFormatting: Boolean(caps.documentRangeFormattingProvider),
    willRenameFiles: Boolean(caps.workspace?.fileOperations?.willRename),
    documentSync,
  }
}

function positionError(message) {
  return new LspEngineError("position_invalid", message)
}

function validatePosition(position) {
  if (
    !isPlainObject(position) ||
    !Number.isInteger(position.line) ||
    !Number.isInteger(position.character) ||
    position.line < 0 ||
    position.character < 0 ||
    position.line > MAX_POSITION ||
    position.character > MAX_POSITION
  ) {
    throw new LspEngineError("invalid_request", "the position is not a valid LSP position")
  }
  for (const key of Object.keys(position)) {
    if (key !== "line" && key !== "character") {
      throw new LspEngineError("invalid_request", "the position has an unknown field")
    }
  }
}

function isAbsoluteFile(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 4096 &&
    !value.includes("\u0000") &&
    path.isAbsolute(value)
  )
}

function validateCursor(value) {
  return (
    value === undefined ||
    (typeof value === "string" &&
      value.length >= 16 &&
      value.length <= MAX_CURSOR_BYTES &&
      /^[A-Za-z0-9_-]+$/.test(value))
  )
}

function validateRange(range) {
  if (!isPlainObject(range)) {
    throw new LspEngineError("invalid_request", "range must be an LSP range object")
  }
  for (const key of Object.keys(range)) {
    if (key !== "start" && key !== "end") {
      throw new LspEngineError("invalid_request", "the range has an unknown field")
    }
  }
  validatePosition(range.start)
  validatePosition(range.end)
}

/** One closed code-action diagnostic, exactly as the request schema declares it. */
function validateDiagnostic(diagnostic) {
  if (!isPlainObject(diagnostic)) {
    throw new LspEngineError("invalid_request", "each diagnostic must be an object")
  }
  for (const key of Object.keys(diagnostic)) {
    if (!DIAGNOSTIC_FIELDS.has(key)) {
      throw new LspEngineError("invalid_request", "a diagnostic has an unknown field")
    }
  }
  validateRange(diagnostic.range)
  if (
    typeof diagnostic.message !== "string" ||
    diagnostic.message.length > MAX_DIAGNOSTIC_MESSAGE_CHARS
  ) {
    throw new LspEngineError("invalid_request", "a diagnostic requires a bounded message")
  }
  if (
    diagnostic.severity !== undefined &&
    (!Number.isInteger(diagnostic.severity) || diagnostic.severity < 1 || diagnostic.severity > 4)
  ) {
    throw new LspEngineError("invalid_request", "a diagnostic severity must be an integer 1-4")
  }
  if (
    diagnostic.code !== undefined &&
    !(
      Number.isInteger(diagnostic.code) ||
      (typeof diagnostic.code === "string" && diagnostic.code.length <= MAX_DIAGNOSTIC_FIELD_CHARS)
    )
  ) {
    throw new LspEngineError(
      "invalid_request",
      "a diagnostic code must be a bounded string or an integer"
    )
  }
  if (
    diagnostic.source !== undefined &&
    (typeof diagnostic.source !== "string" || diagnostic.source.length > MAX_DIAGNOSTIC_FIELD_CHARS)
  ) {
    throw new LspEngineError("invalid_request", "a diagnostic source must be a bounded string")
  }
}

function validateFormatOptions(options) {
  if (!isPlainObject(options)) {
    throw new LspEngineError("invalid_request", "format options must be an object")
  }
  const allowed = new Set([
    "tabSize",
    "insertSpaces",
    "trimTrailingWhitespace",
    "insertFinalNewline",
    "trimFinalNewlines",
  ])
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) {
      throw new LspEngineError("invalid_request", "format options contain an unknown field")
    }
  }
  if (!Number.isInteger(options.tabSize) || options.tabSize < 0 || options.tabSize > 16) {
    throw new LspEngineError("invalid_request", "format options require a bounded tabSize")
  }
  if (typeof options.insertSpaces !== "boolean") {
    throw new LspEngineError("invalid_request", "format options require insertSpaces")
  }
  for (const key of ["trimTrailingWhitespace", "insertFinalNewline", "trimFinalNewlines"]) {
    if (options[key] !== undefined && typeof options[key] !== "boolean") {
      throw new LspEngineError("invalid_request", `${key} must be a boolean`)
    }
  }
}

function hasUnpairedSurrogate(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function validateNewName(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    Buffer.byteLength(value, "utf8") > 256 ||
    value.includes("\u0000") ||
    /[\r\n]/.test(value) ||
    hasUnpairedSurrogate(value)
  ) {
    throw new LspEngineError("invalid_request", "newName must be a bounded single-line string")
  }
  return value
}

function validateCodeActionId(value) {
  if (
    typeof value !== "string" ||
    value.length < 16 ||
    value.length > MAX_CODE_ACTION_ID_BYTES ||
    !/^[0-9a-f]+$/.test(value)
  ) {
    throw new LspEngineError("invalid_request", "codeActionId is invalid")
  }
  return value
}

function validateRequest(request) {
  if (!isPlainObject(request))
    throw new LspEngineError("invalid_request", "the request must be an object")
  const action = request.action
  if (typeof action !== "string" || !ACTION_SET.has(action)) {
    throw new LspEngineError("invalid_request", "the request action is not supported")
  }
  const keys = new Set(Object.keys(request))
  const requireKeys = (...allowed) => {
    for (const key of keys) {
      if (!allowed.includes(key)) {
        throw new LspEngineError("invalid_request", "the request has an unknown field")
      }
    }
  }
  switch (action) {
    case "diagnostics": {
      requireKeys("action", "file", "cursor")
      if (!isAbsoluteFile(request.file)) {
        throw new LspEngineError("invalid_request", "file must be an absolute native path")
      }
      if (!validateCursor(request.cursor)) {
        throw new LspEngineError("invalid_request", "the cursor is invalid")
      }
      return
    }
    case "definition":
    case "type_definition":
    case "implementation": {
      requireKeys("action", "file", "position", "cursor")
      if (!isAbsoluteFile(request.file)) {
        throw new LspEngineError("invalid_request", "file must be an absolute native path")
      }
      validatePosition(request.position)
      if (!validateCursor(request.cursor)) {
        throw new LspEngineError("invalid_request", "the cursor is invalid")
      }
      return
    }
    case "references": {
      requireKeys("action", "file", "position", "includeDeclaration", "cursor")
      if (!isAbsoluteFile(request.file)) {
        throw new LspEngineError("invalid_request", "file must be an absolute native path")
      }
      validatePosition(request.position)
      if (typeof request.includeDeclaration !== "boolean") {
        throw new LspEngineError("invalid_request", "includeDeclaration must be a boolean")
      }
      if (!validateCursor(request.cursor)) {
        throw new LspEngineError("invalid_request", "the cursor is invalid")
      }
      return
    }
    case "hover": {
      requireKeys("action", "file", "position")
      if (!isAbsoluteFile(request.file)) {
        throw new LspEngineError("invalid_request", "file must be an absolute native path")
      }
      validatePosition(request.position)
      return
    }
    case "symbols": {
      requireKeys("action", "file", "query", "cursor")
      const hasFile = request.file !== undefined
      const hasQuery = request.query !== undefined
      if (hasFile === hasQuery) {
        throw new LspEngineError("invalid_request", "symbols requires exactly one of file or query")
      }
      if (hasFile && !isAbsoluteFile(request.file)) {
        throw new LspEngineError("invalid_request", "file must be an absolute native path")
      }
      if (
        hasQuery &&
        (typeof request.query !== "string" ||
          request.query.length === 0 ||
          request.query.length > 256)
      ) {
        throw new LspEngineError("invalid_request", "query must be a bounded string")
      }
      if (!validateCursor(request.cursor)) {
        throw new LspEngineError("invalid_request", "the cursor is invalid")
      }
      return
    }
    case "status":
    case "capabilities":
    case "reload": {
      requireKeys("action", "server")
      if (
        request.server !== undefined &&
        (typeof request.server !== "string" || !SERVER_NAME.test(request.server))
      ) {
        throw new LspEngineError("invalid_request", "the server name is invalid")
      }
      return
    }
    case "format": {
      if (request.apply === true) {
        requireKeys("action", "apply", "applyToken")
        if (typeof request.applyToken !== "string" || !APPLY_TOKEN.test(request.applyToken)) {
          throw new LspEngineError("invalid_request", "applyToken is invalid")
        }
        return
      }
      requireKeys("action", "apply", "file", "options", "range")
      if (request.apply !== false) {
        throw new LspEngineError("invalid_request", "format requires apply:false or apply:true")
      }
      if (!isAbsoluteFile(request.file)) {
        throw new LspEngineError("invalid_request", "file must be an absolute native path")
      }
      validateFormatOptions(request.options)
      if (request.range !== undefined) validateRange(request.range)
      return
    }
    case "rename": {
      if (request.apply === true) {
        requireKeys("action", "apply", "applyToken")
        if (typeof request.applyToken !== "string" || !APPLY_TOKEN.test(request.applyToken)) {
          throw new LspEngineError("invalid_request", "applyToken is invalid")
        }
        return
      }
      requireKeys("action", "apply", "file", "position", "newName")
      if (request.apply !== false) {
        throw new LspEngineError("invalid_request", "rename requires apply:false or apply:true")
      }
      if (!isAbsoluteFile(request.file)) {
        throw new LspEngineError("invalid_request", "file must be an absolute native path")
      }
      validatePosition(request.position)
      validateNewName(request.newName)
      return
    }
    case "rename_file": {
      if (request.apply === true) {
        requireKeys("action", "apply", "applyToken")
        if (typeof request.applyToken !== "string" || !APPLY_TOKEN.test(request.applyToken)) {
          throw new LspEngineError("invalid_request", "applyToken is invalid")
        }
        return
      }
      requireKeys("action", "apply", "source", "destination")
      if (request.apply !== false) {
        throw new LspEngineError(
          "invalid_request",
          "rename_file requires apply:false or apply:true"
        )
      }
      if (!isAbsoluteFile(request.source) || !isAbsoluteFile(request.destination)) {
        throw new LspEngineError(
          "invalid_request",
          "source and destination must be absolute native paths"
        )
      }
      if (request.source === request.destination) {
        throw new LspEngineError("invalid_request", "source and destination must differ")
      }
      return
    }
    case "code_actions": {
      if (request.operation === "apply") {
        requireKeys("action", "operation", "applyToken")
        if (typeof request.applyToken !== "string" || !APPLY_TOKEN.test(request.applyToken)) {
          throw new LspEngineError("invalid_request", "applyToken is invalid")
        }
        return
      }
      if (request.operation === "list") {
        requireKeys("action", "operation", "file", "range", "diagnostics")
        if (!isAbsoluteFile(request.file)) {
          throw new LspEngineError("invalid_request", "file must be an absolute native path")
        }
        validateRange(request.range)
        if (request.diagnostics !== undefined && !Array.isArray(request.diagnostics)) {
          throw new LspEngineError("invalid_request", "diagnostics must be an array")
        }
        if (Array.isArray(request.diagnostics) && request.diagnostics.length > 100) {
          throw new LspEngineError("invalid_request", "too many diagnostics were supplied")
        }
        if (Array.isArray(request.diagnostics)) {
          for (const diagnostic of request.diagnostics) validateDiagnostic(diagnostic)
        }
        return
      }
      if (request.operation === "select") {
        requireKeys("action", "operation", "file", "range", "codeActionId")
        if (!isAbsoluteFile(request.file)) {
          throw new LspEngineError("invalid_request", "file must be an absolute native path")
        }
        validateRange(request.range)
        validateCodeActionId(request.codeActionId)
        return
      }
      throw new LspEngineError("invalid_request", "the code action operation is not supported")
    }
    case "recovery": {
      if (request.decision === "inspect") {
        requireKeys("action", "decision", "transactionId", "applyToken")
        const hasTransaction = request.transactionId !== undefined
        const hasToken = request.applyToken !== undefined
        if (hasTransaction === hasToken) {
          throw new LspEngineError(
            "invalid_request",
            "recovery inspect requires exactly one of transactionId or applyToken"
          )
        }
        if (
          hasTransaction &&
          (typeof request.transactionId !== "string" || !TRANSACTION_ID.test(request.transactionId))
        ) {
          throw new LspEngineError("invalid_request", "transactionId is invalid")
        }
        if (
          hasToken &&
          (typeof request.applyToken !== "string" || !APPLY_TOKEN.test(request.applyToken))
        ) {
          throw new LspEngineError("invalid_request", "applyToken is invalid")
        }
        return
      }
      if (request.decision === "accept" || request.decision === "rollback") {
        requireKeys("action", "decision", "transactionId")
        if (
          typeof request.transactionId !== "string" ||
          !TRANSACTION_ID.test(request.transactionId)
        ) {
          throw new LspEngineError("invalid_request", "transactionId is invalid")
        }
        return
      }
      throw new LspEngineError("invalid_request", "the recovery decision is not supported")
    }
    default:
      throw new LspEngineError("invalid_request", "the request action is not supported")
  }
}

function isPlainEngineError(error) {
  return error instanceof LspEngineError
}

function mapError(error) {
  if (isPlainEngineError(error)) return error
  if (error instanceof LspPathError) {
    switch (error.code) {
      case LSP_PATH_ERROR_CODES.UNAUTHORIZED:
        return new LspEngineError("unauthorized", "the path is outside every authorized root")
      case LSP_PATH_ERROR_CODES.NOT_FOUND:
        return new LspEngineError("not_found", "the file does not exist")
      case LSP_PATH_ERROR_CODES.TOO_LARGE:
        return new LspEngineError(
          "document_too_large",
          "the document exceeds the configured bound",
          {
            details: { limit: error.limit, observed: error.observed },
          }
        )
      case LSP_PATH_ERROR_CODES.UNSUPPORTED:
      default:
        return new LspEngineError(
          "unsupported",
          "this platform cannot provide a secure file read",
          {
            details: { reason: boundedString(String(error.reason ?? "secure-file-read"), 256) },
          }
        )
    }
  }
  if (error?.code === "ERR_LSP_DOCUMENT_TOO_LARGE") {
    return new LspEngineError("document_too_large", "the document exceeds the configured bound", {
      details: { limit: error.limit, observed: error.observed },
    })
  }
  if (error?.code === "ERR_LSP_DOCUMENT_INVALID") {
    return new LspEngineError("document_invalid", "the document is not valid UTF-8")
  }
  if (error?.code === "ERR_LSP_POSITION") {
    return positionError("the position is outside the document")
  }
  if (error?.code === "cancelled") {
    return new LspEngineError("cancelled", "the request was cancelled", { retryable: true })
  }
  if (error?.code === "timeout") {
    return new LspEngineError("timeout", "the language server did not answer in time", {
      retryable: true,
    })
  }
  if (error?.code === "busy") {
    return new LspEngineError("busy", "the language server queue is full", { retryable: true })
  }
  if (error?.code === "stale_document") {
    return new LspEngineError(
      "stale_document",
      "the document changed while the language server was answering",
      { retryable: true }
    )
  }
  if (error?.code === "frame_too_large" || error?.code === PROTOCOL_ERROR_CODES.FRAME_TOO_LARGE) {
    return new LspEngineError(
      "frame_too_large",
      "the language server frame exceeded the configured bound",
      {
        retryable: true,
      }
    )
  }
  if (error?.code === "unsupported") {
    return new LspEngineError("unsupported", "the language server does not support this request")
  }
  if (error?.code === "server_error") {
    return new LspEngineError(
      "server_error",
      typeof error.message === "string" ? error.message : "the language server request failed",
      { retryable: true }
    )
  }
  if (error instanceof LspEditError) {
    return new LspEngineError(error.code, error.message, {
      retryable: error.retryable === true,
      details: error.details,
    })
  }
  if (error instanceof SecureMutationError) {
    return new LspEngineError(
      "unsupported",
      "this host cannot prove a secure file mutation capability",
      { details: { reason: error.reason ?? "secure-mutation-capability" } }
    )
  }
  if (error instanceof LspTransactionError) {
    const code = (() => {
      switch (error.code) {
        case LSP_TRANSACTION_ERROR_CODES.BUSY:
          return "busy"
        case LSP_TRANSACTION_ERROR_CODES.NOT_FOUND:
          return "not_found"
        case LSP_TRANSACTION_ERROR_CODES.CAPACITY:
          return "capacity"
        case LSP_TRANSACTION_ERROR_CODES.UNSUPPORTED:
          return "unsupported"
        case LSP_TRANSACTION_ERROR_CODES.UNAUTHORIZED:
          return "unauthorized"
        case LSP_TRANSACTION_ERROR_CODES.ALREADY_CONSUMED:
          return "already_consumed"
        case LSP_TRANSACTION_ERROR_CODES.RECOVERY_REQUIRED:
          return "recovery_required"
        case LSP_TRANSACTION_ERROR_CODES.ROLLBACK_FAILED:
          return "rollback_failed"
        case LSP_TRANSACTION_ERROR_CODES.CONFLICT:
          return "conflict"
        case LSP_TRANSACTION_ERROR_CODES.INVALID:
          return "invalid_request"
        case LSP_TRANSACTION_ERROR_CODES.CORRUPT:
        default:
          return "server_error"
      }
    })()
    return new LspEngineError(code, error.message, {
      retryable: error.retryable === true,
      details: error.details,
    })
  }
  return new LspEngineError("server_error", "the language server request failed", {
    retryable: true,
  })
}

function failure(action, error) {
  const mapped = mapError(error)
  const payload = {
    schemaVersion: 1,
    action: ACTION_SET.has(action) ? action : "diagnostics",
    ok: false,
    error: {
      code: mapped.code,
      message: boundedString(mapped.message, LSP_LIMITS.messageBytes),
      retryable: mapped.retryable === true,
    },
  }
  if (mapped.details !== undefined) {
    const details = {}
    if (typeof mapped.details.reason === "string") {
      details.reason = boundedString(mapped.details.reason, 256)
    }
    if (typeof mapped.details.server === "string" && SERVER_NAME.test(mapped.details.server)) {
      details.server = mapped.details.server
    }
    if (Number.isInteger(mapped.details.limit)) details.limit = mapped.details.limit
    if (Number.isInteger(mapped.details.observed)) details.observed = mapped.details.observed
    if (
      typeof mapped.details.transactionId === "string" &&
      /^[0-9a-f]{1,64}$/.test(mapped.details.transactionId)
    ) {
      details.transactionId = mapped.details.transactionId
    }
    if (typeof mapped.details.phase === "string" && mapped.details.phase.length <= 32) {
      details.phase = boundedString(mapped.details.phase, 32)
    }
    if (Array.isArray(mapped.details.resyncRequired)) {
      details.resyncRequired = mapped.details.resyncRequired
        .filter((entry) => typeof entry === "string" && SERVER_NAME.test(entry))
        .slice(0, 64)
    }
    if (Object.keys(details).length > 0) payload.error.details = details
  }
  return payload
}

/**
 * Build the shared failure DTO for a host-local refusal that never reached the
 * engine (missing host authority, no resolved server, an unproven host
 * binding). Hosts must not hand-assemble this shape: the closed result union is
 * the single contract, so it is built here.
 */
export function lspFailurePayload(action, code, message, details) {
  return failure(action, new LspEngineError(code, message, { retryable: false, details }))
}

function cancelledError() {
  return new LspEngineError("cancelled", "the request was cancelled", { retryable: true })
}

function busyError(limit) {
  return new LspEngineError("busy", "the language server queue is full", {
    retryable: true,
    details: { limit },
  })
}

function timeoutError() {
  return new LspEngineError("timeout", "the language server did not answer in time", {
    retryable: true,
  })
}

function capacityError(details) {
  return new LspEngineError("capacity", "the LSP cursor capacity is exhausted", {
    retryable: true,
    details,
  })
}

function frameSize(message) {
  return Buffer.byteLength(JSON.stringify(message), "utf8")
}

export function createLspEngine({
  root,
  servers,
  env = {},
  limits: limitOverrides = {},
  evidence = {},
  config = {},
  clock = Date.now,
  createClient: createClientOverride,
  host = evidence?.host ?? "core",
  transactionFault,
} = {}) {
  if (typeof root !== "string" || !path.isAbsolute(root)) {
    throw new TypeError("an LSP engine requires an absolute root")
  }
  const canonicalRoot = path.resolve(root)
  const normalized = normalizeServers(servers)
  if (normalized.length === 0) {
    throw new LspUnavailableError("no LSP server is configured or reliably detected")
  }
  const limits = Object.freeze({ ...LSP_LIMITS, ...limitOverrides })
  const readRoots = Array.isArray(evidence.readRoots)
    ? evidence.readRoots.filter((entry) => typeof entry === "string" && path.isAbsolute(entry))
    : []
  const deduplicate = config.deduplicateDiagnostics !== false
  const createClient = createClientOverride ?? createProtocolClient
  const configGeneration = sha256Hex(
    stableStringify({
      servers: normalized.map((entry) => ({
        name: entry.name,
        command: entry.command,
        args: entry.args,
        documentSelector: entry.documentSelector,
        initializationOptions: entry.initializationOptions,
        env: entry.env,
      })),
      deduplicateDiagnostics: deduplicate,
    })
  )
  const bootId = randomBytes(16).toString("hex")
  const rootUri = pathToFileUri(canonicalRoot)

  const states = new Map()
  for (const descriptor of normalized) {
    states.set(descriptor.name, {
      name: descriptor.name,
      descriptor,
      state: "not-started",
      generation: 0,
      reservedGeneration: undefined,
      client: null,
      startPromise: null,
      capabilities: normalizeCapabilities({}),
      sync: normalizeSyncInfo({}),
      rawCapabilities: {},
      serverInfo: null,
      lastError: null,
      documents: new Map(),
      diagnostics: new Map(),
      published: new Map(),
      publishSeq: 0,
      pushWaiters: new Map(),
      docLocks: new Map(),
      lifecycleAbort: new AbortController(),
      active: 0,
      queue: [],
      idleTimer: null,
      lastUsed: clock(),
    })
  }

  const cursors = new Map()
  const cursorTombstones = new Map()
  const codeActionBindings = new Map()
  const suppressionTokens = new Map()
  let disposed = false
  let disposal

  function touch(state) {
    state.lastUsed = clock()
    if (state.idleTimer) clearTimeout(state.idleTimer)
    if (limits.idleMs > 0) {
      state.idleTimer = setTimeout(() => {
        void stopServer(state)
      }, limits.idleMs)
      state.idleTimer.unref?.()
    }
  }

  async function stopServer(state) {
    if (state.idleTimer) {
      clearTimeout(state.idleTimer)
      state.idleTimer = null
    }
    // Abort a pending initialize so disposal/reload cannot wait out the full
    // initialization budget for a server that is being torn down.
    state.lifecycleAbort.abort()
    for (const waiters of state.pushWaiters.values()) {
      for (const waiter of [...waiters]) waiter.resolve(undefined)
    }
    state.pushWaiters.clear()
    if (state.startPromise) {
      try {
        await state.startPromise
      } catch {
        // A failed or aborted initialization is already recorded.
      }
    }
    invalidateCursorsFor(state.name)
    const client = state.client
    state.client = null
    state.state = "stopped"
    state.documents.clear()
    state.diagnostics.clear()
    state.published.clear()
    state.publishSeq = 0
    if (client) {
      try {
        await client.shutdown()
      } catch {
        // Shutdown is best effort; the descriptor and signals are already closed.
      }
    }
  }

  function onPublish(state, params) {
    if (!isPlainObject(params) || typeof params.uri !== "string") return
    const filePath = fileUriToPath(params.uri)
    if (!filePath) return
    const key = documentKey(filePath)
    state.publishSeq += 1
    const entry = {
      version: Number.isInteger(params.version) ? params.version : null,
      diagnostics: Array.isArray(params.diagnostics) ? params.diagnostics : [],
      seq: state.publishSeq,
    }
    state.published.set(key, entry)
    const waiters = state.pushWaiters.get(key)
    if (!waiters) return
    state.pushWaiters.delete(key)
    for (const waiter of waiters) {
      if (waiter.timer) clearTimeout(waiter.timer)
      if (waiter.signal) waiter.signal.removeEventListener("abort", waiter.onAbort)
      waiter.resolve(entry)
    }
  }

  function waitForPush(state, key, seqBefore, signal) {
    const latest = state.published.get(key)
    if (latest && latest.seq > seqBefore) return Promise.resolve(latest)
    return new Promise((resolve, reject) => {
      const waiters = state.pushWaiters.get(key) ?? new Set()
      state.pushWaiters.set(key, waiters)
      const waiter = {
        resolve,
        reject,
        timer: null,
        signal,
        onAbort: null,
      }
      waiter.onAbort = () => {
        waiters.delete(waiter)
        if (waiter.timer) clearTimeout(waiter.timer)
        reject(cancelledError())
      }
      if (signal) {
        if (signal.aborted) {
          waiter.onAbort()
          return
        }
        signal.addEventListener("abort", waiter.onAbort, { once: true })
      }
      waiter.timer = setTimeout(() => {
        waiters.delete(waiter)
        if (signal) signal.removeEventListener("abort", waiter.onAbort)
        resolve(undefined)
      }, limits.pushTimeoutMs)
      waiter.timer.unref?.()
      waiters.add(waiter)
      if (waiters.size === 0) state.pushWaiters.delete(key)
    })
  }

  async function ensureStarted(state, signal) {
    if (state.state === "running" && state.client) return state.client
    if (state.state === "starting" && state.startPromise) return state.startPromise
    if (state.lifecycleAbort.signal.aborted) state.lifecycleAbort = new AbortController()
    state.state = "starting"
    state.generation = state.reservedGeneration ?? state.generation + 1
    state.reservedGeneration = undefined
    const startSignal = signal
      ? AbortSignal.any([signal, state.lifecycleAbort.signal])
      : state.lifecycleAbort.signal
    state.startPromise = (async () => {
      let client
      try {
        const base = env && isPlainObject(env.base) ? env.base : process.env
        const allow = Array.isArray(env?.allow) ? env.allow : []
        const childEnv = buildRestrictedEnv({
          base,
          allow,
          project: state.descriptor.env,
          approvedNames: Object.keys(state.descriptor.env),
          trust: "trusted",
        }).env
        client = await createClient({
          command: state.descriptor.command,
          args: state.descriptor.args,
          cwd: canonicalRoot,
          env: childEnv,
          limits,
          rootUri,
          workspaceName: path.basename(canonicalRoot) || "workspace",
          initializationOptions: state.descriptor.initializationOptions,
          onNotification: (method, params) => {
            if (method === "textDocument/publishDiagnostics") onPublish(state, params)
          },
        })
        state.client = client
        const result = await client.initialize({
          timeoutMs: limits.initializeTimeoutMs,
          signal: startSignal,
        })
        state.rawCapabilities = isPlainObject(result.capabilities) ? result.capabilities : {}
        state.capabilities = normalizeCapabilities(state.rawCapabilities)
        const willRename = state.rawCapabilities.workspace?.fileOperations?.willRename
        state.willRenameFilters =
          isPlainObject(willRename) && Array.isArray(willRename.filters)
            ? willRename.filters.map((filter) => ({ ...filter }))
            : undefined
        state.sync = normalizeSyncInfo(state.rawCapabilities)
        state.serverInfo = normalizeServerInfo(result.serverInfo)
        state.state = "running"
        state.lastError = null
        touch(state)
        return client
      } catch (error) {
        const mapped = mapError(error)
        state.client = null
        state.lastError = sanitizeServerError(mapped)
        state.state = startSignal?.aborted ? "stopped" : "failed"
        if (client) await client.shutdown().catch(() => {})
        throw mapped
      } finally {
        // Always clear the in-flight promise, including a client-creation
        // rejection that happened before any protocol call.
        state.startPromise = null
      }
    })()
    return state.startPromise
  }

  function release(state) {
    state.active -= 1
    const next = state.queue.shift()
    if (!next) return
    if (next.timer) clearTimeout(next.timer)
    if (next.signal) next.signal.removeEventListener("abort", next.onAbort)
    state.active += 1
    next.resolve()
  }

  function acquire(state, signal) {
    if (signal?.aborted) return Promise.reject(cancelledError())
    if (state.active < limits.concurrency) {
      state.active += 1
      return Promise.resolve()
    }
    if (state.queue.length >= limits.pendingRequests) {
      return Promise.reject(busyError(limits.pendingRequests))
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, timer: null, onAbort: null }
      waiter.onAbort = () => {
        const index = state.queue.indexOf(waiter)
        if (index >= 0) state.queue.splice(index, 1)
        if (waiter.timer) clearTimeout(waiter.timer)
        reject(cancelledError())
      }
      if (signal) signal.addEventListener("abort", waiter.onAbort, { once: true })
      waiter.timer = setTimeout(() => {
        const index = state.queue.indexOf(waiter)
        if (index >= 0) state.queue.splice(index, 1)
        if (signal) signal.removeEventListener("abort", waiter.onAbort)
        reject(timeoutError())
      }, limits.requestTimeoutMs)
      waiter.timer.unref?.()
      state.queue.push(waiter)
    })
  }

  async function withServerSlot(state, signal, fn) {
    await acquire(state, signal)
    let released = false
    try {
      return await fn()
    } finally {
      if (!released) {
        released = true
        release(state)
        touch(state)
      }
    }
  }

  function withDocumentLock(state, key, fn) {
    const previous = state.docLocks.get(key) ?? Promise.resolve()
    const run = previous.then(fn, fn)
    state.docLocks.set(
      key,
      run.then(
        () => {},
        () => {}
      )
    )
    return run
  }

  async function syncDocument(state, client, filePath, snapshot, signal) {
    const key = documentKey(filePath)
    const existing = state.documents.get(key)
    if (existing && existing.open && existing.contentHash === snapshot.contentHash) {
      // The disk hash is unchanged; a full-sync didChange would needlessly
      // invalidate a pull resultId, so only the settlement check still runs.
      return existing
    }
    if (existing?.open && state.sync.changeKind === "none") {
      throw new LspEngineError(
        "unsupported",
        "the language server does not accept document content changes"
      )
    }
    if (!state.sync.openClose) {
      throw new LspEngineError(
        "unsupported",
        "the language server does not accept document open notifications"
      )
    }
    const version = (existing?.version ?? 0) + 1
    const uri = pathToFileUri(filePath)
    const languageId = guessLanguage(filePath) ?? "plaintext"
    const notification = existing?.open
      ? {
          jsonrpc: "2.0",
          method: "textDocument/didChange",
          params: {
            textDocument: { uri, version },
            contentChanges: [{ text: snapshot.text }],
          },
        }
      : {
          jsonrpc: "2.0",
          method: "textDocument/didOpen",
          params: {
            textDocument: { uri, languageId, version, text: snapshot.text },
          },
        }
    if (frameSize(notification) > limits.syncFrameBytes) {
      throw new LspEngineError(
        "document_too_large",
        "the document synchronization frame exceeds the configured bound",
        { details: { limit: limits.syncFrameBytes } }
      )
    }
    if (signal?.aborted) throw cancelledError()
    if (existing?.open) client.notify("textDocument/didChange", notification.params)
    else client.notify("textDocument/didOpen", notification.params)
    const document = { open: true, version, contentHash: snapshot.contentHash }
    state.documents.set(key, document)
    return document
  }

  function settle(read, invocation) {
    try {
      // Reauthorize and reopen the original model-requested path. Comparing the
      // still-readable old realpath would miss a final-component or ancestor
      // symlink that was repointed after the initial read.
      const current = readAuthorizedFile(read.path, invocation, {
        readRoots,
        maxBytes: limits.documentBytes,
      })
      return {
        same:
          current.contentHash === read.contentHash && sameIdentity(current.identity, read.identity),
        read: current,
      }
    } catch {
      return { same: false, read: null }
    }
  }

  function readSnapshot(filePath, invocation) {
    if (!isSecureFileReadSupported()) {
      throw new LspEngineError("unsupported", "this platform cannot provide a secure file read", {
        details: { reason: "secure-file-read" },
      })
    }
    const read = readAuthorizedFile(filePath, invocation, {
      readRoots,
      maxBytes: limits.documentBytes,
    })
    const snapshot = decodeDocument(read.bytes, { maxBytes: limits.documentBytes })
    return { ...read, snapshot, key: documentKey(filePath) }
  }

  function selectServers(request) {
    if (request.server !== undefined) {
      const state = states.get(request.server)
      if (!state) {
        throw new LspEngineError("not_found", "the requested LSP server is not configured", {
          details: { server: request.server },
        })
      }
      return [state]
    }
    return [...states.values()]
  }

  function selectingServers(filePath) {
    const language = guessLanguage(filePath)
    return [...states.values()].filter((state) =>
      state.descriptor.documentSelector.some((filter) =>
        matchesDocumentSelector(filePath, filter, { language })
      )
    )
  }

  function supportFilter(state, capability) {
    return state.capabilities[capability] === true
  }

  function authorizedUri(invocation) {
    return (uri) => {
      const filePath = fileUriToPath(uri)
      if (!filePath) return false
      return isAuthorizedServerPath(filePath, invocation, { readRoots })
    }
  }

  function documentOpenAvailable(state) {
    return state.sync.openClose === true
  }

  async function runFileRequest({
    state,
    read,
    snapshot,
    invocation,
    signal,
    method,
    capability,
    paramsFor,
  }) {
    return withServerSlot(state, signal, async () => {
      const client = await ensureStarted(state, signal)
      if (capability !== undefined && !supportFilter(state, capability)) {
        return { skipped: true, server: state.name }
      }
      const generation = state.generation
      return withDocumentLock(state, read.key, async () => {
        if (signal?.aborted) throw cancelledError()
        if (documentOpenAvailable(state)) {
          await syncDocument(state, client, read.path, snapshot, signal)
        }
        const response = await client.request(method, paramsFor(), {
          signal,
          timeoutMs: limits.requestTimeoutMs,
        })
        const settlement = settle(read, invocation)
        if (!settlement.same || state.generation !== generation) {
          throw new LspEngineError(
            "stale_document",
            "the document or server generation changed while the language server was answering",
            { retryable: true }
          )
        }
        return { response, generation, server: state.name }
      })
    })
  }

  async function locationAction(request, invocation, signal, method, capability) {
    const read = readSnapshot(request.file, invocation)
    if (request.position !== undefined) {
      positionToOffset(read.snapshot, request.position)
    }
    const uri = pathToFileUri(read.path)
    const targets = selectingServers(read.path)
    const results = []
    for (const state of targets) {
      const result = await runFileRequest({
        state,
        read,
        snapshot: read.snapshot,
        invocation,
        signal,
        method,
        capability,
        paramsFor: () =>
          request.action === "references"
            ? {
                textDocument: { uri },
                position: request.position,
                context: { includeDeclaration: request.includeDeclaration },
              }
            : { textDocument: { uri }, position: request.position },
      })
      if (result.skipped) continue
      const normalized = normalizeLocations(result.response, {
        authorize: authorizedUri(invocation),
        maxItems: limits.pageItems * (limits.maxCursorPages + 1),
      })
      results.push({
        server: result.server,
        generation: result.generation,
        locations: normalized.locations,
        filtered: normalized.filtered,
        truncated: normalized.truncated,
      })
    }
    return paginateResults(results, {
      field: "locations",
      contentHash: read.snapshot.contentHash,
      documentKeyValue: read.key,
      request,
      invocation,
      action: request.action,
    })
  }

  async function hoverAction(request, invocation, signal) {
    const read = readSnapshot(request.file, invocation)
    positionToOffset(read.snapshot, request.position)
    const uri = pathToFileUri(read.path)
    const targets = selectingServers(read.path)
    const results = []
    let truncated = false
    for (const state of targets) {
      const result = await runFileRequest({
        state,
        read,
        snapshot: read.snapshot,
        invocation,
        signal,
        method: "textDocument/hover",
        capability: "hover",
        paramsFor: () => ({ textDocument: { uri }, position: request.position }),
      })
      if (result.skipped) continue
      const rawValue = hoverSourceValue(result.response)
      const hover = normalizeHover(result.response, { maxBytes: limits.hoverBytes })
      if (hover && rawValue !== undefined) {
        truncated = truncated || Buffer.byteLength(rawValue, "utf8") > limits.hoverBytes
      }
      results.push({
        server: result.server,
        generation: result.generation,
        hover,
      })
    }
    return { serverResults: results, truncated }
  }

  function hoverSourceValue(response) {
    if (!isPlainObject(response)) return undefined
    if (typeof response.contents === "string") return response.contents
    if (Array.isArray(response.contents)) {
      return response.contents.map(markedStringToMarkdown).join("\n\n")
    }
    if (isPlainObject(response.contents) && typeof response.contents.value === "string") {
      return response.contents.value
    }
    return undefined
  }

  async function symbolsAction(request, invocation, signal) {
    if (request.query !== undefined) {
      const results = []
      for (const state of [...states.values()]) {
        const result = await withServerSlot(state, signal, async () => {
          const client = await ensureStarted(state, signal)
          if (!supportFilter(state, "workspaceSymbol")) return { skipped: true }
          const response = await client.request(
            "workspace/symbol",
            { query: request.query },
            { signal, timeoutMs: limits.requestTimeoutMs }
          )
          return { response, generation: state.generation, server: state.name }
        })
        if (result.skipped) continue
        const normalized = normalizeSymbols(result.response, {
          authorize: authorizedUri(invocation),
          maxItems: limits.pageItems * (limits.maxCursorPages + 1),
        })
        results.push({
          server: result.server,
          generation: result.generation,
          symbols: normalized.symbols,
          filtered: normalized.filtered,
          truncated: normalized.truncated,
        })
      }
      return paginateResults(results, {
        field: "symbols",
        contentHash: null,
        documentKeyValue: null,
        request,
        invocation,
        action: request.action,
      })
    }

    const read = readSnapshot(request.file, invocation)
    const uri = pathToFileUri(read.path)
    const results = []
    for (const state of selectingServers(read.path)) {
      const result = await runFileRequest({
        state,
        read,
        snapshot: read.snapshot,
        invocation,
        signal,
        method: "textDocument/documentSymbol",
        capability: "documentSymbol",
        paramsFor: () => ({ textDocument: { uri } }),
      })
      if (result.skipped) continue
      const normalized = normalizeSymbols(result.response, {
        authorize: authorizedUri(invocation),
        maxItems: limits.pageItems * (limits.maxCursorPages + 1),
      })
      results.push({
        server: result.server,
        generation: result.generation,
        symbols: normalized.symbols,
        filtered: normalized.filtered,
        truncated: normalized.truncated,
      })
    }
    return paginateResults(results, {
      field: "symbols",
      contentHash: read.snapshot.contentHash,
      documentKeyValue: read.key,
      request,
      invocation,
      action: request.action,
    })
  }

  async function diagnosticsAction(request, invocation, signal) {
    const read = readSnapshot(request.file, invocation)
    const uri = pathToFileUri(read.path)
    const targets = selectingServers(read.path)
    const results = []
    for (const state of targets) {
      let source = "push"
      try {
        const result = await withServerSlot(state, signal, async () => {
          const client = await ensureStarted(state, signal)
          const generation = state.generation
          source = state.capabilities.diagnosticsPull ? "pull" : "push"
          return withDocumentLock(state, read.key, async () => {
            if (signal?.aborted) throw cancelledError()
            if (source === "pull") {
              const previous = state.diagnostics.get(read.key)
              const canReuse =
                previous &&
                previous.generation === state.generation &&
                previous.contentHash === read.snapshot.contentHash
              const document = documentOpenAvailable(state)
                ? await syncDocument(state, client, read.path, read.snapshot, signal)
                : state.documents.get(read.key)
              const params = {
                textDocument: { uri },
                ...(canReuse ? { previousResultId: previous.resultId } : {}),
              }
              const response = await client.request("textDocument/diagnostic", params, {
                signal,
                timeoutMs: limits.requestTimeoutMs,
              })
              const settlement = settle(read, invocation)
              const sameGeneration = state.generation === generation
              const version = document?.version ?? null
              if (response?.kind === "unchanged") {
                const reused =
                  previous &&
                  previous.generation === state.generation &&
                  previous.resultId === response.resultId &&
                  previous.contentHash === read.snapshot.contentHash
                const status =
                  !reused || !sameGeneration ? "unknown" : settlement.same ? "fresh" : "stale"
                if (status !== "fresh") state.diagnostics.delete(read.key)
                return {
                  server: state.name,
                  generation,
                  status,
                  source,
                  contentHash: read.snapshot.contentHash,
                  requestedVersion: version,
                  observedVersion: version,
                  resultId: typeof response.resultId === "string" ? response.resultId : null,
                  diagnostics: reused ? previous.diagnostics : [],
                  truncated: reused ? previous.truncated === true : false,
                }
              }
              if (response?.kind !== "full") {
                state.diagnostics.delete(read.key)
                return {
                  server: state.name,
                  generation,
                  status: "unknown",
                  source,
                  contentHash: read.snapshot.contentHash,
                  requestedVersion: version,
                  observedVersion: version,
                  resultId: null,
                  diagnostics: [],
                  truncated: false,
                }
              }
              const normalized = normalizeDiagnostics(response.items, {
                maxItems: limits.pageItems,
              })
              const status = settlement.same && sameGeneration ? "fresh" : "stale"
              const resultId = typeof response.resultId === "string" ? response.resultId : null
              if (status === "fresh" && resultId !== null) {
                state.diagnostics.set(read.key, {
                  generation,
                  contentHash: read.snapshot.contentHash,
                  resultId,
                  diagnostics: normalized.diagnostics,
                  truncated: normalized.truncated,
                })
              } else {
                state.diagnostics.delete(read.key)
              }
              return {
                server: state.name,
                generation,
                status,
                source,
                contentHash: read.snapshot.contentHash,
                requestedVersion: version,
                observedVersion: version,
                resultId,
                diagnostics: normalized.diagnostics,
                truncated: normalized.truncated,
              }
            }

            const seqBefore = state.publishSeq
            const document = documentOpenAvailable(state)
              ? await syncDocument(state, client, read.path, read.snapshot, signal)
              : state.documents.get(read.key)
            const publish = await waitForPush(state, read.key, seqBefore, signal)
            const settlement = settle(read, invocation)
            const normalized = normalizeDiagnostics(publish?.diagnostics ?? [], {
              maxItems: limits.pageItems,
            })
            let status
            if (!publish) status = "unknown"
            else if (!settlement.same || state.generation !== generation) status = "stale"
            else if (publish.version === null) status = "unknown"
            else if (publish.version === (document?.version ?? null)) status = "fresh"
            else status = "stale"
            return {
              server: state.name,
              generation,
              status,
              source,
              contentHash: read.snapshot.contentHash,
              requestedVersion: document?.version ?? null,
              observedVersion: publish?.version ?? null,
              resultId: null,
              diagnostics: normalized.diagnostics,
              truncated: normalized.truncated,
              ...(publish
                ? {}
                : {
                    error: {
                      code: "push_timeout",
                      message: "the language server did not publish diagnostics in time",
                      retryable: true,
                    },
                  }),
            }
          })
        })
        results.push(result)
      } catch (error) {
        if (signal?.aborted) throw cancelledError()
        const mapped = mapError(error)
        results.push({
          server: state.name,
          generation: state.generation,
          status: "failed",
          source,
          contentHash: read.snapshot.contentHash,
          requestedVersion: null,
          observedVersion: null,
          resultId: null,
          diagnostics: [],
          truncated: false,
          error: sanitizeServerError(mapped),
        })
      }
    }
    if (deduplicate) dedupeDiagnostics(results)
    return paginateResults(results, {
      field: "diagnostics",
      contentHash: read.snapshot.contentHash,
      documentKeyValue: read.key,
      request,
      invocation,
      action: request.action,
    })
  }

  async function statusAction(request) {
    const results = selectServers(request).map((state) => ({
      server: state.name,
      state: state.state,
      generation: state.generation,
      executable: path.basename(state.descriptor.command).slice(0, 256),
      kind: ["detected", "user", "project"].includes(state.descriptor.kind)
        ? state.descriptor.kind
        : "user",
      serverInfo: state.serverInfo,
      documents: state.documents.size,
      lastError: state.lastError,
    }))
    return { serverResults: results, truncated: false }
  }

  async function capabilitiesAction(request, signal) {
    const results = []
    for (const state of selectServers(request)) {
      try {
        await ensureStarted(state, signal)
      } catch (error) {
        throw mapError(error)
      }
      results.push({
        server: state.name,
        generation: state.generation,
        serverInfo: state.serverInfo,
        capabilities: state.capabilities,
      })
    }
    return { serverResults: results, truncated: false }
  }

  async function reloadAction(request) {
    const results = []
    for (const state of selectServers(request)) {
      const oldGeneration = state.generation
      await stopServer(state)
      state.reservedGeneration = oldGeneration + 1
      state.lastError = null
      results.push({
        server: state.name,
        oldGeneration,
        newGeneration: state.reservedGeneration,
        state: "stopped",
      })
    }
    return { serverResults: results, truncated: false }
  }

  async function startStates(targets, signal) {
    for (const state of targets) {
      try {
        await withServerSlot(state, signal, () => ensureStarted(state, signal))
      } catch {
        // A server that cannot start is reported by its own capability branch.
      }
    }
    return targets
  }

  function serverGenerationMap(targets) {
    const map = {}
    for (const state of targets) map[state.name] = state.generation
    return map
  }

  function publicTextEdits(textEdits) {
    return textEdits.map((edit) => ({ range: edit.range, newText: edit.newText }))
  }

  function assertPreviewGenerations(record) {
    if (record.configGeneration !== configGeneration) {
      throw new LspEngineError(
        "stale_document",
        "the LSP configuration changed after the preview was issued",
        { retryable: true }
      )
    }
    for (const [name, generation] of Object.entries(record.serverGeneration ?? {})) {
      const state = states.get(name)
      if (!state || state.generation !== generation) {
        throw new LspEngineError(
          "stale_document",
          "the language server generation changed after the preview was issued",
          { retryable: true }
        )
      }
    }
  }

  function applyTransactionOutcome(outcome) {
    return {
      serverResults: [],
      truncated: false,
      transaction: outcome.transaction,
      alreadyConsumed: outcome.alreadyConsumed === true,
      ...(outcome.aborted === true ? { aborted: true } : {}),
    }
  }

  function readEditDocuments(serverEdit, invocation) {
    const flat = flattenWorkspaceEdit(serverEdit)
    const documents = []
    const seenPaths = new Set()
    for (const document of flat) {
      const filePath = fileUriToPath(document.uri)
      if (!filePath) {
        throw new LspEngineError(
          "unauthorized",
          "the server returned a workspace edit for an unsupported URI"
        )
      }
      if (!isAuthorizedServerPath(filePath, invocation, { readRoots })) {
        throw new LspEngineError(
          "unauthorized",
          "the server returned a workspace edit outside every authorized root"
        )
      }
      if (seenPaths.has(path.resolve(filePath))) {
        throw new LspEngineError(
          "invalid_request",
          "the server returned duplicate edits for the same document"
        )
      }
      seenPaths.add(path.resolve(filePath))
      const read = readSnapshot(filePath, invocation)
      let afterText
      try {
        afterText = applyTextEditsToText(read.snapshot, document.edits)
      } catch (error) {
        throw new LspEngineError(
          "invalid_request",
          error instanceof LspEditError ? error.message : "the server returned an invalid edit"
        )
      }
      documents.push({
        path: read.path,
        identity: read.identity,
        mode: read.mode,
        contentHash: read.snapshot.contentHash,
        edits: publicTextEdits(document.edits),
        afterText,
      })
    }
    return documents
  }

  function workspaceEditDigit(edit) {
    return sha256Hex(stableStringify(edit ?? null))
  }

  function codeActionId({ server, generation, range, diagnostics, action }) {
    return sha256Hex(
      stableStringify({
        server,
        generation,
        range,
        diagnostics: diagnostics.map((diagnostic) => ({
          range: diagnostic.range,
          severity: diagnostic.severity ?? null,
          code: diagnostic.code ?? null,
          source: diagnostic.source ?? null,
          message: diagnostic.message ?? "",
        })),
        action: {
          title: action?.title ?? "",
          kind: action?.kind ?? null,
          isPreferred: action?.isPreferred === true,
          edit: action?.edit ?? null,
          command: action?.command ?? null,
          disabled: action?.disabled ?? null,
        },
      })
    )
  }

  function sanitizeCommand(command) {
    if (!isPlainObject(command) || typeof command.command !== "string") return undefined
    const output = {
      title: boundedString(typeof command.title === "string" ? command.title : "", 256),
      command: boundedString(command.command, 256),
    }
    if (Array.isArray(command.arguments) && command.arguments.length <= 32) {
      let encoded
      try {
        encoded = JSON.stringify(command.arguments)
      } catch {
        encoded = undefined
      }
      if (encoded !== undefined && Buffer.byteLength(encoded, "utf8") <= 4096) {
        output.arguments = JSON.parse(encoded)
      }
    }
    return output
  }

  function publicCodeAction(action, identity) {
    const hasEdit = isPlainObject(action?.edit)
    const command = sanitizeCommand(action?.command)
    const hasCommand = command !== undefined
    return {
      codeActionId: identity,
      title: boundedString(typeof action?.title === "string" ? action.title : "", 256),
      ...(typeof action?.kind === "string" ? { kind: boundedString(action.kind, 128) } : {}),
      ...(action?.isPreferred === true ? { isPreferred: true } : {}),
      hasEdit,
      hasCommand,
      ...(hasCommand ? { command } : {}),
    }
  }

  async function formatAction(request, invocation, signal, grant) {
    if (request.apply === true) {
      const outcome = await edits.applyWorkspaceEdit(request.applyToken, {
        invocation,
        grant,
        signal,
      })
      return applyTransactionOutcome(outcome)
    }
    const read = readSnapshot(request.file, invocation)
    if (request.range !== undefined) {
      positionToOffset(read.snapshot, request.range.start)
      positionToOffset(read.snapshot, request.range.end)
    }
    const uri = pathToFileUri(read.path)
    const targets = await startStates(selectingServers(read.path), signal)
    const results = []
    let preview
    for (const state of targets) {
      const useRange = request.range !== undefined
      const supported = useRange
        ? state.capabilities.rangeFormatting
        : state.capabilities.formatting
      if (!supported) {
        results.push({
          server: state.name,
          generation: state.generation,
          supported: false,
          edits: [],
        })
        continue
      }
      const result = await runFileRequest({
        state,
        read,
        snapshot: read.snapshot,
        invocation,
        signal,
        method: useRange ? "textDocument/rangeFormatting" : "textDocument/formatting",
        capability: undefined,
        paramsFor: () =>
          useRange
            ? { textDocument: { uri }, range: request.range, options: request.options }
            : { textDocument: { uri }, options: request.options },
      })
      const normalized = normalizeTextEdits(result.response)
      const editsForOutput = publicTextEdits(normalized)
      let afterText
      try {
        afterText = applyTextEditsToText(read.snapshot, normalized)
      } catch (error) {
        throw new LspEngineError(
          "invalid_request",
          error instanceof LspEditError ? error.message : "the server returned an invalid edit"
        )
      }
      results.push({
        server: result.server,
        generation: result.generation,
        supported: true,
        edits: editsForOutput,
        changed: normalized.length > 0,
      })
      if (!preview && normalized.length > 0) {
        preview = {
          server: result.server,
          generation: result.generation,
          edits: editsForOutput,
          afterText,
        }
      }
    }
    if (!preview) return { serverResults: results, truncated: false }
    const tokenFields = edits.previewWorkspaceEdit({
      invocation,
      configGeneration,
      serverGeneration: { [preview.server]: preview.generation },
      action: "format",
      documents: [
        {
          path: read.path,
          identity: read.identity,
          mode: read.mode,
          contentHash: read.snapshot.contentHash,
          edits: preview.edits,
          afterText: preview.afterText,
        },
      ],
      selected: { server: preview.server, generation: preview.generation },
    })
    return { serverResults: results, truncated: false, ...tokenFields }
  }

  async function renameAction(request, invocation, signal, grant) {
    if (request.apply === true) {
      const outcome = await edits.applyWorkspaceEdit(request.applyToken, {
        invocation,
        grant,
        signal,
      })
      return applyTransactionOutcome(outcome)
    }
    const read = readSnapshot(request.file, invocation)
    positionToOffset(read.snapshot, request.position)
    const uri = pathToFileUri(read.path)
    const targets = await startStates(selectingServers(read.path), signal)
    const results = []
    let preview
    for (const state of targets) {
      if (!state.capabilities.rename) {
        results.push({ server: state.name, generation: state.generation, supported: false })
        continue
      }
      const prepared = await runFileRequest({
        state,
        read,
        snapshot: read.snapshot,
        invocation,
        signal,
        method: "textDocument/prepareRename",
        capability: undefined,
        paramsFor: () => ({ textDocument: { uri }, position: request.position }),
      })
      if (
        prepared.response === null ||
        prepared.response === undefined ||
        prepared.response === false
      ) {
        results.push({
          server: prepared.server,
          generation: prepared.generation,
          supported: true,
          canRename: false,
          documents: [],
        })
        continue
      }
      const renamed = await runFileRequest({
        state,
        read,
        snapshot: read.snapshot,
        invocation,
        signal,
        method: "textDocument/rename",
        capability: undefined,
        paramsFor: () => ({
          textDocument: { uri },
          position: request.position,
          newName: request.newName,
        }),
      })
      const documents = readEditDocuments(renamed.response, invocation)
      results.push({
        server: renamed.server,
        generation: renamed.generation,
        supported: true,
        canRename: true,
        documents: documents.map((document) => ({
          path: document.path,
          beforeHash: document.contentHash,
          edits: document.edits,
        })),
      })
      if (!preview && documents.length > 0) {
        preview = { server: renamed.server, generation: renamed.generation, documents }
      }
    }
    if (!preview) return { serverResults: results, truncated: false }
    const tokenFields = edits.previewWorkspaceEdit({
      invocation,
      configGeneration,
      serverGeneration: { [preview.server]: preview.generation },
      action: "rename",
      documents: preview.documents,
      selected: { server: preview.server, generation: preview.generation },
    })
    return { serverResults: results, truncated: false, ...tokenFields }
  }

  function workspaceEditHasContent(edit) {
    if (edit === null || edit === undefined) return false
    if (!isPlainObject(edit)) return true
    const changes = isPlainObject(edit.changes) ? Object.keys(edit.changes).length : 0
    const documentChanges = Array.isArray(edit.documentChanges) ? edit.documentChanges.length : 0
    return changes > 0 || documentChanges > 0
  }

  function matchesFileOperationFilter(filePath, isDirectory, filter) {
    if (!isPlainObject(filter)) return false
    if (filter.scheme !== undefined && filter.scheme !== "file") return false
    const pattern = filter.pattern
    if (pattern === undefined) return true
    if (isPlainObject(pattern) && pattern.matches !== undefined) {
      if (pattern.matches === "folder" && isDirectory !== true) return false
      if (pattern.matches === "file" && isDirectory === true) return false
    }
    const glob = isPlainObject(pattern) ? pattern.glob : pattern
    if (typeof glob !== "string" || glob.length === 0 || glob.length > 256) return false
    return matchesDocumentSelector(filePath, { scheme: "file", pattern: glob })
  }

  function willRenameRegistrationMatches(state, sourcePath, destinationPath) {
    const filters = state.willRenameFilters
    if (!Array.isArray(filters) || filters.length === 0) return true
    return (
      filters.some((filter) => matchesFileOperationFilter(sourcePath, false, filter)) &&
      filters.some((filter) => matchesFileOperationFilter(destinationPath, false, filter))
    )
  }

  async function renameFileAction(request, invocation, signal, grant) {
    if (request.apply === true) {
      const outcome = await edits.applyFileRename(request.applyToken, {
        invocation,
        grant,
        signal,
      })
      return applyTransactionOutcome(outcome)
    }
    const sourceStat = statAuthorizedMutationTarget(request.source, invocation, {
      readRoots,
      maxBytes: limits.documentBytes,
    })
    if (!sourceStat.exists) {
      throw new LspEngineError("not_found", "the rename source does not exist")
    }
    const sourceSnapshot = decodeDocument(sourceStat.bytes, { maxBytes: limits.documentBytes })
    const source = {
      path: sourceStat.path,
      realPath: sourceStat.path,
      identity: sourceStat.identity,
      mode: sourceStat.mode,
      snapshot: sourceSnapshot,
    }
    const destination = authorizeLspMutationPath(request.destination, invocation, { readRoots })
    try {
      readAuthorizedFile(request.destination, invocation, { readRoots })
      throw new LspEngineError(
        "conflict",
        "the rename destination already exists; refusing to overwrite"
      )
    } catch (error) {
      if (!(error instanceof LspPathError && error.code === LSP_PATH_ERROR_CODES.NOT_FOUND)) {
        throw error
      }
    }
    const sourceParent = path.dirname(source.path)
    const destinationParent = fsRealpath(path.dirname(destination.path))
    if (!destinationParent || !sameDevice(sourceParent, destinationParent)) {
      throw new LspEngineError(
        "unsupported",
        "a cross-device move cannot be guaranteed to be no-overwrite"
      )
    }
    const oldUri = pathToFileUri(source.path)
    const newUri = pathToFileUri(destination.path)
    const targets = (await startStates(selectingServers(source.path), signal)).filter(
      (state) =>
        state.capabilities.willRenameFiles &&
        willRenameRegistrationMatches(state, source.path, destination.path)
    )
    const results = []
    for (const state of targets) {
      const response = await withServerSlot(state, signal, async () => {
        const client = await ensureStarted(state, signal)
        const generation = state.generation
        const value = await client.request(
          "workspace/willRenameFiles",
          { files: [{ oldUri, newUri }] },
          { signal, timeoutMs: limits.requestTimeoutMs }
        )
        if (state.generation !== generation) {
          throw new LspEngineError(
            "stale_document",
            "the server generation changed while it was answering",
            { retryable: true }
          )
        }
        return value
      })
      if (workspaceEditHasContent(response)) {
        throw new LspEngineError(
          "unsupported",
          "the server requires a non-empty willRenameFiles edit; it cannot be discarded",
          { details: { server: state.name } }
        )
      }
      results.push({ server: state.name, generation: state.generation, willRenameEdits: 0 })
    }
    const tokenFields = edits.previewFileRename({
      invocation,
      configGeneration,
      serverGeneration: serverGenerationMap(targets),
      source: source.path,
      sourceIdentity: source.identity,
      sourceHash: source.snapshot.contentHash,
      sourceMode: source.mode,
      destination: destination.path,
      notificationIntents: targets.map((state) => state.name),
    })
    return { serverResults: results, truncated: false, ...tokenFields }
  }

  function fsRealpath(target) {
    try {
      return fs.realpathSync(target)
    } catch {
      return undefined
    }
  }

  function sameDevice(left, right) {
    try {
      return fs.statSync(left).dev === fs.statSync(right).dev
    } catch {
      return false
    }
  }

  async function codeActionsAction(request, invocation, signal, grant) {
    if (request.operation === "apply") {
      const outcome = await edits.applyWorkspaceEdit(request.applyToken, {
        invocation,
        grant,
        signal,
      })
      return applyTransactionOutcome(outcome)
    }
    const read = readSnapshot(request.file, invocation)
    positionToOffset(read.snapshot, request.range.start)
    positionToOffset(read.snapshot, request.range.end)
    const binding =
      request.operation === "select" ? codeActionBindings.get(request.codeActionId) : undefined
    const diagnostics =
      request.operation === "list"
        ? normalizeDiagnostics(request.diagnostics ?? [], { maxItems: 100 }).diagnostics
        : (binding?.diagnostics ?? [])
    const actionRange = binding?.range ?? request.range
    const uri = pathToFileUri(read.path)
    const targets = await startStates(selectingServers(read.path), signal)
    const results = []
    let selected
    for (const state of targets) {
      if (!state.capabilities.codeAction) {
        results.push({ server: state.name, generation: state.generation, actions: [] })
        continue
      }
      const result = await runFileRequest({
        state,
        read,
        snapshot: read.snapshot,
        invocation,
        signal,
        method: "textDocument/codeAction",
        capability: undefined,
        paramsFor: () => ({
          textDocument: { uri },
          range: actionRange,
          context: { diagnostics, triggerKind: 1 },
        }),
      })
      const rawActions = Array.isArray(result.response)
        ? result.response
        : isPlainObject(result.response)
          ? [result.response]
          : []
      const actions = []
      for (const action of rawActions.slice(0, 100)) {
        if (!isPlainObject(action)) continue
        const identity = codeActionId({
          server: result.server,
          generation: result.generation,
          range: actionRange,
          diagnostics,
          action,
        })
        if (request.operation === "list") {
          codeActionBindings.set(identity, {
            diagnostics,
            range: actionRange,
            server: result.server,
            generation: result.generation,
          })
          while (codeActionBindings.size > 256) {
            codeActionBindings.delete(codeActionBindings.keys().next().value)
          }
        }
        actions.push(publicCodeAction(action, identity))
        if (request.operation === "select" && identity === request.codeActionId) {
          selected = { state, result, action, identity }
        }
      }
      results.push({ server: result.server, generation: result.generation, actions })
    }
    if (request.operation === "list") return { serverResults: results, truncated: false }
    if (!selected) {
      throw new LspEngineError("not_found", "the selected code action no longer exists")
    }
    const hasEdit = isPlainObject(selected.action.edit)
    const hasCommand = isPlainObject(selected.action.command)
    if (!hasEdit || hasCommand) {
      return {
        serverResults: results,
        truncated: false,
        applySupported: false,
        unsupportedReason: hasCommand ? "execute-command" : "no-edit",
      }
    }
    const documents = readEditDocuments(selected.action.edit, invocation)
    if (documents.length === 0) {
      return {
        serverResults: results,
        truncated: false,
        applySupported: false,
        unsupportedReason: "no-edit",
      }
    }
    const tokenFields = edits.previewWorkspaceEdit({
      invocation,
      configGeneration,
      serverGeneration: { [selected.result.server]: selected.result.generation },
      action: "code_actions",
      documents,
      selected: {
        server: selected.result.server,
        generation: selected.result.generation,
        codeActionId: selected.identity,
        unsupported: false,
      },
    })
    return {
      serverResults: results,
      truncated: false,
      applySupported: true,
      ...tokenFields,
    }
  }

  async function recoveryAction(request, invocation, signal, grant) {
    if (request.decision === "inspect") {
      const recovery = edits.inspectRecovery({
        invocation,
        transactionId: request.transactionId,
        applyToken: request.applyToken,
      })
      return { serverResults: [], truncated: false, recovery }
    }
    const outcome = await edits.decideRecovery({
      invocation,
      transactionId: request.transactionId,
      decision: request.decision,
      grant,
      signal,
    })
    return {
      serverResults: [],
      truncated: false,
      transaction: outcome.transaction,
      alreadyResolved: outcome.alreadyResolved === true,
    }
  }

  function principalKey(invocation) {
    return sha256Hex(
      stableStringify({
        host: invocation.principal.host,
        profileId: invocation.principal.profileId,
        sessionId: invocation.principal.sessionId,
        kind: invocation.principal.kind,
      })
    )
  }

  function purgeCursors() {
    const now = clock()
    for (const [id, cursor] of cursors) {
      if (cursor.expiresAt <= now) cursors.delete(id)
    }
    for (const [id, expiresAt] of cursorTombstones) {
      if (expiresAt <= now) cursorTombstones.delete(id)
    }
    // Tombstones carry no pages, but their count must still stay hard-bounded.
    while (cursorTombstones.size > limits.cursorTombstones) {
      cursorTombstones.delete(cursorTombstones.keys().next().value)
    }
  }

  function invalidateCursorsFor(name) {
    for (const [id, cursor] of [...cursors]) {
      if (!cursor.servers || !Object.hasOwn(cursor.servers, name)) continue
      // Release the cached pages immediately, then retain only a page-free
      // tombstone so a later resume reports cursor_expired within a bound.
      cursors.delete(id)
      cursor.pages = []
      cursorTombstones.set(id, cursor.expiresAt)
    }
    purgeCursors()
  }

  function paginateResults(
    results,
    { field, contentHash, documentKeyValue, request, invocation, action }
  ) {
    const flat = []
    for (const result of results) {
      for (const item of result[field]) flat.push({ result, item })
    }
    const pages = []
    let index = 0
    while (index < flat.length && pages.length < limits.maxCursorPages + 1) {
      const pageItems = []
      let bytes = 0
      while (index < flat.length && pageItems.length < limits.pageItems) {
        const item = flat[index]
        const size = Buffer.byteLength(JSON.stringify(item.item), "utf8")
        if (pageItems.length > 0 && bytes + size > limits.pageBytes) break
        pageItems.push(item)
        bytes += size
        index += 1
      }
      if (pageItems.length === 0) break
      const grouped = new Map()
      for (const entry of pageItems) {
        const list = grouped.get(entry.result) ?? []
        list.push(entry.item)
        grouped.set(entry.result, list)
      }
      const includeAll = pages.length === 0
      pages.push(
        results
          .filter((result) => includeAll || grouped.has(result))
          .map((result) => {
            const pageResult = { ...result, [field]: grouped.get(result) ?? [] }
            // Only the diagnostics item schema carries a per-server truncation
            // flag; location/symbol item schemas are closed without it.
            if (field !== "diagnostics") delete pageResult.truncated
            return pageResult
          })
      )
    }
    const truncated = results.some((result) => result.truncated === true) || index < flat.length
    if (pages.length === 0) {
      return {
        serverResults: results.map((result) => {
          const pageResult = { ...result, [field]: [] }
          if (field !== "diagnostics") delete pageResult.truncated
          return pageResult
        }),
        truncated,
      }
    }
    const response = { serverResults: pages[0], truncated }
    if (pages.length > 1) {
      purgeCursors()
      const key = principalKey(invocation)
      // Every retained record here is page-bearing; tombstones live in a
      // separate bounded map and never bypass these hard counts.
      const principalCount = [...cursors.values()].filter(
        (cursor) => cursor.principalKey === key
      ).length
      if (principalCount >= limits.cursorsPerPrincipal || cursors.size >= limits.cursorsPerEngine) {
        throw capacityError({
          limit:
            principalCount >= limits.cursorsPerPrincipal
              ? limits.cursorsPerPrincipal
              : limits.cursorsPerEngine,
        })
      }
      const id = randomBytes(24).toString("base64url")
      const argsHash = sha256Hex(stableStringify(withoutCursor(request)))
      // Bind every participating server generation and the document version
      // each server actually saw, so a reload/idle restart/document change
      // invalidates the cached pages instead of serving a stale snapshot.
      const servers = {}
      for (const result of results) {
        const state = states.get(result.server)
        if (!state) continue
        servers[result.server] = {
          generation: result.generation,
          documentVersion: documentKeyValue
            ? (state.documents.get(documentKeyValue)?.version ?? null)
            : null,
        }
      }
      cursors.set(id, {
        id,
        action,
        argsHash,
        principalKey: key,
        root: canonicalRoot,
        configGeneration,
        documentHash: contentHash,
        documentKey: documentKeyValue,
        servers,
        pages: pages.slice(1),
        truncated,
        expiresAt: clock() + limits.cursorTtlMs,
      })
      response.nextCursor = id
    }
    return response
  }

  function withoutCursor(request) {
    const copy = { ...request }
    delete copy.cursor
    return copy
  }

  async function resumeCursor(request, invocation, signal) {
    if (cursorTombstones.has(request.cursor)) {
      cursorTombstones.delete(request.cursor)
      throw new LspEngineError(
        "cursor_expired",
        "the cursor was invalidated by a server reload or stop"
      )
    }
    const cursor = cursors.get(request.cursor)
    if (!cursor) {
      throw new LspEngineError("cursor_invalid", "the cursor is unknown or already used")
    }
    if (cursor.expiresAt <= clock()) {
      cursors.delete(cursor.id)
      throw new LspEngineError("cursor_expired", "the cursor has expired")
    }
    purgeCursors()
    const argsHash = sha256Hex(stableStringify(withoutCursor(request)))
    if (
      cursor.action !== request.action ||
      cursor.argsHash !== argsHash ||
      cursor.principalKey !== principalKey(invocation) ||
      cursor.root !== canonicalRoot ||
      cursor.configGeneration !== configGeneration
    ) {
      cursors.delete(request.cursor)
      throw new LspEngineError("cursor_invalid", "the cursor does not belong to this request")
    }
    for (const [name, binding] of Object.entries(cursor.servers ?? {})) {
      const state = states.get(name)
      const documentVersion = cursor.documentKey
        ? (state?.documents.get(cursor.documentKey)?.version ?? null)
        : null
      if (
        !state ||
        state.state !== "running" ||
        state.generation !== binding.generation ||
        (binding.documentVersion !== null && documentVersion !== binding.documentVersion)
      ) {
        cursors.delete(cursor.id)
        throw new LspEngineError(
          "cursor_expired",
          "the language server or document generation changed after the cursor was issued"
        )
      }
    }
    if (cursor.documentHash !== null) {
      if (!isSecureFileReadSupported()) {
        cursors.delete(request.cursor)
        throw new LspEngineError("unsupported", "this platform cannot provide a secure file read", {
          details: { reason: "secure-file-read" },
        })
      }
      let currentHash
      try {
        currentHash = readAuthorizedFile(request.file, invocation, {
          readRoots,
          maxBytes: limits.documentBytes,
        }).contentHash
      } catch {
        cursors.delete(request.cursor)
        throw new LspEngineError("cursor_expired", "the document is no longer available")
      }
      if (currentHash !== cursor.documentHash) {
        cursors.delete(request.cursor)
        throw new LspEngineError(
          "cursor_expired",
          "the document changed after the cursor was issued"
        )
      }
    }
    if (signal?.aborted) throw cancelledError()
    const page = cursor.pages[0]
    const response = { serverResults: page, truncated: cursor.truncated }
    if (cursor.pages.length > 1) {
      cursor.pages = cursor.pages.slice(1)
      response.nextCursor = cursor.id
    } else {
      cursors.delete(cursor.id)
    }
    return response
  }

  const mutationAdapter = resolveSecureMutationAdapter(host, canonicalRoot, evidence)
  const transactions = createLspTransactions({
    root: canonicalRoot,
    host,
    clock,
    fault: transactionFault ?? evidence.transactionFault,
    limits: evidence.transactionLimits,
  })

  async function notifyServer(serverName, journalRecord, { reverse = false } = {}) {
    const state = states.get(serverName)
    const operation = journalRecord.operations.find((entry) => entry.kind === "rename")
    if (!state || !operation) throw new Error("the server notification has no rename operation")
    const files = reverse
      ? [{ oldUri: pathToFileUri(operation.destination), newUri: pathToFileUri(operation.source) }]
      : [{ oldUri: pathToFileUri(operation.source), newUri: pathToFileUri(operation.destination) }]
    const client = await ensureStarted(state)
    client.notify("workspace/didRenameFiles", { files })
  }

  async function reloadServer(
    serverName,
    { invocation, transactionId, affectedPaths = [], expectedAbsent = [] } = {}
  ) {
    const state = states.get(serverName)
    const failures = []
    if (!state) {
      return {
        schemaVersion: 1,
        server: serverName,
        transactionId,
        synchronized: false,
        generation: null,
        docs: [],
        failures: [{ reason: "unknown-server" }],
      }
    }
    const openPaths = [...state.documents.keys()].filter((entry) => path.isAbsolute(entry))
    const absent = new Set(expectedAbsent.map((entry) => path.resolve(entry)))
    const targets = [
      ...new Set([...openPaths, ...affectedPaths.map((entry) => path.resolve(entry))]),
    ]
    const oldGeneration = state.generation
    const docs = []
    try {
      await stopServer(state)
      state.reservedGeneration = oldGeneration + 1
      const client = await ensureStarted(state)
      for (const targetPath of targets) {
        if (!fs.existsSync(targetPath)) {
          if (absent.has(targetPath)) {
            docs.push({ path: targetPath, state: "absent-expected" })
          } else {
            failures.push({ path: targetPath, reason: "missing-document" })
          }
          continue
        }
        try {
          if (!isAuthorizedServerPath(targetPath, invocation, { readRoots })) {
            failures.push({ path: targetPath, reason: "unauthorized" })
            continue
          }
          const read = readSnapshot(targetPath, invocation)
          await withDocumentLock(state, read.key, () =>
            syncDocument(state, client, read.path, read.snapshot, undefined)
          )
          state.diagnostics.delete(read.key)
          docs.push({ path: targetPath, state: "synchronized" })
        } catch {
          failures.push({ path: targetPath, reason: "sync-failed" })
        }
      }
    } catch {
      failures.push({ reason: "server-restart-failed" })
    }
    return {
      schemaVersion: 1,
      server: serverName,
      transactionId,
      synchronized: failures.length === 0,
      generation: state.generation,
      docs,
      failures,
    }
  }

  function verifyOperationOnDisk(operation, invocation) {
    const read = (target) => {
      try {
        const snapshot = readSnapshot(target, invocation)
        return {
          exists: true,
          contentHash: snapshot.snapshot.contentHash,
          identity: snapshot.identity,
          mode: Number.isInteger(snapshot.mode) ? snapshot.mode & 0o7777 : null,
        }
      } catch (error) {
        if (error instanceof LspPathError && error.code === LSP_PATH_ERROR_CODES.NOT_FOUND) {
          return { exists: false, contentHash: null, identity: null, mode: null }
        }
        return { exists: false, contentHash: null, identity: null, mode: null, unreadable: true }
      }
    }
    const source = read(operation.source)
    if (source.unreadable) return false
    if (operation.kind === "rename") {
      const destination = read(operation.destination)
      if (destination.unreadable) return false
      return (
        source.exists === false &&
        destination.exists === true &&
        destination.contentHash === operation.afterHash &&
        (operation.afterIdentity === undefined ||
          Boolean(
            operation.afterIdentity &&
            destination.identity &&
            destination.identity.dev === operation.afterIdentity.dev &&
            destination.identity.ino === operation.afterIdentity.ino
          ))
      )
    }
    if (operation.kind === "delete") return source.exists === false
    if (operation.kind === "create") {
      return (
        source.exists === true &&
        source.contentHash === operation.afterHash &&
        (operation.mode === undefined || source.mode === (operation.mode & 0o7777))
      )
    }
    return (
      source.exists === true &&
      source.contentHash === operation.afterHash &&
      (operation.afterIdentity === undefined ||
        Boolean(
          operation.afterIdentity &&
          source.identity &&
          source.identity.dev === operation.afterIdentity.dev &&
          source.identity.ino === operation.afterIdentity.ino
        )) &&
      (operation.mode === undefined || source.mode === (operation.mode & 0o7777))
    )
  }

  function syncOpenDocuments(candidates, invocation) {
    const failedServers = new Set()
    for (const state of states.values()) {
      if (!state.client) continue
      for (const targetPath of candidates) {
        const key = documentKey(targetPath)
        const existing = state.documents.get(key)
        state.diagnostics.delete(key)
        if (!existing?.open) continue
        let snapshot
        try {
          snapshot = readSnapshot(targetPath, invocation)
        } catch {
          if (state.sync.openClose) {
            try {
              state.client.notify("textDocument/didClose", {
                textDocument: { uri: pathToFileUri(targetPath) },
              })
            } catch {
              // A closed connection cannot receive the suppression notice.
            }
          }
          state.documents.delete(key)
          continue
        }
        if (state.sync.changeKind === "none") {
          state.documents.delete(key)
          continue
        }
        const version = (existing.version ?? 0) + 1
        try {
          state.client.notify("textDocument/didChange", {
            textDocument: { uri: pathToFileUri(targetPath), version },
            contentChanges: [{ text: snapshot.snapshot.text }],
          })
          state.documents.set(key, {
            open: true,
            version,
            contentHash: snapshot.snapshot.contentHash,
          })
        } catch {
          state.documents.delete(key)
          failedServers.add(state.name)
        }
      }
    }
    return failedServers
  }

  function writethroughError(message) {
    const error = new LspEngineError("conflict", message, { retryable: false })
    error.resyncRequired = [...states.keys()]
    return error
  }

  function suppressWrites(changedPaths, { invocation, operations = [], transactionId } = {}) {
    if (typeof transactionId !== "string" || transactionId.length === 0) {
      throw new LspEngineError(
        "conflict",
        "engine writethrough requires an active transaction suppression token"
      )
    }
    for (const operation of operations) {
      if (operation.state !== "applied") continue
      if (!verifyOperationOnDisk(operation, invocation)) {
        throw writethroughError(
          "the engine writethrough evidence does not match the durable operation"
        )
      }
    }
    const appliedSources = new Set(
      operations
        .filter((operation) => operation.state === "applied")
        .map((operation) => operation.source)
    )
    const paths = new Set(
      changedPaths.filter((entry) => appliedSources.has(entry)).map((entry) => path.resolve(entry))
    )
    const candidates = [...paths]
    for (const operation of operations) {
      if (operation.state !== "applied") continue
      if (operation.kind === "rename" && operation.destination) {
        paths.add(path.resolve(operation.destination))
        candidates.push(operation.destination)
      }
    }
    suppressionTokens.set(transactionId, {
      paths,
      expiresAt: clock() + 5 * 60 * 1000,
    })
    const failedServers = syncOpenDocuments(candidates, invocation)
    if (failedServers.size > 0) {
      const error = new LspEngineError(
        "conflict",
        "the engine writethrough could not synchronize every affected document"
      )
      error.resyncRequired = [...failedServers]
      throw error
    }
  }

  const edits = createLspEdits({
    host,
    root: canonicalRoot,
    journal: transactions,
    clock,
    fault: transactionFault ?? evidence.transactionFault,
    limits: evidence.editLimits,
    resolveAdapter: () => mutationAdapter,
    readDocument: (filePath, invocation) => readSnapshot(filePath, invocation),
    notifyServer,
    reloadServer,
    suppressWrites,
    preflight: assertPreviewGenerations,
  })

  /** Reconciler for host startup: classifies every durable journal. */
  async function recoveryOnStartup() {
    return edits.reconcileStartup()
  }

  /** Host writethrough hook: records an external write under the active token. */
  function noteWritethrough(filePath, { beforeHash, afterHash, transactionId, invocation } = {}) {
    if (!isInvocationContext(invocation)) return false
    if (
      typeof transactionId !== "string" ||
      typeof beforeHash !== "string" ||
      typeof afterHash !== "string"
    ) {
      return false
    }
    const token = suppressionTokens.get(transactionId)
    if (!token || token.expiresAt <= clock()) {
      suppressionTokens.delete(transactionId)
      return false
    }
    if (!token.paths.has(path.resolve(filePath))) return false
    let journalRecord
    try {
      journalRecord = transactions.load(transactionId)
    } catch {
      return false
    }
    const operation = journalRecord.operations.find(
      (entry) =>
        path.resolve(entry.source) === path.resolve(filePath) ||
        (entry.destination !== undefined &&
          path.resolve(entry.destination) === path.resolve(filePath))
    )
    if (!operation) return false
    const expectedBefore =
      operation.expectedHashes?.source === undefined ? null : operation.expectedHashes.source
    if (beforeHash !== expectedBefore) return false
    let read
    try {
      read = readSnapshot(filePath, invocation)
    } catch {
      return false
    }
    if (read.snapshot.contentHash !== afterHash) return false
    if (operation.afterHash !== undefined && operation.afterHash !== afterHash) return false
    if (!verifyOperationOnDisk(operation, invocation)) return false
    const failedServers = syncOpenDocuments([filePath], invocation)
    return failedServers.size === 0
  }

  async function resyncTransaction(transactionId, { invocation, servers } = {}) {
    return edits.resyncTransaction({ invocation, transactionId, servers })
  }

  function lookupTransaction(token, { invocation } = {}) {
    return edits.lookupOutcome({ invocation, applyToken: token })
  }

  async function dispatch(request, invocation, signal, grant) {
    switch (request.action) {
      case "diagnostics":
        return diagnosticsAction(request, invocation, signal)
      case "definition":
        return locationAction(request, invocation, signal, "textDocument/definition", "definition")
      case "type_definition":
        return locationAction(
          request,
          invocation,
          signal,
          "textDocument/typeDefinition",
          "typeDefinition"
        )
      case "implementation":
        return locationAction(
          request,
          invocation,
          signal,
          "textDocument/implementation",
          "implementation"
        )
      case "references":
        return locationAction(request, invocation, signal, "textDocument/references", "references")
      case "hover":
        return hoverAction(request, invocation, signal)
      case "symbols":
        return symbolsAction(request, invocation, signal)
      case "status":
        return statusAction(request)
      case "capabilities":
        return capabilitiesAction(request, signal)
      case "reload":
        return reloadAction(request)
      case "format":
        return formatAction(request, invocation, signal, grant)
      case "rename":
        return renameAction(request, invocation, signal, grant)
      case "rename_file":
        return renameFileAction(request, invocation, signal, grant)
      case "code_actions":
        return codeActionsAction(request, invocation, signal, grant)
      case "recovery":
        return recoveryAction(request, invocation, signal, grant)
      default:
        throw new LspEngineError("invalid_request", "the request action is not supported")
    }
  }

  async function execute(request, { invocation, signal, grant } = {}) {
    const action =
      isPlainObject(request) && typeof request.action === "string" ? request.action : "diagnostics"
    try {
      if (disposed) {
        throw new LspEngineError("server_error", "the LSP engine is disposed")
      }
      validateRequest(request)
      if (!isInvocationContext(invocation)) {
        throw new LspEngineError(
          "unauthorized",
          "an LSP request requires a host invocation context"
        )
      }
      if (signal?.aborted) throw cancelledError()
      const outcome =
        request.cursor !== undefined
          ? await resumeCursor(request, invocation, signal)
          : await dispatch(request, invocation, signal, grant)
      const payload = {
        schemaVersion: 1,
        action: request.action,
        ok: true,
        serverResults: outcome.serverResults,
        truncated: outcome.truncated === true,
        ...(outcome.nextCursor === undefined ? {} : { nextCursor: outcome.nextCursor }),
      }
      for (const key of [
        "applyToken",
        "transactionId",
        "editDigest",
        "approvedPaths",
        "expiresAt",
        "selectedServer",
        "applySupported",
        "unsupportedReason",
        "transaction",
        "alreadyConsumed",
        "alreadyResolved",
        "aborted",
        "abortedBeforeMutation",
        "recovery",
        "notificationIntents",
        "fileOperation",
      ]) {
        if (outcome[key] !== undefined) payload[key] = outcome[key]
      }
      return payload
    } catch (error) {
      return failure(action, error)
    }
  }

  async function dispose() {
    if (disposal) return disposal
    disposed = true
    try {
      edits.dispose()
    } catch {
      // Disposal of the edit token store is idempotent.
    }
    cursors.clear()
    cursorTombstones.clear()
    for (const state of states.values()) {
      if (state.idleTimer) clearTimeout(state.idleTimer)
      state.idleTimer = null
      for (const waiters of state.pushWaiters.values()) {
        for (const waiter of [...waiters]) {
          if (waiter.timer) clearTimeout(waiter.timer)
          waiter.resolve(undefined)
        }
      }
      state.pushWaiters.clear()
      for (const waiter of state.queue) {
        if (waiter.timer) clearTimeout(waiter.timer)
        waiter.reject(new LspEngineError("server_error", "the LSP engine is disposed"))
      }
      state.queue.length = 0
    }
    disposal = Promise.all(
      [...states.values()].map((state) => stopServer(state).catch(() => {}))
    ).then(() => {})
    return disposal
  }

  function cursorStatistics() {
    let cursorPages = 0
    for (const cursor of cursors.values()) cursorPages += cursor.pages?.length ?? 0
    return Object.freeze({
      cursors: cursors.size,
      cursorPages,
      cursorTombstones: cursorTombstones.size,
    })
  }

  return Object.freeze({
    execute,
    dispose,
    statistics: cursorStatistics,
    recoveryOnStartup,
    noteWritethrough,
    resyncTransaction,
    lookupTransaction,
    transactions,
    edits,
    mutationAdapter,
    bootId,
    configGeneration,
    root: canonicalRoot,
    servers: Object.freeze(normalized.map((entry) => entry.name)),
    limits,
  })
}
