import assert from "node:assert/strict"
import { test } from "node:test"

import {
  healthFromDoctorChecks,
  HEALTH_LIMITS,
  normalizeHealthRecord,
  resolveDoctorHealth,
} from "../src/health.js"

test("capability health distinguishes ready, degraded, and unknown without inventing readiness", () => {
  assert.deepEqual(
    normalizeHealthRecord({ status: "ready", diagnostics: [] }, { capability: "skills" }),
    { status: "ready", diagnostics: [] }
  )

  const degraded = normalizeHealthRecord(
    {
      status: "degraded",
      diagnostics: [
        {
          code: "ERR_MCP_REGISTRATION",
          message: "MCP registration failed",
          remediation: "Correct the MCP configuration and restart the host.",
        },
      ],
    },
    { capability: "mcp" }
  )
  assert.equal(degraded.status, "degraded")
  assert.deepEqual(degraded.diagnostics, [
    {
      code: "ERR_MCP_REGISTRATION",
      reason: "MCP registration failed",
      remediation: "Correct the MCP configuration and restart the host.",
    },
  ])

  for (const record of [
    { status: "ready", diagnostics: [], proven: false },
    { status: "mystery", diagnostics: [] },
    undefined,
  ]) {
    const normalized = normalizeHealthRecord(record, { capability: "python" })
    assert.equal(normalized.status, "unknown")
    assert.equal(normalized.diagnostics.length > 0, true)
    assert.equal(typeof normalized.diagnostics[0].reason, "string")
    assert.equal(typeof normalized.diagnostics[0].remediation, "string")
  }
})

test("health diagnostics are bounded, actionable, and free of paths, URIs, and secrets", () => {
  const secret = "health-model-secret"
  const record = normalizeHealthRecord(
    {
      status: "ready",
      diagnostics: Array.from({ length: 25 }, (_, index) => ({
        code: index === 0 ? `ERR_${"X".repeat(200)}` : `ERR_${index}`,
        message:
          index === 0
            ? `Read /home/alice/private/job.json from https://user:${secret}@example.test/mcp?token=${secret} with Bearer ${secret}`
            : `failure ${index}`,
        remediation:
          index === 0
            ? `Open C:\\private\\config.json and replace token=${secret}, then restart MCP.`
            : undefined,
      })),
    },
    { capability: "mcp", secrets: [secret] }
  )

  assert.equal(record.status, "degraded", "diagnostics can never accompany a ready claim")
  assert.equal(record.diagnostics.length, HEALTH_LIMITS.maxDiagnostics)
  const first = record.diagnostics[0]
  assert.deepEqual(Object.keys(first), ["code", "reason", "remediation"])
  assert.ok(Buffer.byteLength(first.code) <= HEALTH_LIMITS.maxCodeBytes)
  assert.ok(Buffer.byteLength(first.reason) <= HEALTH_LIMITS.maxReasonBytes)
  assert.ok(Buffer.byteLength(first.remediation) <= HEALTH_LIMITS.maxRemediationBytes)
  const serialized = JSON.stringify(record)
  for (const sensitive of [secret, "/home/alice", "https://", "example.test", "C:\\private"]) {
    assert.equal(serialized.includes(sensitive), false, serialized)
  }
  assert.match(first.reason, /\[path\]/)
  assert.match(first.reason, /\[url\]/)
  for (const diagnostic of record.diagnostics) {
    assert.equal(typeof diagnostic.remediation, "string")
    assert.ok(diagnostic.remediation.length > 0)
  }
})

test("doctor checks project to the same health model and preserve concrete remediation", () => {
  const health = healthFromDoctorChecks(
    [
      { id: "registration", status: "pass", evidence: {}, remediation: null },
      {
        id: "skills",
        status: "fail",
        evidence: { reason: "render_failed" },
        remediation: "Reinstall the package and retry native skill registration.",
      },
      {
        id: "mcp.route",
        status: "unavailable",
        evidence: { reason: "effective_config_unknown" },
        remediation: "Resolve the host-effective MCP configuration.",
      },
      {
        id: "online",
        status: "not_checked",
        evidence: { reason: "online_not_requested" },
        remediation: null,
      },
      { id: "credentials", status: "warn", evidence: {}, remediation: null },
    ],
    [
      {
        checkId: "skills",
        code: "ERR_SKILL_RENDER",
        message: "Skill rendering failed",
      },
      {
        checkId: null,
        code: "ERR_HOST_OBSERVER",
        message: "The host health observer failed",
        remediation: "Reload the host health observer.",
      },
    ]
  )

  assert.equal(health.registration.status, "ready")
  assert.equal(health.skills.status, "degraded")
  assert.deepEqual(health.skills.diagnostics, [
    {
      code: "ERR_SKILL_RENDER",
      reason: "Skill rendering failed",
      remediation: "Reinstall the package and retry native skill registration.",
    },
  ])
  assert.equal(health["mcp.route"].status, "unknown")
  assert.equal(health.online.status, "unknown")
  assert.equal(health.credentials.status, "degraded")
  for (const capability of ["mcp.route", "online", "credentials"]) {
    assert.equal(health[capability].diagnostics.length > 0, true)
    assert.equal(typeof health[capability].diagnostics[0].remediation, "string")
  }
  assert.equal(health.host.status, "degraded")
  assert.deepEqual(health.host.diagnostics, [
    {
      code: "ERR_HOST_OBSERVER",
      reason: "The host health observer failed",
      remediation: "Reload the host health observer.",
    },
  ])
})

test("partial runtime health composes with, rather than erasing, independent doctor evidence", () => {
  const health = resolveDoctorHealth({
    checks: [
      { id: "registration", status: "pass", evidence: {}, remediation: null },
      { id: "board", status: "fail", evidence: { reason: "write_failed" }, remediation: null },
    ],
    diagnostics: [],
    runtimeHealth: {
      persistence: {
        status: "degraded",
        diagnostics: [
          {
            code: "ERR_BOARD_WRITE",
            reason: "The durable write failed",
            remediation: "Repair storage and restart the host.",
          },
        ],
      },
    },
    healthCheckIds: { persistence: "board" },
  })

  assert.equal(health.registration.status, "ready")
  assert.deepEqual(health.persistence, {
    status: "degraded",
    diagnostics: [
      {
        code: "ERR_BOARD_WRITE",
        reason: "The durable write failed",
        remediation: "Repair storage and restart the host.",
      },
    ],
  })
})
