import assert from "node:assert/strict"
import { test } from "node:test"

import { runDoctor } from "@omagents/core/hooks/doctor.js"
import { createDshDoctorAdapter } from "../bin/doctor.js"
import {
  createHealthRecords,
  sanitizeHealthDto,
  setDshCapabilityDiagnostics,
} from "../src/host/health.ts"

test("DSH host health uses bounded actionable code/reason/remediation diagnostics", () => {
  const secret = "dsh-health-secret"
  const health = createHealthRecords(() => [])
  setDshCapabilityDiagnostics(health, "mcp", [
    {
      code: "ERR_DSH_MCP_REGISTRATION",
      message: `Unable to read /home/alice/.dsh/mcp.json at https://example.test/mcp?token=${secret}; Bearer ${secret}`,
    },
  ])

  const projected = sanitizeHealthDto(health, { secrets: [secret] })
  assert.equal(projected.mcp.status, "degraded")
  assert.equal(projected.mcp.diagnostics.length, 1)
  assert.deepEqual(Object.keys(projected.mcp.diagnostics[0]), ["code", "reason", "remediation"])
  assert.match(projected.mcp.diagnostics[0].remediation, /MCP/i)
  const serialized = JSON.stringify(projected)
  for (const sensitive of [secret, "/home/alice", "https://", "example.test"]) {
    assert.equal(serialized.includes(sensitive), false, serialized)
  }
})

test("DSH sanitization keeps unproven readiness unknown", () => {
  const health = createHealthRecords(() => [])
  const projected = sanitizeHealthDto({
    ...health,
    host: { status: "ready", diagnostics: [], proven: false },
    mcp: { status: "mystery", diagnostics: [] },
  })

  assert.equal(projected.host.status, "unknown")
  assert.equal(projected.mcp.status, "unknown")
  assert.equal(projected.host.diagnostics[0].code, "HEALTH_UNPROVEN")
})

test("DSH doctor and host expose identical evidence for the same runtime capability", async () => {
  const runtimeHealth = createHealthRecords(() => [
    {
      code: "ERR_DSH_JOB_STORE_SAVE",
      message: "The profile Board write failed; jobs continue only in memory.",
      remediation: "Repair profile storage permissions and restart DSH.",
    },
  ])
  const exported = sanitizeHealthDto(runtimeHealth)
  const report = await runDoctor(
    createDshDoctorAdapter({
      env: {},
      runtimeHealth: exported,
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      expectedSkills: { skills: [] },
      mcpServers: { local: { type: "local", command: ["node", "server.js"] } },
      probes: {
        registration: () => ({ status: "pass", evidence: { registered: true } }),
        skills: () => ({ status: "pass", skills: [] }),
        python: () => ({ status: "pass" }),
      },
    })
  )

  assert.deepEqual(report.health.persistence, exported.persistence)
  assert.equal(report.checks.find((check) => check.id === "board").status, "fail")
  assert.equal(report.health.persistence.diagnostics[0].remediation.length > 0, true)
})

test("DSH doctor never promotes unknown runtime health with a passing native probe", async () => {
  const runtimeHealth = sanitizeHealthDto(createHealthRecords(() => []))
  runtimeHealth.mcp = {
    status: "unknown",
    diagnostics: [
      {
        code: "MCP_EFFECTIVE_CONFIG_UNKNOWN",
        reason: "The host-effective MCP configuration was not observed.",
        remediation: "Export native MCP health after registration completes.",
      },
    ],
  }
  const report = await runDoctor(
    createDshDoctorAdapter({
      env: {},
      runtimeHealth,
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      expectedSkills: { skills: [] },
      mcpServers: { local: { type: "local", command: ["node", "server.js"] } },
      probes: {
        skills: () => ({ status: "pass", skills: [] }),
        python: () => ({ status: "pass" }),
        mcpRoute: () => ({
          status: "pass",
          evidence: { effectiveConfigKnown: true, servers: [] },
        }),
      },
    })
  )

  assert.deepEqual(report.health.mcp, runtimeHealth.mcp)
  assert.notEqual(report.health.mcp.status, "ready")
})
