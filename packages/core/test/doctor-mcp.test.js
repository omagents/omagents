import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import * as doctor from "../hooks/doctor.js"

const { createStdioMcpDeepProbe, probeStdioMcpServer, resolveMcpCommand } = doctor

const SERVER_SOURCE = `
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (buffer.includes("\\n")) {
    const index = buffer.indexOf("\\n");
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    fs.appendFileSync(process.argv[2], message.method + "\\n");
    if (message.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        serverInfo: { name: "fixture", version: process.env.npm_config_offline || "missing" }
      }}) + "\\n");
    } else if (message.method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {
        tools: [{ name: "search", inputSchema: { type: "object" } }]
      }}) + "\\n");
    } else if (message.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: {
        code: -32601, message: "unexpected method"
      }}) + "\\n");
    }
  }
});
`

function fixture(t, source = SERVER_SOURCE) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-mcp-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const scriptPath = path.join(directory, "server.cjs")
  const methodsPath = path.join(directory, "methods.log")
  fs.writeFileSync(scriptPath, `const fs = require("node:fs");\n${source}`)
  return {
    methodsPath,
    definition: {
      type: "local",
      command: [process.execPath, scriptPath, methodsPath],
    },
  }
}

test("npx resolves to its JavaScript CLI on Windows without a batch shell", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-npx-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const npxCli = path.join(root, "node_modules", "npm", "bin", "npx-cli.js")
  fs.mkdirSync(path.dirname(npxCli), { recursive: true })
  fs.writeFileSync(npxCli, "// fixture\n")
  const execPath = path.join(root, "node.exe")

  assert.deepEqual(
    resolveMcpCommand("npx", ["-y", "fixture-server"], {
      env: {},
      platform: "win32",
      execPath,
    }),
    [execPath, npxCli, "-y", "fixture-server"]
  )
})

test("deep MCP probing is initialize/tools/list only and leaves remote routes offline", async (t) => {
  const server = fixture(t)
  const probe = createStdioMcpDeepProbe({
    servers: {
      local: server.definition,
      remote: { type: "remote", url: "http://127.0.0.1:1/mcp" },
    },
  })
  const result = await probe({ timeoutMs: 2000 })

  assert.equal(result.status, "warn")
  const local = result.evidence.servers.find((entry) => entry.name === "local")
  assert.equal(local.status, "pass")
  assert.equal(local.toolCount, 1)
  assert.equal(local.serverInfo.version, "true")
  assert.deepEqual(local.tools, ["search"])
  assert.equal(
    result.evidence.servers.find((entry) => entry.name === "remote").status,
    "not_checked"
  )
  assert.deepEqual(fs.readFileSync(server.methodsPath, "utf8").trim().split("\n"), [
    "initialize",
    "notifications/initialized",
    "tools/list",
  ])
})

test("stdio MCP timeout and cancellation stop the child and retain their error classes", async (t) => {
  const silent = fixture(t, "process.stdin.resume();\n")
  await assert.rejects(
    () => probeStdioMcpServer("silent", silent.definition, { timeoutMs: 20 }),
    (error) => error.code === "DOCTOR_TIMEOUT"
  )

  const controller = new AbortController()
  const pending = probeStdioMcpServer("silent", silent.definition, {
    signal: controller.signal,
    timeoutMs: 5000,
  })
  controller.abort()
  await assert.rejects(
    () => pending,
    (error) => error.code === "DOCTOR_CANCELLED"
  )
})

test("an empty MCP catalog is unavailable rather than a successful deep probe", async () => {
  const result = await createStdioMcpDeepProbe({ servers: {} })({ timeoutMs: 20 })
  assert.equal(result.status, "unavailable")
  assert.equal(result.evidence.reason, "empty_mcp_catalog")
  assert.deepEqual(result.evidence.servers, [])
})

test("disabled MCP servers are not launched during deep probing", async (t) => {
  const server = fixture(t)
  const result = await createStdioMcpDeepProbe({
    servers: { local: { ...server.definition, enabled: false } },
  })({ timeoutMs: 100 })

  assert.equal(result.status, "not_checked")
  assert.equal(result.evidence.servers[0].status, "not_checked")
  assert.equal(result.evidence.servers[0].reason, "disabled")
  assert.equal(fs.existsSync(server.methodsPath), false)
})

test("MCP response lines and buffered bytes are bounded and overflow triggers cleanup", async (t) => {
  const overflowing = fixture(
    t,
    `process.stdin.resume();
process.stdout.write("x".repeat(4096));
setInterval(() => {}, 1000);
`
  )
  await assert.rejects(
    () =>
      probeStdioMcpServer("overflow", overflowing.definition, {
        timeoutMs: 1000,
        maxBufferedBytes: 1024,
        maxLineBytes: 256,
        maxResponseBytes: 256,
      }),
    (error) => error.code === "MCP_OUTPUT_LIMIT"
  )
})

test("MCP retained tool metadata is bounded by count and total name bytes", async (t) => {
  const tools = fixture(
    t,
    `let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (buffer.includes("\\n")) {
    const index = buffer.indexOf("\\n");
    const message = JSON.parse(buffer.slice(0, index));
    buffer = buffer.slice(index + 1);
    if (message.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {
        protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" }
      }}) + "\\n");
    } else if (message.method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {
        tools: [
          { name: "first", inputSchema: { type: "object" } },
          { name: "second", inputSchema: { type: "object" } },
          { name: "third", inputSchema: { type: "object" } }
        ]
      }}) + "\\n");
    }
  }
});
`
  )
  await assert.rejects(
    () =>
      probeStdioMcpServer("tools", tools.definition, {
        timeoutMs: 1000,
        maxToolCount: 2,
        maxToolMetadataBytes: 64,
      }),
    (error) => error.code === "MCP_TOOL_LIMIT"
  )
})

function handshakeFixture(t, initializeExpression, toolsExpression) {
  return fixture(
    t,
    `const initializeResult = (${initializeExpression});
const toolsResult = (${toolsExpression});
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (buffer.includes("\\n")) {
    const index = buffer.indexOf("\\n");
    const message = JSON.parse(buffer.slice(0, index));
    buffer = buffer.slice(index + 1);
    fs.appendFileSync(process.argv[2], message.method + "\\n");
    if (message.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: initializeResult }) + "\\n");
    } else if (message.method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: toolsResult }) + "\\n");
    }
  }
});
`
  )
}

const VALID_INITIALIZE = `{ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" } }`
const VALID_TOOLS = `{ tools: [{ name: "search", inputSchema: { type: "object" } }] }`

test("initialize results are completely validated before the initialized notification", async (t) => {
  for (const expression of [
    "undefined",
    "null",
    "42",
    '"primitive"',
    "{ capabilities: {}, serverInfo: { name: 'fixture', version: '1' } }",
    "{ protocolVersion: '2025-06-18', capabilities: null, serverInfo: { name: 'fixture', version: '1' } }",
    "{ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: '', version: '1' } }",
    "{ protocolVersion: '   ', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } }",
    "{ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: '   ', version: '1' } }",
    "{ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fixture', version: '   ' } }",
  ]) {
    const server = handshakeFixture(t, expression, VALID_TOOLS)
    await assert.rejects(
      () => probeStdioMcpServer("invalid-initialize", server.definition, { timeoutMs: 1000 }),
      (error) => error.code === "MCP_PROTOCOL_ERROR"
    )
    assert.equal(fs.readFileSync(server.methodsPath, "utf8"), "initialize\n", expression)
  }
})

test("tool catalogs require plain tools, nonblank names, and valid input schemas", async (t) => {
  for (const expression of [
    "{ tools: [null] }",
    "{ tools: ['search'] }",
    "{ tools: [[]] }",
    "{ tools: [{ name: '   ', inputSchema: { type: 'object' } }] }",
    "{ tools: [{ name: 'search' }] }",
    "{ tools: [{ name: 'search', inputSchema: null }] }",
    "{ tools: [{ name: 'search', inputSchema: [] }] }",
    "{ tools: [{ name: 'search', inputSchema: {} }] }",
    "{ tools: [{ name: 'search', inputSchema: { type: 'array' } }] }",
    "{ tools: [{ name: 'search', inputSchema: { type: 'object', properties: null } }] }",
    "{ tools: [{ name: 'search', inputSchema: { type: 'object', properties: [] } }] }",
    "{ tools: [{ name: 'search', inputSchema: { type: 'object', required: 'query' } }] }",
    "{ tools: [{ name: 'search', inputSchema: { type: 'object', required: [42] } }] }",
  ]) {
    const server = handshakeFixture(t, VALID_INITIALIZE, expression)
    await assert.rejects(
      () => probeStdioMcpServer("invalid-tools", server.definition, { timeoutMs: 1000 }),
      (error) => error.code === "MCP_PROTOCOL_ERROR",
      expression
    )
  }

  const server = handshakeFixture(
    t,
    VALID_INITIALIZE,
    "{ tools: [{ name: '   ', inputSchema: { type: 'object' } }] }"
  )
  const deep = await createStdioMcpDeepProbe({ servers: { invalid: server.definition } })({
    timeoutMs: 1000,
  })
  assert.equal(deep.status, "fail")
  assert.equal(deep.evidence.servers[0].status, "fail")
})

test("empty tools catalogs are unavailable and cannot produce a passing deep probe", async (t) => {
  const server = handshakeFixture(t, VALID_INITIALIZE, "{ tools: [] }")
  const direct = await probeStdioMcpServer("empty-tools", server.definition, { timeoutMs: 1000 })
  assert.equal(direct.status, "unavailable")
  assert.equal(direct.toolCount, 0)

  const second = handshakeFixture(t, VALID_INITIALIZE, "{ tools: [] }")
  const deep = await createStdioMcpDeepProbe({ servers: { empty: second.definition } })({
    timeoutMs: 1000,
  })
  assert.equal(deep.status, "unavailable")
  assert.equal(deep.evidence.servers[0].status, "unavailable")
})

test("malformed MCP definitions fail the whole deep catalog before any server launch", async (t) => {
  const server = fixture(t)
  for (const enabled of [0, "false", null]) {
    const result = await createStdioMcpDeepProbe({
      servers: {
        good: server.definition,
        bad: { type: "local", command: ["node", "bad.js"], enabled },
      },
    })({ timeoutMs: 100 })
    assert.equal(result.status, "fail")
    assert.equal(result.evidence.reason, "malformed_mcp_catalog")
    assert.equal(fs.existsSync(server.methodsPath), false)
  }
})

test("buffered, complete-line, incomplete-line, and response byte limits fail independently", async (t) => {
  const buffered = fixture(
    t,
    `process.stdin.resume();
process.stdout.write("x".repeat(128));
setInterval(() => {}, 1000);
`
  )
  await assert.rejects(
    () =>
      probeStdioMcpServer("buffered", buffered.definition, {
        timeoutMs: 1000,
        maxBufferedBytes: 32,
        maxLineBytes: 1024,
        maxResponseBytes: 1024,
      }),
    (error) => error.code === "MCP_OUTPUT_LIMIT" && /buffered/.test(error.message)
  )

  const complete = handshakeFixture(
    t,
    `{ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "${"x".repeat(256)}", version: "1" } }`,
    VALID_TOOLS
  )
  await assert.rejects(
    () =>
      probeStdioMcpServer("complete", complete.definition, {
        timeoutMs: 1000,
        maxBufferedBytes: 4096,
        maxLineBytes: 128,
        maxResponseBytes: 4096,
      }),
    (error) => error.code === "MCP_OUTPUT_LIMIT" && /response-line/.test(error.message)
  )

  const incomplete = fixture(
    t,
    `process.stdin.resume();
process.stdout.write("x".repeat(128));
setInterval(() => {}, 1000);
`
  )
  await assert.rejects(
    () =>
      probeStdioMcpServer("incomplete", incomplete.definition, {
        timeoutMs: 1000,
        maxBufferedBytes: 1024,
        maxLineBytes: 32,
        maxResponseBytes: 1024,
      }),
    (error) => error.code === "MCP_OUTPUT_LIMIT" && /incomplete-line/.test(error.message)
  )

  const response = handshakeFixture(
    t,
    `{ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "${"x".repeat(256)}", version: "1" } }`,
    VALID_TOOLS
  )
  await assert.rejects(
    () =>
      probeStdioMcpServer("response", response.definition, {
        timeoutMs: 1000,
        maxBufferedBytes: 4096,
        maxLineBytes: 4096,
        maxResponseBytes: 128,
      }),
    (error) => error.code === "MCP_OUTPUT_LIMIT" && /response-line/.test(error.message)
  )
})

test("tool count and UTF-8 tool-name metadata limits fail independently", async (t) => {
  const count = handshakeFixture(
    t,
    VALID_INITIALIZE,
    `{ tools: [
      { name: "a", inputSchema: { type: "object" } },
      { name: "b", inputSchema: { type: "object" } },
      { name: "c", inputSchema: { type: "object" } }
    ] }`
  )
  await assert.rejects(
    () =>
      probeStdioMcpServer("count", count.definition, {
        timeoutMs: 1000,
        maxToolCount: 2,
        maxToolMetadataBytes: 1024,
      }),
    (error) => error.code === "MCP_TOOL_LIMIT" && /too many tools/.test(error.message)
  )

  const metadata = handshakeFixture(
    t,
    VALID_INITIALIZE,
    `{ tools: [{ name: "工具", inputSchema: { type: "object" } }] }`
  )
  await assert.rejects(
    () =>
      probeStdioMcpServer("metadata", metadata.definition, {
        timeoutMs: 1000,
        maxToolCount: 2,
        maxToolMetadataBytes: 5,
      }),
    (error) => error.code === "MCP_TOOL_LIMIT" && /metadata/.test(error.message)
  )
})

test("MCP cancellation preserves the first stop reason through tree cleanup", async (t) => {
  const silent = fixture(t, "process.stdin.resume();\n")
  const controller = new AbortController()
  const pending = probeStdioMcpServer("silent", silent.definition, {
    signal: controller.signal,
    timeoutMs: 15,
  })
  const rejection = assert.rejects(
    () => pending,
    (error) => error.code === "DOCTOR_TIMEOUT"
  )
  await new Promise((resolve) => setTimeout(resolve, 30))
  controller.abort(new Error("late cancellation"))
  await rejection
})
