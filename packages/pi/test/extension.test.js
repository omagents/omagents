import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"

import * as core from "@omagents/core"

import extension from "../src/extension.js"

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
          options.onExit(event)
        },
        cancel() {
          entry.cancelled += 1
        },
      }
      started.push(entry)
      return { cancel: () => entry.cancel() }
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
    ensureBaseEnvironment: async () => ({}),
    runner: createFakeRunner(),
    ...overrides,
  }
}

// Dispose the Board before deleting its directory. Core's JobBoard persists
// asynchronously, so removing the directory while a save is in flight can fail
// with ENOTEMPTY (macOS) or leave a pending write behind.
function setupExtension(t, overrides = {}) {
  const pi = createFakePi()
  const options = makeOptions(t, overrides)
  extension(pi, options)
  t.after(async () => {
    await pi.handlers.get("session_shutdown")?.({ reason: "quit" }, makeCtx("cleanup"))
    fs.rmSync(options.configDir, { recursive: true, force: true })
  })
  return { pi, options }
}

function makeCtx(sessionId, extra = {}) {
  const notices = []
  return {
    notices,
    cwd: "/work",
    model: { provider: "p", id: "m" },
    thinkingLevel: "low",
    sessionManager: { getSessionId: () => sessionId },
    ui: { notify: (text, level) => notices.push([text, level]) },
    ...extra,
  }
}

async function start(api, ctx) {
  await api.handlers.get("session_start")({ reason: "startup" }, ctx)
}

function statusOf(toolResult) {
  return JSON.parse(toolResult.content[0].text)
}

test("the extension wires MCP, lazy skills, the contract, and first-session Python", async (t) => {
  const { pi } = setupExtension(t)

  assert.ok(pi.registered.websearch, "the auto Proxy must be registered")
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
  assert.match(injected.messages[0].content[0].text, /omagents:pi-routing-contract/)
})

test("co-installed upstream and OmAgents contracts compose safely in either order", async (t) => {
  const superpowersDir = core.getCorePaths().superpowersDir
  assert.ok(superpowersDir, "the pinned upstream extension must be available")
  const upstreamPath = path.join(superpowersDir, ".pi", "extensions", "superpowers.ts")
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-upstream-"))
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }))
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
    assert.doesNotMatch(text, /You have superpowers\.|<EXTREMELY_IMPORTANT>/, label)
  }
})

test("an invalid search provider degrades MCP only, never the session", async (t) => {
  const logged = []
  const original = console.error
  console.error = (message) => logged.push(String(message))
  t.after(() => (console.error = original))

  let setup
  assert.doesNotThrow(() => {
    setup = setupExtension(t, {
      env: { PATH: process.env.PATH, OMAGENTS_SEARCH_PROVIDER: "bing" },
    })
  })
  const pi = setup.pi
  assert.deepEqual(pi.registered, {})
  assert.ok(logged.some((line) => line.includes("MCP registration failed")))
})

test("registers board tools, starts a real child, and returns immediately", async (t) => {
  const { pi, options } = setupExtension(t)
  const ctx = makeCtx("p1")
  await start(pi, ctx)

  assert.deepEqual(Object.keys(pi.tools).sort(), [
    "cancel_task",
    "parallel_status",
    "subagent",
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
  await Promise.resolve()
  assert.equal(partials.length, 1)

  options.runner.last.emitExit({ state: "completed", resultSummary: "done" })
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
  assert.match(crossed.content[0].text, /parent/i)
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
  options.runner.last.emitExit({ state: "completed", resultSummary: "done" })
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
  options.runner.started[0].emitExit({ state: "completed", resultSummary: "secret one" })
  options.runner.started[1].emitExit({ state: "failed", error: "secret two" })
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
  options.runner.last.emitExit({ state: "completed", resultSummary: "done" })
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
  options.runner.last.emitExit({ state: "completed", resultSummary: "done" })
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
  options.runner.last.emitExit({ state: "completed", resultSummary: "done" })
  await pi.handlers.get("agent_settled")({ aborted: false }, ctx)

  const injected = await pi.handlers.get("context")({ messages: [] }, ctx)
  assert.match(JSON.stringify(injected.messages), /Result: done/)
  assert.ok(errors.mock.calls.some((call) => /wake/i.test(call.arguments.join(" "))))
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
  options.runner.last.emitExit({ state: "completed", resultSummary: "done" })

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

  options.runner.last.emitExit({ state: "cancelled" })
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
  options.runner.last.emitExit({ state: "completed", resultSummary: "done" })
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

test("/ps prints the calling session's board without a model prompt", async (t) => {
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
  options.runner.last.emitExit({ state: "completed", resultSummary: "done" })

  await pi.commands.ps.handler("", ctx)
  assert.equal(ctx.notices.length, 1)
  assert.match(ctx.notices[0][0], /\| Alias \| Agent \| Status \| Elapsed \| Description \|/)
  assert.match(ctx.notices[0][0], /\| scan \|/)
  assert.match(ctx.notices[0][0], /Outcomes/)

  const other = makeCtx("p2")
  await pi.commands.ps.handler("", other)
  assert.equal(other.notices[0][0], "No background tasks.")
})

test("an isolated board warns once and /ps explains that jobs are not persisted", async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-extension-"))
  fs.mkdirSync(path.join(configDir, "omagents"), { recursive: true })
  fs.writeFileSync(
    path.join(configDir, "omagents", "job-board.lock"),
    `${JSON.stringify({ pid: 424242, hostname: os.hostname(), acquiredAt: "now" })}\n`
  )

  const errorSpy = t.mock.method(console, "error", () => {})
  const { pi } = setupExtension(t, { configDir, processAlive: () => true })
  const ctx = makeCtx("p1")

  await start(pi, ctx)
  await start(pi, ctx)
  assert.equal(errorSpy.mock.callCount(), 1)
  assert.match(errorSpy.mock.calls[0].arguments.join(" "), /keeps its jobs in memory/)

  await pi.commands.ps.handler("", ctx)
  assert.match(ctx.notices[0][0], /In-memory Job Board/)
  assert.match(ctx.notices[0][0], /not persisted/)
})

test("an unusable config directory warns once and /ps reports it", async (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-extension-"))
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }))
  const configDir = path.join(parent, "not-a-directory")
  fs.writeFileSync(configDir, "blocked")

  const errorSpy = t.mock.method(console, "error", () => {})
  const { pi } = setupExtension(t, { configDir })
  const ctx = makeCtx("p1")

  await start(pi, ctx)
  await start(pi, ctx)
  assert.equal(errorSpy.mock.callCount(), 1)
  assert.match(errorSpy.mock.calls[0].arguments.join(" "), /is unavailable/)

  const launched = await pi.tools.subagent.execute(
    "t1",
    { description: "scan", prompt: "do it" },
    undefined,
    undefined,
    ctx
  )
  assert.equal(launched.details.executionState, "running")

  await pi.commands.ps.handler("", ctx)
  assert.match(ctx.notices[0][0], /In-memory Job Board/)
  assert.match(ctx.notices[0][0], /unavailable/)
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
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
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
  t.after(() => fs.rmSync(project, { recursive: true, force: true }))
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
