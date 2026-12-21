import assert from "node:assert/strict"
import { test } from "node:test"

import * as core from "../src/index.js"
import { REFERENCE_HOST_MANIFEST } from "./fixtures/reference-host/manifest.js"

const MANIFEST_DESCRIPTORS = [
  "hook:reference.interrupt",
  "activation:tools",
  "lsp:engine",
  "ownership:owned",
  "board:durable",
  "board:artifacts",
]

const BARRIER_DESCRIPTORS = [
  "barrier:durable-admission",
  "barrier:attempt-binding",
  "barrier:crash-reconciliation",
  "ownership:owned",
  "board:durable",
  "board:writable",
]

const AUTHORIZATION_DESCRIPTORS = [
  "authorization:principal-binding",
  "authorization:scope-enforcement",
  "authorization:action-binding",
  "authorization:denial-semantics",
]

const ALL_DESCRIPTORS = [
  ...new Set([...MANIFEST_DESCRIPTORS, ...BARRIER_DESCRIPTORS, ...AUTHORIZATION_DESCRIPTORS]),
]

// Reserved .invalid test data only. This is not evidence about MCP Tasks or any
// real upstream specification, host, or capability.
const SYNTHETIC_STANDARDIZATION = {
  status: "standardized",
  specification: "Synthetic capability specification",
  version: "1.0.0",
  source: "https://example.invalid/synthetic-capability-specification",
  sourceSha256: "a".repeat(64),
}

function completeEvidence() {
  return {
    hooks: { "reference.interrupt": true },
    activation: { tools: true },
    lsp: { engine: true },
    ownership: "owned",
    board: { status: "durable", writable: true, artifacts: true },
    barrier: {
      "durable-admission": true,
      "attempt-binding": true,
      "crash-reconciliation": true,
    },
    authorization: {
      "principal-binding": true,
      "scope-enforcement": true,
      "action-binding": true,
      "denial-semantics": true,
    },
  }
}

function createProvider({
  kind = "capability",
  id = "synthetic-capability",
  host = "reference-host",
  descriptors = ALL_DESCRIPTORS,
  providesStandardization = kind === "capability",
  standardization = kind === "capability" ? SYNTHETIC_STANDARDIZATION : undefined,
  evidence = completeEvidence(),
  reportCandidate,
  collect,
} = {}) {
  return {
    schemaVersion: 1,
    provides: {
      standardization: providesStandardization,
      descriptors: [...descriptors],
    },
    async collect(candidate) {
      if (collect) return collect(candidate)
      return {
        schemaVersion: 1,
        candidate: reportCandidate ?? candidate,
        hostVersion: "1.0.0",
        ...(standardization === undefined ? {} : { standardization }),
        evidence,
      }
    },
  }
}

async function evaluate(candidate) {
  assert.equal(
    typeof core.evaluateEcosystemOnboarding,
    "function",
    "the ecosystem onboarding evaluator exists on the Core surface"
  )
  return core.evaluateEcosystemOnboarding(candidate)
}

function capabilityCandidate(evidenceProvider, overrides = {}) {
  return {
    kind: "capability",
    id: "synthetic-capability",
    host: "reference-host",
    manifest: structuredClone(REFERENCE_HOST_MANIFEST),
    evidenceProvider,
    ...overrides,
  }
}

test("MCP Tasks is not admitted from enthusiasm or candidate-level standardization claims", async () => {
  const provider = createProvider({
    id: "mcp-tasks",
    standardization: null,
    evidence: {},
  })
  const result = await evaluate(
    capabilityCandidate(provider, {
      id: "mcp-tasks",
      standardization: SYNTHETIC_STANDARDIZATION,
      requested: true,
    })
  )

  assert.equal(result.schemaVersion, 1)
  assert.equal(result.gates.manifest.status, "supported")
  assert.equal(result.gates["evidence-provider"].status, "supported")
  assert.equal(result.gates["upstream-standardization"].status, "unknown")
  assert.equal(result.admitted, false)
  assert.equal(result.enabled, false)
})

test("a capability without durable pre-start barrier evidence is refused", async () => {
  const evidence = completeEvidence()
  delete evidence.barrier
  const result = await evaluate(capabilityCandidate(createProvider({ evidence })))

  assert.equal(result.gates["upstream-standardization"].status, "supported")
  assert.equal(result.gates["durable-pre-start-barrier"].status, "unknown")
  assert.equal(result.gates["authorization-semantics"].status, "supported")
  assert.equal(result.status, "unknown")
  assert.equal(result.admitted, false)
  assert.equal(result.enabled, false)
})

test("a capability without authorization semantics is refused even with barrier evidence", async () => {
  const evidence = completeEvidence()
  delete evidence.authorization
  const missing = await evaluate(capabilityCandidate(createProvider({ evidence })))

  assert.equal(missing.gates["durable-pre-start-barrier"].status, "supported")
  assert.equal(missing.gates["authorization-semantics"].status, "unknown")
  assert.equal(missing.admitted, false)
  assert.equal(missing.enabled, false)

  const refutedEvidence = completeEvidence()
  for (const key of Object.keys(refutedEvidence.authorization)) {
    refutedEvidence.authorization[key] = false
  }
  const refuted = await evaluate(capabilityCandidate(createProvider({ evidence: refutedEvidence })))
  assert.equal(refuted.gates["authorization-semantics"].status, "unsupported")
  assert.equal(refuted.status, "unsupported")
  assert.equal(refuted.admitted, false)
})

test("an evidence provider must declare every manifest and capability descriptor", async () => {
  const descriptors = ALL_DESCRIPTORS.filter(
    (descriptor) => descriptor !== "barrier:durable-admission"
  )
  const result = await evaluate(capabilityCandidate(createProvider({ descriptors })))

  assert.equal(result.gates["evidence-provider"].status, "unknown")
  assert.deepEqual(result.gates["evidence-provider"].missing, ["barrier:durable-admission"])
  assert.equal(
    result.gates["durable-pre-start-barrier"].status,
    "supported",
    "provider incompleteness is independent from the supplied runtime values"
  )
  assert.equal(result.admitted, false)
})

test("a manifest-complete synthetic host is admitted from data alone without enabling the unknown", async () => {
  const evidence = completeEvidence()
  delete evidence.activation
  delete evidence.lsp
  const provider = createProvider({
    kind: "host",
    id: "reference-host",
    descriptors: MANIFEST_DESCRIPTORS,
    evidence,
  })
  const result = await evaluate({
    kind: "host",
    id: "reference-host",
    manifest: structuredClone(REFERENCE_HOST_MANIFEST),
    evidenceProvider: provider,
  })

  assert.deepEqual(Object.keys(result.gates), [
    "manifest",
    "evidence-provider",
    "upstream-standardization",
    "durable-pre-start-barrier",
    "authorization-semantics",
  ])
  assert.equal(result.gates.manifest.status, "supported")
  assert.equal(result.gates["evidence-provider"].status, "supported")
  for (const gate of [
    "upstream-standardization",
    "durable-pre-start-barrier",
    "authorization-semantics",
  ]) {
    assert.equal(result.gates[gate].status, "not-applicable")
    assert.equal(result.gates[gate].applicable, false)
  }
  assert.equal(result.status, "supported")
  assert.equal(result.admitted, true)
  assert.equal(result.enabled, false)
  assert.equal(result.hostCapabilities.capabilities.cancel.status, "supported")
  assert.equal(result.hostCapabilities.capabilities.lsp.status, "unknown")
  assert.throws(
    () => core.assertCapability(result.hostCapabilities, "lsp"),
    core.UnsupportedCapabilityError
  )
  assert.equal(
    core.isSupportedHostId("reference-host"),
    false,
    "evaluation never mutates the default host registry"
  )
})

test("an invalid manifest refuses admission before invoking the provider", async () => {
  const manifest = structuredClone(REFERENCE_HOST_MANIFEST)
  delete manifest.capabilities.operations.cancel.requirements
  let calls = 0
  const provider = createProvider({
    kind: "host",
    id: "reference-host",
    descriptors: MANIFEST_DESCRIPTORS,
    collect: async () => {
      calls += 1
      throw new Error("must not be called")
    },
  })
  const result = await evaluate({
    kind: "host",
    id: "reference-host",
    manifest,
    evidenceProvider: provider,
  })

  assert.equal(calls, 0)
  assert.equal(result.gates.manifest.status, "unsupported")
  assert.equal(result.gates["evidence-provider"].status, "unknown")
  assert.equal(result.status, "unsupported")
  assert.equal(result.admitted, false)
})

test("provider failure and identity mismatch stay unknown and leak no private details", async () => {
  const failure = await evaluate({
    kind: "host",
    id: "reference-host",
    manifest: structuredClone(REFERENCE_HOST_MANIFEST),
    evidenceProvider: createProvider({
      kind: "host",
      id: "reference-host",
      descriptors: MANIFEST_DESCRIPTORS,
      collect: async () => {
        throw new Error("private provider failure")
      },
    }),
  })
  assert.equal(failure.gates["evidence-provider"].status, "unknown")
  assert.equal(failure.admitted, false)
  assert.doesNotMatch(JSON.stringify(failure), /private provider failure/)

  const mismatch = await evaluate({
    kind: "host",
    id: "reference-host",
    manifest: structuredClone(REFERENCE_HOST_MANIFEST),
    evidenceProvider: createProvider({
      kind: "host",
      id: "reference-host",
      descriptors: MANIFEST_DESCRIPTORS,
      reportCandidate: { kind: "host", id: "another-host", host: "another-host" },
    }),
  })
  assert.equal(mismatch.gates["evidence-provider"].status, "unknown")
  assert.equal(mismatch.admitted, false)
})

test("draft or malformed upstream evidence and every missing prerequisite remain closed", async () => {
  const draft = await evaluate(
    capabilityCandidate(
      createProvider({ standardization: { ...SYNTHETIC_STANDARDIZATION, status: "draft" } })
    )
  )
  assert.equal(draft.gates["upstream-standardization"].status, "unsupported")
  assert.equal(draft.admitted, false)

  const malformed = await evaluate(
    capabilityCandidate(
      createProvider({
        standardization: { ...SYNTHETIC_STANDARDIZATION, sourceSha256: "not-a-digest" },
      })
    )
  )
  assert.equal(malformed.gates["upstream-standardization"].status, "unknown")
  assert.equal(malformed.admitted, false)

  for (const field of ["barrier", "authorization", "ownership", "board"]) {
    const evidence = completeEvidence()
    delete evidence[field]
    const result = await evaluate(capabilityCandidate(createProvider({ evidence })))
    const affectedGate =
      field === "authorization" ? "authorization-semantics" : "durable-pre-start-barrier"
    assert.notEqual(result.gates[affectedGate].status, "supported", field)
    assert.equal(result.admitted, false, field)
    assert.equal(result.enabled, false, field)
  }
})
