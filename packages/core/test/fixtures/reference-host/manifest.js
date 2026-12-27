export const REFERENCE_HOST_MANIFEST = {
  schemaVersion: 1,
  host: "reference-host",
  capabilities: {
    schemaVersion: 1,
    host: "reference-host",
    hostFamily: "reference",
    displayName: "Reference Host 1.x",
    versionSupport: { major: 1, minMinor: 0 },
    board: { mode: "profile", ownership: "tenure", lock: "tenure" },
    hooks: ["reference.session", "reference.interrupt", "reference.lifecycle"],
    operations: {
      cancel: {
        host: true,
        reason: "the reference adapter interrupts its durable child session",
        requirements: { anyOf: ["hook:reference.interrupt"] },
      },
      continuation: {
        host: false,
        reason: "reference children are one-shot runs",
      },
      input: {
        host: false,
        reason: "the reference host exposes no verified input delivery",
      },
      lsp: {
        host: true,
        reason: "the reference adapter can host the Core LSP engine",
        requirements: { allOf: ["activation:tools", "lsp:engine"] },
      },
      "process-tree": {
        host: false,
        reason: "the reference host has no verifiable process-tree primitive",
      },
      "secure-mutation": {
        host: false,
        reason: "the reference host has no verified secure mutation primitive",
      },
      "keyed-dispatch": {
        host: false,
        reason: "the reference adapter has no durable pre-start barrier",
      },
      "artifact-write": {
        host: true,
        reason: "the reference adapter writes profile-scoped artifacts",
        requirements: {
          allOf: ["ownership:owned", "board:durable", "board:artifacts"],
        },
      },
    },
  },
  policy: {
    host: "reference-host",
    displayName: "Reference Host 1.x",
    placement: "context",
    delegation: {
      tool: "reference_delegate",
      call: "`reference_delegate(description, prompt)`",
      concurrency: "independent reference delegations run concurrently",
    },
    delivery: "Reference lifecycle events deliver completion without polling",
    join: {
      model: "push",
      guidance: "Do NOT poll reference lanes; completion events arrive automatically.",
      synthesis: "When the reference lanes are done, synthesize their results",
    },
    continuation: "one-shot",
    childFacts: [
      "A reference child is one-shot and receives no parent history.",
      "A follow-up starts a new reference child with the previous result in its prompt.",
    ],
    scale: "Launch independent reference lanes together and batch beyond roughly eight.",
    tools: {
      status: {
        line: "`parallel_status` is the authoritative complete read; it never acknowledges an outcome.",
      },
    },
    unsupported: {
      message: "The reference adapter has no continuation or follow-up channel.",
      fork: "The reference adapter has no parent-session fork primitive.",
      research: "The reference adapter cannot prove a durable pre-start research barrier.",
      transcript: "The reference adapter has no normalized transcript surface.",
      "human-view": "The reference adapter has no human Job Board command.",
    },
  },
  availability: {
    own: ["status", "cancel", "read-artifact", "lsp"],
    native: ["delegate", "join"],
  },
  naming: {
    subagent: "reference_delegate",
    parallel_status: "parallel_status",
    cancel_task: "cancel_task",
    read_artifact: "read_artifact",
    lsp: "lsp",
    research_dispatch: "research_dispatch",
  },
  lifecycle: {
    events: ["session.start", "subagent.start", "subagent.end", "agent.settled"],
  },
  skillMapping: {
    "`task(background: true)`": "`reference_delegate`",
    websearch_search: "mcp__reference__search",
    websearch_fetch: "mcp__reference__fetch",
  },
}
