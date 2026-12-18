import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { runDoctor } from "@omagents/core/hooks/doctor.js"
import { createCodexDoctorAdapter } from "../bin/doctor.js"

const cliPath = path.resolve(import.meta.dirname, "../bin/doctor.js")

function localServerFixture(root) {
  const methodsPath = path.join(root, "fixture-methods.log")
  const serverPath = path.join(root, "fixture-server.cjs")
  fs.writeFileSync(
    serverPath,
    `const fs = require("node:fs");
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
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {
        protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" }
      }}) + "\\n");
    } else if (message.method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "fixture" }] } }) + "\\n");
    }
  }
});
`
  )
  return { methodsPath, command: [process.execPath, serverPath, methodsPath] }
}

function adapterOptions(codexHome, overrides = {}) {
  return {
    codexHome,
    env: {},
    hostVersion: "fixture-version",
    coreVersion: "fixture-core",
    expectedSkills: { skills: [] },
    ...overrides,
    probes: { skills: () => ({ skills: [] }), ...(overrides.probes ?? {}) },
  }
}

test("Codex doctor derives installed skills from the injected cache manifest", async (t) => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-doctor-"))
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }))
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    '[plugins."omagents@omagents"]\nenabled = true\n'
  )
  const skillPath = path.join(
    codexHome,
    "plugins",
    "cache",
    "omagents",
    "omagents",
    "local",
    "skills",
    "fixture",
    "SKILL.md"
  )
  fs.mkdirSync(path.dirname(skillPath), { recursive: true })
  fs.writeFileSync(skillPath, "---\nname: fixture\n---\n")

  const adapter = createCodexDoctorAdapter({
    codexHome,
    env: {},
    hostVersion: "fixture-version",
    coreVersion: "fixture-core",
    expectedSkills: {
      skills: [{ id: "fixture", name: "fixture", source: "omagents" }],
    },
    mcpServers: {},
  })
  const report = await runDoctor(adapter)

  assert.equal(report.host, "codex")
  assert.equal(report.checks.find((check) => check.id === "registration").status, "pass")
  assert.equal(report.checks.find((check) => check.id === "skills").status, "pass")
  assert.equal(report.checks.find((check) => check.id === "board").status, "not_checked")
})

test("Codex doctor CLI rejects unknown arguments without invoking the installer", (t) => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-doctor-cli-"))
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }))
  const result = spawnSync(process.execPath, [cliPath, "--install"], {
    cwd: codexHome,
    env: { ...process.env, CODEX_HOME: codexHome },
    encoding: "utf8",
  })
  assert.equal(result.status, 1)
  assert.equal(result.stdout, "")
  assert.match(result.stderr, /Unknown or unexpected arguments/)
  assert.equal(fs.existsSync(path.join(codexHome, "plugins")), false)
})

test("Codex MCP evidence reads the installed plugin snapshot and applies user overrides", async (t) => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-doctor-effective-mcp-"))
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }))
  const cacheDirectory = path.join(codexHome, "plugins", "cache", "omagents", "omagents", "local")
  fs.mkdirSync(cacheDirectory, { recursive: true })
  const secret = "codex-snapshot-secret-not-in-env"
  fs.writeFileSync(
    path.join(cacheDirectory, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        websearch: { command: "node", args: ["snapshot.js"], env: { SESSION_TOKEN: secret } },
        remote: { url: "https://example.test/snapshot", headers: { "X-Api-Key": secret } },
      },
    })
  )
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    '[plugins."omagents@omagents"]\nenabled = true\n\n' +
      '[mcp_servers.websearch]\ncommand = "user-node"\nargs = ["user.js"]\nenabled = false\n\n' +
      `[mcp_servers.websearch.env]\nSESSION_TOKEN = "${secret}"\n`
  )

  const report = await runDoctor(
    createCodexDoctorAdapter({
      codexHome,
      env: {},
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      expectedSkills: { skills: [] },
      probes: { skills: () => ({ skills: [] }) },
    })
  )
  const route = report.checks.find((check) => check.id === "mcp.route")
  assert.equal(route.status, "pass")
  assert.equal(route.evidence.source, "host_effective_config")
  assert.equal(route.evidence.effectiveConfigKnown, true)
  const websearch = route.evidence.servers.find((server) => server.name === "websearch")
  assert.deepEqual(websearch.command, ["user-node", "user.js"])
  assert.equal(websearch.enabled, false)
  assert.deepEqual(websearch.environment, { SESSION_TOKEN: true })
  assert.equal(websearch.source, "user_config")
  assert.equal(
    route.evidence.servers.find((server) => server.name === "remote").source,
    "installed_plugin_snapshot"
  )
  assert.equal(JSON.stringify(report).includes(secret), false)
})

test("Codex defaults are labeled and a malformed plugin snapshot is not effective health", async (t) => {
  const defaultsHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-doctor-default-mcp-"))
  t.after(() => fs.rmSync(defaultsHome, { recursive: true, force: true }))
  const defaults = await runDoctor(
    createCodexDoctorAdapter({
      codexHome: defaultsHome,
      env: {},
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      expectedSkills: { skills: [] },
      probes: { skills: () => ({ skills: [] }) },
    })
  )
  const defaultRoute = defaults.checks.find((check) => check.id === "mcp.route")
  assert.equal(defaultRoute.status, "not_checked")
  assert.equal(defaultRoute.evidence.source, "resolved_defaults")

  const cacheDirectory = path.join(
    defaultsHome,
    "plugins",
    "cache",
    "omagents",
    "omagents",
    "local"
  )
  fs.mkdirSync(cacheDirectory, { recursive: true })
  fs.writeFileSync(path.join(cacheDirectory, ".mcp.json"), "{ malformed\n")
  const malformed = await runDoctor(
    createCodexDoctorAdapter({
      codexHome: defaultsHome,
      env: {},
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      expectedSkills: { skills: [] },
      probes: { skills: () => ({ skills: [] }) },
    })
  )
  assert.equal(malformed.checks.find((check) => check.id === "mcp.route").status, "not_checked")
})

test("Codex parses the complete TOML document and gates deep probes on valid enabled identity", async (t) => {
  for (const [label, source] of [
    ["duplicate enabled", '[plugins."omagents@omagents"]\nenabled = true\nenabled = false\n'],
    ["malformed later document", '[plugins."omagents@omagents"]\nenabled = true\n\nbroken = [\n'],
    [
      "multiline registration lookalike",
      '[other]\ntext = """\n[plugins."omagents@omagents"]\nenabled = true\n"""\n',
    ],
    ["numeric enabled", '[plugins."omagents@omagents"]\nenabled = 0\n'],
    ["string enabled", '[plugins."omagents@omagents"]\nenabled = "false"\n'],
    ["multiline enabled", '[plugins."omagents@omagents"]\nenabled = """\ntrue\n"""\n'],
  ]) {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-doctor-complete-toml-"))
    t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }))
    const server = localServerFixture(codexHome)
    fs.writeFileSync(path.join(codexHome, "config.toml"), source)
    const report = await runDoctor(
      createCodexDoctorAdapter(
        adapterOptions(codexHome, {
          mcpServers: { fixture: { type: "local", command: server.command } },
        })
      ),
      { deep: true }
    )
    assert.equal(report.checks.find((check) => check.id === "registration").status, "fail", label)
    assert.equal(
      report.checks.find((check) => check.id === "mcp.route").status,
      "not_checked",
      label
    )
    assert.equal(
      report.checks.find((check) => check.id === "mcp.route").evidence.effectiveConfigKnown,
      false,
      label
    )
    assert.equal(
      report.checks.find((check) => check.id === "mcp.deep").status,
      "not_checked",
      label
    )
    assert.equal(fs.existsSync(server.methodsPath), false, label)
  }
})

test("Codex disabled plugin identity does not trust or launch the installed snapshot", async (t) => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-doctor-disabled-plugin-"))
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }))
  const server = localServerFixture(codexHome)
  const cacheDirectory = path.join(codexHome, "plugins", "cache", "omagents", "omagents", "local")
  fs.mkdirSync(cacheDirectory, { recursive: true })
  fs.writeFileSync(
    path.join(cacheDirectory, ".mcp.json"),
    JSON.stringify({
      mcpServers: { fixture: { command: server.command[0], args: server.command.slice(1) } },
    })
  )
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    '[plugins."omagents@omagents"]\nenabled = false\n'
  )
  const report = await runDoctor(createCodexDoctorAdapter(adapterOptions(codexHome)), {
    deep: true,
  })
  assert.equal(report.checks.find((check) => check.id === "registration").status, "fail")
  assert.equal(report.checks.find((check) => check.id === "mcp.route").status, "not_checked")
  assert.equal(report.checks.find((check) => check.id === "mcp.deep").status, "not_checked")
  assert.equal(fs.existsSync(server.methodsPath), false)
})

test("Codex disabled local stdio snapshot entries never launch", async (t) => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-doctor-disabled-stdio-"))
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }))
  const server = localServerFixture(codexHome)
  const cacheDirectory = path.join(codexHome, "plugins", "cache", "omagents", "omagents", "local")
  fs.mkdirSync(cacheDirectory, { recursive: true })
  fs.writeFileSync(
    path.join(cacheDirectory, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        fixture: { command: server.command[0], args: server.command.slice(1), enabled: false },
      },
    })
  )
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    '[plugins."omagents@omagents"]\nenabled = true\n'
  )
  const report = await runDoctor(createCodexDoctorAdapter(adapterOptions(codexHome)), {
    deep: true,
  })
  assert.equal(report.checks.find((check) => check.id === "mcp.deep").status, "not_checked")
  assert.equal(fs.existsSync(server.methodsPath), false)
})

test("Codex enabled-only args-only and env-only local overrides retain the snapshot route", async (t) => {
  for (const [label, override, expectedCommand, expectedEnvironment] of [
    ["enabled only", "enabled = false\n", ["node", "snapshot.js"], undefined],
    ["args only", 'enabled = false\nargs = ["user.js"]\n', ["node", "user.js"], undefined],
    [
      "env only",
      'enabled = false\n\n[mcp_servers.websearch.env]\nSESSION_TOKEN = "hidden"\n',
      ["node", "snapshot.js"],
      { SESSION_TOKEN: true },
    ],
  ]) {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-doctor-local-overrides-"))
    t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }))
    const cacheDirectory = path.join(codexHome, "plugins", "cache", "omagents", "omagents", "local")
    fs.mkdirSync(cacheDirectory, { recursive: true })
    fs.writeFileSync(
      path.join(cacheDirectory, ".mcp.json"),
      JSON.stringify({ mcpServers: { websearch: { command: "node", args: ["snapshot.js"] } } })
    )
    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      `[plugins."omagents@omagents"]\nenabled = true\n\n[mcp_servers.websearch]\n${override}`
    )
    const report = await runDoctor(createCodexDoctorAdapter(adapterOptions(codexHome)))
    const route = report.checks.find((check) => check.id === "mcp.route")
    assert.equal(route.status, "pass", label)
    const websearch = route.evidence.servers.find((server) => server.name === "websearch")
    assert.deepEqual(websearch.command, expectedCommand, label)
    assert.equal(websearch.enabled, false, label)
    assert.deepEqual(websearch.environment, expectedEnvironment, label)
  }
})

test("Codex malformed enabled values fail closed without launching snapshot stdio", async (t) => {
  for (const enabled of [0, "false", null]) {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-doctor-invalid-enabled-"))
    t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }))
    const server = localServerFixture(codexHome)
    const cacheDirectory = path.join(codexHome, "plugins", "cache", "omagents", "omagents", "local")
    fs.mkdirSync(cacheDirectory, { recursive: true })
    fs.writeFileSync(
      path.join(cacheDirectory, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          fixture: { command: server.command[0], args: server.command.slice(1), enabled },
        },
      })
    )
    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      '[plugins."omagents@omagents"]\nenabled = true\n'
    )
    const report = await runDoctor(createCodexDoctorAdapter(adapterOptions(codexHome)), {
      deep: true,
    })
    assert.equal(report.checks.find((check) => check.id === "mcp.route").status, "fail")
    assert.equal(report.checks.find((check) => check.id === "mcp.deep").status, "not_checked")
    assert.equal(fs.existsSync(server.methodsPath), false)
  }
})

test("Codex end-to-end reports redact custom CLI and quoted diagnostic secrets", async (t) => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-doctor-redaction-"))
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }))
  const cacheDirectory = path.join(codexHome, "plugins", "cache", "omagents", "omagents", "local")
  fs.mkdirSync(cacheDirectory, { recursive: true })
  const secrets = ["codex-inline-secret", "codex-separated-secret", "codex-diagnostic-secret"]
  fs.writeFileSync(
    path.join(cacheDirectory, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        custom: {
          command: "node",
          args: ["server.js", `--api-key=${secrets[0]}`, "--custom-secret", secrets[1]],
          enabled: false,
        },
      },
    })
  )
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    '[plugins."omagents@omagents"]\nenabled = true\n'
  )
  const report = await runDoctor(
    createCodexDoctorAdapter(
      adapterOptions(codexHome, {
        probes: {
          skills: () => ({ skills: [] }),
          python: () => ({
            status: "pass",
            evidence: { message: `'custom-api-key' = '${secrets[2]}'` },
          }),
        },
      })
    )
  )
  const serialized = JSON.stringify(report)
  for (const secret of secrets) assert.equal(serialized.includes(secret), false, serialized)
})
