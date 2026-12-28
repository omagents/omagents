/**
 * Declarative host manifests and scoped discovery.
 *
 * A manifest is data, not an adapter branch: it combines static capability and
 * evidence metadata, base-tool ownership and naming, resident policy, lifecycle
 * events, and literal skill-tool mappings. Registries are explicit so an
 * adapter can add a host without mutating process-global Core state.
 */

export const HOST_MANIFEST_SCHEMA_VERSION = 1
export const HOST_CAPABILITY_SCHEMA_VERSION = 1

export const HOST_MANIFEST_CODES = Object.freeze({
  UNKNOWN_HOST: "ERR_HOST_MANIFEST_UNKNOWN_HOST",
  INVALID: "ERR_HOST_MANIFEST_INVALID",
  DUPLICATE_HOST: "ERR_HOST_MANIFEST_DUPLICATE_HOST",
})

export class HostManifestError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = "HostManifestError"
    this.code = code
    Object.assign(this, details)
  }
}

/** Canonical, host-neutral base tools. A host either proves one or declares why not. */
export const BASE_TOOL_IDS = Object.freeze([
  "delegate",
  "join",
  "message",
  "fork",
  "status",
  "cancel",
  "read-artifact",
  "transcript",
  "research",
  "lsp",
  "human-view",
])

export const CAPABILITY_OPERATIONS = Object.freeze([
  "cancel",
  "continuation",
  "input",
  "lsp",
  "process-tree",
  "secure-mutation",
  "keyed-dispatch",
  "artifact-write",
])

const VERSION_SUPPORT = Object.freeze({
  "opencode-v2": Object.freeze({ major: 2, minMinor: 0 }),
  codex: Object.freeze({ major: 0, minMinor: 172 }),
  dsh: Object.freeze({ major: 0, minMinor: 4, maxMinor: 4 }),
  pi: Object.freeze({ major: 1, minMinor: 10 }),
})

function operation(host, reason, requirements) {
  return Object.freeze({
    host,
    reason,
    ...(requirements === undefined ? {} : { requirements: Object.freeze(requirements) }),
  })
}

const CAPABILITY_METADATA = {
  "opencode-v2": {
    schemaVersion: HOST_CAPABILITY_SCHEMA_VERSION,
    host: "opencode-v2",
    hostFamily: "opencode",
    displayName: "OpenCode 2.x",
    versionSupport: VERSION_SUPPORT["opencode-v2"],
    board: { mode: "profile", ownership: "tenure", lock: "tenure" },
    hooks: [
      "session.hook",
      "session.interrupt",
      "session.context",
      "tool.transform",
      "command.transform",
      "event.subscribe",
    ],
    operations: {
      cancel: operation(true, "OpenCode interrupts the native child session", {
        anyOf: ["hook:session.interrupt"],
      }),
      continuation: operation(true, "OpenCode keeps native session follow-up rounds", {
        allOf: ["hook:session.followup"],
      }),
      input: operation(false, "OpenCode exposes no verified steer/input surface for a job"),
      lsp: operation(true, "OpenCode can host the Core LSP engine on its tool surface", {
        allOf: ["activation:tools", "lsp:engine"],
      }),
      "process-tree": operation(
        false,
        "OpenCode owns child lifecycle without a verifiable whole-tree primitive"
      ),
      "secure-mutation": operation(
        true,
        "OpenCode can host the Core secure mutation adapter on a POSIX root",
        { allOf: ["trust:trusted", "os:secure-mutation"] }
      ),
      "keyed-dispatch": operation(
        false,
        "generic keyed launch is unsupported; trusted research dispatch uses its own lease"
      ),
      "artifact-write": operation(true, "profile-owned artifact writes", {
        allOf: ["ownership:owned", "board:durable", "board:artifacts"],
      }),
    },
  },
  dsh: {
    schemaVersion: HOST_CAPABILITY_SCHEMA_VERSION,
    host: "dsh",
    hostFamily: "dsh",
    displayName: "DeepSeek Harness 0.4.x",
    versionSupport: VERSION_SUPPORT.dsh,
    board: { mode: "profile", ownership: "tenure", lock: "tenure" },
    hooks: [
      "subagents.interrupt",
      "subagents.resolveName",
      "systemPrompt.section",
      "systemPrompt.context",
      "skills.registerProvider",
    ],
    operations: {
      cancel: operation(true, "DSH interrupts the durable child session", {
        anyOf: ["hook:subagents.interrupt"],
      }),
      continuation: operation(true, "DSH keeps native continuable subagent sessions", {
        anyOf: ["hook:subagents.send-message"],
      }),
      input: operation(true, "DSH delivers messages to running native children", {
        anyOf: ["hook:subagents.send-message"],
      }),
      lsp: operation(true, "DSH can host the Core LSP engine as a native tool", {
        allOf: ["activation:tools", "lsp:engine"],
      }),
      "process-tree": operation(false, "DSH owns child lifecycle without a verifiable tree"),
      "secure-mutation": operation(
        true,
        "DSH can host the Core secure mutation adapter on a POSIX root",
        { allOf: ["trust:trusted", "os:secure-mutation"] }
      ),
      "keyed-dispatch": operation(
        false,
        "generic keyed launch is unsupported; trusted research dispatch uses its own lease"
      ),
      "artifact-write": operation(true, "profile-owned artifact writes", {
        allOf: ["ownership:owned", "board:durable", "board:artifacts"],
      }),
    },
  },
  pi: {
    schemaVersion: HOST_CAPABILITY_SCHEMA_VERSION,
    host: "pi",
    hostFamily: "pi",
    displayName: "Pi 1.x",
    versionSupport: VERSION_SUPPORT.pi,
    board: { mode: "profile", ownership: "tenure", lock: "legacy-and-tenure" },
    hooks: [
      "resources_discover",
      "session_start",
      "session_before_tree",
      "session_tree",
      "session_before_fork",
      "session_before_switch",
      "session_compact",
      "context",
      "tool_call",
      "before_agent_start",
      "turn_start",
      "turn_end",
      "message_end",
      "input",
      "user_bash",
      "agent_start",
      "agent_end",
      "agent_settled",
      "session_shutdown",
    ],
    operations: {
      cancel: operation(true, "the per-job supervisor owns the child process group", {
        anyOf: ["os:process-group", "os:process-direct"],
      }),
      continuation: operation(
        true,
        "Pi resumes child sessions through separate persisted attempts",
        {
          allOf: ["activation:tools", "board:durable"],
        }
      ),
      input: operation(false, "Pi queues follow-ups rather than delivering mid-process input"),
      lsp: operation(true, "Pi can host the Core LSP engine as a native tool", {
        allOf: ["activation:tools", "lsp:engine"],
      }),
      "process-tree": operation(true, "the supervisor is a process group leader", {
        allOf: ["os:process-group"],
      }),
      "secure-mutation": operation(
        true,
        "Pi can host the Core secure mutation adapter on a POSIX root",
        { allOf: ["trust:trusted", "os:secure-mutation"] }
      ),
      "keyed-dispatch": operation(true, "Pi durably admits a preallocated host attempt", {
        allOf: ["ownership:owned", "board:durable", "board:writable"],
      }),
      "artifact-write": operation(true, "profile-owned artifact writes", {
        allOf: ["ownership:owned", "board:durable", "board:artifacts"],
      }),
    },
  },
  codex: {
    schemaVersion: HOST_CAPABILITY_SCHEMA_VERSION,
    host: "codex",
    hostFamily: "codex",
    displayName: "Codex CLI",
    versionSupport: VERSION_SUPPORT.codex,
    board: { mode: "none", ownership: "none", lock: "host" },
    hooks: ["session.start", "multi-agent"],
    operations: {
      cancel: operation(false, "Codex has no Core Job Board or OmAgents cancellation tool"),
      continuation: operation(true, "Codex keeps native resume/follow-up agents", {
        allOf: ["hook:session.followup"],
      }),
      input: operation(true, "Codex keeps native agent input delivery", {
        allOf: ["hook:session.input"],
      }),
      lsp: operation(true, "Codex can host the Core LSP engine behind a stdio MCP server", {
        allOf: ["activation:tools", "lsp:engine"],
      }),
      "process-tree": operation(false, "Codex owns child lifecycle without a verifiable tree"),
      "secure-mutation": operation(false, "Codex has no verified secure mutation primitive"),
      "keyed-dispatch": operation(false, "Codex has no Core Job Board"),
      "artifact-write": operation(false, "Codex has no profile-scoped artifact store"),
    },
  },
}

// Preserve the original capability-inventory order while policy hosts keep
// their own established order (including the OpenCode V1 capability alias).
export const DEFAULT_HOST_CAPABILITY_HOSTS = Object.freeze(Object.keys(CAPABILITY_METADATA))

const POLICY_DEFINITIONS = {
  "opencode-v1": {
    host: "opencode-v1",
    capabilityHost: "opencode-v2",
    followUp:
      "Continue completed native child sessions with their native follow-up form; there is no verified running steer channel.",
    forkGuidance: "No separately proven parent-session fork primitive.",
    displayName: "OpenCode 1.x",
    placement: "system",
    delegation: {
      tool: "task",
      call: "task(subagent_type, description, prompt, background: true)",
      concurrency:
        "multiple calls in one response run in parallel, and every background task keeps running while you work",
    },
    delivery:
      "Background task completions are automatically injected into your context via the Background Job Board — do NOT poll",
    join: {
      model: "push",
      guidance: "Do NOT poll running tasks. The plugin notifies you when they complete.",
      synthesis: "When all background tasks are done, synthesize their results",
    },
    continuation: "native",
    childFacts: [
      "OpenCode keeps native child sessions, and follow-up rounds stay native.",
      "There is no verified steer or input surface for a running job, so a follow-up starts a new child with the previous result in its prompt.",
    ],
    scale:
      "Launch all useful, ready independent lanes together, up to roughly 5-8; batch larger sets rather than treating that range as a target.",
    tools: {},
    unsupported: {
      research:
        "`research_dispatch` is registered only as an explicit `unsupported` capability: this host cannot prove the durable pre-start barrier.",
      fork: "OpenCode has no separately proven parent-session fork primitive.",
      transcript:
        "OpenCode keeps native child sessions that you can open directly, so there is no `subagent_log` tool.",
    },
  },
  "opencode-v2": {
    host: "opencode-v2",
    displayName: "OpenCode 2.x",
    followUp:
      "Continue completed native child sessions with their native follow-up form; there is no verified running steer channel.",
    forkGuidance: "No separately proven parent-session fork primitive.",
    placement: "system",
    delegation: {
      tool: "subagent",
      call: "subagent(agent, description, prompt)",
      concurrency:
        "multiple calls in one response run in parallel; every subagent runs in the background",
    },
    delivery:
      "Background task completions are automatically delivered to you and tracked on the Background Job Board — do NOT poll",
    join: {
      model: "push",
      guidance: "Do NOT poll running tasks. Completion notifications arrive automatically.",
      synthesis: "When all background tasks are done, synthesize their results",
    },
    continuation: "native",
    childFacts: [
      "OpenCode keeps native child sessions, and follow-up rounds stay native.",
      "There is no verified steer or input surface for a running job, so a follow-up starts a new child with the previous result in its prompt.",
    ],
    scale:
      "Launch all useful, ready independent lanes together, up to roughly 5-8; batch larger sets rather than treating that range as a target.",
    tools: {},
    unsupported: {
      research:
        "`research_dispatch` is registered only as an explicit `unsupported` capability: this host cannot prove the durable pre-start barrier.",
      fork: "OpenCode has no separately proven parent-session fork primitive.",
      transcript:
        "OpenCode keeps native child sessions that you can open directly, so there is no `subagent_log` tool.",
    },
  },
  codex: {
    host: "codex",
    displayName: "Codex",
    followUp:
      "Use native multi-agent follow-up (`send_input`/`resume_agent` on V1, `followup_task` on V2).",
    forkGuidance: "No separately proven parent-session fork primitive.",
    placement: "skill-only",
    placementReason:
      "Codex exposes no OmAgents system or context channel; guidance renders into skill text",
    delegation: {
      tool: "spawn_agent",
      call: 'spawn_agent with `fork_context: false` (V1) or `fork_turns: "none"` (V2)',
      concurrency: "Independent `spawn_agent` calls execute asynchronously",
    },
    delivery: "Codex delivers native subagent completion results to your mailbox.",
    join: {
      model: "native",
      guidance: "Continue useful work while they run; Codex reports native completion.",
      synthesis: "When the lanes you need are done, synthesize their results",
    },
    continuation: "native",
    childFacts: [
      "Codex keeps native multi-agent sessions: `send_input`, `resume_agent`, and `close_agent` on V1, `followup_task` and `list_agents` on V2.",
    ],
    scale:
      "Start only useful, ready independent lanes; roughly eight is a batching threshold, not a target.",
    tools: {
      lsp: {
        name: "mcp__lsp__lsp",
        line: "`mcp__lsp__lsp` is available only with an explicit one-connection-one-session attestation; without it the tool fails closed.",
      },
    },
    unsupported: {
      fork: "Codex has no separately proven parent-session fork primitive.",
      status: "Codex has no OmAgents Job Board, so there is no `parallel_status`.",
      cancel:
        "Codex has no OmAgents Job Board, so there is no `cancel_task`; close lanes with native `close_agent`.",
      "read-artifact":
        "Codex has no OmAgents artifact scope, so there is no `read_artifact`; read files directly.",
      research:
        "Trusted research registration is not available on Codex; use the rendered deep-research skill with native subagents.",
      join: "Codex reports native completion; there is no explicit join tool.",
      transcript: "Codex keeps native multi-agent output, so there is no `subagent_log` tool.",
      "human-view": "Codex has no `/ps` view.",
    },
  },
  dsh: {
    host: "dsh",
    displayName: "DeepSeek Harness 0.4.x",
    placement: "system",
    delegation: {
      tool: "subagent",
      call: "native DSH `subagent(description, prompt)`",
      concurrency: "start native DSH subagent delegations concurrently and continue useful work",
    },
    delivery:
      "Do not poll running jobs. Native lifecycle delivery reports completion; use `parallel_status` only when you need a read-only status snapshot.",
    join: {
      model: "native-lifecycle",
      guidance: "DSH delivers native subagent settlement; there is no explicit join tool.",
      synthesis: "Acknowledge pending outcomes shown by the Job Board before your final response",
    },
    continuation: "native",
    followUp:
      "Use native `send_message` to continue a child with new instructions; it wakes an idle child or delivers at the running child's next step.",
    forkGuidance:
      "Use native `subagent_fork` when the parent's history through the last completed step is useful; use `subagent` for a fresh self-contained brief.",
    childFacts: [
      "DSH keeps continuable local subagent sessions: `send_message` wakes an idle child or delivers input at the running child's next step.",
      "`subagent_fork` inherits the parent's conversation through the last completed step; `subagent` starts a fresh, self-contained brief.",
      "DSH 0.4 has no `cwd` argument: a child starts in the caller's workspace directory, so name absolute paths inside the prompt.",
    ],
    scale:
      "Start only useful, ready independent delegations together; roughly eight is a batching threshold, not a target.",
    tools: {
      "human-view": {
        name: "`/ps`",
        line: "`/ps` prints the human Job Board view.",
      },
    },
    unsupported: {
      research:
        "`research_dispatch` is registered only as an explicit `unsupported` capability: this host cannot prove the durable pre-start barrier.",
      transcript: "DSH keeps native subagent sessions, so there is no `subagent_log` tool.",
    },
  },
  pi: {
    host: "pi",
    displayName: "Pi 1.x",
    placement: "system",
    delegation: {
      tool: "subagent",
      call: "`subagent`",
      concurrency:
        "multiple `subagent` calls in one message run concurrently, each as a real persisted-attempt (`pi --mode json -p`) child process",
    },
    delivery:
      "Completion, failure, and cancellation arrive as Job Board outcomes, never as inline output",
    join: {
      model: "wait_for_jobs",
      guidance:
        "Continue useful work and join only at a dependency or synthesis barrier. In TUI, ending the turn for wake-on-idle is sufficient; otherwise call `wait_for_jobs` for all required lane IDs. If it times out, inspect `parallel_status` before waiting again or cancelling. An aborted wait stops only the wait; never `sleep` to poll.",
      synthesis:
        "At the barrier, pass all required lane IDs; do not join after every dispatch or turn",
    },
    continuation: "native",
    childFacts: [
      "A child keeps skills, MCP, PATH, and Python, but gets no parent history. It inherits the caller's model and thinking level and has no per-lane model selection.",
      "Each attempt is a separate terminal `pi --mode json -p` process. `send_message` resumes an idle lane with its persisted context or queues a follow-up after the active attempt; it never steers an in-flight process.",
      "`subagent_fork` inherits only completed parent turns. Resumed attempts inherit the lane's original cwd, and a child role registers no Board tools, so it never launches nested lanes.",
    ],
    scale:
      "Launch all useful, ready independent lanes together; roughly eight is a batching threshold, not a target.",
    tools: {
      message: {
        name: "`send_message`",
        line: "`send_message` resumes an idle child or queues the next turn on the same lane; it never steers a running process.",
      },
      fork: {
        name: "`subagent_fork`",
        line: "`subagent_fork` starts a child with the parent's completed turns, not the in-flight turn.",
      },
      join: {
        name: "`wait_for_jobs`",
        line: "`wait_for_jobs` joins lanes with live partial status; aborting stops only the wait.",
      },
      "read-artifact": {
        name: "`read_artifact`",
        line: "`read_artifact` reads one authorized result artifact by opaque ID with byte offsets, at most 65536 bytes per call.",
      },
      research: {
        name: "`research_create_run`",
        line: "Registered deep research runs through `research_create_run`, `research_seal_run`, `research_dispatch`, and `research_status`; lanes dispatched that way keep their exact run identity and lease.",
      },
      "human-view": {
        name: "`/ps`",
        line: "`/ps` prints the human Job Board view.",
      },
    },
    unsupported: {},
  },
}

const OWN_TOOLS = {
  "opencode-v1": ["status", "cancel", "read-artifact", "lsp", "human-view"],
  "opencode-v2": ["status", "cancel", "read-artifact", "lsp", "human-view"],
  codex: ["lsp"],
  dsh: ["status", "cancel", "read-artifact", "lsp", "human-view"],
  pi: [
    "delegate",
    "join",
    "message",
    "fork",
    "status",
    "cancel",
    "read-artifact",
    "transcript",
    "research",
    "lsp",
    "human-view",
  ],
}

const NATIVE_TOOLS = {
  "opencode-v1": ["delegate", "join", "message"],
  "opencode-v2": ["delegate", "join", "message"],
  codex: ["delegate", "join", "message"],
  dsh: ["delegate", "join", "message", "fork"],
  pi: [],
}

const NAMING = {
  "opencode-v1": {
    human_view: "/ps",
    subagent: "task",
    parallel_status: "parallel_status",
    cancel_task: "cancel_task",
    read_artifact: "read_artifact",
    lsp: "lsp",
    research_dispatch: "research_dispatch",
  },
  "opencode-v2": {
    human_view: "/ps",
    subagent: "subagent",
    parallel_status: "parallel_status",
    cancel_task: "cancel_task",
    read_artifact: "read_artifact",
    lsp: "lsp",
    research_dispatch: "research_dispatch",
  },
  codex: {
    subagent: "spawn_agent",
    lsp: "mcp__lsp__lsp",
  },
  dsh: {
    human_view: "/ps",
    subagent: "subagent",
    parallel_status: "parallel_status",
    cancel_task: "cancel_task",
    read_artifact: "read_artifact",
    lsp: "lsp",
    research_dispatch: "research_dispatch",
  },
  pi: {
    human_view: "/ps",
    subagent: "subagent",
    subagent_fork: "subagent_fork",
    send_message: "send_message",
    parallel_status: "parallel_status",
    cancel_task: "cancel_task",
    read_artifact: "read_artifact",
    subagent_log: "subagent_log",
    wait_for_jobs: "wait_for_jobs",
    lsp: "lsp",
    research_create_run: "research_create_run",
    research_seal_run: "research_seal_run",
    research_dispatch: "research_dispatch",
    research_status: "research_status",
  },
}

const SKILL_MAPPINGS = {
  "opencode-v1": {},
  "opencode-v2": {
    "`task(background: true)`": "`subagent`",
    "task(background=true,": 'subagent(agent="general",',
    "Multiple `task` calls": "Multiple `subagent` calls",
    "- Background subagents are auto-enabled by the plugin.":
      "- OpenCode V2 subagents always run in the background.",
    websearch_search: "tools.websearch.search",
    websearch_fetch: "tools.websearch.fetch",
    websearch_web_search_exa: "tools.websearch.web_search_exa",
    websearch_web_fetch_exa: "tools.websearch.web_fetch_exa",
    keenable_search_web_pages: "tools.keenable.search_web_pages",
    keenable_fetch_page_content: "tools.keenable.fetch_page_content",
    "youdotcom_you-search": "tools.youdotcom.you-search",
    "youdotcom_you-extract": "tools.youdotcom.you-extract",
    codegraph_codegraph_explore: "tools.codegraph.codegraph_explore",
    github_list_issues: "tools.github.list_issues",
    github_issue_read: "tools.github.issue_read",
    github_search_issues: "tools.github.search_issues",
    github_issue_write: "tools.github.issue_write",
    github_add_issue_comment: "tools.github.add_issue_comment",
    github_create_pull_request: "tools.github.create_pull_request",
    github_pull_request_read: "tools.github.pull_request_read",
    github_update_pull_request: "tools.github.update_pull_request",
    github_update_pull_request_branch: "tools.github.update_pull_request_branch",
    github_pull_request_review_write: "tools.github.pull_request_review_write",
    github_add_comment_to_pending_review: "tools.github.add_comment_to_pending_review",
    github_merge_pull_request: "tools.github.merge_pull_request",
    github_add_reply_to_pull_request_comment: "tools.github.add_reply_to_pull_request_comment",
    github_search_code: "tools.github.search_code",
    github_search_pull_requests: "tools.github.search_pull_requests",
    github_list_releases: "tools.github.list_releases",
  },
  codex: {
    "# OpenCode Deep Research": "# Codex Deep Research",
    "native to OpenCode's subagent and MCP infrastructure":
      "native to Codex subagents and MCP infrastructure",
    "- OpenCode's built-in web search, GitHub, and codegraph tools (or MCP equivalents)":
      "- Codex-native subagents plus web search, GitHub, and codegraph tools (or MCP equivalents)",
    "`task(background: true)`": POLICY_DEFINITIONS.codex.delegation.call,
    websearch_search: "mcp__websearch__search",
    websearch_fetch: "mcp__websearch__fetch",
    websearch_web_search_exa: "web_search",
    webfetch: "web_fetch",
    keenable_search_web_pages: "mcp__keenable__search_web_pages",
    keenable_fetch_page_content: "mcp__keenable__fetch_page_content",
    "youdotcom_you-search": "mcp__youdotcom__you-search",
    "youdotcom_you-extract": "mcp__youdotcom__you-extract",
    codegraph_codegraph_explore: "mcp__codegraph__codegraph_explore",
    "`lsp`": `\`${NAMING.codex.lsp}\``,
    github_list_issues: "mcp__github__list_issues",
    github_issue_read: "mcp__github__issue_read",
    github_search_issues: "mcp__github__search_issues",
    github_issue_write: "mcp__github__issue_write",
    github_add_issue_comment: "mcp__github__add_issue_comment",
    github_create_pull_request: "mcp__github__create_pull_request",
    github_pull_request_read: "mcp__github__pull_request_read",
    github_update_pull_request: "mcp__github__update_pull_request",
    github_update_pull_request_branch: "mcp__github__update_pull_request_branch",
    github_pull_request_review_write: "mcp__github__pull_request_review_write",
    github_add_comment_to_pending_review: "mcp__github__add_comment_to_pending_review",
    github_merge_pull_request: "mcp__github__merge_pull_request",
    github_add_reply_to_pull_request_comment: "mcp__github__add_reply_to_pull_request_comment",
    github_search_code: "mcp__github__search_code",
    github_search_pull_requests: "mcp__github__search_pull_requests",
    github_list_releases: "mcp__github__list_releases",
  },
  dsh: {
    websearch_search: "mcp__websearch__search",
    websearch_fetch: "mcp__websearch__fetch",
    websearch_web_search_exa: "web_search",
    websearch_web_fetch_exa: "web_fetch",
    webfetch: "web_fetch",
    keenable_search_web_pages: "mcp__keenable__search_web_pages",
    keenable_fetch_page_content: "mcp__keenable__fetch_page_content",
    "youdotcom_you-search": "mcp__youdotcom__you-search",
    "youdotcom_you-extract": "mcp__youdotcom__you-extract",
    codegraph_codegraph_explore: "mcp__codegraph__codegraph_explore",
    "`load_skill`": "`skill`",
    github_list_issues: "mcp__github__list_issues",
    github_issue_read: "mcp__github__issue_read",
    github_search_issues: "mcp__github__search_issues",
    github_issue_write: "mcp__github__issue_write",
    github_add_issue_comment: "mcp__github__add_issue_comment",
    github_create_pull_request: "mcp__github__create_pull_request",
    github_pull_request_read: "mcp__github__pull_request_read",
    github_update_pull_request: "mcp__github__update_pull_request",
    github_update_pull_request_branch: "mcp__github__update_pull_request_branch",
    github_pull_request_review_write: "mcp__github__pull_request_review_write",
    github_add_comment_to_pending_review: "mcp__github__add_comment_to_pending_review",
    github_merge_pull_request: "mcp__github__merge_pull_request",
    github_add_reply_to_pull_request_comment: "mcp__github__add_reply_to_pull_request_comment",
    github_search_code: "mcp__github__search_code",
    github_search_pull_requests: "mcp__github__search_pull_requests",
    github_list_releases: "mcp__github__list_releases",
  },
  pi: {
    websearch_search: "mcp__websearch__search",
    websearch_fetch: "mcp__websearch__fetch",
    websearch_web_search_exa: "mcp__websearch__web_search_exa",
    websearch_web_fetch_exa: "mcp__websearch__web_fetch_exa",
    webfetch: "mcp__websearch__web_fetch_exa",
    keenable_search_web_pages: "mcp__keenable__search_web_pages",
    keenable_fetch_page_content: "mcp__keenable__fetch_page_content",
    "youdotcom_you-search": "mcp__youdotcom__you-search",
    "youdotcom_you-extract": "mcp__youdotcom__you-extract",
    codegraph_codegraph_explore: "mcp__codegraph__codegraph_explore",
    github_list_issues: "mcp__github__list_issues",
    github_issue_read: "mcp__github__issue_read",
    github_search_issues: "mcp__github__search_issues",
    github_issue_write: "mcp__github__issue_write",
    github_add_issue_comment: "mcp__github__add_issue_comment",
    github_create_pull_request: "mcp__github__create_pull_request",
    github_pull_request_read: "mcp__github__pull_request_read",
    github_update_pull_request: "mcp__github__update_pull_request",
    github_update_pull_request_branch: "mcp__github__update_pull_request_branch",
    github_pull_request_review_write: "mcp__github__pull_request_review_write",
    github_add_comment_to_pending_review: "mcp__github__add_comment_to_pending_review",
    github_merge_pull_request: "mcp__github__merge_pull_request",
    github_add_reply_to_pull_request_comment: "mcp__github__add_reply_to_pull_request_comment",
    github_search_code: "mcp__github__search_code",
    github_search_pull_requests: "mcp__github__search_pull_requests",
    github_list_releases: "mcp__github__list_releases",
  },
}

const LIFECYCLE_EVENTS = {
  "opencode-v1": [
    "session.created",
    "session.idle",
    "session.status",
    "session.execution.succeeded",
    "session.execution.failed",
    "session.execution.interrupted",
    "session.deleted",
  ],
  "opencode-v2": [
    "experimental.idle",
    "session.idle",
    "session.status",
    "session.execution.succeeded",
    "session.execution.failed",
    "session.execution.interrupted",
    "session.deleted",
    "session.compaction.completed",
    "session.compaction.ended",
    "session.compaction.failed",
    "session.revert",
    "session.revert.staged",
    "session.revert.cleared",
    "session.revert.committed",
    "session.forked",
  ],
  codex: ["SessionStart"],
  dsh: ["tools/result", "subagent/start", "subagent/end", "session/event", "agent/turn-stopping"],
  pi: [
    "resources_discover",
    "session_start",
    "before_agent_start",
    "tool_call",
    "agent_start",
    "agent_settled",
    "session_shutdown",
  ],
}

export const HOST_MANIFESTS = Object.freeze(
  Object.keys(POLICY_DEFINITIONS).map((host) => ({
    schemaVersion: HOST_MANIFEST_SCHEMA_VERSION,
    host,
    capabilities: CAPABILITY_METADATA[POLICY_DEFINITIONS[host].capabilityHost ?? host],
    policy: POLICY_DEFINITIONS[host],
    availability: {
      own: OWN_TOOLS[host],
      native: NATIVE_TOOLS[host],
    },
    naming: NAMING[host],
    lifecycle: { events: LIFECYCLE_EVENTS[host] },
    skillMapping: SKILL_MAPPINGS[host],
  }))
)

const EVIDENCE_SCOPES = new Set([
  "hook",
  "activation",
  "lsp",
  "os",
  "trust",
  "ownership",
  "board",
  "barrier",
  "authorization",
])

function invalid(host, message) {
  throw new HostManifestError(
    HOST_MANIFEST_CODES.INVALID,
    `Invalid host manifest ${host}: ${message}`,
    {
      host,
    }
  )
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function assertStringMap(value, host, field) {
  if (!isRecord(value)) invalid(host, `${field} must be an object`)
  for (const [key, mapped] of Object.entries(value)) {
    if (typeof mapped !== "string" || mapped.length === 0) {
      invalid(host, `${field}.${key} must be a non-empty string`)
    }
  }
}

function validateRequirements(requirements, host, operationId) {
  if (!isRecord(requirements)) {
    invalid(host, `supported operation ${operationId} requires runtime evidence`)
  }
  const groups = ["allOf", "anyOf"].filter((key) => requirements[key] !== undefined)
  if (groups.length === 0) {
    invalid(host, `supported operation ${operationId} requires allOf or anyOf evidence`)
  }
  for (const group of groups) {
    const descriptors = requirements[group]
    if (!Array.isArray(descriptors) || descriptors.length === 0) {
      invalid(host, `${operationId}.${group} must be a non-empty array`)
    }
    for (const descriptor of descriptors) {
      if (typeof descriptor !== "string") {
        invalid(host, `${operationId}.${group} contains a non-string descriptor`)
      }
      const separator = descriptor.indexOf(":")
      const scope = descriptor.slice(0, separator)
      const key = descriptor.slice(separator + 1)
      if (!EVIDENCE_SCOPES.has(scope) || !/^[a-z0-9.-]+$/.test(key)) {
        invalid(host, `${operationId} has an unknown evidence descriptor`)
      }
    }
  }
}

function deepFreeze(value) {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child)
    if (!Object.isFrozen(value)) Object.freeze(value)
  }
  return value
}

function validateManifest(manifest) {
  const host = typeof manifest?.host === "string" ? manifest.host : "<unknown>"
  if (!isRecord(manifest) || manifest.schemaVersion !== HOST_MANIFEST_SCHEMA_VERSION) {
    invalid(host, `schemaVersion must be ${HOST_MANIFEST_SCHEMA_VERSION}`)
  }
  if (typeof manifest.host !== "string" || !/^[a-z0-9-]+$/.test(manifest.host)) {
    invalid(host, "host must be a bounded lowercase identifier")
  }
  if (!isRecord(manifest.policy) || manifest.policy.host !== manifest.host) {
    invalid(host, "policy.host must match the manifest host")
  }
  if (!isRecord(manifest.capabilities)) invalid(host, "capabilities must be an object")
  const capabilities = manifest.capabilities
  if (
    capabilities.schemaVersion !== HOST_CAPABILITY_SCHEMA_VERSION ||
    typeof capabilities.host !== "string" ||
    typeof capabilities.hostFamily !== "string" ||
    typeof capabilities.displayName !== "string"
  ) {
    invalid(host, "capability identity is incomplete")
  }
  if (
    manifest.policy.capabilityHost !== undefined &&
    manifest.policy.capabilityHost !== capabilities.host
  ) {
    invalid(host, "policy.capabilityHost must match capabilities.host")
  }
  if (!isRecord(capabilities.operations)) invalid(host, "capabilities.operations must be an object")
  for (const operationId of CAPABILITY_OPERATIONS) {
    const entry = capabilities.operations[operationId]
    if (!isRecord(entry) || typeof entry.host !== "boolean" || typeof entry.reason !== "string") {
      invalid(host, `capability operation ${operationId} is incomplete`)
    }
    if (entry.host) validateRequirements(entry.requirements, host, operationId)
  }
  for (const operationId of Object.keys(capabilities.operations)) {
    if (!CAPABILITY_OPERATIONS.includes(operationId))
      invalid(host, `unknown operation ${operationId}`)
  }

  if (!isRecord(manifest.availability)) invalid(host, "availability must be an object")
  const own = manifest.availability.own
  const native = manifest.availability.native
  if (!Array.isArray(own) || !Array.isArray(native)) {
    invalid(host, "availability own/native must be arrays")
  }
  const claimed = new Set()
  for (const id of [...own, ...native]) {
    if (!BASE_TOOL_IDS.includes(id)) invalid(host, `unknown base tool ${id}`)
    if (claimed.has(id)) invalid(host, `base tool ${id} has conflicting ownership`)
    claimed.add(id)
  }
  if (!isRecord(manifest.policy.unsupported)) invalid(host, "policy.unsupported must be an object")
  for (const id of BASE_TOOL_IDS) {
    if (!claimed.has(id) && typeof manifest.policy.unsupported[id] !== "string") {
      invalid(host, `unavailable base tool ${id} must state a reason`)
    }
  }
  assertStringMap(manifest.naming, host, "naming")
  assertStringMap(manifest.skillMapping, host, "skillMapping")
  if (
    !isRecord(manifest.lifecycle) ||
    !Array.isArray(manifest.lifecycle.events) ||
    manifest.lifecycle.events.length === 0 ||
    manifest.lifecycle.events.some((event) => typeof event !== "string" || event.length === 0)
  ) {
    invalid(host, "lifecycle.events must be a non-empty string array")
  }
  return deepFreeze(manifest)
}

/** Build an isolated registry. Duplicate hosts and incomplete manifests fail closed. */
export function createHostManifestRegistry(manifests) {
  if (!Array.isArray(manifests)) {
    throw new HostManifestError(
      HOST_MANIFEST_CODES.INVALID,
      "createHostManifestRegistry requires a manifest array"
    )
  }
  const byHost = new Map()
  const normalized = []
  for (const candidate of manifests) {
    const manifest = validateManifest(candidate)
    if (byHost.has(manifest.host)) {
      throw new HostManifestError(
        HOST_MANIFEST_CODES.DUPLICATE_HOST,
        `Duplicate host manifest: ${manifest.host}`,
        { host: manifest.host }
      )
    }
    byHost.set(manifest.host, manifest)
    normalized.push(manifest)
  }
  const frozen = Object.freeze(normalized)
  return Object.freeze({
    schemaVersion: HOST_MANIFEST_SCHEMA_VERSION,
    manifests: frozen,
    hosts: Object.freeze(frozen.map((manifest) => manifest.host)),
    capabilityHosts: Object.freeze([
      ...new Set(frozen.map((manifest) => manifest.capabilities.host)),
    ]),
    get(host) {
      return byHost.get(host)
    },
    has(host) {
      return byHost.has(host)
    },
  })
}

export const DEFAULT_HOST_MANIFEST_REGISTRY = createHostManifestRegistry(HOST_MANIFESTS)

export function listHostManifests({ registry = DEFAULT_HOST_MANIFEST_REGISTRY } = {}) {
  return registry.manifests
}

export function findHostManifest(host, { registry = DEFAULT_HOST_MANIFEST_REGISTRY } = {}) {
  return typeof host === "string" ? registry.get(host) : undefined
}

export function getHostManifest(host, options = {}) {
  const manifest = findHostManifest(host, options)
  if (!manifest) {
    throw new HostManifestError(
      HOST_MANIFEST_CODES.UNKNOWN_HOST,
      `Unknown host manifest: ${JSON.stringify(host)}`,
      { host }
    )
  }
  return manifest
}
