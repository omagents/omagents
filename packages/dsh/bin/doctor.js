#!/usr/bin/env node
/** Standalone DSH diagnostics; no Host, Cordis, React, or dist import is required. */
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
  resolveCoreVersion,
  runDoctor,
  runDoctorCli,
  sanitizeMcpServers,
  validateDoctorNativeResult,
} from "@omagents/core/hooks/doctor.js"

const path = platformPath(process.platform)

const HEALTH_CHECK_IDS = {
  host: "registration",
  persistence: "board",
  skills: "skills",
  mcp: "mcp.route",
  python: "python",
  tracking: "registration",
  tools: "registration",
  commands: "registration",
  context: "registration",
}

function validHealthDiagnostics(record) {
  return (
    Array.isArray(record?.diagnostics) &&
    record.diagnostics.every(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        typeof entry.code === "string" &&
        typeof (entry.reason ?? entry.message) === "string" &&
        (entry.remediation === undefined || typeof entry.remediation === "string")
    )
  )
}

function healthStatus(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return "unavailable"
  if (!validHealthDiagnostics(record)) return "fail"
  if (record.status === "ready") return record.diagnostics.length === 0 ? "pass" : "fail"
  if (record.status === "degraded") return "fail"
  return "unavailable"
}

function healthEvidence(record) {
  return {
    status: record?.status ?? "missing",
    diagnosticsValid: validHealthDiagnostics(record),
    diagnostics: (Array.isArray(record?.diagnostics) ? record.diagnostics : []).map((entry) => ({
      code: entry?.code ?? "DSH_HEALTH_DIAGNOSTIC",
      message: entry?.reason ?? entry?.message ?? String(entry),
    })),
  }
}

function healthResult(record, evidence = {}) {
  return {
    status: healthStatus(record),
    evidence: { source: "runtime_health", runtimeHealth: healthEvidence(record), ...evidence },
    remediation:
      healthStatus(record) === "pass"
        ? null
        : "Inspect the exported DSH capability health and restart or repair through an explicit native action.",
  }
}

const REGISTRATION_CAPABILITIES = ["host", "tracking", "tools", "commands", "context"]

function healthCapabilitiesResult(runtimeHealth, evidence = {}) {
  const capabilities = Object.fromEntries(
    REGISTRATION_CAPABILITIES.map((capability) => [
      capability,
      healthEvidence(runtimeHealth[capability]),
    ])
  )
  const statuses = REGISTRATION_CAPABILITIES.map((capability) =>
    healthStatus(runtimeHealth[capability])
  )
  const status = statuses.includes("fail")
    ? "fail"
    : statuses.includes("unavailable")
      ? "unavailable"
      : "pass"
  return {
    status,
    evidence: { source: "runtime_health", ...evidence, capabilities },
    remediation:
      status === "pass"
        ? null
        : "Inspect every exported DSH capability health record and restart or repair through an explicit native action.",
  }
}

function validatedNative(native) {
  const reason = validateDoctorNativeResult(native)
  return reason ? { status: "fail", evidence: { reason }, diagnostics: [] } : native
}

function nativeDiagnostics(result, native) {
  return { ...result, diagnostics: native.diagnostics ?? [] }
}

function combineCapabilitiesProbe(probe, runtimeHealth) {
  return async (context) => {
    let native
    try {
      native = validatedNative(await probe(context))
    } catch (error) {
      const health = healthCapabilitiesResult(runtimeHealth, { nativeError: error.message })
      if (health.status === "pass") throw error
      return health
    }
    const health = healthCapabilitiesResult(runtimeHealth, native.evidence ?? {})
    if (health.status === "fail" || native.status === "fail") {
      return nativeDiagnostics(health.status === "fail" ? health : native, native)
    }
    if (health.status !== "pass") return nativeDiagnostics(health, native)
    return {
      ...native,
      evidence: {
        ...(native.evidence ?? {}),
        source: "runtime_health_and_native_probe",
        capabilities: health.evidence.capabilities,
      },
    }
  }
}

function combineHealthProbe(probe, record) {
  if (!probe) return () => healthResult(record)
  return async (context) => {
    let native
    try {
      native = validatedNative(await probe(context))
    } catch (error) {
      if (healthStatus(record) === "pass") throw error
      return healthResult(record, { nativeError: error.message })
    }
    const exported = healthResult(record, native.evidence ?? {})
    if (exported.status === "fail" || native.status === "fail") {
      return nativeDiagnostics(exported.status === "fail" ? exported : native, native)
    }
    if (exported.status !== "pass") return nativeDiagnostics(exported, native)
    return {
      ...native,
      evidence: { ...(native.evidence ?? {}), source: "runtime_health_and_native_probe" },
    }
  }
}

function runtimeDiagnostics(runtimeHealth) {
  if (!runtimeHealth) return []
  return Object.entries(runtimeHealth).flatMap(([capability, record]) =>
    (Array.isArray(record?.diagnostics) ? record.diagnostics : []).map((entry) => ({
      checkId: HEALTH_CHECK_IDS[capability] ?? null,
      code: entry?.code ?? "DSH_HEALTH_DIAGNOSTIC",
      message: entry?.reason ?? entry?.message ?? String(entry),
    }))
  )
}

export function parseDshRuntimeHealth(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("DSH runtime health must be an exported health JSON object")
  }
  return value
}

export async function loadDshRuntimeHealth(filePath) {
  if (!filePath) throw new TypeError("A DSH runtime health JSON path is required")
  return parseDshRuntimeHealth(JSON.parse(await fs.promises.readFile(filePath, "utf8")))
}

export function createDshDoctorAdapter(options = {}) {
  const env = options.env ?? process.env
  const home = options.home ?? os.homedir()
  const cwd = options.cwd ?? process.cwd()
  const runtimeHealth = options.runtimeHealth ? parseDshRuntimeHealth(options.runtimeHealth) : null
  const dshHome = options.dshHome ?? env.DSH_HOME
  const profileDirectory =
    options.profileDirectory ??
    (dshHome && options.profile ? path.join(dshHome, "profiles", options.profile) : null)
  const configLocations =
    options.configLocations ??
    (profileDirectory
      ? [{ id: "dsh-active-profile", path: profileDirectory, kind: "directory" }]
      : [])
  const expectedSkills = options.expectedSkills ?? {
    skills: listSkillDefinitions({ host: "dsh" }),
  }
  const coreVersion = options.coreVersion ?? resolveCoreVersion()
  const mcpServers = options.mcpServers ?? resolveMcpServers({ env })
  const secrets = options.secrets ?? credentialSecrets(env)
  const usesResolvedMcp = options.mcpServers === undefined
  const resolvedMcpDeep = createStdioMcpDeepProbe({ servers: mcpServers, env, cwd })
  const resolvedMcpRoute = () => {
    const servers = sanitizeMcpServers(mcpServers, { secrets })
    const catalogValid = servers.every((server) => server.type !== "invalid")
    const source = usesResolvedMcp ? "resolved_defaults" : "injected_config"
    return {
      status: !catalogValid
        ? "fail"
        : servers.length === 0
          ? "unavailable"
          : usesResolvedMcp
            ? "not_checked"
            : "pass",
      evidence: {
        source,
        serverConfigurationSource: source,
        effectiveConfigKnown: !usesResolvedMcp,
        catalogValid,
        ...(servers.length === 0 ? { reason: "empty_mcp_catalog" } : {}),
        servers,
      },
      remediation: !catalogValid
        ? "Correct malformed MCP definitions before deep probing."
        : usesResolvedMcp
          ? "Supply an explicitly resolved effective MCP catalog; runtime health does not establish configuration provenance."
          : null,
    }
  }
  const interpreter =
    options.interpreter ??
    getVenvPython(
      options.baseVenvPath ?? path.join(home, ".venvs", "omagents"),
      options.platform ?? process.platform
    )
  const boardPath = profileDirectory
    ? path.join(profileDirectory, "omagents", "job-board.json")
    : undefined
  const defaultProbes = {
    hostVersion: options.hostVersion
      ? undefined
      : createCommandVersionProbe({
          command: options.hostCommand ?? "dsh",
          env,
          cwd,
          platform: options.platform ?? process.platform,
          execPath: options.execPath ?? process.execPath,
        }),
    registration: runtimeHealth
      ? () => healthCapabilitiesResult(runtimeHealth)
      : () => ({
          status: "not_checked",
          evidence: { reason: "runtime_health_or_native_probe_required" },
          remediation:
            "Supply exported runtime health JSON or inject the native registration probe.",
        }),
    skills: createSkillFileProbe({ expectedSkills, pathForSkill: (skill) => skill.path }),
    python: createPythonProbe({ interpreter, env, cwd }),
    board: runtimeHealth
      ? undefined
      : boardPath
        ? createFileBoardProbe({ filePath: boardPath })
        : () => ({
            status: "not_checked",
            evidence: { reason: "active_profile_or_runtime_health_required" },
            remediation: "Supply an explicit active profile directory or exported runtime health.",
          }),
    mcpRoute: resolvedMcpRoute,
    mcpDeep: usesResolvedMcp
      ? () => ({
          status: "not_checked",
          evidence: { reason: "effective_config_unknown", effectiveConfigKnown: false },
        })
      : resolvedMcpDeep,
  }
  const probes = { ...defaultProbes, ...(options.probes ?? {}) }
  if (runtimeHealth) {
    if (options.probes?.registration) {
      probes.registration = combineCapabilitiesProbe(options.probes.registration, runtimeHealth)
    }
    probes.skills = combineHealthProbe(probes.skills, runtimeHealth.skills)
    probes.python = combineHealthProbe(probes.python, runtimeHealth.python)
    probes.board = combineHealthProbe(probes.board, runtimeHealth.persistence)
    probes.mcpRoute = combineHealthProbe(probes.mcpRoute, runtimeHealth.mcp)
    if (probes.mcpDeep) probes.mcpDeep = combineHealthProbe(probes.mcpDeep, runtimeHealth.mcp)
  }
  return {
    host: "dsh",
    hostVersion: options.hostVersion ?? null,
    coreVersion,
    configLocations,
    expectedSkills,
    credentials: options.credentials ?? credentialSnapshot(env),
    secrets,
    mcpServers,
    mcpSource: usesResolvedMcp ? "resolved_defaults" : "injected_config",
    mcpEffectiveKnown: !usesResolvedMcp,
    probes,
    health: runtimeHealth ?? undefined,
    healthCheckIds: HEALTH_CHECK_IDS,
    diagnostics: [...runtimeDiagnostics(runtimeHealth), ...(options.diagnostics ?? [])],
    repair:
      options.repair ??
      (boardPath
        ? createBoardServiceRecoveryRepair({ boardPath, executable: "omagents-dsh-doctor" })
        : undefined),
  }
}

/** Native seam: pass runtimeHealth directly, or runtimeHealthPath for a CLI export. */
export async function runDshDoctor(options = {}) {
  const runtimeHealth =
    options.runtimeHealth ??
    (options.runtimeHealthPath ? await loadDshRuntimeHealth(options.runtimeHealthPath) : undefined)
  return runDoctor(createDshDoctorAdapter({ ...options, runtimeHealth }), options)
}

export async function runDshDoctorCli({ argv = process.argv.slice(2), ...io } = {}) {
  const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  return runDoctorCli({
    argv,
    packageVersion: manifest.version,
    executable: "omagents-dsh-doctor",
    allowRuntimeHealth: true,
    createAdapter: async (cliOptions) =>
      createDshDoctorAdapter({
        runtimeHealth: cliOptions.runtimeHealthPath
          ? await loadDshRuntimeHealth(cliOptions.runtimeHealthPath)
          : undefined,
      }),
    ...io,
  })
}

if (isDirectExecution(import.meta.url)) {
  const exitCode = await runDshDoctorCli()
  process.exitCode = exitCode
}
