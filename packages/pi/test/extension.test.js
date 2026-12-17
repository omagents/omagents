import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import * as core from "@omagents/core"

import extension from "../src/extension.js"

function createFakePi() {
  const handlers = new Map()
  const registered = {}
  return {
    handlers,
    registered,
    on(event, handler) {
      handlers.set(event, handler)
    },
    registerMcpServer(name, config) {
      registered[name] = config
    },
  }
}

function makeOptions(t) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-extension-"))
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }))
  return {
    configDir,
    version: "9.9.9",
    env: { PATH: process.env.PATH, OMAGENTS_SEARCH_PROVIDER: "auto" },
    ensureBaseEnvironment: async () => ({}),
  }
}

test("the extension wires MCP, lazy skills, the contract, and first-session Python", async (t) => {
  const pi = createFakePi()
  extension(pi, makeOptions(t))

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

test("an invalid search provider degrades MCP only, never the session", async (t) => {
  const pi = createFakePi()
  const options = makeOptions(t)
  options.env = { PATH: process.env.PATH, OMAGENTS_SEARCH_PROVIDER: "bing" }
  const logged = []
  const original = console.error
  console.error = (message) => logged.push(String(message))
  t.after(() => (console.error = original))

  assert.doesNotThrow(() => extension(pi, options))
  assert.deepEqual(pi.registered, {})
  assert.ok(logged.some((line) => line.includes("MCP registration failed")))
})

test("Core stays the only rendering source; the extension imports no Pi packages", () => {
  const source = fs.readFileSync(new URL("../src/extension.js", import.meta.url), "utf8")
  assert.doesNotMatch(source, /@earendil-works/)
  assert.match(source, /from "@omagents\/core"/)
  assert.ok(core.listSkillDefinitions({ host: "pi" }).length >= 34)
})
