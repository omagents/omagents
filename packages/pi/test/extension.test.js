import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"

import * as core from "@omagents/core"

import { buildPiContract, CONTRACT_MARKER } from "../src/contract.js"
import extension from "../src/extension.js"
import { removePiTempProfile } from "./remove-temp-profile.js"

function createFakePi() {
  const handlers = new Map()
  const tools = {}
  const commands = {}
  const registered = {}
  const sentMessages = []
  return {
    handlers,
    tools,
    commands,
    registered,
    sentMessages,
    sendMessage(message, options) {
      sentMessages.push({ message, options })
    },
    on(event, handler) {
      handlers.set(event, handler)
    },
    registerMcpServer(name, config) {
      registered[name] = config
    },
    registerTool(definition) {
      tools[definition.name] = definition
    },
    registerCommand(name, definition) {
      commands[name] = definition
    },
  }
}

function createFakeRunner() {
  const started = []
  return {
    started,
    get last() {
      return started[started.length - 1]
    },
    start(options) {
      const entry = {
        options,
        cancelled: 0,
        exited: false,
        emitExit(event) {
          if (entry.exited) throw new Error("onExit called twice")
          entry.exited = true
          return options.onExit(event)
        },
        cancel() {
          entry.cancelled += 1
        },
      }
      started.push(entry)
      return { pid: 222, cancel: () => entry.cancel() }
    },
  }
}

function makeOptions(t, overrides = {}) {
  const configDir =
    overrides.configDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-extension-"))
  return {
    configDir,
    version: "9.9.9",
    env: { PATH: process.env.PATH, OMAGENTS_SEARCH_PROVIDER: "auto" },
    // Keep every host probe hermetic: the LSP tool registers only from a user
    // configuration in this test home, never from the developer's real one.
    home: path.join(configDir, "home"),
    cwd: path.join(configDir, "workspace"),
    ensureBaseEnvironment: async () => ({}),
    runner: createFakeRunner(),
    ...overrides,
  }
}

// Dispose the Board before deleting its directory. Core's JobBoard persists
// asynchronously, so removing the directory while a save is in flight can fail
// with ENOTEMPTY (macOS) or leave a pending write behind.
function startExtensionInstance(t, overrides = {}) {
  const pi = overrides.pi ?? createFakePi()
  const options = makeOptions(t, overrides)
  extension(pi, options)
  return {
    pi,
    options,
    shutdown: async () => {
      await pi.handlers.get("session_shutdown")?.({ reason: "quit" }, makeCtx("cleanup"))
    },
  }
}

function setupExtension(t, overrides = {}) {
  const instance = startExtensionInstance(t, overrides)
  t.after(async () => {
    await instance.shutdown()
    removePiTempProfile(instance.options.configDir)
  })
  return { pi: instance.pi, options: instance.options }
}

function providerVisible(messages) {
  return JSON.parse(
    JSON.stringify(messages, (key, value) => (key === "timestamp" ? undefined : value))
  )
}

function materializedSkillCount(skillPaths) {
  const directory = skillPaths[0]
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && fs.existsSync(path.join(directory, entry.name, "SKILL.md"))
    ).length
}

const EXTENSION_PATH = path.join(import.meta.dirname, "..", "src", "extension.js")
const CAPABILITY_PREFERENCE_RULE =
  "When a capability skill names a tool for the requested file type or operation, prefer that tool over an ad-hoc library script. Explicit user tool choices and documented project pipelines remain valid; otherwise, before falling back, verify that the installed capability cannot perform the operation and state the concrete reason."

function makeCtx(sessionId, extra = {}) {
  const notices = []
  const statuses = {}
  return {
    notices,
    statuses,
    cwd: "/work",
    model: { provider: "p", id: "m" },
    thinkingLevel: "low",
    sessionManager: { getSessionId: () => sessionId },
    ui: {
      notify: (text, level) => notices.push([text, level]),
      setStatus: (key, text) => {
        statuses[key] = text
      },
    },
    ...extra,
  }
}

async function start(api, ctx) {
  await api.handlers.get("session_start")({ reason: "startup" }, ctx)
}

async function startGoal(pi, ctx, task) {
  await pi.commands.goal.handler(task, ctx)
  await pi.handlers.get("before_agent_start")(
    { messageType: "custom", message: pi.sentMessages.at(-1).message, systemPrompt: "" },
    ctx
  )
}

function statusOf(toolResult) {
  return JSON.parse(toolResult.content[0].text)
}

test("the extension wires MCP, lazy skills, the contract, and first-session Python", async (t) => {
  const { pi } = setupExtension(t)

  assert.ok(pi.registered.websearch, "the auto Proxy must be registered")
  // The server description steers the model to the OmAgents proxy and names
  // the multi-provider fallback advantage and the local Markdown fetch.
  assert.match(pi.registered.websearch.description, /prefer this for web search/i)
  assert.match(pi.registered.websearch.description, /single provider failure never loses/i)
  assert.match(pi.registered.websearch.description, /Markdown body text/i)
  assert.equal(typeof pi.handlers.get("resources_discover"), "function")
  assert.equal(typeof pi.handlers.get("context"), "function")
  assert.equal(typeof pi.handlers.get("session_start"), "function")

  const discovered = await pi.handlers.get("resources_discover")()
  assert.equal(discovered.skillPaths.length, 1)
  assert.ok(fs.existsSync(path.join(discovered.skillPaths[0], "brainstorming", "SKILL.md")))

  const injected = await pi.handlers.get("context")({
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  })
  assert.equal(injected.messages.length, 2)
  const contractText = injected.messages[0].content[0].text
  assert.match(contractText, /omagents:pi-routing-contract/)
  assert.equal(
    contractText.split(CAPABILITY_PREFERENCE_RULE).length - 1,
    1,
    "the real context hook injects the literal rule exactly once"
  )
  // The compact contract routes web search and URL reads to the OmAgents proxy
  // and names the multi-provider fallback advantage.
  assert.match(contractText, /mcp__websearch__search/)
  assert.match(contractText, /single provider failure never loses/i)
})

test("the base-tool policy rides in the system prompt, not the message history", async (t) => {
  const { pi } = setupExtension(t)
  const beforeAgentStart = pi.handlers.get("before_agent_start")
  assert.equal(typeof beforeAgentStart, "function")

  const first = await beforeAgentStart({ systemPrompt: "You are Pi." })
  assert.ok(first.systemPrompt.startsWith("You are Pi."))
  assert.match(first.systemPrompt, /omagents:pi-base-tool-policy/)
  assert.match(first.systemPrompt, /<Parallel_Execution>/)
  assert.match(first.systemPrompt, /Never a fixed-duration `sleep` loop/)

  // A second pass over the chained prompt is a no-op, so the cached prefix holds.
  assert.equal(await beforeAgentStart({ systemPrompt: first.systemPrompt }), undefined)

  // The message history keeps the compact contract only.
  const injected = await pi.handlers.get("context")({
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  })
  const contractText = injected.messages[0].content[0].text
  assert.match(contractText, /omagents:pi-routing-contract/)
  assert.doesNotMatch(contractText, /<Parallel_Execution>/)

  // A host that passes no system prompt never breaks the run.
  assert.equal(await beforeAgentStart({}), undefined)
})

test("the tool-call gate refuses polling sleeps and leaves real work alone", async (t) => {
  const { pi } = setupExtension(t)
  const toolCall = pi.handlers.get("tool_call")
  assert.equal(typeof toolCall, "function")

  const poll = await toolCall({
    toolName: "bash",
    input: { command: "while [ ! -f build.done ]; do sleep 5; done" },
  })
  assert.equal(poll?.block, true)
  assert.match(poll.reason, /one blocking host command that exits with it/)
  assert.match(poll.reason, /move it into a lane and join that lane/)

  const longSleep = await toolCall({ toolName: "bash", input: { command: "sleep 600" } })
  assert.equal(longSleep?.block, true)

  for (const event of [
    { toolName: "bash", input: { command: "gh run watch 123 --exit-status" } },
    { toolName: "bash", input: { command: "sleep 0.2" } },
    { toolName: "bash", input: { command: "OMAGENTS_ALLOW_SLEEP=1 sleep 600" } },
    { toolName: "read", input: { path: "sleep 600" } },
  ]) {
    assert.equal(await toolCall(event), undefined, JSON.stringify(event))
  }
})

test("co-installed upstream and OmAgents contracts compose safely in either order", async (t) => {
  const superpowersDir = core.getCorePaths().superpowersDir
  assert.ok(superpowersDir, "the pinned upstream extension must be available")
  const upstreamPath = path.join(superpowersDir, ".pi", "extensions", "superpowers.ts")
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-upstream-"))
  t.after(() => removePiTempProfile(fixture))
  const fixtureExtension = path.join(fixture, ".pi", "extensions", "superpowers.ts")
  fs.mkdirSync(path.dirname(fixtureExtension), { recursive: true })
  fs.copyFileSync(upstreamPath, fixtureExtension)
  fs.cpSync(
    path.join(superpowersDir, "skills", "using-superpowers"),
    path.join(fixture, "skills", "using-superpowers"),
    { recursive: true }
  )
  // Node cannot strip TypeScript directly beneath node_modules. Loading the
  // unmodified pinned source from this isolated package layout exercises the
  // real upstream handler without requiring a Pi runtime or transpiler.
  const { default: upstreamExtension } = await import(pathToFileURL(fixtureExtension).href)
  const upstreamHandlers = new Map()
  upstreamExtension({
    on(event, handler) {
      upstreamHandlers.set(event, handler)
    },
  })
  const upstream = upstreamHandlers.get("context")
  assert.equal(typeof upstream, "function")

  const { pi } = setupExtension(t)
  const omagents = pi.handlers.get("context")
  for (const [label, handlers] of [
    ["upstream first", [upstream, omagents]],
    ["OmAgents first", [omagents, upstream]],
  ]) {
    const summary = {
      role: "compactionSummary",
      content: [{ type: "text", text: "summary" }],
    }
    const request = { role: "user", content: [{ type: "text", text: "keep this request" }] }
    let messages = [summary, request]
    for (const handler of handlers) {
      const result = await handler({ messages }, {})
      messages = result?.messages ?? messages
    }

    const text = messages
      .map((message) =>
        typeof message.content === "string"
          ? message.content
          : message.content.map((part) => part.text ?? "").join("\n")
      )
      .join("\n")
    assert.equal(messages.length, 3, label)
    assert.equal(messages[0], summary, `${label}: compaction summary stays first`)
    assert.ok(
      messages[1].content[0].text.includes(core.SKILL_ROUTING_POLICY),
      `${label}: the compact policy follows the summary`
    )
    assert.equal(messages[2], request, `${label}: non-upstream content is preserved`)
    assert.equal(text.split(core.SKILL_ROUTING_POLICY).length - 1, 1, label)
    assert.equal(
      text.split(CAPABILITY_PREFERENCE_RULE).length - 1,
      1,
      `${label}: capability guidance survives composition exactly once`
    )
    assert.doesNotMatch(text, /You have superpowers\.|<EXTREMELY_IMPORTANT>/, label)
  }
})

test("an invalid search provider degrades MCP only, never the session", async (t) => {
  const errors = t.mock.method(console, "error", () => {})
  let setup
  assert.doesNotThrow(() => {
    setup = setupExtension(t, {
      env: { PATH: process.env.PATH, OMAGENTS_SEARCH_PROVIDER: "bing" },
    })
  })
  const pi = setup.pi
  assert.deepEqual(pi.registered, {})

  // Nothing is printed: the degradation reaches the footer and `/ps` instead.
  const ctx = makeCtx("p1")
  await start(pi, ctx)
  assert.equal(errors.mock.callCount(), 0)
  assert.equal(ctx.statuses.omagents, "mcp: degraded")

  await pi.commands.ps.handler("", ctx)
  assert.match(ctx.notices[0][0], /MCP registration failed/)
})

test("the lsp tool follows the session's real trust and workspace context", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-lsp-workspace-"))
  t.after(() => removePiTempProfile(workspace))
  // Verified TypeScript 7.1.x layout: host-owned detection, no command
  // allowlist and no project configuration file needed.
  fs.mkdirSync(path.join(workspace, "node_modules", "typescript", "bin"), { recursive: true })
  fs.writeFileSync(
    path.join(workspace, "node_modules", "typescript", "package.json"),
    JSON.stringify({ name: "typescript", version: "7.1.2" })
  )
  fs.writeFileSync(path.join(workspace, "node_modules", "typescript", "bin", "tsc"), "")

  // Untrusted session: no tool is registered and no process is started.
  const untrusted = setupExtension(t)
  await start(
    untrusted.pi,
    makeCtx("p-untrusted", { cwd: workspace, isProjectTrusted: () => false })
  )
  assert.equal(Object.hasOwn(untrusted.pi.tools, "lsp"), false)

  // Trusted session: registration happens from the real context.
  const trusted = setupExtension(t)
  const ctx = makeCtx("p-trusted", { cwd: workspace, isProjectTrusted: () => true })
  assert.equal(Object.hasOwn(trusted.pi.tools, "lsp"), false, "never before session_start")
  await start(trusted.pi, ctx)
  assert.equal(Object.hasOwn(trusted.pi.tools, "lsp"), true)
  const status = JSON.parse(
    (await trusted.pi.tools.lsp.execute("t-lsp", { action: "status" }, undefined, undefined, ctx))
      .content[0].text
  )
  assert.equal(status.ok, true, JSON.stringify(status.error ?? status))
  assert.equal(status.serverResults[0].server, "typescript")
  assert.equal(status.serverResults[0].state, "not-started", "status never spawns the server")
})

test("registers board tools, starts a real child, and returns immediately", async (t) => {
  const { pi, options } = setupExtension(t)
  const ctx = makeCtx("p1")
  await start(pi, ctx)

  assert.deepEqual(Object.keys(pi.tools).sort(), [
    "cancel_task",
    "parallel_status",
    "read_artifact",
    "research_create_run",
    "research_dispatch",
    "research_seal_run",
    "research_status",
    "send_message",
    "subagent",
    "subagent_fork",
    "subagent_log",
    "wait_for_jobs",
  ])
  assert.ok(pi.commands.ps)

  const result = await pi.tools.subagent.execute(
    "t1",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    ctx
  )
  assert.match(result.content[0].text, /background/i)
  assert.equal(result.details.executionState, "running")
  assert.equal(options.runner.started.length, 1)
  for (const guidance of [pi.tools.subagent.description, result.content[0].text]) {
    assert.match(guidance, /wait_for_jobs/)
    assert.match(guidance, /end the turn/i)
    assert.match(guidance, /wake/i)
    assert.match(guidance, /in TUI/i)
    assert.ok(guidance.includes("otherwise call `wait_for_jobs` before ending the turn"))
    assert.match(guidance, /sleep/i)
  }

  const status = statusOf(
    await pi.tools.parallel_status.execute("t2", {}, undefined, undefined, ctx)
  )
  assert.equal(status.tasks[0].id, result.details.jobId)
  assert.equal(status.tasks[0].executionState, "running")
})

test("wait_for_jobs wakes on child settlement and streams live status", async (t) => {
  const { pi, options } = setupExtension(t)
  const ctx = makeCtx("p1")
  await start(pi, ctx)
  const launched = await pi.tools.subagent.execute(
    "t1",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    ctx
  )
  const partials = []
  const pending = pi.tools.wait_for_jobs.execute(
    "t2",
    { jobIds: [launched.details.jobId] },
    undefined,
    (update) => partials.push(update),
    ctx
  )
  await waitUntil(() => partials.length === 1)
  assert.equal(partials.length, 1)

  await options.runner.last.emitExit({ state: "completed", resultSummary: "done" })
  const result = await pending
  assert.equal(result.details.reason, "settled")
  assert.equal(result.details.jobs[0].alias, launched.details.alias)
  assert.ok(partials.length >= 2)
  assert.doesNotMatch(result.content[0].text, /done/)
})

test("aborting wait_for_jobs never cancels the child", async (t) => {
  const { pi, options } = setupExtension(t)
  const ctx = makeCtx("p1")
  await start(pi, ctx)
  const launched = await pi.tools.subagent.execute(
    "t1",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    ctx
  )
  const controller = new AbortController()
  const pending = pi.tools.wait_for_jobs.execute(
    "t2",
    { jobIds: [launched.details.jobId] },
    controller.signal,
    undefined,
    ctx
  )
  await Promise.resolve()
  controller.abort()
  const result = await pending

  assert.equal(result.details.reason, "aborted")
  assert.equal(options.runner.last.cancelled, 0)
  assert.equal(options.runner.last.exited, false)
})

test("wait_for_jobs returns validation errors for unknown and cross-parent IDs", async (t) => {
  const { pi } = setupExtension(t)
  const ctx = makeCtx("p1")
  await start(pi, ctx)
  const unknown = await pi.tools.wait_for_jobs.execute(
    "t1",
    { jobIds: ["missing"] },
    undefined,
    undefined,
    ctx
  )
  assert.equal(unknown.isError, true)
  assert.match(unknown.content[0].text, /missing/)

  const other = makeCtx("p2")
  const foreign = await pi.tools.subagent.execute(
    "t2",
    { description: "other", prompt: "do it" },
    undefined,
    undefined,
    other
  )
  const crossed = await pi.tools.wait_for_jobs.execute(
    "t3",
    { jobIds: [foreign.details.jobId] },
    undefined,
    undefined,
    ctx
  )
  assert.equal(crossed.isError, true)
  // A foreign job is indistinguishable from an unknown one.
  assert.match(crossed.content[0].text, /unknown job IDs/)
})

test("goal mode continues unfinished work and stops at the completion marker", async (t) => {
  const { pi } = setupExtension(t, { goalMaxContinuations: 3 })
  const ctx = createTuiCtx("p1")
  await start(pi, ctx)
  await startGoal(pi, ctx, "finish both phases")
  assert.equal(pi.sentMessages.length, 1)
  assert.equal(pi.sentMessages[0].message.customType, "omagents-goal")

  const beforeSettle = pi.handlers.get("agent_before_settle")
  const boundary = (text) => ({
    entries: [],
    outcome: "completed",
    context: {
      canContinue: true,
      llmMessages: [{ role: "assistant", content: [{ type: "text", text }] }],
    },
  })
  const continued = await beforeSettle(boundary("Phase 1 is done; Phase 2 remains."), ctx)
  assert.equal(continued.continue, true)
  assert.equal(continued.entries[0].customType, "omagents-goal-continuation")
  assert.equal(pi.sentMessages.length, 1, "continuation is returned, not sent as a second wake")

  assert.equal(
    await beforeSettle(boundary("Both phases are verified.\n<!-- OMAGENTS_GOAL_COMPLETE -->"), ctx),
    undefined
  )
  assert.equal(
    await beforeSettle(boundary("Unexpected extra summary"), ctx),
    undefined,
    "a completed goal never restarts itself"
  )
})

test("a busy goal activates from its steered context and continues", async (t) => {
  const { pi } = setupExtension(t)
  const ctx = createTuiCtx("p1")
  await start(pi, ctx)
  await pi.commands.goal.handler("finish a busy goal", ctx)
  await pi.handlers.get("context")({ messages: [pi.sentMessages[0].message] }, ctx)
  const continued = await pi.handlers.get("agent_before_settle")(
    {
      entries: [],
      outcome: "completed",
      context: {
        canContinue: true,
        llmMessages: [{ role: "assistant", content: [{ type: "text", text: "work remains" }] }],
      },
    },
    ctx
  )
  assert.equal(continued.continue, true)
})

test("a goal yields to live lanes and resumes after their outcomes", async (t) => {
  const { pi, options } = setupExtension(t)
  const ctx = createTuiCtx("p1")
  await start(pi, ctx)
  await pi.tools.subagent.execute(
    "lane",
    { description: "scan", prompt: "work" },
    undefined,
    undefined,
    ctx
  )
  await startGoal(pi, ctx, "integrate the result")
  const beforeSettle = pi.handlers.get("agent_before_settle")
  const boundary = (text) => ({
    entries: [],
    outcome: "completed",
    context: {
      canContinue: true,
      llmMessages: [{ role: "assistant", content: [{ type: "text", text }] }],
    },
  })
  assert.equal(await beforeSettle(boundary("The lane is running"), ctx), undefined)
  await options.runner.last.emitExit({ state: "completed", resultSummary: "done" })
  const continued = await beforeSettle(boundary("Integrate the completed lane"), ctx)
  assert.equal(continued.continue, true)
})

test("an aborted goal is cancelled at agent_settled and cannot resume", async (t) => {
  const { pi } = setupExtension(t)
  const ctx = createTuiCtx("p1")
  await start(pi, ctx)
  await startGoal(pi, ctx, "finish the task")
  await pi.handlers.get("agent_settled")({ aborted: true }, ctx)
  const continued = await pi.handlers.get("agent_before_settle")(
    {
      entries: [],
      outcome: "completed",
      context: {
        canContinue: true,
        llmMessages: [{ role: "assistant", content: [{ type: "text", text: "resume" }] }],
      },
    },
    ctx
  )
  assert.equal(continued, undefined)
})

test("a busy parent uses the Board note without a custom wake", async (t) => {
  const { pi, options } = setupExtension(t)
  const ctx = makeCtx("p1", { mode: "tui" })
  await start(pi, ctx)
  await pi.handlers.get("agent_start")({}, ctx)
  await pi.tools.subagent.execute(
    "t1",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    ctx
  )
  await options.runner.last.emitExit({ state: "completed", resultSummary: "done" })
  assert.equal(pi.sentMessages.length, 0)

  const injected = await pi.handlers.get("context")({ messages: [] }, ctx)
  assert.match(JSON.stringify(injected.messages), /Result: done/)
  await pi.handlers.get("agent_settled")({ aborted: false }, ctx)
  assert.equal(pi.sentMessages.length, 0)
})

test("agent_settled coalesces pending outcomes into one lightweight wake", async (t) => {
  const { pi, options } = setupExtension(t)
  const ctx = makeCtx("p1", { mode: "tui" })
  await start(pi, ctx)
  await pi.handlers.get("agent_start")({}, ctx)
  for (const description of ["first", "second"]) {
    await pi.tools.subagent.execute(
      description,
      { description, prompt: "do it" },
      undefined,
      undefined,
      ctx
    )
  }
  await options.runner.started[0].emitExit({ state: "completed", resultSummary: "secret one" })
  await options.runner.started[1].emitExit({ state: "failed", error: "secret two" })
  assert.equal(pi.sentMessages.length, 0)

  await pi.handlers.get("agent_settled")({ aborted: false }, ctx)
  assert.equal(pi.sentMessages.length, 1)
  const { message, options: delivery } = pi.sentMessages[0]
  assert.equal(message.customType, "omagents-board-wakeup")
  assert.match(message.content, /pi-1 completed/)
  assert.match(message.content, /pi-2 failed/)
  assert.match(message.content, /not a new user instruction/i)
  assert.doesNotMatch(message.content, /secret one|secret two/)
  assert.deepEqual(delivery, { deliverAs: "steer", triggerTurn: true })

  await pi.handlers.get("agent_settled")({ aborted: false }, ctx)
  assert.equal(pi.sentMessages.length, 1)
})

test("an idle TUI parent wakes immediately on settlement", async (t) => {
  const { pi, options } = setupExtension(t)
  const ctx = makeCtx("p1", { mode: "tui" })
  await start(pi, ctx)
  await pi.handlers.get("agent_start")({}, ctx)
  await pi.tools.subagent.execute(
    "t1",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    ctx
  )
  await pi.handlers.get("agent_settled")({ aborted: false }, ctx)
  await options.runner.last.emitExit({ state: "completed", resultSummary: "done" })
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(pi.sentMessages.length, 1)
  await pi.handlers.get("agent_settled")({ aborted: false }, ctx)
  assert.equal(pi.sentMessages.length, 1)
})

test("non-TUI sessions never wake automatically", async (t) => {
  const { pi, options } = setupExtension(t)
  const ctx = makeCtx("p1", { mode: "print" })
  await start(pi, ctx)
  await pi.handlers.get("agent_start")({}, ctx)
  const launched = await pi.tools.subagent.execute(
    "t1",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    ctx
  )
  await options.runner.last.emitExit({ state: "completed", resultSummary: "done" })
  await pi.handlers.get("agent_settled")({ aborted: false }, ctx)

  assert.equal(pi.sentMessages.length, 0)
  const status = statusOf(
    await pi.tools.parallel_status.execute("t2", {}, undefined, undefined, ctx)
  )
  assert.equal(status.pendingOutcomes, 1)
  assert.equal(status.tasks[0].id, launched.details.jobId)
})

test("a failed wake keeps outcomes pending for passive delivery", async (t) => {
  const { pi, options } = setupExtension(t)
  const errors = t.mock.method(console, "error", () => {})
  pi.sendMessage = () => {
    throw new Error("wake failed")
  }
  const ctx = makeCtx("p1", { mode: "tui" })
  await start(pi, ctx)
  await pi.handlers.get("agent_start")({}, ctx)
  await pi.tools.subagent.execute(
    "t1",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    ctx
  )
  await options.runner.last.emitExit({ state: "completed", resultSummary: "done" })
  await pi.handlers.get("agent_settled")({ aborted: false }, ctx)

  const injected = await pi.handlers.get("context")({ messages: [] }, ctx)
  assert.match(JSON.stringify(injected.messages), /Result: done/)
  assert.equal(errors.mock.callCount(), 0, "a failed wake never prints")
  await pi.commands.ps.handler("", ctx)
  assert.ok(
    ctx.notices.some(([text]) => /wake unavailable/i.test(text)),
    "the wake failure stays visible on demand"
  )
})

test("context injects one complete outcome block and then marks it injected", async (t) => {
  const { pi, options } = setupExtension(t)
  const ctx = makeCtx("p1")
  await start(pi, ctx)

  await pi.tools.subagent.execute(
    "t1",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    ctx
  )
  await options.runner.last.emitExit({ state: "completed", resultSummary: "done" })

  const first = await pi.handlers.get("context")(
    {
      messages: [{ role: "user", content: [{ type: "text", text: "carry on" }] }],
    },
    ctx
  )
  const text = first.messages.map((message) => JSON.stringify(message)).join("\n")
  assert.match(text, /omagents:pi-routing-contract/)
  assert.match(text, /#### Pending outcomes/)
  assert.match(text, /Result: done/)
  assert.match(text, /no acknowledgement boundary/)
  assert.match(text, /wait_for_jobs/)
  assert.match(text, /end the turn/i)
  assert.match(text, /wake/i)
  assert.match(text, /in TUI/i)
  assert.ok(text.includes("otherwise call `wait_for_jobs` before ending the turn"))
  assert.match(text, /sleep/)

  const status = statusOf(
    await pi.tools.parallel_status.execute("t2", {}, undefined, undefined, ctx)
  )
  assert.equal(status.pendingOutcomes, 0)
  assert.equal(status.tasks[0].notificationState, "injected")
  assert.notEqual(status.tasks[0].notificationState, "acknowledged")

  const second = await pi.handlers.get("context")({ messages: first.messages }, ctx)
  assert.equal(second, undefined)
})

test("cancellation returns the current record and settles only after exit", async (t) => {
  const { pi, options } = setupExtension(t)
  const ctx = makeCtx("p1")
  await start(pi, ctx)

  const launched = await pi.tools.subagent.execute(
    "t1",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    ctx
  )
  const cancelled = await pi.tools.cancel_task.execute(
    "t2",
    { jobId: launched.details.jobId },
    undefined,
    undefined,
    ctx
  )

  assert.match(cancelled.content[0].text, /cancelling/)
  assert.equal(cancelled.details.executionState, "cancelling")
  assert.equal(options.runner.last.cancelled, 1)

  await pi.tools.cancel_task.execute(
    "t3",
    { jobId: launched.details.jobId },
    undefined,
    undefined,
    ctx
  )
  assert.equal(options.runner.last.cancelled, 1, "a repeated cancellation sends no second signal")

  await options.runner.last.emitExit({ state: "cancelled" })
  const status = statusOf(
    await pi.tools.parallel_status.execute("t4", {}, undefined, undefined, ctx)
  )
  assert.equal(status.tasks[0].executionState, "cancelled")
})

test("an unknown job is an error, not a fabricated cancellation", async (t) => {
  const { pi } = setupExtension(t)
  const ctx = makeCtx("p1")
  await start(pi, ctx)

  const result = await pi.tools.cancel_task.execute(
    "t1",
    { jobId: "missing" },
    undefined,
    undefined,
    ctx
  )
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /Unknown job/)
})

test("cancel_task on a finished job reports that no signal was sent", async (t) => {
  const { pi, options } = setupExtension(t)
  const ctx = makeCtx("p1")
  await start(pi, ctx)

  const launched = await pi.tools.subagent.execute(
    "t1",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    ctx
  )
  await options.runner.last.emitExit({ state: "completed", resultSummary: "done" })
  const result = await pi.tools.cancel_task.execute(
    "t2",
    { jobId: launched.details.jobId },
    undefined,
    undefined,
    ctx
  )

  assert.equal(result.details.executionState, "completed")
  assert.match(result.content[0].text, /no cancellation signal was sent/i)
  assert.equal(options.runner.last.cancelled, 0)
})

test("/ps prints the calling session's human roster without a model prompt", async (t) => {
  const { pi, options } = setupExtension(t)
  const ctx = makeCtx("p1")
  await start(pi, ctx)

  await pi.tools.subagent.execute(
    "t1",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    ctx
  )
  await options.runner.last.emitExit({ state: "completed", resultSummary: "done" })

  await pi.commands.ps.handler("", ctx)
  assert.equal(ctx.notices.length, 1)
  assert.match(ctx.notices[0][0], /Roster/)
  assert.match(ctx.notices[0][0], /Subagents/)
  assert.match(ctx.notices[0][0], /pi-1/)
  assert.match(ctx.notices[0][0], /Outcomes/)

  const other = makeCtx("p2")
  await pi.commands.ps.handler("", other)
  assert.equal(other.notices[0][0], "No background tasks.")
})

/** Seed a live same-session owner so the next opener is read-only. */
function seedUnresolvedRecovery(configDir) {
  const directory = path.join(configDir, "omagents", "sessions", "p1")
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(
    path.join(directory, "session.lock"),
    `${JSON.stringify({ v: 1, pid: process.pid, token: "live-owner", startedAt: new Date().toISOString() })}\n`
  )
}

test("an isolated board stays silent and explains itself on demand", async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-extension-"))
  fs.mkdirSync(path.join(configDir, "omagents"), { recursive: true })
  seedUnresolvedRecovery(configDir)

  const errorSpy = t.mock.method(console, "error", () => {})
  const { pi } = setupExtension(t, { configDir })
  const ctx = makeCtx("p1")

  await start(pi, ctx)
  await start(pi, ctx)
  assert.equal(errorSpy.mock.callCount(), 0, "startup writes nothing to stderr")
  assert.equal(ctx.statuses.omagents, "board: in-memory")

  await pi.commands.ps.handler("", ctx)
  assert.match(ctx.notices[0][0], /Session Board degraded/)
  assert.match(ctx.notices[0][0], /may not be durable/)
  assert.match(ctx.notices[0][0], /ERR_PI_SESSION_READ_ONLY/)
})

test("an unusable config directory stays silent and reports on demand", async (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-extension-"))
  t.after(() => removePiTempProfile(parent))
  const configDir = path.join(parent, "not-a-directory")
  fs.writeFileSync(configDir, "blocked")

  const errorSpy = t.mock.method(console, "error", () => {})
  const { pi } = setupExtension(t, { configDir, claimRetryDelays: [] })
  const ctx = makeCtx("p1")

  await start(pi, ctx)
  await start(pi, ctx)
  assert.equal(errorSpy.mock.callCount(), 0, "startup writes nothing to stderr")
  assert.equal(ctx.statuses.omagents, "board: in-memory")

  const launched = await pi.tools.subagent.execute(
    "t1",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    ctx
  )
  assert.equal(launched.details.executionState, "running")

  await pi.commands.ps.handler("", ctx)
  assert.match(ctx.notices[0][0], /Session Board degraded/)
  assert.match(ctx.notices[0][0], /could not be opened/)
  assert.match(ctx.notices[0][0], /ENOTDIR/)
})

test("a child role keeps skills and MCP but registers no board tools or command", async (t) => {
  const { pi } = setupExtension(t, {
    env: {
      PATH: process.env.PATH,
      OMAGENTS_SEARCH_PROVIDER: "auto",
      OMAGENTS_PI_ROLE: "subagent",
    },
  })
  const ctx = makeCtx("child")
  await start(pi, ctx)

  assert.deepEqual(Object.keys(pi.tools), [])
  assert.deepEqual(Object.keys(pi.commands), [])
  assert.ok(pi.registered.websearch)

  const started = await pi.handlers.get("before_agent_start")(
    { systemPrompt: "base", messageType: "user" },
    ctx
  )
  assert.match(started.systemPrompt, /Do all work inline/)
  assert.doesNotMatch(started.systemPrompt, /Default to delegation/)

  const injected = await pi.handlers.get("context")({ messages: [] }, ctx)
  assert.match(injected.messages[0].content[0].text, /omagents:pi-routing-contract/)
})

test("session shutdown interrupts live jobs and clears the instance", async (t) => {
  const { pi, options } = setupExtension(t)
  const ctx = makeCtx("p1")
  await start(pi, ctx)

  await pi.tools.subagent.execute(
    "t1",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    ctx
  )
  assert.equal(options.runner.last.cancelled, 0)

  await pi.handlers.get("session_shutdown")({ reason: "quit" }, ctx)

  const status = statusOf(
    await pi.tools.parallel_status.execute("t2", {}, undefined, undefined, ctx)
  )
  assert.equal(status.tasks[0].executionState, "interrupted")
  assert.match(status.tasks[0].error.message, /HOST_RESTARTED/)
})

test("Core stays the only rendering source; the extension imports no Pi packages", () => {
  const source = fs.readFileSync(new URL("../src/extension.js", import.meta.url), "utf8")
  assert.doesNotMatch(source, /@earendil-works/)
  assert.match(source, /from "@omagents\/core"/)
  assert.equal(core.listSkillDefinitions({ host: "pi" }).length, 31)
})

test("resources_discover skips a skill already provided by a user-level Pi skill", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-home-"))
  t.after(() => removePiTempProfile(home))
  const skillDir = path.join(home, ".agents", "skills", "officecli")
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: officecli\ndescription: Official officecli skill.\n---\n"
  )

  const { pi } = setupExtension(t, { home })
  const ctx = makeCtx("s1", {
    cwd: path.join(home, "project"),
    isProjectTrusted: () => false,
  })
  const discovered = await pi.handlers.get("resources_discover")(
    { cwd: ctx.cwd, reason: "startup" },
    ctx
  )

  assert.equal(fs.existsSync(path.join(discovered.skillPaths[0], "officecli")), false)
  assert.equal(
    fs.existsSync(path.join(discovered.skillPaths[0], "brainstorming", "SKILL.md")),
    true
  )
})

test("resources_discover respects project skills only in a trusted project", async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-project-"))
  t.after(() => removePiTempProfile(project))
  fs.mkdirSync(path.join(project, ".git"), { recursive: true })
  const skillDir = path.join(project, ".pi", "skills", "refactor")
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: refactor\ndescription: Project refactor skill.\n---\n"
  )

  const { pi } = setupExtension(t)
  const untrustedCtx = makeCtx("s1", { cwd: project, isProjectTrusted: () => false })
  const untrusted = await pi.handlers.get("resources_discover")(
    { cwd: project, reason: "startup" },
    untrustedCtx
  )
  assert.equal(fs.existsSync(path.join(untrusted.skillPaths[0], "refactor", "SKILL.md")), true)

  const trustedCtx = makeCtx("s2", { cwd: project, isProjectTrusted: () => true })
  const trusted = await pi.handlers.get("resources_discover")(
    { cwd: project, reason: "startup" },
    trustedCtx
  )
  assert.equal(fs.existsSync(path.join(trusted.skillPaths[0], "refactor")), false)
  assert.equal(fs.existsSync(path.join(trusted.skillPaths[0], "brainstorming", "SKILL.md")), true)
})

test("cancel_task authorizes before sending any cancellation signal", async (t) => {
  const { pi, options } = setupExtension(t)
  const owner = makeCtx("owner-parent")
  await start(pi, owner)
  const launched = await pi.tools.subagent.execute(
    "t1",
    { description: "owned work", prompt: "do it" },
    undefined,
    undefined,
    owner
  )

  const foreign = makeCtx("foreign-parent")
  const denied = await pi.tools.cancel_task.execute(
    "t2",
    { jobId: launched.details.jobId },
    undefined,
    undefined,
    foreign
  )
  assert.equal(denied.isError, true)
  assert.match(denied.content[0].text, /Unknown job/)
  assert.equal(options.runner.started[0].cancelled, 0, "no signal reaches a foreign job")

  const status = statusOf(
    await pi.tools.parallel_status.execute("t3", {}, undefined, undefined, owner)
  )
  assert.equal(
    status.tasks.find((job) => job.id === launched.details.jobId).executionState,
    "interrupted"
  )
})

test("cancel_task fails closed when post-cancellation authorization is revoked", async (t) => {
  const core = await import("@omagents/core")
  let projections = 0
  const fragileCore = {
    ...core,
    view(job, invocation, options) {
      projections += 1
      if (projections > 1) throw new Error("authorization revoked")
      return core.view(job, invocation, options)
    },
  }
  const { pi, options } = setupExtension(t, { core: fragileCore })
  const owner = makeCtx("owner-parent")
  await start(pi, owner)
  const launched = await pi.tools.subagent.execute(
    "t1",
    { description: "owned work", prompt: "do it" },
    undefined,
    undefined,
    owner
  )

  const cancelled = await pi.tools.cancel_task.execute(
    "t2",
    { jobId: launched.details.jobId },
    undefined,
    undefined,
    owner
  )
  assert.equal(cancelled.isError, true)
  assert.match(cancelled.content[0].text, /Unknown job/)
  assert.equal(projections, 2, "the response is re-projected after the side effect")
  // The mutation itself was authorized before the side effect.
  assert.equal(options.runner.started[0].cancelled, 1)
})

test("context emits versioned request-manifest evidence at the request tail", async (t) => {
  const manifests = []
  const runner = Object.assign(createFakeRunner(), {
    supervisorCapabilities: { group: true, direct: false, supported: true },
  })
  const { pi, options } = setupExtension(t, {
    hostVersion: "1.12.4",
    platform: "linux",
    runner,
    onRequestManifest: (manifest) => manifests.push(manifest),
  })
  const ctx = makeCtx("p1")
  await start(pi, ctx)
  await pi.handlers.get("resources_discover")({ cwd: ctx.cwd }, ctx)

  await pi.tools.subagent.execute(
    "t1",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    ctx
  )
  await options.runner.last.emitExit({ state: "completed", resultSummary: "done" })

  const history = [{ role: "user", content: [{ type: "text", text: "carry on" }] }]
  const first = await pi.handlers.get("context")({ messages: history }, ctx)
  const firstManifest = manifests.at(-1)

  assert.equal(firstManifest.schemaVersion, 1)
  assert.equal(firstManifest.parts.host, "pi")
  assert.equal(firstManifest.parts.hostVersion, "1.12.4")
  assert.equal(firstManifest.parts.board.placement, "request-tail")
  assert.equal(firstManifest.parts.board.injected, true)
  assert.equal(firstManifest.parts.lifecycle.cancel, "supported")
  assert.equal(firstManifest.parts.lifecycle.continuation, "supported")
  assert.equal(firstManifest.parts.lifecycle.input, "unsupported")
  assert.equal(firstManifest.parts.request.messageCount, first.messages.length)
  assert.equal(firstManifest.parts.skills.version, "9.9.9")
  assert.equal(firstManifest.parts.skills.count, 31)
  assert.ok(firstManifest.parts.mcp.servers.includes("websearch"))
  assert.match(firstManifest.parts.workspace.identity, /^[0-9a-f]{64}$/)
  assert.equal(firstManifest.parts.contract.marker, CONTRACT_MARKER)
  assert.equal(firstManifest.parts.contract.version, 7)
  assert.equal(
    firstManifest.parts.contract.hash,
    createHash("sha256").update(buildPiContract()).digest("hex"),
    "the contract hash covers exactly the resident text Pi injects"
  )
  assert.ok(!JSON.stringify(firstManifest).includes(ctx.cwd), "the cwd is only hashed")
  assert.ok(!JSON.stringify(firstManifest).includes("done"), "outcome text is only hashed")

  // The Board note is now injected, so the next request carries no note. The
  // stable prefix never moves and only the request tail changes.
  const second = await pi.handlers.get("context")({ messages: history }, ctx)
  const secondManifest = manifests.at(-1)
  assert.equal(second.messages.length, first.messages.length)
  assert.ok(!JSON.stringify(second.messages).includes("Result: done"))
  assert.equal(secondManifest.parts.board.injected, false)
  assert.equal(
    secondManifest.parts.request.prefixHash,
    firstManifest.parts.request.prefixHash,
    "the cached history prefix survives a Board update"
  )
  assert.notEqual(secondManifest.parts.request.tailHash, firstManifest.parts.request.tailHash)
})

test("a real extension restart preserves request identity and catalog evidence", async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-restart-"))
  t.after(() => removePiTempProfile(configDir))
  const env = { PATH: process.env.PATH, OMAGENTS_SEARCH_PROVIDER: "auto" }
  const runner = () =>
    Object.assign(createFakeRunner(), {
      supervisorCapabilities: { group: true, direct: false, supported: true },
    })
  const history = () => [{ role: "user", content: [{ type: "text", text: "carry on" }] }]

  const runInstance = async (cwd) => {
    const { default: factory } = await import(
      `${pathToFileURL(EXTENSION_PATH).href}?restart=${Math.random()}`
    )
    const pi = createFakePi()
    const manifests = []
    factory(pi, {
      configDir,
      version: "9.9.9",
      env,
      // Keep discovery hermetic: a real `~/.agents/skills` entry would reserve a
      // name and change the exposed catalog.
      home: path.join(configDir, "home"),
      cwd: path.join(configDir, "workspace"),
      runner: runner(),
      hostVersion: "1.12.4",
      platform: "linux",
      onRequestManifest: (manifest) => manifests.push(manifest),
    })
    const ctx = makeCtx("p1", { cwd })
    await pi.handlers.get("session_start")({ reason: "startup" }, ctx)
    const discovered = await pi.handlers.get("resources_discover")({ cwd }, ctx)
    const injected = await pi.handlers.get("context")({ messages: history() }, ctx)
    return {
      pi,
      manifests,
      discovered,
      injected,
      shutdown: async () => {
        await pi.handlers.get("session_shutdown")({ reason: "quit" }, makeCtx("cleanup"))
      },
    }
  }

  const cwd = path.resolve("/tmp/omagents-pi-restart-work")
  const first = await runInstance(cwd)
  let firstManifest
  let firstMessages
  try {
    firstManifest = first.manifests.at(-1)
    firstMessages = first.injected.messages
    assert.equal(materializedSkillCount(first.discovered.skillPaths), 31)
    assert.ok(first.pi.registered.websearch, "MCP registration happens at load")
  } finally {
    await first.shutdown()
  }

  // A fresh module instance, a fresh extension, a reopened Board and a fresh
  // skill/MCP registration over the same durable inputs.
  const second = await runInstance(cwd)
  let secondManifest
  let secondMessages
  try {
    secondManifest = second.manifests.at(-1)
    secondMessages = second.injected.messages
    assert.equal(materializedSkillCount(second.discovered.skillPaths), 31)
    assert.ok(second.pi.registered.websearch, "MCP is registered again after restart")
  } finally {
    await second.shutdown()
  }

  assert.deepEqual(secondManifest.parts, firstManifest.parts)
  assert.equal(secondManifest.hash, firstManifest.hash)
  assert.deepEqual(providerVisible(secondMessages), providerVisible(firstMessages))
  assert.equal(firstManifest.parts.skills.version, "9.9.9")
  assert.equal(firstManifest.parts.skills.count, 31)
  assert.deepEqual(
    firstManifest.parts.mcp.servers,
    Object.keys(first.pi.registered).sort(),
    "MCP evidence matches the servers actually registered"
  )
  assert.equal(firstManifest.parts.lifecycle.continuation, "supported")
  assert.equal(firstManifest.parts.lifecycle.input, "unsupported")
  assert.equal(firstManifest.parts.lifecycle.cancel, "supported")
  assert.match(firstManifest.parts.workspace.identity, /^[0-9a-f]{64}$/)

  // The real cwd identity follows the host; a different cwd is different evidence.
  const elsewhere = await runInstance(path.resolve("/tmp/omagents-pi-restart-other"))
  try {
    const manifest = elsewhere.manifests.at(-1)
    assert.notEqual(manifest.parts.workspace.identity, firstManifest.parts.workspace.identity)
    assert.equal(manifest.parts.contract.hash, firstManifest.parts.contract.hash)
  } finally {
    await elsewhere.shutdown()
  }
})

test("real skill discovery changes catalog evidence without moving the request prefix", async (t) => {
  const manifests = []
  const { pi } = setupExtension(t, {
    hostVersion: "1.12.4",
    platform: "linux",
    onRequestManifest: (manifest) => manifests.push(manifest),
  })
  const ctx = makeCtx("p1")
  const history = [{ role: "user", content: [{ type: "text", text: "carry on" }] }]
  await start(pi, ctx)

  const before = await pi.handlers.get("context")({ messages: history }, ctx)
  const beforeManifest = manifests.at(-1)
  assert.equal(beforeManifest.parts.skills, "unknown")
  assert.notEqual(beforeManifest.parts.mcp, "unknown")
  assert.deepEqual(
    beforeManifest.parts.mcp.servers,
    Object.keys(pi.registered).sort(),
    "MCP evidence matches the real registration before skill loading"
  )

  const discovered = await pi.handlers.get("resources_discover")({ cwd: ctx.cwd }, ctx)
  assert.equal(materializedSkillCount(discovered.skillPaths), 31)

  const after = await pi.handlers.get("context")({ messages: history }, ctx)
  const afterManifest = manifests.at(-1)
  assert.deepEqual(afterManifest.parts.skills, { version: "9.9.9", count: 31 })
  assert.equal(
    afterManifest.parts.request.prefixHash,
    beforeManifest.parts.request.prefixHash,
    "loading the catalog never moves the request prefix"
  )
  assert.equal(afterManifest.parts.request.tailHash, beforeManifest.parts.request.tailHash)
  assert.deepEqual(providerVisible(after.messages), providerVisible(before.messages))
  assert.deepEqual(afterManifest.parts.mcp, beforeManifest.parts.mcp)
})

test("a partial skill materialization failure reduces only the exposed count", async (t) => {
  t.mock.method(console, "error", () => {})
  const fragileCore = {
    ...core,
    renderSkillForHost(definition, host) {
      if (definition.id === "brainstorming") throw new Error("render failed")
      return core.renderSkillForHost(definition, host)
    },
  }
  const manifests = []
  const { pi } = setupExtension(t, {
    core: fragileCore,
    hostVersion: "1.12.4",
    platform: "linux",
    onRequestManifest: (manifest) => manifests.push(manifest),
  })
  const ctx = makeCtx("p1")
  await start(pi, ctx)
  const discovered = await pi.handlers.get("resources_discover")({ cwd: ctx.cwd }, ctx)
  await pi.handlers.get("context")({ messages: [{ role: "user", content: "hi" }] }, ctx)

  const manifest = manifests.at(-1)
  assert.equal(materializedSkillCount(discovered.skillPaths), 30)
  assert.ok(
    !fs.existsSync(path.join(discovered.skillPaths[0], "brainstorming", "SKILL.md")),
    "a failed skill is not part of the materialized catalog"
  )
  assert.deepEqual(manifest.parts.skills, { version: "9.9.9", count: 30 })
})

test("an aggregate MCP registration failure reports unknown instead of an empty catalog", async (t) => {
  t.mock.method(console, "error", () => {})
  const pi = createFakePi()
  pi.registerMcpServer = () => {
    throw new Error("registration unavailable")
  }
  const manifests = []
  setupExtension(t, {
    pi,
    hostVersion: "1.12.4",
    platform: "linux",
    onRequestManifest: (manifest) => manifests.push(manifest),
  })
  const ctx = makeCtx("p1")
  await start(pi, ctx)
  await pi.handlers.get("context")({ messages: [{ role: "user", content: "hi" }] }, ctx)

  assert.deepEqual(Object.keys(pi.registered), [], "no server was registered")
  assert.equal(manifests.at(-1).parts.mcp, "unknown")

  // A host without the registration surface is equally unproven.
  const withoutApi = createFakePi()
  delete withoutApi.registerMcpServer
  const noApiManifests = []
  setupExtension(t, {
    pi: withoutApi,
    hostVersion: "1.12.4",
    platform: "linux",
    onRequestManifest: (manifest) => noApiManifests.push(manifest),
  })
  const noApiCtx = makeCtx("p2")
  await withoutApi.handlers.get("session_start")({ reason: "startup" }, noApiCtx)
  await withoutApi.handlers.get("context")(
    { messages: [{ role: "user", content: "hi" }] },
    noApiCtx
  )
  assert.equal(noApiManifests.at(-1).parts.mcp, "unknown")
})

test("request prefixes survive marquee ticks and queued Board transitions", async (t) => {
  const timers = createFakeWidgetTimers()
  const manifests = []
  const { pi } = setupExtension(t, {
    waitTimers: timers,
    onRequestManifest: (manifest) => manifests.push(manifest),
  })
  const ctx = createTuiCtx("p1")
  await start(pi, ctx)
  const launched = await pi.tools.subagent.execute(
    "prefix-launch",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    ctx
  )
  const history = [{ role: "user", content: [{ type: "text", text: "same history" }] }]
  await pi.handlers.get("context")({ messages: history }, ctx)
  const first = manifests.at(-1)
  timers.tick()
  await pi.handlers.get("context")({ messages: history }, ctx)
  const ticked = manifests.at(-1)
  await pi.tools.send_message.execute(
    "prefix-follow-up",
    { agent: launched.details.jobId, message: "next" },
    undefined,
    undefined,
    ctx
  )
  await pi.handlers.get("context")({ messages: history }, ctx)
  const queued = manifests.at(-1)
  assert.equal(first.parts.request.prefixHash, ticked.parts.request.prefixHash)
  assert.equal(first.parts.request.prefixHash, queued.parts.request.prefixHash)
  assert.equal(first.parts.board.hash, ticked.parts.board.hash)
  assert.notEqual(first.parts.request.tailHash, queued.parts.request.tailHash)
  assert.equal(queued.parts.board.atTail, true)
})

test("a Pi child-session request hashes the same resident contract and no Board note", async (t) => {
  const manifests = []
  const runner = Object.assign(createFakeRunner(), {
    supervisorCapabilities: { group: true, direct: false, supported: true },
  })
  const { pi } = setupExtension(t, {
    env: { PATH: process.env.PATH, OMAGENTS_SEARCH_PROVIDER: "auto", OMAGENTS_PI_ROLE: "subagent" },
    runner,
    hostVersion: "1.12.4",
    platform: "linux",
    onRequestManifest: (manifest) => manifests.push(manifest),
  })
  const ctx = makeCtx("child-1")
  await start(pi, ctx)
  await pi.handlers.get("resources_discover")({ cwd: ctx.cwd }, ctx)
  const injected = await pi.handlers.get("context")(
    { messages: [{ role: "user", content: [{ type: "text", text: "child turn" }] }] },
    ctx
  )
  const manifest = manifests.at(-1)

  assert.deepEqual(injected.messages.length, 2, "contract plus the child request")
  assert.ok(!JSON.stringify(injected.messages).includes("Background Job Board"))
  assert.equal(
    manifest.parts.contract.hash,
    createHash("sha256")
      .update(buildPiContract({ child: true }))
      .digest("hex")
  )
  assert.equal(manifest.parts.contract.marker, CONTRACT_MARKER)
  assert.equal(manifest.parts.board.injected, false)
  assert.equal(manifest.parts.board.atTail, true)
  assert.equal(manifest.parts.lifecycle.continuation, "unsupported")
  assert.equal(manifest.parts.lifecycle.input, "unsupported")
  assert.deepEqual(manifest.parts.skills, { version: "9.9.9", count: 31 })
})

test("parallel_status only ever returns the calling parent's jobs", async (t) => {
  const { pi } = setupExtension(t)
  const owner = makeCtx("owner-parent")
  await start(pi, owner)
  const launched = await pi.tools.subagent.execute(
    "t1",
    { description: "owned work", prompt: "do it" },
    undefined,
    undefined,
    owner
  )

  const own = statusOf(
    await pi.tools.parallel_status.execute("t2", {}, undefined, undefined, owner)
  )
  assert.deepEqual(
    own.tasks.map((job) => job.id),
    [launched.details.jobId]
  )

  const foreign = makeCtx("foreign-parent")
  const denied = statusOf(
    await pi.tools.parallel_status.execute("t3", {}, undefined, undefined, foreign)
  )
  assert.equal(denied.total, 0)
  assert.deepEqual(denied.tasks, [])
  assert.equal(JSON.stringify(denied).includes(launched.details.jobId), false)
})

test("a host Board failure never leaks URLs, credentials, or physical paths", async (t) => {
  const configDir = path.join(os.tmpdir(), "home-secret-project-job-board.json")
  fs.writeFileSync(configDir, "not a directory")
  t.after(() => fs.rmSync(configDir, { force: true }))
  const { pi } = setupExtension(t, { configDir })
  const ctx = makeCtx("p1")
  await start(pi, ctx)
  const result = await pi.tools.parallel_status.execute("t1", {}, undefined, undefined, ctx)
  const text = result.content.map((part) => part.text).join("\n")
  assert.equal(text.includes("sup3r-s3cret-token"), false, text)
  assert.equal(text.includes("api.example.com"), false, text)
  assert.equal(text.includes("/home/secret"), false, text)
  assert.match(text, /session|Board|memory|degraded/i)
})

test("a healthy session leaves stderr and the footer clean", async (t) => {
  const errors = t.mock.method(console, "error", () => {})
  const { pi } = setupExtension(t)
  const ctx = makeCtx("p1")

  await start(pi, ctx)
  await pi.handlers.get("resources_discover")({ cwd: ctx.cwd }, ctx)
  await pi.handlers.get("context")({ messages: [{ role: "user", content: "hi" }] }, ctx)

  assert.equal(errors.mock.callCount(), 0, "nothing is ever printed at startup")
  assert.equal(ctx.statuses.omagents, undefined, "a healthy footer carries no chip")
})

test("parallel_status carries the Board's persistence mode", async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-extension-"))
  fs.mkdirSync(path.join(configDir, "omagents"), { recursive: true })
  seedUnresolvedRecovery(configDir)
  const { pi } = setupExtension(t, { configDir })
  const ctx = makeCtx("p1")
  await start(pi, ctx)

  const status = statusOf(
    await pi.tools.parallel_status.execute("t1", {}, undefined, undefined, ctx)
  )
  assert.equal(status.persistence.mode, "isolated")
  assert.equal(status.persistence.owner, null)
  assert.match(status.persistence.reason, /read-only|lock|session/i)
  assert.equal(status.health.persistence.status, "degraded")
  assert.equal(status.health.persistence.diagnostics[0].code, "ERR_PI_SESSION_READ_ONLY")
  assert.equal(status.health.persistence.diagnostics[0].remediation.length > 0, true)
  assert.equal(JSON.stringify(status.health).includes(configDir), false)
})

function createFakeWidgetTimers() {
  const intervals = new Map()
  const durations = new Map()
  let sequence = 0
  return {
    intervals,
    durations,
    setTimeout,
    clearTimeout,
    setInterval(callback, milliseconds) {
      const key = { id: ++sequence }
      intervals.set(key, callback)
      durations.set(key, milliseconds)
      return key
    },
    clearInterval(key) {
      intervals.delete(key)
      durations.delete(key)
    },
    tick() {
      for (const callback of [...intervals.values()]) callback()
    },
  }
}

function createTuiCtx(sessionId, { custom = false } = {}) {
  const ctx = makeCtx(sessionId)
  const writes = []
  const statuses = ctx.statuses
  ctx.mode = "tui"
  ctx.hasUI = true
  ctx.ui = {
    notify: (text, level) => ctx.notices.push([text, level]),
    setStatus: (key, value) => {
      statuses[key] = value
    },
    setWidget(key, content) {
      writes.push([key, content])
    },
  }
  if (custom) {
    ctx.customCalls = []
    ctx.ui.custom = (factory, options) => {
      ctx.customCalls.push({ factory, options })
      return new Promise((resolve) => {
        ctx.resolveCustom = resolve
      })
    }
  }
  ctx.widgetWrites = writes
  return ctx
}

async function waitUntil(predicate, timeoutMs = 2000) {
  const startedAt = Date.now()
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test("the live widget, subagent_log, and parallel_status expose live and terminal transcripts", async (t) => {
  const timers = createFakeWidgetTimers()
  const { pi, options } = setupExtension(t, { waitTimers: timers })
  const ctx = createTuiCtx("p1")
  await start(pi, ctx)
  assert.equal(ctx.widgetWrites.length, 0, "a fully idle TUI mounts no tip widget")
  assert.deepEqual([...timers.durations.values()], [])

  const launched = await pi.tools.subagent.execute(
    "t1",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    ctx
  )
  const jobId = launched.details.jobId
  const alias = launched.details.alias
  await waitUntil(() => ctx.widgetWrites.length > 0)
  const factoryWrite = ctx.widgetWrites.at(-1)
  assert.equal(factoryWrite[0], "omagents")
  assert.equal(typeof factoryWrite[1], "function")
  const tui = {
    renders: 0,
    requestRender() {
      this.renders += 1
    },
  }
  const theme = { fg: (token, text) => `[${token}]${text}[/]` }
  const component = factoryWrite[1](tui, theme)
  const live = component.render(80)
  assert.ok(live.some((line) => line.includes(alias)))
  assert.ok(live.some((line) => line.includes("Tip:")))
  assert.deepEqual(
    [...timers.durations.values()].sort((a, b) => a - b),
    [250, 15_000],
    "live work runs the spinner and tip timers together"
  )

  const transcript = options.runner.last.options.transcript
  transcript.record({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "working" }] },
  })
  transcript.record({
    type: "tool_execution_start",
    toolCallId: "c1",
    toolName: "bash",
    args: { command: "npm test" },
  })
  await Promise.resolve()
  assert.ok(component.render(80).some((line) => line.includes("bash")))
  const beforeTick = tui.renders
  timers.tick()
  assert.ok(tui.renders > beforeTick)

  const liveLog = await pi.tools.subagent_log.execute(
    "t2",
    { jobId: alias, tail: 10 },
    undefined,
    undefined,
    ctx
  )
  assert.equal(liveLog.isError, false)
  assert.match(liveLog.content[0].text, /assistant: working/)
  assert.match(liveLog.content[0].text, /tool_call bash/)
  assert.equal(liveLog.details.available, true)
  assert.equal(liveLog.details.source, "live")
  assert.equal(liveLog.details.meta.description, "scan")

  const filtered = await pi.tools.subagent_log.execute(
    "t3",
    { jobId, kinds: ["tool"], tail: 5 },
    undefined,
    undefined,
    ctx
  )
  assert.match(filtered.content[0].text, /tool_call/)
  assert.doesNotMatch(filtered.content[0].text, /assistant:/)

  const status = statusOf(
    await pi.tools.parallel_status.execute("t4", {}, undefined, undefined, ctx)
  )
  assert.equal("activity" in status.tasks[0], false, "tasks[] stays the public JobDto shape")
  assert.equal(status.transcripts[jobId].available, true)
  assert.equal(status.transcripts[jobId].source, "live")
  assert.match(status.transcripts[jobId].activity, /bash/)

  await options.runner.last.emitExit({ state: "completed", resultSummary: "done" })
  await waitUntil(() => pi.tools.parallel_status && options.runner.last.exited)
  assert.deepEqual(
    [...timers.durations.values()],
    [15_000],
    "the spinner stops when no active jobs remain while the tip stays with the retained row"
  )
  const retained = component.render(80)
  assert.ok(retained.some((line) => line.includes(alias) && line.includes("[success]")))
  assert.ok(retained.some((line) => line.includes("Tip:")))
  const terminalLog = await pi.tools.subagent_log.execute(
    "t5",
    { jobId },
    undefined,
    undefined,
    ctx
  )
  assert.equal(terminalLog.details.source, "memory")
  assert.match(terminalLog.content[0].text, /assistant: working/)

  const unknown = await pi.tools.subagent_log.execute(
    "t6",
    { jobId: "missing" },
    undefined,
    undefined,
    ctx
  )
  assert.equal(unknown.isError, true)
  assert.match(unknown.content[0].text, /Unknown job/)

  await pi.handlers.get("agent_start")({}, ctx)
  const cleared = component.render(80)
  assert.deepEqual(cleared, [], "clearing rows removes the widget and its tip together")
  assert.equal(
    cleared.some((line) => line.includes(alias)),
    false
  )
  assert.equal(timers.intervals.size, 0)
  assert.ok(ctx.widgetWrites.some(([key, content]) => key === "omagents" && content === undefined))
  assert.ok(
    pi.sentMessages.every(({ message }) => message?.customType === "omagents-board-wakeup"),
    "widget and /ps produce no model messages beyond the existing wake signal"
  )
})

test("the live strip lists in-flight parent tools and summarizes a running wait", async (t) => {
  const timers = createFakeWidgetTimers()
  const { pi } = setupExtension(t, { waitTimers: timers, toolRowMountMs: 0 })
  const ctx = createTuiCtx("p1")
  await start(pi, ctx)
  await pi.handlers.get("session_start")({ reason: "startup" }, ctx)

  const render = () => {
    const factory = ctx.widgetWrites
      .filter(([name, content]) => name === "omagents" && typeof content === "function")
      .at(-1)?.[1]
    if (!factory) return []
    return factory({ requestRender() {} }, { fg: (token, text) => `[${token}]${text}[/]` }).render(
      96
    )
  }

  await pi.handlers.get("agent_start")({}, ctx)
  pi.handlers.get("tool_execution_start")({
    toolCallId: "c1",
    toolName: "bash",
    args: { command: "npm test --workspace core\nother line" },
  })
  pi.handlers.get("tool_execution_start")({
    toolCallId: "c2",
    toolName: "edit",
    args: { path: "/repo/src/viewer.js" },
  })
  pi.handlers.get("tool_execution_start")({
    toolCallId: "nested",
    toolName: "read",
    parentToolCallId: "c1",
    args: { path: "/repo/hidden" },
  })
  pi.handlers.get("tool_execution_start")({
    toolCallId: "c3",
    toolName: "wait_for_jobs",
    args: {},
  })
  let lines = render()
  assert.ok(
    lines.some((line) => line.includes("bash") && line.includes("npm test --workspace core"))
  )
  assert.ok(lines.some((line) => line.includes("edit") && line.includes("/repo/src/viewer.js")))
  assert.ok(lines.some((line) => line.includes("wait_for_jobs") && line.includes("all active")))
  assert.ok(
    lines.findIndex((line) => line.includes("Tip:")) >
      lines.findIndex((line) => line.includes("bash")),
    "the tip line follows the live rows"
  )
  assert.equal(
    lines.some((line) => line.includes("hidden")),
    false,
    "nested calls stay hidden"
  )
  assert.equal(
    timers.intervals.size,
    2,
    "the 250ms tick and the 15s tip timer run while a tool is in flight"
  )
  assert.ok(
    lines.every((line) => !line.includes("Running")),
    "no per-row Running label"
  )

  // A wait update collapses into one summary row; it never repeats the lane rows.
  const waitTool = pi.tools.wait_for_jobs
  assert.ok(waitTool)
  pi.handlers.get("tool_execution_end")({ toolCallId: "c2", toolName: "edit" })
  pi.handlers.get("tool_execution_end")({ toolCallId: "nested", toolName: "read" })
  lines = render()
  assert.equal(
    lines.some((line) => line.includes("/repo/src/viewer.js")),
    false
  )

  pi.handlers.get("tool_execution_end")({ toolCallId: "c1", toolName: "bash" })
  pi.handlers.get("tool_execution_end")({ toolCallId: "c3", toolName: "wait_for_jobs" })
  lines = render()
  assert.deepEqual(lines, [], "the tip disappears with the last live row")
  assert.deepEqual([...timers.durations.values()], [])
  assert.ok(ctx.widgetWrites.some(([key, content]) => key === "omagents" && content === undefined))
  await pi.handlers.get("agent_settled")({ aborted: false }, ctx)
  assert.deepEqual(render(), [])
  assert.deepEqual([...timers.durations.values()], [])
})

test("the live strip grows with terminal height without a fixed row cap", async (t) => {
  const timers = createFakeWidgetTimers()
  const { pi } = setupExtension(t, { waitTimers: timers, toolRowMountMs: 0 })
  const ctx = createTuiCtx("p1")
  await start(pi, ctx)
  await pi.handlers.get("session_start")({ reason: "startup" }, ctx)

  for (let index = 0; index < 8; index += 1) {
    pi.handlers.get("tool_execution_start")({
      toolCallId: `c${index}`,
      toolName: "bash",
      args: { command: `run-${index}` },
    })
  }
  const factory = ctx.widgetWrites
    .filter(([name, content]) => name === "omagents" && typeof content === "function")
    .at(-1)?.[1]
  assert.equal(typeof factory, "function")
  const theme = { fg: (token, text) => `[${token}]${text}[/]` }
  const tall = factory({ terminal: { rows: 30 }, requestRender() {} }, theme).render(90)
  assert.equal(tall.length, 10, "eight rows, the tip, and the editor-spacing blank line")
  assert.ok(tall.some((line) => line.includes("Tip:")))
  assert.equal(tall.at(-1), "")
  assert.equal(
    tall.some((line) => line.includes("more")),
    false
  )
  const short = factory({ terminal: { rows: 10 }, requestRender() {} }, theme).render(90)
  assert.equal(short.length, 4)
  assert.ok(short.some((line) => line.includes("+7 more")))
  assert.ok(short.some((line) => line.includes("Tip:")))
  assert.equal(short.at(-1), "")
})

test("tips share the live strip, rotate while rows are visible, and disappear with them", async (t) => {
  const timers = createFakeWidgetTimers()
  const { pi } = setupExtension(t, {
    waitTimers: timers,
    toolRowMountMs: 0,
    tipRandom: () => 0.5,
  })
  const ctx = createTuiCtx("p1")
  await start(pi, ctx)
  await pi.handlers.get("agent_start")({}, ctx)
  assert.equal(ctx.widgetWrites.length, 0, "an active run with no rows mounts no tip widget")
  assert.deepEqual([...timers.durations.values()], [])

  pi.handlers.get("tool_execution_start")({
    toolCallId: "tip-shares",
    toolName: "bash",
    args: { command: "npm test" },
  })
  const factory = ctx.widgetWrites.at(-1)?.[1]
  assert.equal(typeof factory, "function")
  const tui = {
    renders: 0,
    requestRender() {
      this.renders += 1
    },
  }
  const component = factory(tui, { fg: (token, text) => `[${token}]${text}[/]` })
  const first = component.render(100).join("\n")
  assert.match(first, /npm test/)
  assert.match(first, /Tip:/)
  assert.equal(component.render(100).at(-1), "")
  assert.deepEqual(
    [...timers.durations.values()].sort((a, b) => a - b),
    [250, 15_000]
  )

  const firstTip = component.render(100).find((line) => line.includes("Tip:"))
  timers.tick()
  const second = component.render(100).join("\n")
  assert.notEqual(second, first)
  assert.ok(tui.renders > 0)
  const secondTip = component.render(100).find((line) => line.includes("Tip:"))
  assert.notEqual(secondTip, firstTip)

  pi.handlers.get("tool_execution_end")({ toolCallId: "tip-shares", toolName: "bash" })
  assert.deepEqual(component.render(100), [])
  assert.deepEqual([...timers.durations.values()], [])
  assert.ok(ctx.widgetWrites.some(([key, content]) => key === "omagents" && content === undefined))
  assert.equal(pi.sentMessages.length, 0, "tips never produce model messages")
  await pi.handlers.get("agent_settled")({ aborted: false }, ctx)
  assert.deepEqual(component.render(100), [])
  assert.deepEqual([...timers.durations.values()], [])
})

test("tools shorter than the mount threshold never flash a row and leave no timer behind", async (t) => {
  const timers = createFakeWidgetTimers()
  const timeouts = new Set()
  const { pi } = setupExtension(t, {
    waitTimers: {
      ...timers,
      setTimeout(callback, ms) {
        const timer = setTimeout(() => {
          timeouts.delete(timer)
          callback()
        }, ms)
        timeouts.add(timer)
        return timer
      },
      clearTimeout(timer) {
        timeouts.delete(timer)
        clearTimeout(timer)
      },
    },
    toolRowMountMs: 60_000,
  })
  const ctx = createTuiCtx("p1")
  await start(pi, ctx)
  await pi.handlers.get("session_start")({ reason: "startup" }, ctx)
  await pi.handlers.get("agent_start")({}, ctx)

  const writesBeforeFastTool = ctx.widgetWrites.length
  pi.handlers.get("tool_execution_start")({
    toolCallId: "fast",
    toolName: "read",
    args: { path: "/repo/src/viewer.js" },
  })
  assert.deepEqual([...timers.durations.values()], [], "no tip timer runs before a row mounts")
  assert.equal(timeouts.size, 1, "the mount is deferred until the threshold elapses")
  pi.handlers.get("tool_execution_end")({ toolCallId: "fast", toolName: "read" })
  assert.equal(timeouts.size, 0, "ending the call cancels its pending mount")
  assert.equal(ctx.widgetWrites.length, writesBeforeFastTool, "a fast tool adds no live strip")

  pi.handlers.get("tool_execution_start")({
    toolCallId: "slow",
    toolName: "bash",
    args: { command: "npm test" },
  })
  pi.handlers.get("turn_end")()
  assert.equal(timeouts.size, 0, "turn end clears pending mounts")
  assert.deepEqual([...timers.durations.values()], [])
})

test("/agents opens a live panel with overlay sizing and no JSON or full UUIDs", async (t) => {
  const { pi, options } = setupExtension(t, { waitTimers: createFakeWidgetTimers() })
  const tuiCtx = createTuiCtx("p1", { custom: true })
  await start(pi, tuiCtx)
  const launched = await pi.tools.subagent.execute(
    "t1",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    tuiCtx
  )
  const alias = launched.details.alias
  options.runner.last.options.transcript.record({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "readable detail" }] },
  })

  const agentsPromise = pi.commands.agents.handler(alias, tuiCtx)
  await waitUntil(() => tuiCtx.customCalls.length === 1)
  assert.equal(tuiCtx.customCalls.length, 1)
  assert.equal(tuiCtx.customCalls[0].options.overlay, true)
  assert.equal(tuiCtx.customCalls[0].options.overlayOptions.width, "100%")
  assert.equal(tuiCtx.customCalls[0].options.overlayOptions.maxHeight, "88%")
  assert.equal(tuiCtx.customCalls[0].options.overlayOptions.anchor, "center")
  assert.equal(tuiCtx.customCalls[0].options.overlayOptions.margin, 0)
  const component = tuiCtx.customCalls[0].factory(
    { requestRender() {}, terminal: { rows: 24 } },
    { fg: (_token, text) => text, bg: (_token, text) => text },
    { matches: () => false },
    () => {}
  )
  const roster = component.render(120).join("\n")
  assert.match(roster, /Roster/)
  assert.match(roster, /Transcript/)
  component.handleInput("\r")
  const lines = component.render(120)
  const text = lines.join("\n")
  assert.match(text, /readable detail/)
  assert.equal(text.includes('{"'), false)
  assert.equal(text.includes(launched.details.jobId), false)
  assert.equal(text.includes("pinned"), false)

  tuiCtx.resolveCustom?.()
  await agentsPromise

  const historyPromise = pi.commands.ps.handler(`history ${alias}`, tuiCtx)
  await waitUntil(() => tuiCtx.customCalls.length === 2)
  assert.equal(tuiCtx.customCalls[1].options.overlayOptions.width, "100%")
  const closed = []
  const historyComponent = tuiCtx.customCalls[1].factory(
    { requestRender() {} },
    { fg: (token, text) => `[${token}]${text}[/]` },
    { matches: (data, action) => action === "tui.select.cancel" && data === "esc" },
    (value) => {
      closed.push(value)
      tuiCtx.resolveCustom?.(value)
    }
  )
  assert.ok(historyComponent.render(80).some((line) => line.includes("readable detail")))
  historyComponent.handleInput("esc")
  await historyPromise
  assert.deepEqual(closed, [undefined])

  const textCtx = makeCtx("p1")
  await start(pi, textCtx)
  await pi.commands.ps.handler(alias, textCtx)
  assert.ok(textCtx.notices.some(([text]) => /readable detail/.test(text)))
  await pi.commands.ps.handler(`history ${alias}`, textCtx)
  assert.ok(textCtx.notices.some(([text]) => /readable detail/.test(text)))
  await pi.commands.ps.handler("", textCtx)
  assert.ok(textCtx.notices.some(([text]) => text.includes(alias)))
  assert.equal(
    textCtx.notices.some(([text]) => text.includes(launched.details.jobId)),
    false
  )
})

test("/send queues a follow-up without throwing or exposing a full job UUID", async (t) => {
  const { pi } = setupExtension(t)
  const ctx = makeCtx("p1")
  await start(pi, ctx)
  const launched = await pi.tools.subagent.execute(
    "send-root",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    ctx
  )
  await pi.commands.send.handler(`${launched.details.alias} next turn`, ctx)
  assert.ok(ctx.notices.some(([text]) => /Accepted/.test(text) && /queued/.test(text)))
  assert.equal(
    ctx.notices.some(([text]) => text.includes(launched.details.jobId)),
    false
  )
  await pi.commands.send.handler(undefined, ctx)
  assert.ok(ctx.notices.some(([text]) => /Usage: \/send/.test(text)))
})

test("session shutdown closes an open history overlay and clears the widget", async (t) => {
  const timers = createFakeWidgetTimers()
  const instance = startExtensionInstance(t, { waitTimers: timers })
  const { pi, options } = instance
  const ctx = createTuiCtx("p1", { custom: true })
  await pi.handlers.get("session_start")({ reason: "startup" }, ctx)
  const launched = await pi.tools.subagent.execute(
    "t1",
    { description: "scan", prompt: "go" },
    undefined,
    undefined,
    ctx
  )
  options.runner.last.options.transcript.record({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "history line" }] },
  })
  const historyPromise = pi.commands.ps.handler(`history ${launched.details.alias}`, ctx)
  await waitUntil(() => ctx.customCalls.length === 1)
  const done = []
  ctx.customCalls[0].factory(
    { requestRender() {} },
    { fg: (token, text) => `[${token}]${text}[/]` },
    { matches: () => false },
    (value) => {
      done.push(value)
      ctx.resolveCustom?.(value)
    }
  )
  await instance.shutdown()
  await historyPromise
  assert.deepEqual(done, [undefined])
  assert.ok(ctx.widgetWrites.some(([key, content]) => key === "omagents" && content === undefined))
  assert.equal(timers.intervals.size, 0, "shutdown clears spinner and tip timers")
  removePiTempProfile(options.configDir)
})

test("file history is opt-in and the subagent role never opens it", async (t) => {
  const enabled = setupExtension(t, {
    env: {
      PATH: process.env.PATH,
      OMAGENTS_SEARCH_PROVIDER: "auto",
      OMAGENTS_PI_FILE_HISTORY: "1",
      OMAGENTS_PI_ROLE: "",
    },
  })
  assert.equal(typeof enabled.pi.handlers.get("session_before_tree"), "function")

  const child = setupExtension(t, {
    env: {
      PATH: process.env.PATH,
      OMAGENTS_SEARCH_PROVIDER: "auto",
      OMAGENTS_PI_FILE_HISTORY: "1",
      OMAGENTS_PI_ROLE: "subagent",
    },
  })
  assert.equal(child.pi.handlers.has("session_before_tree"), false)
  assert.equal(child.pi.handlers.has("session_before_fork"), false)
})

test("session switch disposes the old SessionBoard and opens the new parent scope", async (t) => {
  const { pi, options } = setupExtension(t)
  const firstCtx = makeCtx("s1")
  await start(pi, firstCtx)
  const first = await pi.tools.subagent.execute(
    "t1",
    { description: "first", prompt: "one" },
    undefined,
    undefined,
    firstCtx
  )
  const firstDir = path.join(options.configDir, "omagents", "sessions", "s1")
  assert.equal(fs.existsSync(path.join(firstDir, "session.lock")), true)

  const secondCtx = makeCtx("s2")
  await start(pi, secondCtx)
  const second = await pi.tools.subagent.execute(
    "t2",
    { description: "second", prompt: "two" },
    undefined,
    undefined,
    secondCtx
  )
  assert.notEqual(second.details.jobId, first.details.jobId)
  assert.equal(fs.existsSync(path.join(firstDir, "session.lock")), false)
  const secondDir = path.join(options.configDir, "omagents", "sessions", "s2")
  assert.equal(fs.existsSync(path.join(secondDir, "session.lock")), true)
  assert.equal(fs.existsSync(path.join(secondDir, "board.jsonl")), true)
  const status = statusOf(
    await pi.tools.parallel_status.execute("t3", {}, undefined, undefined, secondCtx)
  )
  assert.equal(status.tasks[0].parentSessionId, "s2")
})

test("/ps history selects the active lane attempt and labels queued attempts", async (t) => {
  const { pi, options } = setupExtension(t)
  const ctx = createTuiCtx("p1", { custom: true })
  await start(pi, ctx)
  const launched = await pi.tools.subagent.execute(
    "t1",
    { description: "active", prompt: "one", name: "alpha" },
    undefined,
    undefined,
    ctx
  )
  options.runner.last.options.transcript.record({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "active transcript" }] },
  })
  const queued = await pi.tools.send_message.execute(
    "t2",
    { agent: launched.details.jobId, message: "next" },
    undefined,
    undefined,
    ctx
  )
  assert.equal(queued.details.delivery, "queued")

  const historyPromise = pi.commands.ps.handler("history alpha", ctx)
  await waitUntil(() => ctx.customCalls.length === 1)
  const component = ctx.customCalls[0].factory(
    { requestRender() {} },
    { fg: (_token, text) => text, bg: (_token, text) => text },
    { matches: (data, action) => action === "tui.select.cancel" && data === "esc" },
    () => ctx.resolveCustom?.()
  )
  const rendered = component.render(100).join("\n")
  assert.match(rendered, /pi-1 running · transcript/)
  assert.match(rendered, /active transcript/)
  assert.doesNotMatch(rendered, /No transcript available/)
  component.handleInput("esc")
  await historyPromise

  const queuedPromise = pi.commands.ps.handler(`history ${queued.details.jobId}`, ctx)
  await waitUntil(() => ctx.customCalls.length === 2)
  const queuedComponent = ctx.customCalls[1].factory(
    { requestRender() {} },
    { fg: (_token, text) => text, bg: (_token, text) => text },
    { matches: (data, action) => action === "tui.select.cancel" && data === "esc" },
    () => ctx.resolveCustom?.()
  )
  assert.match(queuedComponent.render(100).join("\n"), /pi-2 queued · transcript/)
  queuedComponent.handleInput("esc")
  await queuedPromise
})

test("no-arg agents recovery does not poison the Session Board promise", async (t) => {
  const failingCore = { ...core, platformPath: undefined }
  const { pi, options } = setupExtension(t, { core: failingCore })
  const ctx = createTuiCtx("s1", { custom: true })
  await start(pi, ctx)
  options.core.platformPath = core.platformPath

  const promise = pi.commands.agents.handler("", ctx)
  await waitUntil(() => ctx.customCalls.length === 1)
  assert.equal(ctx.customCalls.length, 1)
  ctx.resolveCustom?.()
  await promise
  const status = statusOf(
    await pi.tools.parallel_status.execute("t1", {}, undefined, undefined, ctx)
  )
  assert.equal(status.persistence.mode, "durable")
})

test("rapid session switches serialize lock disposal and preserve a writable returning scope", async (t) => {
  const { pi, options } = setupExtension(t)
  const first = makeCtx("s1")
  await start(pi, first)
  const firstSwitch = start(pi, makeCtx("s2"))
  const returningSwitch = start(pi, makeCtx("s1"))
  await Promise.all([firstSwitch, returningSwitch])
  const ctx = makeCtx("s1")
  const launched = await pi.tools.subagent.execute(
    "t1",
    { description: "returned", prompt: "go" },
    undefined,
    undefined,
    ctx
  )
  assert.equal(launched.details.executionState, "running")
  const status = statusOf(
    await pi.tools.parallel_status.execute("t2", {}, undefined, undefined, ctx)
  )
  assert.equal(status.persistence.mode, "durable")
  assert.equal(status.tasks[0].parentSessionId, "s1")
  assert.equal(
    fs.existsSync(path.join(options.configDir, "omagents", "sessions", "s1", "session.lock")),
    true
  )

  await Promise.all([start(pi, makeCtx("s2")), start(pi, makeCtx("s1")), start(pi, makeCtx("s2"))])
  const finalStatus = statusOf(
    await pi.tools.parallel_status.execute("t3", {}, undefined, undefined, makeCtx("s2"))
  )
  assert.equal(finalStatus.persistence.mode, "durable")
  assert.equal(
    fs.existsSync(path.join(options.configDir, "omagents", "sessions", "s2", "session.lock")),
    true
  )
})

test("extension load never creates a placeholder p1 Session before session_start", async (t) => {
  const { options } = setupExtension(t)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(fs.existsSync(path.join(options.configDir, "omagents", "sessions", "p1")), false)
})
