import assert from "node:assert/strict"
import { test } from "node:test"

import { createDiagnostics } from "../src/diagnostics.js"

test("the first occurrence of a code wins and repeats never re-order the footer", () => {
  const diagnostics = createDiagnostics()

  assert.equal(diagnostics.record("ERR_A", "first", { status: "board: in-memory" }), true)
  assert.equal(diagnostics.record("ERR_B", "second", { status: "python: needs repair" }), true)
  assert.equal(diagnostics.record("ERR_A", "again", { status: "board: in-memory" }), false)

  assert.equal(diagnostics.statusText(), "board: in-memory · python: needs repair")
  assert.equal(diagnostics.size, 2)
  assert.deepEqual(
    diagnostics.list().map((entry) => entry.message),
    ["first", "second"]
  )
})

test("a healthy adapter keeps the footer clean", () => {
  const diagnostics = createDiagnostics()

  assert.equal(diagnostics.statusText(), undefined)
  assert.equal(diagnostics.describe(), "")
})

test("records without a status chip never occupy the footer", () => {
  const diagnostics = createDiagnostics()

  diagnostics.record("ERR_INFO", "redacted loader hooks", { severity: "info" })

  assert.equal(diagnostics.statusText(), undefined)
  assert.match(diagnostics.describe(), /ERR_INFO: redacted loader hooks/)
})

test("describe orders errors before warnings and stays bounded", () => {
  const diagnostics = createDiagnostics({ limit: 2 })

  diagnostics.record("ERR_WARN", "warned", { severity: "warning" })
  diagnostics.record("ERR_ERROR", "failed", { severity: "error" })
  diagnostics.record("ERR_OVERFLOW", "dropped")

  assert.equal(diagnostics.has("ERR_OVERFLOW"), false)
  const lines = diagnostics.describe().split("\n")
  assert.equal(lines[0], "OmAgents diagnostics for this session:")
  assert.match(lines[1], /^- host ERR_ERROR: failed/)
  assert.match(lines[2], /^  Remediation: /)
  assert.match(lines[3], /^- host ERR_WARN: warned/)
  assert.match(lines[4], /^  Remediation: /)
  assert.equal(lines.length, 5)
})

test("clear resets both the records and the deduplication set", () => {
  const diagnostics = createDiagnostics()

  diagnostics.record("ERR_A", "first")
  diagnostics.clear()

  assert.equal(diagnostics.statusText(), undefined)
  assert.equal(diagnostics.record("ERR_A", "second"), true)
  assert.match(diagnostics.describe(), /ERR_A: second/)
})

test("health localizes sanitized causes and remediation through every diagnostic channel", () => {
  const secret = "pi-health-secret"
  const diagnostics = createDiagnostics({ secrets: [secret] })

  diagnostics.record(
    "ERR_PI_BOARD_UNWRITABLE",
    `Could not open /home/alice/.pi/job-board.lock after fetching https://example.test/help?token=${secret}; Bearer ${secret}`,
    {
      status: "board: in-memory",
      remediation: "Repair configuration permissions or stop the other writer, then restart Pi.",
    }
  )

  const health = diagnostics.health()
  assert.equal(health.persistence.status, "degraded")
  assert.deepEqual(Object.keys(health.persistence.diagnostics[0]), [
    "code",
    "reason",
    "remediation",
  ])
  assert.match(health.persistence.diagnostics[0].remediation, /restart Pi/)
  assert.match(diagnostics.statusText(), /board: in-memory/)
  assert.match(diagnostics.describe(), /persistence/)
  assert.match(diagnostics.describe(), /Remediation:/)
  const serialized = JSON.stringify({ health, description: diagnostics.describe() })
  for (const sensitive of [secret, "/home/alice", "https://", "example.test"]) {
    assert.equal(serialized.includes(sensitive), false, serialized)
  }
})

test("custom diagnostic metadata cannot smuggle paths, URIs, or secrets", () => {
  const secret = "pi-metadata-secret"
  const diagnostics = createDiagnostics({ secrets: [secret] })

  diagnostics.record("ERR_CUSTOM", "A capability failed", {
    capability: `/home/alice/${secret}`,
    status: `${secret} https://example.test/${secret}`,
    severity: secret,
    healthStatus: secret,
  })

  const serialized = JSON.stringify({
    list: diagnostics.list(),
    health: diagnostics.health(),
    chip: diagnostics.statusText(),
    description: diagnostics.describe(),
  })
  for (const sensitive of [secret, "/home/alice", "https://", "example.test"]) {
    assert.equal(serialized.includes(sensitive), false, serialized)
  }
})

test("information remains unknown while an unlabeled degradation gets a capability chip", () => {
  const diagnostics = createDiagnostics()

  diagnostics.record("ERR_PI_CHILD_ENV_REDACTED", "Loader hooks were removed", {
    severity: "info",
  })
  assert.equal(diagnostics.health()["child-environment"].status, "unknown")
  assert.equal(diagnostics.statusText(), undefined)

  diagnostics.record("ERR_PI_SKILL_DISCOVERY", "A skill could not be discovered")
  assert.equal(diagnostics.health().skills.status, "degraded")
  assert.match(diagnostics.statusText(), /skills: degraded/)
})
