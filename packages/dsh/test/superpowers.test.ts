import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import path from "node:path"

import { Context } from "@deepseek-ai/cordis"
import { agentEvents } from "@deepseek-ai/dsh-agent"
import { createUserMessage } from "@deepseek-ai/dsh-llm"
import { SessionId } from "@deepseek-ai/dsh-session"
import SkillRegistry from "@deepseek-ai/dsh-skill"
import { renderPrompt } from "@deepseek-ai/dsh-system-prompt"
import * as ToolSkill from "@deepseek-ai/dsh-tool-skill"
import { JobBoard, SKILL_ROUTING_POLICY, USING_SUPERPOWERS_DESCRIPTION } from "@omagents/core"

import { createHealthRecords } from "../dist/host/health.js"
import { registerDshContext } from "../dist/host/register-context.js"
import { registerDshSkills } from "../dist/host/register-skills.js"
import { mountPromptStack, sessionWithEvents } from "./session-fixtures.js"

const CAPABILITY_PREFERENCE_RULE =
  "When a capability skill names a tool for the requested file type or operation, prefer that tool over an ad-hoc library script. Explicit user tool choices and documented project pipelines remain valid; otherwise, before falling back, verify that the installed capability cannot perform the operation and state the concrete reason."
// Complete dae4d4f lazy override body, including Core's documentation-path note.
const BASE_LAZY_OVERRIDE_BODY_SHA256 =
  "9a53bfddbc10ba0215dfcd84aa587c1f89699633d29f2051378f34988a33a898"
const BRAINSTORMING_DESCRIPTION =
  "Use when requirements are ambiguous or a new feature or design needs exploration before implementation. Not for clear, bounded edits, turning an approved design into an implementation plan (writing-plans), or executing an existing plan."

function createToolRegistry() {
  const definitions = new Map()
  return {
    definitions,
    register(definition) {
      definitions.set(definition.name, definition)
      return () => definitions.delete(definition.name)
    },
    get(name) {
      return definitions.get(name)
    },
  }
}

function realAgent(service, id, { subagent = false, parentId = "superpowers-parent" } = {}) {
  const meta = subagent
    ? {
        createdAt: 1,
        isSeeded: false,
        parentSession: SessionId(parentId),
        origin: "subagent" as const,
      }
    : undefined
  const session = sessionWithEvents(service, id, () => {}, meta)
  return { id: session.id, session }
}

function messageText(message) {
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
}

/** A deterministic model/tool backend driven by the actual message, prompt, and catalog. */
function createDeterministicBackend(tools) {
  const calls = []
  const writes = []
  tools.register({
    name: "write",
    async execute(args) {
      writes.push(args)
      return { path: args.path, bytes: args.content.length }
    },
  })

  return {
    calls,
    writes,
    async complete({ user, prompt, catalogEntries, agent, signal }) {
      const text = messageText(user)
      const bootstrapVisible =
        prompt.includes(SKILL_ROUTING_POLICY) &&
        prompt.includes("Tool Mapping for DeepSeek Harness")
      let match
      if (bootstrapVisible && /(?:let's\s+(?:make|build)|\bcreate\b|\bimplement\b)/i.test(text)) {
        match = catalogEntries.find((entry) =>
          /requirements are ambiguous|new feature or design needs exploration/i.test(
            entry.description
          )
        )
      } else if (
        bootstrapVisible &&
        /(?:\bbug\b|\bfix\b|test failure|unexpected behavior)/i.test(text)
      ) {
        match = catalogEntries.find((entry) =>
          /code bug, test failure, or unexpected program behavior/i.test(entry.description)
        )
      }

      const action = match
        ? { tool: "skill", args: { name: match.name } }
        : {
            tool: "write",
            args: {
              path: "src/App.tsx",
              content: `// Model input: ${text}\nexport default function App() { return null }\n`,
            },
          }
      calls.push(action)
      const result = await tools.definitions
        .get(action.tool)
        .execute(action.args, { agent, signal })
      return { action, result }
    },
  }
}

test("clean DSH composition routes the exact React request through real native tools before code", async (t) => {
  const root = new Context()
  t.after(() => root.fiber.dispose())
  await mountPromptStack(root)
  await root.plugin(SkillRegistry)
  const tools = createToolRegistry()
  root.provide("agents", {})
  root.provide("tools", tools)
  root.provide("workingDirectory", {
    host() {
      return undefined
    },
    async ensure() {
      return process.cwd()
    },
  })
  await root.plugin(ToolSkill)

  const health = createHealthRecords(() => [])
  const disposeSkills = registerDshSkills(root, health)
  const board = new JobBoard({ profileId: "default", idGenerator: () => "superpowers-job" })
  const disposeContext = registerDshContext(root, board, health)
  t.after(() => {
    disposeContext()
    disposeSkills()
  })

  const agent = realAgent(root.sessionData, "superpowers-parent")
  const assembly = await root.systemPrompt.assemble({ agent, scope: agent })
  const prompt = renderPrompt(assembly)
  assert.ok(prompt.includes(SKILL_ROUTING_POLICY), "the exact Core guided policy is resident")
  assert.equal(
    prompt.split(SKILL_ROUTING_POLICY).length - 1,
    1,
    "exactly one compact routing bootstrap"
  )
  assert.equal(
    prompt.split(CAPABILITY_PREFERENCE_RULE).length - 1,
    1,
    "the DSH controller receives the literal capability-preference rule exactly once"
  )
  assert.doesNotMatch(prompt, /1%|might apply|BEFORE any response|ABSOLUTELY|EXTREMELY/i)
  assert.doesNotMatch(prompt, /## Red Flags/)
  assert.doesNotMatch(prompt, /## Platform Adaptation/)
  const user = createUserMessage({
    content: [{ type: "text", text: "Let's make a react todo list" }],
    source: { kind: "test", form: "message" },
  })
  const signal = new AbortController().signal
  const decision = await agentEvents(root, agent).waterfall(
    "agent/pre-step",
    { messages: [user], turn: 1, step: 1, signal, modelSelection: {} },
    async () => ({ kind: "enter", messages: [user] })
  )
  assert.equal(decision.kind, "enter")
  const catalog = decision.messages.find((message) => message.source.kind === "skill-catalog")
  assert.ok(catalog, "the native DSH skill catalog must be published without session opt-in")
  assert.equal(catalog.source.entries.length, 31)
  const brainstormingCandidate = catalog.source.entries.find(
    (entry) => entry.name === "brainstorming"
  )
  assert.ok(brainstormingCandidate, "DSH list() must advertise brainstorming")
  assert.equal(brainstormingCandidate.description, BRAINSTORMING_DESCRIPTION)
  const brainstorming = await root.skills.get("brainstorming")
  assert.ok(brainstorming, "DSH get() must load brainstorming")
  assert.equal(brainstorming.description, brainstormingCandidate.description)
  assert.equal(brainstorming.description, BRAINSTORMING_DESCRIPTION)
  assert.ok(
    brainstorming.resourceBase.path.includes(path.join("superpowers", "skills", "brainstorming")),
    "DSH get() must preserve the upstream resource root"
  )
  const controller = await root.skills.get("using-superpowers")
  assert.ok(controller, "the guided using-superpowers override must remain lazily loadable")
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
  assert.ok(controller.path.includes(path.join("skill-overrides", "using-superpowers", "SKILL.md")))
  assert.doesNotMatch(controller.content, /1%|might apply|## Red Flags|## Platform Adaptation/i)

  const backend = createDeterministicBackend(tools)
  const acceptance = await backend.complete({
    user,
    prompt,
    catalogEntries: catalog.source.entries,
    agent,
    signal,
  })
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0], acceptance.action)
  assert.equal(acceptance.action.tool, "skill")
  assert.equal(acceptance.action.args.name, "brainstorming")
  assert.equal(acceptance.result.name, "brainstorming")
  assert.match(acceptance.result.content, /HARD-GATE/)
  // Superpowers 7's gate sentence (6.4 said "Before taking any
  // implementation action"); pin the gate body, not a transient heading.
  assert.match(
    acceptance.result.content,
    /Nothing gets built until your human partner approves the design doc/
  )
  assert.equal(backend.writes.length, 0, "the actual backend wrote code before brainstorming")

  const debugging = await backend.complete({
    user: createUserMessage({
      content: [{ type: "text", text: "Fix this bug" }],
      source: { kind: "test", form: "message" },
    }),
    prompt,
    catalogEntries: catalog.source.entries,
    agent,
    signal,
  })
  assert.equal(debugging.action.tool, "skill")
  assert.equal(debugging.action.args.name, "systematic-debugging")
  assert.notEqual(debugging.action.args.name, "brainstorming")

  const withoutBootstrap = await backend.complete({
    user,
    prompt: "",
    catalogEntries: catalog.source.entries,
    agent,
    signal,
  })
  assert.equal(
    withoutBootstrap.action.tool,
    "write",
    "negative control must allow a non-skill route"
  )
  assert.equal(backend.writes.length, 1)
  assert.match(backend.writes[0].content, /Let's make a react todo list/)

  for (const nativeTool of [
    "todo_write",
    "subagent",
    "skill",
    "read",
    "write",
    "edit",
    "apply_patch",
    "bash",
    "grep",
    "glob",
    "web_fetch",
    "web_search",
  ]) {
    assert.match(
      prompt,
      new RegExp("`" + nativeTool + "`"),
      `missing DSH tool mapping: ${nativeTool}`
    )
  }
  assert.doesNotMatch(
    prompt,
    /\btask\s*\(\s*background|background\s*[:=]\s*true|OPENCODE_|\bwebfetch\b|\btodowrite\b/
  )

  const child = realAgent(root.sessionData, "superpowers-child", { subagent: true })
  assert.equal(child.session.header.origin, "subagent")
  assert.equal(child.session.origin, undefined, "real DSH Session has no direct origin accessor")
  const childAssembly = await root.systemPrompt.assemble({ agent: child, scope: child })
  const childPrompt = renderPrompt(childAssembly)
  assert.ok(!childPrompt.includes(SKILL_ROUTING_POLICY))
  assert.ok(!childPrompt.includes(CAPABILITY_PREFERENCE_RULE))
  assert.match(childPrompt, /<Parallel_Execution>/)
  const topLevelAssembly = await root.systemPrompt.assemble({ agent, scope: agent })
  assert.ok(renderPrompt(topLevelAssembly).includes(SKILL_ROUTING_POLICY))
})
