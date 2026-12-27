import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import * as core from "@omagents/core"

import {
  buildPiChildEnvironment,
  buildPiSupervisorEnvironment,
  PI_CHILD_ENV_ALLOW,
  injectPath,
  piConfigDir,
  provisionBasePython,
  resetBaseProvisioningForTests,
  resolvePiCapabilities,
  resolvePiHostVersion,
  skillScriptDirectories,
} from "../src/runtime.js"

test("piConfigDir honours PI_CODING_AGENT_DIR and otherwise uses the home default", () => {
  assert.equal(piConfigDir({ PI_CODING_AGENT_DIR: "/custom/pi" }), "/custom/pi")
  assert.equal(piConfigDir({}), path.join(os.homedir(), ".pi", "agent"))
})

test("skillScriptDirectories resolves packaged script directories that exist", () => {
  const dirs = skillScriptDirectories()
  const skillsDir = core.getCorePaths().skillsDir
  assert.ok(dirs.includes(path.join(skillsDir, "deep-research", "scripts")))
  assert.ok(dirs.includes(path.join(skillsDir, "_shared", "scripts")))
  for (const dir of dirs) assert.ok(path.isAbsolute(dir), `${dir} must be absolute`)
})

test("PATH injection is deduplicated and preserves the existing PATH", () => {
  const env = { PATH: ["/existing", "/dup"].join(path.delimiter) }
  const first = injectPath(env, { dirs: ["/venv/bin", "/dup", "/skills/_shared/scripts"] })
  const second = injectPath(env, { dirs: ["/venv/bin", "/dup", "/skills/_shared/scripts"] })

  assert.equal(first, second)
  const entries = first.split(path.delimiter)
  assert.deepEqual(entries.slice(0, 3), ["/venv/bin", "/dup", "/skills/_shared/scripts"])
  assert.equal(entries.filter((entry) => entry === "/dup").length, 1)
  assert.ok(entries.includes("/existing"))
  assert.equal(env.PATH, first)
})

test("PATH injection never drops the base bin directory or duplicates it", () => {
  const env = { PATH: core.AGENT_VENV_BIN }
  const injected = injectPath(env)
  assert.equal(
    injected.split(path.delimiter).filter((entry) => entry === core.AGENT_VENV_BIN).length,
    1
  )
})

test("a Python provisioning failure resolves instead of rejecting, and a later call retries", async (t) => {
  resetBaseProvisioningForTests()
  const errors = t.mock.method(console, "error", () => {})
  const recorded = []
  assert.equal(
    await provisionBasePython({
      ensure: async () => {
        throw new Error("boom")
      },
      report: (code, message) => recorded.push([code, message]),
    }),
    "failed"
  )
  assert.deepEqual(recorded, [["ERR_PI_PYTHON_BASE", "Python base provisioning failed: boom"]])
  assert.equal(errors.mock.callCount(), 0, "provisioning never writes to stderr")

  assert.equal(await provisionBasePython({ ensure: async () => ({}) }), "ready")
})

test("concurrent provisioning shares one in-flight ensure", async () => {
  resetBaseProvisioningForTests()
  let calls = 0
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const ensure = async () => {
    calls += 1
    await gate
    return {}
  }

  const first = provisionBasePython({ ensure })
  const second = provisionBasePython({ ensure })
  release()

  assert.deepEqual(await Promise.all([first, second]), ["ready", "ready"])
  assert.equal(calls, 1)
})

test("the supervised child receives only exact approved provider names", () => {
  const env = {
    PATH: "/bin",
    HOME: "/home/tester",
    // Exact provider credentials from the installed Pi provider map.
    ANTHROPIC_API_KEY: "provider-value",
    DEEPSEEK_API_KEY: "deepseek-value",
    OPENROUTER_API_KEY: "openrouter-value",
    AZURE_OPENAI_API_KEY: "azure-value",
    HF_TOKEN: "hf-value",
    GITHUB_TOKEN: "github-value",
    EXA_API_KEY: "search-value",
    // OmAgents/Pi and VCS configuration.
    OMAGENTS_SEARCH_PROVIDER: "auto",
    PI_CODING_AGENT_DIR: "/pi",
    SSH_AUTH_SOCK: "/tmp/agent.sock",
    GIT_SSH_COMMAND: "ssh -i key",
    GIT_AUTHOR_NAME: "Tester",
    HTTPS_PROXY: "http://proxy:3128",
    // Loader/startup/configuration hooks are always rejected.
    NODE_OPTIONS: "--require /tmp/inject.cjs",
    LD_PRELOAD: "/tmp/preload.so",
    GIT_CONFIG_GLOBAL: "/tmp/gitconfig",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "!sh -c evil",
    PHPRC: "/tmp/php.ini",
    GCONV_PATH: "/tmp/gconv",
    // Unrelated credential-shaped and unrelated secrets must not be forwarded.
    ACME_API_KEY: "acme-secret-value",
    OTHER_SERVICE_API_TOKEN: "other-token-value",
    UNRELATED_SERVICE_SECRET: "unrelated-secret-value",
    NPM_TOKEN: "npm-secret-value",
    SLACK_BOT_TOKEN: "slack-secret-value",
  }
  const result = buildPiChildEnvironment(env, { platform: "linux" })

  for (const name of [
    "PATH",
    "HOME",
    "ANTHROPIC_API_KEY",
    "DEEPSEEK_API_KEY",
    "OPENROUTER_API_KEY",
    "AZURE_OPENAI_API_KEY",
    "HF_TOKEN",
    "GITHUB_TOKEN",
    "EXA_API_KEY",
    "OMAGENTS_SEARCH_PROVIDER",
    "PI_CODING_AGENT_DIR",
    "SSH_AUTH_SOCK",
    "GIT_SSH_COMMAND",
    "GIT_AUTHOR_NAME",
    "HTTPS_PROXY",
  ]) {
    assert.equal(result.env[name] !== undefined, true, `${name} is forwarded`)
  }
  for (const name of [
    "NODE_OPTIONS",
    "LD_PRELOAD",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_VALUE_0",
    "PHPRC",
    "GCONV_PATH",
  ]) {
    assert.equal(result.env[name], undefined, name)
    assert.equal(result.dropped.find((entry) => entry.name === name).reason, "dangerous", name)
  }
  for (const name of [
    "ACME_API_KEY",
    "OTHER_SERVICE_API_TOKEN",
    "UNRELATED_SERVICE_SECRET",
    "NPM_TOKEN",
    "SLACK_BOT_TOKEN",
  ]) {
    assert.equal(result.env[name], undefined, name)
    assert.equal(result.dropped.find((entry) => entry.name === name).reason, "not-approved", name)
  }

  // No diagnostic, summary, dropped entry, or allow entry ever carries a value.
  const diagnostics = JSON.stringify({
    summary: core.summarizeRestrictedEnv(result),
    dropped: result.dropped,
    approved: result.approved,
  })
  for (const secret of [
    "provider-value",
    "deepseek-value",
    "github-value",
    "acme-secret-value",
    "other-token-value",
    "unrelated-secret-value",
    "npm-secret-value",
    "slack-secret-value",
    "!sh -c evil",
    "/tmp/inject.cjs",
    "/tmp/gitconfig",
  ]) {
    assert.equal(diagnostics.includes(secret), false, `${secret} never appears`)
  }
  // Approval is by exact name. Only the three documented namespace prefixes are
  // wildcards; no credential-class or suffix approval exists.
  const namespacePrefixes = new Set(["OMAGENTS_*", "PI_*", "XDG_*"])
  for (const entry of PI_CHILD_ENV_ALLOW) {
    if (namespacePrefixes.has(entry)) continue
    assert.equal(entry.includes("*"), false, `${entry} must be an exact name`)
  }
  assert.equal(
    PI_CHILD_ENV_ALLOW.some((entry) => entry.startsWith("*")),
    false
  )
  for (const forbidden of ["*_API_KEY", "*_API_TOKEN", "*_TOKEN", "*_BASE_URL", "GIT_*", "SSH_*"]) {
    assert.equal(PI_CHILD_ENV_ALLOW.includes(forbidden), false, `${forbidden} is forbidden`)
  }
  for (const exact of ["ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY"]) {
    assert.ok(PI_CHILD_ENV_ALLOW.includes(exact), `${exact} is approved exactly`)
  }
})

test("the Pi child policy rejects numbered Git configuration on POSIX and Windows", () => {
  const base = {
    PATH: "/bin",
    HOME: "/home/tester",
    GIT_AUTHOR_NAME: "Tester",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "!sh -c evil",
    GIT_CONFIG_KEY_12: "include.path",
    GIT_CONFIG_VALUE_12: "/tmp/evil.gitconfig",
    ACME_API_KEY: "acme-secret-value",
    OTHER_SERVICE_API_TOKEN: "other-token-value",
  }

  const posix = buildPiChildEnvironment(base, { platform: "linux" })
  const windows = buildPiChildEnvironment(
    {
      Path: "C:\\Windows",
      git_author_name: "Tester",
      git_config_count: "2",
      git_config_key_0: "credential.helper",
      Git_Config_Value_0: "!sh -c evil",
      git_config_key_12: "include.path",
      git_config_value_12: "C:\\evil.gitconfig",
      acme_api_key: "acme-secret-value",
      other_service_api_token: "other-token-value",
    },
    { platform: "win32" }
  )

  for (const result of [posix, windows]) {
    const names = Object.keys(result.env)
    for (const name of names) {
      assert.doesNotMatch(name, /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/i, name)
      assert.doesNotMatch(name, /^ACME_API_KEY$|^OTHER_SERVICE_API_TOKEN$/i, name)
    }
    const dangerous = result.dropped
      .filter((entry) => entry.reason === "dangerous")
      .map((entry) => entry.name.toUpperCase())
    assert.ok(dangerous.includes("GIT_CONFIG_COUNT"))
    assert.ok(dangerous.some((name) => /^GIT_CONFIG_KEY_\d+$/.test(name)))
    assert.ok(dangerous.some((name) => /^GIT_CONFIG_VALUE_\d+$/.test(name)))
    const serialized = JSON.stringify(result.dropped)
    for (const secret of ["acme-secret-value", "other-token-value", "!sh -c evil"]) {
      assert.equal(serialized.includes(secret), false, `${secret} never appears`)
    }
  }

  // The safe VCS names survive on both platforms.
  assert.equal(posix.env.GIT_AUTHOR_NAME, "Tester")
  assert.equal(windows.env.git_author_name, "Tester")
})

test("the supervisor process is fully allowlisted", () => {
  const env = {
    PATH: "/bin",
    HOME: "/home/tester",
    ANTHROPIC_API_KEY: "provider-value",
    OMAGENTS_PI_SUPERVISOR_KILL_TIMEOUT_MS: "5000",
    NODE_OPTIONS: "--require /tmp/inject.cjs",
  }
  const result = buildPiSupervisorEnvironment(env, { platform: "linux" })
  assert.deepEqual(Object.keys(result.env).sort(), [
    "HOME",
    "OMAGENTS_PI_SUPERVISOR_KILL_TIMEOUT_MS",
    "PATH",
  ])
  assert.equal(result.env.ANTHROPIC_API_KEY, undefined)
})

test("Pi host capabilities follow proven evidence, never a static claim", () => {
  // The platform is pinned so the supervisor's OS evidence is deterministic;
  // on the host platform (win32 has no verifiable group/direct handle) the
  // unproven os evidence would legitimately resolve cancel to "unsupported".
  const unproven = resolvePiCapabilities({ platform: "linux" })
  assert.equal(unproven.hostVersionStatus, "unknown")
  assert.equal(unproven.capabilities.cancel.status, "unknown")
  assert.throws(() => core.assertCapability(unproven, "cancel"), {
    code: "ERR_CAPABILITY_UNSUPPORTED",
  })

  const proven = resolvePiCapabilities({
    hostVersion: "1.10.0",
    ownership: { status: "owned" },
    board: { status: "durable", writable: true, artifacts: true },
    platform: "linux",
    extraEvidence: { activation: { tools: true } },
  })
  assert.equal(proven.hostVersionStatus, "supported")
  assert.equal(proven.capabilities.cancel.status, "supported")
  assert.equal(proven.capabilities["process-tree"].status, "supported")
  assert.equal(proven.capabilities["keyed-dispatch"].status, "supported")
  assert.equal(proven.capabilities["artifact-write"].status, "supported")
  // Persisted attempts prove continuation; mid-process input remains unavailable.
  assert.equal(proven.capabilities.continuation.status, "supported")
  assert.equal(proven.capabilities.input.status, "unsupported")

  // A non-owner keeps an inline Board and loses every durable operation.
  const inline = resolvePiCapabilities({
    hostVersion: "1.10.0",
    ownership: { status: "not-owner" },
    board: { status: "inline" },
    platform: "linux",
  })
  assert.equal(inline.capabilities["keyed-dispatch"].status, "unsupported")
  assert.equal(inline.capabilities["artifact-write"].status, "unsupported")
  assert.equal(inline.capabilities.cancel.status, "supported")

  // A newer durable snapshot is unsupported custody, not an empty durable Board.
  const unsupported = resolvePiCapabilities({
    hostVersion: "1.10.0",
    board: { status: "unsupported" },
    platform: "linux",
  })
  assert.equal(unsupported.board.status, "unsupported")
  assert.equal(unsupported.capabilities["keyed-dispatch"].status, "unsupported")

  // Windows has no verifiable group or direct handle here, so process work is
  // explicitly refused rather than guessed.
  const windows = resolvePiCapabilities({
    hostVersion: "1.10.0",
    ownership: { status: "owned" },
    board: { status: "durable", writable: true, artifacts: true },
    platform: "win32",
  })
  assert.equal(windows.capabilities["process-tree"].status, "unsupported")
  assert.equal(windows.capabilities.cancel.status, "unsupported")
})

test("the Pi host version comes from evidence, never an assumption", () => {
  assert.equal(resolvePiHostVersion({ OMAGENTS_PI_HOST_VERSION: "1.11.2" }), "1.11.2")
  assert.equal(resolvePiHostVersion({ OMAGENTS_PI_HOST_VERSION: "  " }), resolvePiHostVersion({}))
  const detected = resolvePiHostVersion({})
  if (detected !== undefined) {
    assert.match(detected, /^\d+\.\d+/)
    const resolved = resolvePiCapabilities({ hostVersion: detected, platform: "linux" })
    assert.equal(resolved.hostVersionStatus, "supported")
  }
})
