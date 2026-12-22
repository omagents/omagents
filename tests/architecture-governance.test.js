import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"

import * as core from "../packages/core/src/index.js"
import { validateLspRequest } from "../packages/core/src/lsp/request-contract.js"
import { createReferenceHostAdapter } from "../packages/core/test/fixtures/reference-host/adapter.js"
import { REFERENCE_HOST_MANIFEST } from "../packages/core/test/fixtures/reference-host/manifest.js"
import {
  appendPolicyToSystemPrompt,
  CONTRACT_MARKER,
  injectContract,
  insertNote,
  PI_POLICY_MARKER,
} from "../packages/pi/src/contract.js"
import {
  COMPLEXITY_BASELINE,
  HOST_ONBOARDING_BASELINE,
  SUPPLY_CHAIN_BASELINE,
  SURFACE_BASELINE,
} from "./architecture-governance-baseline.js"
import {
  authoredSourceFiles,
  cacheInvariantViolations,
  collectSupplyChainInventory,
  collectSurfaceInventory,
  complexityRatchetViolations,
  contractDifferentialViolations,
  measureComplexityHotspots,
  measureCyclomaticComplexity,
  missingFromGate,
  hostOnboardingViolations,
  releaseIntegrityEvidenceViolations,
  supplyChainViolations,
  surfaceBudgetViolations,
} from "./architecture-governance-helpers.js"

const ROOT = path.resolve(import.meta.dirname, "..")
const FILE = "/work/project/src/a.ts"
const TOKEN = "A1b2C3d4E5f6G7h8"
const POSITION = { line: 0, character: 0 }
const RANGE = { start: POSITION, end: { line: 0, character: 5 } }

function governanceContractSamples() {
  return [
    {
      name: "valid diagnostics",
      request: { action: "diagnostics", file: FILE },
    },
    {
      name: "valid recovery selector",
      request: {
        action: "recovery",
        decision: "inspect",
        transactionId: "0123456789abcdef0123456789abcdef",
      },
    },
    {
      name: "nested unknown field",
      request: {
        action: "code_actions",
        operation: "list",
        file: FILE,
        range: RANGE,
        diagnostics: [{ range: RANGE, message: "unused", data: {} }],
      },
      error: "a diagnostic has an unknown field",
    },
    {
      name: "top-level unknown field",
      request: { action: "diagnostics", file: FILE, principal: {} },
      error: "the request has an unknown field",
    },
    {
      name: "top-level unknown field precedes path validation",
      request: { action: "diagnostics", file: "relative.ts", principal: {} },
      error: "the request has an unknown field",
    },
    {
      name: "apply branch excludes preview fields",
      request: { action: "rename", apply: true, applyToken: TOKEN, file: FILE },
      error: "the request has an unknown field",
    },
  ]
}

test("contract differential agrees on valid, invalid, and error-precedence samples", () => {
  assert.deepEqual(
    contractDifferentialViolations(governanceContractSamples(), {
      schema: core.loadLspRequestSchema(),
      runtimeValidate: validateLspRequest,
    }),
    []
  )
})

test("contract differential violation meta-test detects schema/runtime drift", () => {
  const schema = structuredClone(core.loadLspRequestSchema())
  const diagnostics = schema.oneOf.find(
    (entry) => entry.properties?.action?.const === "diagnostics"
  )
  diagnostics.additionalProperties = true

  const violations = contractDifferentialViolations(governanceContractSamples(), {
    schema,
    runtimeValidate: validateLspRequest,
  })

  assert.ok(
    violations.some((violation) => violation.includes("top-level unknown field")),
    violations.join("\n")
  )
})

test("engineering coverage includes every authored workspace source", () => {
  assert.deepEqual(missingFromGate(authoredSourceFiles()), [])
})

test("engineering coverage violation meta-test detects an authored file outside the globs", () => {
  const missing = missingFromGate(["packages/future-host/src/index.ts"], new Set())
  assert.deepEqual(missing, ["packages/future-host/src/index.ts"])
})

test("surface budget holds exports, publish allowlists, manifests, and the production closure", () => {
  assert.deepEqual(surfaceBudgetViolations(SURFACE_BASELINE, collectSurfaceInventory(ROOT)), [])
})

test("surface budget violation meta-test detects an unintended public export", () => {
  const current = collectSurfaceInventory(ROOT)
  current.packages.core.exports["."].push("unreviewedPublicExport")
  current.packages.core.exports["."].sort()
  current.packages.pi.manifest.files.push("unreviewed/")
  current.productionClosure.push("node_modules/unreviewed:unreviewed@1.0.0")

  const violations = surfaceBudgetViolations(SURFACE_BASELINE, current)
  for (const expected of ["unreviewedPublicExport", "unreviewed/", "unreviewed@1.0.0"]) {
    assert.ok(
      violations.some((violation) => violation.includes(expected)),
      `${expected} was not detected:\n${violations.join("\n")}`
    )
  }
})

test("complexity ratchet holds every named security-sensitive hotspot", () => {
  assert.deepEqual(
    complexityRatchetViolations(COMPLEXITY_BASELINE, measureComplexityHotspots(ROOT)),
    []
  )
})

test("complexity ratchet violation meta-test measures decisions and rejects an increase", () => {
  const fixture = `
    function example(value) {
      if (value && value.ready) return 1
      for (const item of value.items) { if (item) continue }
      function nested() { while (value) { break } }
      return 0
    }
  `
  assert.equal(measureCyclomaticComplexity(fixture, "example"), 5)

  const current = measureComplexityHotspots(ROOT)
  const [hotspot] = Object.keys(current)
  current[hotspot] += 1
  const violations = complexityRatchetViolations(COMPLEXITY_BASELINE, current)
  assert.ok(
    violations.some((violation) => violation.includes(hotspot) && violation.includes("increased")),
    violations.join("\n")
  )
})

test("cache invariants keep Board notes at the tail and resident text idempotent", () => {
  const history = [
    { role: "user", content: [{ type: "text", text: "start" }] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "now" }] },
  ]
  assert.deepEqual(
    cacheInvariantViolations({
      history,
      insertNote,
      injectContract,
      appendPolicy: appendPolicyToSystemPrompt,
      contractMarker: CONTRACT_MARKER,
      policyMarker: PI_POLICY_MARKER,
    }),
    []
  )
})

test("cache invariant violation meta-test rejects a head note and duplicated resident markers", () => {
  const history = [{ role: "user", content: [{ type: "text", text: "now" }] }]
  const violations = cacheInvariantViolations({
    history,
    insertNote: (messages, text) => [
      { role: "user", content: [{ type: "text", text }] },
      ...messages,
    ],
    injectContract: (messages) => {
      const injected = injectContract(messages)
      if (injected === undefined) return { messages }
      return { messages: [...injected.messages, injected.messages[0]] }
    },
    appendPolicy: (prompt) => `${prompt}\n${PI_POLICY_MARKER}`,
    contractMarker: CONTRACT_MARKER,
    policyMarker: PI_POLICY_MARKER,
  })

  for (const code of [
    "board-note-tail",
    "history-prefix",
    "contract-marker-idempotence",
    "policy-marker-idempotence",
  ]) {
    assert.ok(
      violations.some((violation) => violation.includes(code)),
      `${code} was not detected:\n${violations.join("\n")}`
    )
  }
})

test("release integrity has behavioral fault-injection evidence and passes its full suite", () => {
  const releaseTest = fs.readFileSync(path.join(ROOT, "tests/release-workflow.test.js"), "utf8")
  const workflow = fs.readFileSync(path.join(ROOT, ".github/workflows/publish.yml"), "utf8")
  const checker = fs.readFileSync(path.join(ROOT, "scripts/check-release.js"), "utf8")
  assert.deepEqual(releaseIntegrityEvidenceViolations({ releaseTest, workflow, checker }), [])

  const result = spawnSync(process.execPath, ["--test", "tests/release-workflow.test.js"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, OMAGENTS_GOVERNANCE_NESTED: "1" },
  })
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
})

test("release integrity violation meta-test detects removed tamper evidence and unsafe concurrency", () => {
  const releaseTest = fs
    .readFileSync(path.join(ROOT, "tests/release-workflow.test.js"), "utf8")
    .replace("pack manifest readback rejects a missing or tampered tarball", "removed tamper test")
  const workflow = fs
    .readFileSync(path.join(ROOT, ".github/workflows/publish.yml"), "utf8")
    .replace("cancel-in-progress: false", "cancel-in-progress: true")
  const checker = fs.readFileSync(path.join(ROOT, "scripts/check-release.js"), "utf8")

  const violations = releaseIntegrityEvidenceViolations({ releaseTest, workflow, checker })
  assert.ok(
    violations.some((violation) => violation.includes("tarball")),
    violations.join("\n")
  )
  assert.ok(
    violations.some((violation) => violation.includes("concurrency")),
    violations.join("\n")
  )
})

test("supply-chain inventory resolves host-provided peer runtime versions", () => {
  const inventory = collectSupplyChainInventory(ROOT)
  const peers = Object.fromEntries(
    inventory.dependencies
      .filter((entry) => entry.sources.includes("packages/pi/package.json (peer)"))
      .map((entry) => [entry.name, entry.version])
  )
  assert.deepEqual(peers, {
    "@earendil-works/pi-coding-agent": "1.10.0",
    typebox: "1.3.27",
  })
})

test("supply-chain visibility resolves versions, advisory states, and npx pin decisions", () => {
  assert.deepEqual(
    supplyChainViolations(collectSupplyChainInventory(ROOT), SUPPLY_CHAIN_BASELINE),
    []
  )
})

test("supply-chain violation meta-test rejects missing advisory evidence and an unaccepted npx float", () => {
  const inventory = collectSupplyChainInventory(ROOT)
  const baseline = structuredClone(SUPPLY_CHAIN_BASELINE)
  delete baseline.packages.superpowers
  inventory.npx[0].spec = inventory.npx[0].name
  inventory.npx[0].version = null
  inventory.npx[0].exact = false

  const violations = supplyChainViolations(inventory, baseline)
  assert.ok(
    violations.some(
      (violation) => violation.includes("superpowers") && violation.includes("advisory")
    ),
    violations.join("\n")
  )
  assert.ok(
    violations.some((violation) => violation.includes("risk acceptance")),
    violations.join("\n")
  )
})

test("evidence completeness requires runtime requirements and refuses unknown capabilities", () => {
  const missingRequirements = core.listHostManifests().flatMap((manifest) =>
    Object.entries(manifest.capabilities.operations)
      .filter(([, operation]) => operation.host)
      .filter(([, operation]) => {
        const requirements = operation.requirements
        return (
          requirements === undefined ||
          [...(requirements.allOf ?? []), ...(requirements.anyOf ?? [])].length === 0
        )
      })
      .map(([operation]) => `${manifest.host}:${operation}`)
  )
  assert.deepEqual(missingRequirements, [])

  const adapter = createReferenceHostAdapter(core)
  const unknown = core.resolveHostCapabilities({
    host: adapter.host,
    hostVersion: "1.0.0",
    evidence: {},
    registry: adapter.registry,
  })
  assert.equal(unknown.capabilities.cancel.status, "unknown")
  assert.throws(() => core.assertCapability(unknown, "cancel"), core.UnsupportedCapabilityError)
})

test("evidence completeness violation meta-test rejects a declaration without runtime evidence", () => {
  const invalid = structuredClone(REFERENCE_HOST_MANIFEST)
  delete invalid.capabilities.operations.cancel.requirements
  assert.throws(
    () => core.createHostManifestRegistry([invalid]),
    (error) => error.code === "ERR_HOST_MANIFEST_INVALID"
  )
})

test("the standing governance suite is discovered by npm test and the release gate", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"))
  const checker = fs.readFileSync(path.join(ROOT, "scripts/check-release.js"), "utf8")
  assert.match(manifest.scripts.test, /tests\/\*\.test\.js/)
  assert.ok(fs.existsSync(path.join(ROOT, "tests/architecture-governance.test.js")))
  assert.match(checker, /await runStep\(\["test"\]\)/)
})

test("every host declares its Board ownership and the declaration matches its adapter", () => {
  const violations = hostOnboardingViolations({
    baseline: HOST_ONBOARDING_BASELINE,
    manifests: core.HOST_MANIFESTS,
  })
  assert.deepEqual(violations, [])
})

test("host onboarding violation meta-test detects a missing decision and a wrong ownership mode", () => {
  const missing = { ...HOST_ONBOARDING_BASELINE }
  delete missing.pi
  assert.match(
    hostOnboardingViolations({ baseline: missing, manifests: core.HOST_MANIFESTS }).join("\n"),
    /host pi: no onboarding entry/
  )
  const misdeclared = {
    ...HOST_ONBOARDING_BASELINE,
    pi: { ...HOST_ONBOARDING_BASELINE.pi, ownership: "direct" },
  }
  assert.match(
    hostOnboardingViolations({ baseline: misdeclared, manifests: core.HOST_MANIFESTS }).join("\n"),
    /pi: a direct-ownership adapter must not use the Board Service client/
  )
})
