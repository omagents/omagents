import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { runDoctor } from "@omagents/core/hooks/doctor.js"
import { createOpenCodeDoctorAdapter } from "../bin/doctor.js"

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
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {
        tools: [{ name: "fixture", inputSchema: { type: "object" } }]
      } }) + "\\n");
    }
  }
});
`
  )
  return { methodsPath, command: [process.execPath, serverPath, methodsPath] }
}

function disabledDefaults(command, enabled = false) {
  return {
    websearch: { type: "local", command, enabled },
    agentmemory: { type: "remote", url: "https://example.test/disabled", enabled: false },
    codegraph: { type: "remote", url: "https://example.test/disabled", enabled: false },
    context7: { type: "remote", url: "https://example.test/disabled", enabled: false },
    grep_app: { type: "remote", url: "https://example.test/disabled", enabled: false },
  }
}

test("OpenCode doctor uses injected config and skill manifest without loading the plugin", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-doctor-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const configPath = path.join(root, "opencode.jsonc")
  fs.writeFileSync(configPath, '{ // local registration\n "plugin": ["@omagents/omagents"], }\n')
  const skillPath = path.join(root, "skills", "fixture", "SKILL.md")
  fs.mkdirSync(path.dirname(skillPath), { recursive: true })
  fs.writeFileSync(skillPath, "---\nname: fixture\n---\n")

  const adapter = createOpenCodeDoctorAdapter({
    home: root,
    cwd: root,
    env: {},
    hostVersion: "fixture-version",
    coreVersion: "fixture-core",
    configLocations: [{ id: "project", path: configPath, kind: "jsonc" }],
    expectedSkills: {
      skills: [{ id: "fixture", name: "fixture", path: skillPath }],
    },
    mcpServers: {},
  })
  const report = await runDoctor(adapter)

  assert.equal(report.host, "opencode")
  assert.equal(report.hostVersion, "fixture-version")
  assert.equal(report.checks.find((check) => check.id === "registration").status, "pass")
  assert.equal(report.checks.find((check) => check.id === "skills").status, "pass")
  assert.equal(report.checks.find((check) => check.id === "skills").evidence.expectedCount, 1)
})

test("OpenCode doctor CLI rejects unknown arguments", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-doctor-cli-"))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const result = spawnSync(process.execPath, [cliPath, "--not-a-doctor-option"], {
    cwd: home,
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, "config") },
    encoding: "utf8",
  })
  assert.equal(result.status, 1)
  assert.equal(result.stdout, "")
  assert.match(result.stderr, /Unknown or unexpected arguments/)
})

test("OpenCode registration requires exact package identity and source boundaries", async (t) => {
  for (const [source, expected] of [
    ["@omagents/omagents@1.2.3", "pass"],
    ["@omagents/omagents-extra", "fail"],
    ["@omagents/omagents@1.2.3/unexpected", "fail"],
    [{ package: "@omagents/omagents@latest" }, "pass"],
    [{ package: "@omagents/omagents-extra" }, "fail"],
  ]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-doctor-registration-"))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const configPath = path.join(root, "opencode.json")
    fs.writeFileSync(configPath, JSON.stringify({ plugin: [source] }))
    const report = await runDoctor(
      createOpenCodeDoctorAdapter({
        home: root,
        cwd: root,
        env: {},
        hostVersion: "fixture-version",
        coreVersion: "fixture-core",
        configLocations: [{ id: "project", path: configPath, kind: "json" }],
        expectedSkills: { skills: [] },
        mcpServers: {},
        probes: { skills: () => ({ skills: [] }) },
      })
    )
    assert.equal(
      report.checks.find((check) => check.id === "registration").status,
      expected,
      JSON.stringify(source)
    )
  }
})

test("OpenCode MCP evidence uses host-effective user overrides and marks disabled entries", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-doctor-effective-mcp-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const configPath = path.join(root, "opencode.json")
  const secret = "opencode-config-secret-not-in-env"
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      plugin: ["@omagents/omagents"],
      mcp: {
        websearch: {
          type: "remote",
          url: `https://example.test/override?sessionToken=${secret}`,
          headers: { "X-Api-Key": secret },
        },
        custom: { type: "local", command: ["node", "custom.js"], enabled: false },
      },
    })
  )
  const report = await runDoctor(
    createOpenCodeDoctorAdapter({
      home: root,
      cwd: root,
      env: {},
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      configLocations: [{ id: "project", path: configPath, kind: "json" }],
      expectedSkills: { skills: [] },
      probes: { skills: () => ({ skills: [] }) },
    })
  )
  const route = report.checks.find((check) => check.id === "mcp.route")
  assert.equal(route.status, "pass")
  assert.equal(route.evidence.source, "host_effective_config")
  assert.equal(route.evidence.effectiveConfigKnown, true)
  const websearch = route.evidence.servers.find((server) => server.name === "websearch")
  assert.equal(websearch.url, "https://example.test/override")
  assert.equal(websearch.source, "user_config")
  assert.equal(route.evidence.servers.find((server) => server.name === "custom").enabled, false)
  assert.equal(JSON.stringify(report).includes(secret), false)
})

test("OpenCode deep MCP probing launches the effective override instead of resolved defaults", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-doctor-deep-effective-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const methodsPath = path.join(root, "methods.log")
  const serverPath = path.join(root, "server.cjs")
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
        protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "override", version: "1" }
      }}) + "\\n");
    } else if (message.method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {
        tools: [{ name: "effective-tool", inputSchema: { type: "object" } }]
      }}) + "\\n");
    }
  }
});
`
  )
  const configPath = path.join(root, "opencode.json")
  const disabled = { type: "remote", url: "https://example.test/disabled", enabled: false }
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      plugin: ["@omagents/omagents"],
      mcp: {
        websearch: { type: "local", command: [process.execPath, serverPath, methodsPath] },
        agentmemory: disabled,
        codegraph: disabled,
        context7: disabled,
        grep_app: disabled,
      },
    })
  )
  const report = await runDoctor(
    createOpenCodeDoctorAdapter({
      home: root,
      cwd: root,
      env: {},
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      configLocations: [{ id: "project", path: configPath, kind: "json" }],
      expectedSkills: { skills: [] },
      probes: { skills: () => ({ skills: [] }) },
    }),
    { deep: true }
  )
  const deep = report.checks.find((check) => check.id === "mcp.deep")
  const websearch = deep.evidence.servers.find((server) => server.name === "websearch")
  assert.equal(websearch.status, "pass")
  assert.deepEqual(websearch.tools, ["effective-tool"])
  assert.deepEqual(fs.readFileSync(methodsPath, "utf8").trim().split("\n"), [
    "initialize",
    "notifications/initialized",
    "tools/list",
  ])
})

test("OpenCode MCP health is not_checked when effective configuration cannot be read", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-doctor-unknown-mcp-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const configPath = path.join(root, "opencode.json")
  fs.writeFileSync(configPath, "{ invalid\n")
  const report = await runDoctor(
    createOpenCodeDoctorAdapter({
      home: root,
      cwd: root,
      env: {},
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      configLocations: [{ id: "project", path: configPath, kind: "json" }],
      expectedSkills: { skills: [] },
      probes: { skills: () => ({ skills: [] }) },
    })
  )
  const route = report.checks.find((check) => check.id === "mcp.route")
  assert.equal(route.status, "not_checked")
  assert.equal(route.evidence.effectiveConfigKnown, false)
})

test("OpenCode rejects non-object config and inactive registration before effective MCP probing", async (t) => {
  for (const [label, source] of [
    ["array", []],
    ["string", "invalid"],
    ["number", 42],
    ["null", null],
    ["empty", {}],
    ["wrong plugin", { plugin: ["@omagents/omagents-extra"] }],
    ["disabled plugin", { plugin: [{ package: "@omagents/omagents", enabled: false }] }],
    ["malformed plugin enabled", { plugin: [{ package: "@omagents/omagents", enabled: "false" }] }],
  ]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-doctor-invalid-root-"))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const server = localServerFixture(root)
    const configPath = path.join(root, "opencode.json")
    fs.writeFileSync(configPath, JSON.stringify(source))
    const report = await runDoctor(
      createOpenCodeDoctorAdapter({
        home: root,
        cwd: root,
        env: {},
        hostVersion: "fixture-version",
        coreVersion: "fixture-core",
        configLocations: [{ id: "project", path: configPath, kind: "json" }],
        expectedSkills: { skills: [] },
        mcpServers: { fixture: { type: "local", command: server.command } },
        probes: { skills: () => ({ skills: [] }) },
      }),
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

test("OpenCode disabled local stdio overrides never create a fixture process or method log", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-doctor-disabled-stdio-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const server = localServerFixture(root)
  const configPath = path.join(root, "opencode.json")
  fs.writeFileSync(
    configPath,
    JSON.stringify({ plugin: ["@omagents/omagents"], mcp: disabledDefaults(server.command) })
  )
  const report = await runDoctor(
    createOpenCodeDoctorAdapter({
      home: root,
      cwd: root,
      env: {},
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      configLocations: [{ id: "project", path: configPath, kind: "json" }],
      expectedSkills: { skills: [] },
      probes: { skills: () => ({ skills: [] }) },
    }),
    { deep: true }
  )
  assert.equal(report.checks.find((check) => check.id === "mcp.deep").status, "not_checked")
  assert.equal(fs.existsSync(server.methodsPath), false)
})

test("OpenCode end-to-end reports redact unregistered custom secret forms", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-doctor-redaction-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const configPath = path.join(root, "opencode.json")
  const secrets = [
    "opencode-inline-secret",
    "opencode-separated-secret",
    "opencode-diagnostic-secret",
  ]
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      plugin: ["@omagents/omagents"],
      mcp: {
        custom: {
          type: "local",
          command: ["node", "server.js", `--api-key=${secrets[0]}`, "--custom-secret", secrets[1]],
          enabled: false,
        },
      },
    })
  )
  const report = await runDoctor(
    createOpenCodeDoctorAdapter({
      home: root,
      cwd: root,
      env: {},
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      configLocations: [{ id: "project", path: configPath, kind: "json" }],
      expectedSkills: { skills: [] },
      probes: {
        skills: () => ({ skills: [] }),
        python: () => ({
          status: "pass",
          evidence: { message: `"customSecret"="${secrets[2]}"` },
        }),
      },
    })
  )
  const serialized = JSON.stringify(report)
  for (const secret of secrets) assert.equal(serialized.includes(secret), false, serialized)
  const custom = report.checks
    .find((check) => check.id === "mcp.route")
    .evidence.servers.find((server) => server.name === "custom")
  assert.deepEqual(custom.command, [
    "node",
    "server.js",
    "--api-key=[REDACTED]",
    "--custom-secret",
    "[REDACTED]",
  ])
})

test("OpenCode default locations ignore missing optional files during effective deep probing", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-doctor-default-locations-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const server = localServerFixture(root)
  fs.writeFileSync(
    path.join(root, "opencode.json"),
    JSON.stringify({
      plugin: ["@omagents/omagents"],
      mcp: disabledDefaults(server.command, true),
    })
  )

  const report = await runDoctor(
    createOpenCodeDoctorAdapter({
      home: root,
      cwd: root,
      env: { XDG_CONFIG_HOME: path.join(root, "missing-config-home") },
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      expectedSkills: { skills: [] },
      probes: { skills: () => ({ skills: [] }) },
    }),
    { deep: true }
  )

  const registration = report.checks.find((check) => check.id === "registration")
  const route = report.checks.find((check) => check.id === "mcp.route")
  const deep = report.checks.find((check) => check.id === "mcp.deep")
  assert.equal(registration.status, "pass")
  assert.equal(route.status, "pass")
  assert.equal(route.evidence.effectiveConfigKnown, true)
  assert.equal(deep.evidence.servers.find((entry) => entry.name === "websearch").status, "pass")
  assert.deepEqual(fs.readFileSync(server.methodsPath, "utf8").trim().split("\n"), [
    "initialize",
    "notifications/initialized",
    "tools/list",
  ])
})
