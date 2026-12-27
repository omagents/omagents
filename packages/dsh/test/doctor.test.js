import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { runDoctor } from "@omagents/core/hooks/doctor.js"
import { createDshDoctorAdapter, runDshDoctorCli } from "../bin/doctor.js"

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

function health(status = "ready") {
  const record = {
    status,
    diagnostics:
      status === "ready" ? [] : [{ code: "FIXTURE_DEGRADED", message: "fixture degradation" }],
  }
  return Object.fromEntries(
    [
      "host",
      "persistence",
      "skills",
      "mcp",
      "python",
      "tracking",
      "tools",
      "commands",
      "context",
    ].map((key) => [key, record])
  )
}

test("DSH doctor consumes supplied runtime health without loading the Host runtime", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-doctor-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const skillPath = path.join(root, "fixture", "SKILL.md")
  fs.mkdirSync(path.dirname(skillPath), { recursive: true })
  fs.writeFileSync(skillPath, "---\nname: fixture\n---\n")

  const adapter = createDshDoctorAdapter({
    env: {},
    runtimeHealth: health(),
    hostVersion: "fixture-version",
    coreVersion: "fixture-core",
    expectedSkills: { skills: [{ id: "fixture", name: "fixture", path: skillPath }] },
    mcpServers: {},
    probes: {
      python: () => ({ status: "pass", evidence: { imports: { jinja2: true } } }),
    },
  })
  const report = await runDoctor(adapter)

  assert.equal(report.host, "dsh")
  assert.equal(report.checks.find((check) => check.id === "registration").status, "pass")
  assert.equal(report.checks.find((check) => check.id === "board").status, "pass")
  assert.equal(
    report.checks.find((check) => check.id === "board").evidence.source,
    "runtime_health"
  )

  const degraded = createDshDoctorAdapter({
    env: {},
    runtimeHealth: { ...health(), persistence: health("degraded").persistence },
    hostVersion: "fixture-version",
    coreVersion: "fixture-core",
    expectedSkills: { skills: [{ id: "fixture", name: "fixture", path: skillPath }] },
    mcpServers: {},
    probes: { python: () => ({ status: "pass" }) },
  })
  const degradedReport = await runDoctor(degraded)
  assert.equal(degradedReport.checks.find((check) => check.id === "board").status, "fail")
  assert.ok(degradedReport.diagnostics.some((entry) => entry.code === "FIXTURE_DEGRADED"))
})

test("DSH doctor neither probes nor repairs legacy Board Service storage", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-doctor-memory-board-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const profileDirectory = path.join(root, "profiles", "web")
  const dataDirectory = path.join(profileDirectory, "omagents")
  fs.mkdirSync(path.join(dataDirectory, "profile-tenure"), { recursive: true })
  const boardPath = path.join(dataDirectory, "job-board.json")
  fs.writeFileSync(boardPath, "not json", "utf8")

  const adapter = createDshDoctorAdapter({
    env: {},
    profileDirectory,
    hostVersion: "fixture-version",
    coreVersion: "fixture-core",
    expectedSkills: { skills: [] },
    mcpServers: {},
  })
  assert.equal(adapter.repair, undefined)
  const board = await adapter.probes.board({})
  assert.equal(board.status, "not_checked")
  assert.equal(board.evidence.reason, "runtime_health_required_for_process_local_board")
  assert.match(board.remediation, /process-local/)
  assert.equal(fs.readFileSync(boardPath, "utf8"), "not json")
  assert.equal(fs.existsSync(path.join(dataDirectory, "board-service")), false)
})

test("DSH standalone CLI reads an exported runtime health JSON file", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-doctor-cli-"))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const healthPath = path.join(home, "health.json")
  fs.writeFileSync(healthPath, JSON.stringify(health()))
  const result = spawnSync(process.execPath, [cliPath, "--runtime-health", healthPath], {
    cwd: home,
    env: { ...process.env, HOME: home, DSH_HOME: path.join(home, "dsh") },
    encoding: "utf8",
    timeout: 20000,
  })
  assert.notEqual(result.status, 1, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.host, "dsh")
  assert.equal(report.checks.find((check) => check.id === "board").status, "pass")
  assert.equal(
    report.checks.find((check) => check.id === "board").evidence.source,
    "runtime_health"
  )
})

test("DSH doctor CLI rejects unknown arguments", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-doctor-args-"))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const result = spawnSync(process.execPath, [cliPath, "--unknown"], {
    cwd: home,
    env: { ...process.env, HOME: home },
    encoding: "utf8",
  })
  assert.equal(result.status, 1)
  assert.equal(result.stdout, "")
  assert.match(result.stderr, /Unknown or unexpected arguments/)
})

test("DSH registration fails with evidence for every degraded exported capability", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-doctor-capabilities-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const skillPath = path.join(root, "fixture", "SKILL.md")
  fs.mkdirSync(path.dirname(skillPath), { recursive: true })
  fs.writeFileSync(skillPath, "---\nname: fixture\ndescription: fixture\n---\n")

  for (const capability of ["host", "tracking", "tools", "commands", "context"]) {
    const runtimeHealth = health()
    runtimeHealth[capability] = health("degraded")[capability]
    const report = await runDoctor(
      createDshDoctorAdapter({
        env: {},
        runtimeHealth,
        hostVersion: "fixture-version",
        coreVersion: "fixture-core",
        expectedSkills: { skills: [{ id: "fixture", name: "fixture", path: skillPath }] },
        mcpServers: { local: { type: "local", command: ["node", "server.js"] } },
        probes: { python: () => ({ status: "pass" }) },
      })
    )
    const registration = report.checks.find((check) => check.id === "registration")
    assert.equal(registration.status, "fail", capability)
    assert.equal(registration.evidence.capabilities[capability].status, "degraded")
    assert.ok(
      registration.evidence.capabilities[capability].diagnostics.some(
        (entry) => entry.code === "FIXTURE_DEGRADED"
      ),
      capability
    )
  }
})

test("DSH default MCP resolution is labeled and not effective health without runtime evidence", async () => {
  const report = await runDoctor(
    createDshDoctorAdapter({
      env: {},
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      expectedSkills: { skills: [] },
      probes: {
        registration: () => ({ status: "pass", evidence: { registered: true } }),
        skills: () => ({ skills: [] }),
        python: () => ({ status: "pass" }),
      },
    })
  )
  const route = report.checks.find((check) => check.id === "mcp.route")
  assert.equal(route.status, "not_checked")
  assert.equal(route.evidence.source, "resolved_defaults")
  assert.equal(route.evidence.effectiveConfigKnown, false)
})

test("DSH ready runtime health never promotes resolved defaults to effective MCP config", async () => {
  const report = await runDoctor(
    createDshDoctorAdapter({
      env: {},
      runtimeHealth: health(),
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      expectedSkills: { skills: [] },
      probes: {
        skills: () => ({ status: "pass", skills: [] }),
        python: () => ({ status: "pass" }),
      },
    }),
    { deep: true }
  )
  const route = report.checks.find((check) => check.id === "mcp.route")
  assert.equal(route.status, "not_checked")
  assert.equal(route.evidence.effectiveConfigKnown, false)
  assert.equal(route.evidence.serverConfigurationSource, "resolved_defaults")
  assert.notEqual(route.evidence.source, "host_effective_config")
  assert.equal(report.checks.find((check) => check.id === "mcp.deep").status, "not_checked")
})

test("DSH exported degradations override passing native probes for every mapped capability", async () => {
  for (const [capability, checkId] of [
    ["skills", "skills"],
    ["mcp", "mcp.route"],
    ["python", "python"],
    ["persistence", "board"],
  ]) {
    const runtimeHealth = health()
    runtimeHealth[capability] = health("degraded")[capability]
    const report = await runDoctor(
      createDshDoctorAdapter({
        env: {},
        runtimeHealth,
        hostVersion: "fixture-version",
        coreVersion: "fixture-core",
        expectedSkills: { skills: [] },
        mcpServers: { local: { type: "local", command: ["node", "server.js"], enabled: false } },
        probes: {
          registration: () => ({ status: "pass", evidence: { registered: true } }),
          skills: () => ({ status: "pass", skills: [] }),
          python: () => ({ status: "pass" }),
          board: () => ({ status: "pass", evidence: { readable: true } }),
          mcpRoute: () => ({
            status: "pass",
            evidence: { source: "injected_config", effectiveConfigKnown: true, servers: [] },
          }),
        },
      })
    )
    assert.equal(report.checks.find((check) => check.id === checkId).status, "fail", capability)
    assert.ok(
      report.diagnostics.some((entry) => entry.code === "FIXTURE_DEGRADED"),
      capability
    )
  }
})

test("DSH validates native results before composing healthy runtime evidence", async () => {
  for (const [probeName, checkId] of [
    ["registration", "registration"],
    ["skills", "skills"],
    ["python", "python"],
    ["board", "board"],
    ["mcpRoute", "mcp.route"],
  ]) {
    for (const native of [{}, { status: "yes" }, null, 42]) {
      const report = await runDoctor(
        createDshDoctorAdapter({
          env: {},
          runtimeHealth: health(),
          hostVersion: "fixture-version",
          coreVersion: "fixture-core",
          expectedSkills: { skills: [] },
          mcpServers: {},
          probes: {
            skills: () => ({ status: "pass", skills: [] }),
            python: () => ({ status: "pass" }),
            [probeName]: () => native,
          },
        })
      )
      assert.equal(
        report.checks.find((check) => check.id === checkId).status,
        "fail",
        `${probeName}: ${JSON.stringify(native)}`
      )
    }
  }
})

test("DSH malformed runtime records degrade instead of synthesizing readiness", async () => {
  const runtimeHealth = health()
  runtimeHealth.python = { status: "ready", diagnostics: null }
  runtimeHealth.mcp = { status: "mystery", diagnostics: [] }
  const report = await runDoctor(
    createDshDoctorAdapter({
      env: {},
      runtimeHealth,
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      expectedSkills: { skills: [] },
      mcpServers: {},
      probes: {
        skills: () => ({ status: "pass", skills: [] }),
        python: () => ({ status: "pass" }),
      },
    })
  )
  assert.equal(report.checks.find((check) => check.id === "python").status, "fail")
  assert.equal(report.checks.find((check) => check.id === "mcp.route").status, "unavailable")
})

test("DSH disabled local stdio entries never launch during deep probing", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-doctor-disabled-stdio-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const server = localServerFixture(root)
  const report = await runDoctor(
    createDshDoctorAdapter({
      env: {},
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      expectedSkills: { skills: [] },
      mcpServers: { fixture: { type: "local", command: server.command, enabled: false } },
      probes: {
        registration: () => ({ status: "pass" }),
        skills: () => ({ skills: [] }),
        python: () => ({ status: "pass" }),
      },
    }),
    { deep: true }
  )
  assert.equal(report.checks.find((check) => check.id === "mcp.deep").status, "not_checked")
  assert.equal(fs.existsSync(server.methodsPath), false)
})

test("DSH end-to-end reports redact custom CLI and diagnostic assignment secrets", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-doctor-redaction-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const secrets = ["dsh-inline-secret", "dsh-separated-secret", "dsh-diagnostic-secret"]
  const report = await runDoctor(
    createDshDoctorAdapter({
      env: {},
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      expectedSkills: { skills: [] },
      mcpServers: {
        custom: {
          type: "local",
          command: ["node", "server.js", `--api-key=${secrets[0]}`, "--custom-secret", secrets[1]],
          enabled: false,
        },
      },
      probes: {
        registration: () => ({ status: "pass" }),
        skills: () => ({ skills: [] }),
        python: () => ({
          status: "pass",
          evidence: { message: `customCredential=${secrets[2]}` },
        }),
      },
    })
  )
  const serialized = JSON.stringify(report)
  for (const secret of secrets) assert.equal(serialized.includes(secret), false, serialized)
})

test("DSH CLI exits unsuccessfully for native skill failure despite matching IDs", async () => {
  let output = ""
  const exitCode = await runDshDoctorCli({
    argv: [],
    createAdapter: () =>
      createDshDoctorAdapter({
        env: {},
        runtimeHealth: health(),
        hostVersion: "fixture-version",
        coreVersion: "fixture-core",
        expectedSkills: { skills: [{ id: "fixture", name: "fixture" }] },
        mcpServers: {},
        probes: {
          skills: () => ({ status: "fail", skills: ["fixture"], remediation: null }),
          python: () => ({ status: "pass" }),
        },
      }),
    stdout: (text) => {
      output += text
    },
    stderr: () => {},
    handleSignals: false,
  })

  assert.equal(exitCode, 2)
  assert.equal(JSON.parse(output).checks.find((check) => check.id === "skills").status, "fail")
})
