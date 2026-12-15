import { test } from "node:test"
import assert from "node:assert/strict"

import { assertCandidateHostPort } from "../packages/opencode/src/durable-v2/host-port.js"
import {
  classifyCandidateFailure,
  hashRequestMessage,
  readSuccessfulPrimaryProof,
} from "../packages/opencode/src/durable-v2/request-proof.js"

const HASH_ALGORITHM = "opencode-request-message-sha256-v1"
const PARENT = "parent-1"
const HASH_A = "a".repeat(64)
const HASH_B = "b".repeat(64)

// Independently specified canonical UTF-8 fixture:
// {"futureModelField":{"alpha":true,"zeta":[3,2,1]},"id":"message-1","parts":[{"metadata":{"partState":"kept"},"text":"board: 汉字 🚀","type":"text"},{"type":"data","value":{"a":"é","z":1}}],"role":"user"}
const BASE_REQUEST_HASH = "03857d2c8bf0c7aa9ce528816e35b797977238db0c48ee4a71a954d9bdf8665e"

function requestMessage() {
  return {
    id: "message-1",
    role: "user",
    parts: [
      {
        type: "text",
        text: "board: 汉字 🚀",
        metadata: { partState: "kept" },
      },
      { type: "data", value: { z: 1, a: "é" } },
    ],
    futureModelField: { zeta: [3, 2, 1], alpha: true },
    metadata: { internal: "stored only", trace: "not model visible" },
  }
}

function successfulPrimaryEvent() {
  return {
    type: "experimental.idle",
    sessionID: PARENT,
    lastSuccessfulPrimary: {
      hashAlgorithm: HASH_ALGORITHM,
      messageIDs: ["message-1", "message-2"],
      messageHashes: {
        "message-1": HASH_A,
        "message-2": HASH_B,
      },
    },
  }
}

function changedProof(change) {
  const event = successfulPrimaryEvent()
  change(event, event.lastSuccessfulPrimary)
  return event
}

function defineGetter(object, key, value, onRead) {
  Object.defineProperty(object, key, {
    configurable: true,
    enumerable: true,
    get() {
      onRead()
      return value
    },
  })
}

function validHostPort() {
  return {
    hostVersion: "internal-fixture-1",
    getModelRef(parent) {
      return `model:${parent}`
    },
    getCompactionEpoch(parent) {
      return `epoch:${parent}`
    },
    async synthetic({ parentSessionId, text }) {
      return { messageId: `${parentSessionId}:${text.length}` }
    },
    capabilities: {
      successfulPrimaryHash: HASH_ALGORITHM,
      typedCapacityErrors: true,
    },
  }
}

function primaryCapacityError() {
  return {
    code: "SESSION_INPUT_TOO_LARGE",
    retryable: false,
    sessionID: PARENT,
    scope: "primary-request",
    requestKind: "primary",
    attemptMessageID: "message-1",
    modelRef: "exact-model",
    compactionEpoch: "epoch-1",
  }
}

function primaryAttemptContext() {
  return {
    parentSessionId: PARENT,
    requestKind: "primary",
    attemptMessageId: "message-1",
    expectedModelRef: "exact-model",
    expectedCompactionEpoch: "epoch-1",
  }
}

function syntheticAdmissionAttempt() {
  const error = {
    ...primaryCapacityError(),
    scope: "synthetic-admission",
    requestKind: "synthetic-admission",
  }
  delete error.attemptMessageID
  const context = { ...primaryAttemptContext(), requestKind: "synthetic-admission" }
  delete context.attemptMessageId
  return { error, context }
}

function changedFailure(change) {
  const error = primaryCapacityError()
  const context = primaryAttemptContext()
  change(error, context)
  return { error, context }
}

test("assertCandidateHostPort accepts the complete injected internal port", () => {
  const host = validHostPort()
  assert.equal(assertCandidateHostPort(host), host)
})

test("assertCandidateHostPort rejects every missing or incorrect port prerequisite", () => {
  const cases = [
    ["host", null],
    ["hostVersion", { ...validHostPort(), hostVersion: "" }],
    ["getModelRef", { ...validHostPort(), getModelRef: null }],
    ["getCompactionEpoch", { ...validHostPort(), getCompactionEpoch: "epoch-1" }],
    ["synthetic", { ...validHostPort(), synthetic: {} }],
    ["capabilities", { ...validHostPort(), capabilities: null }],
    [
      "successfulPrimaryHash",
      {
        ...validHostPort(),
        capabilities: { successfulPrimaryHash: "sha256", typedCapacityErrors: true },
      },
    ],
    [
      "typedCapacityErrors",
      {
        ...validHostPort(),
        capabilities: { successfulPrimaryHash: HASH_ALGORITHM, typedCapacityErrors: false },
      },
    ],
  ]

  for (const [field, host] of cases) {
    assert.throws(() => assertCandidateHostPort(host), { name: "TypeError" }, field)
  }
})

test("assertCandidateHostPort validates shape without invoking host methods", () => {
  const host = validHostPort()
  host.getModelRef = () => {
    throw new Error("must not probe getModelRef")
  }
  host.getCompactionEpoch = () => {
    throw new Error("must not probe getCompactionEpoch")
  }
  host.synthetic = () => {
    throw new Error("must not probe synthetic")
  }

  assert.equal(assertCandidateHostPort(host), host)
})

test("hashRequestMessage matches an independent canonical UTF-8 SHA-256 fixture", () => {
  const hash = hashRequestMessage(requestMessage())
  assert.equal(hash, BASE_REQUEST_HASH)
  assert.match(hash, /^[0-9a-f]{64}$/)
})

test("hashRequestMessage excludes only message metadata and sorts object keys", () => {
  const equivalent = {
    metadata: { internal: "different stored state" },
    futureModelField: { alpha: true, zeta: [3, 2, 1] },
    parts: [
      {
        metadata: { partState: "kept" },
        text: "board: 汉字 🚀",
        type: "text",
      },
      { value: { a: "é", z: 1 }, type: "data" },
    ],
    role: "user",
    id: "message-1",
  }

  assert.equal(hashRequestMessage(equivalent), BASE_REQUEST_HASH)
})

test("hashRequestMessage preserves array order and detects part and same-ID text edits", () => {
  const reordered = requestMessage()
  reordered.parts.reverse()
  const editedPart = requestMessage()
  editedPart.parts[1].value.z = 2
  const rewritten = requestMessage()
  rewritten.parts[0].text = "board: rewritten 汉字 🚀"

  const cases = [
    [reordered, "e718ec2cce21d4810a6d9f94eac16cb5a4049771bdb65d37d78914814cba368b"],
    [editedPart, "d0e628acf7e06aa4967ed50e6c66a76e50933a4beaf5e13d071bb88c20513fa7"],
    [rewritten, "d343e3bdd4bb9c91745bf5f469e8477c106a61b2abcfd803169bd981c10ab300"],
  ]
  for (const [message, expected] of cases) {
    const hash = hashRequestMessage(message)
    assert.equal(hash, expected)
    assert.notEqual(hash, BASE_REQUEST_HASH)
  }
})

test("readSuccessfulPrimaryProof returns a detached exact proof snapshot", () => {
  const event = successfulPrimaryEvent()
  const proof = readSuccessfulPrimaryProof(event, PARENT)

  assert.deepEqual(proof, {
    hashAlgorithm: HASH_ALGORITHM,
    messageIDs: ["message-1", "message-2"],
    messageHashes: { "message-1": HASH_A, "message-2": HASH_B },
  })
  assert.notEqual(proof.messageIDs, event.lastSuccessfulPrimary.messageIDs)
  assert.notEqual(proof.messageHashes, event.lastSuccessfulPrimary.messageHashes)

  event.lastSuccessfulPrimary.messageIDs.push("message-3")
  event.lastSuccessfulPrimary.messageHashes["message-1"] = "c".repeat(64)
  event.lastSuccessfulPrimary.messageHashes["message-3"] = "d".repeat(64)

  assert.deepEqual(proof, {
    hashAlgorithm: HASH_ALGORITHM,
    messageIDs: ["message-1", "message-2"],
    messageHashes: { "message-1": HASH_A, "message-2": HASH_B },
  })
})

test("readSuccessfulPrimaryProof rejects a missing event type", () => {
  const event = changedProof((event) => delete event.type)
  assert.equal(readSuccessfulPrimaryProof(event, PARENT), null)
})

test("readSuccessfulPrimaryProof rejects a wrong event type", () => {
  const event = changedProof((event) => (event.type = "session.idle"))
  assert.equal(readSuccessfulPrimaryProof(event, PARENT), null)
})

test("readSuccessfulPrimaryProof rejects accessor-backed required proof data", () => {
  const cases = [
    [
      "event type",
      (event, _proof, onRead) => defineGetter(event, "type", "experimental.idle", onRead),
    ],
    ["event parent", (event, _proof, onRead) => defineGetter(event, "sessionID", PARENT, onRead)],
    [
      "proof",
      (event, proof, onRead) => defineGetter(event, "lastSuccessfulPrimary", proof, onRead),
    ],
    [
      "hash algorithm",
      (_event, proof, onRead) => defineGetter(proof, "hashAlgorithm", HASH_ALGORITHM, onRead),
    ],
    [
      "message IDs",
      (_event, proof, onRead) => defineGetter(proof, "messageIDs", proof.messageIDs, onRead),
    ],
    [
      "message hashes",
      (_event, proof, onRead) => defineGetter(proof, "messageHashes", proof.messageHashes, onRead),
    ],
    [
      "message ID entry",
      (_event, proof, onRead) => defineGetter(proof.messageIDs, "0", "message-1", onRead),
    ],
  ]

  for (const [name, change] of cases) {
    let reads = 0
    const event = successfulPrimaryEvent()
    change(event, event.lastSuccessfulPrimary, () => reads++)
    assert.equal(readSuccessfulPrimaryProof(event, PARENT), null, name)
    assert.equal(reads, 0, `${name} accessor was invoked`)
  }
})

test("readSuccessfulPrimaryProof rejects a changing messageIDs getter", () => {
  const event = successfulPrimaryEvent()
  const proof = event.lastSuccessfulPrimary
  const validMessageIDs = proof.messageIDs
  let reads = 0
  Object.defineProperty(proof, "messageIDs", {
    configurable: true,
    enumerable: true,
    get() {
      reads++
      return reads <= 2 ? validMessageIDs : []
    },
  })
  proof.messageHashes = {}

  assert.equal(readSuccessfulPrimaryProof(event, PARENT), null)
  assert.equal(reads, 0, "changing accessor was invoked")
})

test("readSuccessfulPrimaryProof rejects sparse and inherited message ID entries", () => {
  const sparse = changedProof((_event, proof) => {
    proof.messageIDs = new Array(2)
    proof.messageIDs[1] = "message-2"
  })
  assert.equal(readSuccessfulPrimaryProof(sparse, PARENT), null, "sparse array")

  const inherited = changedProof((_event, proof) => {
    const messageIDs = new Array(2)
    messageIDs[1] = "message-2"
    const prototype = Object.create(Array.prototype)
    Object.defineProperty(prototype, "0", { value: "message-1" })
    Object.setPrototypeOf(messageIDs, prototype)
    proof.messageIDs = messageIDs
  })
  assert.equal(readSuccessfulPrimaryProof(inherited, PARENT), null, "inherited array entry")
})

test("readSuccessfulPrimaryProof rejects Object.prototype-inherited required fields", () => {
  const cases = [
    ["type", "event"],
    ["sessionID", "event"],
    ["lastSuccessfulPrimary", "event"],
    ["hashAlgorithm", "proof"],
    ["messageIDs", "proof"],
    ["messageHashes", "proof"],
  ]

  for (const [field, location] of cases) {
    const event = successfulPrimaryEvent()
    const object = location === "event" ? event : event.lastSuccessfulPrimary
    const inheritedValue = object[field]
    delete object[field]
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, field)
    Object.defineProperty(Object.prototype, field, {
      configurable: true,
      writable: true,
      value: inheritedValue,
    })

    let result
    try {
      result = readSuccessfulPrimaryProof(event, PARENT)
    } finally {
      if (previous) Object.defineProperty(Object.prototype, field, previous)
      else delete Object.prototype[field]
    }
    assert.equal(result, null, field)
  }
})

test("readSuccessfulPrimaryProof fails closed for wrong-parent and malformed proofs", () => {
  const cases = [
    ["missing event", null],
    ["wrong parent", successfulPrimaryEvent(), "parent-2"],
    ["event parent mismatch", changedProof((event) => (event.sessionID = "parent-2"))],
    ["missing proof", changedProof((event) => delete event.lastSuccessfulPrimary)],
    ["null proof", changedProof((event) => (event.lastSuccessfulPrimary = null))],
    ["unknown algorithm", changedProof((_event, proof) => (proof.hashAlgorithm = "sha256"))],
    ["missing IDs", changedProof((_event, proof) => delete proof.messageIDs)],
    ["non-array IDs", changedProof((_event, proof) => (proof.messageIDs = "message-1"))],
    ["empty IDs", changedProof((_event, proof) => (proof.messageIDs = []))],
    ["non-string ID", changedProof((_event, proof) => (proof.messageIDs[0] = 1))],
    ["empty ID", changedProof((_event, proof) => (proof.messageIDs[0] = ""))],
    [
      "duplicate ID",
      changedProof((_event, proof) => (proof.messageIDs = ["message-1", "message-1"])),
    ],
    ["missing hashes", changedProof((_event, proof) => delete proof.messageHashes)],
    ["null hashes", changedProof((_event, proof) => (proof.messageHashes = null))],
    ["array hashes", changedProof((_event, proof) => (proof.messageHashes = [HASH_A, HASH_B]))],
    [
      "missing listed hash",
      changedProof((_event, proof) => delete proof.messageHashes["message-2"]),
    ],
    [
      "conflicting unlisted hash",
      changedProof((_event, proof) => (proof.messageHashes["message-3"] = "c".repeat(64))),
    ],
    ["non-string hash", changedProof((_event, proof) => (proof.messageHashes["message-1"] = 1))],
    ["short hash", changedProof((_event, proof) => (proof.messageHashes["message-1"] = "abc"))],
    [
      "uppercase hash",
      changedProof((_event, proof) => (proof.messageHashes["message-1"] = HASH_A.toUpperCase())),
    ],
    [
      "inherited hash is not proof",
      changedProof((_event, proof) => {
        proof.messageIDs = ["toString"]
        proof.messageHashes = {}
      }),
    ],
  ]

  for (const [name, event, parent = PARENT] of cases) {
    assert.equal(readSuccessfulPrimaryProof(event, parent), null, name)
  }
})

test("classifyCandidateFailure accepts the exact primary typed capacity correlation", () => {
  assert.equal(
    classifyCandidateFailure(primaryCapacityError(), primaryAttemptContext()),
    "capacity"
  )

  const errorInstance = Object.assign(new Error("typed host capacity"), primaryCapacityError())
  assert.equal(classifyCandidateFailure(errorInstance, primaryAttemptContext()), "capacity")
})

test("classifyCandidateFailure uses synthetic rejection context without an attempt message ID", () => {
  const { error, context } = syntheticAdmissionAttempt()
  assert.equal(classifyCandidateFailure(error, context), "capacity")

  const errorInstance = Object.assign(new Error("typed synthetic capacity"), error)
  assert.equal(classifyCandidateFailure(errorInstance, context), "capacity")
})

test("classifyCandidateFailure requires the exact synthetic-admission request kind", () => {
  const cases = [
    ["missing", (error) => delete error.requestKind],
    ["primary", (error) => (error.requestKind = "primary")],
  ]

  for (const [name, change] of cases) {
    const { error, context } = syntheticAdmissionAttempt()
    change(error)
    assert.equal(classifyCandidateFailure(error, context), "ordinary", name)
  }
})

test("classifyCandidateFailure keeps wrong correlation and malformed typed errors ordinary", () => {
  const cases = [
    ["missing error", null, primaryAttemptContext()],
    ["provider-like message", new Error("provider input too large"), primaryAttemptContext()],
    ["HTTP status only", { status: 413 }, primaryAttemptContext()],
    ["wrong code", changedFailure((error) => (error.code = "INPUT_TOO_LARGE"))],
    ["retryable", changedFailure((error) => (error.retryable = true))],
    ["missing retryable", changedFailure((error) => delete error.retryable)],
    ["wrong parent", changedFailure((error) => (error.sessionID = "parent-2"))],
    [
      "wrong context parent",
      changedFailure((_error, context) => (context.parentSessionId = "parent-2")),
    ],
    ["wrong scope", changedFailure((error) => (error.scope = "synthetic-admission"))],
    ["missing scope", changedFailure((error) => delete error.scope)],
    [
      "wrong error request kind",
      changedFailure((error) => (error.requestKind = "synthetic-admission")),
    ],
    ["missing error request kind", changedFailure((error) => delete error.requestKind)],
    ["wrong attempt", changedFailure((error) => (error.attemptMessageID = "message-2"))],
    ["missing attempt", changedFailure((error) => delete error.attemptMessageID)],
    [
      "wrong context attempt",
      changedFailure((_error, context) => (context.attemptMessageId = "message-2")),
    ],
    [
      "missing context attempt",
      changedFailure((_error, context) => delete context.attemptMessageId),
    ],
    ["wrong model", changedFailure((error) => (error.modelRef = "other-model"))],
    ["missing model", changedFailure((error) => delete error.modelRef)],
    [
      "wrong expected model",
      changedFailure((_error, context) => (context.expectedModelRef = "other-model")),
    ],
    [
      "missing expected model",
      changedFailure((_error, context) => delete context.expectedModelRef),
    ],
    ["wrong epoch", changedFailure((error) => (error.compactionEpoch = "epoch-2"))],
    ["missing epoch", changedFailure((error) => delete error.compactionEpoch)],
    [
      "wrong expected epoch",
      changedFailure((_error, context) => (context.expectedCompactionEpoch = "epoch-2")),
    ],
    [
      "missing expected epoch",
      changedFailure((_error, context) => delete context.expectedCompactionEpoch),
    ],
    [
      "synthetic context with primary error",
      changedFailure((_error, context) => (context.requestKind = "synthetic-admission")),
    ],
  ]

  for (const [name, error, context] of cases) {
    const actual =
      context === undefined
        ? classifyCandidateFailure(error)
        : classifyCandidateFailure(error, context)
    assert.equal(actual, "ordinary", name)
  }
})

test("classifyCandidateFailure rejects compaction, title, generate, and control-only kinds", () => {
  for (const requestKind of ["compaction", "title", "generate", "control-only"]) {
    const context = { ...primaryAttemptContext(), requestKind }
    assert.equal(classifyCandidateFailure(primaryCapacityError(), context), "ordinary", requestKind)
  }
})

test("classifyCandidateFailure rejects wrong synthetic parent, model, and epoch", () => {
  const { error: baseError, context: baseContext } = syntheticAdmissionAttempt()

  const cases = [
    ["parent", (error) => (error.sessionID = "parent-2")],
    ["scope", (error) => (error.scope = "primary-request")],
    ["model", (error) => (error.modelRef = "other-model")],
    ["epoch", (error) => (error.compactionEpoch = "epoch-2")],
  ]
  for (const [name, change] of cases) {
    const error = { ...baseError }
    change(error)
    assert.equal(classifyCandidateFailure(error, baseContext), "ordinary", name)
  }
})

function exactCandidateMessage() {
  return {
    id: "message-1",
    role: "user",
    parts: [{ type: "text", text: "OMAGENTS_DURABLE_EVENT_V1\n{}" }],
    futureModelField: { z: 1, a: true },
    metadata: { storedOnly: "excluded" },
  }
}

test("readCandidateRequestMessage returns an exact fixed-hash snapshot", async () => {
  const { readCandidateRequestMessage } =
    await import("../packages/opencode/src/durable-v2/request-proof.js")
  assert.equal(typeof readCandidateRequestMessage, "function")

  // Independently specified canonical bytes, excluding top-level metadata:
  // {"futureModelField":{"a":true,"z":1},"id":"message-1","parts":[{"text":"OMAGENTS_DURABLE_EVENT_V1\n{}","type":"text"}],"role":"user"}
  assert.deepEqual(
    readCandidateRequestMessage(
      exactCandidateMessage(),
      "message-1",
      "OMAGENTS_DURABLE_EVENT_V1\n{}"
    ),
    {
      messageId: "message-1",
      text: "OMAGENTS_DURABLE_EVENT_V1\n{}",
      requestHash: "6eb1f72c912b93c5ec3a90430e13ce98a79576fae0108157a08b37d8f732b2e0",
    }
  )
})

test("readCandidateRequestMessage fails closed for changed, ambiguous, inherited, or accessor data", async () => {
  const { readCandidateRequestMessage } =
    await import("../packages/opencode/src/durable-v2/request-proof.js")
  const text = "OMAGENTS_DURABLE_EVENT_V1\n{}"
  const cases = [
    ["wrong ID", exactCandidateMessage(), "message-2", text],
    ["changed text", exactCandidateMessage(), "message-1", `${text}\n`],
    ["missing message", null, "message-1", text],
    [
      "extra model-visible part",
      {
        ...exactCandidateMessage(),
        parts: [...exactCandidateMessage().parts, { type: "text", text: "extra" }],
      },
      "message-1",
      text,
    ],
    [
      "inherited ID",
      Object.assign(Object.create({ id: "message-1" }), {
        role: "user",
        parts: [{ type: "text", text }],
      }),
      "message-1",
      text,
    ],
  ]
  for (const [name, message, messageId, expectedText] of cases) {
    assert.equal(readCandidateRequestMessage(message, messageId, expectedText), null, name)
  }

  let reads = 0
  const accessor = exactCandidateMessage()
  defineGetter(accessor, "id", "message-1", () => reads++)
  assert.equal(readCandidateRequestMessage(accessor, "message-1", text), null)
  assert.equal(reads, 0, "candidate inspection never invokes an accessor")
})
