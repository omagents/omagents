import { createHash } from "node:crypto"

import { canonicalJson } from "./event-payload.js"
import { isTerminalState } from "./records.js"

export const CHECKPOINT_MANIFEST_KEY = "omagents.job-board"
export const CHECKPOINT_ENCODING = "omagents-checkpoint-utf8-json-v1"
export const CHECKPOINT_VALUE_BUDGET_BYTES = 240 * 1024

const CHECKPOINT_SCHEMA_VERSION = 1
const HASH_PATTERN = /^[0-9a-f]{64}$/
const OUTCOME_KINDS = new Set(["terminal", "result-backfill"])
const DELIVERY_STATES = new Set(["pending", "injected"])
const SUPERSESSION =
  "Only the matching manifest selects the current checkpoint; old events are historical observations; parallel_status is the authoritative fresh read."
const MANIFEST_FIELDS = [
  "schemaVersion",
  "checkpointId",
  "parentSessionId",
  "checkpointSequence",
  "boardRevision",
  "parentSemanticHighWater",
  "payloadHash",
  "shardCount",
  "encoding",
]
const SHARD_FIELDS = [
  "checkpointId",
  "parentSessionId",
  "shardIndex",
  "shardCount",
  "shardHash",
  "data",
]
const PAYLOAD_FIELDS = [
  "schemaVersion",
  "parentSessionId",
  "checkpointSequence",
  "boardRevision",
  "parentSemanticHighWater",
  "activeJobs",
  "outcomes",
  "authority",
  "supersession",
]
const ACTIVE_JOB_FIELDS = ["jobId", "hostTaskId", "alias", "agent", "description", "executionState"]
const OUTCOME_FIELDS = [
  "eventId",
  "jobId",
  "hostTaskId",
  "kind",
  "semanticRevision",
  "semanticHash",
  "generation",
  "deliveryState",
  "job",
]
const SEMANTIC_JOB_FIELDS = ["alias", "agent", "description", "executionState"]
const OPTIONAL_SEMANTIC_JOB_FIELDS = new Set(["resultSummary", "error"])
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key)

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0
}

function compareCodeUnits(left, right) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function isSafeIntegerAtLeast(value, minimum) {
  return Number.isSafeInteger(value) && value >= minimum
}

function hasExactFields(value, required, optional = new Set()) {
  const keys = Object.keys(value)
  return (
    required.every((key) => hasOwn(value, key)) &&
    keys.every((key) => required.includes(key) || optional.has(key))
  )
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

function deriveCheckpointId(parentSessionId, checkpointSequence, payloadHash) {
  return sha256(canonicalJson({ parentSessionId, checkpointSequence, payloadHash }))
}

export function checkpointShardKey(checkpointId, index) {
  if (typeof checkpointId !== "string" || !HASH_PATTERN.test(checkpointId)) {
    throw new TypeError("checkpointId must be a lowercase SHA-256 hash")
  }
  if (!isSafeIntegerAtLeast(index, 0)) throw new TypeError("index must be a non-negative integer")
  return `${CHECKPOINT_MANIFEST_KEY}.${checkpointId}.${index}`
}

function copySemanticJob(job) {
  if (!isPlainObject(job)) throw new TypeError("Semantic outcome job must be an object")
  const copy = {}
  for (const field of SEMANTIC_JOB_FIELDS) copy[field] = job[field]
  for (const field of OPTIONAL_SEMANTIC_JOB_FIELDS) {
    if (hasOwn(job, field)) copy[field] = job[field]
  }
  return copy
}

function parseOutcome(delivery) {
  let semantic
  try {
    semantic = JSON.parse(delivery.payloadText)
  } catch {
    throw new TypeError(`Checkpoint outcome ${delivery.eventId} has malformed semantic JSON`)
  }
  if (
    !isPlainObject(semantic) ||
    canonicalJson(semantic) !== delivery.payloadText ||
    semantic.eventId !== delivery.eventId ||
    semantic.parentSessionId !== delivery.parentSessionId ||
    semantic.jobId !== delivery.jobId ||
    semantic.semanticRevision !== delivery.semanticRevision ||
    semantic.kind !== delivery.kind
  ) {
    throw new TypeError(`Checkpoint outcome ${delivery.eventId} has inconsistent semantic identity`)
  }
  return {
    eventId: delivery.eventId,
    jobId: delivery.jobId,
    hostTaskId: semantic.hostTaskId,
    kind: delivery.kind,
    semanticRevision: delivery.semanticRevision,
    semanticHash: delivery.semanticHash,
    generation: delivery.generation,
    deliveryState: delivery.state,
    job: copySemanticJob(semantic.job),
  }
}

function shardEnvelope(manifest, shardIndex, data) {
  return {
    checkpointId: manifest.checkpointId,
    parentSessionId: manifest.parentSessionId,
    shardIndex,
    shardCount: manifest.shardCount,
    shardHash: sha256(data),
    data,
  }
}

function encodedShard(manifest, shardIndex, data) {
  return canonicalJson(shardEnvelope(manifest, shardIndex, data))
}

function safeChunkEnd(text, start, proposedEnd) {
  if (proposedEnd <= start) return start
  const last = text.charCodeAt(proposedEnd - 1)
  const next = text.charCodeAt(proposedEnd)
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    return proposedEnd - 1
  }
  return proposedEnd
}

function splitPayload(payloadText, manifest) {
  const chunks = []
  let start = 0
  while (start < payloadText.length) {
    const shardIndex = chunks.length
    let low = start + 1
    let high = payloadText.length
    let bestEnd = start
    let bestData

    while (low <= high) {
      const middle = Math.floor((low + high) / 2)
      const end = safeChunkEnd(payloadText, start, middle)
      if (end === start) {
        high = middle - 1
        continue
      }
      const data = payloadText.slice(start, end)
      const value = encodedShard(manifest, shardIndex, data)
      if (Buffer.byteLength(value, "utf8") <= CHECKPOINT_VALUE_BUDGET_BYTES) {
        bestEnd = end
        bestData = data
        low = middle + 1
      } else {
        high = middle - 1
      }
    }

    if (bestEnd === start) {
      throw new RangeError("Checkpoint shard metadata exceeds the entry byte budget")
    }
    chunks.push(bestData)
    start = bestEnd
  }
  return chunks
}

function createShards(payloadText, manifest) {
  let shardCount = 1
  let chunks
  while (true) {
    manifest.shardCount = shardCount
    chunks = splitPayload(payloadText, manifest)
    if (chunks.length === shardCount) break
    shardCount = chunks.length
  }
  return chunks.map((data, shardIndex) => ({
    key: checkpointShardKey(manifest.checkpointId, shardIndex),
    value: encodedShard(manifest, shardIndex, data),
  }))
}

export function buildCheckpoint({ snapshot, parentSessionId, checkpointSequence, createdAt } = {}) {
  if (!isPlainObject(snapshot)) throw new TypeError("snapshot must be an object")
  if (!isNonEmptyString(parentSessionId)) {
    throw new TypeError("parentSessionId must be a non-empty string")
  }
  if (!isSafeIntegerAtLeast(checkpointSequence, 1)) {
    throw new TypeError("checkpointSequence must be a positive safe integer")
  }
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) {
    throw new TypeError("createdAt must be a finite number")
  }
  const parent = snapshot.parents?.find(
    (entry) => entry.parentSessionId === parentSessionId && entry.mode === "candidate"
  )
  if (!parent) throw new TypeError("Checkpoint parent requires candidate activation")

  const activeJobs = snapshot.jobs
    .filter(
      (job) =>
        job.parentSessionId === parentSessionId &&
        (job.executionState === "running" || job.executionState === "cancelling")
    )
    .sort(
      (left, right) => left.launchedAt - right.launchedAt || compareCodeUnits(left.id, right.id)
    )
    .map((job) => ({
      jobId: job.id,
      hostTaskId: job.hostTaskId,
      alias: job.alias,
      agent: job.agent,
      description: job.description,
      executionState: job.executionState,
      ...(job.childName === undefined ? {} : { childName: job.childName }),
    }))
  const outcomes = snapshot.deliveries
    .filter(
      (delivery) =>
        delivery.parentSessionId === parentSessionId &&
        OUTCOME_KINDS.has(delivery.kind) &&
        delivery.state !== "acknowledged"
    )
    .sort((left, right) => left.semanticRevision - right.semanticRevision)
    .map(parseOutcome)
  const payload = {
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    parentSessionId,
    checkpointSequence,
    boardRevision: snapshot.revision,
    parentSemanticHighWater: parent.nextSemanticRevision - 1,
    activeJobs,
    outcomes,
    authority: "parallel_status",
    supersession: SUPERSESSION,
  }
  const payloadText = canonicalJson(payload)
  const payloadHash = sha256(payloadText)
  const checkpointId = deriveCheckpointId(parentSessionId, checkpointSequence, payloadHash)
  const manifest = {
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    checkpointId,
    parentSessionId,
    checkpointSequence,
    boardRevision: snapshot.revision,
    parentSemanticHighWater: parent.nextSemanticRevision - 1,
    payloadHash,
    shardCount: 1,
    encoding: CHECKPOINT_ENCODING,
  }
  const shardEntries = createShards(payloadText, manifest)
  const manifestEntry = {
    key: CHECKPOINT_MANIFEST_KEY,
    value: canonicalJson(manifest),
  }
  if (Buffer.byteLength(manifestEntry.value, "utf8") > CHECKPOINT_VALUE_BUDGET_BYTES) {
    throw new RangeError("Checkpoint manifest exceeds the entry byte budget")
  }

  return {
    record: { ...manifest, createdAt },
    manifestEntry,
    shardEntries,
  }
}

function requireEntry(entry, expectedKey) {
  if (
    !isPlainObject(entry) ||
    !hasExactFields(entry, ["key", "value"]) ||
    entry.key !== expectedKey ||
    typeof entry.value !== "string"
  ) {
    throw new TypeError("Invalid checkpoint entry shape or key")
  }
  if (Buffer.byteLength(entry.value, "utf8") > CHECKPOINT_VALUE_BUDGET_BYTES) {
    throw new TypeError("Checkpoint entry exceeds the byte budget")
  }
  return entry.value
}

function parseCanonical(value, name) {
  let parsed
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new TypeError(`${name} is malformed JSON`)
  }
  if (!isPlainObject(parsed) || canonicalJson(parsed) !== value) {
    throw new TypeError(`${name} is not canonical JSON`)
  }
  return parsed
}

function validateManifest(manifest) {
  if (!hasExactFields(manifest, MANIFEST_FIELDS)) throw new TypeError("Invalid manifest fields")
  if (manifest.schemaVersion !== CHECKPOINT_SCHEMA_VERSION) {
    throw new TypeError("Unsupported checkpoint schema")
  }
  if (
    !HASH_PATTERN.test(manifest.checkpointId) ||
    !HASH_PATTERN.test(manifest.payloadHash) ||
    !isNonEmptyString(manifest.parentSessionId) ||
    !isSafeIntegerAtLeast(manifest.checkpointSequence, 1) ||
    !isSafeIntegerAtLeast(manifest.boardRevision, 0) ||
    !isSafeIntegerAtLeast(manifest.parentSemanticHighWater, 0) ||
    !isSafeIntegerAtLeast(manifest.shardCount, 1) ||
    manifest.encoding !== CHECKPOINT_ENCODING
  ) {
    throw new TypeError("Invalid manifest metadata")
  }
}

function validateActiveJob(job) {
  if (
    !isPlainObject(job) ||
    !hasExactFields(job, ACTIVE_JOB_FIELDS, new Set(["childName"])) ||
    !["running", "cancelling"].includes(job.executionState)
  ) {
    throw new TypeError("Invalid active job projection")
  }
  for (const field of [...ACTIVE_JOB_FIELDS.slice(0, -1), "executionState"]) {
    if (!isNonEmptyString(job[field])) throw new TypeError("Invalid active job identity")
  }
  if (hasOwn(job, "childName") && !isNonEmptyString(job.childName)) {
    throw new TypeError("Invalid active child name")
  }
}

function validateOutcome(outcome, previousSemanticRevision) {
  if (
    !isPlainObject(outcome) ||
    !hasExactFields(outcome, OUTCOME_FIELDS) ||
    !isNonEmptyString(outcome.eventId) ||
    !isNonEmptyString(outcome.jobId) ||
    !isNonEmptyString(outcome.hostTaskId) ||
    !OUTCOME_KINDS.has(outcome.kind) ||
    !isSafeIntegerAtLeast(outcome.semanticRevision, 1) ||
    outcome.semanticRevision <= previousSemanticRevision ||
    outcome.eventId !== `${outcome.jobId}:${outcome.semanticRevision}` ||
    !HASH_PATTERN.test(outcome.semanticHash) ||
    !isSafeIntegerAtLeast(outcome.generation, 0) ||
    !DELIVERY_STATES.has(outcome.deliveryState) ||
    !isPlainObject(outcome.job) ||
    !hasExactFields(outcome.job, SEMANTIC_JOB_FIELDS, OPTIONAL_SEMANTIC_JOB_FIELDS) ||
    !isTerminalState(outcome.job.executionState)
  ) {
    throw new TypeError("Invalid or reordered outcome projection")
  }
  for (const field of SEMANTIC_JOB_FIELDS.slice(0, -1)) {
    if (!isNonEmptyString(outcome.job[field])) throw new TypeError("Invalid outcome job identity")
  }
  if (hasOwn(outcome.job, "resultSummary") && typeof outcome.job.resultSummary !== "string") {
    throw new TypeError("Invalid outcome result")
  }
}

function validatePayload(payload, manifest) {
  if (!hasExactFields(payload, PAYLOAD_FIELDS)) throw new TypeError("Invalid checkpoint payload")
  if (
    payload.schemaVersion !== manifest.schemaVersion ||
    payload.parentSessionId !== manifest.parentSessionId ||
    payload.checkpointSequence !== manifest.checkpointSequence ||
    payload.boardRevision !== manifest.boardRevision ||
    payload.parentSemanticHighWater !== manifest.parentSemanticHighWater ||
    payload.authority !== "parallel_status" ||
    payload.supersession !== SUPERSESSION ||
    !Array.isArray(payload.activeJobs) ||
    !Array.isArray(payload.outcomes)
  ) {
    throw new TypeError("Checkpoint payload does not match its manifest")
  }

  const activeJobIds = new Set()
  for (const job of payload.activeJobs) {
    validateActiveJob(job)
    if (activeJobIds.has(job.jobId)) throw new TypeError("Duplicate active job")
    activeJobIds.add(job.jobId)
  }
  const eventIds = new Set()
  let previousSemanticRevision = 0
  for (const outcome of payload.outcomes) {
    validateOutcome(outcome, previousSemanticRevision)
    previousSemanticRevision = outcome.semanticRevision
    if (eventIds.has(outcome.eventId) || activeJobIds.has(outcome.jobId)) {
      throw new TypeError("Duplicate or active outcome identity")
    }
    eventIds.add(outcome.eventId)
  }
  if (previousSemanticRevision > manifest.parentSemanticHighWater) {
    throw new TypeError("Outcome exceeds the parent semantic high-water mark")
  }
}

export function validateCheckpoint(manifestEntry, shardEntries) {
  try {
    const manifestText = requireEntry(manifestEntry, CHECKPOINT_MANIFEST_KEY)
    const manifest = parseCanonical(manifestText, "Checkpoint manifest")
    validateManifest(manifest)
    if (!Array.isArray(shardEntries) || shardEntries.length !== manifest.shardCount) {
      throw new TypeError("Checkpoint shard count is incomplete or duplicated")
    }

    let payloadText = ""
    for (const [shardIndex, entry] of shardEntries.entries()) {
      const shardText = requireEntry(entry, checkpointShardKey(manifest.checkpointId, shardIndex))
      const shard = parseCanonical(shardText, `Checkpoint shard ${shardIndex}`)
      if (
        !hasExactFields(shard, SHARD_FIELDS) ||
        shard.checkpointId !== manifest.checkpointId ||
        shard.parentSessionId !== manifest.parentSessionId ||
        shard.shardIndex !== shardIndex ||
        shard.shardCount !== manifest.shardCount ||
        typeof shard.data !== "string" ||
        shard.data.length === 0 ||
        shard.shardHash !== sha256(shard.data)
      ) {
        throw new TypeError(`Checkpoint shard ${shardIndex} is inconsistent`)
      }
      payloadText += shard.data
    }

    if (sha256(payloadText) !== manifest.payloadHash) {
      throw new TypeError("Checkpoint payload hash mismatch")
    }
    if (
      manifest.checkpointId !==
      deriveCheckpointId(
        manifest.parentSessionId,
        manifest.checkpointSequence,
        manifest.payloadHash
      )
    ) {
      throw new TypeError("Checkpoint identity mismatch")
    }
    const payload = parseCanonical(payloadText, "Checkpoint payload")
    if (canonicalJson(payload) !== payloadText)
      throw new TypeError("Noncanonical checkpoint payload")
    validatePayload(payload, manifest)
    return { ok: true, payload }
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error && error.message ? error.message : "Invalid checkpoint",
    }
  }
}
