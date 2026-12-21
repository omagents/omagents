import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import {
  evaluateHostEvidence,
  HOST_EVIDENCE_PROBE_SCHEMA_VERSION,
  probeCodexHost,
  probeDshHost,
  probeHostEvidence,
} from "../src/host-evidence-probe.js"

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-host-evidence-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function missingPackage() {
  const error = new Error("package not found")
  error.code = "MODULE_NOT_FOUND"
  throw error
}

function writeFixture(root, relativePath, content) {
  const target = path.join(root, relativePath)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
  return target
}

function dshFixture(t, { version = "0.3.0-rc.3", workspace = true } = {}) {
  const root = temporaryDirectory(t)
  const manifests = {
    "@deepseek-ai/dsh/package.json": writeFixture(
      root,
      "dsh/package.json",
      JSON.stringify({ name: "@deepseek-ai/dsh", version, bin: { dsh: "lib/bin.js" } })
    ),
    "@deepseek-ai/dsh-agent/package.json": writeFixture(
      root,
      "agent/package.json",
      JSON.stringify({ name: "@deepseek-ai/dsh-agent", version })
    ),
    "@deepseek-ai/dsh-session/package.json": writeFixture(
      root,
      "session/package.json",
      JSON.stringify({ name: "@deepseek-ai/dsh-session", version })
    ),
    "@deepseek-ai/dsh-tools/package.json": writeFixture(
      root,
      "tools/package.json",
      JSON.stringify({ name: "@deepseek-ai/dsh-tools", version })
    ),
    "@deepseek-ai/dsh/profile-boot": writeFixture(root, "dsh/lib/profile-boot.js", ""),
  }
  writeFixture(root, "dsh/lib/bin.js", "")
  writeFixture(
    root,
    "agent/lib/types/types.d.ts",
    "export interface Agent { readonly id: SessionId }\n"
  )
  writeFixture(
    root,
    "agent/lib/types/runtime-types.d.ts",
    'declare module "./types.ts" { interface Agent { readonly session: Session } }\n'
  )
  writeFixture(
    root,
    "session/lib/types/session.d.ts",
    "export interface Session { readonly header: SessionHeader; readonly id: SessionId }\n"
  )
  writeFixture(
    root,
    "session/lib/types/types.d.ts",
    [
      "export interface SessionHeader {",
      workspace
        ? "/** Canonical absolute working directory. */ readonly cwd?: string;"
        : "readonly parentSession?: SessionId;",
      "readonly origin?: SessionOrigin;",
      "}",
      "export type SessionOrigin = 'subagent' | 'side' | 'rewind';",
    ].join("\n")
  )
  writeFixture(
    root,
    "tools/lib/types/contracts.d.ts",
    "export interface ToolExecutionInput { readonly agent?: Agent }\n"
  )
  return { root, resolvePackage: (request) => manifests[request] ?? missingPackage() }
}

function missingCommand() {
  const error = new Error("command not found")
  error.code = "ENOENT"
  throw error
}

test("DSH session, workspace, and role evidence does not prove unrelated channels", () => {
  const report = evaluateHostEvidence("dsh", {
    lsp: {
      "session-binding": true,
      "session-role": true,
      "workspace-root": true,
    },
  })

  assert.equal(report.channels.sessionBinding.status, "supported")
  assert.equal(report.channels.workspaceRoot.status, "supported")
  assert.equal(report.channels.sessionRole.status, "supported")
  assert.equal(report.evaluations.lspBinding.status, "supported")

  for (const channel of [
    "connectionIsolation",
    "trust",
    "mutationGrant",
    "recoveryGrant",
    "researchPreStartBarrier",
  ]) {
    assert.equal(report.channels[channel].status, "unknown", channel)
    assert.equal(report.channels[channel].proven, false, channel)
  }
  assert.equal(report.evaluations.secureMutation.status, "unknown")
  assert.equal(report.evaluations.researchDispatch.status, "unknown")
  assert.equal(report.evaluations.researchDispatch.descriptor, "hook:research.pre-start-barrier")
})

test("Codex binding stays unknown without connection isolation and malformed proof is not accepted", () => {
  const missingIsolation = evaluateHostEvidence("codex", {
    lsp: {
      "session-binding": true,
      "session-role": true,
      "workspace-root": true,
    },
  })
  assert.equal(missingIsolation.evaluations.lspBinding.status, "unknown")
  assert.equal(missingIsolation.evaluations.lspBinding.descriptor, "lsp:connection-attestation")

  const malformed = evaluateHostEvidence("codex", {
    lsp: {
      "connection-attestation": "one-connection-one-session/v1",
      "session-binding": 1,
      "session-role": "primary",
      "workspace-root": "/self/declared",
      "mutation-grant": {},
    },
    trust: "self-attested",
    hooks: { "research.pre-start-barrier": "yes" },
  })
  for (const channel of Object.values(malformed.channels)) {
    assert.equal(channel.status, "unknown")
    assert.equal(channel.proven, false)
  }
  assert.equal(malformed.evaluations.lspBinding.status, "unknown")
  assert.equal(malformed.evaluations.secureMutation.status, "unknown")
  assert.equal(malformed.evaluations.researchDispatch.status, "unknown")
})

test("Codex missing CLI and package leave every evidence channel unproven", async () => {
  const report = await probeCodexHost({
    runProcess: async () => {
      const error = new Error("codex is not installed")
      error.code = "ENOENT"
      throw error
    },
    resolvePackage: missingPackage,
    env: {
      OMAGENTS_LSP_ATTEST: "one-connection-one-session/v1",
      OMAGENTS_LSP_SESSION_ID: "self-declared-session",
      OMAGENTS_LSP_TRUST: "trusted",
    },
  })

  assert.equal(report.interfaces.cli.status, "unavailable")
  assert.equal(report.interfaces.cli.reason, "missing-cli")
  assert.equal(report.interfaces.package.status, "unavailable")
  assert.equal(report.interfaces.configSchema.status, "unknown")
  assert.equal(report.version, null)
  for (const channel of Object.values(report.channels)) {
    assert.equal(channel.status, "unknown")
    assert.equal(channel.proven, false)
  }
})

test("Codex config schema and environment-shaped values never become host evidence", async () => {
  const schema = JSON.stringify({
    properties: {
      mcp_servers: {
        properties: {
          env: {
            properties: {
              OMAGENTS_LSP_ATTEST: { const: "one-connection-one-session/v1" },
              OMAGENTS_LSP_SESSION_ID: { type: "string" },
              OMAGENTS_LSP_SESSION_ROLE: { enum: ["primary", "subagent"] },
              OMAGENTS_LSP_WORKSPACE_ROOT: { type: "string" },
              OMAGENTS_LSP_TRUST: { const: "trusted" },
              OMAGENTS_LSP_MUTATION_GRANT: { type: "object" },
            },
          },
        },
      },
    },
  })
  const calls = []
  const report = await probeCodexHost({
    runProcess: async (command, args) => {
      calls.push([command, ...args].join(" "))
      const key = args.join(" ")
      if (key === "--version") return { code: 0, stdout: "codex-cli 9.9.9\n", stderr: "" }
      if (key === "--help") return { code: 0, stdout: "debug\n", stderr: "" }
      if (key === "debug --help") {
        return { code: 0, stdout: "config-schema\n", stderr: "" }
      }
      if (key === "debug config-schema") return { code: 0, stdout: schema, stderr: "" }
      throw new Error(`unexpected command: ${key}`)
    },
    resolvePackage: missingPackage,
    env: {
      OMAGENTS_LSP_ATTEST: "one-connection-one-session/v1",
      OMAGENTS_LSP_SESSION_ID: "self-declared-session",
      OMAGENTS_LSP_SESSION_ROLE: "primary",
      OMAGENTS_LSP_WORKSPACE_ROOT: "/self/declared",
      OMAGENTS_LSP_TRUST: "trusted",
    },
  })

  assert.equal(report.interfaces.cli.status, "available")
  assert.equal(report.interfaces.configSchema.status, "available")
  assert.equal(report.version, "9.9.9")
  assert.deepEqual(calls, [
    "codex --version",
    "codex --help",
    "codex debug --help",
    "codex debug config-schema",
  ])
  for (const channel of Object.values(report.channels)) {
    assert.equal(channel.status, "unknown")
    assert.equal(channel.proven, false)
  }
  assert.doesNotMatch(JSON.stringify(report), /self-declared|self\/declared/)
})

test("Codex package metadata remains inspectable when its CLI is broken without proving channels", async (t) => {
  const directory = temporaryDirectory(t)
  const manifestPath = path.join(directory, "package.json")
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({ name: "@openai/codex", version: "0.144.6", bin: { codex: "bin/codex.js" } })
  )
  const report = await probeCodexHost({
    runProcess: async () => ({ code: 1, stdout: "", stderr: "missing platform package" }),
    resolvePackage: () => manifestPath,
  })

  assert.equal(report.interfaces.cli.status, "unavailable")
  assert.equal(report.interfaces.cli.reason, "cli-version-failed")
  assert.equal(report.interfaces.package.status, "available")
  assert.equal(report.interfaces.configSchema.status, "unknown")
  assert.equal(report.version, "0.144.6")
  for (const channel of Object.values(report.channels)) {
    assert.equal(channel.status, "unknown")
  }
})

test("Codex follows a global shim to package metadata without treating it as evidence", async (t) => {
  const root = temporaryDirectory(t)
  const manifestPath = writeFixture(
    root,
    "package.json",
    JSON.stringify({ name: "@openai/codex", version: "0.144.6", bin: { codex: "bin/codex.js" } })
  )
  const executable = writeFixture(root, "bin/codex.js", "#!/usr/bin/env node\n")
  assert.ok(manifestPath)
  const report = await probeCodexHost({
    runProcess: async () => ({ code: 1, stdout: "", stderr: "broken optional dependency" }),
    resolvePackage: missingPackage,
    findExecutable: () => executable,
  })

  assert.equal(report.interfaces.cli.status, "unavailable")
  assert.equal(report.interfaces.package.status, "available")
  assert.equal(report.version, "0.144.6")
  for (const channel of Object.values(report.channels)) {
    assert.equal(channel.status, "unknown")
  }
})

test("DSH package entry and real Agent/Session declarations prove only their exact channels", async (t) => {
  const fixture = dshFixture(t)
  const schemaHome = temporaryDirectory(t)
  const report = await probeDshHost({
    ...fixture,
    schemaHome,
    runProcess: async (command, args) => {
      if (command === "dsh") missingCommand()
      const key = args.slice(1).join(" ")
      if (key === "--version") return { code: 0, stdout: "0.3.0-rc.3\n", stderr: "" }
      if (key === "--help") {
        return { code: 0, stdout: "--dump-config-schema\n", stderr: "" }
      }
      if (key === "--profile web --dump-config-schema") {
        return {
          code: 0,
          stdout: JSON.stringify({
            "x-cordis": { complete: true },
            properties: { trusted: { type: "boolean" }, grant: { type: "object" } },
          }),
          stderr: "",
        }
      }
      throw new Error(`unexpected package command: ${key}`)
    },
    importEntryPoint: async () => ({ prepareProfile() {}, runProfile() {} }),
    env: { OMAGENTS_LSP_TRUST: "trusted", PRIVATE_PROBE_VALUE: "do-not-report" },
  })

  assert.equal(report.version, "0.3.0-rc.3")
  assert.equal(report.interfaces.cli.status, "available")
  assert.equal(report.interfaces.cli.source, "package-entry")
  assert.equal(report.interfaces.package.status, "available")
  assert.equal(report.interfaces.hostApi.status, "available")
  assert.equal(report.interfaces.entryPoint.status, "available")
  assert.equal(report.interfaces.configSchema.status, "available")
  assert.equal(report.channels.sessionBinding.status, "supported")
  assert.equal(report.channels.workspaceRoot.status, "supported")
  assert.equal(report.channels.sessionRole.status, "supported")
  assert.equal(report.evaluations.lspBinding.status, "supported")
  for (const channel of [
    "connectionIsolation",
    "trust",
    "mutationGrant",
    "recoveryGrant",
    "researchPreStartBarrier",
  ]) {
    assert.equal(report.channels[channel].status, "unknown", channel)
  }
  assert.equal(report.evaluations.researchDispatch.status, "unknown")
  assert.doesNotMatch(JSON.stringify(report), /do-not-report|PRIVATE_PROBE_VALUE/)
})

test("DSH missing CLI and package leave all host evidence unknown", async () => {
  const report = await probeDshHost({
    runProcess: async () => missingCommand(),
    resolvePackage: missingPackage,
  })

  assert.equal(report.interfaces.cli.status, "unavailable")
  assert.equal(report.interfaces.package.status, "unavailable")
  assert.equal(report.interfaces.hostApi.status, "unknown")
  assert.equal(report.interfaces.entryPoint.status, "unknown")
  assert.equal(report.interfaces.configSchema.status, "unknown")
  for (const channel of Object.values(report.channels)) {
    assert.equal(channel.status, "unknown")
    assert.equal(channel.proven, false)
  }
})

test("DSH an incomplete workspace declaration cannot be inferred from the other channels", async (t) => {
  const fixture = dshFixture(t, { workspace: false })
  const report = await probeDshHost({
    ...fixture,
    runProcess: async (command, args) => {
      if (command === "dsh") missingCommand()
      const key = args.slice(1).join(" ")
      if (key === "--version") return { code: 0, stdout: "0.3.0-rc.3\n", stderr: "" }
      if (key === "--help") return { code: 0, stdout: "no schema command\n", stderr: "" }
      throw new Error(`unexpected package command: ${key}`)
    },
    importEntryPoint: async () => ({ prepareProfile() {}, runProfile() {} }),
  })

  assert.equal(report.interfaces.hostApi.status, "unknown")
  assert.equal(report.interfaces.hostApi.reason, "host-api-incomplete")
  assert.equal(report.channels.sessionBinding.status, "supported")
  assert.equal(report.channels.sessionRole.status, "supported")
  assert.equal(report.channels.workspaceRoot.status, "unknown")
  assert.equal(report.evaluations.lspBinding.status, "unknown")
  assert.equal(report.evaluations.lspBinding.descriptor, "lsp:workspace-root")
})

test("DSH declarations from a different package version are not evidence for the CLI host", async (t) => {
  const fixture = dshFixture(t)
  const report = await probeDshHost({
    ...fixture,
    runProcess: async (_command, args) => {
      const key = args.join(" ")
      if (key === "--version") return { code: 0, stdout: "9.9.9\n", stderr: "" }
      if (key === "--help") return { code: 0, stdout: "no schema command\n", stderr: "" }
      throw new Error(`unexpected global command: ${key}`)
    },
    importEntryPoint: async () => {
      throw new Error("a mismatched entry point must not be imported")
    },
  })

  assert.equal(report.interfaces.cli.status, "available")
  assert.equal(report.interfaces.cli.source, "path")
  assert.equal(report.interfaces.hostApi.status, "unknown")
  assert.equal(report.interfaces.hostApi.reason, "host-api-version-mismatch")
  assert.equal(report.interfaces.entryPoint.reason, "host-api-version-mismatch")
  for (const channel of Object.values(report.channels)) {
    assert.equal(channel.status, "unknown")
  }
})

test("aggregate probing contains a host failure and emits no raw failure details", async () => {
  const report = await probeHostEvidence({
    probes: {
      codex: async () => {
        throw new Error("host failed with a private value")
      },
      dsh: async () =>
        evaluateHostEvidence("dsh", {
          lsp: { "session-binding": true, "session-role": true, "workspace-root": true },
        }),
    },
  })

  assert.equal(report.schemaVersion, HOST_EVIDENCE_PROBE_SCHEMA_VERSION)
  assert.deepEqual(Object.keys(report.hosts), ["codex", "dsh"])
  assert.equal(report.hosts.codex.interfaces.probe.status, "unknown")
  assert.equal(report.hosts.codex.interfaces.probe.reason, "host-probe-failed")
  assert.equal(report.hosts.codex.evaluations.lspBinding.status, "unknown")
  assert.equal(report.hosts.dsh.evaluations.lspBinding.status, "supported")
  assert.doesNotMatch(JSON.stringify(report), /private value/)
})
