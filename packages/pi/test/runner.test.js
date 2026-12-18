import assert from "node:assert/strict"
import { spawn as spawnProcess, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  buildChildArgs,
  createChildRunner,
  DEFAULT_TASK_TIMEOUT_MS,
  resolvePiInvocation,
  resolveTaskTimeout,
} from "../src/runner.js"

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-pi-child.mjs", import.meta.url))
const ROOT = path.resolve(import.meta.dirname, "..", "..", "..")
const DEEP_RESEARCH = path.join(
  ROOT,
  "packages",
  "core",
  "skills",
  "deep-research",
  "scripts",
  "deep_research.py"
)

function startFixture(mode, { killTimeoutMs, taskTimeoutMs, spawn } = {}) {
  const children = []
  const runner = createChildRunner({
    env: { ...process.env, OMAGENTS_PI_FIXTURE_MODE: mode },
    execPath: process.execPath,
    scriptPath: FIXTURE,
    killTimeoutMs,
    taskTimeoutMs,
    spawn:
      spawn ??
      ((command, args, options) => {
        const child = spawnProcess(command, args, options)
        children.push(child)
        return child
      }),
  })
  const exits = []
  const events = []
  const handle = runner.start({
    description: "fixture",
    prompt: "do the thing",
    cwd: process.cwd(),
    onEvent: (event) => events.push(event),
    onExit: (event) => exits.push(event),
  })
  return { handle, exits, events, children }
}

async function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for child")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test("parses message_end and settles completed with the final assistant text", async () => {
  const { exits, events } = startFixture("ok")
  await waitFor(() => exits.length === 1)

  assert.equal(exits[0].state, "completed")
  assert.equal(exits[0].resultSummary, "fixture result")
  assert.deepEqual(exits[0].usage, { input: 1, output: 1, totalTokens: 2 })
  assert.ok(events.some((event) => event.type === "message_end"))
})

test("a zero exit with no final assistant message is failed", async () => {
  const { exits } = startFixture("silent")
  await waitFor(() => exits.length === 1)

  assert.equal(exits[0].state, "failed")
  assert.match(exits[0].error.message, /no final assistant response/i)
})

test("a non-zero exit is failed", async () => {
  const { exits } = startFixture("nonzero")
  await waitFor(() => exits.length === 1)

  assert.equal(exits[0].state, "failed")
  assert.match(String(exits[0].error.message), /3/)
})

test("an error stop reason is failed even on a zero exit", async () => {
  const { exits } = startFixture("error-stop")
  await waitFor(() => exits.length === 1)

  assert.equal(exits[0].state, "failed")
  assert.match(exits[0].error.message, /provider failed/)
})

test("string content is accepted as the assistant result", async () => {
  const { exits } = startFixture("string-content")
  await waitFor(() => exits.length === 1)

  assert.equal(exits[0].state, "completed")
  assert.equal(exits[0].resultSummary, "string result")
})

test("cancel sends SIGTERM, escalates after the timeout, and settles cancelled", async () => {
  const { handle, exits } = startFixture("hang", { killTimeoutMs: 100 })
  await new Promise((resolve) => setTimeout(resolve, 50))

  handle.cancel()
  handle.cancel()
  await waitFor(() => exits.length === 1)

  assert.equal(exits[0].state, "cancelled")
})

test("cancel is a no-op after the child already exited", async () => {
  const { handle, exits } = startFixture("ok")
  await waitFor(() => exits.length === 1)

  assert.doesNotThrow(() => {
    handle.cancel()
    handle.cancel()
  })
  assert.equal(exits.length, 1)
})

test("a child that never settles is failed by the task timeout", async () => {
  // A one-second deadline gives the fixture time to install its SIGTERM handler,
  // so this test really proves the SIGKILL escalation rather than Node startup.
  const { exits, children } = startFixture("hang", { taskTimeoutMs: 1000, killTimeoutMs: 80 })
  await waitFor(() => exits.length === 1)

  assert.equal(exits[0].state, "failed")
  assert.equal(exits[0].error.code, "CHILD_TIMEOUT")
  await waitFor(() => children[0].exitCode !== null || children[0].signalCode !== null)
  assert.ok(children[0].exitCode !== null || children[0].signalCode !== null)
  // Windows terminates on SIGTERM, so only POSIX can observe the escalation.
  if (process.platform !== "win32") assert.equal(children[0].signalCode, "SIGKILL")
})

test("the task timeout defaults to one hour and non-positive values disable it", () => {
  assert.equal(DEFAULT_TASK_TIMEOUT_MS, 60 * 60 * 1000)
  assert.equal(resolveTaskTimeout(undefined), DEFAULT_TASK_TIMEOUT_MS)
  assert.equal(resolveTaskTimeout(""), DEFAULT_TASK_TIMEOUT_MS)
  assert.equal(resolveTaskTimeout("not-a-number"), DEFAULT_TASK_TIMEOUT_MS)
  assert.equal(resolveTaskTimeout("2500"), 2500)
  assert.equal(resolveTaskTimeout("0"), 0)
  assert.equal(resolveTaskTimeout("-1"), 0)
})

test("buildChildArgs passes JSON mode, model, thinking, and the prompt last", () => {
  assert.deepEqual(buildChildArgs({ prompt: "hello" }), [
    "--mode",
    "json",
    "-p",
    "--no-session",
    "--",
    "hello",
  ])
  assert.deepEqual(
    buildChildArgs({ prompt: "-not-a-flag", model: { provider: "p", id: "m" }, thinking: "high" }),
    [
      "--mode",
      "json",
      "-p",
      "--no-session",
      "--model",
      "p/m",
      "--thinking",
      "high",
      "--",
      "-not-a-flag",
    ]
  )
  assert.deepEqual(buildChildArgs({ prompt: "x", model: "p/m:low" }).slice(4, 6), [
    "--model",
    "p/m:low",
  ])
})

test("an explicit-provider research prompt reaches the Pi runner byte-for-byte", (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-research-runner-"))
  t.after(() => fs.rmSync(project, { recursive: true, force: true }))
  const workspace = path.join(project, "topic")
  const python =
    process.env.OMAGENTS_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3")
  const result = spawnSync(
    python,
    [
      DEEP_RESEARCH,
      "run-all",
      "--query",
      "Stable protocol architecture",
      "--workspace",
      workspace,
      "--skip-pre-research",
      "--mode",
      "quick",
    ],
    {
      cwd: project,
      encoding: "utf8",
      env: { ...process.env, OMAGENTS_SEARCH_PROVIDER: "exa", PYTHONIOENCODING: "utf8" },
    }
  )
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const output = result.stdout.replaceAll("\r\n", "\n")
  const actionAt = output.lastIndexOf('{\n  "action"')
  assert.ok(actionAt >= 0, result.stdout)
  const dispatch = JSON.parse(output.slice(actionAt))
  const prompt = dispatch.prompts.pi
  assert.match(prompt, /mcp__websearch__web_search_exa/)
  assert.match(prompt, /mcp__websearch__web_fetch_exa/)
  assert.doesNotMatch(prompt, /automatic fallback|Proxy owns|Keenable → You\.com/)

  const args = buildChildArgs({ prompt })
  assert.equal(args.at(-1), prompt)
  assert.equal(args.filter((value) => value === prompt).length, 1)
})

test("resolvePiInvocation prefers a real script and rejects Bun virtual paths", () => {
  assert.deepEqual(
    resolvePiInvocation({
      execPath: "/usr/bin/node",
      scriptPath: "/tmp/pi.js",
      exists: () => true,
    }),
    { command: "/usr/bin/node", prefixArgs: ["/tmp/pi.js"] }
  )
  assert.deepEqual(
    resolvePiInvocation({
      execPath: "/usr/bin/bun",
      scriptPath: "/$bunfs/root/pi.js",
      exists: () => true,
    }),
    { command: "pi", prefixArgs: [] }
  )
  assert.deepEqual(
    resolvePiInvocation({ execPath: "/usr/bin/node", scriptPath: undefined, exists: () => false }),
    { command: "pi", prefixArgs: [] }
  )
})
