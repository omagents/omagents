import { createHash } from "node:crypto"

import { EXECUTION_STATES } from "./records.js"

export const EVENT_PAYLOAD_SCHEMA_VERSION = 1
export const EVENT_SENTINEL = "OMAGENTS_DURABLE_EVENT_V1"
export const EVENT_SEGMENT_LIMIT_BYTES = 32768

const HASH_PATTERN = /^[0-9a-f]{64}$/
const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9_-]{36}$/
const EVENT_PREFIX = `${EVENT_SENTINEL}\n`
const EXECUTION_STATE_SET = new Set(EXECUTION_STATES)
const DELIVERY_KIND_SET = new Set(["launched", "cancelling", "terminal", "result-backfill"])
const SUPERSESSION =
  "For this job, the greatest semanticRevision is current; this event is a historical observation."
const SEMANTIC_FIELDS = [
  "schemaVersion",
  "eventId",
  "parentSessionId",
  "jobId",
  "hostTaskId",
  "semanticRevision",
  "kind",
  "occurredAt",
  "job",
  "authority",
  "supersession",
]
const JOB_FIELDS = ["alias", "agent", "description", "executionState"]
const OPTIONAL_JOB_FIELDS = new Set(["resultSummary", "error"])
const ENVELOPE_FIELDS = [
  "schemaVersion",
  "eventId",
  "parentSessionId",
  "jobId",
  "hostTaskId",
  "semanticRevision",
  "kind",
  "occurredAt",
  "generation",
  "attemptId",
  "redeliveryOf",
  "semanticHash",
  "completePayloadHash",
  "segmentIndex",
  "segmentCount",
  "data",
]
const WORST_ATTEMPT_ID = "a".repeat(36)
const WORST_REDELIVERY_ID = "b".repeat(36)
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key)

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isPlainObject(value) {
  if (!isObject(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0
}

function isSafeIntegerAtLeast(value, minimum) {
  return Number.isSafeInteger(value) && value >= minimum
}

function isAttemptId(value) {
  return typeof value === "string" && ATTEMPT_ID_PATTERN.test(value)
}

function assertWellFormedString(value, path) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new TypeError(`${path} contains an unpaired high surrogate`)
      }
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new TypeError(`${path} contains an unpaired low surrogate`)
    }
  }
}

function assertNoEnumerableSymbols(value, path) {
  for (const symbol of Object.getOwnPropertySymbols(value)) {
    if (Object.prototype.propertyIsEnumerable.call(value, symbol)) {
      throw new TypeError(`${path} contains an enumerable symbol-keyed property`)
    }
  }
}

function readEnumerableProperty(value, key, path) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  if (!descriptor || !("value" in descriptor)) {
    throw new TypeError(`${path}.${key} must be a data property`)
  }
  return descriptor.value
}

function serializeJson(value, path, ancestors) {
  if (value === null) return "null"

  switch (typeof value) {
    case "string":
      assertWellFormedString(value, path)
      return JSON.stringify(value)
    case "boolean":
      return value ? "true" : "false"
    case "number":
      if (!Number.isFinite(value)) throw new TypeError(`${path} contains a non-finite number`)
      return JSON.stringify(value)
    case "bigint":
      throw new TypeError(`${path} contains a BigInt`)
    case "undefined":
    case "function":
    case "symbol":
      throw new TypeError(`${path} contains a non-JSON-safe ${typeof value}`)
    case "object":
      break
    default:
      throw new TypeError(`${path} contains a non-JSON-safe value`)
  }

  if (ancestors.has(value)) throw new TypeError(`${path} contains a circular reference`)
  assertNoEnumerableSymbols(value, path)
  ancestors.add(value)

  try {
    if (Array.isArray(value)) {
      for (const key of Object.keys(value)) {
        const index = Number(key)
        if (
          !Number.isInteger(index) ||
          String(index) !== key ||
          index < 0 ||
          index >= value.length
        ) {
          throw new TypeError(`${path} contains an enumerable non-index array property`)
        }
      }

      const parts = []
      for (let index = 0; index < value.length; index += 1) {
        if (!hasOwn(value, index)) throw new TypeError(`${path}[${index}] is a sparse array entry`)
        const item = readEnumerableProperty(value, String(index), `${path}[${index}]`)
        parts.push(serializeJson(item, `${path}[${index}]`, ancestors))
      }
      return `[${parts.join(",")}]`
    }

    if (!isPlainObject(value)) throw new TypeError(`${path} must contain only JSON-safe objects`)
    const keys = Object.keys(value)
    for (const key of keys) assertWellFormedString(key, `${path} object key`)
    keys.sort()

    const parts = []
    for (const key of keys) {
      const item = readEnumerableProperty(value, key, path)
      parts.push(`${JSON.stringify(key)}:${serializeJson(item, `${path}.${key}`, ancestors)}`)
    }
    return `{${parts.join(",")}}`
  } finally {
    ancestors.delete(value)
  }
}

export function canonicalJson(value) {
  try {
    return serializeJson(value, "$", new Set())
  } catch (error) {
    if (error instanceof TypeError) throw error
    throw new TypeError(`Value is not JSON-safe: ${error.message}`, { cause: error })
  }
}

function cloneJson(value) {
  return JSON.parse(canonicalJson(value))
}

function readOwnDataProperty(value, key, path) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  if (!descriptor || !("value" in descriptor)) {
    throw new TypeError(`${path}.${key} must be a data property`)
  }
  return descriptor.value
}

function copyEnumerableErrorFields(value, target, path) {
  assertNoEnumerableSymbols(value, path)
  for (const key of Object.keys(value)) {
    if (key === "stack") continue
    target[key] = readEnumerableProperty(value, key, path)
  }
}

export function normalizeEventError(value) {
  if (value instanceof Error) {
    const normalized = Object.create(null)
    copyEnumerableErrorFields(value, normalized, "error")
    for (const key of ["code", "details"]) {
      if (hasOwn(value, key) && !hasOwn(normalized, key)) {
        normalized[key] = readOwnDataProperty(value, key, "error")
      }
    }
    normalized.name = value.name
    normalized.message = value.message
    return cloneJson(normalized)
  }

  if (isPlainObject(value)) {
    const normalized = Object.create(null)
    copyEnumerableErrorFields(value, normalized, "error")
    return cloneJson(normalized)
  }

  return cloneJson(value)
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

function hasExactFields(value, required, optional = new Set()) {
  const keys = Object.keys(value)
  return (
    required.every((key) => hasOwn(value, key)) &&
    keys.every((key) => required.includes(key) || optional.has(key))
  )
}

function validSemanticMetadata(value) {
  return (
    isPlainObject(value) &&
    value.schemaVersion === EVENT_PAYLOAD_SCHEMA_VERSION &&
    isNonEmptyString(value.eventId) &&
    isNonEmptyString(value.parentSessionId) &&
    isNonEmptyString(value.jobId) &&
    isNonEmptyString(value.hostTaskId) &&
    isSafeIntegerAtLeast(value.semanticRevision, 1) &&
    value.eventId === `${value.jobId}:${value.semanticRevision}` &&
    DELIVERY_KIND_SET.has(value.kind) &&
    typeof value.occurredAt === "number" &&
    Number.isFinite(value.occurredAt)
  )
}

function validSemanticJob(job) {
  if (
    !isPlainObject(job) ||
    !hasExactFields(job, JOB_FIELDS, OPTIONAL_JOB_FIELDS) ||
    !isNonEmptyString(job.alias) ||
    !isNonEmptyString(job.agent) ||
    !isNonEmptyString(job.description) ||
    !EXECUTION_STATE_SET.has(job.executionState)
  ) {
    return false
  }
  if (hasOwn(job, "resultSummary") && typeof job.resultSummary !== "string") return false
  if (hasOwn(job, "error")) {
    try {
      if (canonicalJson(job.error) !== canonicalJson(normalizeEventError(job.error))) return false
    } catch {
      return false
    }
  }
  return true
}

function validSemanticPayload(value) {
  return (
    isPlainObject(value) &&
    hasExactFields(value, SEMANTIC_FIELDS) &&
    validSemanticMetadata(value) &&
    value.authority === "parallel_status" &&
    value.supersession === SUPERSESSION &&
    validSemanticJob(value.job)
  )
}

function parseSemanticPayload(payloadText) {
  try {
    if (typeof payloadText !== "string") return null
    assertWellFormedString(payloadText, "payloadText")
    const semantic = JSON.parse(payloadText)
    if (!validSemanticPayload(semantic) || canonicalJson(semantic) !== payloadText) return null
    return semantic
  } catch {
    return null
  }
}

function requireSemanticInput(job, parentSessionId, kind, semanticRevision, occurredAt) {
  if (!isPlainObject(job)) throw new TypeError("job must be a plain object")
  const input = Object.create(null)
  for (const field of [
    "id",
    "hostTaskId",
    "parentSessionId",
    "alias",
    "agent",
    "description",
    "executionState",
  ]) {
    input[field] = readOwnDataProperty(job, field, "job")
  }
  for (const field of OPTIONAL_JOB_FIELDS) {
    if (hasOwn(job, field)) input[field] = readOwnDataProperty(job, field, "job")
  }

  for (const field of ["id", "hostTaskId", "parentSessionId", "alias", "agent", "description"]) {
    if (!isNonEmptyString(input[field]))
      throw new TypeError(`job.${field} must be a non-empty string`)
  }
  if (input.parentSessionId !== parentSessionId) {
    throw new TypeError("parentSessionId must own the job")
  }
  if (!EXECUTION_STATE_SET.has(input.executionState)) {
    throw new TypeError("job.executionState is invalid")
  }
  if (input.resultSummary !== undefined && typeof input.resultSummary !== "string") {
    throw new TypeError("job.resultSummary must be a string when present")
  }
  if (!DELIVERY_KIND_SET.has(kind)) throw new TypeError("kind is invalid")
  if (!isSafeIntegerAtLeast(semanticRevision, 1)) {
    throw new TypeError("semanticRevision must be a positive safe integer")
  }
  if (typeof occurredAt !== "number" || !Number.isFinite(occurredAt)) {
    throw new TypeError("occurredAt must be a finite number")
  }
  return input
}

function makeEnvelope(
  semantic,
  { generation, attemptId, redeliveryOf, semanticHash, segmentIndex, segmentCount, data }
) {
  return {
    schemaVersion: EVENT_PAYLOAD_SCHEMA_VERSION,
    eventId: semantic.eventId,
    parentSessionId: semantic.parentSessionId,
    jobId: semantic.jobId,
    hostTaskId: semantic.hostTaskId,
    semanticRevision: semantic.semanticRevision,
    kind: semantic.kind,
    occurredAt: semantic.occurredAt,
    generation,
    attemptId,
    redeliveryOf,
    semanticHash,
    completePayloadHash: semanticHash,
    segmentIndex,
    segmentCount,
    data,
  }
}

function renderEnvelope(envelope) {
  return `${EVENT_PREFIX}${canonicalJson(envelope)}`
}

function encodedCodePointBytes(codePoint) {
  return Buffer.byteLength(JSON.stringify(codePoint), "utf8") - 2
}

function segmentPayload(payloadText, semantic, semanticHash) {
  const worstEnvelope = makeEnvelope(semantic, {
    generation: Number.MAX_SAFE_INTEGER,
    attemptId: WORST_ATTEMPT_ID,
    redeliveryOf: WORST_REDELIVERY_ID,
    semanticHash,
    segmentIndex: Number.MAX_SAFE_INTEGER,
    segmentCount: Number.MAX_SAFE_INTEGER,
    data: "",
  })
  const emptySize = Buffer.byteLength(renderEnvelope(worstEnvelope), "utf8")
  const dataBudget = EVENT_SEGMENT_LIMIT_BYTES - emptySize
  if (dataBudget < 1) {
    throw new RangeError("Event identity leaves no room for payload data within 32768 bytes")
  }

  const points = Array.from(payloadText)
  const descriptors = []
  let start = 0
  while (start < points.length) {
    let end = start
    let encodedBytes = 0
    while (end < points.length) {
      const nextBytes = encodedCodePointBytes(points[end])
      if (encodedBytes + nextBytes > dataBudget) break
      encodedBytes += nextBytes
      end += 1
    }
    if (end === start) {
      throw new RangeError("A payload code point exceeds the segment data budget")
    }
    descriptors.push({ index: descriptors.length, start, end })
    start = end
  }

  const count = descriptors.length
  return Object.freeze(
    descriptors.map(({ index, start, end }) => Object.freeze({ index, count, start, end }))
  )
}

export function buildSemanticPayload({ job, parentSessionId, kind, semanticRevision, occurredAt }) {
  const input = requireSemanticInput(job, parentSessionId, kind, semanticRevision, occurredAt)

  const observedJob = {
    alias: input.alias,
    agent: input.agent,
    description: input.description,
    executionState: input.executionState,
  }
  if (input.resultSummary !== undefined) observedJob.resultSummary = input.resultSummary
  if (input.error !== undefined) observedJob.error = normalizeEventError(input.error)

  const semantic = {
    schemaVersion: EVENT_PAYLOAD_SCHEMA_VERSION,
    eventId: `${input.id}:${semanticRevision}`,
    parentSessionId,
    jobId: input.id,
    hostTaskId: input.hostTaskId,
    semanticRevision,
    kind,
    occurredAt,
    job: observedJob,
    authority: "parallel_status",
    supersession: SUPERSESSION,
  }
  const payloadText = canonicalJson(semantic)
  const semanticHash = sha256(payloadText)
  const segments = segmentPayload(payloadText, semantic, semanticHash)
  return Object.freeze({ payloadText, semanticHash, segments })
}

function validateAttemptIdentity(attemptId, redeliveryOf) {
  if (!isAttemptId(attemptId)) {
    throw new TypeError("attemptId must be a 36-character fixed-length identifier")
  }
  if (redeliveryOf !== null && !isAttemptId(redeliveryOf)) {
    throw new TypeError("redeliveryOf must be null or a fixed-length attempt identifier")
  }
  if (redeliveryOf === attemptId) throw new TypeError("redeliveryOf must identify a prior attempt")
}

function validateDeliverySegments(delivery, pointCount) {
  if (!Array.isArray(delivery.segments) || delivery.segments.length === 0) {
    throw new TypeError("delivery.segments must be a non-empty array")
  }
  const count = delivery.segments.length
  let expectedStart = 0
  for (let index = 0; index < count; index += 1) {
    const segment = delivery.segments[index]
    if (!isPlainObject(segment))
      throw new TypeError(`delivery.segments[${index}] must be an object`)
    if (
      segment.index !== index ||
      segment.count !== count ||
      !isSafeIntegerAtLeast(segment.start, 0) ||
      !isSafeIntegerAtLeast(segment.end, 1) ||
      segment.start !== expectedStart ||
      segment.end <= segment.start ||
      segment.end > pointCount
    ) {
      throw new TypeError(`delivery.segments[${index}] has invalid code-point offsets`)
    }
    expectedStart = segment.end
  }
  if (expectedStart !== pointCount) {
    throw new TypeError("delivery.segments must cover the complete payload exactly")
  }
}

function semanticMatchesFields(semantic, target, fields) {
  return fields.every((field) => semantic[field] === target[field])
}

function semanticMatchesDelivery(semantic, delivery) {
  return semanticMatchesFields(semantic, delivery, [
    "eventId",
    "parentSessionId",
    "jobId",
    "semanticRevision",
    "kind",
  ])
}

function semanticMatchesEnvelope(semantic, envelope) {
  return semanticMatchesFields(semantic, envelope, [
    "schemaVersion",
    "eventId",
    "parentSessionId",
    "jobId",
    "hostTaskId",
    "semanticRevision",
    "kind",
    "occurredAt",
  ])
}

export function renderEventSegment({ delivery, segmentIndex, attemptId, redeliveryOf = null }) {
  if (!isPlainObject(delivery)) throw new TypeError("delivery must be a plain object")
  const semantic = parseSemanticPayload(delivery.payloadText)
  if (!semantic) throw new TypeError("delivery.payloadText is not a canonical semantic payload")
  if (typeof delivery.semanticHash !== "string" || !HASH_PATTERN.test(delivery.semanticHash)) {
    throw new TypeError("delivery.semanticHash must be a lowercase SHA-256 hash")
  }
  if (sha256(delivery.payloadText) !== delivery.semanticHash) {
    throw new TypeError("delivery.semanticHash does not match payloadText")
  }
  if (!semanticMatchesDelivery(semantic, delivery)) {
    throw new TypeError("delivery identity does not match its semantic payload")
  }
  if (!isSafeIntegerAtLeast(delivery.generation, 0)) {
    throw new TypeError("delivery.generation must be a non-negative safe integer")
  }
  if (!isSafeIntegerAtLeast(segmentIndex, 0)) {
    throw new TypeError("segmentIndex must be a non-negative safe integer")
  }
  validateAttemptIdentity(attemptId, redeliveryOf)

  const points = Array.from(delivery.payloadText)
  validateDeliverySegments(delivery, points.length)
  if (segmentIndex >= delivery.segments.length) throw new RangeError("segmentIndex is out of range")
  const descriptor = delivery.segments[segmentIndex]
  const segmentCount = delivery.segments.length
  const data = points.slice(descriptor.start, descriptor.end).join("")
  const envelope = makeEnvelope(semantic, {
    generation: delivery.generation,
    attemptId,
    redeliveryOf,
    semanticHash: delivery.semanticHash,
    segmentIndex,
    segmentCount,
    data,
  })
  const text = renderEnvelope(envelope)
  if (Buffer.byteLength(text, "utf8") > EVENT_SEGMENT_LIMIT_BYTES) {
    throw new RangeError("Rendered event segment exceeds 32768 UTF-8 bytes")
  }

  return Object.freeze({
    text,
    payloadHash: sha256(text),
    segmentIndex,
    segmentCount,
  })
}

function validEnvelope(envelope) {
  if (
    !isPlainObject(envelope) ||
    !ENVELOPE_FIELDS.every((field) => hasOwn(envelope, field)) ||
    hasOwn(envelope, "payloadHash") ||
    !validSemanticMetadata(envelope)
  ) {
    return false
  }

  return (
    isSafeIntegerAtLeast(envelope.generation, 0) &&
    isAttemptId(envelope.attemptId) &&
    (envelope.redeliveryOf === null || isAttemptId(envelope.redeliveryOf)) &&
    envelope.redeliveryOf !== envelope.attemptId &&
    typeof envelope.semanticHash === "string" &&
    HASH_PATTERN.test(envelope.semanticHash) &&
    envelope.completePayloadHash === envelope.semanticHash &&
    isSafeIntegerAtLeast(envelope.segmentIndex, 0) &&
    isSafeIntegerAtLeast(envelope.segmentCount, 1) &&
    envelope.segmentIndex < envelope.segmentCount &&
    isNonEmptyString(envelope.data)
  )
}

export function parseEventSegment(text) {
  try {
    if (
      typeof text !== "string" ||
      !text.startsWith(EVENT_PREFIX) ||
      Buffer.byteLength(text, "utf8") > EVENT_SEGMENT_LIMIT_BYTES
    ) {
      return null
    }

    const body = text.slice(EVENT_PREFIX.length)
    const envelope = JSON.parse(body)
    if (canonicalJson(envelope) !== body || !validEnvelope(envelope)) return null
    assertWellFormedString(envelope.data, "data")

    if (envelope.segmentCount === 1) {
      const semantic = parseSemanticPayload(envelope.data)
      if (
        !semantic ||
        sha256(envelope.data) !== envelope.completePayloadHash ||
        !semanticMatchesEnvelope(semantic, envelope)
      ) {
        return null
      }
    }

    return {
      eventId: envelope.eventId,
      parentSessionId: envelope.parentSessionId,
      jobId: envelope.jobId,
      semanticRevision: envelope.semanticRevision,
      generation: envelope.generation,
      attemptId: envelope.attemptId,
      redeliveryOf: envelope.redeliveryOf,
      semanticHash: envelope.semanticHash,
      completePayloadHash: envelope.completePayloadHash,
      segmentIndex: envelope.segmentIndex,
      segmentCount: envelope.segmentCount,
      data: envelope.data,
    }
  } catch {
    return null
  }
}
