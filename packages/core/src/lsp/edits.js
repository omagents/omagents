/**
 * LSP WorkspaceEdit preview, secure apply, and recovery orchestration.
 *
 * A preview is pure: it validates the server edit against the authorized,
 * FD-bound document bytes and issues an opaque, high-entropy token bound to the
 * invocation principal/session/root, config/server generations, exact document
 * hashes, the edit digest, and an unguessable transaction id. Nothing is written
 * and no grant exists yet.
 *
 * An apply requires a branded host grant bound to the *same* token hash and
 * transaction id, the same principal/session/root/edit digest, the exact
 * approved paths, and the expiry. The token and grant are consumed atomically in
 * the durable `authorized -> applying` transition, only after preflight has
 * proven the operation is supported and after every expected file identity and
 * hash has been re-verified.
 *
 * If the host cannot prove the complete secure mutation capability set, apply,
 * rollback and grant-backed recovery are `unsupported` and no file is touched.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { isInvocationContext } from "../authorization.js"
import { fileUriToPath, positionToOffset } from "./documents.js"
import {
  isAuthorizedServerPath,
  isSecureFileReadSupported,
  LspPathError,
  LSP_PATH_ERROR_CODES,
  readAuthorizedFile,
} from "./paths.js"
import { boundedString, sha256Hex, stableStringify } from "./results.js"
import {
  allNotificationIntents,
  blocksNewWrites,
  isJournalResolved,
  journalRevisionDigest,
  lspTransactionPaths,
  relativeJournalPath,
  sanitizeTransaction,
  transitionOnStartup,
} from "./transactions.js"

export const LSP_EDIT_SCHEMA_VERSION = 1

export const LSP_EDIT_LIMITS = Object.freeze({
  maxDocuments: 32,
  maxEditsPerDocument: 500,
  maxNewTextBytes: 1024 * 1024,
  maxNewNameBytes: 256,
  previewTtlMs: 5 * 60 * 1000,
  previewsPerPrincipal: 16,
  previewsPerEngine: 64,
  maxApprovedPaths: 64,
  maxTokenBytes: 256,
})

export class LspEditError extends Error {
  constructor(code, message, { retryable = false, details } = {}) {
    super(boundedString(message, 4096))
    this.name = "LspEditError"
    this.code = code
    this.retryable = retryable
    if (details !== undefined) this.details = details
  }
}

export const LSP_EDIT_ERROR_CODES = Object.freeze({
  INVALID: "invalid_request",
  TOKEN_INVALID: "token_invalid",
  TOKEN_EXPIRED: "token_expired",
  UNAUTHORIZED: "unauthorized",
  UNSUPPORTED: "unsupported",
  STALE: "stale_document",
  CONFLICT: "conflict",
  CAPACITY: "capacity",
  NOT_FOUND: "not_found",
  ALREADY_CONSUMED: "already_consumed",
  RECOVERY_REQUIRED: "recovery_required",
  ROLLBACK_FAILED: "rollback_failed",
  CANCELLED: "cancelled",
})

function editError(code, message, details) {
  return new LspEditError(code, message, { details })
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

// ---------------------------------------------------------------------------
// Branded host grants
// ---------------------------------------------------------------------------

const MUTATION_GRANT_BRAND = Symbol.for("omagents.lspMutationGrant")
const RECOVERY_GRANT_BRAND = Symbol.for("omagents.lspRecoveryGrant")

function normalizeApprovedPaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new TypeError("a mutation grant requires the exact approved paths")
  }
  if (paths.length > LSP_EDIT_LIMITS.maxApprovedPaths) {
    throw new TypeError("a mutation grant has too many approved paths")
  }
  const normalized = []
  for (const entry of paths) {
    if (typeof entry !== "string" || !path.isAbsolute(entry)) {
      throw new TypeError("every approved path must be an absolute native path")
    }
    normalized.push(path.resolve(entry))
  }
  return Object.freeze(normalized.sort())
}

/**
 * Host-issued mutation grant. Only trusted host code constructs one; the model
 * request can never supply it (and the public schema has no grant/approvePaths
 * field). The grant is bound to the token's hash, not the token itself.
 */
export function createLspMutationGrant({
  host,
  profileId,
  sessionId,
  root,
  token,
  tokenHash,
  transactionId,
  editDigest,
  approvedPaths,
  expiresAt,
  clock = Date.now,
} = {}) {
  for (const [name, value] of Object.entries({ host, profileId, sessionId, transactionId })) {
    if (typeof value !== "string" || value.length === 0) {
      throw new TypeError(`a mutation grant requires ${name}`)
    }
  }
  if (typeof root !== "string" || !path.isAbsolute(root)) {
    throw new TypeError("a mutation grant requires an absolute root")
  }
  if (typeof editDigest !== "string" || !/^[0-9a-f]{64}$/.test(editDigest)) {
    throw new TypeError("a mutation grant requires the preview edit digest")
  }
  const resolvedTokenHash =
    typeof token === "string" && token.length > 0
      ? sha256Hex(token)
      : typeof tokenHash === "string" && /^[0-9a-f]{64}$/.test(tokenHash)
        ? tokenHash
        : undefined
  if (resolvedTokenHash === undefined) {
    throw new TypeError("a mutation grant requires token or tokenHash")
  }
  const paths = normalizeApprovedPaths(approvedPaths)
  const expiry = Number.isFinite(expiresAt) ? expiresAt : clock() + LSP_EDIT_LIMITS.previewTtlMs
  const grant = {
    schemaVersion: LSP_EDIT_SCHEMA_VERSION,
    host,
    profileId,
    sessionId,
    root: path.resolve(root),
    tokenHash: resolvedTokenHash,
    transactionId,
    editDigest,
    approvedPaths: paths,
    expiresAt: expiry,
  }
  Object.defineProperty(grant, MUTATION_GRANT_BRAND, { value: true, enumerable: false })
  return Object.freeze(grant)
}

export function isLspMutationGrant(value) {
  return Boolean(isObject(value) && value[MUTATION_GRANT_BRAND] === true)
}

/**
 * Host-issued recovery grant. It binds the exact journal revision, decision,
 * current file hashes, and durable expected identities (including an absent
 * sentinel) so a stale or forged recovery cannot accept a different state.
 */
export function createLspRecoveryGrant({
  host,
  profileId,
  sessionId,
  root,
  transactionId,
  journalRevision,
  decision,
  currentHashes,
  expectedIdentities,
  expiresAt,
  clock = Date.now,
} = {}) {
  for (const [name, value] of Object.entries({ host, profileId, sessionId, transactionId })) {
    if (typeof value !== "string" || value.length === 0) {
      throw new TypeError(`a recovery grant requires ${name}`)
    }
  }
  if (typeof root !== "string" || !path.isAbsolute(root)) {
    throw new TypeError("a recovery grant requires an absolute root")
  }
  if (!["accept", "rollback"].includes(decision)) {
    throw new TypeError("a recovery grant decision must be accept or rollback")
  }
  if (!Number.isInteger(journalRevision) || journalRevision < 0) {
    throw new TypeError("a recovery grant requires the current journal revision")
  }
  const normalizeGrantList = (value, name) => {
    if (Array.isArray(value)) return value
    if (isObject(value)) return Object.entries(value).map(([id, entry]) => ({ id, ...entry }))
    throw new TypeError(`a recovery grant requires ${name}`)
  }
  const hashes = normalizeGrantList(currentHashes, "current hashes")
  const identities = normalizeGrantList(expectedIdentities, "expected identities")
  const grant = {
    schemaVersion: LSP_EDIT_SCHEMA_VERSION,
    host,
    profileId,
    sessionId,
    root: path.resolve(root),
    transactionId,
    journalRevision,
    decision,
    currentHashes: hashes.map((entry) => ({ ...entry })),
    expectedIdentities: identities.map((entry) => ({ ...entry })),
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : clock() + LSP_EDIT_LIMITS.previewTtlMs,
  }
  Object.defineProperty(grant, RECOVERY_GRANT_BRAND, { value: true, enumerable: false })
  return Object.freeze(grant)
}

export const createMutationGrant = createLspMutationGrant
export const createRecoveryGrant = createLspRecoveryGrant

export function isLspRecoveryGrant(value) {
  return Boolean(isObject(value) && value[RECOVERY_GRANT_BRAND] === true)
}

function sameBytes(left, right) {
  const leftBytes = Buffer.from(String(left))
  const rightBytes = Buffer.from(String(right))
  if (leftBytes.length !== rightBytes.length) return false
  return timingSafeEqual(leftBytes, rightBytes)
}

function assertGrantBinding(grant, { invocation, request, tokenHash, record }) {
  if (!isLspMutationGrant(grant)) {
    throw editError(
      LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
      "a workspace mutation requires a trusted host grant"
    )
  }
  if (grant.expiresAt <= request.clock()) {
    throw editError(LSP_EDIT_ERROR_CODES.UNAUTHORIZED, "the mutation grant has expired")
  }
  if (
    grant.host !== invocation.principal.host ||
    grant.profileId !== invocation.principal.profileId ||
    grant.sessionId !== invocation.principal.sessionId
  ) {
    throw editError(
      LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
      "the mutation grant is not bound to this principal"
    )
  }
  if (grant.root !== record.root) {
    throw editError(LSP_EDIT_ERROR_CODES.UNAUTHORIZED, "the mutation grant has a different root")
  }
  if (!sameBytes(grant.tokenHash, tokenHash)) {
    throw editError(
      LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
      "the mutation grant is bound to a different preview token"
    )
  }
  if (grant.transactionId !== record.transactionId) {
    throw editError(
      LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
      "the mutation grant is bound to a different transaction"
    )
  }
  if (grant.editDigest !== record.editDigest) {
    throw editError(
      LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
      "the mutation grant is bound to a different edit"
    )
  }
  if (
    !Array.isArray(grant.approvedPaths) ||
    grant.approvedPaths.length !== record.approvedPaths.length
  ) {
    throw editError(
      LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
      "the mutation grant does not approve the exact operation paths"
    )
  }
  for (let index = 0; index < grant.approvedPaths.length; index += 1) {
    if (grant.approvedPaths[index] !== record.approvedPaths[index]) {
      throw editError(
        LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
        "the mutation grant does not approve the exact operation paths"
      )
    }
  }
}

function assertRecoveryGrantBinding(grant, { invocation, request, journal }) {
  if (!isLspRecoveryGrant(grant)) {
    throw editError(
      LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
      "a recovery decision requires a trusted host recovery grant"
    )
  }
  if (grant.expiresAt <= request.clock()) {
    throw editError(LSP_EDIT_ERROR_CODES.UNAUTHORIZED, "the recovery grant has expired")
  }
  if (
    grant.host !== invocation.principal.host ||
    grant.profileId !== invocation.principal.profileId ||
    grant.sessionId !== invocation.principal.sessionId
  ) {
    throw editError(
      LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
      "the recovery grant is not bound to this principal"
    )
  }
  if (grant.root !== journal.root) {
    throw editError(LSP_EDIT_ERROR_CODES.UNAUTHORIZED, "the recovery grant has a different root")
  }
  if (grant.transactionId !== journal.transactionId) {
    throw editError(
      LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
      "the recovery grant is bound to a different transaction"
    )
  }
  if (grant.journalRevision !== journal.journalRevision) {
    throw editError(
      LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
      "the recovery grant was issued for a different journal revision"
    )
  }
  if (grant.decision !== request.decision) {
    throw editError(
      LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
      "the recovery grant was issued for a different decision"
    )
  }
}

// ---------------------------------------------------------------------------
// Text edit validation
// ---------------------------------------------------------------------------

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

function normalizePosition(position) {
  if (
    !isObject(position) ||
    !Number.isInteger(position.line) ||
    !Number.isInteger(position.character) ||
    position.line < 0 ||
    position.character < 0 ||
    position.line > 10_000_000 ||
    position.character > 10_000_000
  ) {
    throw editError(LSP_EDIT_ERROR_CODES.INVALID, "the edit range position is invalid")
  }
  return { line: position.line, character: position.character }
}

export function normalizeTextEdits(
  rawEdits,
  { maxItems = LSP_EDIT_LIMITS.maxEditsPerDocument } = {}
) {
  const entries = rawEdits === null || rawEdits === undefined ? [] : rawEdits
  if (!Array.isArray(entries)) {
    throw editError(LSP_EDIT_ERROR_CODES.INVALID, "a text edit list must be an array")
  }
  if (entries.length > maxItems) {
    throw editError(LSP_EDIT_ERROR_CODES.INVALID, "the server returned too many text edits", {
      limit: maxItems,
    })
  }
  return entries.map((entry, index) => {
    if (!isObject(entry) || !isObject(entry.range)) {
      throw editError(LSP_EDIT_ERROR_CODES.INVALID, "a text edit requires a range")
    }
    const newText = typeof entry.newText === "string" ? entry.newText : undefined
    if (newText === undefined) {
      throw editError(LSP_EDIT_ERROR_CODES.INVALID, "a text edit requires newText")
    }
    if (Buffer.byteLength(newText, "utf8") > LSP_EDIT_LIMITS.maxNewTextBytes) {
      throw editError(LSP_EDIT_ERROR_CODES.INVALID, "the edit text exceeds the configured bound")
    }
    if (hasUnpairedSurrogate(newText)) {
      throw editError(
        LSP_EDIT_ERROR_CODES.INVALID,
        "the edit text contains an unpaired UTF-16 surrogate"
      )
    }
    return {
      index,
      range: {
        start: normalizePosition(entry.range.start),
        end: normalizePosition(entry.range.end),
      },
      newText,
    }
  })
}

/**
 * Apply validated UTF-16 text edits to decoded document text. Overlapping
 * non-empty ranges are rejected; zero-length inserts at the same position keep
 * the server's array order.
 */
export function applyTextEditsToText(snapshot, edits) {
  const text = typeof snapshot === "string" ? snapshot : snapshot.text
  const resolved = edits.map((edit) => {
    let start
    let end
    try {
      start = positionToOffset(snapshot, edit.range.start)
      end = positionToOffset(snapshot, edit.range.end)
    } catch {
      throw editError(LSP_EDIT_ERROR_CODES.INVALID, "the edit range is outside the document")
    }
    if (end < start) {
      throw editError(LSP_EDIT_ERROR_CODES.INVALID, "an edit range ends before it starts")
    }
    return { ...edit, start, end }
  })
  const sorted = [...resolved].sort((left, right) => {
    if (left.start !== right.start) return left.start - right.start
    if (left.end !== right.end) return left.end - right.end
    return left.index - right.index
  })
  let previous = undefined
  for (const edit of sorted) {
    if (previous && edit.start < previous.end) {
      throw editError(LSP_EDIT_ERROR_CODES.INVALID, "the server text edits overlap")
    }
    previous = edit
  }
  let output = text
  for (let index = sorted.length - 1; index >= 0; index -= 1) {
    const edit = sorted[index]
    output = `${output.slice(0, edit.start)}${edit.newText}${output.slice(edit.end)}`
  }
  return output
}

function validateNewName(newName) {
  if (
    typeof newName !== "string" ||
    newName.length === 0 ||
    Buffer.byteLength(newName, "utf8") > LSP_EDIT_LIMITS.maxNewNameBytes ||
    newName.includes("\u0000") ||
    /[\r\n]/.test(newName) ||
    hasUnpairedSurrogate(newName)
  ) {
    throw editError(LSP_EDIT_ERROR_CODES.INVALID, "newName must be a bounded single-line string")
  }
  return newName
}

/**
 * Flatten a server WorkspaceEdit into text documents, rejecting unsupported
 * forms (resource operations) instead of silently dropping them.
 */
export function flattenWorkspaceEdit(edit) {
  if (edit === null || edit === undefined) return []
  if (!isObject(edit)) {
    throw editError(LSP_EDIT_ERROR_CODES.INVALID, "the workspace edit is not an object")
  }
  const documents = []
  const push = (uri, edits) => {
    if (typeof uri !== "string" || !uri.startsWith("file:")) {
      throw editError(LSP_EDIT_ERROR_CODES.UNAUTHORIZED, "only file workspace edits are supported")
    }
    documents.push({ uri, edits: normalizeTextEdits(edits) })
  }
  if (isObject(edit.changes)) {
    for (const [uri, edits] of Object.entries(edit.changes)) push(uri, edits)
  }
  if (Array.isArray(edit.documentChanges)) {
    for (const change of edit.documentChanges) {
      if (!isObject(change)) {
        throw editError(LSP_EDIT_ERROR_CODES.INVALID, "a document change is not an object")
      }
      if (change.kind !== undefined && change.kind !== "edit") {
        throw editError(
          LSP_EDIT_ERROR_CODES.UNSUPPORTED,
          "resource workspace edit operations are not supported"
        )
      }
      if (!isObject(change.textDocument) || typeof change.textDocument.uri !== "string") {
        throw editError(LSP_EDIT_ERROR_CODES.INVALID, "a text document change has no URI")
      }
      if (change.edits !== undefined) push(change.textDocument.uri, change.edits)
    }
  }
  if (documents.length === 0) return []
  return documents
}

function documentPlanDigest(documents) {
  return sha256Hex(
    stableStringify(
      documents.map((document) => ({
        path: document.path,
        beforeHash: document.expectedHash,
        afterHash: document.afterHash,
        edits: document.edits,
      }))
    )
  )
}

function currentIdentityOf(stats) {
  return { dev: Number(stats.dev), ino: Number(stats.ino) }
}

function sameIdentity(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino)
}

function tokenRecordStatus(record, clock) {
  if (record.status !== "preview") return record.status
  if (record.expiresAt <= clock) return "expired"
  return "preview"
}

function toPublicOutcome(journal) {
  return {
    transactionId: journal.transactionId,
    phase: journal.phase,
    journalRevision: journal.journalRevision,
    ...(journal.outcome === undefined ? {} : { outcome: journal.outcome }),
    ...(journal.resolvedAt === undefined ? {} : { resolvedAt: journal.resolvedAt }),
    operations: journal.operations.map((operation) => ({
      id: operation.id,
      kind: operation.kind,
      state: operation.state,
      ...(operation.afterHash === undefined ? {} : { afterHash: operation.afterHash }),
    })),
    notifications: allNotificationIntents(journal).map((intent) => ({
      server: intent.server,
      state: intent.state,
    })),
    resyncRequired: [...(journal.resyncRequired ?? [])],
  }
}

/**
 * Create the edit engine for one root. The engine injects the authorized
 * document reader, the server notifier, adapter resolution, and write
 * suppression so this module never talks to a server directly except through
 * the supplied callback.
 */
export function createLspEdits({
  host,
  root,
  journal,
  clock = Date.now,
  limits = {},
  fault,
  resolveAdapter,
  readDocument,
  notifyServer,
  reloadServer,
  suppressWrites,
  preflight,
} = {}) {
  if (typeof root !== "string" || !path.isAbsolute(root)) {
    throw new TypeError("the LSP edit engine requires an absolute root")
  }
  if (!journal || typeof journal.withRootLock !== "function") {
    throw new TypeError("the LSP edit engine requires a durable transaction journal")
  }
  const canonicalRoot = path.resolve(root)
  const bounds = { ...LSP_EDIT_LIMITS, ...limits }
  const tokens = new Map()
  let disposed = false

  function runFault(stage, context) {
    if (typeof fault === "function") fault(stage, context)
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

  function sweepTokens() {
    const now = clock()
    for (const [key, record] of [...tokens]) {
      if (record.expiresAt <= now) tokens.delete(key)
    }
  }

  function bindPreviewRecord(record, invocation) {
    sweepTokens()
    const key = principalKey(invocation)
    const principalCount = [...tokens.values()].filter((entry) => entry.principalKey === key).length
    if (principalCount >= bounds.previewsPerPrincipal || tokens.size >= bounds.previewsPerEngine) {
      throw editError(
        LSP_EDIT_ERROR_CODES.CAPACITY,
        "the LSP preview token capacity is exhausted",
        {
          limit:
            principalCount >= bounds.previewsPerPrincipal
              ? bounds.previewsPerPrincipal
              : bounds.previewsPerEngine,
        }
      )
    }
    if (!record.approvedPaths.every((entry) => path.isAbsolute(entry))) {
      throw editError(LSP_EDIT_ERROR_CODES.INVALID, "preview paths must be absolute")
    }
    const stored = {
      ...record,
      principal: {
        host: invocation.principal.host,
        profileId: invocation.principal.profileId,
        sessionId: invocation.principal.sessionId,
        kind: invocation.principal.kind,
      },
      sessionId: invocation.principal.sessionId,
      principalKey: key,
      status: "preview",
    }
    tokens.set(record.tokenHash, stored)
    return stored
  }

  function adapterFor() {
    if (typeof resolveAdapter !== "function") return undefined
    return resolveAdapter()
  }

  /**
   * Build a text-edit preview from already-authorized documents. `documents`
   * entries are `{path, realPath, identity, parentIdentity, mode, contentHash,
   * snapshot, edits, afterText, afterHash}`.
   */
  function previewWorkspaceEdit({
    invocation,
    configGeneration,
    serverGeneration,
    action,
    documents,
    selected,
  }) {
    if (disposed) throw editError(LSP_EDIT_ERROR_CODES.INVALID, "the LSP edit engine is disposed")
    if (!isInvocationContext(invocation)) {
      throw editError(LSP_EDIT_ERROR_CODES.UNAUTHORIZED, "a preview requires a host invocation")
    }
    if (!Array.isArray(documents) || documents.length === 0) {
      throw editError(LSP_EDIT_ERROR_CODES.INVALID, "the edit produced no document change")
    }
    if (documents.length > bounds.maxDocuments) {
      throw editError(LSP_EDIT_ERROR_CODES.INVALID, "the edit touches too many documents")
    }
    const prepared = documents.map((document, index) => {
      if (!isObject(document) || typeof document.path !== "string") {
        throw editError(LSP_EDIT_ERROR_CODES.INVALID, "a preview document is invalid")
      }
      const afterBytes = Buffer.from(document.afterText, "utf8")
      if (afterBytes.length > bounds.maxNewTextBytes) {
        throw editError(LSP_EDIT_ERROR_CODES.INVALID, "the edited document is too large")
      }
      const afterHash = sha256Hex(afterBytes)
      return {
        id: `op-${index}`,
        path: path.resolve(document.path),
        expectedHash: document.contentHash,
        expectedIdentity: document.identity ?? null,
        mode: Number.isInteger(document.mode) ? document.mode & 0o7777 : 0o644,
        bytes: afterBytes,
        afterText: document.afterText,
        afterHash,
        edits: document.edits ?? null,
      }
    })
    const approvedPaths = [...new Set(prepared.map((entry) => entry.path))].sort()
    const editDigest = sha256Hex(
      stableStringify({
        documents: prepared.map((entry) => ({
          path: entry.path,
          beforeHash: entry.expectedHash,
          afterHash: entry.afterHash,
          edits: entry.edits,
        })),
      })
    )
    const token = randomBytes(32).toString("base64url")
    const tokenHash = sha256Hex(token)
    const transactionId = randomBytes(24).toString("hex")
    const expiresAt = clock() + bounds.previewTtlMs
    const record = {
      token,
      tokenHash,
      transactionId,
      action,
      root: canonicalRoot,
      configGeneration: configGeneration ?? null,
      serverGeneration: { ...(serverGeneration ?? {}) },
      editDigest,
      approvedPaths,
      documents: prepared,
      operationKind: "workspace-edit",
      notificationIntents: [],
      selected: { ...(selected ?? {}) },
      createdAt: clock(),
      expiresAt,
    }
    bindPreviewRecord(record, invocation)
    return {
      applyToken: token,
      transactionId,
      editDigest,
      approvedPaths,
      expiresAt,
      selectedServer: selected?.server,
      documents: prepared.map((entry) => ({
        path: entry.path,
        beforeHash: entry.expectedHash,
        afterHash: entry.afterHash,
        edits: entry.edits,
      })),
    }
  }

  /** Build a file-rename preview (no workspace write, no notification yet). */
  function previewFileRename({
    invocation,
    configGeneration,
    serverGeneration,
    source,
    sourceIdentity,
    sourceHash,
    sourceMode,
    destination,
    notificationIntents,
  }) {
    if (disposed) throw editError(LSP_EDIT_ERROR_CODES.INVALID, "the LSP edit engine is disposed")
    if (!isInvocationContext(invocation)) {
      throw editError(LSP_EDIT_ERROR_CODES.UNAUTHORIZED, "a preview requires a host invocation")
    }
    const approvedPaths = [path.resolve(source), path.resolve(destination)].sort()
    const editDigest = sha256Hex(
      stableStringify({
        kind: "rename",
        source: path.resolve(source),
        destination: path.resolve(destination),
        sourceHash,
        sourceIdentity: sourceIdentity ?? null,
        sourceMode: Number.isInteger(sourceMode) ? sourceMode & 0o7777 : null,
        configGeneration: configGeneration ?? null,
        serverGeneration: serverGeneration ?? {},
      })
    )
    const token = randomBytes(32).toString("base64url")
    const tokenHash = sha256Hex(token)
    const transactionId = randomBytes(24).toString("hex")
    const expiresAt = clock() + bounds.previewTtlMs
    const intents = (notificationIntents ?? []).map((server) => ({ server, state: "pending" }))
    const record = {
      token,
      tokenHash,
      transactionId,
      action: "rename_file",
      root: canonicalRoot,
      configGeneration: configGeneration ?? null,
      serverGeneration: { ...(serverGeneration ?? {}) },
      editDigest,
      approvedPaths,
      documents: [],
      operationKind: "file-rename",
      fileOperation: {
        source: path.resolve(source),
        destination: path.resolve(destination),
        expectedSourceIdentity: sourceIdentity ?? null,
        expectedSourceHash: sourceHash,
        mode: Number.isInteger(sourceMode) ? sourceMode & 0o7777 : 0o644,
      },
      notificationIntents: intents,
      selected: {},
      createdAt: clock(),
      expiresAt,
    }
    bindPreviewRecord(record, invocation)
    return {
      applyToken: token,
      transactionId,
      editDigest,
      approvedPaths,
      expiresAt,
      notificationIntents: intents.map((intent) => intent.server),
      fileOperation: {
        kind: "rename",
        source: path.resolve(source),
        destination: path.resolve(destination),
        sourceHash,
        sourceIdentity: sourceIdentity ?? null,
        sourceMode: Number.isInteger(sourceMode) ? sourceMode & 0o7777 : null,
        configGeneration: configGeneration ?? null,
        serverGeneration: { ...(serverGeneration ?? {}) },
      },
    }
  }

  function recordFromToken(token) {
    if (typeof token !== "string" || token.length < 16 || token.length > bounds.maxTokenBytes) {
      throw editError(LSP_EDIT_ERROR_CODES.TOKEN_INVALID, "the apply token is invalid")
    }
    const tokenHash = sha256Hex(token)
    const record = tokens.get(tokenHash)
    if (record) return { record, tokenHash }
    // After a restart the in-memory record is gone; the durable journal still
    // binds the token hash to the transaction identity.
    const journalRecord = journal.findByTokenHash(tokenHash)
    if (journalRecord) return { record: undefined, journalRecord, tokenHash }
    throw editError(LSP_EDIT_ERROR_CODES.TOKEN_INVALID, "the apply token is unknown")
  }

  function authorizeRecord(record, invocation) {
    if (!isInvocationContext(invocation)) {
      throw editError(LSP_EDIT_ERROR_CODES.UNAUTHORIZED, "an apply requires a host invocation")
    }
    if (
      record.principal?.host !== invocation.principal.host ||
      record.principal?.profileId !== invocation.principal.profileId ||
      record.principal?.sessionId !== invocation.principal.sessionId
    ) {
      throw editError(
        LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
        "the apply token belongs to a different principal"
      )
    }
    if (record.root !== canonicalRoot) {
      throw editError(LSP_EDIT_ERROR_CODES.UNAUTHORIZED, "the apply token has a different root")
    }
    if (invocation.trustedRoot !== undefined && record.root !== invocation.trustedRoot) {
      throw editError(LSP_EDIT_ERROR_CODES.UNAUTHORIZED, "the token root is not trusted")
    }
  }

  function authorizeJournal(journalRecord, invocation) {
    if (!isInvocationContext(invocation)) {
      throw editError(
        LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
        "an LSP transaction requires an invocation"
      )
    }
    if (
      journalRecord.principal.host !== invocation.principal.host ||
      journalRecord.principal.profileId !== invocation.principal.profileId
    ) {
      throw editError(LSP_EDIT_ERROR_CODES.NOT_FOUND, "No authorized LSP transaction exists")
    }
    if (
      invocation.trustedRoot !== undefined &&
      journalRecord.root !== path.resolve(invocation.trustedRoot)
    ) {
      throw editError(LSP_EDIT_ERROR_CODES.NOT_FOUND, "No authorized LSP transaction exists")
    }
    const sameSession = journalRecord.sessionId === invocation.principal.sessionId
    if (!sameSession && invocation.manageAll !== true) {
      throw editError(LSP_EDIT_ERROR_CODES.NOT_FOUND, "No authorized LSP transaction exists")
    }
    return true
  }

  function readCurrentOperation(operation, invocation) {
    const adapter = adapterFor()
    if (adapter?.supported === true) {
      return adapter.stat(operation.source, {
        invocation,
        readRoots: invocation?.trustedRoot ? [] : [],
      })
    }
    if (!isSecureFileReadSupported()) {
      throw editError(
        LSP_EDIT_ERROR_CODES.UNSUPPORTED,
        "this platform cannot provide a secure file read"
      )
    }
    try {
      const read = readAuthorizedFile(operation.source, invocation)
      return {
        exists: true,
        identity: read.identity,
        contentHash: read.contentHash,
        mode: read.mode,
      }
    } catch (error) {
      if (error instanceof LspPathError && error.code === LSP_PATH_ERROR_CODES.NOT_FOUND) {
        return { exists: false, identity: null }
      }
      throw error
    }
  }

  function currentMatches(operation, current) {
    if (
      !current.exists ||
      !sameIdentity(current.identity, operation.expectedIdentities?.source) ||
      current.contentHash !== operation.expectedHashes?.source
    ) {
      return false
    }
    return true
  }

  function assertCurrentState(record, invocation) {
    for (const document of record.documents) {
      let current
      try {
        const adapter = adapterFor()
        current = adapter?.supported
          ? adapter.stat(document.path, { invocation })
          : (() => {
              const read = readAuthorizedFile(document.path, invocation)
              return {
                exists: true,
                identity: read.identity,
                contentHash: read.contentHash,
                mode: read.mode,
              }
            })()
      } catch (error) {
        if (error instanceof LspPathError && error.code === LSP_PATH_ERROR_CODES.NOT_FOUND) {
          throw editError(
            LSP_EDIT_ERROR_CODES.STALE,
            "the document no longer exists after the preview"
          )
        }
        throw error
      }
      if (
        !current.exists ||
        current.contentHash !== document.expectedHash ||
        !sameIdentity(current.identity, document.expectedIdentity)
      ) {
        throw editError(
          LSP_EDIT_ERROR_CODES.STALE,
          "the document changed after the preview; request a new preview"
        )
      }
    }
    if (record.fileOperation) {
      const adapter = adapterFor()
      if (!adapter?.supported) {
        throw editError(
          LSP_EDIT_ERROR_CODES.UNSUPPORTED,
          "this host cannot prove a secure file mutation capability"
        )
      }
      const current = adapter.stat(record.fileOperation.source, { invocation })
      if (
        !current.exists ||
        current.contentHash !== record.fileOperation.expectedSourceHash ||
        !sameIdentity(current.identity, record.fileOperation.expectedSourceIdentity)
      ) {
        throw editError(LSP_EDIT_ERROR_CODES.STALE, "the source file changed after the preview")
      }
      const destination = adapter.stat(record.fileOperation.destination, { invocation })
      if (destination.exists) {
        throw editError(
          LSP_EDIT_ERROR_CODES.CONFLICT,
          "the rename destination already exists; refusing to overwrite"
        )
      }
    } else {
      const adapter = adapterFor()
      if (!adapter?.supported) {
        throw editError(
          LSP_EDIT_ERROR_CODES.UNSUPPORTED,
          "this host cannot prove a secure file mutation capability"
        )
      }
    }
  }

  function buildOperations(record) {
    if (record.fileOperation) {
      return [
        {
          id: "op-0",
          kind: "rename",
          source: record.fileOperation.source,
          destination: record.fileOperation.destination,
          expectedHashes: { source: record.fileOperation.expectedSourceHash, destination: null },
          expectedIdentities: {
            source: record.fileOperation.expectedSourceIdentity ?? null,
            destination: null,
          },
          mode: record.fileOperation.mode,
          state: "pending",
        },
      ]
    }
    return record.documents.map((document, index) => ({
      id: document.id ?? `op-${index}`,
      kind: "replace",
      source: document.path,
      expectedHashes: { source: document.expectedHash },
      expectedIdentities: { source: document.expectedIdentity ?? null },
      mode: document.mode,
      state: "pending",
    }))
  }

  function readTargetStatus(target, invocation) {
    const adapter = adapterFor()
    try {
      let current
      if (adapter?.supported === true) {
        current = adapter.stat(target, { invocation })
      } else {
        if (!isSecureFileReadSupported()) {
          return { state: "unreadable", exists: false, reason: "secure-read-unsupported" }
        }
        const read = readAuthorizedFile(target, invocation)
        current = {
          exists: true,
          identity: read.identity,
          contentHash: read.contentHash,
          mode: read.mode & 0o7777,
        }
      }
      if (!current?.exists) {
        return {
          state: "absent",
          exists: false,
          contentHash: null,
          identity: null,
          mode: null,
        }
      }
      return {
        state: "observed",
        exists: true,
        contentHash: current.contentHash,
        identity: current.identity,
        mode: Number.isInteger(current.mode) ? current.mode & 0o7777 : null,
      }
    } catch (error) {
      if (
        (error instanceof LspPathError && error.code === LSP_PATH_ERROR_CODES.NOT_FOUND) ||
        error?.code === "ENOENT" ||
        error?.code === "ENOTDIR"
      ) {
        return {
          state: "absent",
          exists: false,
          contentHash: null,
          identity: null,
          mode: null,
        }
      }
      return { state: "unreadable", exists: false, reason: "evidence-unreadable" }
    }
  }

  function sameObserved(observed, expectedHash, expectedIdentity, expectedMode) {
    if (!observed.exists) return false
    if (expectedHash !== undefined && observed.contentHash !== expectedHash) return false
    if (
      expectedIdentity !== undefined &&
      expectedIdentity !== null &&
      !sameIdentity(observed.identity, expectedIdentity)
    ) {
      return false
    }
    if (expectedMode !== undefined && expectedMode !== null && observed.mode !== expectedMode) {
      return false
    }
    return true
  }

  function sideState(
    observed,
    matchesBefore,
    matchesAfter,
    expectedAbsentBefore,
    expectedAbsentAfter
  ) {
    if (observed.state === "unreadable") return "unreadable"
    if (!observed.exists) {
      if (expectedAbsentBefore) return "before"
      if (expectedAbsentAfter) return "after"
      return "mismatch"
    }
    if (matchesAfter) return "after"
    if (matchesBefore) return "before"
    return "mismatch"
  }

  function classifyCurrent(journalRecord, invocation) {
    const states = []
    for (const operation of journalRecord.operations) {
      const sourceObserved = readTargetStatus(operation.source, invocation)
      const beforeHash = operation.expectedHashes?.source
      const beforeIdentity = operation.expectedIdentities?.source
      const beforeMode = operation.mode
      const afterHash = operation.afterHash
      const afterIdentity = operation.afterIdentity
      const beforeExpectedAbsent = operation.kind === "create" || beforeHash === null
      const afterExpectedAbsent = operation.kind === "delete"
      if (operation.kind === "rename") {
        const destinationObserved = readTargetStatus(operation.destination, invocation)
        const sourceBefore =
          beforeHash !== undefined &&
          sameObserved(sourceObserved, beforeHash, beforeIdentity, beforeMode)
        const sourceAfterAbsent = !sourceObserved.exists
        const sourceState =
          sourceObserved.state === "unreadable"
            ? "unreadable"
            : sourceAfterAbsent && operation.afterHash !== undefined
              ? "after-absent"
              : sourceBefore
                ? "before"
                : "mismatch"
        const destinationAfter =
          afterHash !== undefined &&
          sameObserved(destinationObserved, afterHash, afterIdentity, undefined)
        const destinationBeforeAbsent = !destinationObserved.exists
        const destinationState =
          destinationObserved.state === "unreadable"
            ? "unreadable"
            : destinationBeforeAbsent
              ? "absent"
              : destinationAfter
                ? "after"
                : "mismatch"
        let state
        if (sourceState === "unreadable" || destinationState === "unreadable") {
          state = "unreadable"
        } else if (sourceState === "after-absent" && destinationState === "after") {
          state = "after"
        } else if (sourceState === "before" && destinationState === "absent") {
          state = "before"
        } else {
          state = "mismatch"
        }
        states.push({
          id: operation.id,
          state,
          source: {
            state: sourceState,
            exists: sourceObserved.exists,
            contentHash: sourceObserved.contentHash,
            identity: sourceObserved.identity,
            mode: sourceObserved.mode,
          },
          destination: {
            state: destinationState,
            exists: destinationObserved.exists,
            contentHash: destinationObserved.contentHash,
            identity: destinationObserved.identity,
            mode: destinationObserved.mode,
          },
        })
        continue
      }
      const beforeMatches =
        beforeHash !== undefined &&
        sameObserved(sourceObserved, beforeHash, beforeIdentity, beforeMode)
      const afterMatches =
        afterHash !== undefined && sameObserved(sourceObserved, afterHash, afterIdentity, undefined)
      const state = sideState(
        sourceObserved,
        beforeMatches,
        afterMatches,
        beforeExpectedAbsent,
        afterExpectedAbsent
      )
      states.push({
        id: operation.id,
        state,
        source: {
          state,
          exists: sourceObserved.exists,
          contentHash: sourceObserved.contentHash,
          identity: sourceObserved.identity,
          mode: sourceObserved.mode,
        },
      })
    }
    return states
  }

  function recoveryOutcome(states) {
    if (states.some((entry) => entry.state === "unreadable")) return null
    if (states.every((entry) => entry.state === "after")) return "accepted-applied"
    if (states.every((entry) => entry.state === "before")) return "accepted-rollback"
    return "accepted-partial"
  }

  function requireAllNotificationsSettled(journalRecord) {
    const intents = allNotificationIntents(journalRecord)
    const pending = intents.filter(
      (intent) => intent.state !== "sent" && intent.state !== "resynced"
    )
    if (pending.length > 0 || (journalRecord.resyncRequired ?? []).length > 0) {
      throw editError(
        LSP_EDIT_ERROR_CODES.RECOVERY_REQUIRED,
        "the transaction still requires a server resync before it can resolve",
        {
          transactionId: journalRecord.transactionId,
          resyncRequired: [...(journalRecord.resyncRequired ?? [])],
        }
      )
    }
  }

  async function sendNotificationIntents(
    journalRecord,
    { lock, intents, invocation, reverse = false }
  ) {
    const field = reverse ? "reverseNotificationIntents" : "notificationIntents"
    const list = intents ?? journalRecord[field]
    for (let index = 0; index < list.length; index += 1) {
      const intent = list[index]
      if (intent.state === "sent" || intent.state === "resynced") continue
      journalRecord = journal.transition(
        journalRecord,
        (draft) => {
          const target = draft[field][index]
          if (target && target.state !== "sent" && target.state !== "resynced") {
            target.state = "pending"
          }
        },
        { lock }
      )
      runFault("before-notification", {
        transactionId: journalRecord.transactionId,
        server: intent.server,
      })
      let sent = false
      try {
        if (typeof notifyServer !== "function") throw new Error("no server notifier")
        await notifyServer(intent.server, journalRecord, { invocation, reverse })
        sent = true
      } catch {
        sent = false
      }
      runFault("after-notification", {
        transactionId: journalRecord.transactionId,
        server: intent.server,
        sent,
      })
      journalRecord = journal.transition(
        journalRecord,
        (draft) => {
          const target = draft[field][index]
          if (!target) return
          if (sent) {
            target.state = "sent"
          } else {
            target.state = "failed"
            if (!draft.resyncRequired.includes(intent.server)) {
              draft.resyncRequired.push(intent.server)
            }
          }
        },
        { lock }
      )
      runFault("after-notification-record", {
        transactionId: journalRecord.transactionId,
        server: intent.server,
      })
    }
    return { journal: journalRecord, changed: true }
  }

  async function executeApply(record, { invocation, grant, signal, tokenHash }) {
    const adapter = adapterFor()
    if (!adapter?.supported) {
      throw editError(
        LSP_EDIT_ERROR_CODES.UNSUPPORTED,
        "this host cannot prove a secure file mutation capability",
        { reason: adapter?.reason ?? "secure-mutation-capability" }
      )
    }
    if (record.selected?.unsupported === true) {
      throw editError(
        LSP_EDIT_ERROR_CODES.UNSUPPORTED,
        "this code action contains a command and cannot be applied"
      )
    }
    if (typeof preflight === "function") preflight(record)
    assertGrantBinding(grant, {
      invocation,
      request: { clock },
      tokenHash,
      record: { ...record, root: canonicalRoot },
    })
    const operations = buildOperations(record)
    const grantDigest = sha256Hex(
      stableStringify({
        tokenHash: grant.tokenHash,
        transactionId: grant.transactionId,
        editDigest: grant.editDigest,
        approvedPaths: grant.approvedPaths,
      })
    )

    /**
     * One apply under the per-root lock, decomposed into the durable phases it
     * sequences. Each helper owns exactly one transition group; the callback
     * reads as the phase order every observer depends on.
     */
    function assertNoBlockingTransactions(record) {
      const blockers = journal
        .list()
        .filter((entry) => entry.transactionId !== record.transactionId && blocksNewWrites(entry))
      if (blockers.length > 0) {
        throw editError(
          LSP_EDIT_ERROR_CODES.RECOVERY_REQUIRED,
          "another unresolved LSP transaction blocks new writes on this root",
          { transactionId: blockers[0].transactionId, phase: blockers[0].phase }
        )
      }
    }

    // A resolved journal is an idempotent replay of this token. An unresolved
    // one refuses a second apply without touching the workspace.
    function readExistingApplyJournal(record, tokenHash) {
      let existing
      try {
        existing = journal.load(record.transactionId)
      } catch {
        existing = undefined
      }
      if (!existing) return undefined
      if (isJournalResolved(existing)) {
        record.status = "consumed"
        tokens.delete(tokenHash)
        return {
          alreadyConsumed: true,
          transactionId: existing.transactionId,
          transaction: toPublicOutcome(existing),
        }
      }
      throw editError(
        LSP_EDIT_ERROR_CODES.ALREADY_CONSUMED,
        "the apply token is already consumed by an unresolved transaction",
        { transactionId: existing.transactionId, phase: existing.phase }
      )
    }

    function reserveApplyTransaction(lock) {
      const prepared = journal.reserve({
        transactionId: record.transactionId,
        tokenHash,
        principal: invocation.principal,
        sessionId: invocation.principal.sessionId,
        configGeneration: record.configGeneration,
        serverGeneration: record.serverGeneration,
        editDigest: record.editDigest,
        grantDigest,
        operationKind: record.operationKind,
        operations,
        notificationIntents: record.notificationIntents,
        selected: record.selected,
        lock,
      })
      return journal.transition(
        prepared,
        (draft) => {
          draft.phase = "authorized"
          draft.grantDigest = grantDigest
        },
        { lock }
      )
    }

    // Stage the after-image and backup for every document before the applying
    // transition. A crash here is provably mutation-free and startup cleans
    // these staging files.
    function stageDocumentImages(current, lock) {
      if (record.fileOperation) return current
      for (const document of record.documents) {
        const operation = current.operations.find((entry) => entry.source === document.path)
        if (!operation) continue
        current = stageDocumentImage(current, lock, { document, operation })
      }
      return current
    }

    function stageDocumentImage(current, lock, { document, operation }) {
      runFault("before-staging", { transactionId: current.transactionId, operation })
      const beforeRead = readVerifiedBeforeImage(document)
      const staged = adapter.stage({
        transactionId: current.transactionId,
        operationId: operation.id,
        filePath: operation.source,
        bytes: document.bytes,
        backupBytes: beforeRead.bytes,
        backupHash: document.expectedHash,
        backupIdentity: document.expectedIdentity,
        backupMode: document.mode,
        mode: document.mode,
        invocation,
      })
      current = journal.transition(
        current,
        (draft) => {
          const target = draft.operations.find((entry) => entry.id === operation.id)
          if (target) {
            target.state = "staged"
            target.stagingPath = staged.path ?? null
            target.stagingHash = staged.contentHash ?? null
            target.stagingIdentity = staged.identity ?? null
            target.stagingMode = staged.mode ?? document.mode
            target.backupPath = staged.backupPath ?? null
            target.backupHash = staged.backupHash ?? document.expectedHash
            target.backupIdentity = staged.backupIdentity ?? document.expectedIdentity
            target.backupMode = staged.backupMode ?? document.mode
          }
        },
        { lock }
      )
      assertStagedAfterImage(staged, document)
      runFault("after-staging", { transactionId: current.transactionId, operation })
      return current
    }

    function readVerifiedBeforeImage(document) {
      let beforeRead
      try {
        beforeRead = readAuthorizedFile(document.path, invocation)
      } catch {
        throw editError(
          LSP_EDIT_ERROR_CODES.STALE,
          "the document can no longer be read for its before-image"
        )
      }
      const beforeMode = Number.isInteger(beforeRead.mode)
        ? beforeRead.mode & 0o7777
        : document.mode
      if (
        beforeRead.contentHash !== document.expectedHash ||
        !sameIdentity(beforeRead.identity, document.expectedIdentity) ||
        beforeMode !== document.mode
      ) {
        throw editError(
          LSP_EDIT_ERROR_CODES.STALE,
          "the document before-image changed before staging"
        )
      }
      return beforeRead
    }

    function assertStagedAfterImage(staged, document) {
      if (typeof staged.path !== "string") return
      let stagedRead
      try {
        stagedRead = readAuthorizedFile(staged.path, invocation)
      } catch {
        throw editError(
          LSP_EDIT_ERROR_CODES.UNSUPPORTED,
          "the staged after-image cannot be read securely"
        )
      }
      const stagedMode = Number.isInteger(stagedRead.mode)
        ? stagedRead.mode & 0o7777
        : document.mode
      if (
        stagedRead.contentHash !== staged.contentHash ||
        !sameIdentity(stagedRead.identity, staged.identity) ||
        stagedMode !== (Number.isInteger(staged.mode) ? staged.mode : document.mode)
      ) {
        throw editError(
          LSP_EDIT_ERROR_CODES.UNSUPPORTED,
          "the staged after-image does not match its reported evidence"
        )
      }
      if (stagedRead.contentHash !== document.afterHash || stagedMode !== document.mode) {
        throw editError(
          LSP_EDIT_ERROR_CODES.CONFLICT,
          "the staged after-image does not match the previewed result"
        )
      }
    }

    // Token and grant are consumed atomically with this durable transition.
    function beginApplying(current, lock) {
      const next = journal.transition(
        current,
        (draft) => {
          draft.phase = "applying"
          draft.selected = { ...(draft.selected ?? {}), consumedAt: clock() }
        },
        { lock }
      )
      record.status = "consumed"
      return next
    }

    function applyAllOperations(current, { lock, signal }) {
      let failedOperations = 0
      for (const operation of current.operations) {
        if (signal?.aborted) {
          current = journal.transition(
            current,
            (draft) => {
              draft.phase = "recovery_required"
              draft.recoveryReason = "aborted-after-mutation"
            },
            { lock }
          )
          throw editError(
            LSP_EDIT_ERROR_CODES.CANCELLED,
            "the apply was cancelled after mutation started",
            { transactionId: current.transactionId, phase: current.phase }
          )
        }
        try {
          current = applyOneOperation(current, operation, lock)
        } catch (error) {
          // A simulated crash proves nothing about the workspace, so it must
          // escape before any failure evidence is recorded.
          if (error?.simulatedCrash === true) throw error
          failedOperations += 1
          current = journal.transition(
            current,
            (draft) => {
              const target = draft.operations.find((entry) => entry.id === operation.id)
              if (target) target.state = "failed"
            },
            { lock }
          )
          if (signal?.aborted) throw error
        }
      }
      return { current, failedOperations }
    }

    function applyOneOperation(current, operation, lock) {
      const document = record.documents.find((entry) => entry.path === operation.source)
      current = journal.transition(
        current,
        (draft) => {
          const target = draft.operations.find((entry) => entry.id === operation.id)
          if (target) target.state = "applying"
        },
        { lock }
      )
      runFault("before-mutation", { transactionId: current.transactionId, operation })
      const applied = applyOperationMutation(operation, document)
      runFault("after-mutation", { transactionId: current.transactionId, operation })
      current = journal.transition(
        current,
        (draft) => {
          const target = draft.operations.find((entry) => entry.id === operation.id)
          if (target) {
            target.state = "applied"
            target.afterHash = applied.contentHash ?? document?.afterHash
            target.afterIdentity = applied.identity ?? applied.destinationIdentity ?? null
          }
        },
        { lock }
      )
      runFault("after-mutation-record", { transactionId: current.transactionId, operation })
      return current
    }

    function applyOperationMutation(operation, document) {
      if (operation.kind === "rename") {
        return adapter.applyRename({
          source: operation.source,
          destination: operation.destination,
          expectedSourceIdentity: operation.expectedIdentities.source,
          expectedSourceHash: operation.expectedHashes.source,
          invocation,
        })
      }
      if (operation.kind === "create") {
        return adapter.applyCreate({
          filePath: operation.source,
          bytes: document.bytes,
          mode: operation.mode,
          invocation,
        })
      }
      if (operation.kind === "delete") {
        return adapter.applyUnlink({
          filePath: operation.source,
          expectedIdentity: operation.expectedIdentities.source,
          expectedHash: operation.expectedHashes.source,
          invocation,
        })
      }
      return adapter.applyReplace({
        filePath: operation.source,
        bytes: document.bytes,
        mode: document.mode,
        expectedIdentity: operation.expectedIdentities.source,
        expectedHash: operation.expectedHashes.source,
        invocation,
      })
    }

    // A writethrough failure gates the root: the durable journal records why and
    // the original engine error is rethrown unchanged.
    function recordWritethrough(current, lock) {
      if (typeof suppressWrites !== "function") return current
      const changedPaths = current.operations.map((operation) => operation.source)
      try {
        suppressWrites(changedPaths, {
          transactionId: current.transactionId,
          invocation,
          operations: current.operations,
        })
        return current
      } catch (error) {
        const affectedServers = Array.isArray(error.resyncRequired)
          ? error.resyncRequired.filter((entry) => typeof entry === "string")
          : []
        journal.transition(
          current,
          (draft) => {
            draft.phase = "recovery_required"
            draft.recoveryReason = "writethrough-evidence-mismatch"
            if (!Array.isArray(draft.resyncRequired)) draft.resyncRequired = []
            for (const server of affectedServers) {
              if (!draft.resyncRequired.includes(server)) {
                draft.resyncRequired.push(server)
              }
            }
            draft.selected = {
              ...(draft.selected ?? {}),
              writethroughFailure: {
                servers: affectedServers,
                at: clock(),
              },
            }
          },
          { lock }
        )
        throw error
      }
    }

    function recordCompletionPhase(current, lock, failedOperations) {
      return journal.transition(
        current,
        (draft) => {
          draft.phase = failedOperations === 0 ? "applied" : "partial"
          if (failedOperations > 0) draft.recoveryReason = "operation-failed"
        },
        { lock }
      )
    }

    // Unresolved notifications keep the root gated; recovery is required.
    function finalizeApply(current, lock) {
      try {
        requireAllNotificationsSettled(current)
        const outcome =
          current.phase === "partial"
            ? "accepted-partial"
            : current.notificationIntents.some((intent) => intent.state === "resynced")
              ? "accepted-applied"
              : "accepted-applied"
        const resolved = journal.transition(
          current,
          (draft) => {
            draft.phase = "resolved"
            draft.outcome = outcome
            draft.resolvedAt = clock()
            draft.resyncRequired = []
          },
          { lock }
        )
        record.status = "retired"
        tokens.delete(tokenHash)
        return resolved
      } catch (error) {
        if (!(error instanceof LspEditError)) throw error
        return current
      }
    }

    async function applyUnderRootLock(lock) {
      const tenure = adapter.beginTenure({
        transactionId: record.transactionId,
        paths: [
          ...record.documents.map((document) => document.path),
          ...(record.fileOperation
            ? [record.fileOperation.source, record.fileOperation.destination]
            : []),
        ],
      })
      try {
        // Re-validate only under the per-root transaction tenure. A concurrent
        // writer cannot change a file between this check and the first mutation.
        assertCurrentState(record, invocation)
        assertNoBlockingTransactions(record)
        const existing = readExistingApplyJournal(record, tokenHash)
        if (existing) return existing

        let current = reserveApplyTransaction(lock)
        if (signal?.aborted) {
          return abortPristine(current, { lock, tokenHash, record })
        }

        current = stageDocumentImages(current, lock)
        if (signal?.aborted) {
          return abortPristine(current, { lock, tokenHash, record })
        }

        current = beginApplying(current, lock)
        const applied = applyAllOperations(current, { lock, signal })
        current = applied.current
        current = recordWritethrough(current, lock)
        current = recordCompletionPhase(current, lock, applied.failedOperations)

        if (record.notificationIntents.length > 0 && applied.failedOperations === 0) {
          const sent = await sendNotificationIntents(current, { lock, invocation })
          current = sent.journal
        }

        runFault("before-finalize", { transactionId: current.transactionId })
        current = finalizeApply(current, lock)

        runFault("after-terminal-fsync", {
          transactionId: current.transactionId,
          phase: current.phase,
        })
        return {
          alreadyConsumed: false,
          transactionId: current.transactionId,
          transaction: toPublicOutcome(current),
        }
      } finally {
        adapter.endTenure()
      }
    }

    return journal.withRootLock(applyUnderRootLock)
  }

  function abortPristine(current, { lock, tokenHash, record }) {
    if (current.notificationIntents.length > 0) {
      const next = journal.transition(
        current,
        (draft) => {
          draft.phase = "recovery_required"
          draft.recoveryReason = "aborted-with-notification-intents"
        },
        { lock }
      )
      record.status = "retired"
      return {
        aborted: false,
        transactionId: next.transactionId,
        transaction: toPublicOutcome(next),
      }
    }
    const adapter = adapterFor()
    if (adapter?.supported) adapter.cleanup?.(current.transactionId)
    const next = journal.transition(
      current,
      (draft) => {
        draft.phase = "rolled_back"
        draft.outcome = "aborted-before-mutation"
        draft.resolvedAt = clock()
        draft.resyncRequired = []
        for (const operation of draft.operations) {
          if (operation.state !== "applied") operation.state = "rolled_back"
        }
      },
      { lock }
    )
    record.status = "aborted"
    return {
      aborted: true,
      abortedBeforeMutation: true,
      transactionId: next.transactionId,
      transaction: toPublicOutcome(next),
    }
  }

  async function applyWorkspaceEdit(token, { invocation, grant, signal } = {}) {
    if (disposed) throw editError(LSP_EDIT_ERROR_CODES.INVALID, "the LSP edit engine is disposed")
    const { record, journalRecord, tokenHash } = recordFromToken(token)
    if (!record) {
      authorizeJournal(journalRecord, invocation)
      if (isJournalResolved(journalRecord)) {
        return {
          alreadyConsumed: true,
          transactionId: journalRecord.transactionId,
          transaction: toPublicOutcome(journalRecord),
        }
      }
      throw editError(
        LSP_EDIT_ERROR_CODES.ALREADY_CONSUMED,
        "the apply token was consumed by an unresolved transaction; use recovery",
        { transactionId: journalRecord.transactionId, phase: journalRecord.phase }
      )
    }
    authorizeRecord(record, invocation)
    const status = tokenRecordStatus(record, clock())
    if (status === "expired") {
      tokens.delete(tokenHash)
      throw editError(LSP_EDIT_ERROR_CODES.TOKEN_EXPIRED, "the preview token has expired")
    }
    if (status === "aborted") {
      const existing = journal.load(record.transactionId)
      return {
        alreadyConsumed: true,
        aborted: true,
        abortedBeforeMutation: true,
        transactionId: existing.transactionId,
        transaction: toPublicOutcome(existing),
      }
    }
    if (status === "consumed" || status === "retired") {
      const existing = journal.load(record.transactionId)
      if (isJournalResolved(existing)) {
        return {
          alreadyConsumed: true,
          aborted: existing.outcome === "aborted-before-mutation",
          transactionId: existing.transactionId,
          transaction: toPublicOutcome(existing),
        }
      }
      throw editError(
        LSP_EDIT_ERROR_CODES.ALREADY_CONSUMED,
        "the apply token is already consumed",
        { transactionId: existing.transactionId, phase: existing.phase }
      )
    }
    return executeApply(record, { invocation, grant, signal, tokenHash })
  }

  async function applyFileRename(token, { invocation, grant, signal } = {}) {
    return applyWorkspaceEdit(token, { invocation, grant, signal })
  }

  function findJournalByRequest({ transactionId, applyToken }) {
    if (transactionId !== undefined) return journal.load(transactionId)
    if (applyToken !== undefined) {
      const tokenHash = sha256Hex(applyToken)
      const record = tokens.get(tokenHash)
      if (record) {
        try {
          return journal.load(record.transactionId)
        } catch {
          throw editError(LSP_EDIT_ERROR_CODES.NOT_FOUND, "No LSP transaction exists")
        }
      }
      const found = journal.findByTokenHash(tokenHash)
      if (!found) throw editError(LSP_EDIT_ERROR_CODES.NOT_FOUND, "No LSP transaction exists")
      return found
    }
    throw editError(
      LSP_EDIT_ERROR_CODES.INVALID,
      "recovery inspect requires a transaction id or apply token"
    )
  }

  function inspectRecovery({ invocation, transactionId, applyToken }) {
    const found = findJournalByRequest({ transactionId, applyToken })
    authorizeJournal(found, invocation)
    let current = []
    try {
      current = classifyCurrent(found, invocation)
    } catch {
      current = found.operations.map((operation) => ({
        id: operation.id,
        exists: false,
        state: "unknown",
      }))
    }
    const dto = sanitizeTransaction(found, { current })
    dto.journalRevision = found.journalRevision
    dto.recoveryGrantDigest = journalRevisionDigest(found)
    dto.notifications = allNotificationIntents(found).map((intent) => ({
      server: intent.server,
      state: intent.state,
    }))
    const reportBytes = Buffer.from(JSON.stringify({ ...dto, artifacts: [] }), "utf8")
    dto.artifacts = [
      {
        schemaVersion: 1,
        id: sha256Hex(
          stableStringify({
            transactionId: found.transactionId,
            journalRevision: found.journalRevision,
            phase: found.phase,
          })
        ),
        mediaType: "application/json",
        sha256: sha256Hex(reportBytes),
        sourceBytes: reportBytes.length,
        storedBytes: reportBytes.length,
        complete: true,
      },
    ]
    return dto
  }

  function currentHashesForGrant(found, invocation) {
    return classifyCurrent(found, invocation)
  }

  function assertRecoveryEvidence(grant, found, states, invocation) {
    const identityEqual = (left, right) => {
      if (left === null || left === undefined) return right === null || right === undefined
      if (right === null || right === undefined) return false
      return Number(left.dev) === Number(right.dev) && Number(left.ino) === Number(right.ino)
    }
    const sameValue = (left, right) =>
      (left === undefined ? null : left) === (right === undefined ? null : right)
    const sameSide = (expected, actual) => {
      if (!isObject(expected) || !isObject(actual)) return false
      return (
        expected.state === actual.state &&
        (expected.exists === true) === (actual.exists === true) &&
        sameValue(expected.contentHash, actual.contentHash) &&
        identityEqual(expected.identity, actual.identity) &&
        sameValue(expected.mode, actual.mode)
      )
    }
    const byId = (entries) => {
      if (!Array.isArray(entries)) return new Map()
      return new Map(
        entries
          .filter((entry) => isObject(entry) && typeof entry.id === "string")
          .map((entry) => [entry.id, entry])
      )
    }
    const expectedCurrent = byId(grant.currentHashes)
    if (expectedCurrent.size !== found.operations.length) {
      throw editError(
        LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
        "the recovery grant does not carry complete current evidence for every operation"
      )
    }
    const actualById = new Map(states.map((entry) => [entry.id, entry]))
    for (const operation of found.operations) {
      const expected = expectedCurrent.get(operation.id)
      const actual = actualById.get(operation.id)
      if (!expected || !actual) {
        throw editError(
          LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
          "the recovery grant has no evidence for an operation"
        )
      }
      if (!sameSide(expected.source, actual.source)) {
        throw editError(
          LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
          "the recovery grant's current source evidence is stale"
        )
      }
      if (operation.kind === "rename" && !sameSide(expected.destination, actual.destination)) {
        throw editError(
          LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
          "the recovery grant's current destination evidence is stale"
        )
      }
    }
    const expectedIdentities = byId(grant.expectedIdentities)
    if (expectedIdentities.size !== found.operations.length) {
      throw editError(
        LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
        "the recovery grant does not carry complete durable identity evidence for every operation"
      )
    }
    for (const operation of found.operations) {
      const expected = expectedIdentities.get(operation.id)
      if (!expected) {
        throw editError(
          LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
          "the recovery grant has no durable identity evidence for an operation"
        )
      }
      const beforeHash = expected.beforeHash ?? expected.expectedHash
      const beforeIdentity = expected.beforeIdentity ?? expected.expectedIdentity
      const beforeMode = expected.beforeMode ?? expected.mode
      if (
        beforeHash !== (operation.expectedHashes?.source ?? null) ||
        !identityEqual(beforeIdentity, operation.expectedIdentities?.source ?? null) ||
        (beforeMode !== undefined && Number(beforeMode) !== Number(operation.mode)) ||
        (expected.afterHash ?? null) !== (operation.afterHash ?? null) ||
        !identityEqual(expected.afterIdentity, operation.afterIdentity ?? null) ||
        expected.source !== relativeJournalPath(found.root, operation.source) ||
        (operation.kind === "rename" &&
          expected.destination !== relativeJournalPath(found.root, operation.destination))
      ) {
        throw editError(
          LSP_EDIT_ERROR_CODES.UNAUTHORIZED,
          "the recovery grant's durable identity evidence is stale"
        )
      }
    }
    return true
  }

  function expectedIdentitiesForGrant(found) {
    return found.operations.map((operation) => ({
      id: operation.id,
      source: relativeJournalPath(found.root, operation.source),
      ...(operation.destination === undefined
        ? {}
        : { destination: relativeJournalPath(found.root, operation.destination) }),
      beforeHash: operation.expectedHashes?.source ?? null,
      beforeIdentity: operation.expectedIdentities?.source ?? null,
      beforeMode: operation.mode,
      afterHash: operation.afterHash ?? null,
      afterIdentity: operation.afterIdentity ?? null,
    }))
  }

  async function decideRecovery({ invocation, grant, transactionId, decision, signal } = {}) {
    const found = journal.load(transactionId)
    authorizeJournal(found, invocation)
    if (isJournalResolved(found)) {
      return { transaction: toPublicOutcome(found), alreadyResolved: true }
    }
    assertRecoveryGrantBinding(grant, {
      invocation,
      request: { decision, clock },
      journal: found,
    })
    const adapter = adapterFor()
    if (!adapter?.supported) {
      throw editError(
        LSP_EDIT_ERROR_CODES.UNSUPPORTED,
        "this host cannot prove the secure mutation capability required for recovery",
        { transactionId: found.transactionId }
      )
    }
    if (signal?.aborted) throw editError(LSP_EDIT_ERROR_CODES.CANCELLED, "recovery was cancelled")
    return journal.withRootLock(async (lock) => {
      let current = journal.load(transactionId)
      if (isJournalResolved(current)) {
        return { transaction: toPublicOutcome(current), alreadyResolved: true }
      }
      const tenure = adapter.beginTenure({
        transactionId,
        paths: current.operations.flatMap((operation) => [
          operation.source,
          ...(operation.destination === undefined ? [] : [operation.destination]),
        ]),
      })
      try {
        // Re-run the complete revision/decision/principal binding against the
        // record actually loaded under root tenure.
        assertRecoveryGrantBinding(grant, {
          invocation,
          request: { decision, clock },
          journal: current,
        })
        const states = classifyCurrent(current, invocation)
        assertRecoveryEvidence(grant, current, states, invocation)
        if (decision === "accept") {
          if (states.some((entry) => entry.state === "unreadable")) {
            throw editError(
              LSP_EDIT_ERROR_CODES.UNSUPPORTED,
              "the recovery evidence cannot be read; the transaction remains unresolved",
              { transactionId: current.transactionId, phase: current.phase }
            )
          }
          requireAllNotificationsSettled(current)
          const outcome = recoveryOutcome(states)
          if (outcome === null) {
            throw editError(
              LSP_EDIT_ERROR_CODES.RECOVERY_REQUIRED,
              "the recovery evidence is not conclusive",
              { transactionId: current.transactionId }
            )
          }
          if (current.phase === "rollback_failed" && outcome === "accepted-partial") {
            throw editError(
              LSP_EDIT_ERROR_CODES.RECOVERY_REQUIRED,
              "a rollback_failed transaction cannot be accepted as partial without proven before/after evidence",
              { transactionId: current.transactionId }
            )
          }
          current = journal.transition(
            current,
            (draft) => {
              draft.phase = "resolved"
              draft.outcome = outcome
              draft.resolvedAt = clock()
              draft.resyncRequired = []
              for (const state of states) {
                const operation = draft.operations.find((entry) => entry.id === state.id)
                if (!operation) continue
                if (state.state === "before") operation.state = "rolled_back"
                else if (state.state === "after") operation.state = "applied"
                // mismatch/unreadable evidence never rewrites a durable state.
              }
            },
            { lock }
          )
          tokens.delete(current.tokenHash)
          return { transaction: toPublicOutcome(current), alreadyResolved: false }
        }

        // Rollback is journaled before the first destructive syscall. A crash in
        // this window is an in-progress rollback, never a forward-only applied
        // transaction.
        if (current.phase === "rollback_failed") {
          throw editError(
            LSP_EDIT_ERROR_CODES.ROLLBACK_FAILED,
            "this transaction already has a failed rollback; inspect and accept proven evidence",
            { transactionId: current.transactionId, phase: current.phase }
          )
        }
        if ((current.resyncRequired ?? []).length > 0) {
          throw editError(
            LSP_EDIT_ERROR_CODES.RECOVERY_REQUIRED,
            "server resync is required before rollback can continue",
            {
              transactionId: current.transactionId,
              resyncRequired: [...current.resyncRequired],
            }
          )
        }
        if (states.some((entry) => entry.state === "unreadable")) {
          throw editError(
            LSP_EDIT_ERROR_CODES.UNSUPPORTED,
            "the durable recovery evidence cannot be read; rollback is refused",
            { transactionId: current.transactionId }
          )
        }
        if (states.some((entry) => entry.state === "mismatch")) {
          throw editError(
            LSP_EDIT_ERROR_CODES.RECOVERY_REQUIRED,
            "the durable before/after evidence does not match the filesystem; rollback is refused",
            { transactionId: current.transactionId }
          )
        }

        const reverseIntents = buildReverseIntents(current)
        const rollbackOps = current.operations.filter(
          (operation) => states.find((entry) => entry.id === operation.id)?.state !== "before"
        )
        current = journal.transition(
          current,
          (draft) => {
            draft.phase = "rolling_back"
            draft.recoveryReason = "rollback-in-progress"
            draft.reverseNotificationIntents = reverseIntents
            for (const operation of draft.operations) {
              if (rollbackOps.some((entry) => entry.id === operation.id)) {
                operation.state = "rolling_back"
              } else if (states.find((entry) => entry.id === operation.id)?.state === "before") {
                operation.state = "rolled_back"
              }
            }
            const priorReverseSync =
              Number.isFinite(draft.selected?.reverseSyncRevision) ||
              Number.isFinite(draft.selected?.preRollbackSyncRevision)
            if (Number.isFinite(draft.selected?.reverseSyncRevision)) {
              delete draft.selected.reverseSyncRevision
            }
            if (Number.isFinite(draft.selected?.preRollbackSyncRevision)) {
              delete draft.selected.preRollbackSyncRevision
            }
            if (rollbackOps.length > 0 && priorReverseSync) {
              for (const intent of draft.reverseNotificationIntents) {
                if (!draft.resyncRequired.includes(intent.server)) {
                  draft.resyncRequired.push(intent.server)
                }
              }
            }
          },
          { lock }
        )
        runFault("after-rollback-intent", { transactionId: current.transactionId })

        let failed = false
        for (const operation of rollbackOps) {
          const operationState = states.find((entry) => entry.id === operation.id)
          try {
            runFault("before-rollback", { transactionId: current.transactionId, operation })
            if (operation.kind === "rename") {
              adapter.applyRename({
                source: operation.destination,
                destination: operation.source,
                expectedSourceIdentity: operation.afterIdentity,
                expectedSourceHash: operation.afterHash,
                invocation,
              })
            } else if (operation.kind === "create") {
              adapter.applyUnlink({
                filePath: operation.source,
                expectedIdentity: operation.afterIdentity,
                expectedHash: operation.afterHash,
                invocation,
              })
            } else if (operation.kind === "delete") {
              const backup = readBackupBytes(operation, invocation)
              adapter.applyCreate({
                filePath: operation.source,
                bytes: backup.bytes,
                mode: backup.mode,
                invocation,
              })
            } else {
              const backup = readBackupBytes(operation, invocation)
              adapter.applyReplace({
                filePath: operation.source,
                bytes: backup.bytes,
                mode: backup.mode,
                expectedIdentity: operation.afterIdentity ?? operation.expectedIdentities.source,
                expectedHash: operation.afterHash,
                invocation,
              })
            }
            runFault("after-rollback-mutation", {
              transactionId: current.transactionId,
              operation,
            })
            current = journal.transition(
              current,
              (draft) => {
                const target = draft.operations.find((entry) => entry.id === operation.id)
                if (target) target.state = "rolled_back"
              },
              { lock }
            )
            runFault("after-rollback-record", {
              transactionId: current.transactionId,
              operation,
            })
          } catch (error) {
            if (error?.simulatedCrash === true) throw error
            failed = true
            current = journal.transition(
              current,
              (draft) => {
                const target = draft.operations.find((entry) => entry.id === operation.id)
                if (target) target.state = "rollback_failed"
                draft.phase = "rollback_failed"
                draft.recoveryReason = "rollback-failed"
              },
              { lock }
            )
            break
          }
        }
        if (failed) {
          throw editError(
            LSP_EDIT_ERROR_CODES.ROLLBACK_FAILED,
            "the rollback could not restore every operation",
            { transactionId: current.transactionId, phase: current.phase }
          )
        }
        current = journal.transition(
          current,
          (draft) => {
            draft.phase = "rolled_back"
            draft.selected = {
              ...(draft.selected ?? {}),
              rollbackDecision: { digest: grant.journalRevision, at: clock() },
            }
          },
          { lock }
        )
        const sent = await sendNotificationIntents(current, {
          lock,
          intents: current.reverseNotificationIntents,
          invocation,
          reverse: true,
        })
        current = sent.journal
        runFault("after-rollback-notifications", {
          transactionId: current.transactionId,
        })
        const afterStates = classifyCurrent(current, invocation)
        if (afterStates.some((entry) => entry.state === "unreadable")) {
          current = journal.transition(
            current,
            (draft) => {
              draft.phase = "recovery_required"
              draft.recoveryReason = "rollback-evidence-unreadable"
            },
            { lock }
          )
          throw editError(
            LSP_EDIT_ERROR_CODES.RECOVERY_REQUIRED,
            "the post-rollback evidence cannot be read",
            { transactionId: current.transactionId, phase: current.phase }
          )
        }
        const outcome = recoveryOutcome(afterStates)
        if (outcome === null) {
          throw editError(
            LSP_EDIT_ERROR_CODES.RECOVERY_REQUIRED,
            "the post-rollback evidence is not conclusive",
            { transactionId: current.transactionId }
          )
        }
        let resolved = false
        try {
          requireAllNotificationsSettled(current)
          current = journal.transition(
            current,
            (draft) => {
              draft.phase = "resolved"
              draft.outcome = outcome
              draft.resolvedAt = clock()
              draft.resyncRequired = []
            },
            { lock }
          )
          tokens.delete(current.tokenHash)
          resolved = true
        } catch (error) {
          if (!(error instanceof LspEditError)) throw error
        }
        if (!resolved) {
          // Keep the truthful, unresolved rolled_back record and its surviving
          // reverse intents; a later resync + decision can finish it.
          current = journal.transition(
            current,
            (draft) => {
              draft.phase = "rolled_back"
              draft.recoveryReason = "notification-resync-required"
              if (!Array.isArray(draft.resyncRequired)) draft.resyncRequired = []
              for (const intent of allNotificationIntents(draft)) {
                if (intent.state !== "sent" && intent.state !== "resynced") {
                  if (!draft.resyncRequired.includes(intent.server)) {
                    draft.resyncRequired.push(intent.server)
                  }
                }
              }
            },
            { lock }
          )
        }
        return { transaction: toPublicOutcome(current), alreadyResolved: false }
      } finally {
        adapter.endTenure()
      }
    })
  }

  function buildReverseIntents(journalRecord) {
    const existing = journalRecord.reverseNotificationIntents ?? []
    const byServer = new Map(existing.map((intent) => [intent.server, intent]))
    for (const intent of journalRecord.notificationIntents) {
      if (intent.state !== "sent" && intent.state !== "resynced") continue
      if (!byServer.has(intent.server)) {
        byServer.set(intent.server, { server: intent.server, state: "pending" })
      }
    }
    return [...byServer.values()].sort((left, right) => left.server.localeCompare(right.server))
  }

  function readBackupBytes(operation, invocation) {
    const candidate = operation.backupPath
    if (typeof candidate !== "string") {
      throw editError(
        LSP_EDIT_ERROR_CODES.UNSUPPORTED,
        "the durable before-image required for rollback is unavailable"
      )
    }
    let read
    try {
      read = readAuthorizedFile(candidate, invocation)
    } catch {
      throw editError(
        LSP_EDIT_ERROR_CODES.UNSUPPORTED,
        "the durable before-image cannot be read securely"
      )
    }
    const mode = Number.isInteger(read.mode) ? read.mode & 0o7777 : operation.backupMode
    if (
      (operation.backupHash !== undefined && read.contentHash !== operation.backupHash) ||
      (operation.backupIdentity !== undefined &&
        !sameIdentity(read.identity, operation.backupIdentity)) ||
      (operation.backupMode !== undefined && mode !== operation.backupMode)
    ) {
      throw editError(
        LSP_EDIT_ERROR_CODES.UNSUPPORTED,
        "the durable before-image does not match its journaled evidence"
      )
    }
    return { bytes: read.bytes, mode: mode ?? operation.mode }
  }

  async function resyncTransaction({ invocation, transactionId, servers }) {
    const found = journal.load(transactionId)
    authorizeJournal(found, invocation)
    if (isJournalResolved(found)) {
      return { transaction: toPublicOutcome(found), alreadyResolved: true }
    }
    return journal.withRootLock(async (lock) => {
      let current = journal.load(transactionId)
      const targets =
        Array.isArray(servers) && servers.length > 0 ? servers : current.resyncRequired
      if (targets.length === 0) {
        return {
          transaction: toPublicOutcome(current),
          resync: { synchronized: true, servers: [] },
        }
      }
      const states = classifyCurrent(current, invocation)
      if (states.some((entry) => entry.state === "unreadable")) {
        return {
          transaction: toPublicOutcome(current),
          resync: {
            synchronized: false,
            servers: [],
            failures: [{ reason: "evidence-unreadable" }],
          },
        }
      }
      const affectedPaths = current.operations.flatMap((operation) => [
        operation.source,
        ...(operation.destination === undefined ? [] : [operation.destination]),
      ])
      const expectedAbsent = []
      for (const state of states) {
        const operation = current.operations.find((entry) => entry.id === state.id)
        if (!operation || operation.kind !== "rename") continue
        if (state.state === "after") expectedAbsent.push(operation.source)
        if (state.state === "before") expectedAbsent.push(operation.destination)
      }
      const evidence = []
      for (const server of targets) {
        if (typeof reloadServer !== "function") {
          evidence.push({
            server,
            synchronized: false,
            failures: [{ reason: "no-resync-capability" }],
          })
          continue
        }
        try {
          evidence.push(
            await reloadServer(server, {
              invocation,
              transactionId,
              affectedPaths,
              expectedAbsent,
            })
          )
        } catch {
          evidence.push({
            server,
            synchronized: false,
            failures: [{ reason: "resync-failed" }],
          })
        }
      }
      const synchronizedServers = evidence
        .filter((entry) => entry.synchronized === true)
        .map((entry) => entry.server)
      const rollbackComplete = current.operations.every(
        (operation) => operation.state === "rolled_back"
      )
      if (synchronizedServers.length > 0) {
        current = journal.transition(
          current,
          (draft) => {
            let markedReverse = false
            for (const server of synchronizedServers) {
              for (const intent of draft.notificationIntents) {
                if (intent.server === server && intent.state !== "sent") {
                  intent.state = "resynced"
                }
              }
              if (rollbackComplete) {
                for (const intent of draft.reverseNotificationIntents ?? []) {
                  if (intent.server === server && intent.state !== "sent") {
                    intent.state = "resynced"
                  }
                }
                markedReverse = true
              }
              draft.resyncRequired = (draft.resyncRequired ?? []).filter(
                (entry) => entry !== server
              )
            }
            if (markedReverse) {
              draft.selected = {
                ...(draft.selected ?? {}),
                reverseSyncRevision: (draft.journalRevision ?? 0) + 1,
              }
            } else if ((draft.reverseNotificationIntents ?? []).length > 0) {
              draft.selected = {
                ...(draft.selected ?? {}),
                preRollbackSyncRevision: (draft.journalRevision ?? 0) + 1,
              }
            }
          },
          { lock }
        )
      }
      const allSynchronized =
        evidence.length === targets.length && evidence.every((entry) => entry.synchronized === true)
      if (!allSynchronized) {
        // Any failed server keeps its intents unknown and its resync requirement
        // intact. Only fully synchronized servers were marked above.
        current = journal.transition(
          current,
          (draft) => {
            for (const entry of evidence) {
              if (entry.synchronized === true) continue
              for (const intent of draft.notificationIntents) {
                if (intent.server === entry.server && intent.state !== "sent") {
                  intent.state = "unknown"
                }
              }
              for (const intent of draft.reverseNotificationIntents ?? []) {
                if (intent.server === entry.server && intent.state !== "sent") {
                  intent.state = "unknown"
                }
              }
              if (!draft.resyncRequired.includes(entry.server)) {
                draft.resyncRequired.push(entry.server)
              }
            }
          },
          { lock }
        )
        return {
          transaction: toPublicOutcome(current),
          resync: {
            synchronized: false,
            servers: evidence,
            failures: evidence.flatMap((entry) => entry.failures ?? []),
          },
        }
      }
      // A completed rollback decision may now finish once every reverse intent
      // is terminal and every operation is proven back at its before state.
      if (current.phase === "rolled_back" && current.selected?.rollbackDecision) {
        const afterStates = classifyCurrent(current, invocation)
        const outcome = recoveryOutcome(afterStates)
        try {
          requireAllNotificationsSettled(current)
          if (
            outcome === "accepted-rollback" &&
            !afterStates.some((entry) => entry.state === "unreadable")
          ) {
            current = journal.transition(
              current,
              (draft) => {
                draft.phase = "resolved"
                draft.outcome = "accepted-rollback"
                draft.resolvedAt = clock()
                draft.resyncRequired = []
              },
              { lock }
            )
            tokens.delete(current.tokenHash)
          }
        } catch (error) {
          if (!(error instanceof LspEditError)) throw error
        }
      }
      return {
        transaction: toPublicOutcome(current),
        resync: { synchronized: true, servers: evidence },
      }
    })
  }

  function lookupOutcome({ invocation, transactionId, applyToken }) {
    const found = findJournalByRequest({ transactionId, applyToken })
    authorizeJournal(found, invocation)
    return {
      transaction: toPublicOutcome(found),
      recovery: sanitizeTransaction(found, { current: [] }),
    }
  }

  async function reconcileStartup() {
    return journal.reconcileStartup()
  }

  function gc(options) {
    return journal.gc(options)
  }

  function statistics() {
    return Object.freeze({
      previews: tokens.size,
      journalRoot: lspTransactionPaths(canonicalRoot).base,
    })
  }

  function dispose() {
    disposed = true
    tokens.clear()
  }

  return Object.freeze({
    root: canonicalRoot,
    previewWorkspaceEdit,
    previewFileRename,
    applyWorkspaceEdit,
    applyFileRename,
    inspectRecovery,
    decideRecovery,
    currentHashesForGrant,
    expectedIdentitiesForGrant,
    resyncTransaction,
    lookupOutcome,
    reconcileStartup,
    gc,
    statistics,
    dispose,
    validateNewName,
    _journal: journal,
  })
}

/** Re-exported so hosts can build a preview without the factory. */
export { applyTextEditsToText as applyTextEdits, flattenWorkspaceEdit as normalizeWorkspaceEdit }

// ---------------------------------------------------------------------------
// Direct module-level wrappers
//
// The primary API is `createLspEdits(...)`, whose methods match the final
// contract exactly. These wrappers accept that bound edit engine as their first
// argument so a host or a focused test can call the same contract without
// reaching into the factory result.
// ---------------------------------------------------------------------------

export function previewWorkspaceEdit(editEngine, spec) {
  return editEngine.previewWorkspaceEdit(spec)
}

export function previewFileRename(editEngine, spec) {
  return editEngine.previewFileRename(spec)
}

export function applyWorkspaceEdit(editEngine, token, options) {
  return editEngine.applyWorkspaceEdit(token, options)
}

export function applyFileRename(editEngine, token, options) {
  return editEngine.applyFileRename(token, options)
}

export function inspectRecovery(editEngine, args) {
  return editEngine.inspectRecovery(args)
}

export function decideRecovery(editEngine, args) {
  return editEngine.decideRecovery(args)
}

export function lookupRecoveryOutcome(editEngine, args) {
  return editEngine.lookupOutcome(args)
}
