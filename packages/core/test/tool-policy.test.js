import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  auditHostToolPolicy,
  BASE_TOOL_IDS,
  getHostCapabilities,
  hostToolName,
  HOST_TOOL_HOSTS,
  HOST_TOOL_POLICY_CODES,
  HostToolPolicyError,
  renderHostToolPolicy,
  resolveHostCapabilities,
  resolveHostToolPolicy,
} from "../src/index.js"
import { hostToolMapping } from "../src/skills/render.js"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const POLICY_BASELINE = JSON.parse(
  fs.readFileSync(path.join(ROOT, "test", "fixtures", "host-policy-manifest-baseline.json"), "utf8")
)

function policyFor(host) {
  const capabilityHost = host === "opencode-v1" ? "opencode-v2" : host
  return resolveHostToolPolicy({
    host,
    capabilities: getHostCapabilities(capabilityHost),
  })
}

function renderedFor(host) {
  return renderHostToolPolicy(policyFor(host))
}

test("every host resolves a policy whose tools match its static capability metadata", () => {
  for (const host of HOST_TOOL_HOSTS) {
    const capabilities = getHostCapabilities(host === "opencode-v1" ? "opencode-v2" : host)
    const policy = resolveHostToolPolicy({ host, capabilities })
    assert.equal(policy.schemaVersion, 1)
    for (const tool of policy.tools) {
      assert.ok(BASE_TOOL_IDS.includes(tool.id), `${host} invented tool ${tool.id}`)
      assert.ok(["own", "native", "unavailable"].includes(tool.kind), `${host} ${tool.id}`)
      if (tool.kind === "unavailable") {
        assert.equal(
          typeof tool.line,
          "string",
          `${host} omits ${tool.id} without stating why — a silent gap is the bug this exists to stop`
        )
        assert.equal(tool.name, undefined, `${host} names an unavailable ${tool.id}`)
      }
      if (tool.kind === "own") {
        assert.equal(typeof tool.name, "string", `${host} proves ${tool.id} but names nothing`)
        assert.equal(typeof tool.line, "string", `${host} has no line for own ${tool.id}`)
      }
    }
    // Supplying capability evidence for the wrong host family must fail loudly.
    const otherHost = host === "codex" ? "dsh" : "codex"
    assert.throws(
      () => resolveHostToolPolicy({ host, capabilities: getHostCapabilities(otherHost) }),
      (error) => error.code === HOST_TOOL_POLICY_CODES.INCOHERENT,
      `${host} accepted ${otherHost} capability evidence`
    )
  }
})

test("the placement channel is declared, never accidental", () => {
  const systemHosts = HOST_TOOL_HOSTS.filter((host) => policyFor(host).placement === "system")
  // Pi renders through `before_agent_start`, so it belongs to the system group.
  assert.deepEqual(systemHosts, ["opencode-v1", "opencode-v2", "dsh", "pi"])

  // Codex has no resident channel at all.
  const codex = policyFor("codex")
  assert.equal(codex.placement, "skill-only")
  assert.match(codex.placementReason, /no OmAgents system or context channel/)

  for (const host of systemHosts) {
    assert.match(renderedFor(host), /^<Parallel_Execution>/)
  }
  // The declaration form is what skill text can carry.
  assert.match(renderedFor("codex"), /^<Parallel_Execution host="codex">/)
  // Rendering a host through a channel its placement forbids is a hard error.
  assert.throws(
    () => renderHostToolPolicy(policyFor("codex"), { channel: "section" }),
    (error) => error.code === HOST_TOOL_POLICY_CODES.CHANNEL
  )
  for (const host of ["dsh", "pi"]) {
    assert.throws(
      () => renderHostToolPolicy(policyFor(host), { channel: "declaration" }),
      (error) => error.code === HOST_TOOL_POLICY_CODES.CHANNEL
    )
  }
})

test("guidance names every tool the host proves and none it does not", () => {
  for (const host of HOST_TOOL_HOSTS) {
    const policy = policyFor(host)
    const rendered = renderedFor(host)
    for (const tool of policy.tools) {
      if (tool.kind === "unavailable") {
        assert.ok(
          rendered.includes(tool.line),
          `${host} never tells the model that ${tool.id} is unavailable`
        )
        continue
      }
      if (tool.kind === "native") {
        assert.ok(
          rendered.includes(policy.delegation.call) || rendered.includes(policy.join.guidance),
          `${host} never explains its native ${tool.id}`
        )
        continue
      }
      const name = tool.name.replace(/`/g, "")
      assert.ok(rendered.includes(name), `${host} guidance never mentions ${name}`)
      assert.ok(rendered.includes(tool.line), `${host} guidance drops its line for ${tool.id}`)
    }
  }
})

test("concurrency and join semantics match the host instead of being copied", () => {
  const opencodeV1 = renderedFor("opencode-v1")
  const opencodeV2 = renderedFor("opencode-v2")
  const codex = renderedFor("codex")
  const dsh = renderedFor("dsh")
  const pi = renderedFor("pi")

  // V1 keeps the background-task spelling and its explicit flag; V2 must not.
  assert.match(opencodeV1, /task\(subagent_type, description, prompt, background: true\)/)
  assert.doesNotMatch(opencodeV2, /background: true/)
  assert.match(opencodeV2, /multiple calls in one response run in parallel/)
  assert.match(opencodeV1, /multiple calls in one response run in parallel/)

  // Every host that can run lanes in parallel must say so.
  for (const [host, text] of [
    ["opencode-v1", opencodeV1],
    ["opencode-v2", opencodeV2],
    ["codex", codex],
    ["dsh", dsh],
    ["pi", pi],
  ]) {
    assert.match(
      text,
      /parallel|concurren|asynchronous/i,
      `${host} never states that lanes run concurrently`
    )
  }

  // Join models differ; inventing one is a regression.
  assert.match(pi, /`wait_for_jobs`/)
  assert.doesNotMatch(opencodeV2, /wait_for_jobs/)
  assert.doesNotMatch(dsh, /wait_for_jobs/)
  assert.doesNotMatch(codex, /wait_for_jobs/)

  // Child lifecycle claims follow the capability evidence.
  assert.equal(policyFor("pi").continuation, "native")
  assert.equal(policyFor("dsh").continuation, "native")
  assert.equal(policyFor("opencode-v2").continuation, "native")
  assert.equal(policyFor("codex").continuation, "native")
  assert.match(pi, /separate terminal `pi --mode json -p` process/)
  assert.match(pi, /child role registers no Board tools/)
  assert.match(dsh, /send_message|subagent_fork/)
})

test("a policy names only tools the adapter really registered", () => {
  const pi = policyFor("pi")
  assert.deepEqual(
    auditHostToolPolicy({
      policy: pi,
      liveTools: [
        "subagent",
        "subagent_fork",
        "send_message",
        "parallel_status",
        "cancel_task",
        "read_artifact",
        "subagent_log",
        "wait_for_jobs",
        "lsp",
        "/ps",
      ],
    }).missingFromHost,
    ["research_create_run"],
    "the audit reports the one tool the host never registered"
  )

  assert.throws(
    () =>
      resolveHostToolPolicy({
        host: "dsh",
        capabilities: getHostCapabilities("dsh"),
        liveTools: ["parallel_status"],
      }),
    (error) => error.code === HOST_TOOL_POLICY_CODES.UNREGISTERED
  )

  for (const host of ["opencode-v2", "dsh", "pi"]) {
    const names = policyFor(host)
      .tools.filter((tool) => tool.kind === "own" && typeof tool.name === "string")
      .map((tool) => tool.name.replace(/`/g, ""))
    assert.deepEqual(
      auditHostToolPolicy({ policy: policyFor(host), liveTools: names }),
      { missingFromHost: [], missingFromPolicy: [] },
      `${host} policy and registration disagree`
    )
  }
})

test("degraded runtimes fail closed with explicit capability evidence", () => {
  const durablePi = resolveHostCapabilities({
    host: "pi",
    hostVersion: "1.11.0",
    evidence: {
      ownership: "owned",
      board: { status: "durable", writable: true, artifacts: true },
      activation: { tools: true },
      os: { "process-group": true },
      lsp: { engine: true },
    },
  })
  assert.equal(durablePi.capabilities.continuation.status, "supported")
  const durablePolicy = resolveHostToolPolicy({
    host: "pi",
    capabilities: durablePi,
    liveTools: [
      "subagent",
      "subagent_fork",
      "send_message",
      "parallel_status",
      "cancel_task",
      "read_artifact",
      "subagent_log",
      "wait_for_jobs",
      "research_create_run",
      "lsp",
      "/ps",
    ],
  })
  assert.deepEqual(
    auditHostToolPolicy({
      policy: durablePolicy,
      liveTools: [
        "subagent",
        "subagent_fork",
        "send_message",
        "parallel_status",
        "cancel_task",
        "read_artifact",
        "subagent_log",
        "wait_for_jobs",
        "research_create_run",
        "lsp",
        "/ps",
      ],
    }),
    { missingFromHost: [], missingFromPolicy: [] }
  )

  const isolatedPi = resolveHostCapabilities({
    host: "pi",
    hostVersion: "1.11.0",
    evidence: {
      ownership: "not-owner",
      board: { status: "inline", writable: false, artifacts: false },
      activation: { tools: true },
      os: { "process-group": true },
      lsp: { engine: true },
    },
  })
  assert.equal(isolatedPi.capabilities.continuation.status, "unsupported")
  assert.throws(
    () => resolveHostToolPolicy({ host: "pi", capabilities: isolatedPi }),
    (error) => error.code === HOST_TOOL_POLICY_CODES.INCOHERENT
  )

  const dsh = resolveHostCapabilities({
    host: "dsh",
    hostVersion: "0.4.0",
    evidence: {
      ownership: "owned",
      board: { status: "durable", writable: true, artifacts: true },
      hooks: { "subagents.send-message": true, "subagents.interrupt": true },
      activation: { tools: true },
      lsp: { engine: true },
    },
  })
  assert.equal(dsh.capabilities.continuation.status, "supported")
  assert.equal(dsh.capabilities.input.status, "supported")
  assert.doesNotThrow(() => resolveHostToolPolicy({ host: "dsh", capabilities: dsh }))

  const noHook = resolveHostCapabilities({
    host: "dsh",
    hostVersion: "0.4.0",
    evidence: {
      ownership: "owned",
      board: { status: "durable", writable: true, artifacts: true },
      hooks: { "subagents.send-message": false },
      activation: { tools: true },
      lsp: { engine: true },
    },
  })
  assert.equal(noHook.capabilities.continuation.status, "unsupported")
  assert.throws(
    () => resolveHostToolPolicy({ host: "dsh", capabilities: noHook }),
    (error) => error.code === HOST_TOOL_POLICY_CODES.INCOHERENT
  )
})

test("skill-visible names resolve for every host, and no mapping key is stale", () => {
  const skillVisible = [
    "subagent",
    "parallel_status",
    "cancel_task",
    "read_artifact",
    "lsp",
    "research_dispatch",
  ]
  for (const host of HOST_TOOL_HOSTS) {
    for (const name of skillVisible) {
      const mapped = hostToolName(host, name)
      const proves = policyFor(host).tools.some(
        (tool) => tool.kind === "own" && String(tool.name ?? "").replace(/`/g, "") === mapped
      )
      if (mapped === undefined) {
        // Unmapped is only allowed when the host genuinely has no such tool.
        assert.ok(!proves, `${host} proves ${name} but the naming table has no spelling for it`)
        continue
      }
      assert.equal(typeof mapped, "string")
    }
  }

  // Codex owns two spellings that differ from every other host.
  assert.equal(hostToolName("codex", "lsp"), "mcp__lsp__lsp")
  assert.equal(hostToolName("codex", "subagent"), "spawn_agent")
  assert.equal(hostToolName("pi", "wait_for_jobs"), "wait_for_jobs")
  assert.equal(hostToolName("dsh", "cancel_task"), "cancel_task")
  assert.throws(() => hostToolName("no-such-host", "lsp"), /Unknown host/)

  // The one delegation sentence Core skill text still contains is rewritten from
  // the policy, so a Codex rewording can never drift from the authored call form.
  const skillText = readAllSkillText()
  const delegationKey = "`task(background: true)`"
  assert.ok(skillText.includes(delegationKey), "Core skill text lost the delegation sentence")
  assert.equal(hostToolMapping("codex")[delegationKey], policyFor("codex").delegation.call)
  assert.equal(
    policyFor("codex").delegation.call,
    'spawn_agent with `fork_context: false` (V1) or `fork_turns: "none"` (V2)'
  )

  // Tool-naming keys may stay dormant until a skill mentions the tool, but the
  // capability names a host proves must always resolve.
  for (const host of HOST_TOOL_HOSTS) {
    const mapping = hostToolMapping(host)
    for (const tool of policyFor(host).tools) {
      if (tool.kind !== "own") continue
      const bare = String(tool.name ?? "").replace(/`/g, "")
      if (!bare || /^\//.test(bare)) continue
      // OpenCode V1 is the authoring host: its skill text is already written in
      // V1 spelling, so it needs no rewrite table. Every other host must map.
      const spelled = Object.values(mapping).map((value) => String(value).replace(/`/g, ""))
      assert.ok(
        spelled.includes(bare) || mapping[bare] === bare || hostToolName(host, bare) === bare,
        `${host} has no skill-visible mapping for ${bare}`
      )
    }
  }
})

test("a prohibition on polling always ships with the sanctioned alternative", () => {
  for (const host of HOST_TOOL_HOSTS) {
    const text = renderedFor(host)
    if (!/sleep/i.test(text)) continue
    assert.match(
      text,
      /Never a fixed-duration `sleep` loop/,
      `${host} forbids sleep without naming what to do instead`
    )
    assert.match(text, /one blocking host command that exits with it/, host)
    assert.match(text, /move it into a lane and join that lane/, host)
  }
})

test("manifest routing preserves every existing policy and tool mapping", () => {
  for (const host of HOST_TOOL_HOSTS) {
    const expected = POLICY_BASELINE[host]
    const policy = policyFor(host)
    assert.deepEqual(JSON.parse(JSON.stringify(policy)), expected.policy, `${host} policy drifted`)
    assert.equal(renderHostToolPolicy(policy), expected.rendered, `${host} rendered text drifted`)
    assert.deepEqual(hostToolMapping(host), expected.skillMapping, `${host} skill mapping drifted`)
  }
})

test("delegation is the default for coherent work, including sequential plans", () => {
  for (const host of HOST_TOOL_HOSTS) {
    const text = renderedFor(host)
    assert.match(text, /Default to delegation/i, host)
    assert.match(text, /multi-step or long-running/i, host)
    assert.match(text, /sequential dependencies/i, host)
    assert.match(text, /Do not default to zero lanes/i, host)
    assert.match(text, /broad exploration and research/i, host)
    assert.match(text, /same-shape/i, host)
    assert.match(text, /owned scope and exclusions/i, host)
    assert.match(text, /cross-lane verifier/i, host)
    assert.match(text, /SDD task and final reviews/i, host)
  }
})

test("Pi parallel guidance matches its persisted-attempt tool schema", () => {
  const pi = renderedFor("pi")

  assert.match(pi, /inherits the caller's model and thinking level/i)
  assert.match(pi, /no per-lane model selection/i)
  assert.match(pi, /separate terminal `pi --mode json -p` process/i)
  assert.match(pi, /times out[^\n]*`parallel_status`/i)
  assert.doesNotMatch(pi, /Launch every independent lane together/)
})

test("rendered policy snapshots stay reviewable per host", () => {
  const snapshots = Object.fromEntries(HOST_TOOL_HOSTS.map((host) => [host, renderedFor(host)]))
  for (const [host, text] of Object.entries(snapshots)) {
    assert.ok(text.length > 0, `${host} rendered nothing`)
    assert.ok(
      text.split("\n").length < 60,
      `${host} resident guidance grew past 60 lines; keep it resident-sized`
    )
    assert.doesNotMatch(text, /docs\/superpowers/)
    assert.doesNotMatch(text, /1%|might apply|ABSOLUTELY/i)
  }
})

function readAllSkillText() {
  const directories = [
    path.join(ROOT, "skills"),
    path.join(ROOT, "skill-overrides"),
    path.join(ROOT, "..", "..", "node_modules", "superpowers", "skills"),
  ]
  const texts = []
  const walk = (directory) => {
    let entries
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const target = path.join(directory, entry.name)
      if (entry.isDirectory()) walk(target)
      else if (/\.md$/.test(entry.name)) texts.push(fs.readFileSync(target, "utf8"))
    }
  }
  for (const directory of directories) walk(directory)
  return texts.join("\n")
}

test("an unknown host is refused instead of silently rendering nothing", () => {
  assert.throws(
    () => resolveHostToolPolicy({ host: "vscode" }),
    (error) =>
      error instanceof HostToolPolicyError && error.code === HOST_TOOL_POLICY_CODES.UNKNOWN_HOST
  )
})
