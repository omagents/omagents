import assert from "node:assert/strict"
import { test } from "node:test"

import { buildChildArgs, createChildRunner, resolvePiInvocation } from "../src/runner.js"

const FIXTURE = new URL("./fixtures/fake-pi-child.mjs", import.meta.url).pathname

function startFixture(mode, { killTimeoutMs } = {}) {
  const runner = createChildRunner({
    env: { ...process.env, OMAGENTS_PI_FIXTURE_MODE: mode },
    execPath: process.execPath,
    scriptPath: FIXTURE,
    killTimeoutMs,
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
  return { handle, exits, events }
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
