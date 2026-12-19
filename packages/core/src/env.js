import { createHash } from "node:crypto"

/**
 * Environment minimization contract.
 *
 * `buildRestrictedEnv()` is an allowlist: a child process receives only the
 * system-essential names plus the names its adapter explicitly approved. Loader
 * and interpreter hook variables are always rejected because inheriting them
 * hands a parent's code-injection surface to a child. Project-declared entries
 * additionally require a trusted project and an explicit per-name approval.
 *
 * Nothing here logs: the result and its summary only ever contain names and
 * static reasons, never values.
 */

export const ENV_POLICY_SCHEMA_VERSION = 1

const CASE_INSENSITIVE_PLATFORMS = new Set(["win32", "cygwin", "msys"])

/**
 * Names a child cannot run without on the supported platforms. Case handling is
 * delegated to the platform: Windows treats names case-insensitively, POSIX does
 * not, so `Path` and `PATH` are distinct on POSIX and the same on Windows.
 */
export const SYSTEM_ENV_NAMES = Object.freeze([
  "PATH",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "SHELL",
  "TERM",
  "TERM_PROGRAM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "TZ",
  "USER",
  "LOGNAME",
  "USERNAME",
])

/**
 * Implicit code-loading and interpreter hooks. These are rejected even when a
 * caller approves them: an approval for a loader hook is a bug, not a policy.
 */
export const DANGEROUS_ENV_NAMES = Object.freeze([
  "BASH_ENV",
  "CDPATH",
  "GCONV_PATH",
  "DYLD_FALLBACK_FRAMEWORK_PATH",
  "DYLD_FALLBACK_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "ELECTRON_RUN_AS_NODE",
  "ENV",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_SYSTEM",
  "GIT_EXEC_PATH",
  "GIT_TEMPLATE_DIR",
  "JAVA_TOOL_OPTIONS",
  "JDK_JAVA_OPTIONS",
  "LD_AUDIT",
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "LOCPATH",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_REPL_EXTERNAL_MODULE",
  "NLSPATH",
  "OPENSSL_CONF",
  "OPENSSL_ENGINES",
  "PERL5LIB",
  "PERL5OPT",
  "PERLLIB",
  "PHPRC",
  "PHP_INI_SCAN_DIR",
  "PYTHONEXECUTABLE",
  "PYTHONHOME",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PYTHONUSERBASE",
  "RUBYLIB",
  "RUBYOPT",
  "ZDOTDIR",
  "_JAVA_OPTIONS",
])

const DANGEROUS_SET = new Set(DANGEROUS_ENV_NAMES)
const SYSTEM_SET = new Set(SYSTEM_ENV_NAMES)

export class EnvPolicyError extends TypeError {
  constructor(message, { code = "ERR_ENV_POLICY", name } = {}) {
    super(message)
    this.name = "EnvPolicyError"
    this.code = code
    if (name !== undefined) this.variable = name
  }
}

function isWindowsPlatform(platform) {
  return CASE_INSENSITIVE_PLATFORMS.has(platform)
}

function normalized(name, platform) {
  return isWindowsPlatform(platform) ? name.toUpperCase() : name
}

export function isDangerousEnvName(name, { platform = process.platform } = {}) {
  if (typeof name !== "string") return false
  const folded = normalized(name, platform)
  return DANGEROUS_SET.has(folded) || NUMBERED_GIT_CONFIG_NAME.test(folded)
}

/**
 * Git's numbered environment-configuration channel (`GIT_CONFIG_COUNT` plus
 * `GIT_CONFIG_KEY_<n>`/`GIT_CONFIG_VALUE_<n>` pairs) can set any Git
 * configuration, including credential helpers, includes, and command
 * selectors. The numbered names cannot be enumerated, so they are matched by
 * shape after platform case folding.
 */
const NUMBERED_GIT_CONFIG_NAME = /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/

function isValidEnvName(name) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= 256 &&
    !name.includes("=") &&
    !/[\u0000-\u001f]/.test(name)
  )
}

function matchesAllowEntry(name, entry, platform) {
  if (entry === "*") return true
  if (typeof entry !== "string" || entry.length === 0) return false
  if (entry.endsWith("*")) {
    return normalized(name, platform).startsWith(normalized(entry.slice(0, -1), platform))
  }
  if (entry.startsWith("*")) {
    return normalized(name, platform).endsWith(normalized(entry.slice(1), platform))
  }
  return normalized(name, platform) === normalized(entry, platform)
}

function resolveAllowEntries(allow, platform) {
  const approved = []
  for (const entry of allow ?? []) {
    if (typeof entry !== "string" || entry.length === 0) continue
    if (entry === "*") {
      approved.push("*")
      continue
    }
    if (isDangerousEnvName(entry.replace(/^\*|\*$/g, ""), { platform })) {
      throw new EnvPolicyError(`Refusing to approve the dangerous environment variable ${entry}`, {
        code: "ERR_ENV_DANGEROUS_NAME",
        name: entry,
      })
    }
    approved.push(entry)
  }
  return approved
}

/**
 * Build the environment for one child process.
 *
 * `allow` entries are exact names, `PREFIX_*` prefixes, `*_SUFFIX` suffixes, or
 * `*` for "every inherited name that is not a loader hook". `project` entries
 * (project-declared configuration) are applied only for a trusted project and
 * only when the exact name appears in `approvedNames`.
 */
export function buildRestrictedEnv({
  base = {},
  allow = [],
  project = {},
  approvedNames: explicitProjectNames = [],
  trust = "unknown",
  platform = process.platform,
} = {}) {
  const allowEntries = resolveAllowEntries(allow, platform)
  const env = {}
  const emitted = new Map()
  const dropped = []
  const approved = []

  const record = (name, reason) => dropped.push({ name, reason })

  // Callers validate a name and its danger status first; this only checks the
  // value type and whether the platform already emitted an equivalent spelling.
  const emit = (name, value) => {
    if (typeof value !== "string") {
      record(name, "invalid-value")
      return false
    }
    const key = normalized(name, platform)
    if (emitted.has(key)) {
      // Platform-equal spellings (PATH/Path on Windows) are emitted once.
      record(name, "duplicate")
      return false
    }
    env[name] = value
    emitted.set(key, name)
    approved.push(name)
    return true
  }

  for (const name of Object.keys(base)) {
    if (!isValidEnvName(name)) {
      record(name, "invalid-name")
      continue
    }
    const key = normalized(name, platform)
    if (isDangerousEnvName(name, { platform })) {
      record(name, "dangerous")
      continue
    }
    const essential = SYSTEM_SET.has(key)
    const allowed =
      essential || allowEntries.some((entry) => matchesAllowEntry(name, entry, platform))
    if (!allowed) {
      record(name, "not-approved")
      continue
    }
    emit(name, base[name])
  }

  const projectNames = Object.keys(project ?? {})
  for (const name of projectNames) {
    if (!isValidEnvName(name)) {
      record(name, "invalid-name")
      continue
    }
    if (isDangerousEnvName(name, { platform })) {
      record(name, "dangerous")
      continue
    }
    if (trust !== "trusted") {
      record(name, "untrusted-project")
      continue
    }
    const approvedByPolicy = explicitProjectNames.some(
      (entry) =>
        typeof entry === "string" && normalized(entry, platform) === normalized(name, platform)
    )
    if (!approvedByPolicy) {
      record(name, "unapproved-project-name")
      continue
    }
    const key = normalized(name, platform)
    const existing = emitted.get(key)
    if (existing !== undefined) {
      // A trusted, approved project value replaces the inherited one in place,
      // but it is validated exactly like a new value: an invalid replacement
      // keeps the inherited value instead of silently bypassing the contract.
      if (typeof project[name] !== "string") {
        record(name, "invalid-value")
        continue
      }
      env[existing] = project[name]
      continue
    }
    emit(name, project[name])
  }

  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        schemaVersion: ENV_POLICY_SCHEMA_VERSION,
        names: [...approved].sort(),
      })
    )
    .digest("hex")

  return {
    schemaVersion: ENV_POLICY_SCHEMA_VERSION,
    env,
    approved: [...approved].sort(),
    dropped: dropped.sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0
    ),
    fingerprint,
  }
}

/** Names and static reasons only: safe to log or attach to a diagnostic. */
export function summarizeRestrictedEnv(result) {
  if (!result || typeof result !== "object" || typeof result.env !== "object") {
    throw new TypeError("summarizeRestrictedEnv requires a buildRestrictedEnv result")
  }
  return {
    schemaVersion: result.schemaVersion ?? ENV_POLICY_SCHEMA_VERSION,
    present: Object.keys(result.env).sort(),
    approved: [...(result.approved ?? Object.keys(result.env))].sort(),
    dropped: (result.dropped ?? []).map((entry) => ({ name: entry.name, reason: entry.reason })),
  }
}
