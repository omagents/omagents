#!/usr/bin/env node
/** Standalone Codex diagnostics; never invokes the installer or Codex runtime. */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Vendored smol-toml 1.9.1 distribution (BSD-3-Clause) keeps packed doctors self-contained.
import { parse as parseTomlDocument } from "./doctor-toml.cjs"

import { getVenvPython, listSkillDefinitions, resolveMcpServers } from "@omagents/core"
import {
  createCommandVersionProbe,
  createPythonProbe,
  createSkillFileProbe,
  createStdioMcpDeepProbe,
  credentialSecrets,
  credentialSnapshot,
  isDirectExecution,
  mergeMcpServerOverride,
  normalizeMcpServerDefinition,
  resolveCoreVersion,
  runDoctor,
  runDoctorCli,
  sanitizeMcpServers,
} from "@omagents/core/hooks/doctor.js"

function codexCacheDirectory(codexHome) {
  return path.join(codexHome, "plugins", "cache", "omagents", "omagents", "local")
}

function plainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function snapshotServers(cacheDirectory) {
  const filePath = path.join(cacheDirectory, ".mcp.json")
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"))
  } catch (error) {
    if (error.code === "ENOENT") return { exists: false, servers: {}, errors: [] }
    return {
      exists: true,
      servers: {},
      errors: [{ path: filePath, errorCode: error.code ?? "INVALID_PLUGIN_SNAPSHOT" }],
    }
  }
  if (!plainObject(parsed) || !plainObject(parsed.mcpServers)) {
    return {
      exists: true,
      servers: {},
      errors: [{ path: filePath, errorCode: "INVALID_PLUGIN_SNAPSHOT" }],
    }
  }
  const servers = {}
  const errors = []
  for (const [name, definition] of Object.entries(parsed.mcpServers)) {
    try {
      servers[name] = normalizeMcpServerDefinition(definition, {
        source: "installed_plugin_snapshot",
        allowStringCommand: true,
      })
    } catch {
      errors.push({ path: filePath, server: name, errorCode: "INVALID_PLUGIN_MCP_SERVER" })
    }
  }
  return { exists: true, servers, errors }
}

function readCodexConfiguration(configPath) {
  const state = {
    configPath,
    readable: false,
    valid: false,
    registered: false,
    enabled: false,
    errorCode: null,
    config: null,
  }
  try {
    const raw = fs.readFileSync(configPath, "utf8")
    state.readable = true
    const config = parseTomlDocument(raw, { unsafeKeyBehaviour: "throw" })
    if (!plainObject(config)) throw new TypeError("Codex config must be a TOML table")
    state.config = config
    state.valid = true
    if (config.plugins !== undefined) {
      if (!plainObject(config.plugins)) {
        state.valid = false
      } else if (Object.prototype.hasOwnProperty.call(config.plugins, "omagents@omagents")) {
        const registration = config.plugins["omagents@omagents"]
        state.registered = plainObject(registration)
        if (state.registered) {
          state.enabled = registration.enabled === true
          if (registration.enabled !== undefined && typeof registration.enabled !== "boolean") {
            state.valid = false
          }
        }
      }
    }
    if (config.mcp_servers !== undefined && !plainObject(config.mcp_servers)) state.valid = false
  } catch (error) {
    state.errorCode = error.code ?? "INVALID_CODEX_TOML"
    state.valid = false
    state.registered = false
    state.enabled = false
  }
  return state
}

function inactiveCodexMcpProbe(state, defaults, secrets) {
  const probe = () => ({
    status: "not_checked",
    evidence: {
      source: "resolved_defaults",
      effectiveConfigKnown: false,
      catalogValid: true,
      resolvedDefaults: true,
      reason: state.errorCode ? "invalid_codex_configuration" : "omagents_plugin_not_enabled",
      servers: sanitizeMcpServers(defaults, { secrets }),
    },
    remediation:
      "Parse the complete Codex configuration and enable the exact OmAgents plugin before assessing effective MCP health.",
  })
  probe.servers = defaults
  return probe
}

function createCodexMcpProbe({ cacheDirectory, configPath, defaults, secrets, registrationState }) {
  if (!registrationState.valid || !registrationState.enabled) {
    return inactiveCodexMcpProbe(registrationState, defaults, secrets)
  }
  const snapshot = snapshotServers(cacheDirectory)
  const errors = [...snapshot.errors]
  const effective = Object.fromEntries(
    Object.entries(snapshot.servers).map(([name, definition]) => [name, { ...definition }])
  )
  for (const [name, values] of Object.entries(registrationState.config.mcp_servers ?? {})) {
    try {
      const base = effective[name]
      const overrideOnly =
        plainObject(values) &&
        values.command === undefined &&
        values.url === undefined &&
        Boolean(base)
      const normalized = normalizeMcpServerDefinition(values, {
        source: "user_config",
        allowOverride: overrideOnly,
        allowStringCommand: true,
      })
      effective[name] = overrideOnly
        ? mergeMcpServerOverride(base, normalized, { source: "user_config" })
        : normalized
    } catch {
      errors.push({ path: configPath, server: name, errorCode: "INVALID_USER_MCP_SERVER" })
    }
  }
  const effectiveConfigKnown = snapshot.exists && errors.length === 0
  const servers = effectiveConfigKnown ? effective : defaults
  const probe = () => {
    const sanitized = sanitizeMcpServers(servers, { secrets })
    const malformedDefinition = errors.some(
      (error) =>
        error.errorCode === "INVALID_PLUGIN_MCP_SERVER" ||
        error.errorCode === "INVALID_USER_MCP_SERVER"
    )
    return {
      status: malformedDefinition
        ? "fail"
        : sanitized.length === 0
          ? "unavailable"
          : effectiveConfigKnown
            ? "pass"
            : "not_checked",
      evidence: {
        source: effectiveConfigKnown ? "host_effective_config" : "resolved_defaults",
        effectiveConfigKnown,
        catalogValid: errors.length === 0,
        resolvedDefaults: !snapshot.exists,
        ...(errors.length ? { errors } : {}),
        servers: sanitized,
      },
      remediation: malformedDefinition
        ? "Correct malformed Codex MCP definitions before effective configuration or deep probing."
        : effectiveConfigKnown
          ? null
          : "Read the installed Codex plugin MCP snapshot and all user overrides before assessing effective health.",
    }
  }
  probe.servers = servers
  return probe
}

function createRegistrationProbe(state) {
  return () => ({
    status: state.valid && state.registered && state.enabled ? "pass" : "fail",
    evidence: {
      configPath: state.configPath,
      readable: state.readable,
      registered: state.registered,
      enabled: state.enabled,
      errorCode: state.errorCode,
    },
    remediation:
      state.valid && state.registered && state.enabled
        ? null
        : "Run the existing Codex installer to register and enable OmAgents.",
  })
}

export function createCodexDoctorAdapter(options = {}) {
  const env = options.env ?? process.env
  const home = options.home ?? os.homedir()
  const cwd = options.cwd ?? process.cwd()
  const codexHome = options.codexHome ?? env.CODEX_HOME ?? path.join(home, ".codex")
  const cacheDirectory = codexCacheDirectory(codexHome)
  const configPath = options.configPath ?? path.join(codexHome, "config.toml")
  const configLocations = options.configLocations ?? [
    { id: "codex-config", path: configPath, kind: "toml" },
    { id: "codex-plugin-cache", path: cacheDirectory, kind: "directory" },
  ]
  const expectedSkills = options.expectedSkills ?? {
    skills: listSkillDefinitions({ host: "codex" }),
  }
  const coreVersion = options.coreVersion ?? resolveCoreVersion()
  const mcpServers =
    options.mcpServers ??
    resolveMcpServers({
      env,
      searchProxyEntry: path.join(cacheDirectory, "mcp-servers", "search-proxy", "index.mjs"),
    })
  const secrets = options.secrets ?? credentialSecrets(env)
  const usesResolvedMcp = options.mcpServers === undefined
  const registrationState = readCodexConfiguration(configPath)
  const resolvedMcpRoute = usesResolvedMcp
    ? createCodexMcpProbe({
        cacheDirectory,
        configPath,
        defaults: mcpServers,
        secrets,
        registrationState,
      })
    : null
  const resolvedMcpDeep = createStdioMcpDeepProbe({ servers: mcpServers, env, cwd })
  const interpreter =
    options.interpreter ??
    getVenvPython(
      options.baseVenvPath ?? path.join(home, ".venvs", "omagents"),
      options.platform ?? process.platform
    )
  const defaultProbes = {
    hostVersion: options.hostVersion
      ? undefined
      : createCommandVersionProbe({
          command: options.hostCommand ?? "codex",
          env,
          cwd,
          platform: options.platform ?? process.platform,
          execPath: options.execPath ?? process.execPath,
        }),
    registration: createRegistrationProbe(registrationState),
    skills: createSkillFileProbe({
      expectedSkills,
      pathForSkill: (skill) =>
        path.join(
          cacheDirectory,
          "skills",
          ...(skill.source === "superpowers" ? ["superpowers"] : []),
          skill.id,
          "SKILL.md"
        ),
    }),
    python: createPythonProbe({ interpreter, env, cwd }),
    mcpDeep: usesResolvedMcp
      ? async (context) => {
          const route = resolvedMcpRoute(context)
          if (!route.evidence.effectiveConfigKnown) {
            return {
              status: "not_checked",
              evidence: { reason: "effective_config_unknown", effectiveConfigKnown: false },
            }
          }
          return createStdioMcpDeepProbe({ servers: resolvedMcpRoute.servers, env, cwd })(context)
        }
      : resolvedMcpDeep,
    ...(resolvedMcpRoute ? { mcpRoute: resolvedMcpRoute } : {}),
  }
  return {
    host: "codex",
    hostVersion: options.hostVersion ?? null,
    coreVersion,
    configLocations,
    expectedSkills,
    credentials: options.credentials ?? credentialSnapshot(env),
    secrets,
    mcpServers,
    mcpSource: usesResolvedMcp ? "resolved_defaults" : "injected_config",
    mcpEffectiveKnown: !usesResolvedMcp && registrationState.valid && registrationState.enabled,
    probes: { ...defaultProbes, ...(options.probes ?? {}) },
    diagnostics: options.diagnostics ?? [],
    ...(options.repair ? { repair: options.repair } : {}),
  }
}

export async function runCodexDoctor(options = {}) {
  return runDoctor(createCodexDoctorAdapter(options), options)
}

export async function runCodexDoctorCli({ argv = process.argv.slice(2), ...io } = {}) {
  const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  return runDoctorCli({
    argv,
    packageVersion: manifest.version,
    executable: "omagents-codex-doctor",
    createAdapter: () => createCodexDoctorAdapter(),
    ...io,
  })
}

if (isDirectExecution(import.meta.url)) {
  const exitCode = await runCodexDoctorCli()
  process.exitCode = exitCode
}
