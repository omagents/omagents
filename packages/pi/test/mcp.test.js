import assert from "node:assert/strict"
import { test } from "node:test"

import * as core from "@omagents/core"

import { registerPiMcp, toPiMcpConfig } from "../src/mcp.js"

function fakePi() {
  const registered = {}
  return {
    registered,
    registerMcpServer(name, config) {
      registered[name] = config
    },
  }
}

test("maps Core local and remote entries to Pi registration shapes", () => {
  assert.deepEqual(
    toPiMcpConfig({ type: "local", command: ["node", "/abs/proxy.mjs"], environment: { A: "1" } }),
    { command: "node", args: ["/abs/proxy.mjs"], env: { A: "1" } }
  )
  assert.deepEqual(toPiMcpConfig({ type: "local", command: ["npx", "-y", "pkg"] }), {
    command: "npx",
    args: ["-y", "pkg"],
  })
  assert.deepEqual(
    toPiMcpConfig({ type: "remote", url: "https://example.test/mcp", headers: { "X-Key": "k" } }),
    { url: "https://example.test/mcp", headers: { "X-Key": "k" } }
  )
  assert.deepEqual(toPiMcpConfig({ type: "remote", url: "https://example.test/mcp" }), {
    url: "https://example.test/mcp",
  })
})

test("registers the auto proxy and marks large catalogs deferred", () => {
  const pi = fakePi()
  const names = registerPiMcp(pi, {
    env: { OMAGENTS_SEARCH_PROVIDER: "auto", GITHUB_TOKEN: "token" },
    core,
  })

  assert.ok(names.includes("websearch"))
  assert.ok(names.includes("github"))
  assert.equal(pi.registered.websearch.command, "node")
  assert.ok(pi.registered.websearch.args[0].endsWith("index.mjs"))
  assert.equal(pi.registered.websearch.exposure, "direct")
  assert.equal(pi.registered.github.exposure, "deferred")
  assert.equal(pi.registered.agentmemory.exposure, "deferred")
  assert.equal(pi.registered.context7.exposure, "direct")
  assert.equal(pi.registered.codegraph.exposure, "direct")
  assert.match(pi.registered.websearch.description, /Search/)
  assert.equal(pi.registered.websearch.env, undefined)
})

test("uses grep.app instead of GitHub when no token is available", () => {
  const pi = fakePi()
  registerPiMcp(pi, { env: { OMAGENTS_SEARCH_PROVIDER: "auto" }, core })

  assert.equal(pi.registered.github, undefined)
  assert.equal(pi.registered.grep_app.exposure, "direct")
  assert.equal(pi.registered.grep_app.url, "https://mcp.grep.app")
})

test("passes search credentials through the auto proxy environment only", () => {
  const pi = fakePi()
  registerPiMcp(pi, {
    env: { OMAGENTS_SEARCH_PROVIDER: "auto", EXA_API_KEY: "exa", YDC_API_KEY: "ydc" },
    core,
  })

  assert.deepEqual(pi.registered.websearch.env, { EXA_API_KEY: "exa", YDC_API_KEY: "ydc" })
})

test("explicit providers register their direct endpoints without the proxy", () => {
  const pi = fakePi()
  registerPiMcp(pi, {
    env: { OMAGENTS_SEARCH_PROVIDER: "youcom", YDC_API_KEY: "ydc" },
    core,
  })

  assert.equal(pi.registered.websearch, undefined)
  assert.equal(pi.registered.youdotcom.url, "https://api.you.com/mcp")
  assert.deepEqual(pi.registered.youdotcom.headers, { Authorization: "Bearer ydc" })
  assert.equal(pi.registered.youdotcom.exposure, "direct")
})

test("explicit Exa registration never advertises automatic proxy fallback", () => {
  const pi = fakePi()
  registerPiMcp(pi, {
    env: { OMAGENTS_SEARCH_PROVIDER: "exa", EXA_API_KEY: "exa" },
    core,
  })

  assert.equal(pi.registered.websearch.url, "https://mcp.exa.ai/mcp")
  assert.deepEqual(pi.registered.websearch.headers, { "x-api-key": "exa" })
  assert.equal(pi.registered.websearch.exposure, "direct")
  assert.match(pi.registered.websearch.description, /Exa/)
  assert.doesNotMatch(pi.registered.websearch.description, /fallback|Proxy|Keenable|You\.com/i)
})

test("an invalid search provider surfaces instead of silently registering nothing", () => {
  assert.throws(
    () => registerPiMcp(fakePi(), { env: { OMAGENTS_SEARCH_PROVIDER: "bing" }, core }),
    /Unsupported OMAGENTS_SEARCH_PROVIDER/
  )
})

test("a host without registerMcpServer is a no-op, not a crash", () => {
  assert.deepEqual(registerPiMcp({}, { env: {}, core }), [])
})
