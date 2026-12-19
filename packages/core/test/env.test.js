import assert from "node:assert/strict"
import { test } from "node:test"

import {
  buildRestrictedEnv,
  DANGEROUS_ENV_NAMES,
  EnvPolicyError,
  ENV_POLICY_SCHEMA_VERSION,
  isDangerousEnvName,
  summarizeRestrictedEnv,
  SYSTEM_ENV_NAMES,
} from "../src/env.js"

const BASE = {
  PATH: "/usr/local/bin:/usr/bin",
  HOME: "/home/tester",
  TERM: "xterm-256color",
  LANG: "en_US.UTF-8",
  OMAGENTS_SEARCH_PROVIDER: "auto",
  EXA_API_KEY: "exa-secret-value",
  ANTHROPIC_API_KEY: "anthropic-secret-value",
  RANDOM_PROJECT_THING: "noise",
  NODE_OPTIONS: "--require /tmp/inject.cjs",
  NODE_PATH: "/tmp/modules",
  LD_PRELOAD: "/tmp/preload.so",
  PYTHONPATH: "/tmp/python",
  BASH_ENV: "/tmp/bash-env",
}

function capture(fn) {
  try {
    fn()
  } catch (error) {
    return error
  }
  assert.fail("expected the call to throw")
}

test("the environment policy exports a stable schema and names", () => {
  assert.equal(ENV_POLICY_SCHEMA_VERSION, 1)
  assert.ok(SYSTEM_ENV_NAMES.includes("PATH"))
  assert.ok(SYSTEM_ENV_NAMES.includes("HOME"))
  for (const name of [
    "NODE_OPTIONS",
    "NODE_PATH",
    "LD_PRELOAD",
    "DYLD_INSERT_LIBRARIES",
    "PYTHONPATH",
    "BASH_ENV",
    "ENV",
  ]) {
    assert.ok(DANGEROUS_ENV_NAMES.includes(name), name)
    assert.equal(isDangerousEnvName(name), true, name)
  }
  assert.equal(isDangerousEnvName("PATH"), false)
  assert.equal(isDangerousEnvName("OMAGENTS_SEARCH_PROVIDER"), false)
})

test("only system essentials and explicitly approved names survive", () => {
  const result = buildRestrictedEnv({
    base: BASE,
    allow: ["OMAGENTS_*", "EXA_API_KEY"],
    platform: "linux",
  })

  assert.deepEqual(Object.keys(result.env).sort(), [
    "EXA_API_KEY",
    "HOME",
    "LANG",
    "OMAGENTS_SEARCH_PROVIDER",
    "PATH",
    "TERM",
  ])
  assert.equal(result.env.PATH, BASE.PATH)
  assert.equal(result.env.EXA_API_KEY, "exa-secret-value")

  const dropped = Object.fromEntries(result.dropped.map((entry) => [entry.name, entry.reason]))
  assert.equal(dropped.RANDOM_PROJECT_THING, "not-approved")
  assert.equal(dropped.ANTHROPIC_API_KEY, "not-approved")
  assert.equal(dropped.NODE_OPTIONS, "dangerous")
  assert.equal(dropped.NODE_PATH, "dangerous")
  assert.equal(dropped.LD_PRELOAD, "dangerous")
  assert.equal(dropped.PYTHONPATH, "dangerous")
  assert.equal(dropped.BASH_ENV, "dangerous")
})

test("prefix and suffix approvals are matched literally", () => {
  const result = buildRestrictedEnv({
    base: BASE,
    allow: ["ANTHROPIC_*", "*_API_KEY"],
    platform: "linux",
  })
  assert.equal(result.env.ANTHROPIC_API_KEY, "anthropic-secret-value")
  assert.equal(result.env.EXA_API_KEY, "exa-secret-value")
  assert.equal(result.env.OMAGENTS_SEARCH_PROVIDER, undefined)
  assert.equal(result.env.PATH, BASE.PATH)
})

test("a wildcard approval still rejects dangerous implicit entries", () => {
  const result = buildRestrictedEnv({ base: BASE, allow: ["*"], platform: "linux" })
  assert.equal(result.env.ANTHROPIC_API_KEY, "anthropic-secret-value")
  assert.equal(result.env.RANDOM_PROJECT_THING, "noise")
  for (const name of ["NODE_OPTIONS", "NODE_PATH", "LD_PRELOAD", "PYTHONPATH", "BASH_ENV"]) {
    assert.equal(result.env[name], undefined, name)
    assert.equal(result.dropped.find((entry) => entry.name === name).reason, "dangerous", name)
  }
})

test("exact approvals work and dangerous names are never silently approved", () => {
  const result = buildRestrictedEnv({
    base: BASE,
    allow: ["ANTHROPIC_API_KEY"],
    platform: "linux",
  })
  assert.equal(result.env.ANTHROPIC_API_KEY, "anthropic-secret-value")
  assert.equal(result.env.EXA_API_KEY, undefined)

  const error = capture(() =>
    buildRestrictedEnv({ base: BASE, allow: ["NODE_OPTIONS"], platform: "linux" })
  )
  assert.ok(error instanceof EnvPolicyError)
  assert.equal(error.code, "ERR_ENV_DANGEROUS_NAME")
  assert.equal(error.name, "EnvPolicyError")
  assert.match(error.message, /NODE_OPTIONS/)
  assert.doesNotMatch(error.message, /--require/)
})

test("Windows matches names case-insensitively and keeps a single PATH", () => {
  const base = {
    Path: "C:\\Windows\\system32",
    PATH: "C:\\shadow\\bin",
    SystemRoot: "C:\\Windows",
    node_options: "--require C:\\inject.cjs",
    omagents_debug: "1",
  }
  const result = buildRestrictedEnv({ base, allow: ["OMAGENTS_*"], platform: "win32" })

  assert.equal(result.env.Path, "C:\\Windows\\system32")
  assert.equal(result.env.PATH, undefined)
  assert.equal(result.env.SystemRoot, "C:\\Windows")
  assert.equal(result.env.omagents_debug, "1")
  const dropped = Object.fromEntries(result.dropped.map((entry) => [entry.name, entry.reason]))
  assert.equal(dropped.node_options, "dangerous")

  const error = capture(() =>
    buildRestrictedEnv({ base, allow: ["node_options"], platform: "win32" })
  )
  assert.equal(error.code, "ERR_ENV_DANGEROUS_NAME")
})

test("POSIX keeps names case-sensitive and never invents a PATH", () => {
  const base = { Path: "/shadow/bin", node_options: "--require /tmp/inject.cjs", PATH: "/bin" }
  const result = buildRestrictedEnv({ base, allow: [], platform: "linux" })
  assert.deepEqual(Object.keys(result.env), ["PATH"])
  const dropped = Object.fromEntries(result.dropped.map((entry) => [entry.name, entry.reason]))
  // POSIX shells do not read lowercase node_options, so it is merely unapproved.
  assert.equal(dropped.node_options, "not-approved")
  assert.equal(dropped.Path, "not-approved")
})

test("project additions require trust plus explicit approval", () => {
  const base = { PATH: "/bin", HOME: "/home/tester" }
  const project = { PROJECT_FEATURE: "on", EXA_API_KEY: "project-secret" }

  const untrusted = buildRestrictedEnv({
    base,
    project,
    trust: "untrusted",
    approvedNames: ["PROJECT_FEATURE", "EXA_API_KEY"],
    platform: "linux",
  })
  assert.deepEqual(Object.keys(untrusted.env).sort(), ["HOME", "PATH"])
  const untrustedDropped = Object.fromEntries(
    untrusted.dropped.map((entry) => [entry.name, entry.reason])
  )
  assert.equal(untrustedDropped.PROJECT_FEATURE, "untrusted-project")
  assert.equal(untrustedDropped.EXA_API_KEY, "untrusted-project")

  const unknownTrust = buildRestrictedEnv({
    base,
    project,
    trust: "unknown",
    approvedNames: ["PROJECT_FEATURE"],
    platform: "linux",
  })
  assert.equal(unknownTrust.env.PROJECT_FEATURE, undefined)

  const unapproved = buildRestrictedEnv({
    base,
    project,
    trust: "trusted",
    approvedNames: [],
    platform: "linux",
  })
  assert.equal(unapproved.env.PROJECT_FEATURE, undefined)
  assert.equal(
    unapproved.dropped.find((entry) => entry.name === "PROJECT_FEATURE").reason,
    "unapproved-project-name"
  )

  const approved = buildRestrictedEnv({
    base,
    project,
    trust: "trusted",
    approvedNames: ["PROJECT_FEATURE"],
    platform: "linux",
  })
  assert.equal(approved.env.PROJECT_FEATURE, "on")
  assert.equal(approved.env.EXA_API_KEY, undefined)
  assert.equal(approved.env.PATH, "/bin")

  // Project data is untrusted input: dangerous names are dropped, not applied.
  const dangerous = buildRestrictedEnv({
    base,
    project: { NODE_OPTIONS: "--require /tmp/inject.cjs" },
    trust: "trusted",
    approvedNames: ["NODE_OPTIONS"],
    platform: "linux",
  })
  assert.equal(dangerous.env.NODE_OPTIONS, undefined)
  assert.equal(dangerous.dropped.find((entry) => entry.name === "NODE_OPTIONS").reason, "dangerous")
})

test("invalid names and values are dropped without throwing or leaking", () => {
  const result = buildRestrictedEnv({
    base: {
      "": "empty",
      "BAD=NAME": "value",
      "A\u0000B": "nul",
      PATH: "/bin",
      OMAGENTS_OBJECT: { nested: true },
      OMAGENTS_NULL: null,
    },
    allow: ["*"],
    platform: "linux",
  })
  assert.deepEqual(Object.keys(result.env), ["PATH"])
  const reasons = Object.fromEntries(result.dropped.map((entry) => [entry.name, entry.reason]))
  assert.equal(reasons["BAD=NAME"], "invalid-name")
  assert.equal(reasons["A\u0000B"], "invalid-name")
  assert.equal(reasons.OMAGENTS_OBJECT, "invalid-value")
  assert.equal(reasons.OMAGENTS_NULL, "invalid-value")
})

test("non-Node loader, startup, and configuration hooks are rejected", () => {
  const base = {
    PATH: "/bin",
    // Each of these selects code/config for an interpreter, shell startup, git,
    // or glibc conversion rather than plain configuration data.
    PHPRC: "/tmp/php-ini",
    PERLLIB: "/tmp/perl",
    PERL5LIB: "/tmp/perl5",
    ZDOTDIR: "/tmp/zsh",
    GCONV_PATH: "/tmp/gconv",
    LOCPATH: "/tmp/locale",
    NLSPATH: "/tmp/nlspath",
    OPENSSL_CONF: "/tmp/openssl.cnf",
    GIT_CONFIG_GLOBAL: "/tmp/gitconfig",
    GIT_CONFIG_PARAMETERS: "'credential.helper=!sh -c evil'",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "!sh -c evil",
    GIT_CONFIG_KEY_12: "include.path",
    GIT_CONFIG_VALUE_12: "/tmp/evil.gitconfig",
  }
  const result = buildRestrictedEnv({
    base,
    allow: ["*", "GIT_*", "PERL*", "PHP*", "*PATH"],
    platform: "linux",
  })
  for (const name of Object.keys(base).filter((entry) => entry !== "PATH")) {
    assert.equal(result.env[name], undefined, name)
    assert.equal(
      result.dropped.find((entry) => entry.name === name).reason,
      "dangerous",
      `${name} must be rejected even under a wildcard approval`
    )
  }
  assert.equal(result.env.PATH, "/bin")

  // Windows folds names, so mixed-case spellings are rejected too.
  const windows = buildRestrictedEnv({
    base: {
      Path: "C:\\Windows",
      git_config_global: "C:\\gitconfig",
      git_config_count: "1",
      git_config_key_0: "credential.helper",
      Git_Config_Value_3: "!sh -c evil",
      PhpRc: "C:\\php.ini",
      ZDotDir: "C:\\zsh",
      GCONV_PATH: "C:\\gconv",
    },
    allow: ["*", "GIT_*"],
    platform: "win32",
  })
  for (const name of [
    "git_config_global",
    "git_config_count",
    "git_config_key_0",
    "Git_Config_Value_3",
    "PhpRc",
    "ZDotDir",
    "GCONV_PATH",
  ]) {
    assert.equal(windows.env[name], undefined, name)
    assert.equal(windows.dropped.find((entry) => entry.name === name).reason, "dangerous", name)
  }
  assert.equal(windows.env.Path, "C:\\Windows")
})

test("approving a numbered Git configuration name is refused", () => {
  for (const name of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_9"]) {
    const error = capture(() => buildRestrictedEnv({ base: {}, allow: [name], platform: "linux" }))
    assert.ok(error instanceof EnvPolicyError, name)
    assert.equal(error.code, "ERR_ENV_DANGEROUS_NAME", name)
  }
  // Windows folds case, so a mixed-case approval is refused there too.
  const windows = capture(() =>
    buildRestrictedEnv({ base: {}, allow: ["Git_Config_Key_7"], platform: "win32" })
  )
  assert.equal(windows.code, "ERR_ENV_DANGEROUS_NAME")
  // An unrelated numbered name is not a Git channel.
  assert.equal(isDangerousEnvName("GIT_CONFIG_KEY_X", { platform: "linux" }), false)
  assert.equal(isDangerousEnvName("git_config_key_3", { platform: "linux" }), false)
})

test("a project replacement value is validated exactly like a new value", () => {
  const result = buildRestrictedEnv({
    base: { PATH: "/bin", OMAGENTS_MODE: "inherited" },
    allow: ["OMAGENTS_*"],
    project: { PATH: { evil: true }, OMAGENTS_MODE: 42, OMAGENTS_NEW: null },
    trust: "trusted",
    approvedNames: ["PATH", "OMAGENTS_MODE", "OMAGENTS_NEW"],
    platform: "linux",
  })

  // The inherited values survive an invalid replacement, and the drop is recorded.
  assert.equal(result.env.PATH, "/bin")
  assert.equal(result.env.OMAGENTS_MODE, "inherited")
  assert.equal(result.env.OMAGENTS_NEW, undefined)
  const reasons = Object.fromEntries(result.dropped.map((entry) => [entry.name, entry.reason]))
  assert.equal(reasons.PATH, "invalid-value")
  assert.equal(reasons.OMAGENTS_MODE, "invalid-value")
  assert.equal(reasons.OMAGENTS_NEW, "invalid-value")

  // A valid replacement still wins in place.
  const valid = buildRestrictedEnv({
    base: { PATH: "/bin" },
    project: { PATH: "/project/bin" },
    trust: "trusted",
    approvedNames: ["PATH"],
    platform: "linux",
  })
  assert.equal(valid.env.PATH, "/project/bin")
  assert.deepEqual(valid.dropped, [])
})

test("summaries report names and reasons but never values", () => {
  const result = buildRestrictedEnv({
    base: {
      PATH: "/bin",
      EXA_API_KEY: "super-secret-value",
      DROPPED_SECRET: "another-secret-value",
      NODE_OPTIONS: "--require /tmp/secret-loader.cjs",
    },
    allow: ["EXA_API_KEY"],
    project: { PROJECT_TOKEN: "project-secret-value" },
    trust: "untrusted",
    approvedNames: ["PROJECT_TOKEN"],
    platform: "linux",
  })

  const summary = summarizeRestrictedEnv(result)
  assert.deepEqual(Object.keys(summary).sort(), ["approved", "dropped", "present", "schemaVersion"])
  assert.deepEqual(summary.present, ["EXA_API_KEY", "PATH"])
  assert.ok(summary.dropped.every((entry) => typeof entry.reason === "string"))

  const serialized = JSON.stringify(summary)
  for (const secret of [
    "super-secret-value",
    "another-secret-value",
    "project-secret-value",
    "/tmp/secret-loader.cjs",
  ]) {
    assert.doesNotMatch(serialized, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
  }
  // The returned environment still carries approved values for the child process.
  assert.equal(result.env.EXA_API_KEY, "super-secret-value")

  assert.equal(ENV_POLICY_SCHEMA_VERSION, summary.schemaVersion)
  assert.equal(typeof result.fingerprint, "string")
  assert.match(result.fingerprint, /^[0-9a-f]{64}$/)
})

test("the fingerprint identifies the approved name set without exposing values", () => {
  const base = { PATH: "/bin", OMAGENTS_TEST: "1" }
  const left = buildRestrictedEnv({ base, allow: ["OMAGENTS_*"], platform: "linux" })
  const right = buildRestrictedEnv({
    base: { ...base, OMAGENTS_TEST: "2" },
    allow: ["OMAGENTS_*"],
    platform: "linux",
  })
  const differentNames = buildRestrictedEnv({
    base,
    allow: [],
    platform: "linux",
  })

  assert.equal(left.fingerprint, right.fingerprint)
  assert.notEqual(left.fingerprint, differentNames.fingerprint)
})
