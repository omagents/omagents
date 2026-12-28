import assert from "node:assert/strict"
import { test } from "node:test"

import * as capabilityModule from "../src/capabilities.js"
import {
  assertCapability,
  CAPABILITY_OPERATIONS,
  CAPABILITY_STATUSES,
  capabilityDiagnostics,
  getHostCapabilities,
  HOST_CAPABILITY_SCHEMA_VERSION,
  isJobBoardPersistenceDegraded,
  resolveHostCapabilities,
  UnsupportedCapabilityError,
} from "../src/capabilities.js"

const ALL_OPERATIONS = [
  "cancel",
  "continuation",
  "input",
  "lsp",
  "process-tree",
  "secure-mutation",
  "keyed-dispatch",
  "artifact-write",
]

function resolved(options) {
  return resolveHostCapabilities({ host: "pi", hostVersion: "1.10.0", ...options })
}

function status(result, operation) {
  return result.capabilities[operation].status
}

function capture(fn) {
  try {
    fn()
  } catch (error) {
    return error
  }
  assert.fail("expected the call to throw")
}

function evaluateEvidence(...args) {
  assert.equal(
    typeof capabilityModule.evaluateEvidence,
    "function",
    "the shared composable evidence evaluator exists"
  )
  return capabilityModule.evaluateEvidence(...args)
}

test("static metadata is host-neutral, frozen, and carries no runtime claims", () => {
  assert.deepEqual([...CAPABILITY_OPERATIONS], ALL_OPERATIONS)
  assert.deepEqual([...CAPABILITY_STATUSES], ["supported", "unsupported", "unknown"])

  for (const host of ["opencode-v2", "dsh", "pi", "codex"]) {
    const metadata = getHostCapabilities(host)
    assert.equal(metadata.schemaVersion, HOST_CAPABILITY_SCHEMA_VERSION)
    assert.equal(metadata.host, host)
    assert.equal(typeof metadata.hostFamily, "string")
    assert.ok(Object.isFrozen(metadata))
    assert.ok(Object.isFrozen(metadata.operations))
    // Static metadata never reports a resolved capability verdict.
    assert.equal(metadata.capabilities, undefined)
    for (const operation of ALL_OPERATIONS) {
      const entry = metadata.operations[operation]
      assert.equal(typeof entry.host, "boolean", `${host}.${operation}.host`)
      assert.equal(typeof entry.reason, "string")
      assert.ok(entry.reason.length > 0)
    }
  }

  assert.throws(() => getHostCapabilities("unknown-host"), {
    code: "ERR_HOST_CAPABILITY_UNKNOWN_HOST",
  })
  assert.throws(() => getHostCapabilities(undefined), {
    code: "ERR_HOST_CAPABILITY_UNKNOWN_HOST",
  })
})

test("evidence evaluation is tri-state across every manifest scope", () => {
  const cases = [
    ["hook:session.interrupt", { hooks: { "session.interrupt": true } }, "supported"],
    ["hook:session.interrupt", { hooks: { "session.interrupt": false } }, "unsupported"],
    ["hook:session.interrupt", {}, "unknown"],
    ["activation:tools", { activation: { tools: true } }, "supported"],
    ["activation:tools", { activation: { tools: false } }, "unsupported"],
    ["activation:tools", {}, "unknown"],
    ["lsp:engine", { lsp: { engine: true } }, "supported"],
    ["lsp:engine", { lsp: { engine: false } }, "unsupported"],
    ["lsp:engine", {}, "unknown"],
    ["os:process-group", { os: { "process-group": true } }, "supported"],
    ["os:process-group", { os: { "process-group": false } }, "unsupported"],
    ["os:process-group", {}, "unknown"],
    ["trust:trusted", { trust: "trusted" }, "supported"],
    ["trust:trusted", { trust: "untrusted" }, "unsupported"],
    ["trust:trusted", {}, "unknown"],
    ["ownership:owned", { ownership: "owned" }, "supported"],
    ["ownership:owned", { ownership: "not-owner" }, "unsupported"],
    ["ownership:owned", {}, "unknown"],
    ["board:durable", { board: { status: "durable" } }, "supported"],
    ["board:durable", { board: { status: "inline" } }, "unsupported"],
    ["board:durable", {}, "unknown"],
    ["board:writable", { board: { status: "durable", writable: true } }, "supported"],
    ["board:writable", { board: { status: "durable", writable: false } }, "unsupported"],
    ["board:writable", { board: { status: "durable" } }, "unknown"],
    ["board:artifacts", { board: { status: "durable", artifacts: true } }, "supported"],
    ["board:artifacts", { board: { status: "durable", artifacts: false } }, "unsupported"],
    ["board:artifacts", { board: { status: "durable" } }, "unknown"],
  ]

  for (const [descriptor, evidence, expected] of cases) {
    const result = evaluateEvidence({ allOf: [descriptor] }, evidence)
    assert.equal(result.status, expected, `${descriptor}: ${JSON.stringify(evidence)}`)
    assert.ok(Object.isFrozen(result))
  }
})

test("allOf and anyOf compose without promoting unknown or dropping a group", () => {
  const hook = { hooks: { "session.interrupt": true } }
  const cases = [
    [{ allOf: ["hook:session.interrupt", "trust:trusted"] }, hook, "unknown", "trust:trusted"],
    [
      { allOf: ["hook:session.interrupt", "trust:trusted"] },
      { trust: "untrusted" },
      "unsupported",
      "trust:trusted",
    ],
    [
      { anyOf: ["os:process-group", "os:process-direct"] },
      { os: { "process-group": true, "process-direct": false } },
      "supported",
      undefined,
    ],
    [
      { anyOf: ["os:process-group", "os:process-direct"] },
      { os: { "process-group": false } },
      "unknown",
      "os:process-direct",
    ],
    [
      { anyOf: ["os:process-group", "os:process-direct"] },
      { os: { "process-group": false, "process-direct": false } },
      "unsupported",
      "os:process-group",
    ],
    [
      {
        allOf: ["hook:session.interrupt"],
        anyOf: ["os:process-group", "os:process-direct"],
      },
      hook,
      "unknown",
      "os:process-group",
    ],
    [
      {
        allOf: ["hook:session.interrupt"],
        anyOf: ["os:process-group", "os:process-direct"],
      },
      { ...hook, os: { "process-group": false, "process-direct": false } },
      "unsupported",
      "os:process-group",
    ],
  ]

  for (const [requirements, evidence, expected, descriptor] of cases) {
    const result = evaluateEvidence(requirements, evidence)
    assert.equal(result.status, expected)
    assert.equal(result.descriptor, descriptor)
  }
})

test("missing or malformed evidence requirements fail closed", () => {
  const invalid = [
    undefined,
    null,
    {},
    { allOf: [] },
    { anyOf: [] },
    { allOf: "trust:trusted" },
    { anyOf: [null] },
  ]
  for (const requirements of invalid) {
    assert.equal(
      evaluateEvidence(requirements, { trust: "trusted" }).status,
      "unknown",
      String(JSON.stringify(requirements))
    )
  }
})

test("Codex, DSH, and Pi LSP evidence shapes use the same fail-closed evaluator", () => {
  const codexRequirements = {
    allOf: [
      "lsp:connection-attestation",
      "lsp:session-binding",
      "lsp:session-role",
      "lsp:workspace-root",
    ],
  }
  const codexEvidence = {
    lsp: {
      "connection-attestation": true,
      "session-binding": true,
      "session-role": true,
      "workspace-root": true,
    },
  }
  assert.equal(evaluateEvidence(codexRequirements, codexEvidence).status, "supported")
  assert.equal(
    evaluateEvidence(codexRequirements, {
      lsp: { ...codexEvidence.lsp, "connection-attestation": undefined },
    }).status,
    "unknown",
    "a missing Codex attestation is not a self-attested proof"
  )
  assert.equal(
    evaluateEvidence(codexRequirements, {
      lsp: { ...codexEvidence.lsp, "connection-attestation": false },
    }).status,
    "unsupported"
  )

  assert.equal(evaluateEvidence({ allOf: ["trust:trusted"] }, {}).status, "unknown")
  assert.equal(
    evaluateEvidence({ allOf: ["trust:trusted"] }, { trust: "untrusted" }).status,
    "unsupported"
  )
  assert.equal(
    evaluateEvidence({ allOf: ["trust:trusted"] }, { trust: "trusted" }).status,
    "supported"
  )

  const grantRequirements = { anyOf: ["lsp:mutation-grant", "lsp:recovery-grant"] }
  assert.equal(evaluateEvidence(grantRequirements, {}).status, "unknown")
  assert.equal(
    evaluateEvidence(grantRequirements, {
      lsp: { "mutation-grant": false, "recovery-grant": false },
    }).status,
    "unsupported",
    "an unbranded object is not a host grant"
  )
  assert.equal(
    evaluateEvidence(grantRequirements, {
      lsp: { "mutation-grant": true, "recovery-grant": false },
    }).status,
    "supported"
  )

  const staticOperation = getHostCapabilities("pi").operations["secure-mutation"]
  assert.equal(staticOperation.host, true)
  assert.equal(
    evaluateEvidence(staticOperation.requirements, {
      proofs: { "secure-mutation": true },
    }).status,
    "unknown",
    "static metadata and operation proofs never replace concrete prerequisites"
  )
})

test("unknown or unproven host versions keep every operation unknown", () => {
  const unknownVersions = [
    undefined,
    null,
    "",
    "unknown",
    "1.x",
    "1.9.9",
    "2.0.0",
    "99",
    1.1,
    { version: "1.10.0" },
  ]
  for (const hostVersion of unknownVersions) {
    const result = resolveHostCapabilities({ host: "pi", hostVersion })
    assert.equal(result.hostVersionStatus, "unknown", `version ${String(hostVersion)}`)
    for (const operation of ALL_OPERATIONS) {
      // An unknown version never turns into a success claim; a statically
      // impossible host operation also stays refused.
      assert.notEqual(status(result, operation), "supported", operation)
      assert.throws(() => assertCapability(result, operation), UnsupportedCapabilityError)
    }
  }

  // Each host's documented support window is honoured instead of a static claim.
  assert.equal(
    resolveHostCapabilities({ host: "pi", hostVersion: "1.12.4" }).hostVersionStatus,
    "supported"
  )
  assert.equal(
    resolveHostCapabilities({ host: "dsh", hostVersion: "0.4.0-rc.1" }).hostVersionStatus,
    "supported"
  )
  assert.equal(
    resolveHostCapabilities({ host: "dsh", hostVersion: "0.3.0-rc.4" }).hostVersionStatus,
    "unknown"
  )
  assert.equal(
    resolveHostCapabilities({ host: "opencode-v2", hostVersion: "2.5.1" }).hostVersionStatus,
    "supported"
  )
  assert.equal(
    resolveHostCapabilities({ host: "codex", hostVersion: "0.172.0" }).hostVersionStatus,
    "supported"
  )
  assert.equal(
    resolveHostCapabilities({ host: "codex", hostVersion: "0.171.0" }).hostVersionStatus,
    "unknown"
  )
})

test("runtime evidence decides cancellation, continuation and input", () => {
  const piGroup = resolved({
    evidence: {
      os: { "process-group": true },
      activation: { tools: true },
      ownership: "owned",
      board: { status: "durable", writable: true, artifacts: true },
    },
  })
  assert.equal(status(piGroup, "cancel"), "supported")
  assert.equal(assertCapability(piGroup, "cancel").status, "supported")

  const piDirect = resolved({ evidence: { os: { "process-direct": true } } })
  assert.equal(status(piDirect, "cancel"), "supported")

  const piUnknown = resolved({ evidence: {} })
  assert.equal(status(piUnknown, "cancel"), "unknown")
  assert.throws(() => assertCapability(piUnknown, "cancel"), {
    code: "ERR_CAPABILITY_UNSUPPORTED",
  })

  const piNegative = resolved({
    evidence: { os: { "process-group": false, "process-direct": false } },
  })
  assert.equal(status(piNegative, "cancel"), "unsupported")

  // Durable attempts support continuation; mid-process input stays unavailable.
  assert.equal(status(piGroup, "continuation"), "supported")
  assert.equal(status(piGroup, "input"), "unsupported")

  const opencodeFollowup = resolveHostCapabilities({
    host: "opencode-v2",
    hostVersion: "2.5.1",
    evidence: { hooks: { "session.followup": true } },
  })
  assert.equal(status(opencodeFollowup, "continuation"), "supported")
  const opencodeNoFollowup = resolveHostCapabilities({
    host: "opencode-v2",
    hostVersion: "2.5.1",
    evidence: { hooks: { "session.followup": false } },
  })
  assert.equal(status(opencodeNoFollowup, "continuation"), "unsupported")
  assert.equal(
    status(resolveHostCapabilities({ host: "opencode-v2", hostVersion: "2.5.1" }), "continuation"),
    "unknown"
  )

  const codexInput = resolveHostCapabilities({
    host: "codex",
    hostVersion: "0.172.0",
    evidence: { hooks: { "session.input": true } },
  })
  assert.equal(status(codexInput, "input"), "supported")
  // OpenCode has no verified steer/input surface even with evidence.
  assert.equal(
    status(resolveHostCapabilities({ host: "opencode-v2", hostVersion: "2.5.1" }), "input"),
    "unsupported"
  )
})

test("lsp requires an active tool surface and a proven engine", () => {
  const base = { host: "opencode-v2", hostVersion: "2.5.1" }
  assert.equal(
    status(resolveHostCapabilities({ ...base, evidence: {} }), "lsp"),
    "unknown",
    "no engine evidence"
  )
  assert.equal(
    status(resolveHostCapabilities({ ...base, evidence: { activation: { tools: true } } }), "lsp"),
    "unknown",
    "a delayed tool surface alone is not an engine"
  )
  assert.equal(
    status(
      resolveHostCapabilities({
        ...base,
        evidence: { activation: { tools: false }, lsp: { engine: true } },
      }),
      "lsp"
    ),
    "unsupported",
    "a delayed capability proven inactive keeps the operation closed"
  )
  const ready = resolveHostCapabilities({
    ...base,
    evidence: { activation: { tools: true }, lsp: { engine: true } },
  })
  assert.equal(status(ready, "lsp"), "supported")

  const engineDown = resolveHostCapabilities({
    ...base,
    evidence: { activation: { tools: true }, lsp: { engine: false } },
  })
  assert.equal(status(engineDown, "lsp"), "unsupported")
})

test("process-tree needs a verifiable group capability, never a direct-handle guess", () => {
  assert.equal(
    status(resolved({ evidence: { os: { "process-group": true } } }), "process-tree"),
    "supported"
  )
  assert.equal(
    status(resolved({ evidence: { os: { "process-direct": true } } }), "process-tree"),
    "unknown"
  )
  assert.equal(
    status(resolved({ evidence: { os: { "process-group": false } } }), "process-tree"),
    "unsupported"
  )
  // Hosts that own their children without a verifiable tree primitive stay unsupported.
  assert.equal(
    status(
      resolveHostCapabilities({
        host: "opencode-v2",
        hostVersion: "2.5.1",
        evidence: { os: { "process-group": true } },
      }),
      "process-tree"
    ),
    "unsupported"
  )
})

test("secure mutation requires proven trust and an OS primitive", () => {
  const host = { host: "opencode-v2", hostVersion: "2.5.1" }
  const trusted = resolveHostCapabilities({
    ...host,
    evidence: { trust: "trusted", os: { "secure-mutation": true } },
  })
  assert.equal(status(trusted, "secure-mutation"), "supported")
  assert.equal(trusted.trust, "trusted")

  const untrusted = resolveHostCapabilities({
    ...host,
    evidence: { trust: "untrusted", os: { "secure-mutation": true } },
  })
  assert.equal(status(untrusted, "secure-mutation"), "unsupported")

  const unknownTrust = resolveHostCapabilities({
    ...host,
    evidence: { os: { "secure-mutation": true } },
  })
  assert.equal(status(unknownTrust, "secure-mutation"), "unknown")
  assert.equal(unknownTrust.trust, "unknown")

  // No unproven filesystem primitive ever becomes a success claim.
  const noPrimitive = resolveHostCapabilities({ ...host, evidence: { trust: "trusted" } })
  assert.equal(status(noPrimitive, "secure-mutation"), "unknown")
  assert.equal(
    status(
      resolveHostCapabilities({
        ...host,
        evidence: { trust: "trusted", os: { "secure-mutation": false } },
      }),
      "secure-mutation"
    ),
    "unsupported"
  )

  // A host with no secure mutation surface at all stays closed.
  assert.equal(
    status(
      resolveHostCapabilities({
        host: "codex",
        hostVersion: "0.172.0",
        evidence: { trust: "trusted", os: { "secure-mutation": true } },
      }),
      "secure-mutation"
    ),
    "unsupported"
  )
})

test("keyed dispatch and artifact writes fail closed without ownership and durability", () => {
  const inline = resolved({ evidence: { board: { status: "inline" } } })
  assert.equal(inline.board.status, "inline")
  assert.equal(inline.board.durable, false)
  assert.equal(status(inline, "keyed-dispatch"), "unsupported")
  assert.equal(status(inline, "artifact-write"), "unsupported")

  const notOwner = resolved({
    evidence: {
      ownership: "not-owner",
      board: { status: "durable", writable: true, artifacts: true },
    },
  })
  assert.equal(status(notOwner, "keyed-dispatch"), "unsupported")
  assert.equal(status(notOwner, "artifact-write"), "unsupported")

  const unsupportedBoard = resolved({
    evidence: {
      ownership: "owned",
      board: { status: "unsupported" },
    },
  })
  assert.equal(unsupportedBoard.board.status, "unsupported")
  assert.equal(status(unsupportedBoard, "keyed-dispatch"), "unsupported")
  assert.equal(status(unsupportedBoard, "artifact-write"), "unsupported")

  const owner = resolved({
    evidence: {
      ownership: "owned",
      board: { status: "durable", writable: true, artifacts: true },
    },
  })
  assert.equal(owner.ownership, "owned")
  assert.equal(owner.board.durable, true)
  assert.equal(status(owner, "keyed-dispatch"), "supported")
  assert.equal(status(owner, "artifact-write"), "supported")

  const readOnly = resolved({
    evidence: {
      ownership: "owned",
      board: { status: "durable", writable: false, artifacts: true },
    },
  })
  assert.equal(status(readOnly, "keyed-dispatch"), "unsupported")
  assert.equal(status(readOnly, "artifact-write"), "supported")

  const unknownOwnership = resolved({ evidence: { board: { status: "durable" } } })
  assert.equal(unknownOwnership.ownership, "unknown")
  assert.equal(status(unknownOwnership, "keyed-dispatch"), "unknown")
})

test("assertCapability fails closed with a bounded, sanitized error", () => {
  const unknown = resolved({ evidence: {} })
  const error = capture(() => assertCapability(unknown, "cancel"))
  assert.ok(error instanceof UnsupportedCapabilityError)
  assert.equal(error.code, "ERR_CAPABILITY_UNSUPPORTED")
  assert.equal(error.host, "pi")
  assert.equal(error.operation, "cancel")
  assert.equal(error.status, "unknown")
  assert.doesNotMatch(error.message, /[\\/](?:home|Users|tmp)[\\/]/)

  assert.throws(() => assertCapability(unknown, "sorcery"), {
    code: "ERR_CAPABILITY_UNKNOWN_OPERATION",
  })
  assert.throws(() => assertCapability({}, "cancel"), {
    code: "ERR_CAPABILITY_UNKNOWN_OPERATION",
  })
})

test("capability diagnostics are sanitized and never echo evidence values", () => {
  const result = resolved({
    evidence: {
      os: { "process-group": true },
      secret: "sk-live-very-secret-value",
      command: "/home/someone/.config/omagents/private",
      hooks: { "session.input": false },
    },
  })
  const diagnostics = capabilityDiagnostics(result)
  assert.ok(Array.isArray(diagnostics))
  for (const diagnostic of diagnostics) {
    assert.equal(typeof diagnostic.code, "string")
    assert.equal(typeof diagnostic.message, "string")
    assert.ok(Buffer.byteLength(diagnostic.message, "utf8") <= 512)
    assert.doesNotMatch(diagnostic.message, /sk-live-very-secret-value/)
    assert.doesNotMatch(diagnostic.message, /\/home\/someone/)
    assert.doesNotMatch(diagnostic.message, /[A-Za-z]:\\\\/)
  }
  assert.ok(
    diagnostics.some((diagnostic) => diagnostic.code === "ERR_CAPABILITY_UNSUPPORTED"),
    "unsupported operations are reported"
  )

  const allSupported = resolveHostCapabilities({
    host: "pi",
    hostVersion: "1.10.0",
    evidence: {
      trust: "trusted",
      os: {
        "process-group": true,
        "secure-mutation": true,
      },
      activation: { tools: true },
      lsp: { engine: true },
      ownership: "owned",
      board: { status: "durable", writable: true, artifacts: true },
    },
  })
  const supportedDiagnostics = capabilityDiagnostics(allSupported)
  assert.deepEqual(
    supportedDiagnostics.filter((diagnostic) => diagnostic.code === "ERR_CAPABILITY_UNKNOWN"),
    [],
    "every operation that needs runtime evidence is proven"
  )
  assert.deepEqual(
    supportedDiagnostics.map((diagnostic) => diagnostic.code),
    ["ERR_CAPABILITY_UNSUPPORTED"],
    "only mid-process input remains refused"
  )

  // Evidence never leaks back out of the resolved projection.
  const serialized = JSON.stringify(result)
  assert.doesNotMatch(serialized, /sk-live-very-secret-value/)
  assert.doesNotMatch(serialized, /\/home\/someone/)
  assert.equal(typeof result.evidence, "undefined")
})

test("resolved capabilities are immutable and serializable", () => {
  const result = resolved({ evidence: { os: { "process-group": true } } })
  assert.equal(result.schemaVersion, HOST_CAPABILITY_SCHEMA_VERSION)
  assert.ok(Object.isFrozen(result))
  assert.ok(Object.isFrozen(result.capabilities))
  assert.ok(Object.isFrozen(result.capabilities.cancel))
  assert.ok(Object.isFrozen(result.board))
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
})

test("a runtime proof only replaces host-version evidence, never a prerequisite", () => {
  const host = { host: "opencode-v2", hostVersion: "2.5.1" }

  // Trust, OS, ownership, Board, hook, and activation evidence each stay unknown
  // even when the caller claims a proven operation.
  const proofOnly = (proofs) =>
    resolveHostCapabilities({
      host: "pi",
      hostVersion: "1.10.0",
      evidence: { proofs },
    })

  assert.equal(status(proofOnly({ "secure-mutation": true }), "secure-mutation"), "unknown")
  assert.equal(status(proofOnly({ "keyed-dispatch": true }), "keyed-dispatch"), "unknown")
  assert.equal(status(proofOnly({ "artifact-write": true }), "artifact-write"), "unknown")
  assert.equal(status(proofOnly({ "process-tree": true }), "process-tree"), "unknown")

  const lspProof = resolveHostCapabilities({
    ...host,
    evidence: { proofs: { lsp: true } },
  })
  assert.equal(status(lspProof, "lsp"), "unknown", "no active tool surface or engine")

  const hookProof = resolveHostCapabilities({
    ...host,
    evidence: { proofs: { continuation: true } },
  })
  assert.equal(status(hookProof, "continuation"), "unknown", "no proven follow-up hook")

  const activationProof = resolveHostCapabilities({
    ...host,
    evidence: { activation: { tools: false }, proofs: { lsp: true }, lsp: { engine: true } },
  })
  assert.equal(
    status(activationProof, "lsp"),
    "unsupported",
    "a proven-inactive delayed capability is refuted, not overridden"
  )

  // A fully proven operation still accepts the proof, and the proof is what
  // carries it across an unproven host version.
  const proven = resolveHostCapabilities({
    ...host,
    hostVersion: undefined,
    evidence: {
      trust: "trusted",
      os: { "secure-mutation": true },
      proofs: { "secure-mutation": true },
    },
  })
  assert.equal(proven.hostVersionStatus, "unknown")
  assert.equal(status(proven, "secure-mutation"), "supported")
  assert.equal(
    assertCapability(proven, "secure-mutation").reason,
    "runtime evidence proved the operation"
  )
})

test("missing Board writability and artifact proof stay unproven", () => {
  const owned = {
    ownership: "owned",
    board: { status: "durable" },
  }
  const result = resolved({ evidence: owned })
  assert.equal(result.board.status, "durable")
  assert.equal(result.board.durable, true)
  assert.equal(result.board.writable, false, "the projection never claims unproven writability")
  assert.equal(status(result, "keyed-dispatch"), "unknown")
  assert.equal(status(result, "artifact-write"), "unknown")
  assert.throws(() => assertCapability(result, "keyed-dispatch"), UnsupportedCapabilityError)

  const writableOnly = resolved({
    evidence: { ownership: "owned", board: { status: "durable", writable: true } },
  })
  assert.equal(status(writableOnly, "keyed-dispatch"), "supported")
  assert.equal(status(writableOnly, "artifact-write"), "unknown")

  const artifactOnly = resolved({
    evidence: { ownership: "owned", board: { status: "durable", artifacts: true } },
  })
  assert.equal(status(artifactOnly, "keyed-dispatch"), "unknown")
  assert.equal(status(artifactOnly, "artifact-write"), "supported")

  // Explicit refutation is still `unsupported`, not merely unknown.
  const refuted = resolved({
    evidence: {
      ownership: "owned",
      board: { status: "durable", writable: false, artifacts: false },
    },
  })
  assert.equal(status(refuted, "keyed-dispatch"), "unsupported")
  assert.equal(status(refuted, "artifact-write"), "unsupported")
})

test("Board persistence failures are recognized as durable-capability evidence", () => {
  assert.equal(isJobBoardPersistenceDegraded(undefined), false)
  assert.equal(isJobBoardPersistenceDegraded([]), false)
  assert.equal(isJobBoardPersistenceDegraded([{ code: "ERR_JOB_BOARD_CAPACITY" }]), false)
  assert.equal(isJobBoardPersistenceDegraded([{ code: "ERR_JOB_BOARD_PERSIST" }]), true)
  assert.equal(isJobBoardPersistenceDegraded([{ code: "ERR_JOB_STORE_WRITE" }]), true)
  assert.equal(isJobBoardPersistenceDegraded([{ code: "ERR_JOB_STORE_CORRUPT" }]), true)
})
