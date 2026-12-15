import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"

import {
  EVENT_PAYLOAD_SCHEMA_VERSION,
  EVENT_SEGMENT_LIMIT_BYTES,
  EVENT_SENTINEL,
  buildSemanticPayload,
  canonicalJson,
  normalizeEventError,
  parseEventSegment,
  renderEventSegment,
} from "../src/job-board/event-payload.js"

const ATTEMPT_A = "00000000-0000-4000-8000-000000000001"
const ATTEMPT_B = "00000000-0000-4000-8000-000000000002"
const ATTEMPT_C = "00000000-0000-4000-8000-000000000003"
const SUPERSESSION =
  "For this job, the greatest semanticRevision is current; this event is a historical observation."

function createJob(overrides = {}) {
  return {
    id: "job-1",
    host: "host-a",
    hostTaskId: "child-session-1",
    parentSessionId: "parent-1",
    childName: "child-one",
    alias: "exp-1",
    agent: "explore",
    description: "Complete the full objective 😀",
    executionState: "completed",
    resultSummary: "complete result",
    launchedAt: 1_000,
    updatedAt: 2_000,
    terminalAt: 2_000,
    revision: 9,
    semanticRevision: 4,
    notificationState: "pending",
    elapsedSeconds: 123,
    cache: { provider: "must-not-leak" },
    providerOptions: { model: "must-not-leak" },
    ...overrides,
  }
}

function buildPayload(jobOverrides = {}, inputOverrides = {}) {
  return buildSemanticPayload({
    job: createJob(jobOverrides),
    parentSessionId: "parent-1",
    kind: "terminal",
    semanticRevision: 4,
    occurredAt: 1_780_000_000_000,
    ...inputOverrides,
  })
}

function buildPayloadFromJob(job) {
  return buildSemanticPayload({
    job,
    parentSessionId: "parent-1",
    kind: "terminal",
    semanticRevision: 4,
    occurredAt: 1_780_000_000_000,
  })
}

function deliveryFromPayload(payload, generation = 0) {
  const semantic = JSON.parse(payload.payloadText)
  return {
    eventId: semantic.eventId,
    parentSessionId: semantic.parentSessionId,
    jobId: semantic.jobId,
    semanticRevision: semantic.semanticRevision,
    kind: semantic.kind,
    generation,
    payloadText: payload.payloadText,
    semanticHash: payload.semanticHash,
    segments: payload.segments,
  }
}

function render(delivery, segmentIndex = 0, attemptId = ATTEMPT_A, redeliveryOf = null) {
  return renderEventSegment({ delivery, segmentIndex, attemptId, redeliveryOf })
}

function envelopeFromText(text) {
  assert.ok(text.startsWith(`${EVENT_SENTINEL}\n`))
  return JSON.parse(text.slice(EVENT_SENTINEL.length + 1))
}

function textFromEnvelope(envelope) {
  return `${EVENT_SENTINEL}\n${JSON.stringify(envelope)}`
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

function singleSegmentDelivery(resultSummary, generation = Number.MAX_SAFE_INTEGER) {
  const payload = buildPayload({ resultSummary })
  const delivery = deliveryFromPayload(payload, generation)
  delivery.segments = [
    {
      index: 0,
      count: 1,
      start: 0,
      end: Array.from(payload.payloadText).length,
    },
  ]
  return delivery
}

function singleSegmentPayloadFromSemantic(semantic) {
  const payloadText = canonicalJson(semantic)
  return {
    payloadText,
    semanticHash: sha256(payloadText),
    segments: [
      {
        index: 0,
        count: 1,
        start: 0,
        end: Array.from(payloadText).length,
      },
    ],
  }
}

function withInheritedJobProperty(field, value, callback) {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, field)
  Object.defineProperty(Object.prototype, field, {
    value,
    configurable: true,
    enumerable: false,
    writable: true,
  })
  try {
    return callback()
  } finally {
    if (previous) {
      Object.defineProperty(Object.prototype, field, previous)
    } else {
      delete Object.prototype[field]
    }
  }
}

test("canonicalJson sorts object keys without reordering arrays", () => {
  assert.equal(
    canonicalJson({ z: 1, a: { d: 2, b: 3 }, list: ["last", "first", { z: 0, a: 1 }] }),
    '{"a":{"b":3,"d":2},"list":["last","first",{"a":1,"z":0}],"z":1}'
  )
  assert.equal(
    canonicalJson({ text: "中😀", controls: "\n\t\u0000" }),
    '{"controls":"\\n\\t\\u0000","text":"中😀"}'
  )
})

test("canonicalJson permits shared references but rejects cycles at any depth", () => {
  const shared = { z: 1, a: 2 }
  assert.equal(
    canonicalJson({ left: shared, right: shared }),
    '{"left":{"a":2,"z":1},"right":{"a":2,"z":1}}'
  )

  const objectCycle = { name: "root" }
  objectCycle.self = objectCycle
  const arrayCycle = []
  arrayCycle.push(arrayCycle)
  const nestedCycle = { outer: [{ inner: {} }] }
  nestedCycle.outer[0].inner.back = nestedCycle

  for (const value of [objectCycle, arrayCycle, nestedCycle]) {
    assert.throws(() => canonicalJson(value), TypeError)
  }
})

test("canonicalJson rejects values that JSON.stringify would omit or replace", () => {
  const cases = [
    1n,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    { nested: Number.NEGATIVE_INFINITY },
    undefined,
    { omitted: undefined },
    [undefined],
    () => {},
    { omitted: () => {} },
    [() => {}],
    Symbol("value"),
    { omitted: Symbol("value") },
    [Symbol("value")],
    [,],
    new Date(0),
    new Map([["key", "value"]]),
    new Set([1]),
    /pattern/,
    new Uint8Array([1, 2]),
    new Number(1),
    Object.create({ inherited: "not-json" }),
    { toJSON: () => ({ replaced: true }) },
  ]

  const symbolKeyed = { visible: true }
  symbolKeyed[Symbol("hidden")] = "must not disappear"
  cases.push(symbolKeyed)
  const arrayWithExtraData = [1]
  arrayWithExtraData.extra = "must not disappear"
  cases.push(arrayWithExtraData)

  for (const value of cases) {
    assert.throws(() => canonicalJson(value), TypeError)
  }
})

test("canonicalJson rejects lone surrogates in values and object keys", () => {
  for (const value of ["\ud800", "\udfff", { "\ud800": "key" }, { nested: ["ok\udfff"] }]) {
    assert.throws(() => canonicalJson(value), TypeError)
  }
  assert.equal(canonicalJson("valid pair: 😀"), '"valid pair: 😀"')
})

test("normalizeEventError preserves structured Error data and omits raw stacks", () => {
  const error = new TypeError("complete failure 😀")
  error.code = "E_STRUCTURED"
  Object.defineProperty(error, "details", {
    value: { reason: "full details", nested: ["中", { code: 42 }] },
    enumerable: false,
  })
  error.extra = { retained: true }
  error.stack = "raw stack must not be delivered"

  const normalized = normalizeEventError(error)
  assert.deepEqual(normalized, {
    name: "TypeError",
    message: "complete failure 😀",
    code: "E_STRUCTURED",
    details: { reason: "full details", nested: ["中", { code: 42 }] },
    extra: { retained: true },
  })
  assert.equal(Object.hasOwn(normalized, "stack"), false)
  assert.equal(canonicalJson(normalized).includes("raw stack"), false)

  assert.deepEqual(normalizeEventError({ message: "plain", stack: "raw", code: "E" }), {
    code: "E",
    message: "plain",
  })
  assert.equal(normalizeEventError("string failure"), "string failure")
})

test("renderEventSegment rejects persisted errors that are not exactly normalized", () => {
  const payload = buildPayload({
    executionState: "failed",
    error: {
      name: "TypeError",
      message: "complete failure",
      code: "E_COMPLETE",
      details: { reason: "full details", nested: ["中", { code: 42 }] },
    },
  })
  const valid = render(deliveryFromPayload(payload))
  assert.equal(parseEventSegment(valid.text).data, payload.payloadText)

  const semantic = JSON.parse(payload.payloadText)
  semantic.job.error.stack = "raw stack must not be delivered"
  const tampered = singleSegmentPayloadFromSemantic(semantic)

  assert.throws(
    () => render(deliveryFromPayload(tampered)),
    /delivery\.payloadText is not a canonical semantic payload/
  )
})

test("parseEventSegment rejects single-segment errors that are not exactly normalized", () => {
  const payload = buildPayload({
    executionState: "failed",
    error: {
      name: "Error",
      message: "terminal failure",
      code: "E_TERMINAL",
      details: { complete: ["details", "😀"] },
    },
  })
  const valid = render(deliveryFromPayload(payload, 2), 0, ATTEMPT_A, ATTEMPT_B).text
  const semantic = JSON.parse(payload.payloadText)
  semantic.job.error.stack = "raw stack must not be delivered"
  const tampered = singleSegmentPayloadFromSemantic(semantic)
  const envelope = envelopeFromText(valid)
  envelope.data = tampered.payloadText
  envelope.semanticHash = tampered.semanticHash
  envelope.completePayloadHash = tampered.semanticHash

  assert.equal(parseEventSegment(textFromEnvelope(envelope)), null)
})

test("buildSemanticPayload creates the complete canonical immutable observation", () => {
  const error = new Error("terminal failure")
  error.code = "E_FULL"
  error.details = { complete: ["details", "😀"] }
  const payload = buildPayload(
    {
      executionState: "failed",
      description: "full description without truncation 😀",
      resultSummary: "full result without truncation 中",
      error,
    },
    { kind: "result-backfill", semanticRevision: 7 }
  )
  const semantic = JSON.parse(payload.payloadText)

  assert.deepEqual(semantic, {
    schemaVersion: 1,
    eventId: "job-1:7",
    parentSessionId: "parent-1",
    jobId: "job-1",
    hostTaskId: "child-session-1",
    semanticRevision: 7,
    kind: "result-backfill",
    occurredAt: 1_780_000_000_000,
    job: {
      alias: "exp-1",
      agent: "explore",
      description: "full description without truncation 😀",
      executionState: "failed",
      resultSummary: "full result without truncation 中",
      error: {
        name: "Error",
        message: "terminal failure",
        code: "E_FULL",
        details: { complete: ["details", "😀"] },
      },
    },
    authority: "parallel_status",
    supersession: SUPERSESSION,
  })
  assert.equal(payload.payloadText, canonicalJson(semantic))
  assert.equal(payload.semanticHash, sha256(payload.payloadText))
  assert.equal(EVENT_PAYLOAD_SCHEMA_VERSION, 1)
  assert.deepEqual(Object.keys(semantic.job).sort(), [
    "agent",
    "alias",
    "description",
    "error",
    "executionState",
    "resultSummary",
  ])
  for (const field of [
    "generation",
    "attemptId",
    "redeliveryOf",
    "segmentIndex",
    "segmentCount",
    "elapsedSeconds",
    "cache",
    "providerOptions",
  ]) {
    assert.equal(Object.hasOwn(semantic, field), false)
  }
  assert.ok(Object.isFrozen(payload))
  assert.ok(Object.isFrozen(payload.segments))
  assert.ok(payload.segments.every((segment) => Object.isFrozen(segment)))
  assert.throws(() => {
    payload.segments[0].start = 99
  }, TypeError)
})

test("buildSemanticPayload rejects unserializable observations without a partial result", () => {
  const circular = { label: "circular" }
  circular.self = circular
  const invalidErrors = [
    Object.assign(new Error("circular"), { details: circular }),
    Object.assign(new Error("BigInt object"), { details: { value: 1n } }),
    Object.assign(new Error("BigInt array"), { details: [{ nested: [1n] }] }),
    Object.assign(new Error("undefined"), { details: { value: undefined } }),
    Object.assign(new Error("non-finite"), { details: [Number.NaN] }),
    Object.assign(new Error("surrogate"), { message: "bad \ud800" }),
  ]

  for (const error of invalidErrors) {
    assert.throws(() => buildPayload({ error }), TypeError)
  }
  assert.throws(() => buildPayload({ resultSummary: "bad \udfff" }), TypeError)
  assert.throws(() => buildPayload({ description: "bad \ud800" }), TypeError)
})

test("buildSemanticPayload includes optional observations only when they are own properties", () => {
  for (const field of ["resultSummary", "error"]) {
    for (const inheritedValue of [null, `inherited ${field}`]) {
      const job = createJob()
      delete job.resultSummary
      delete job.error

      withInheritedJobProperty(field, inheritedValue, () => {
        const payload = buildPayloadFromJob(job)
        const semantic = JSON.parse(payload.payloadText)
        assert.equal(
          Object.hasOwn(semantic.job, field),
          false,
          `inherited ${field} must not enter the semantic payload`
        )
      })
    }
  }
})

test("buildSemanticPayload rejects inherited required job inputs", () => {
  for (const field of [
    "id",
    "hostTaskId",
    "parentSessionId",
    "alias",
    "agent",
    "description",
    "executionState",
  ]) {
    const job = createJob()
    const inheritedValue = job[field]
    delete job[field]

    withInheritedJobProperty(field, inheritedValue, () => {
      assert.throws(
        () => buildPayloadFromJob(job),
        TypeError,
        `inherited job.${field} must not satisfy required input validation`
      )
    })
  }
})

test("buildSemanticPayload rejects accessors for required and optional job inputs", () => {
  for (const field of [
    "id",
    "hostTaskId",
    "parentSessionId",
    "alias",
    "agent",
    "description",
    "executionState",
    "resultSummary",
    "error",
  ]) {
    const job = createJob()
    const value = job[field]
    Object.defineProperty(job, field, {
      get: () => value,
      configurable: true,
      enumerable: true,
    })

    assert.throws(
      () => buildPayloadFromJob(job),
      TypeError,
      `job.${field} must be an own data property`
    )
  }
})

test("large multibyte payloads round-trip exactly through bounded segments", () => {
  const unit = 'ASCII😀中α\\"\n\u0001'
  const resultSummary = unit.repeat(Math.ceil((120 * 1024) / Buffer.byteLength(unit, "utf8")))
  assert.ok(Buffer.byteLength(resultSummary, "utf8") > 100 * 1024)

  const payload = buildPayload({ resultSummary })
  assert.ok(payload.segments.length > 1)
  const points = Array.from(payload.payloadText)
  const parsedSegments = []
  let expectedStart = 0

  for (const [position, descriptor] of payload.segments.entries()) {
    assert.deepEqual(Object.keys(descriptor).sort(), ["count", "end", "index", "start"])
    assert.equal(descriptor.index, position)
    assert.equal(descriptor.count, payload.segments.length)
    assert.equal(descriptor.start, expectedStart)
    assert.equal(descriptor.end > descriptor.start, true)
    expectedStart = descriptor.end

    const delivery = deliveryFromPayload(payload, Number.MAX_SAFE_INTEGER)
    const rendered = render(delivery, position, ATTEMPT_A, ATTEMPT_B)
    assert.ok(Buffer.byteLength(rendered.text, "utf8") <= EVENT_SEGMENT_LIMIT_BYTES)
    assert.equal(rendered.payloadHash, sha256(rendered.text))
    assert.equal(rendered.segmentIndex, position)
    assert.equal(rendered.segmentCount, payload.segments.length)
    assert.equal(Object.hasOwn(envelopeFromText(rendered.text), "payloadHash"), false)

    const parsed = parseEventSegment(rendered.text)
    assert.ok(parsed)
    assert.equal(parsed.data, points.slice(descriptor.start, descriptor.end).join(""))
    assert.equal(parsed.semanticHash, payload.semanticHash)
    assert.equal(parsed.completePayloadHash, payload.semanticHash)
    assert.equal(parsed.generation, Number.MAX_SAFE_INTEGER)
    assert.equal(parsed.attemptId, ATTEMPT_A)
    assert.equal(parsed.redeliveryOf, ATTEMPT_B)
    parsedSegments.push(parsed.data)
  }

  assert.equal(expectedStart, points.length)
  assert.equal(parsedSegments.join(""), payload.payloadText)
})

test("renderEventSegment permits the exact UTF-8 byte boundary and rejects one byte more", () => {
  const initial = singleSegmentDelivery("a".repeat(1_000))
  const initialText = render(initial, 0, ATTEMPT_A, ATTEMPT_B).text
  const remaining = EVENT_SEGMENT_LIMIT_BYTES - Buffer.byteLength(initialText, "utf8")
  assert.ok(remaining > 0)

  const exact = singleSegmentDelivery("a".repeat(1_000 + remaining))
  const rendered = render(exact, 0, ATTEMPT_A, ATTEMPT_B)
  assert.equal(Buffer.byteLength(rendered.text, "utf8"), EVENT_SEGMENT_LIMIT_BYTES)
  assert.ok(parseEventSegment(rendered.text))

  const oversized = singleSegmentDelivery("a".repeat(1_001 + remaining))
  assert.throws(() => render(oversized, 0, ATTEMPT_A, ATTEMPT_B), RangeError)
})

test("semantic identity is stable across delivery generation, attempts, redelivery, and position", () => {
  const payload = buildPayload({ resultSummary: "😀".repeat(20_000) })
  const firstDelivery = deliveryFromPayload(payload, 0)
  const laterDelivery = deliveryFromPayload(payload, 99)
  const first = render(firstDelivery, 0, ATTEMPT_A)
  const redelivered = render(laterDelivery, 0, ATTEMPT_B, ATTEMPT_A)

  assert.equal(firstDelivery.payloadText, laterDelivery.payloadText)
  assert.equal(firstDelivery.semanticHash, laterDelivery.semanticHash)
  assert.notEqual(first.payloadHash, redelivered.payloadHash)
  const firstParsed = parseEventSegment(first.text)
  const redeliveredParsed = parseEventSegment(redelivered.text)
  assert.equal(firstParsed.semanticHash, redeliveredParsed.semanticHash)
  assert.equal(firstParsed.completePayloadHash, redeliveredParsed.completePayloadHash)
  assert.equal(firstParsed.data, redeliveredParsed.data)

  if (payload.segments.length > 1) {
    const laterPosition = parseEventSegment(render(laterDelivery, 1, ATTEMPT_C).text)
    assert.equal(laterPosition.semanticHash, firstParsed.semanticHash)
    assert.equal(laterPosition.completePayloadHash, firstParsed.completePayloadHash)
    assert.notEqual(laterPosition.segmentIndex, firstParsed.segmentIndex)
  }
})

test("parseEventSegment returns the exact parsed transport interface", () => {
  const payload = buildPayload()
  const delivery = deliveryFromPayload(payload, 3)
  const rendered = render(delivery, 0, ATTEMPT_A, ATTEMPT_B)
  const parsed = parseEventSegment(rendered.text)

  assert.deepEqual(parsed, {
    eventId: "job-1:4",
    parentSessionId: "parent-1",
    jobId: "job-1",
    semanticRevision: 4,
    generation: 3,
    attemptId: ATTEMPT_A,
    redeliveryOf: ATTEMPT_B,
    semanticHash: payload.semanticHash,
    completePayloadHash: payload.semanticHash,
    segmentIndex: 0,
    segmentCount: 1,
    data: payload.payloadText,
  })
})

test("parseEventSegment fails closed for malformed input and missing envelope fields", () => {
  const payload = buildPayload()
  const valid = render(deliveryFromPayload(payload, 2), 0, ATTEMPT_A, ATTEMPT_B).text
  const envelope = envelopeFromText(valid)
  const invalidTexts = [
    null,
    undefined,
    42,
    {},
    "",
    EVENT_SENTINEL,
    `${EVENT_SENTINEL}\n{`,
    valid.replace(EVENT_SENTINEL, "OMAGENTS_DURABLE_EVENT_V2"),
    `${EVENT_SENTINEL}\n ${JSON.stringify(envelope)}`,
  ]

  for (const field of Object.keys(envelope)) {
    const omitted = { ...envelope }
    delete omitted[field]
    invalidTexts.push(textFromEnvelope(omitted))
  }

  for (const text of invalidTexts) {
    assert.doesNotThrow(() => parseEventSegment(text))
    assert.equal(parseEventSegment(text), null)
  }
})

test("parseEventSegment rejects invalid schema, counts, indexes, generations, and identities", () => {
  const valid = render(deliveryFromPayload(buildPayload(), 2), 0, ATTEMPT_A, ATTEMPT_B).text
  const envelope = envelopeFromText(valid)
  const mutations = [
    { schemaVersion: 0 },
    { schemaVersion: 2 },
    { schemaVersion: "1" },
    { semanticRevision: 0 },
    { semanticRevision: 1.5 },
    { semanticRevision: Number.MAX_SAFE_INTEGER + 1 },
    { eventId: "another-job:4" },
    { parentSessionId: "" },
    { jobId: 1 },
    { hostTaskId: null },
    { kind: "unknown" },
    { occurredAt: "1_780_000_000_000" },
    { generation: -1 },
    { generation: 1.5 },
    { generation: Number.MAX_SAFE_INTEGER + 1 },
    { generation: "2" },
    { attemptId: "short" },
    { attemptId: `${ATTEMPT_A}x` },
    { attemptId: `!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!` },
    { redeliveryOf: "short" },
    { redeliveryOf: 42 },
    { redeliveryOf: ATTEMPT_A },
    { segmentIndex: -1 },
    { segmentIndex: 1 },
    { segmentIndex: 0.5 },
    { segmentIndex: "0" },
    { segmentCount: 0 },
    { segmentCount: -1 },
    { segmentCount: 1.5 },
    { segmentCount: "1" },
    { segmentCount: Number.MAX_SAFE_INTEGER + 1 },
    { data: null },
    { data: 42 },
    { data: "bad \ud800" },
  ]

  for (const mutation of mutations) {
    assert.equal(parseEventSegment(textFromEnvelope({ ...envelope, ...mutation })), null)
  }
})

test("parseEventSegment rejects invalid hashes and complete-payload mismatches", () => {
  const valid = render(deliveryFromPayload(buildPayload(), 2), 0, ATTEMPT_A, ATTEMPT_B).text
  const envelope = envelopeFromText(valid)
  const alternateHash = "f".repeat(64)
  const mutations = [
    { semanticHash: "A".repeat(64) },
    { semanticHash: "not-a-hash" },
    { completePayloadHash: "f".repeat(63) },
    { completePayloadHash: alternateHash },
    { semanticHash: alternateHash, completePayloadHash: alternateHash },
    { data: `${envelope.data} ` },
    { parentSessionId: "parent-2" },
    { jobId: "job-2", eventId: "job-2:4" },
    { semanticRevision: 5, eventId: "job-1:5" },
    { hostTaskId: "another-child" },
    { kind: "launched" },
    { occurredAt: 1_780_000_000_001 },
  ]

  for (const mutation of mutations) {
    assert.equal(parseEventSegment(textFromEnvelope({ ...envelope, ...mutation })), null)
  }
})
