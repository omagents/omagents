import { createHash } from "node:crypto"

import { canonicalJson } from "@omagents/core"

const HASH_ALGORITHM = "opencode-request-message-sha256-v1"
const HASH_PATTERN = /^[0-9a-f]{64}$/
const INVALID_OWN_DATA = Symbol("invalid own data")

function readOwnData(value, key) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  return descriptor && "value" in descriptor ? descriptor.value : INVALID_OWN_DATA
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== ""
}

function withoutStoredMetadata(message) {
  if (!isPlainObject(message)) throw new TypeError("request message must be a JSON object")

  const copy = Object.create(Object.getPrototypeOf(message))
  for (const key of Object.keys(message)) {
    if (key === "metadata") continue
    const descriptor = Object.getOwnPropertyDescriptor(message, key)
    if (!descriptor || !("value" in descriptor)) {
      throw new TypeError(`request message ${key} must be a data property`)
    }
    Object.defineProperty(copy, key, {
      value: descriptor.value,
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  for (const symbol of Object.getOwnPropertySymbols(message)) {
    if (Object.prototype.propertyIsEnumerable.call(message, symbol)) {
      throw new TypeError("request message contains an enumerable symbol-keyed property")
    }
  }
  return copy
}

export function hashRequestMessage(message) {
  const canonical = canonicalJson(withoutStoredMetadata(message))
  return createHash("sha256").update(canonical, "utf8").digest("hex")
}

export function readCandidateRequestMessage(message, messageId, text) {
  try {
    if (!isPlainObject(message) || !isNonEmptyString(messageId) || typeof text !== "string") {
      return null
    }
    const id = readOwnData(message, "id")
    const parts = readOwnData(message, "parts")
    if (id !== messageId || !Array.isArray(parts) || parts.length !== 1) return null
    const part = readOwnData(parts, 0)
    if (!isPlainObject(part)) return null
    if (readOwnData(part, "type") !== "text" || readOwnData(part, "text") !== text) {
      return null
    }
    return { messageId, text, requestHash: hashRequestMessage(message) }
  } catch {
    return null
  }
}

export function readSuccessfulPrimaryProof(event, parentSessionId) {
  try {
    if (!isPlainObject(event) || !isNonEmptyString(parentSessionId)) return null
    const eventType = readOwnData(event, "type")
    const sessionID = readOwnData(event, "sessionID")
    const proof = readOwnData(event, "lastSuccessfulPrimary")
    if (eventType !== "experimental.idle" || sessionID !== parentSessionId) return null
    if (!isPlainObject(proof)) return null

    const hashAlgorithm = readOwnData(proof, "hashAlgorithm")
    const idSnapshot = readOwnData(proof, "messageIDs")
    const hashSnapshot = readOwnData(proof, "messageHashes")
    if (hashAlgorithm !== HASH_ALGORITHM) return null
    if (!Array.isArray(idSnapshot) || idSnapshot.length === 0) return null
    if (!isPlainObject(hashSnapshot)) return null

    const messageIDs = []
    const seen = new Set()
    const messageIDCount = idSnapshot.length
    for (let index = 0; index < messageIDCount; index++) {
      const messageId = readOwnData(idSnapshot, index)
      if (!isNonEmptyString(messageId) || messageId.trim() !== messageId || seen.has(messageId)) {
        return null
      }
      seen.add(messageId)
      messageIDs.push(messageId)
    }

    const hashKeys = Object.keys(hashSnapshot)
    if (hashKeys.length !== messageIDs.length) return null
    const entries = []
    for (const messageId of messageIDs) {
      const hash = readOwnData(hashSnapshot, messageId)
      if (typeof hash !== "string" || !HASH_PATTERN.test(hash)) return null
      entries.push([messageId, hash])
    }

    return {
      hashAlgorithm,
      messageIDs,
      messageHashes: Object.fromEntries(entries),
    }
  } catch {
    return null
  }
}

export function classifyCandidateFailure(error, context) {
  try {
    if (error === null || typeof error !== "object") return "ordinary"
    if (context === null || typeof context !== "object") return "ordinary"
    if (
      error.code !== "SESSION_INPUT_TOO_LARGE" ||
      error.retryable !== false ||
      !isNonEmptyString(context.parentSessionId) ||
      error.sessionID !== context.parentSessionId ||
      !isNonEmptyString(context.expectedModelRef) ||
      error.modelRef !== context.expectedModelRef ||
      !isNonEmptyString(context.expectedCompactionEpoch) ||
      error.compactionEpoch !== context.expectedCompactionEpoch
    ) {
      return "ordinary"
    }

    if (context.requestKind === "primary") {
      if (
        error.scope !== "primary-request" ||
        error.requestKind !== "primary" ||
        !isNonEmptyString(context.attemptMessageId) ||
        error.attemptMessageID !== context.attemptMessageId
      ) {
        return "ordinary"
      }
      return "capacity"
    }

    if (context.requestKind === "synthetic-admission") {
      if (error.scope !== "synthetic-admission" || error.requestKind !== "synthetic-admission") {
        return "ordinary"
      }
      return "capacity"
    }

    return "ordinary"
  } catch {
    return "ordinary"
  }
}
