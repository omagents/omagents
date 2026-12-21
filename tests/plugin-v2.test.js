import { after, test } from "node:test"
import assert from "node:assert"
import { createHash } from "node:crypto"
import fs from "fs"
import os from "os"
import path from "path"
import { importModule } from "./import-module.js"
import { pathToFileURL } from "node:url"
import {
  JobBoard,
  JsonJobStore,
  SKILL_ROUTING_POLICY,
  USING_SUPERPOWERS_DESCRIPTION,
} from "@omagents/core"
import { createDurableV2Controller } from "../packages/opencode/src/durable-v2/controller.js"
import { hashRequestMessage } from "../packages/opencode/src/durable-v2/request-proof.js"

let freshModuleId = 0
function importFreshModule(filePath) {
  freshModuleId += 1
  return import(`${pathToFileURL(filePath).href}?omagents-v2-test=${freshModuleId}`)
}

const ROOT = path.resolve(import.meta.dirname, "..")
const SKILLS_DIR = path.join(ROOT, "packages", "core", "skills")
const PLUGINS_DIR = path.join(ROOT, "packages", "opencode", "src")
const BOOTSTRAP = "<OmAgents_Skill_Routing>"
const CAPABILITY_PREFERENCE_RULE =
  "When a capability skill names a tool for the requested file type or operation, prefer that tool over an ad-hoc library script. Explicit user tool choices and documented project pipelines remain valid; otherwise, before falling back, verify that the installed capability cannot perform the operation and state the concrete reason."
// Complete dae4d4f lazy override body, including Core's documentation-path note.
const BASE_LAZY_OVERRIDE_BODY_SHA256 =
  "9a53bfddbc10ba0215dfcd84aa587c1f89699633d29f2051378f34988a33a898"
const BRAINSTORMING_DESCRIPTION =
  "Use when requirements are ambiguous or a new feature or design needs exploration before implementation. Not for clear, bounded edits, turning an approved design into an implementation plan (writing-plans), or executing an existing plan."
const SEARCH_PROXY_ENTRY = path.join(
  ROOT,
  "packages",
  "core",
  "mcp-servers",
  "search-proxy",
  "index.mjs"
)

const SEARCH_ENV_KEYS = [
  "OMAGENTS_SEARCH_PROVIDER",
  "EXA_API_KEY",
  "KEENABLE_API_KEY",
  "YDC_API_KEY",
]
const ORIGINAL_SEARCH_ENV = new Map(SEARCH_ENV_KEYS.map((key) => [key, process.env[key]]))
process.env.OMAGENTS_SEARCH_PROVIDER = "auto"
delete process.env.EXA_API_KEY
delete process.env.KEENABLE_API_KEY
delete process.env.YDC_API_KEY
after(() => {
  for (const [key, value] of ORIGINAL_SEARCH_ENV) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

function setSearchEnv(t, values) {
  const previous = new Map(SEARCH_ENV_KEYS.map((key) => [key, process.env[key]]))
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

/**
 * Minimal fake of the V2 plugin context (@opencode/plugin promise API).
 * Captures every registration so tests can assert what setup() did.
 * OmAgents owns the compact bootstrap; upstream Superpowers setup is not run.
 */
function makeFakeV2Context(t, options = {}) {
  const storageDirectory =
    options.storageDirectory ?? fs.mkdtempSync(path.join(os.tmpdir(), "omagents-v2-test-"))
  if (!options.storageDirectory) {
    t.after(() => fs.rmSync(storageDirectory, { recursive: true, force: true }))
  }
  const captured = {
    skills: [],
    mcps: {},
    tools: new Map(),
    commands: [],
    toolHooks: {},
    sessionHooks: {},
    shellHooks: {},
    pythonProvisions: 0,
  }

  const ctx = {
    omagents: {
      jobStorePath: path.join(storageDirectory, "omagents", "job-board.json"),
      tuiStatePath: path.join(storageDirectory, "omagents", "tui-state.json"),
      ensureBaseEnvironment: async () => {
        captured.pythonProvisions += 1
        return { status: "reused" }
      },
    },
    skill: {
      transform: async (cb) =>
        cb({
          add: (s) => {
            if (options.rejectSkill === s.id) throw new Error(`host rejected ${s.id}`)
            captured.skills.push(s)
          },
          get: () => undefined,
          list: () => [],
        }),
    },
    mcp: {
      transform: async (cb) => {
        if (options.mcpTransformFails) throw new Error("MCP transform unavailable")
        return cb({
          get: (name) => captured.mcps[name],
          set: (name, cfg) => {
            captured.mcps[name] = cfg
          },
        })
      },
    },
    tool: {
      transform: async (cb) =>
        cb({
          add: (t) => captured.tools.set(t.name, t),
          namespace: () => {},
        }),
      hook: async (name, cb) => {
        ;(captured.toolHooks[name] ||= []).push(cb)
      },
    },
    session: {
      hook: async (name, cb) => {
        ;(captured.sessionHooks[name] ||= []).push(cb)
      },
      get: options.getSession ?? (async ({ sessionID }) => ({ id: sessionID })),
      prompt: async () => {},
      interrupt: async () => {},
    },
    shell: {
      hook: async (name, cb) => {
        ;(captured.shellHooks[name] ||= []).push(cb)
      },
    },
    command: {
      list: async () => [],
      transform: async (cb) => cb({ add: (c) => captured.commands.push(c) }),
    },
    event: {
      // Never yields; no active handles so the test process can exit
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          await new Promise(() => {})
        },
      }),
    },
  }

  return { ctx, captured }
}

/**
 * Dispatch every listener registered for a session hook in registration
 * order, the way OpenCode actually composes a request. Tests that only called
 * the last listener missed the real composition (Superpowers bootstrap, then
 * OmAgents/parallel engine hooks).
 */
async function runSessionHook(captured, name, event) {
  for (const hook of captured.sessionHooks[name] || []) {
    await hook(event)
  }
}

test("V2 setup returns quietly for a V1-shaped context", async (t) => {
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  await assert.doesNotReject(() => mod.default.setup(null))
  await assert.doesNotReject(() => mod.default.setup({}))
  await assert.doesNotReject(() => mod.default.setup({ session: {} }))
})

test("V2 setup uses the injected Python provisioner", async (t) => {
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const cleanup = await mod.default.setup(ctx)
  try {
    assert.equal(captured.pythonProvisions, 1)
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("V2 setup registers every bundled skill once through Core with flattened Superpowers docs", async (t) => {
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const cleanup = await mod.default.setup(ctx)
  try {
    const expected = fs
      .readdirSync(SKILLS_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !e.name.startsWith("_"))
      .filter((e) => fs.existsSync(path.join(SKILLS_DIR, e.name, "SKILL.md")))
      .map((e) => e.name)
    assert.equal(expected.length, 16, "repo should bundle exactly 16 skills")
    const expectedTotal = expected.length + 15
    const registered = new Set(captured.skills.map((s) => s.id))
    assert.equal(
      captured.skills.length,
      expectedTotal,
      "Core is the single registration path for all skills"
    )
    assert.equal(
      registered.size,
      expectedTotal,
      "Superpowers and Core must not register duplicate skills"
    )
    for (const id of expected) {
      assert.ok(registered.has(id), `skill "${id}" should be registered`)
    }
    for (const id of ["brainstorming", "writing-plans"]) {
      assert.ok(registered.has(id), `Superpowers skill "${id}" should be Core-rendered`)
    }

    // Registered entries carry the V2 Skill.Info fields
    const deepResearch = captured.skills.find((s) => s.id === "deep-research")
    assert.ok(deepResearch.name, "skill has a name")
    assert.ok(deepResearch.description, "skill has a description")
    assert.ok(deepResearch.path.endsWith(path.join("deep-research", "SKILL.md")))
    assert.ok(deepResearch.content.length > 0, "skill has body content")
    assert.ok(!deepResearch.content.startsWith("---"), "frontmatter is stripped from content")

    const brainstorming = captured.skills.find((s) => s.id === "brainstorming")
    const writingPlans = captured.skills.find((s) => s.id === "writing-plans")
    assert.equal(brainstorming.name, "brainstorming")
    assert.equal(brainstorming.description, BRAINSTORMING_DESCRIPTION)
    assert.match(brainstorming.content, /docs\/specs\//)
    assert.match(writingPlans.content, /docs\/plans\//)
    assert.doesNotMatch(brainstorming.content, /docs\/superpowers\//)
    assert.doesNotMatch(writingPlans.content, /docs\/superpowers\//)
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("V2 natively registers the concise guided using-superpowers override", async (t) => {
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const cleanup = await mod.default.setup(ctx)
  try {
    const controller = captured.skills.find((skill) => skill.id === "using-superpowers")
    assert.ok(controller, "using-superpowers remains natively registered")
    assert.equal(controller.description, USING_SUPERPOWERS_DESCRIPTION)
    assert.equal(
      createHash("sha256").update(controller.content, "utf8").digest("hex"),
      BASE_LAZY_OVERRIDE_BODY_SHA256,
      "the complete lazy override matches the fixed BASE body"
    )
    assert.ok(
      !controller.content.includes(CAPABILITY_PREFERENCE_RULE),
      "the separately preserved lazy override remains unchanged"
    )
    assert.ok(
      controller.path.endsWith(path.join("skill-overrides", "using-superpowers", "SKILL.md"))
    )
    assert.doesNotMatch(controller.content, /1%|might apply|## Red Flags|## Platform Adaptation/i)
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("V2 setup registers built-in MCP servers in V2 shape", async (t) => {
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const cleanup = await mod.default.setup(ctx)
  try {
    for (const name of ["agentmemory", "codegraph", "context7", "websearch"]) {
      assert.ok(captured.mcps[name], `MCP "${name}" should be registered`)
    }
    // Conditional code-search server: github when GITHUB_TOKEN, else grep_app
    if (process.env.GITHUB_TOKEN) {
      assert.ok(captured.mcps.github, "github should be registered when GITHUB_TOKEN is set")
      assert.ok(!captured.mcps.grep_app)
    } else {
      assert.ok(captured.mcps.grep_app, "grep_app should be registered without GITHUB_TOKEN")
      assert.ok(!captured.mcps.github)
    }
    assert.strictEqual(captured.mcps.context7.type, "local", "context7 should register as local")
    assert.deepStrictEqual(captured.mcps.websearch, {
      type: "local",
      command: ["node", SEARCH_PROXY_ENTRY],
      timeout: { startup: 180_000 },
    })
    for (const [name, cfg] of Object.entries(captured.mcps)) {
      assert.ok(!("enabled" in cfg), `MCP "${name}" must not carry the V1 'enabled' field`)
      assert.ok(!("protocol" in cfg), `MCP "${name}" must keep automatic protocol negotiation`)
      assert.ok(cfg.type === "local" || cfg.type === "remote", `MCP "${name}" has a valid type`)
      if (cfg.type === "local") {
        assert.ok(
          cfg.timeout?.startup >= 60_000,
          `local MCP "${name}" should carry a generous startup timeout (cold npx cache)`
        )
      }
    }
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("V2 setup forwards automatic You.com credentials to the local proxy", async (t) => {
  setSearchEnv(t, {
    OMAGENTS_SEARCH_PROVIDER: "auto",
    EXA_API_KEY: "example-v2-auto-exa-key",
    KEENABLE_API_KEY: "example-v2-auto-keenable-key",
    YDC_API_KEY: "example-v2-auto-youcom-key",
  })
  const mod = await importFreshModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const cleanup = await mod.default.setup(ctx)
  try {
    assert.deepStrictEqual(captured.mcps.websearch, {
      type: "local",
      command: ["node", SEARCH_PROXY_ENTRY],
      environment: {
        EXA_API_KEY: "example-v2-auto-exa-key",
        KEENABLE_API_KEY: "example-v2-auto-keenable-key",
        YDC_API_KEY: "example-v2-auto-youcom-key",
      },
      timeout: { startup: 180_000 },
    })
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("V2 setup registers keyed direct You.com without the proxy", async (t) => {
  setSearchEnv(t, {
    OMAGENTS_SEARCH_PROVIDER: "youcom",
    EXA_API_KEY: "example-unused-exa-key",
    KEENABLE_API_KEY: "example-unused-keenable-key",
    YDC_API_KEY: "example-v2-direct-youcom-key",
  })
  const mod = await importFreshModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const cleanup = await mod.default.setup(ctx)
  try {
    assert.deepStrictEqual(captured.mcps.youdotcom, {
      type: "remote",
      url: "https://api.you.com/mcp",
      oauth: false,
      headers: { Authorization: "Bearer example-v2-direct-youcom-key" },
    })
    assert.strictEqual(captured.mcps.websearch, undefined)
    assert.strictEqual(captured.mcps.keenable, undefined)
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("V2 setup registers keyless direct You.com without authentication", async (t) => {
  setSearchEnv(t, { OMAGENTS_SEARCH_PROVIDER: "youcom", YDC_API_KEY: "" })
  const mod = await importFreshModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const cleanup = await mod.default.setup(ctx)
  try {
    assert.deepStrictEqual(captured.mcps.youdotcom, {
      type: "remote",
      url: "https://api.you.com/mcp/free",
      oauth: false,
    })
    assert.strictEqual(captured.mcps.websearch, undefined)
    assert.strictEqual(captured.mcps.keenable, undefined)
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("V2 setup does not override a user-configured youdotcom", async (t) => {
  setSearchEnv(t, { OMAGENTS_SEARCH_PROVIDER: "youcom", YDC_API_KEY: "example-unused-youcom-key" })
  const mod = await importFreshModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const custom = { type: "remote", url: "https://example.com/custom-youcom", oauth: false }
  captured.mcps.youdotcom = custom
  const cleanup = await mod.default.setup(ctx)
  try {
    assert.deepStrictEqual(captured.mcps.youdotcom, custom)
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("V2 setup does not override user-configured MCP servers", async (t) => {
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const customWebsearch = {
    type: "remote",
    url: "https://example.com/custom-websearch",
    oauth: false,
  }
  captured.mcps.context7 = { type: "remote", url: "https://example.com/custom" }
  captured.mcps.websearch = customWebsearch
  const cleanup = await mod.default.setup(ctx)
  try {
    assert.strictEqual(captured.mcps.context7.url, "https://example.com/custom")
    assert.deepStrictEqual(captured.mcps.websearch, customWebsearch)
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("V2 setup registers parallel_status/cancel_task tools and /ps command", async (t) => {
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const cleanup = await mod.default.setup(ctx)
  try {
    assert.ok(captured.tools.has("parallel_status"), "parallel_status registered")
    assert.ok(captured.tools.has("cancel_task"), "cancel_task registered")
    assert.ok(captured.tools.has("research_dispatch"), "research_dispatch registered")
    const research = await captured.tools
      .get("research_dispatch")
      .execute({ run_id: "run-1", dispatch_id: "dispatch-1" }, {})
    const unsupported = JSON.parse(research.content)
    assert.equal(unsupported.status, "unsupported")
    assert.equal(unsupported.host, "opencode")
    assert.equal(unsupported.code, "ERR_RESEARCH_NATIVE_ENTRY_UNSUPPORTED")
    const ps = captured.tools.get("parallel_status")
    const result = await ps.execute({}, { sessionID: "ses_parent_tools" })
    assert.ok(typeof result.content === "string", "tool returns { content }")
    assert.ok(JSON.parse(result.content).total >= 0)
    assert.ok(
      captured.commands.some((c) => c.name === "ps"),
      "/ps command registered"
    )
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("V2 parallel_status exposes no cross-session selector and never widens the Board scope", async (t) => {
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const cleanup = await mod.default.setup(ctx)
  try {
    const status = captured.tools.get("parallel_status")
    assert.ok(status, "parallel_status registered")
    // The scope comes only from the real tool context. A model-facing session
    // selector would imply a widening capability the adapter never grants, and
    // its description must not promise jobs outside the calling session.
    assert.equal("session_id" in (status.input?.properties ?? {}), false)
    assert.equal("sessionID" in (status.input?.properties ?? {}), false)
    assert.doesNotMatch(status.description, /all jobs|all tracked/i)

    const before = captured.toolHooks["execute.before"]?.[0]
    const after = captured.toolHooks["execute.after"]?.[0]
    async function start(parent, child, description) {
      await before({
        tool: "subagent",
        sessionID: parent,
        id: `call-${child}`,
        input: { agent: "explore", description, prompt: description },
      })
      await after({
        tool: "subagent",
        sessionID: parent,
        id: `call-${child}`,
        status: "completed",
        result: {
          output: { sessionID: child, status: "running" },
          metadata: { sessionID: child, status: "running" },
        },
      })
    }
    await start("ses_parent_scope_a", "ses_child_scope_a", "scope a job")
    await start("ses_parent_scope_b", "ses_child_scope_b", "scope b job")

    const scoped = JSON.parse(
      (
        await status.execute(
          { session_id: "ses_parent_scope_b" },
          { sessionID: "ses_parent_scope_a" }
        )
      ).content
    )
    assert.deepStrictEqual(
      scoped.tasks.map((job) => job.description),
      ["scope a job"],
      "an extra model argument cannot read another parent's jobs"
    )
    for (const job of scoped.tasks) {
      assert.equal("hostTaskId" in job, false)
      assert.equal("launch" in job, false)
      assert.equal("reaping" in job, false)
      assert.equal("revision" in job, false)
    }
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("V2 parallel engine tracks a background subagent end to end", async (t) => {
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const cleanup = await mod.default.setup(ctx)
  try {
    const before = captured.toolHooks["execute.before"]?.[0]
    const after = captured.toolHooks["execute.after"]?.[0]
    assert.ok(before && after, "tool hooks registered")

    // OpenCode 2.3+ subagents are always background and have no background argument.
    await before({
      tool: "subagent",
      sessionID: "ses_parent_t1",
      id: "call_bg",
      input: { agent: "explore", description: "bg job", prompt: "do it" },
    })
    await after({
      tool: "subagent",
      sessionID: "ses_parent_t1",
      id: "call_bg",
      status: "completed",
      result: {
        output: { sessionID: "ses_child_t1", status: "running", output: "working..." },
        content: "The subagent is working in the background (sessionID: ses_child_t1).",
        metadata: { sessionID: "ses_child_t1", status: "running" },
      },
    })

    const statusTool = captured.tools.get("parallel_status")
    const tracked = JSON.parse(
      (await statusTool.execute({}, { sessionID: "ses_parent_t1" })).content
    )
    const job = tracked.tasks.find((t) => t.description === "bg job")
    assert.ok(job, "background subagent is tracked on the job board")
    assert.strictEqual(job.executionState, "running")
    assert.strictEqual(job.agent, "explore")

    // Completion arrives as a synthetic <subagent ...> user message; every
    // context listener (guided bootstrap first, then the parallel engine)
    // scans it and updates the job
    const event = {
      sessionID: "ses_parent_t1",
      system: [],
      messages: [
        { role: "user", content: [{ type: "text", text: "launch something" }] },
        {
          role: "user",
          content: [
            {
              type: "text",
              text: '<subagent sessionID="ses_child_t1" state="completed" description="bg job">\nAll done.\n</subagent>',
            },
          ],
        },
      ],
    }
    await runSessionHook(captured, "context", event)

    const done = JSON.parse((await statusTool.execute({}, { sessionID: "ses_parent_t1" })).content)
    const doneJob = done.tasks.find((t) => t.description === "bg job")
    assert.strictEqual(doneJob.executionState, "completed")
    assert.strictEqual(doneJob.resultPreview, "All done.")

    // System prompt injected
    assert.ok(
      event.system.some(
        (p) =>
          p.type === "text" &&
          p.text.includes("<Parallel_Execution>") &&
          p.text.includes("subagent(")
      ),
      "V2 parallel system prompt references the subagent tool"
    )
    assert.ok(
      event.system.every(
        (p) => !p.text?.includes("<Parallel_Execution>") || !p.text.includes("background: true")
      ),
      "V2 parallel system prompt must not require the removed background argument"
    )
    // Job board injected into the last user message as its own owned part
    const lastUser = event.messages.at(-1)
    assert.ok(
      lastUser.content.some(
        (p) =>
          p.type === "text" &&
          p.text.startsWith("### Background Job Board") &&
          p.text.includes("SENTINEL: omagents-job-board-v1")
      ),
      "job board injected as an owned Board part into the last user message"
    )
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("V2 context hooks compose an owned Board part ahead of the bootstrap in registration order", async (t) => {
  const SENTINEL = "SENTINEL: omagents-job-board-v1"
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const cleanup = await mod.default.setup(ctx)
  try {
    assert.equal(
      captured.sessionHooks["context"].length,
      2,
      "only the guided bootstrap and parallel engine register context hooks"
    )
    assert.equal(
      captured.sessionHooks["experimental.idle"]?.length,
      1,
      "the parallel engine registers the normal parent pre-idle boundary"
    )
    assert.equal(
      captured.sessionHooks.fork?.length,
      1,
      "the parallel engine registers the released fork session hook"
    )

    // Seed one active job so the owned Board part carries content to inject.
    const launch = captured.toolHooks["execute.before"]?.[0]
    const settle = captured.toolHooks["execute.after"]?.[0]
    assert.ok(launch && settle, "tool hooks registered")
    await launch({
      tool: "subagent",
      sessionID: "ses_compose_parent",
      id: "call_compose_seed",
      input: { agent: "explore", description: "compose seed", prompt: "do work" },
    })
    await settle({
      tool: "subagent",
      sessionID: "ses_compose_parent",
      id: "call_compose_seed",
      status: "completed",
      result: {
        output: { sessionID: "ses_compose_child", status: "running", output: "working..." },
        content: "The subagent is working in the background (sessionID: ses_compose_child).",
        metadata: { sessionID: "ses_compose_child", status: "running" },
      },
    })

    const event = {
      sessionID: "ses_compose_parent",
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "original request" }] }],
    }
    await runSessionHook(captured, "context", event)

    const content = event.messages[0].content
    assert.ok(content[0].text.startsWith("### Background Job Board"))
    assert.ok(content[1].text.startsWith(BOOTSTRAP))
    assert.ok(content[1].text.includes(SKILL_ROUTING_POLICY))
    assert.equal(content[1].text.split(CAPABILITY_PREFERENCE_RULE).length - 1, 1)
    assert.match(content[1].text, /Tool Mapping for OpenCode/)
    assert.match(content[1].text, /native `skill` tool/)
    assert.doesNotMatch(content[1].text, /1%|might apply|BEFORE any response|EXTREMELY/i)
    assert.equal(content[2].text, "original request")
    assert.equal(content.filter((part) => part.text?.includes(SENTINEL)).length, 1)

    // Running the same hooks again keeps the structure: one Board, one
    // bootstrap, and the original request text unchanged.
    await runSessionHook(captured, "context", event)
    const again = event.messages[0].content
    assert.equal(again.filter((part) => part.text?.includes(SENTINEL)).length, 1, "one Board part")
    assert.equal(
      again.filter((part) => part.text?.startsWith(BOOTSTRAP)).length,
      1,
      "one bootstrap part"
    )
    assert.equal(
      again
        .map((part) => part.text || "")
        .join("\n")
        .split(CAPABILITY_PREFERENCE_RULE).length - 1,
      1,
      "replay does not duplicate the capability-preference rule"
    )
    assert.ok(
      again.some((part) => part.text === "original request"),
      "original text unchanged"
    )
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("V2 shell hook prepends venv and skill script dirs to PATH", async (t) => {
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const cleanup = await mod.default.setup(ctx)
  try {
    const hook = captured.shellHooks["create.before"]?.[0]
    assert.ok(hook, "shell create.before hook registered")
    const event = { env: { PATH: "/usr/bin:/bin" } }
    await hook(event)
    const parts = event.env.PATH.split(path.delimiter)
    const venvBin = path.join(
      ".venvs",
      "omagents",
      process.platform === "win32" ? "Scripts" : "bin"
    )
    assert.ok(
      parts.some((p) => p.endsWith(venvBin)),
      "venv bin on PATH"
    )
    assert.ok(
      parts.some((p) => p.endsWith(path.join("skills", "_shared", "scripts"))),
      "shared skill scripts on PATH"
    )
    // Idempotent: a second invocation must not duplicate entries
    await hook(event)
    const again = event.env.PATH.split(path.delimiter)
    assert.strictEqual(
      again.filter((p) => p.endsWith(venvBin)).length,
      1,
      "venv bin appears exactly once"
    )
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("V2 compaction hooks keep the bootstrap, add the state note once, and never add a Board", async (t) => {
  const SENTINEL = "SENTINEL: omagents-job-board-v1"
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const cleanup = await mod.default.setup(ctx)
  try {
    assert.equal(
      captured.sessionHooks["compaction"]?.length,
      3,
      "guided bootstrap, state note, and the request-manifest observer"
    )
    // The guided bootstrap and state note compose in registration order. The
    // compaction payload carries both `system` and `messages` like a context request.
    const event = {
      sessionID: "ses_compaction",
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "keep going" }] }],
    }
    await runSessionHook(captured, "compaction", event)

    const content = event.messages[0].content
    const bootstrap = content.find((part) => part.text?.startsWith(BOOTSTRAP))
    assert.ok(bootstrap, "guided bootstrap present")
    assert.ok(bootstrap.text.includes(SKILL_ROUTING_POLICY))
    assert.doesNotMatch(bootstrap.text, /1%|might apply|BEFORE any response|EXTREMELY/i)
    assert.strictEqual(
      event.system.filter((p) => p.text?.includes("OmAgents State Preservation")).length,
      1,
      "state note appended exactly once"
    )
    const compactionText = [
      ...event.messages.flatMap((message) => message.content || []),
      ...event.system,
    ]
      .filter((part) => part?.type === "text")
      .map((part) => part.text)
      .join("\n")
    assert.ok(!compactionText.includes(SENTINEL), "compaction must not inject a Board")

    // Idempotent under repeated dispatch: still one bootstrap, one note, no Board.
    await runSessionHook(captured, "compaction", event)
    assert.strictEqual(
      event.system.filter((p) => p.text?.includes("OmAgents State Preservation")).length,
      1,
      "state note is not duplicated"
    )
    assert.strictEqual(
      event.messages[0].content.filter((p) => p.text?.startsWith(BOOTSTRAP)).length,
      1,
      "bootstrap is not duplicated"
    )
    const repeatedText = [
      ...event.messages.flatMap((message) => message.content || []),
      ...event.system,
    ]
      .filter((part) => part?.type === "text")
      .map((part) => part.text)
      .join("\n")
    assert.ok(!repeatedText.includes(SENTINEL), "still no Board after repeated dispatch")
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("V2 generate hook keeps bootstrap parity without a Board", async (t) => {
  const SENTINEL = "SENTINEL: omagents-job-board-v1"
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const cleanup = await mod.default.setup(ctx)
  try {
    assert.equal(
      captured.sessionHooks["generate"]?.length,
      2,
      "one guided generate hook and the request-manifest observer"
    )
    const event = {
      sessionID: "ses_generate",
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "generate something" }] }],
    }
    await runSessionHook(captured, "generate", event)

    const content = event.messages[0].content
    assert.ok(content[0].text.startsWith(BOOTSTRAP), "bootstrap injected at the front")
    assert.ok(content[0].text.includes(SKILL_ROUTING_POLICY))
    assert.doesNotMatch(content[0].text, /1%|might apply|BEFORE any response|EXTREMELY/i)
    assert.ok(
      content.some((part) => part.text === "generate something"),
      "original text retained"
    )
    const generateText = [...content, ...event.system]
      .filter((part) => part?.type === "text")
      .map((part) => part.text)
      .join("\n")
    assert.ok(!generateText.includes(SENTINEL), "generate must not inject a Board")

    // Bootstrap parity under repeated dispatch: same single front bootstrap.
    await runSessionHook(captured, "generate", event)
    assert.strictEqual(
      event.messages[0].content.filter((part) => part.text?.startsWith(BOOTSTRAP)).length,
      1,
      "a single bootstrap on repeated dispatch"
    )
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("V2 guided bootstrap stays out of child sessions on every request shape", async (t) => {
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  ctx.session.get = async ({ sessionID }) => ({ id: sessionID, parentID: "ses_parent" })
  const cleanup = await mod.default.setup(ctx)
  try {
    for (const requestKind of ["context", "compaction", "generate"]) {
      const event = {
        sessionID: `ses_child_${requestKind}`,
        system: [],
        messages: [{ role: "user", content: [{ type: "text", text: "child task" }] }],
      }
      await runSessionHook(captured, requestKind, event)
      const text = event.messages
        .flatMap((message) => message.content || [])
        .map((part) => part.text || "")
        .join("\n")
      assert.ok(!text.includes(BOOTSTRAP), `${requestKind} must not restart the controller`)
      assert.ok(!text.includes(SKILL_ROUTING_POLICY))
      assert.ok(!text.includes(CAPABILITY_PREFERENCE_RULE))
      assert.equal(text.split("child task").length - 1, 1)
    }
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

// ─── Self-repo dedup guard ─────────────────────────────────────────────────
//
// Inside the OmAgents source repo, the repo's own .opencode/plugins/*.js are
// auto-discovered as project plugins in addition to a globally-installed
// @omagents/omagents. The installed copy must yield so only the local
// checkout activates.

/** Copy OpenCode and Core into separate fake installed workspace packages. */
function makeInstalledCopy(t, { includeSuperpowers = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-installed-"))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const nodeModules = path.join(tmp, "node_modules")
  const pkgDir = path.join(nodeModules, "@omagents", "omagents")
  const moduleDir = path.join(pkgDir, "src")
  const coreDir = path.join(nodeModules, "@omagents", "core")
  fs.mkdirSync(moduleDir, { recursive: true })
  for (const f of fs.readdirSync(PLUGINS_DIR).filter((file) => file.endsWith(".js"))) {
    fs.copyFileSync(path.join(PLUGINS_DIR, f), path.join(moduleDir, f))
  }
  fs.cpSync(path.join(PLUGINS_DIR, "durable-v2"), path.join(moduleDir, "durable-v2"), {
    recursive: true,
  })
  const coreSource = path.join(ROOT, "packages", "core")
  fs.cpSync(coreSource, coreDir, {
    recursive: true,
    filter: (source) => {
      const relative = path.relative(coreSource, source)
      return relative !== "node_modules" && !relative.startsWith(`node_modules${path.sep}`)
    },
  })

  // A minimal installed dependency is sufficient for these adapter tests; the
  // real pinned Superpowers implementation is exercised by the local suite.
  if (includeSuperpowers) {
    const superpowersDir = path.join(nodeModules, "superpowers")
    fs.mkdirSync(superpowersDir, { recursive: true })
    fs.writeFileSync(
      path.join(superpowersDir, "package.json"),
      JSON.stringify({ name: "superpowers", type: "module", main: "index.js" })
    )
    fs.writeFileSync(
      path.join(superpowersDir, "index.js"),
      "export default { server: async () => ({}), setup: async () => {} }\n"
    )
    const brainstormingDir = path.join(superpowersDir, "skills", "brainstorming")
    fs.mkdirSync(brainstormingDir, { recursive: true })
    fs.writeFileSync(
      path.join(brainstormingDir, "SKILL.md"),
      "---\nname: brainstorming\ndescription: Test skill\n---\n"
    )
  }
  return path.join(moduleDir, "index.js")
}

/** Create a fake OmAgents source checkout (package.json + project plugins). */
function makeSourceRepo(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-srcrepo-"))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  fs.mkdirSync(path.join(tmp, ".opencode", "plugins"), { recursive: true })
  fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ name: "@omagents/omagents" }))
  fs.writeFileSync(path.join(tmp, ".opencode", "plugins", "index.js"), "// local checkout\n")
  return tmp
}

test("installed package yields to the local checkout inside the source repo (V2)", async (t) => {
  const entry = makeInstalledCopy(t)
  const srcRepo = makeSourceRepo(t)
  const mod = await importModule(entry)
  const { ctx, captured } = makeFakeV2Context(t)
  ctx.location = { directory: srcRepo, project: { directory: srcRepo } }
  await mod.default.setup(ctx)
  assert.strictEqual(captured.skills.length, 0, "no skills registered when yielding")
  assert.strictEqual(Object.keys(captured.mcps).length, 0, "no MCPs registered when yielding")
  assert.strictEqual(
    Object.keys(captured.sessionHooks).length,
    0,
    "no session hooks registered when yielding"
  )
})

test("installed package also yields from a subdirectory of the source repo (V2)", async (t) => {
  const entry = makeInstalledCopy(t)
  const srcRepo = makeSourceRepo(t)
  const subdir = path.join(srcRepo, "packages", "core", "skills", "deep-research")
  fs.mkdirSync(subdir, { recursive: true })
  const mod = await importModule(entry)
  const { ctx, captured } = makeFakeV2Context(t)
  ctx.location = { directory: subdir }
  await mod.default.setup(ctx)
  assert.strictEqual(Object.keys(captured.mcps).length, 0, "no MCPs registered when yielding")
})

test("installed package runs normally in any other project (V2)", async (t) => {
  const entry = makeInstalledCopy(t)
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-other-"))
  t.after(() => fs.rmSync(other, { recursive: true, force: true }))
  const mod = await importModule(entry)
  const { ctx, captured } = makeFakeV2Context(t)
  ctx.location = { directory: other, project: { directory: other } }
  const cleanup = await mod.default.setup(ctx)
  try {
    assert.ok(Object.keys(captured.mcps).length > 0, "MCPs registered in a normal project")
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("installed OpenCode loads its own skills and warns cleanly without Superpowers", async (t) => {
  const entry = makeInstalledCopy(t, { includeSuperpowers: false })
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-no-superpowers-"))
  t.after(() => fs.rmSync(other, { recursive: true, force: true }))
  const previousDebug = process.env.OMAGENTS_DEBUG
  const previousWarn = console.warn
  const warnings = []
  process.env.OMAGENTS_DEBUG = "1"
  console.warn = (...args) => warnings.push(args.join(" "))
  t.after(() => {
    if (previousDebug === undefined) delete process.env.OMAGENTS_DEBUG
    else process.env.OMAGENTS_DEBUG = previousDebug
    console.warn = previousWarn
  })

  const mod = await importModule(entry)
  const { ctx, captured } = makeFakeV2Context(t)
  ctx.location = { directory: other, project: { directory: other } }
  const cleanup = await mod.default.setup(ctx)
  try {
    assert.ok(captured.skills.some((skill) => skill.id === "deep-research"))
    assert.ok(!captured.skills.some((skill) => skill.id === "brainstorming"))
    assert.ok(Object.keys(captured.mcps).length > 0, "OmAgents MCP registration still runs")
    assert.ok(
      warnings.some((warning) => warning.includes("superpowers not available, skipping")),
      `missing dependency warning should be observable: ${warnings.join("\n")}`
    )
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("installed package yields to the local checkout inside the source repo (V1)", async (t) => {
  const entry = makeInstalledCopy(t)
  const srcRepo = makeSourceRepo(t)
  const mod = await importModule(entry)
  const hooks = await mod.default.server({ directory: srcRepo })
  assert.deepStrictEqual(hooks, {}, "V1 returns empty hooks when yielding")
})

test("local checkout never yields inside the source repo (V2)", async (t) => {
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  ctx.location = { directory: ROOT, project: { directory: ROOT } }
  const cleanup = await mod.default.setup(ctx)
  try {
    assert.ok(Object.keys(captured.mcps).length > 0, "local checkout stays active in its own repo")
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("websearch registration keeps automatic protocol negotiation", async (t) => {
  // The Search Proxy negotiates the MCP protocol revision itself during
  // initialize — it echoes any requested revision it supports and otherwise
  // answers with the legacy baseline — so no registration pins a `protocol`
  // field. Every server is treated uniformly, and hosts that probe the
  // newest revision settle on it in one round. Negotiation behavior itself
  // is pinned in packages/core/test/search-proxy-stdio.test.js.
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const cleanup = await mod.default.setup(ctx)
  try {
    assert.ok(
      !("protocol" in captured.mcps.websearch),
      "websearch must not pin a protocol revision"
    )
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

// Inactive candidate composition only: this root deliberately does not call
// setupV2(), setupParallelV2(), or any production wiring. The fake host captures
// final request IDs/hashes after every registered hook, using a real file-backed
// Core Board for delivery state.
async function makeCandidateHookComposition(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-v2-candidate-hooks-"))
  const filePath = path.join(directory, "job-board.json")
  const parentSessionId = "candidate-hook-parent"
  fs.writeFileSync(
    filePath,
    `${JSON.stringify(
      {
        version: 1,
        revision: 1,
        jobs: [
          {
            id: "job-1",
            host: "host-a",
            hostTaskId: "host-task-1",
            parentSessionId,
            childName: "child-1",
            alias: "exp-1",
            agent: "explore",
            description: "candidate hook composition",
            executionState: "running",
            launchedAt: 1,
            updatedAt: 1,
            revision: 1,
          },
        ],
      },
      null,
      2
    )}\n`,
    "utf8"
  )
  const store = new JsonJobStore({ filePath, clock: () => 10 })
  const board = await JobBoard.open({
    store,
    clock: () => 10,
    idGenerator: () => "unused-job-id",
  })
  const syntheticCalls = []
  const host = {
    hostVersion: "fake-composition-host",
    capabilities: {
      successfulPrimaryHash: "opencode-request-message-sha256-v1",
      typedCapacityErrors: true,
    },
    getModelRef: () => "model-a",
    getCompactionEpoch: () => "epoch-a",
    synthetic: async (input) => {
      syntheticCalls.push(structuredClone(input))
      return { messageId: "candidate-message" }
    },
  }
  const controller = createDurableV2Controller({
    board,
    host,
    storageDurable: true,
    idGenerator: () => "1".padStart(36, "0"),
  })
  t.after(async () => {
    await controller.dispose()
    await board.close().catch(() => {})
    fs.rmSync(directory, { recursive: true, force: true })
  })

  await controller.activate(parentSessionId)
  const event = board.listSemanticEvents(parentSessionId)[0]
  const segment = event.segments[0]
  const attempt = segment.attempts[0]
  const text = syntheticCalls[0].text
  assert.strictEqual(
    await controller.handleInboxDelivered({
      type: "session.inbox.delivered",
      sessionID: parentSessionId,
      message: {
        id: attempt.messageId,
        role: "user",
        parts: [{ type: "text", text }],
      },
    }),
    true
  )
  const candidateMessage = {
    id: attempt.messageId,
    role: "user",
    parts: [{ type: "text", text }],
  }
  const hooks = []

  return {
    board,
    eventId: event.eventId,
    parentSessionId,
    candidateMessage,
    useObserver() {
      hooks.push((request) =>
        controller.observeContext({
          parentSessionId,
          requestKind: "primary",
          messages: request.messages,
        })
      )
    },
    use(hook) {
      hooks.push(hook)
    },
    async finish() {
      const request = {
        messages: [
          {
            id: "ordinary-primary",
            role: "user",
            parts: [{ type: "text", text: "ordinary primary request" }],
          },
          candidateMessage,
        ],
      }
      for (const hook of hooks) await hook(request)

      // Fake final host capture: only the final post-hook messages participate.
      const finalMessages = request.messages
      const acknowledged = await controller.handleExperimentalIdle({
        type: "experimental.idle",
        sessionID: parentSessionId,
        lastSuccessfulPrimary: {
          hashAlgorithm: "opencode-request-message-sha256-v1",
          messageIDs: finalMessages.map((message) => message.id),
          messageHashes: Object.fromEntries(
            finalMessages.map((message) => [message.id, hashRequestMessage(message)])
          ),
        },
      })
      return { acknowledged, finalMessages }
    },
  }
}

test("fake candidate composition acknowledges only the exact final post-hook request", async (t) => {
  const current = await makeCandidateHookComposition(t)
  current.useObserver()
  current.use((request) => {
    // Stored-only metadata is not model-visible and does not change final proof.
    request.messages[1].metadata = { rewrittenByLaterHook: true }
  })
  const { acknowledged } = await current.finish()
  assert.deepStrictEqual(acknowledged, [`${current.eventId}/0`])
  assert.strictEqual(
    current.board.listSemanticEvents(current.parentSessionId)[0].state,
    "acknowledged"
  )
})

test("fake candidate composition fails closed for earlier and later model-visible rewrites", async (t) => {
  const cases = [
    [
      "earlier segment rewrite",
      (current) => {
        current.use((request) => {
          request.messages[1].parts[0].text += "\nearlier hook"
        })
        current.useObserver()
      },
    ],
    [
      "later deletion",
      (current) => {
        current.useObserver()
        current.use((request) => request.messages.splice(1, 1))
      },
    ],
    [
      "later same-ID rewrite",
      (current) => {
        current.useObserver()
        current.use((request) => {
          request.messages[1].parts[0].text += "\nlater hook"
        })
      },
    ],
    [
      "later model-visible part addition",
      (current) => {
        current.useObserver()
        current.use((request) => {
          request.messages[1].parts.push({ type: "text", text: "added later" })
        })
      },
    ],
    [
      "later model-visible reorder",
      (current) => {
        current.useObserver()
        current.use((request) => {
          request.messages[1].parts.push({ type: "text", text: "added then reordered" })
          request.messages[1].parts.reverse()
        })
      },
    ],
  ]

  for (const [name, register] of cases) {
    const current = await makeCandidateHookComposition(t)
    register(current)
    const before = structuredClone(current.board.snapshot())
    const { acknowledged } = await current.finish()
    assert.deepStrictEqual(acknowledged, [], name)
    assert.deepStrictEqual(current.board.snapshot(), before, name)
    assert.strictEqual(
      current.board.listSemanticEvents(current.parentSessionId)[0].state,
      "injected",
      name
    )
  }
})

test("production V2 lifecycle port events stay inert without an explicit candidate host", async (t) => {
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const queue = []
  const waiters = new Set()
  const notify = () => {
    for (const resolve of waiters) resolve()
    waiters.clear()
  }
  ctx.event.subscribe = ({ signal } = {}) => {
    signal?.addEventListener("abort", notify, { once: true })
    return {
      async *[Symbol.asyncIterator]() {
        while (!signal?.aborted || queue.length > 0) {
          if (queue.length > 0) {
            yield queue.shift()
            continue
          }
          await new Promise((resolve) => waiters.add(resolve))
        }
      },
    }
  }
  const cleanup = await mod.default.setup(ctx)
  try {
    const parent = "production-lifecycle-parent"
    for (const event of [
      {
        type: "session.compaction.completed",
        data: { sessionID: parent, epoch: "production-epoch-b" },
      },
      {
        type: "session.fork",
        data: { parentSessionId: parent, forkSessionId: "production-fork" },
      },
      {
        type: "session.revert",
        data: { parentSessionId: parent, ambiguous: true },
      },
    ]) {
      queue.push(event)
      notify()
    }
    await runSessionHook(captured, "compaction", {
      sessionID: parent,
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "compact" }] }],
    })
    await runSessionHook(captured, "context", {
      sessionID: parent,
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "ordinary turn" }] }],
    })
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))

    const filePath = ctx.omagents.jobStorePath
    const snapshot = fs.existsSync(filePath)
      ? JSON.parse(fs.readFileSync(filePath, "utf8"))
      : { parents: [], deliveries: [], checkpoints: [] }
    assert.ok(
      (snapshot.parents || []).every((entry) => entry.mode !== "candidate"),
      "production events never activate a candidate parent"
    )
    assert.deepStrictEqual(snapshot.deliveries || [], [])
    assert.deepStrictEqual(snapshot.checkpoints || [], [])
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

function assembledContractHash(event) {
  const texts = []
  for (const message of event.messages || []) {
    for (const part of message?.content ?? []) {
      if (typeof part?.text === "string" && part.text.startsWith("<OmAgents_Skill_Routing>")) {
        texts.push(part.text)
      }
    }
  }
  for (const part of event.system || []) {
    if (part?.type !== "text" || typeof part.text !== "string") continue
    if (texts.includes(part.text)) continue
    if (
      part.text.startsWith("<Parallel_Execution>") ||
      part.text.startsWith("## OmAgents State Preservation")
    ) {
      texts.push(part.text)
    }
  }
  return texts.length === 0
    ? "unknown"
    : createHash("sha256").update(texts.join("\n\n")).digest("hex")
}

test("V2 request manifests record the actual contract and the real Board position", async (t) => {
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const manifests = []
  ctx.omagents.hostVersion = "2.5.1"
  ctx.omagents.onRequestManifest = (manifest) => manifests.push(manifest)
  ctx.location = { directory: path.resolve("/tmp/omagents-v2-request-manifest") }
  const cleanup = await mod.default.setup(ctx)
  try {
    const launch = captured.toolHooks["execute.before"]?.[0]
    const settle = captured.toolHooks["execute.after"]?.[0]
    const seed = async (callId, childId, status) => {
      await launch({
        tool: "subagent",
        sessionID: "ses_manifest_parent",
        id: callId,
        input: { agent: "explore", description: `job ${childId}`, prompt: "do work" },
      })
      await settle({
        tool: "subagent",
        sessionID: "ses_manifest_parent",
        id: callId,
        status: "completed",
        result: {
          output: { sessionID: childId, status, output: "working..." },
          content: `The subagent is working in the background (sessionID: ${childId}).`,
          metadata: { sessionID: childId, status },
        },
      })
    }
    await seed("call_manifest_1", "ses_manifest_child_1", "running")

    const persisted = [
      { role: "user", content: [{ type: "text", text: "original request" }] },
      { role: "assistant", content: [{ type: "text", text: "working" }] },
      { role: "user", content: [{ type: "text", text: "carry on" }] },
    ]
    const firstEvent = {
      sessionID: "ses_manifest_parent",
      system: [],
      messages: structuredClone(persisted),
    }
    await runSessionHook(captured, "context", firstEvent)
    const firstManifest = manifests.at(-1)

    assert.strictEqual(firstManifest.schemaVersion, 1)
    assert.strictEqual(firstManifest.parts.host, "opencode-v2")
    assert.strictEqual(firstManifest.parts.hostVersion, "2.5.1")
    // The owned Board part sits on the final user turn and that turn is last.
    assert.deepStrictEqual(firstManifest.parts.board, {
      placement: "final-user-turn",
      injected: true,
      hash: createHash("sha256").update(firstEvent.messages[2].content[0].text).digest("hex"),
      messageIndex: 2,
      atTail: true,
    })
    assert.strictEqual(firstManifest.parts.lifecycle.cancel, "supported")
    assert.strictEqual(firstManifest.parts.lifecycle.input, "unsupported")
    assert.strictEqual(
      firstManifest.parts.lifecycle.continuation,
      "unknown",
      "continuation is never advertised before a real host-backed continuation"
    )
    assert.match(firstManifest.parts.workspace.identity, /^[0-9a-f]{64}$/)
    assert.strictEqual(firstManifest.parts.request.messageCount, 3)
    // The contract is exactly the text actually assembled into this request.
    assert.strictEqual(firstManifest.parts.contract.marker, "<OmAgents_Skill_Routing>")
    assert.strictEqual(firstManifest.parts.contract.hash, assembledContractHash(firstEvent))
    assert.strictEqual(firstManifest.parts.skills.count, captured.skills.length)
    assert.ok(firstManifest.parts.mcp.servers.includes("websearch"))
    assert.ok(!JSON.stringify(firstManifest).includes("working"), "outcome text is only hashed")

    // A Board update on a normal request moves only the request tail.
    await seed("call_manifest_2", "ses_manifest_child_2", "completed")
    const secondEvent = {
      sessionID: "ses_manifest_parent",
      system: [],
      messages: structuredClone(persisted),
    }
    await runSessionHook(captured, "context", secondEvent)
    const secondManifest = manifests.at(-1)

    assert.deepStrictEqual(secondEvent.messages.slice(0, 2), firstEvent.messages.slice(0, 2))
    assert.notDeepStrictEqual(
      secondEvent.messages[2].content[0],
      firstEvent.messages[2].content[0],
      "the owned Board part on the final user turn changed with the Board"
    )
    assert.strictEqual(
      secondManifest.parts.request.prefixHash,
      firstManifest.parts.request.prefixHash,
      "a tail-positioned Board update keeps the prefix"
    )
    assert.notStrictEqual(
      secondManifest.parts.request.tailHash,
      firstManifest.parts.request.tailHash
    )
    assert.strictEqual(secondManifest.parts.board.atTail, true)

    // With a trailing tool result the same Board part is mid-history. The
    // manifest records that real position, and a Board A/B update truthfully
    // moves the recorded prefix instead of claiming tail stability.
    const toolEventA = {
      sessionID: "ses_manifest_parent",
      system: [],
      messages: [
        ...structuredClone(persisted),
        { role: "tool", content: [{ type: "text", text: "tool output" }] },
      ],
    }
    await runSessionHook(captured, "context", toolEventA)
    const toolManifestA = manifests.at(-1)
    assert.strictEqual(toolManifestA.parts.board.placement, "final-user-turn")
    assert.strictEqual(toolManifestA.parts.board.messageIndex, 2)
    assert.strictEqual(toolManifestA.parts.board.atTail, false)
    assert.strictEqual(toolManifestA.parts.request.messageCount, 4)
    assert.deepStrictEqual(toolEventA.messages[3].content, [{ type: "text", text: "tool output" }])

    await seed("call_manifest_3", "ses_manifest_child_3", "completed")
    const toolEventB = {
      sessionID: "ses_manifest_parent",
      system: [],
      messages: [
        ...structuredClone(persisted),
        { role: "tool", content: [{ type: "text", text: "tool output" }] },
      ],
    }
    await runSessionHook(captured, "context", toolEventB)
    const toolManifestB = manifests.at(-1)
    assert.deepStrictEqual(toolEventB.messages.slice(0, 2), toolEventA.messages.slice(0, 2))
    assert.deepStrictEqual(toolEventB.messages[3], toolEventA.messages[3])
    assert.strictEqual(toolManifestB.parts.board.atTail, false)
    assert.notStrictEqual(
      toolManifestB.parts.request.prefixHash,
      toolManifestA.parts.request.prefixHash,
      "a mid-history Board update truthfully moves the recorded prefix"
    )
    assert.notStrictEqual(toolManifestB.parts.board.hash, toolManifestA.parts.board.hash)

    // Compaction carries the guided bootstrap plus the state note and no Board.
    const compactionEvent = {
      sessionID: "ses_manifest_parent",
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "compact" }] }],
    }
    await runSessionHook(captured, "compaction", compactionEvent)
    const compactionManifest = manifests.at(-1)
    assert.strictEqual(
      compactionManifest.parts.contract.hash,
      assembledContractHash(compactionEvent)
    )
    assert.ok(!JSON.stringify(compactionEvent).includes("SENTINEL: omagents-job-board-v1"))
    assert.strictEqual(compactionManifest.parts.board, "unknown")

    // Generate carries only the guided bootstrap.
    const generateEvent = {
      sessionID: "ses_manifest_parent",
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "generate" }] }],
    }
    await runSessionHook(captured, "generate", generateEvent)
    const generateManifest = manifests.at(-1)
    assert.strictEqual(generateManifest.parts.contract.hash, assembledContractHash(generateEvent))
    assert.ok(!generateEvent.system.some((part) => part.text?.startsWith("<Parallel_Execution>")))
    assert.strictEqual(generateManifest.parts.board, "unknown")
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("V2 child-session requests hash only the contract they actually receive", async (t) => {
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t, {
    getSession: async ({ sessionID }) => ({
      id: sessionID,
      ...(sessionID === "ses_manifest_child" ? { parentID: "ses_manifest_parent" } : {}),
    }),
  })
  const manifests = []
  ctx.omagents.hostVersion = "2.5.1"
  ctx.omagents.onRequestManifest = (manifest) => manifests.push(manifest)
  const cleanup = await mod.default.setup(ctx)
  try {
    const childEvent = {
      sessionID: "ses_manifest_child",
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "child turn" }] }],
    }
    await runSessionHook(captured, "context", childEvent)
    const childManifest = manifests.at(-1)

    assert.ok(
      !JSON.stringify(childEvent.messages).includes("<OmAgents_Skill_Routing>"),
      "a child session never receives the guided bootstrap"
    )
    assert.ok(
      childEvent.system.some((part) => part.text?.startsWith("<Parallel_Execution>")),
      "the child request still receives the parallel prompt"
    )
    assert.strictEqual(childManifest.parts.contract.marker, "omagents:opencode-parallel-prompt")
    assert.strictEqual(childManifest.parts.contract.hash, assembledContractHash(childEvent))

    // A child generate request carries no OmAgents contract at all.
    const childGenerate = {
      sessionID: "ses_manifest_child",
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "child generate" }] }],
    }
    await runSessionHook(captured, "generate", childGenerate)
    assert.strictEqual(manifests.at(-1).parts.contract, "unknown")
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

test("V2 skill and MCP evidence counts only what the host exposed", async (t) => {
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))

  // Partial skill rejection: the rejected skill is not part of the catalog.
  const partial = makeFakeV2Context(t, { rejectSkill: "brainstorming" })
  const partialManifests = []
  partial.ctx.omagents.hostVersion = "2.5.1"
  partial.ctx.omagents.onRequestManifest = (manifest) => partialManifests.push(manifest)
  const cleanupPartial = await mod.default.setup(partial.ctx)
  try {
    await runSessionHook(partial.captured, "context", {
      sessionID: "ses_partial",
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    })
    const manifest = partialManifests.at(-1)
    assert.strictEqual(partial.captured.skills.length, 30)
    assert.ok(!partial.captured.skills.some((skill) => skill.id === "brainstorming"))
    assert.strictEqual(manifest.parts.skills.count, 30)
  } finally {
    if (typeof cleanupPartial === "function") await cleanupPartial()
  }

  // Aggregate MCP failure: the server set is unproven, not an empty catalog.
  const failed = makeFakeV2Context(t, { mcpTransformFails: true })
  const failedManifests = []
  failed.ctx.omagents.hostVersion = "2.5.1"
  failed.ctx.omagents.onRequestManifest = (manifest) => failedManifests.push(manifest)
  const cleanupFailed = await mod.default.setup(failed.ctx)
  try {
    await runSessionHook(failed.captured, "context", {
      sessionID: "ses_failed",
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    })
    assert.deepStrictEqual(failed.captured.mcps, {})
    assert.strictEqual(failedManifests.at(-1).parts.mcp, "unknown")
  } finally {
    if (typeof cleanupFailed === "function") await cleanupFailed()
  }
})

test("V2 restart and real catalog registration preserve request identity", async (t) => {
  const storageDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-v2-restart-"))
  t.after(() => fs.rmSync(storageDirectory, { recursive: true, force: true }))
  const location = path.resolve("/tmp/omagents-v2-restart-work")
  const history = () => [
    { role: "user", content: [{ type: "text", text: "original request" }] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "carry on" }] },
  ]

  const startInstance = async (directory) => {
    const mod = await importFreshModule(path.join(PLUGINS_DIR, "index.js"))
    const fake = makeFakeV2Context(t, { storageDirectory })
    fake.ctx.omagents.hostVersion = "2.5.1"
    fake.ctx.location = { directory }
    const manifests = []
    fake.ctx.omagents.onRequestManifest = (manifest) => manifests.push(manifest)
    const cleanup = await mod.default.setup(fake.ctx)
    return { ...fake, manifests, cleanup }
  }

  // First host instance: real skill registration and MCP registration, then a
  // composed request.
  const first = await startInstance(location)
  let firstManifest
  let firstEvent
  try {
    assert.strictEqual(first.captured.skills.length, 31)
    assert.ok(first.captured.mcps.websearch)
    firstEvent = { sessionID: "ses_restart", system: [], messages: history() }
    await runSessionHook(first.captured, "context", firstEvent)
    firstManifest = first.manifests.at(-1)
  } finally {
    if (typeof first.cleanup === "function") await first.cleanup()
  }

  // Independent restart: a fresh module instance, a fresh plugin context, and a
  // reopened durable job store over the same inputs.
  const second = await startInstance(location)
  let secondManifest
  let secondEvent
  try {
    assert.strictEqual(second.captured.skills.length, 31)
    assert.ok(second.captured.mcps.websearch)
    secondEvent = { sessionID: "ses_restart", system: [], messages: history() }
    await runSessionHook(second.captured, "context", secondEvent)
    secondManifest = second.manifests.at(-1)
  } finally {
    if (typeof second.cleanup === "function") await second.cleanup()
  }

  assert.deepStrictEqual(secondManifest.parts, firstManifest.parts)
  assert.strictEqual(secondManifest.hash, firstManifest.hash)
  assert.deepStrictEqual(secondEvent.messages, firstEvent.messages)
  assert.strictEqual(secondManifest.parts.skills.count, 31)
  assert.strictEqual(secondManifest.parts.mcp.servers.includes("websearch"), true)

  // A different real cwd produces a different workspace identity.
  const other = await startInstance(path.resolve("/tmp/omagents-v2-restart-other"))
  let otherManifest
  try {
    await runSessionHook(other.captured, "context", {
      sessionID: "ses_restart",
      system: [],
      messages: history(),
    })
    otherManifest = other.manifests.at(-1)
  } finally {
    if (typeof other.cleanup === "function") await other.cleanup()
  }
  assert.notStrictEqual(
    otherManifest.parts.workspace.identity,
    firstManifest.parts.workspace.identity
  )
  assert.strictEqual(otherManifest.parts.contract.hash, firstManifest.parts.contract.hash)
})

test("V2 continuation evidence requires a completed host-backed native continuation", async (t) => {
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const { ctx, captured } = makeFakeV2Context(t)
  const manifests = []
  ctx.omagents.hostVersion = "2.5.1"
  ctx.omagents.onRequestManifest = (manifest) => manifests.push(manifest)
  const cleanup = await mod.default.setup(ctx)
  try {
    const launch = captured.toolHooks["execute.before"]?.[0]
    const settle = captured.toolHooks["execute.after"]?.[0]
    const composition = async () => {
      const event = {
        sessionID: "ses_continuation_parent",
        system: [],
        messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      }
      await runSessionHook(captured, "context", event)
      return manifests.at(-1)
    }
    const statusTool = captured.tools.get("parallel_status")
    const taskCount = async () =>
      JSON.parse((await statusTool.execute({}, { sessionID: "ses_continuation_parent" })).content)
        .total
    const continued = (id, sessionID, status = "completed") => ({
      tool: "subagent",
      sessionID: "ses_continuation_parent",
      id,
      status,
      result: {
        output: { sessionID, status, output: "round" },
        content: "continued",
        metadata: { sessionID, status },
      },
    })

    assert.strictEqual((await composition()).parts.lifecycle.continuation, "unknown")

    // A fabricated ID that is not an OmAgents child never opens the gate, even
    // when the native result echoes it back.
    await launch({
      tool: "subagent",
      sessionID: "ses_continuation_parent",
      id: "call_fabricated",
      input: {
        agent: "explore",
        description: "fabricated",
        prompt: "continue sessionID: ses_not_real",
        sessionID: "ses_not_real",
      },
    })
    await settle(continued("call_fabricated", "ses_not_real"))
    assert.strictEqual((await composition()).parts.lifecycle.continuation, "unknown")

    // Seed a real native child so a continuation has a known target.
    await launch({
      tool: "subagent",
      sessionID: "ses_continuation_parent",
      id: "call_seed",
      input: { agent: "explore", description: "seed", prompt: "seed work" },
    })
    await settle(continued("call_seed", "ses_continuation_child", "completed"))
    const before = await taskCount()

    // A failed native continuation never opens the gate.
    await launch({
      tool: "subagent",
      sessionID: "ses_continuation_parent",
      id: "call_failed",
      input: {
        agent: "explore",
        description: "failed continuation",
        prompt: "another round",
        sessionID: "ses_continuation_child",
      },
    })
    await settle(continued("call_failed", "ses_continuation_child", "error"))
    assert.strictEqual((await composition()).parts.lifecycle.continuation, "unknown")

    // An unreadable host session never opens the gate.
    ctx.session.get = async () => {
      throw new Error("session lookup failed")
    }
    await launch({
      tool: "subagent",
      sessionID: "ses_continuation_parent",
      id: "call_unreadable",
      input: {
        agent: "explore",
        description: "unreadable continuation",
        prompt: "another round",
        sessionID: "ses_continuation_child",
      },
    })
    await settle(continued("call_unreadable", "ses_continuation_child"))
    assert.strictEqual((await composition()).parts.lifecycle.continuation, "unknown")

    // Authoritative host evidence for a known child opens it exactly once.
    ctx.session.get = async ({ sessionID }) => ({ id: sessionID })
    await launch({
      tool: "subagent",
      sessionID: "ses_continuation_parent",
      id: "call_host_backed",
      input: {
        agent: "explore",
        description: "host-backed continuation",
        prompt: "another round",
        sessionID: "ses_continuation_child",
      },
    })
    await settle(continued("call_host_backed", "ses_continuation_child"))
    assert.strictEqual((await composition()).parts.lifecycle.continuation, "supported")
    assert.strictEqual(await taskCount(), before, "a continuation never registers a new job")
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})
