/**
 * Per-host base-tool policy.
 *
 * Every host ships the same product capabilities with different names, channels,
 * and child semantics. Authoring that per adapter is what let OpenCode, DSH, Pi,
 * and Codex drift: Pi carried the richest tool surface with the weakest guidance,
 * and Codex has no resident channel at all. This module is the single source of
 * truth. Adapters render it; they never re-author it.
 *
 * The policy is *derived data*: it is checked against the host's capability
 * evidence (`capabilities.js`) and against the tools an adapter really registered
 * (`liveTools`), so a policy that claims more than the host can prove fails
 * loudly instead of shipping prose.
 */

export const HOST_TOOL_POLICY_SCHEMA_VERSION = 1

export const HOST_TOOL_POLICY_CODES = Object.freeze({
  UNKNOWN_HOST: "ERR_HOST_TOOL_POLICY_UNKNOWN_HOST",
  INCOHERENT: "ERR_HOST_TOOL_POLICY_INCOHERENT",
  UNREGISTERED: "ERR_HOST_TOOL_POLICY_UNREGISTERED_TOOL",
  UNDECLARED: "ERR_HOST_TOOL_POLICY_UNDECLARED_TOOL",
  CHANNEL: "ERR_HOST_TOOL_POLICY_CHANNEL",
})

export class HostToolPolicyError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = "HostToolPolicyError"
    this.code = code
    Object.assign(this, details)
  }
}

/** Canonical, host-neutral base tools. A host either proves one or declares why not. */
export const BASE_TOOL_IDS = Object.freeze([
  "delegate",
  "join",
  "status",
  "cancel",
  "read-artifact",
  "research",
  "lsp",
  "human-view",
])

/**
 * The capability operation each base tool depends on. `null` means the tool has
 * no host-operation backing (it is pure Board or naming data).
 */
const TOOL_OPERATIONS = Object.freeze({
  delegate: null,
  join: null,
  status: null,
  cancel: "cancel",
  "read-artifact": "artifact-write",
  research: "keyed-dispatch",
  lsp: "lsp",
  "human-view": null,
})

/** Capabilities that make a continuation claim dishonest when unsupported. */
const CONTINUATION_STATES = Object.freeze(["native", "one-shot"])

/**
 * Naming the replacement is what stops a model from falling back to a sleep
 * loop: a prohibition without an alternative just moves the mistake somewhere
 * else. External work that is not a Board lane still has to be waited on, so
 * this rule names both sanctioned ways.
 */
const EXTERNAL_WAIT_RULE =
  "To wait on an external process that is not a lane — a build, a CI run, a migration — use one blocking host command that exits with it (for example `gh run watch <id> --exit-status`), or move it into a lane and join that lane. Never a fixed-duration `sleep` loop."

const SHARED_TRIGGERS = Object.freeze([
  "Multiple independent research questions, or separate areas of one codebase.",
  "Independent changes whose write scopes do not conflict.",
  "Several independent candidates you will compare: options, reviews, or a test matrix.",
])

const HOST_DEFINITIONS = Object.freeze({
  "opencode-v1": Object.freeze({
    host: "opencode-v1",
    // V1 is the legacy generation of the same host family: identical Board,
    // artifact, and LSP surface, different tool spelling.
    capabilityHost: "opencode-v2",
    displayName: "OpenCode 1.x",
    placement: "system",
    delegation: Object.freeze({
      tool: "task",
      call: "task(subagent_type, description, prompt, background: true)",
      concurrency:
        "multiple calls in one response run in parallel, and every background task keeps running while you work",
    }),
    delivery:
      "Background task completions are automatically injected into your context via the Background Job Board — do NOT poll",
    join: Object.freeze({
      model: "push",
      guidance: "Do NOT poll running tasks. The plugin notifies you when they complete.",
      synthesis: "When all background tasks are done, synthesize their results",
    }),
    continuation: "native",
    childFacts: Object.freeze([
      "OpenCode keeps native child sessions, and follow-up rounds stay native.",
      "There is no verified steer or input surface for a running job, so a follow-up starts a new child with the previous result in its prompt.",
    ]),
    scale: "You can launch up to 5-8 parallel tasks. For more, batch them.",
    tools: Object.freeze({}),
    unsupported: Object.freeze({
      research:
        "`research_dispatch` is registered only as an explicit `unsupported` capability: this host cannot prove the durable pre-start barrier.",
    }),
  }),
  "opencode-v2": Object.freeze({
    host: "opencode-v2",
    displayName: "OpenCode 2.x",
    placement: "system",
    delegation: Object.freeze({
      tool: "subagent",
      call: "subagent(agent, description, prompt)",
      concurrency:
        "multiple calls in one response run in parallel; every subagent runs in the background",
    }),
    delivery:
      "Background task completions are automatically delivered to you and tracked on the Background Job Board — do NOT poll",
    join: Object.freeze({
      model: "push",
      guidance: "Do NOT poll running tasks. Completion notifications arrive automatically.",
      synthesis: "When all background tasks are done, synthesize their results",
    }),
    continuation: "native",
    childFacts: Object.freeze([
      "OpenCode keeps native child sessions, and follow-up rounds stay native.",
      "There is no verified steer or input surface for a running job, so a follow-up starts a new child with the previous result in its prompt.",
    ]),
    scale: "You can launch up to 5-8 parallel tasks. For more, batch them.",
    tools: Object.freeze({}),
    unsupported: Object.freeze({
      research:
        "`research_dispatch` is registered only as an explicit `unsupported` capability: this host cannot prove the durable pre-start barrier.",
    }),
  }),
  codex: Object.freeze({
    host: "codex",
    displayName: "Codex",
    // Codex has no OmAgents resident channel: its guidance reaches the model
    // through rendered skill text, which is why the declaration form exists.
    placement: "skill-only",
    placementReason:
      "Codex exposes no OmAgents system or context channel; guidance renders into skill text",
    delegation: Object.freeze({
      tool: "spawn_agent",
      call: 'spawn_agent with `fork_context: false` (V1) or `fork_turns: "none"` (V2)',
      concurrency: "Independent `spawn_agent` calls execute asynchronously",
    }),
    delivery: "Codex delivers native subagent completion results to your mailbox.",
    join: Object.freeze({
      model: "native",
      guidance: "Continue useful work while they run; Codex reports native completion.",
      synthesis: "When the lanes you need are done, synthesize their results",
    }),
    continuation: "native",
    childFacts: Object.freeze([
      "Codex keeps native multi-agent sessions: `send_input`, `resume_agent`, and `close_agent` on V1, `followup_task` and `list_agents` on V2.",
    ]),
    scale: "Start only lanes whose write scopes do not conflict; batch beyond roughly eight.",
    tools: Object.freeze({
      lsp: Object.freeze({
        name: "mcp__lsp__lsp",
        line: "`mcp__lsp__lsp` is available only with an explicit one-connection-one-session attestation; without it the tool fails closed.",
      }),
    }),
    unsupported: Object.freeze({
      status: "Codex has no OmAgents Job Board, so there is no `parallel_status`.",
      cancel:
        "Codex has no OmAgents Job Board, so there is no `cancel_task`; close lanes with native `close_agent`.",
      "read-artifact":
        "Codex has no OmAgents artifact scope, so there is no `read_artifact`; read files directly.",
      research:
        "Trusted research registration is not available on Codex; use the rendered deep-research skill with native subagents.",
      join: "Codex reports native completion; there is no explicit join tool.",
      "human-view": "Codex has no `/ps` view.",
    }),
  }),
  dsh: Object.freeze({
    host: "dsh",
    displayName: "DeepSeek Harness 0.3.x",
    placement: "system",
    delegation: Object.freeze({
      tool: "subagent",
      call: "native DSH `subagent(description, prompt)`",
      concurrency: "start native DSH subagent delegations concurrently and continue useful work",
    }),
    delivery:
      "Do not poll running jobs. Native lifecycle delivery reports completion; use `parallel_status` only when you need a read-only status snapshot.",
    join: Object.freeze({
      model: "native-lifecycle",
      guidance: "DSH delivers native subagent settlement; there is no explicit join tool.",
      synthesis: "Acknowledge pending outcomes shown by the Job Board before your final response",
    }),
    continuation: "one-shot",
    childFacts: Object.freeze([
      "DSH subagent runs are one-shot in this adapter, and there is no verified input delivery for a running child.",
      "DSH 0.3 has no `cwd` argument: a child starts in the caller's workspace directory, so name absolute paths inside the prompt.",
    ]),
    scale: "Start only independent delegations together, and batch beyond roughly eight.",
    tools: Object.freeze({
      "human-view": Object.freeze({
        name: "`/ps`",
        line: "`/ps` prints the human Job Board view.",
      }),
    }),
    unsupported: Object.freeze({
      research:
        "`research_dispatch` is registered only as an explicit `unsupported` capability: this host cannot prove the durable pre-start barrier.",
    }),
  }),
  pi: Object.freeze({
    host: "pi",
    displayName: "Pi 1.x",
    // Pi exposes no system-prompt surface, so the policy rides in the injected
    // routing contract. Declared here instead of being an accident of wiring.
    placement: "context",
    placementReason: "Pi exposes no system-prompt section; the contract is injected per request",
    delegation: Object.freeze({
      tool: "subagent",
      call: "`subagent`",
      concurrency:
        "multiple `subagent` calls in one message run concurrently, each as a real one-shot (`pi --mode json -p --no-session`) child process",
    }),
    delivery:
      "Completion, failure, and cancellation arrive as Job Board outcomes, never as inline output",
    join: Object.freeze({
      model: "wait_for_jobs",
      guidance:
        "In TUI you may end the turn and let wake-on-idle deliver completion; otherwise call `wait_for_jobs` before ending the turn. Never `sleep` to poll.",
      synthesis: "Join once, not every turn: pass the lane IDs before your final synthesis",
    }),
    continuation: "one-shot",
    childFacts: Object.freeze([
      "A child keeps skills, MCP, PATH, and Python, but gets no parent history, and there is no steer, resume, or input delivery for a running child.",
      "Its prompt must carry absolute paths, the acceptance criteria, and the expected output; to build on a finished lane, start a new child with its result in the prompt.",
      "A child role registers no Board tools, so it never launches nested lanes.",
    ]),
    scale: "Launch every independent lane together; batch beyond roughly eight.",
    tools: Object.freeze({
      join: Object.freeze({
        name: "`wait_for_jobs`",
        line: "`wait_for_jobs` joins lanes with live partial status; aborting stops only the wait.",
      }),
      "read-artifact": Object.freeze({
        name: "`read_artifact`",
        line: "`read_artifact` reads one authorized result artifact by opaque ID with byte offsets, at most 65536 bytes per call.",
      }),
      research: Object.freeze({
        name: "`research_create_run`",
        line: "Registered deep research runs through `research_create_run`, `research_seal_run`, `research_dispatch`, and `research_status`; lanes dispatched that way keep their exact run identity and lease.",
      }),
      "human-view": Object.freeze({
        name: "`/ps`",
        line: "`/ps` prints the human Job Board view.",
      }),
    }),
    unsupported: Object.freeze({}),
  }),
})

/** Canonical lines shared by every host that proves the tool. */
const SHARED_TOOL_LINES = Object.freeze({
  delegate:
    "`subagent` starts a lane and returns its Job Board ID immediately; completion, failure, and cancellation arrive as Job Board outcomes.",
  status:
    "`parallel_status` is the authoritative complete read and `/ps` is a human view; neither acknowledges an outcome.",
  cancel:
    "`cancel_task` cancels one lane; only an authoritative terminal outcome confirms the cancellation.",
  "read-artifact":
    "`read_artifact` reads one authorized result artifact by opaque ID with byte offsets, at most 65536 bytes per call.",
  lsp: "`lsp` is registered only when this workspace resolves a language server; when it is absent, no server exists and there is nothing to call.",
  "human-view": "`/ps` prints the human Job Board view.",
})

/**
 * Hosts that register a base tool themselves, in addition to the tools every
 * durable-Board host gets. Anything not listed here is derived from the host's
 * capability evidence.
 */
const HOST_TOOL_AVAILABILITY = Object.freeze({
  "opencode-v1": Object.freeze(["status", "cancel", "read-artifact", "lsp", "human-view"]),
  "opencode-v2": Object.freeze(["status", "cancel", "read-artifact", "lsp", "human-view"]),
  codex: Object.freeze(["lsp"]),
  dsh: Object.freeze(["status", "cancel", "read-artifact", "lsp", "human-view"]),
  pi: Object.freeze([
    "delegate",
    "join",
    "status",
    "cancel",
    "read-artifact",
    "research",
    "lsp",
    "human-view",
  ]),
})

/**
 * Tools the host already provides itself. OmAgents must never wrap or shadow one:
 * OpenCode keeps `task`/`subagent`, Codex keeps `spawn_agent`, DSH keeps `subagent`.
 */
const HOST_NATIVE_TOOLS = Object.freeze({
  "opencode-v1": Object.freeze(["delegate", "join"]),
  "opencode-v2": Object.freeze(["delegate", "join"]),
  codex: Object.freeze(["delegate", "join"]),
  dsh: Object.freeze(["delegate", "join"]),
  pi: Object.freeze([]),
})

/** Canonical tool spelling per base tool. */
const TOOL_NAME_KEYS = Object.freeze({
  delegate: "subagent",
  join: "wait_for_jobs",
  status: "parallel_status",
  cancel: "cancel_task",
  "read-artifact": "read_artifact",
  research: "research_dispatch",
  lsp: "lsp",
  "human-view": "human_view",
})

/**
 * Skill-visible spellings. Skills are authored once and rendered per host; a name
 * with no mapping fails rendering instead of silently keeping another host's form.
 */
const HOST_NAMING = Object.freeze({
  "opencode-v1": Object.freeze({
    human_view: "/ps",
    subagent: "task",
    parallel_status: "parallel_status",
    cancel_task: "cancel_task",
    read_artifact: "read_artifact",
    lsp: "lsp",
    research_dispatch: "research_dispatch",
  }),
  "opencode-v2": Object.freeze({
    human_view: "/ps",
    subagent: "subagent",
    parallel_status: "parallel_status",
    cancel_task: "cancel_task",
    read_artifact: "read_artifact",
    lsp: "lsp",
    research_dispatch: "research_dispatch",
  }),
  codex: Object.freeze({
    subagent: "spawn_agent",
    lsp: "mcp__lsp__lsp",
  }),
  dsh: Object.freeze({
    human_view: "/ps",
    subagent: "subagent",
    parallel_status: "parallel_status",
    cancel_task: "cancel_task",
    read_artifact: "read_artifact",
    lsp: "lsp",
    research_dispatch: "research_dispatch",
  }),
  pi: Object.freeze({
    human_view: "/ps",
    subagent: "subagent",
    parallel_status: "parallel_status",
    cancel_task: "cancel_task",
    read_artifact: "read_artifact",
    wait_for_jobs: "wait_for_jobs",
    lsp: "lsp",
    research_create_run: "research_create_run",
    research_seal_run: "research_seal_run",
    research_dispatch: "research_dispatch",
    research_status: "research_status",
  }),
})

export const HOST_TOOL_HOSTS = Object.freeze(Object.keys(HOST_DEFINITIONS))

function definitionFor(host) {
  const definition = HOST_DEFINITIONS[host]
  if (!definition) {
    throw new HostToolPolicyError(
      HOST_TOOL_POLICY_CODES.UNKNOWN_HOST,
      `Unknown host for the base-tool policy: ${JSON.stringify(host)}`,
      { host }
    )
  }
  return definition
}

function operationStatus(capabilities, operation) {
  if (!capabilities || !operation) return undefined
  const entry = capabilities.operations?.[operation]
  if (!entry) return undefined
  // Accept both static metadata (`supported`) and resolved evidence (`status`),
  // so an adapter can enforce the policy before any runtime proof exists.
  if (typeof entry.status === "string") return entry.status
  if (entry.supported === true) return "supported"
  if (entry.supported === false) return "unsupported"
  return undefined
}

function nativeLine(definition, id) {
  if (id === "delegate") {
    return `${definition.delegation.call} is this host's own delegation tool; OmAgents adds no wrapper.`
  }
  if (id === "join") {
    return definition.join.guidance
  }
  return undefined
}

function toolEntry(definition, id) {
  const own = HOST_TOOL_AVAILABILITY[definition.host].includes(id)
  const native = HOST_NATIVE_TOOLS[definition.host].includes(id)
  if (own) {
    const override = definition.tools[id]
    const name =
      override?.name ??
      `\`${hostSpelling(definition.host, TOOL_NAME_KEYS[id]) ?? TOOL_NAME_KEYS[id]}\``
    return Object.freeze({
      id,
      kind: "own",
      name,
      line: override?.line ?? SHARED_TOOL_LINES[id],
    })
  }
  if (native) {
    return Object.freeze({
      id,
      kind: "native",
      name:
        id === "delegate" ? `\`${definition.delegation.tool}\`` : `\`${definition.join.model}\``,
      line: nativeLine(definition, id),
    })
  }
  return Object.freeze({
    id,
    kind: "unavailable",
    name: undefined,
    line: definition.unsupported[id],
  })
}

function hostSpelling(host, key) {
  return HOST_NAMING[host]?.[key]
}

/**
 * Resolve the policy for one host.
 *
 * `capabilities` (from `resolveHostCapabilities()`) and `liveTools` (the tool
 * names the adapter really registered) are optional; when supplied they are
 * enforced, so a host can never render a promise the runtime cannot keep.
 */
export function resolveHostToolPolicy({
  host,
  hostVersion,
  capabilities,
  liveTools,
  profile,
} = {}) {
  const definition = definitionFor(host)
  const tools = BASE_TOOL_IDS.map((id) => toolEntry(definition, id))

  const capabilityHost = definition.capabilityHost ?? definition.host
  if (capabilities !== undefined && capabilities.host !== capabilityHost) {
    throw new HostToolPolicyError(
      HOST_TOOL_POLICY_CODES.INCOHERENT,
      `${definition.host} policy requires ${capabilityHost} capability evidence, received ${capabilities.host}`,
      { host: definition.host, capabilityHost, received: capabilities.host }
    )
  }
  if (capabilities !== undefined) {
    for (const tool of tools) {
      const operation = TOOL_OPERATIONS[tool.id]
      if (!operation) continue
      const status = operationStatus(capabilities, operation)
      if (status === undefined) continue
      const proven = status === "supported"
      if (tool.kind === "own" && !proven) {
        throw new HostToolPolicyError(
          HOST_TOOL_POLICY_CODES.INCOHERENT,
          `${definition.host} policy offers ${tool.id} but the host does not prove ${operation}`,
          { host: definition.host, tool: tool.id, operation, status }
        )
      }
      if (tool.kind === "unavailable" && proven && definition.unsupported[tool.id] === undefined) {
        throw new HostToolPolicyError(
          HOST_TOOL_POLICY_CODES.INCOHERENT,
          `${definition.host} policy omits ${tool.id} although the host proves ${operation}`,
          { host: definition.host, tool: tool.id, operation, status }
        )
      }
    }
    const continuation = operationStatus(capabilities, "continuation")
    if (continuation === "unsupported" && definition.continuation !== "one-shot") {
      throw new HostToolPolicyError(
        HOST_TOOL_POLICY_CODES.INCOHERENT,
        `${definition.host} policy claims a native continuation the host does not prove`,
        { host: definition.host, continuation }
      )
    }
    if (continuation === "supported" && definition.continuation !== "native") {
      throw new HostToolPolicyError(
        HOST_TOOL_POLICY_CODES.INCOHERENT,
        `${definition.host} policy claims one-shot children although the host keeps native rounds`,
        { host: definition.host, continuation }
      )
    }
  }

  if (liveTools !== undefined) {
    const registered = new Set(liveTools)
    for (const tool of tools) {
      if (tool.kind !== "own") continue
      if (typeof tool.name !== "string") continue
      const bare = tool.name.replace(/`/g, "")
      if (!registered.has(bare)) {
        throw new HostToolPolicyError(
          HOST_TOOL_POLICY_CODES.UNREGISTERED,
          `${definition.host} policy names ${bare}, which the adapter never registered`,
          { host: definition.host, tool: tool.id, name: bare }
        )
      }
    }
  }

  return Object.freeze({
    schemaVersion: HOST_TOOL_POLICY_SCHEMA_VERSION,
    host: definition.host,
    hostVersion,
    displayName: definition.displayName,
    placement: definition.placement,
    placementReason: definition.placementReason,
    delegation: definition.delegation,
    delivery: definition.delivery,
    join: definition.join,
    continuation: definition.continuation,
    childFacts: definition.childFacts,
    scale: definition.scale,
    triggers: SHARED_TRIGGERS,
    tools: Object.freeze(tools),
    naming: HOST_NAMING[definition.host],
    profile: profile ?? null,
  })
}

/** Channels each placement may render. A weaker channel is a declared, tested choice. */
const PLACEMENT_CHANNELS = Object.freeze({
  system: Object.freeze(["section"]),
  context: Object.freeze(["section"]),
  "skill-only": Object.freeze(["declaration"]),
})

/**
 * Render the resident guidance for one host.
 *
 * `section` is the system/context `<Parallel_Execution>` block; `declaration` is
 * the skill-text form used where the host has no resident channel.
 */
export function renderHostToolPolicy(policy, { channel } = {}) {
  if (!policy || policy.schemaVersion !== HOST_TOOL_POLICY_SCHEMA_VERSION) {
    throw new HostToolPolicyError(
      HOST_TOOL_POLICY_CODES.CHANNEL,
      "renderHostToolPolicy requires a resolved policy"
    )
  }
  const allowed = PLACEMENT_CHANNELS[policy.placement]
  const chosen = channel ?? allowed[0]
  if (!allowed.includes(chosen)) {
    throw new HostToolPolicyError(
      HOST_TOOL_POLICY_CODES.CHANNEL,
      `${policy.host} places its policy through ${policy.placement}, not ${chosen}`,
      { host: policy.host, placement: policy.placement, channel: chosen }
    )
  }
  return chosen === "section" ? renderSection(policy) : renderDeclaration(policy)
}

function renderSection(policy) {
  const lines = [
    "<Parallel_Execution>",
    `You have parallel execution capabilities on ${policy.displayName} via background work.`,
    "",
    "## When to parallelize",
    ...policy.triggers.map((trigger) => `- ${trigger}`),
    "",
    "## How to parallelize",
    "1. Decompose the request into self-contained subtasks.",
    `2. Call ${policy.delegation.call} for each subtask — ${policy.delegation.concurrency}.`,
    "3. Continue working on other things while they run.",
    `4. ${policy.delivery}.`,
    `5. ${policy.join.synthesis}.`,
    "6. For dependent work, put the finished lane's result in the next lane's prompt.",
    "",
  ]

  const visible = policy.tools.filter((tool) => tool.kind === "own" && tool.line)
  const missing = policy.tools.filter((tool) => tool.kind === "unavailable" && tool.line)
  if (visible.length > 0) {
    lines.push("## Background tools", ...visible.map((tool) => `- ${tool.line}`), "")
  }
  if (policy.childFacts.length > 0) {
    lines.push("## Child facts", ...policy.childFacts.map((fact) => `- ${fact}`), "")
  }
  if (missing.length > 0) {
    lines.push("## Unavailable here", ...missing.map((tool) => `- ${tool.line}`), "")
  }
  lines.push(
    "## Rules",
    `- ${policy.join.guidance}`,
    "- Parallel lanes are allowed only when their write scopes do not conflict.",
    `- ${policy.scale}`,
    "- For trivial tasks or tiny mechanical edits, direct execution is fine.",
    `- ${EXTERNAL_WAIT_RULE}`,
    "</Parallel_Execution>"
  )
  return lines.join("\n")
}

function sentence(text) {
  return /[.!?]$/.test(text) ? text : `${text}.`
}

/** Tools the declaration channel omits without comment: they have no host equivalent at all. */
const DECLARATION_SILENT = new Set(["join"])

function renderDeclaration(policy) {
  const missing = policy.tools.filter(
    (tool) => tool.kind === "unavailable" && tool.line && !DECLARATION_SILENT.has(tool.id)
  )
  const lines = [
    `<Parallel_Execution host="${policy.host}">`,
    sentence(`Delegation uses ${policy.delegation.call}; ${policy.delegation.concurrency}`),
    sentence(`${policy.join.guidance} ${policy.delivery}`),
    ...policy.childFacts.map((fact) => sentence(fact)),
    ...policy.tools
      .filter((tool) => tool.kind === "own" && tool.line)
      .map((tool) => sentence(tool.line)),
    ...missing.map((tool) => sentence(tool.line)),
    sentence(EXTERNAL_WAIT_RULE),
    `</Parallel_Execution>`,
  ]
  return lines.join("\n")
}

/** The host spelling of a skill-visible tool name, or `undefined` when unmapped. */
export function hostToolName(host, name) {
  const naming = HOST_NAMING[definitionFor(host).host]
  return naming[name]
}

/**
 * Compare a rendered policy against the tools a model can actually reach.
 * Returns the mismatches instead of throwing so tests and doctors can report all
 * of them at once.
 */
export function auditHostToolPolicy({ policy, liveTools } = {}) {
  const registered = new Set(liveTools ?? [])
  const offered = policy.tools.filter(
    (tool) => tool.kind === "own" && typeof tool.name === "string"
  )
  const expected = new Set(offered.map((tool) => tool.name.replace(/`/g, "")))
  return {
    missingFromHost: [...expected].filter((name) => !registered.has(name)),
    missingFromPolicy: [...registered].filter((name) => !expected.has(name)),
  }
}
