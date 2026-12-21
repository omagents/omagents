import assert from "node:assert/strict"
import { test } from "node:test"

import * as core from "../src/index.js"
import { hostToolMapping } from "../src/skills/render.js"
import { createReferenceHostAdapter } from "./fixtures/reference-host/adapter.js"
import { REFERENCE_HOST_MANIFEST } from "./fixtures/reference-host/manifest.js"

test("a reference host is discovered, rendered, and audited from data alone", () => {
  assert.equal(
    typeof core.createHostManifestRegistry,
    "function",
    "manifest-driven host registration does not exist"
  )
  const adapter = createReferenceHostAdapter(core)
  const options = { registry: adapter.registry }

  assert.deepEqual(
    core.listHostManifests(options).map((manifest) => manifest.host),
    ["reference-host"]
  )
  const manifest = core.getHostManifest(adapter.host, options)
  assert.equal(manifest.policy.placement, "context")
  assert.deepEqual(manifest.lifecycle.events, [
    "session.start",
    "subagent.start",
    "subagent.end",
    "agent.settled",
  ])
  assert.equal(
    manifest.capabilities.operations.cancel.requirements.anyOf[0],
    "hook:reference.interrupt"
  )

  const staticCapabilities = core.getHostCapabilities(adapter.host, options)
  assert.equal(staticCapabilities.hostFamily, "reference")
  const unproven = core.resolveHostCapabilities({
    host: adapter.host,
    hostVersion: "1.0.0",
    evidence: {},
    ...options,
  })
  assert.equal(unproven.capabilities.cancel.status, "unknown")
  assert.throws(() => core.assertCapability(unproven, "cancel"), core.UnsupportedCapabilityError)
  assert.throws(
    () =>
      core.resolveHostToolPolicy({
        host: adapter.host,
        capabilities: unproven,
        liveTools: adapter.liveTools,
        ...options,
      }),
    (error) => error.code === core.HOST_TOOL_POLICY_CODES.INCOHERENT,
    "an own tool must not be rendered from unknown runtime evidence"
  )

  const capabilities = core.resolveHostCapabilities({
    host: adapter.host,
    hostVersion: "1.0.0",
    evidence: adapter.evidence,
    ...options,
  })
  assert.equal(capabilities.capabilities.cancel.status, "supported")
  assert.equal(capabilities.capabilities.lsp.status, "supported")
  assert.equal(capabilities.capabilities["artifact-write"].status, "supported")

  const policy = core.resolveHostToolPolicy({
    host: adapter.host,
    capabilities,
    liveTools: adapter.liveTools,
    ...options,
  })
  assert.equal(policy.placement, "context")
  assert.equal(policy.join.model, "push")
  assert.equal(policy.continuation, "one-shot")
  assert.equal(core.hostToolName(adapter.host, "subagent", options), "reference_delegate")
  assert.equal(hostToolMapping(adapter.host, options).websearch_search, "mcp__reference__search")
  assert.equal(
    policy.tools.find((tool) => tool.id === "delegate").kind,
    "native",
    "the adapter's native delegation tool must not be wrapped"
  )
  assert.equal(policy.tools.find((tool) => tool.id === "status").kind, "own")
  assert.match(
    policy.tools.find((tool) => tool.id === "research").line,
    /cannot prove a durable pre-start research barrier/
  )

  const rendered = core.renderHostToolPolicy(policy)
  assert.match(rendered, /^<Parallel_Execution>/)
  assert.match(rendered, /`reference_delegate\(description, prompt\)`/)
  assert.match(rendered, /independent reference delegations run concurrently/)
  assert.match(rendered, /`parallel_status` is the authoritative complete read/)
  assert.match(rendered, /The reference adapter has no human Job Board command/)
  assert.doesNotMatch(rendered, /`\/ps`/, "an unavailable human view must not be advertised")
  assert.deepEqual(core.auditHostToolPolicy({ policy, liveTools: adapter.liveTools }), {
    missingFromHost: [],
    missingFromPolicy: [],
  })
})

test("a manifest cannot assert a host operation without evidence requirements", () => {
  assert.equal(
    typeof core.createHostManifestRegistry,
    "function",
    "manifest validation does not exist"
  )
  const invalid = structuredClone(REFERENCE_HOST_MANIFEST)
  delete invalid.capabilities.operations.cancel.requirements
  assert.throws(
    () => core.createHostManifestRegistry([invalid]),
    (error) => error.code === "ERR_HOST_MANIFEST_INVALID"
  )
})

test("manifest operations evaluate every declared evidence composition group", () => {
  const manifest = structuredClone(REFERENCE_HOST_MANIFEST)
  manifest.capabilities.operations.cancel.requirements = {
    allOf: ["hook:reference.interrupt"],
    anyOf: ["os:process-group", "os:process-direct"],
  }
  const registry = core.createHostManifestRegistry([manifest])
  const resolved = core.resolveHostCapabilities({
    host: manifest.host,
    hostVersion: "1.0.0",
    registry,
    evidence: { hooks: { "reference.interrupt": true } },
  })
  assert.equal(
    resolved.capabilities.cancel.status,
    "unknown",
    "the anyOf group is not discarded when allOf is also present"
  )
  assert.throws(() => core.assertCapability(resolved, "cancel"), core.UnsupportedCapabilityError)
})

test("registry immutability does not depend on the input root being unfrozen", () => {
  const input = Object.freeze(structuredClone(REFERENCE_HOST_MANIFEST))
  const registry = core.createHostManifestRegistry([input])
  const manifest = core.getHostManifest(input.host, { registry })
  assert.ok(Object.isFrozen(manifest.capabilities))
  assert.ok(Object.isFrozen(manifest.capabilities.operations))
  assert.ok(Object.isFrozen(manifest.policy.delegation))
})

test("every existing host uses the same manifest path and declares lifecycle events", () => {
  assert.equal(typeof core.listHostManifests, "function", "manifest discovery does not exist")
  const manifests = core.listHostManifests()
  assert.deepEqual([...core.HOST_CAPABILITY_HOSTS], ["opencode-v2", "dsh", "pi", "codex"])
  assert.deepEqual(
    manifests.map((manifest) => manifest.host),
    ["opencode-v1", "opencode-v2", "codex", "dsh", "pi"]
  )
  for (const manifest of manifests) {
    assert.ok(manifest.lifecycle.events.length > 0, `${manifest.host} has no lifecycle events`)
    assert.ok(Object.isFrozen(manifest))
    assert.ok(Object.isFrozen(manifest.capabilities.operations))
    const policy = core.resolveHostToolPolicy({
      host: manifest.host,
      capabilities: core.getHostCapabilities(manifest.capabilities.host),
    })
    assert.equal(policy.host, manifest.host)
    assert.equal(policy.naming, manifest.naming)
  }
})
