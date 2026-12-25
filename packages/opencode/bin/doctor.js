#!/usr/bin/env node
/** Standalone OpenCode diagnostics; never imports or starts the plugin adapter. */
import fs from "node:fs"
import os from "node:os"

import {
  getVenvPython,
  listSkillDefinitions,
  platformPath,
  resolveMcpServers,
} from "@omagents/core"
import {
  createBoardServiceRecoveryRepair,
  createCommandVersionProbe,
  createFileBoardProbe,
  createPythonProbe,
  createSkillFileProbe,
  createStdioMcpDeepProbe,
  credentialSecrets,
  credentialSnapshot,
  isDirectExecution,
  mergeMcpServerOverride,
  normalizeMcpServerDefinition,
  readJsonOrJsonc,
  resolveCoreVersion,
  runDoctor,
  runDoctorCli,
  sanitizeMcpServers,
} from "@omagents/core/hooks/doctor.js"

const path = platformPath(process.platform)

const PACKAGE = "@omagents/omagents"

function exactPackageSpec(value) {
  if (typeof value !== "string") return false
  if (value === PACKAGE) return true
  if (!value.startsWith(`${PACKAGE}@`)) return false
  const version = value.slice(PACKAGE.length + 1)
  return Boolean(version) && !/[/\\?@:\s#]/.test(version)
}

function plainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function registrationEntry(entry) {
  if (typeof entry === "string") return exactPackageSpec(entry)
  return Boolean(
    plainObject(entry) &&
    exactPackageSpec(entry.package) &&
    (entry.enabled === undefined || entry.enabled === true)
  )
}

function inspectRegistrationConfig(config) {
  if (!plainObject(config)) return { valid: false, registered: false }
  let valid = true
  const entries = []
  for (const key of ["plugin", "plugins"]) {
    if (config[key] === undefined) continue
    if (!Array.isArray(config[key])) {
      valid = false
      continue
    }
    entries.push(...config[key])
    if (
      config[key].some(
        (entry) =>
          plainObject(entry) && entry.enabled !== undefined && typeof entry.enabled !== "boolean"
      )
    ) {
      valid = false
    }
  }
  return { valid, registered: entries.some(registrationEntry) }
}

function readOpenCodeRegistration(locations) {
  const inspected = []
  let registered = false
  let valid = true
  for (const location of locations) {
    try {
      if (!fs.statSync(location.path).isFile()) continue
      const config = readJsonOrJsonc(location.path)
      const result = inspectRegistrationConfig(config)
      registered ||= result.registered
      valid &&= result.valid
      inspected.push({
        path: location.path,
        readable: true,
        registered: result.registered,
        ...(result.valid ? {} : { errorCode: "INVALID_CONFIG" }),
      })
    } catch (error) {
      if (error.code !== "ENOENT") valid = false
      inspected.push({
        path: location.path,
        readable: error.code !== "ENOENT",
        registered: false,
        ...(error.code === "ENOENT" ? {} : { errorCode: error.code ?? "INVALID_CONFIG" }),
      })
    }
  }
  return { registered, valid, inspected }
}

function createRegistrationProbe(state) {
  return () => ({
    status: state.registered && state.valid ? "pass" : "fail",
    evidence: {
      package: PACKAGE,
      registered: state.registered && state.valid,
      locations: state.inspected,
    },
    remediation:
      state.registered && state.valid
        ? null
        : "Run the existing OpenCode installer or add the package through native OpenCode configuration.",
  })
}

function effectiveMcpProbe(defaults, locations, secrets, registrationState) {
  const errors = []
  let sawReadableConfig = false
  let sawUserMcp = false
  const effective = Object.fromEntries(
    Object.entries(defaults).map(([name, definition]) => [
      name,
      { ...definition, source: "resolved_default" },
    ])
  )
  const ordered = [...locations].sort((left, right) => {
    const rank = (location) => (location.id?.startsWith("user-") ? 0 : 1)
    return rank(left) - rank(right)
  })
  for (const location of ordered) {
    try {
      if (!fs.statSync(location.path).isFile()) continue
      const config = readJsonOrJsonc(location.path)
      if (!plainObject(config)) continue
      sawReadableConfig = true
      if (config.mcp === undefined) continue
      if (!plainObject(config.mcp)) {
        errors.push({ path: location.path, errorCode: "INVALID_MCP_CONFIG" })
        continue
      }
      sawUserMcp = true
      for (const [name, definition] of Object.entries(config.mcp)) {
        try {
          const base = effective[name]
          const overrideOnly =
            plainObject(definition) &&
            definition.command === undefined &&
            definition.url === undefined &&
            Boolean(base)
          const normalized = normalizeMcpServerDefinition(definition, {
            source: "user_config",
            allowOverride: overrideOnly,
            allowStringCommand: true,
          })
          effective[name] = overrideOnly
            ? mergeMcpServerOverride(base, normalized, { source: "user_config" })
            : normalized
        } catch (error) {
          errors.push({
            path: location.path,
            server: name,
            errorCode: error.code ?? "INVALID_MCP_SERVER",
          })
        }
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        errors.push({ path: location.path, errorCode: error.code ?? "INVALID_CONFIG" })
      }
    }
  }
  const activeRegistration = registrationState.valid && registrationState.registered
  const effectiveConfigKnown =
    activeRegistration && sawReadableConfig && errors.length === 0 && registrationState.valid
  const source = effectiveConfigKnown ? "host_effective_config" : "resolved_defaults"
  const servers = effectiveConfigKnown ? effective : defaults
  const probe = () => {
    const sanitized = sanitizeMcpServers(servers, { secrets })
    const malformed = errors.length > 0
    return {
      status: malformed
        ? activeRegistration
          ? "fail"
          : "not_checked"
        : sanitized.length === 0
          ? "unavailable"
          : effectiveConfigKnown
            ? "pass"
            : "not_checked",
      evidence: {
        source,
        effectiveConfigKnown,
        catalogValid: !malformed,
        resolvedDefaults: !effectiveConfigKnown || !sawUserMcp,
        ...(errors.length ? { errors } : {}),
        servers: sanitized,
      },
      remediation: malformed
        ? "Correct malformed MCP entries before effective configuration or deep probing."
        : effectiveConfigKnown
          ? null
          : "Read every host MCP configuration, verify active OmAgents registration, and apply user overrides before assessing effective health.",
    }
  }
  probe.servers = servers
  return probe
}

export function createOpenCodeDoctorAdapter(options = {}) {
  const env = options.env ?? process.env
  const home = options.home ?? os.homedir()
  const cwd = options.cwd ?? process.cwd()
  const configHome = env.XDG_CONFIG_HOME ?? path.join(home, ".config")
  const configLocations = options.configLocations ?? [
    { id: "project-json", path: path.join(cwd, "opencode.json"), kind: "json" },
    { id: "project-jsonc", path: path.join(cwd, "opencode.jsonc"), kind: "jsonc" },
    {
      id: "user-json",
      path: path.join(configHome, "opencode", "opencode.json"),
      kind: "json",
    },
    {
      id: "user-jsonc",
      path: path.join(configHome, "opencode", "opencode.jsonc"),
      kind: "jsonc",
    },
  ]
  const skillHost = options.skillHost ?? "opencode-v2"
  const expectedSkills = options.expectedSkills ?? {
    skills: listSkillDefinitions({ host: skillHost }),
  }
  const coreVersion = options.coreVersion ?? resolveCoreVersion()
  const mcpServers = options.mcpServers ?? resolveMcpServers({ env })
  const secrets = options.secrets ?? credentialSecrets(env)
  const usesResolvedMcp = options.mcpServers === undefined
  const registrationState = readOpenCodeRegistration(configLocations)
  const resolvedMcpRoute = usesResolvedMcp
    ? effectiveMcpProbe(mcpServers, configLocations, secrets, registrationState)
    : null
  const resolvedMcpDeep = createStdioMcpDeepProbe({ servers: mcpServers, env, cwd })
  const dataHome = env.XDG_DATA_HOME ?? path.join(home, ".local", "share")
  const boardPath =
    options.boardPath ?? path.join(dataHome, "opencode", "storage", "omagents", "job-board.json")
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
          command: options.hostCommand ?? "opencode",
          env,
          cwd,
          platform: options.platform ?? process.platform,
          execPath: options.execPath ?? process.execPath,
        }),
    registration: createRegistrationProbe(registrationState),
    skills: createSkillFileProbe({
      expectedSkills,
      pathForSkill: (skill) => skill.path,
    }),
    python: createPythonProbe({ interpreter, env, cwd }),
    board: createFileBoardProbe({ filePath: boardPath }),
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
    host: "opencode",
    hostVersion: options.hostVersion ?? null,
    coreVersion,
    configLocations,
    expectedSkills,
    credentials: options.credentials ?? credentialSnapshot(env),
    secrets,
    mcpServers,
    mcpSource: usesResolvedMcp ? "resolved_defaults" : "injected_config",
    mcpEffectiveKnown: !usesResolvedMcp && registrationState.valid && registrationState.registered,
    probes: { ...defaultProbes, ...(options.probes ?? {}) },
    diagnostics: options.diagnostics ?? [],
    repair:
      options.repair ??
      createBoardServiceRecoveryRepair({ boardPath, executable: "omagents-doctor" }),
  }
}

async function runOpenCodeDoctor(options = {}) {
  return runDoctor(createOpenCodeDoctorAdapter(options), options)
}

async function runOpenCodeDoctorCli({ argv = process.argv.slice(2), ...io } = {}) {
  const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  return runDoctorCli({
    argv,
    packageVersion: manifest.version,
    executable: "omagents-doctor",
    createAdapter: () => createOpenCodeDoctorAdapter(),
    ...io,
  })
}

if (isDirectExecution(import.meta.url)) {
  const exitCode = await runOpenCodeDoctorCli()
  process.exitCode = exitCode
}
