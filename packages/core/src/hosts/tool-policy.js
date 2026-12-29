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
 * loudly instead of shipping prose. Host-specific data lives in host-manifest.js.
 */

import { BASE_TOOL_IDS, DEFAULT_HOST_MANIFEST_REGISTRY, findHostManifest } from "./host-manifest.js"

export { BASE_TOOL_IDS }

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

/**
 * The capability operation each base tool depends on. `null` means the tool has
 * no host-operation backing (it is pure Board or naming data).
 */
const TOOL_OPERATIONS = Object.freeze({
  delegate: null,
  join: null,
  message: "continuation",
  fork: "continuation",
  status: null,
  cancel: "cancel",
  "read-artifact": "artifact-write",
  transcript: null,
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
export const EXTERNAL_WAIT_RULE =
  "To wait on an external process that is not a lane — a build, a CI run, a migration — use one blocking host command that exits with it (for example `gh run watch <id> --exit-status`), or move it into a lane and join that lane. Never a fixed-duration `sleep` loop."

const SHARED_TRIGGERS = Object.freeze([
  "Multiple independent research questions, or separate areas of one codebase.",
  "Independent changes whose write scopes do not conflict.",
  "Several independent candidates you will compare: options, reviews, or a test matrix.",
  "A coherent multi-step or long-running plan whose tasks benefit from fresh context, even when its phases are sequential.",
])

const SIZING_GUIDANCE =
  "Default to delegation whenever a subagent can own a coherent task end to end, including multi-step or long-running work that needs fresh context. Keep only trivial bounded actions and unresolved shared interfaces inline; sequential dependencies are handed to later lanes with predecessor evidence, not used as a reason to avoid delegation."
const SCOUTING_GUIDANCE =
  "Delegate broad exploration and research instead of reading large outputs into the parent. Give each author its whole piece, including investigation; keep scouting inline only when its result is immediately needed to choose a trivial split."
const LANE_VOLUME_GUIDANCE =
  "Do not default to zero lanes when a useful owner can be briefed; batch only tiny same-shape edits whose delegation would cost more than doing them inline."
const INLINE_GUIDANCE =
  "Work inline only when no useful owner can be briefed or warm context is decisively cheaper than delegation; never choose inline merely to avoid writing a prompt."
const BRIEF_GUIDANCE =
  "Each lane prompt states its goal, owned scope and exclusions, absolute paths, non-obvious context, acceptance and dependent checks, and expected output or report path; use handoff files rather than accumulated history."
const VERIFICATION_GUIDANCE =
  "For ad-hoc lanes, each owner validates its own scope and the coordinator validates integration. Add a read-only cross-lane verifier only when risk or a user request justifies it, not to meet a ratio; SDD task and final reviews still apply."

/** Canonical lines shared by every host that proves the tool. */
const SHARED_TOOL_LINES = Object.freeze({
  delegate:
    "`subagent` starts a lane and returns its Job Board ID immediately; completion, failure, and cancellation arrive as Job Board outcomes.",
  message:
    "`send_message` resumes an idle child or queues the next turn on the same lane; it never steers a running process.",
  fork: "`subagent_fork` starts a child with the parent's completed turns, not the in-flight turn.",
  status:
    "`parallel_status` is the authoritative complete read and `/ps` is a human view; neither acknowledges an outcome.",
  cancel:
    "`cancel_task` cancels one lane; only an authoritative terminal outcome confirms the cancellation.",
  "read-artifact":
    "`read_artifact` reads one authorized result artifact by opaque ID with byte offsets, at most 65536 bytes per call.",
  transcript:
    "`subagent_log` reads a bounded authorized transcript slice for one job (default last 12 entries; page with `beforeSeq`); failure outcomes include a short trace, and missing transcripts report unavailable rather than invent output.",
  lsp: "`lsp` is registered only when this workspace resolves a language server; when it is absent, no server exists and there is nothing to call.",
  "human-view": "`/ps` prints the human Job Board view.",
})

/** Canonical tool spelling per base tool. */
const TOOL_NAME_KEYS = Object.freeze({
  delegate: "subagent",
  join: "wait_for_jobs",
  message: "send_message",
  fork: "subagent_fork",
  status: "parallel_status",
  cancel: "cancel_task",
  "read-artifact": "read_artifact",
  transcript: "subagent_log",
  research: "research_dispatch",
  lsp: "lsp",
  "human-view": "human_view",
})

export const HOST_TOOL_HOSTS = DEFAULT_HOST_MANIFEST_REGISTRY.hosts

function manifestFor(host, registry) {
  const manifest = findHostManifest(host, { registry })
  if (!manifest) {
    throw new HostToolPolicyError(
      HOST_TOOL_POLICY_CODES.UNKNOWN_HOST,
      `Unknown host for the base-tool policy: ${JSON.stringify(host)}`,
      { host }
    )
  }
  return manifest
}

function operationStatus(capabilities, operation) {
  if (!capabilities || !operation) return undefined
  const entry = capabilities.operations?.[operation] ?? capabilities.capabilities?.[operation]
  if (!entry) return undefined
  // Accept static metadata (`host`), legacy static projections (`supported`),
  // and resolved runtime evidence (`status`). Missing evidence is not support.
  if (typeof entry.status === "string") return entry.status
  if (entry.supported === true || entry.host === true) return "supported"
  if (entry.supported === false || entry.host === false) return "unsupported"
  return undefined
}

function nativeLine(definition, id) {
  if (id === "delegate") {
    return `${definition.delegation.call} is this host's own delegation tool; OmAgents adds no wrapper.`
  }
  if (id === "join") {
    return definition.join.guidance
  }
  if (id === "message") {
    return definition.followUp
  }
  if (id === "fork") {
    return definition.forkGuidance
  }
  return undefined
}

function toolEntry(manifest, id) {
  const definition = manifest.policy
  const own = manifest.availability.own.includes(id)
  const native = manifest.availability.native.includes(id)
  if (own) {
    const override = definition.tools[id]
    const name =
      override?.name ?? `\`${manifest.naming[TOOL_NAME_KEYS[id]] ?? TOOL_NAME_KEYS[id]}\``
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
        id === "delegate"
          ? `\`${definition.delegation.tool}\``
          : id === "join"
            ? `\`${definition.join.model}\``
            : undefined,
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

/**
 * Resolve the policy for one host.
 *
 * `capabilities` (from `resolveHostCapabilities()`) and `liveTools` (the tool
 * names the adapter really registered) are optional; when supplied they are
 * enforced, so a host can never render a promise the runtime cannot keep.
 *
 * @param {object} [options]
 * @param {string} options.host Host identifier.
 * @param {string | undefined} [options.hostVersion] Host version evidence.
 * @param {object | undefined} [options.capabilities] Resolved capability evidence.
 * @param {Iterable<string> | undefined} [options.liveTools] Tools the adapter actually registered.
 * @param {object | undefined} [options.profile] Optional profile facts.
 * @param {object | undefined} [options.registry] Optional scoped host-manifest registry override.
 */
export function resolveHostToolPolicy({
  host,
  hostVersion,
  capabilities,
  liveTools,
  profile,
  registry = DEFAULT_HOST_MANIFEST_REGISTRY,
} = {}) {
  const manifest = manifestFor(host, registry)
  const definition = manifest.policy
  const tools = BASE_TOOL_IDS.map((id) => toolEntry(manifest, id))

  const capabilityHost = manifest.capabilities.host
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
    naming: manifest.naming,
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
    "## When to delegate",
    ...policy.triggers.map((trigger) => `- ${trigger}`),
    "",
    "## How to delegate",
    `1. ${SIZING_GUIDANCE}`,
    `2. Call ${policy.delegation.call} for each subtask — ${policy.delegation.concurrency}.`,
    `3. ${SCOUTING_GUIDANCE}`,
    `4. Continue independent work while lanes run. ${LANE_VOLUME_GUIDANCE}`,
    `5. ${policy.delivery}.`,
    `6. ${policy.join.synthesis}.`,
    "7. For dependent work, put the finished lane's result in the next lane's prompt.",
    "",
  ]

  const visible = policy.tools.filter((tool) => tool.kind === "own" && tool.line)
  const nativeFollowups = policy.tools.filter(
    (tool) => tool.kind === "native" && ["message", "fork"].includes(tool.id) && tool.line
  )
  const missing = policy.tools.filter((tool) => tool.kind === "unavailable" && tool.line)
  if (visible.length > 0 || nativeFollowups.length > 0) {
    lines.push(
      "## Background tools",
      ...visible.map((tool) => `- ${tool.line}`),
      ...nativeFollowups.map((tool) => `- ${tool.line}`),
      ""
    )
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
    "- Parallel writes require non-conflicting file, build, and VCS scopes.",
    `- ${policy.scale}`,
    `- ${INLINE_GUIDANCE}`,
    `- ${BRIEF_GUIDANCE}`,
    `- ${VERIFICATION_GUIDANCE}`,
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
    sentence(SIZING_GUIDANCE),
    sentence(SCOUTING_GUIDANCE),
    sentence(LANE_VOLUME_GUIDANCE),
    sentence(INLINE_GUIDANCE),
    sentence(BRIEF_GUIDANCE),
    sentence(VERIFICATION_GUIDANCE),
    sentence(policy.scale),
    sentence(`${policy.join.guidance} ${policy.delivery}`),
    ...policy.childFacts.map((fact) => sentence(fact)),
    ...policy.tools
      .filter((tool) => tool.kind === "own" && tool.line)
      .map((tool) => sentence(tool.line)),
    ...policy.tools
      .filter(
        (tool) => tool.kind === "native" && ["message", "fork"].includes(tool.id) && tool.line
      )
      .map((tool) => sentence(tool.line)),
    ...missing.map((tool) => sentence(tool.line)),
    sentence(EXTERNAL_WAIT_RULE),
    `</Parallel_Execution>`,
  ]
  return lines.join("\n")
}

/** The host spelling of a skill-visible tool name, or `undefined` when unmapped. */
export function hostToolName(host, name, { registry = DEFAULT_HOST_MANIFEST_REGISTRY } = {}) {
  return manifestFor(host, registry).naming[name]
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
