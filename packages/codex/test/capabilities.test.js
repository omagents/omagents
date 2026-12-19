import assert from "node:assert/strict"
import { test } from "node:test"

import {
  assertCapability,
  getHostCapabilities,
  resolveHostCapabilities,
  UnsupportedCapabilityError,
} from "@omagents/core"

/**
 * Codex has no Core Job Board, no profile-scoped artifact store, and no
 * OmAgents cancellation tool. Task 4's capability contract must never claim one
 * from static metadata, a version string, or a caller-supplied proof.
 */
test("Codex declares no durable Board surface", () => {
  const metadata = getHostCapabilities("codex")
  assert.equal(metadata.board.mode, "none")
  assert.equal(metadata.operations["keyed-dispatch"].host, false)
  assert.equal(metadata.operations["artifact-write"].host, false)
  assert.equal(metadata.operations.cancel.host, false)
})

test("Codex capabilities never invent a Board, launch, or artifact capability", () => {
  const resolved = resolveHostCapabilities({
    host: "codex",
    hostVersion: "0.172.0",
    evidence: {
      // Even a caller that claims everything cannot unlock a surface Codex lacks.
      trust: "trusted",
      ownership: "owned",
      board: { status: "durable", writable: true, artifacts: true },
      os: { "process-group": true, "secure-mutation": true },
      proofs: { "keyed-dispatch": true, "artifact-write": true },
    },
  })

  assert.equal(resolved.board.status, "durable")
  for (const operation of ["cancel", "keyed-dispatch", "artifact-write", "process-tree"]) {
    assert.equal(resolved.capabilities[operation].status, "unsupported", operation)
    assert.throws(() => assertCapability(resolved, operation), UnsupportedCapabilityError)
  }
})

test("an unproven Codex version keeps version-gated operations unknown", () => {
  const unknown = resolveHostCapabilities({
    host: "codex",
    hostVersion: "0.171.0",
    evidence: { hooks: { "session.followup": true, "session.input": true } },
  })
  assert.equal(unknown.hostVersionStatus, "unknown")
  assert.equal(unknown.capabilities.continuation.status, "unknown")
  assert.equal(unknown.capabilities.input.status, "unknown")
  assert.throws(() => assertCapability(unknown, "continuation"), UnsupportedCapabilityError)

  const supported = resolveHostCapabilities({
    host: "codex",
    hostVersion: "0.172.0",
    evidence: { hooks: { "session.followup": true, "session.input": true } },
  })
  assert.equal(supported.capabilities.continuation.status, "supported")
  assert.equal(supported.capabilities.input.status, "supported")
})
