import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { BOARD_SERVICE_PROTOCOL } from "@omagents/core"
import { repairDoctor, runDoctor, runDoctorCli } from "@omagents/core/hooks/doctor.js"
import { createPiDoctorAdapter } from "../bin/doctor.js"
import { removePiTempProfile } from "./remove-temp-profile.js"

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

function writeDoctorSkill(root, directory, frontmatter) {
  const filePath = path.join(root, directory, "SKILL.md")
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `---\n${frontmatter}\n---\n`)
  return filePath
}

test("Pi doctor reads registration and versioned skill cache without starting Pi", async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-"))
  t.after(() => removePiTempProfile(configDir))
  fs.writeFileSync(
    path.join(configDir, "settings.json"),
    JSON.stringify({ extensions: ["npm:@omagents/omagents-pi@1.0.0"] })
  )
  const skillPath = path.join(
    configDir,
    "omagents",
    "skills",
    "fixture-core",
    "fixture",
    "SKILL.md"
  )
  fs.mkdirSync(path.dirname(skillPath), { recursive: true })
  fs.writeFileSync(skillPath, "---\nname: fixture\n---\n")

  const adapter = createPiDoctorAdapter({
    configDir,
    env: {},
    hostVersion: "fixture-version",
    coreVersion: "fixture-core",
    isProjectTrusted: false,
    expectedSkills: { skills: [{ id: "fixture", name: "fixture" }] },
    mcpServers: {},
  })
  const report = await runDoctor(adapter)

  assert.equal(report.host, "pi")
  assert.equal(report.checks.find((check) => check.id === "registration").status, "pass")
  assert.equal(report.checks.find((check) => check.id === "skills").status, "pass")
  assert.equal(report.checks.find((check) => check.id === "board").status, "unavailable")
})

test("Pi doctor CLI rejects installer-only and unknown arguments", (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-cli-"))
  t.after(() => removePiTempProfile(configDir))
  const result = spawnSync(process.execPath, [cliPath, "--install"], {
    cwd: configDir,
    env: { ...process.env, PI_CODING_AGENT_DIR: configDir },
    encoding: "utf8",
  })
  assert.equal(result.status, 1)
  assert.equal(result.stdout, "")
  assert.match(result.stderr, /Unknown or unexpected arguments/)
})

test("Pi registration reads packages and rejects package-name and source lookalikes", async (t) => {
  for (const [settings, expected] of [
    [{ packages: ["npm:@omagents/omagents-pi@1.0.0"] }, "pass"],
    [{ packages: [{ source: "npm:@omagents/omagents-pi@1.0.0" }] }, "pass"],
    [{ packages: ["npm:@omagents/omagents-pi-extra@1.0.0"] }, "fail"],
    [{ packages: ["npm:@omagents/omagents-pi@1.0.0/unexpected"] }, "fail"],
    [{ packages: ["npm:@omagents/omagents-pi@1.0.0@unexpected"] }, "fail"],
    [{ packages: ["git:https://example.test/@omagents/omagents-pi"] }, "fail"],
  ]) {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-registration-"))
    t.after(() => removePiTempProfile(configDir))
    fs.writeFileSync(path.join(configDir, "settings.json"), JSON.stringify(settings))
    const report = await runDoctor(
      createPiDoctorAdapter({
        configDir,
        env: {},
        hostVersion: "fixture-version",
        coreVersion: "fixture-core",
        isProjectTrusted: false,
        expectedSkills: { skills: [] },
        mcpServers: {},
        probes: { skills: () => ({ skills: [] }) },
      })
    )
    assert.equal(
      report.checks.find((check) => check.id === "registration").status,
      expected,
      JSON.stringify(settings)
    )
  }
})

test("Pi doctor warns with sanitized shadow sources and preserves the installed-ID union", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-shadow-sources-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const configDir = path.join(root, "config")
  const home = path.join(root, "home")
  const repository = path.join(root, "repository")
  const project = path.join(repository, "project")
  fs.mkdirSync(configDir, { recursive: true })
  fs.mkdirSync(project, { recursive: true })
  fs.mkdirSync(path.join(repository, ".git"))
  fs.writeFileSync(
    path.join(configDir, "settings.json"),
    JSON.stringify({ packages: ["npm:@omagents/omagents-pi@1.0.0"] })
  )
  const cache = path.join(configDir, "omagents", "skills", "fixture-core")
  writeDoctorSkill(cache, "cached-only", "name: cached-only\ndescription: cached")
  writeDoctorSkill(
    path.join(configDir, "skills"),
    "config-copy",
    "name: config-copy\ndescription: config override"
  )
  writeDoctorSkill(
    path.join(home, ".agents", "skills"),
    "user-copy",
    "name: user-copy\ndescription: user override"
  )
  writeDoctorSkill(
    path.join(project, ".pi", "skills"),
    "project-copy",
    "name: project-copy\ndescription: project override"
  )
  writeDoctorSkill(
    path.join(repository, ".agents", "skills"),
    "ancestor-copy",
    "name: ancestor-copy\ndescription: ancestor override"
  )
  const options = {
    configDir,
    home,
    cwd: project,
    env: {},
    hostVersion: "fixture-version",
    coreVersion: "fixture-core",
    isProjectTrusted: true,
    expectedSkills: {
      skills: ["cached-only", "config-copy", "user-copy", "project-copy", "ancestor-copy"].map(
        (id) => ({ id, name: id })
      ),
    },
    mcpServers: {},
    probes: { python: () => ({ status: "pass" }) },
  }

  const native = createPiDoctorAdapter(options).probes.skills()
  assert.equal(native.status, "warn")
  assert.deepEqual(native.skills, [
    "ancestor-copy",
    "cached-only",
    "config-copy",
    "project-copy",
    "user-copy",
  ])

  const report = await runDoctor(createPiDoctorAdapter(options))
  const skills = report.checks.find((check) => check.id === "skills")
  assert.equal(skills.status, "warn")
  assert.equal(skills.evidence.cachedCount, 1)
  assert.equal(skills.evidence.installedCount, 5)
  assert.deepEqual(skills.evidence.missing, [])
  assert.deepEqual(skills.evidence.unexpected, [])
  assert.deepEqual(skills.evidence.overriddenIds, [
    "ancestor-copy",
    "config-copy",
    "project-copy",
    "user-copy",
  ])
  assert.deepEqual(skills.evidence.shadowedSkills, [
    { id: "ancestor-copy", source: "project-agents" },
    { id: "config-copy", source: "config-skills" },
    { id: "project-copy", source: "project-pi" },
    { id: "user-copy", source: "user-agents" },
  ])
  assert.match(skills.remediation, /Core copy is inactive/)
  assert.match(skills.remediation, /Compare/)
  assert.doesNotMatch(skills.remediation, /stale/i)
  assert.equal(JSON.stringify(skills).includes(root), false)
  assert.equal(report.health.skills.status, "degraded")
  assert.match(report.health.skills.diagnostics[0].remediation, /Compare/)

  for (const argv of [[], ["--json"]]) {
    let stdout = ""
    let stderr = ""
    const exitCode = await runDoctorCli({
      argv,
      packageVersion: "1.0.0",
      createAdapter: () => createPiDoctorAdapter(options),
      stdout: (text) => {
        stdout += text
      },
      stderr: (text) => {
        stderr += text
      },
      handleSignals: false,
    })
    assert.equal(exitCode, 0)
    assert.equal(stderr, "")
    const output = JSON.parse(stdout)
    const presented = output.checks.find((check) => check.id === "skills")
    assert.equal(presented.status, "warn")
    assert.deepEqual(presented.evidence.shadowedSkills, skills.evidence.shadowedSkills)
    assert.match(presented.remediation, /Compare/)
    assert.equal(JSON.stringify(presented).includes(root), false)
  }
})

test("Pi installed skills include higher-priority user overrides and record their IDs", async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-user-skills-"))
  t.after(() => removePiTempProfile(configDir))
  fs.writeFileSync(
    path.join(configDir, "settings.json"),
    JSON.stringify({ packages: ["npm:@omagents/omagents-pi@1.0.0"] })
  )
  const overridePath = path.join(configDir, "skills", "fixture", "SKILL.md")
  fs.mkdirSync(path.dirname(overridePath), { recursive: true })
  fs.writeFileSync(overridePath, "---\nname: fixture\ndescription: user override\n---\n")

  const report = await runDoctor(
    createPiDoctorAdapter({
      configDir,
      home: configDir,
      env: {},
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      isProjectTrusted: false,
      expectedSkills: { skills: [{ id: "fixture", name: "fixture" }] },
      mcpServers: {},
    })
  )
  const skills = report.checks.find((check) => check.id === "skills")
  assert.equal(skills.status, "warn")
  assert.deepEqual(skills.evidence.missing, [])
  assert.deepEqual(skills.evidence.overriddenIds, ["fixture"])
  assert.deepEqual(skills.evidence.shadowedSkills, [{ id: "fixture", source: "config-skills" }])
  assert.match(skills.remediation, /Core copy is inactive/)
  assert.match(skills.remediation, /Compare/)
  assert.doesNotMatch(skills.remediation, /stale/i)
})

test("Pi trusted-project overrides count as installed and unknown trust is not_checked", async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-project-skills-"))
  t.after(() => removePiTempProfile(configDir))
  fs.writeFileSync(
    path.join(configDir, "settings.json"),
    JSON.stringify({ packages: ["npm:@omagents/omagents-pi@1.0.0"] })
  )
  const project = path.join(configDir, "project")
  const overridePath = path.join(project, ".pi", "skills", "fixture", "SKILL.md")
  fs.mkdirSync(path.dirname(overridePath), { recursive: true })
  fs.mkdirSync(path.join(project, ".git"))
  fs.writeFileSync(overridePath, "---\nname: fixture\ndescription: project override\n---\n")
  const options = {
    configDir,
    home: configDir,
    cwd: project,
    env: {},
    hostVersion: "fixture-version",
    coreVersion: "fixture-core",
    expectedSkills: { skills: [{ id: "fixture", name: "fixture" }] },
    mcpServers: {},
  }

  const trusted = await runDoctor(createPiDoctorAdapter({ ...options, isProjectTrusted: true }))
  const trustedSkills = trusted.checks.find((check) => check.id === "skills")
  assert.equal(trustedSkills.status, "warn")
  assert.deepEqual(trustedSkills.evidence.overriddenIds, ["fixture"])
  assert.deepEqual(trustedSkills.evidence.shadowedSkills, [{ id: "fixture", source: "project-pi" }])

  const unknown = await runDoctor(createPiDoctorAdapter({ ...options, mcpServers: undefined }))
  const skills = unknown.checks.find((check) => check.id === "skills")
  assert.equal(skills.status, "not_checked")
  assert.equal(skills.evidence.reason, "project_trust_unknown")
  assert.deepEqual(skills.evidence.shadowedSkills, [])
  assert.equal(unknown.checks.find((check) => check.id === "mcp.route").status, "not_checked")
})

test("Pi doctor excludes untrusted project roots and invalid skill definitions", async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-invalid-shadows-"))
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }))
  fs.writeFileSync(
    path.join(configDir, "settings.json"),
    JSON.stringify({ packages: ["npm:@omagents/omagents-pi@1.0.0"] })
  )
  const project = path.join(configDir, "project")
  fs.mkdirSync(project, { recursive: true })
  writeDoctorSkill(
    path.join(configDir, "omagents", "skills", "fixture-core"),
    "fixture",
    "name: fixture\ndescription: cached"
  )
  writeDoctorSkill(path.join(configDir, "skills"), "fixture", "name: fixture")
  writeDoctorSkill(
    path.join(project, ".pi", "skills"),
    "fixture",
    "name: fixture\ndescription: trusted project override"
  )
  const options = {
    configDir,
    home: configDir,
    cwd: project,
    env: {},
    hostVersion: "fixture-version",
    coreVersion: "fixture-core",
    expectedSkills: { skills: [{ id: "fixture", name: "fixture" }] },
    mcpServers: {},
  }

  const untrusted = await runDoctor(createPiDoctorAdapter({ ...options, isProjectTrusted: false }))
  const untrustedSkills = untrusted.checks.find((check) => check.id === "skills")
  assert.equal(untrustedSkills.status, "pass")
  assert.deepEqual(untrustedSkills.evidence.missing, [])
  assert.deepEqual(untrustedSkills.evidence.overriddenIds, [])
  assert.deepEqual(untrustedSkills.evidence.shadowedSkills, [])

  const trusted = await runDoctor(createPiDoctorAdapter({ ...options, isProjectTrusted: true }))
  const trustedSkills = trusted.checks.find((check) => check.id === "skills")
  assert.equal(trustedSkills.status, "warn")
  assert.deepEqual(trustedSkills.evidence.shadowedSkills, [{ id: "fixture", source: "project-pi" }])
})

test("Pi MCP evidence applies global user configuration over resolved registrations", async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-effective-mcp-"))
  t.after(() => removePiTempProfile(configDir))
  fs.writeFileSync(
    path.join(configDir, "settings.json"),
    JSON.stringify({ packages: ["npm:@omagents/omagents-pi@1.0.0"] })
  )
  const secret = "pi-user-mcp-secret-not-in-env"
  fs.writeFileSync(
    path.join(configDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        websearch: {
          command: "user-node",
          args: ["user.js"],
          env: { SESSION_TOKEN: secret },
          enabled: false,
        },
      },
    })
  )
  const report = await runDoctor(
    createPiDoctorAdapter({
      configDir,
      home: configDir,
      env: {},
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      isProjectTrusted: false,
      expectedSkills: { skills: [] },
      probes: { skills: () => ({ skills: [] }) },
    })
  )
  const route = report.checks.find((check) => check.id === "mcp.route")
  assert.equal(route.status, "pass")
  assert.equal(route.evidence.source, "host_effective_config")
  const websearch = route.evidence.servers.find((server) => server.name === "websearch")
  assert.deepEqual(websearch.command, ["user-node", "user.js"])
  assert.equal(websearch.enabled, false)
  assert.equal(websearch.source, "user_config")
  assert.equal(JSON.stringify(report).includes(secret), false)
})

test("Pi malformed enabled values and unsupported route types fail before probing", async (t) => {
  for (const definition of [
    { command: "node", args: ["server.js"], enabled: 0 },
    { command: "node", args: ["server.js"], enabled: "false" },
    { command: "node", args: ["server.js"], enabled: null },
    { command: ["node", "server.js"], args: ["ignored"], enabled: false },
    { type: "websocket", url: "https://example.test/mcp" },
  ]) {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-strict-catalog-"))
    t.after(() => removePiTempProfile(configDir))
    const server = localServerFixture(configDir)
    const routed =
      typeof definition.command === "string"
        ? { ...definition, command: server.command[0], args: server.command.slice(1) }
        : definition
    fs.writeFileSync(
      path.join(configDir, "settings.json"),
      JSON.stringify({ packages: ["npm:@omagents/omagents-pi@1.0.0"] })
    )
    fs.writeFileSync(
      path.join(configDir, "mcp.json"),
      JSON.stringify({ mcpServers: { fixture: routed } })
    )
    const report = await runDoctor(
      createPiDoctorAdapter({
        configDir,
        home: configDir,
        env: {},
        hostVersion: "fixture-version",
        coreVersion: "fixture-core",
        isProjectTrusted: false,
        expectedSkills: { skills: [] },
        probes: { skills: () => ({ skills: [] }) },
      }),
      { deep: true }
    )
    assert.equal(report.checks.find((check) => check.id === "mcp.route").status, "fail")
    assert.equal(report.checks.find((check) => check.id === "mcp.deep").status, "not_checked")
    assert.equal(fs.existsSync(server.methodsPath), false)
  }
})

test("Pi disabled local stdio overrides never create a fixture process or method log", async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-disabled-stdio-"))
  t.after(() => removePiTempProfile(configDir))
  const server = localServerFixture(configDir)
  fs.writeFileSync(
    path.join(configDir, "settings.json"),
    JSON.stringify({ packages: ["npm:@omagents/omagents-pi@1.0.0"] })
  )
  fs.writeFileSync(
    path.join(configDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        websearch: {
          command: server.command[0],
          args: server.command.slice(1),
          enabled: false,
        },
        agentmemory: { url: "https://example.test/disabled", enabled: false },
        codegraph: { url: "https://example.test/disabled", enabled: false },
        context7: { url: "https://example.test/disabled", enabled: false },
        grep_app: { url: "https://example.test/disabled", enabled: false },
      },
    })
  )
  const report = await runDoctor(
    createPiDoctorAdapter({
      configDir,
      home: configDir,
      env: {},
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      isProjectTrusted: false,
      expectedSkills: { skills: [] },
      probes: { skills: () => ({ skills: [] }) },
    }),
    { deep: true }
  )
  assert.equal(report.checks.find((check) => check.id === "mcp.deep").status, "not_checked")
  assert.equal(fs.existsSync(server.methodsPath), false)
})

test("Pi enabled-only args-only and env-only project overrides preserve local routes", async (t) => {
  for (const [label, override, expectedCommand, expectedEnvironment] of [
    ["enabled only", { enabled: false }, ["node", undefined], undefined],
    ["args only", { args: ["user.js"], enabled: false }, ["node", "user.js"], undefined],
    [
      "env only",
      { env: { SESSION_TOKEN: "hidden" }, enabled: false },
      ["node", undefined],
      { SESSION_TOKEN: true },
    ],
  ]) {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-local-overrides-"))
    t.after(() => removePiTempProfile(configDir))
    const project = path.join(configDir, "project")
    fs.mkdirSync(path.join(project, ".pi"), { recursive: true })
    fs.writeFileSync(
      path.join(configDir, "settings.json"),
      JSON.stringify({ packages: ["npm:@omagents/omagents-pi@1.0.0"] })
    )
    fs.writeFileSync(
      path.join(project, ".pi", "mcp.json"),
      JSON.stringify({ mcpServers: { websearch: override } })
    )
    const report = await runDoctor(
      createPiDoctorAdapter({
        configDir,
        home: configDir,
        cwd: project,
        env: {},
        hostVersion: "fixture-version",
        coreVersion: "fixture-core",
        isProjectTrusted: true,
        expectedSkills: { skills: [] },
        probes: { skills: () => ({ skills: [] }) },
      })
    )
    const route = report.checks.find((check) => check.id === "mcp.route")
    assert.equal(route.status, "pass", label)
    const websearch = route.evidence.servers.find((server) => server.name === "websearch")
    assert.equal(websearch.command[0], expectedCommand[0], label)
    if (expectedCommand[1] !== undefined) {
      assert.deepEqual(websearch.command, expectedCommand, label)
    } else {
      assert.equal(websearch.command.length > 1, true, label)
    }
    assert.equal(websearch.enabled, false, label)
    assert.deepEqual(websearch.environment, expectedEnvironment, label)
  }
})

test("Pi end-to-end reports redact custom CLI and quoted diagnostic secrets", async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-redaction-"))
  t.after(() => removePiTempProfile(configDir))
  const secrets = ["pi-inline-secret", "pi-separated-secret", "pi-diagnostic-secret"]
  fs.writeFileSync(
    path.join(configDir, "settings.json"),
    JSON.stringify({ packages: ["npm:@omagents/omagents-pi@1.0.0"] })
  )
  fs.writeFileSync(
    path.join(configDir, "mcp.json"),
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
  const report = await runDoctor(
    createPiDoctorAdapter({
      configDir,
      home: configDir,
      env: {},
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      isProjectTrusted: false,
      expectedSkills: { skills: [] },
      probes: {
        skills: () => ({ skills: [] }),
        python: () => ({
          status: "pass",
          evidence: { message: `"customSecret": "${secrets[2]}"` },
        }),
      },
    })
  )
  const serialized = JSON.stringify(report)
  for (const secret of secrets) assert.equal(serialized.includes(secret), false, serialized)
})

for (const injected of [false, true]) {
  test(`Pi inactive registration withholds ${injected ? "injected" : "resolved"} MCP health and deep launches`, async (t) => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-inactive-mcp-"))
    t.after(() => removePiTempProfile(configDir))
    const server = localServerFixture(configDir)
    const settingsPath = path.join(configDir, "settings.json")
    fs.writeFileSync(settingsPath, JSON.stringify({ packages: [] }))
    if (!injected) {
      const disabled = { url: "https://example.test/disabled", enabled: false }
      fs.writeFileSync(
        path.join(configDir, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            websearch: {
              command: server.command[0],
              args: server.command.slice(1),
              enabled: true,
            },
            agentmemory: disabled,
            codegraph: disabled,
            context7: disabled,
            grep_app: disabled,
          },
        })
      )
    }

    const originalReadFileSync = fs.readFileSync
    let registrationReads = 0
    let report
    try {
      fs.readFileSync = function (filePath, ...args) {
        if (path.resolve(String(filePath)) === path.resolve(settingsPath)) registrationReads += 1
        return originalReadFileSync.call(this, filePath, ...args)
      }
      report = await runDoctor(
        createPiDoctorAdapter({
          configDir,
          home: configDir,
          env: {},
          hostVersion: "fixture-version",
          coreVersion: "fixture-core",
          isProjectTrusted: false,
          expectedSkills: { skills: [] },
          ...(injected
            ? { mcpServers: { fixture: { type: "local", command: server.command } } }
            : {}),
          probes: {
            skills: () => ({ skills: [] }),
            python: () => ({ status: "pass" }),
          },
        }),
        { deep: true }
      )
    } finally {
      fs.readFileSync = originalReadFileSync
    }

    assert.equal(registrationReads, 1)
    assert.equal(report.checks.find((check) => check.id === "registration").status, "fail")
    const route = report.checks.find((check) => check.id === "mcp.route")
    const deep = report.checks.find((check) => check.id === "mcp.deep")
    assert.equal(route.status, "not_checked")
    assert.equal(route.evidence.effectiveConfigKnown, false)
    assert.equal(deep.status, "not_checked")
    assert.equal(deep.evidence.reason, "effective_config_unknown")
    assert.equal(fs.existsSync(server.methodsPath), false)
  })
}

test("Pi doctor preserves the host's canonical degraded evidence", async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-runtime-health-"))
  t.after(() => removePiTempProfile(configDir))
  fs.writeFileSync(
    path.join(configDir, "settings.json"),
    JSON.stringify({ packages: ["npm:@omagents/omagents-pi@1.0.0"] })
  )
  const runtimeHealth = {
    persistence: {
      status: "degraded",
      diagnostics: [
        {
          code: "ERR_PI_BOARD_UNWRITABLE",
          reason: "The profile Board lock could not be opened; jobs remain in memory.",
          remediation: "Repair configuration permissions and restart Pi.",
        },
      ],
    },
  }
  const report = await runDoctor(
    createPiDoctorAdapter({
      configDir,
      home: configDir,
      env: {},
      runtimeHealth,
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      isProjectTrusted: false,
      expectedSkills: { skills: [] },
      mcpServers: {},
      probes: {
        skills: () => ({ skills: [] }),
        python: () => ({ status: "pass" }),
      },
    })
  )

  assert.deepEqual(report.health.persistence, runtimeHealth.persistence)
  assert.ok(
    report.diagnostics.some(
      (entry) =>
        entry.code === "ERR_PI_BOARD_UNWRITABLE" &&
        entry.message === runtimeHealth.persistence.diagnostics[0].reason
    )
  )
})

test("Pi inactive injected empty MCP configuration remains informational", async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-inactive-empty-mcp-"))
  t.after(() => removePiTempProfile(configDir))
  fs.writeFileSync(path.join(configDir, "settings.json"), JSON.stringify({ packages: [] }))
  let deepCalls = 0
  const report = await runDoctor(
    createPiDoctorAdapter({
      configDir,
      home: configDir,
      env: {},
      hostVersion: "fixture-version",
      coreVersion: "fixture-core",
      isProjectTrusted: false,
      expectedSkills: { skills: [] },
      mcpServers: {},
      probes: {
        skills: () => ({ skills: [] }),
        python: () => ({ status: "pass" }),
        mcpDeep: () => {
          deepCalls += 1
          return { status: "pass" }
        },
      },
    }),
    { deep: true }
  )

  const route = report.checks.find((check) => check.id === "mcp.route")
  const deep = report.checks.find((check) => check.id === "mcp.deep")
  assert.equal(route.status, "not_checked")
  assert.equal(route.evidence.effectiveConfigKnown, false)
  assert.equal(deep.status, "not_checked")
  assert.equal(deepCalls, 0)
})

for (const [label, packageEntry] of [
  ["disabled autoload", { source: "npm:@omagents/omagents-pi@1.0.0", autoload: false }],
  ["empty extensions", { source: "npm:@omagents/omagents-pi@1.0.0", extensions: [] }],
  [
    "excluded extension",
    { source: "npm:@omagents/omagents-pi@1.0.0", extensions: ["!./src/extension.js"] },
  ],
  [
    "unproven autoload delta",
    {
      source: "npm:@omagents/omagents-pi@1.0.0",
      autoload: false,
      extensions: ["+./src/extension.js"],
    },
  ],
  [
    "unproven positive filter",
    { source: "npm:@omagents/omagents-pi@1.0.0", extensions: ["./src/extension.js"] },
  ],
]) {
  test(`Pi ${label} does not count as active package registration`, async (t) => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-filtered-package-"))
    t.after(() => removePiTempProfile(configDir))
    const server = localServerFixture(configDir)
    fs.writeFileSync(
      path.join(configDir, "settings.json"),
      JSON.stringify({ packages: [packageEntry] })
    )
    const report = await runDoctor(
      createPiDoctorAdapter({
        configDir,
        home: configDir,
        env: {},
        hostVersion: "fixture-version",
        coreVersion: "fixture-core",
        isProjectTrusted: false,
        expectedSkills: { skills: [] },
        mcpServers: { fixture: { type: "local", command: server.command } },
        probes: {
          skills: () => ({ skills: [] }),
          python: () => ({ status: "pass" }),
        },
      }),
      { deep: true }
    )

    assert.equal(report.checks.find((check) => check.id === "registration").status, "fail")
    const route = report.checks.find((check) => check.id === "mcp.route")
    assert.equal(route.status, "not_checked")
    assert.equal(route.evidence.effectiveConfigKnown, false)
    assert.equal(report.checks.find((check) => check.id === "mcp.deep").status, "not_checked")
    assert.equal(fs.existsSync(server.methodsPath), false)
  })
}

test("Pi doctor repair clears Board Service crash evidence and stale tenure only on confirmation", async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-repair-"))
  t.after(() => removePiTempProfile(configDir))
  fs.writeFileSync(
    path.join(configDir, "settings.json"),
    JSON.stringify({ extensions: ["npm:@omagents/omagents-pi@1.0.0"] })
  )
  const boardDirectory = path.join(configDir, "omagents")
  fs.mkdirSync(path.join(boardDirectory, "board-service"), { recursive: true })
  fs.writeFileSync(
    path.join(boardDirectory, "job-board.json"),
    JSON.stringify({
      version: 2,
      revision: 0,
      jobs: [],
      parents: [],
      deliveries: [],
      checkpoints: [],
      tombstones: [],
    })
  )
  const lifecyclePath = path.join(boardDirectory, "board-service", "lifecycle.json")
  fs.writeFileSync(
    lifecyclePath,
    JSON.stringify({
      schemaVersion: 1,
      protocol: BOARD_SERVICE_PROTOCOL,
      profileId: "fixture-profile",
      serviceId: "service-fixture",
      pid: 4242,
      state: "running",
    })
  )
  const tenureDirectory = path.join(boardDirectory, "profile-tenure")
  fs.mkdirSync(tenureDirectory, { recursive: true })
  fs.writeFileSync(
    path.join(tenureDirectory, "owner.json"),
    JSON.stringify({
      schemaVersion: 1,
      protocol: "omagents-profile-tenure-v1",
      pid: 4242,
      hostname: "fixture-host",
      acquiredAt: "2026-01-01T00:00:00.000Z",
      token: "tenure-token",
    })
  )

  const adapter = createPiDoctorAdapter({
    configDir,
    env: {},
    hostVersion: "fixture-version",
    coreVersion: "fixture-core",
    isProjectTrusted: false,
    expectedSkills: { skills: [{ id: "fixture", name: "fixture" }] },
    mcpServers: {},
    hostname: "fixture-host",
    processAlive: () => false,
  })
  const before = await runDoctor(adapter)
  const blocked = before.checks.find((check) => check.id === "board")
  assert.equal(blocked.status, "fail")
  assert.equal(blocked.evidence.service.recovery.requiresReconciliation, true)
  assert.equal(blocked.evidence.service.tenure.status, "stale")

  await assert.rejects(() => repairDoctor(adapter), /confirm/)
  const repair = await repairDoctor(adapter, { confirm: true })
  assert.equal(repair.action, "repair")
  assert.equal(repair.checks[0].status, "pass")
  assert.equal(repair.checks[0].evidence.recovered, true)
  assert.equal(repair.checks[0].evidence.tenure.recovered, true)
  assert.equal(fs.existsSync(lifecyclePath), false)
  assert.equal(fs.existsSync(tenureDirectory), false)
  assert.equal(fs.existsSync(path.join(boardDirectory, "board-service", "lifecycle.json")), false)
  assert.ok(repair.checks[0].evidence.archivedLifecyclePath)

  const after = await runDoctor(adapter)
  assert.equal(after.checks.find((check) => check.id === "board").status, "pass")
})
