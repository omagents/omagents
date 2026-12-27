#!/usr/bin/env node
/** Standalone Pi diagnostics; never loads the Pi extension or spawns a child session. */
import fs from "node:fs"
import os from "node:os"

import {
  getVenvPython,
  platformPath,
  listSkillDefinitions,
  parseSkillFrontmatter,
  resolveMcpServers,
} from "@omagents/core"
import {
  createCommandVersionProbe,
  createFileBoardProbe,
  createPythonProbe,
  createSkillFileProbe,
  createStdioMcpDeepProbe,
  credentialSecrets,
  expectedSkillList,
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
const PACKAGE = "@omagents/omagents-pi"

const HEALTH_CHECK_IDS = Object.freeze({
  host: "registration",
  persistence: "board",
  skills: "skills",
  mcp: "mcp.route",
  python: "python",
  lsp: "registration",
  process: "registration",
  research: "registration",
  "child-environment": "registration",
  "file-history": "registration",
})

function runtimeDiagnostics(runtimeHealth) {
  if (!runtimeHealth || typeof runtimeHealth !== "object" || Array.isArray(runtimeHealth)) {
    return []
  }
  return Object.entries(runtimeHealth).flatMap(([capability, record]) =>
    (Array.isArray(record?.diagnostics) ? record.diagnostics : []).map((entry) => ({
      checkId: HEALTH_CHECK_IDS[capability] ?? null,
      code: entry?.code ?? "PI_HEALTH_DIAGNOSTIC",
      message: entry?.reason ?? entry?.message ?? String(entry),
      remediation: entry?.remediation,
    }))
  )
}

function exactPackageSource(value) {
  if (typeof value !== "string" || !value.startsWith("npm:")) return false
  const spec = value.slice(4)
  if (spec === PACKAGE) return true
  if (!spec.startsWith(`${PACKAGE}@`)) return false
  const version = spec.slice(PACKAGE.length + 1)
  return Boolean(version) && !/[/\\?@:\s#]/.test(version)
}

function activePackageEntry(entry) {
  if (typeof entry === "string") return exactPackageSource(entry)
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false
  if (!exactPackageSource(entry.source) || entry.autoload === false) return false
  // Resource globs and autoload deltas require Pi's package resolver. Without it,
  // only an omitted extension filter proves that the OmAgents extension is active.
  return entry.extensions === undefined
}

function containsActivePackage(settings) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return false
  const packages = Array.isArray(settings.packages) ? settings.packages : []
  const packageMatch = packages.some(activePackageEntry)
  // Pi auto-migrates exact npm:/git: entries from legacy extensions to packages.
  const legacyMatch =
    Array.isArray(settings.extensions) && settings.extensions.some(exactPackageSource)
  return packageMatch || legacyMatch
}

function readPiRegistration(settingsPath) {
  const state = { settingsPath, readable: false, registered: false, errorCode: null }
  try {
    state.registered = containsActivePackage(readJsonOrJsonc(settingsPath))
    state.readable = true
  } catch (error) {
    state.errorCode = error.code ?? "PI_SETTINGS_INVALID"
  }
  return state
}

function createSubagentSessionProbe({ configDir }) {
  return () => {
    const directory = path.join(configDir, "omagents", "subagent-sessions")
    try {
      const entries = fs.readdirSync(directory, { withFileTypes: true })
      let count = 0
      let bytes = 0
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue
        const stat = fs.statSync(path.join(directory, entry.name))
        count += 1
        bytes += stat.size
      }
      return {
        status: "pass",
        evidence: { directoryConfigured: true, count, bytes, readable: true },
        remediation: null,
      }
    } catch (error) {
      if (error?.code === "ENOENT") {
        return {
          status: "pass",
          evidence: { directoryConfigured: true, count: 0, bytes: 0, readable: true },
          remediation: null,
        }
      }
      return {
        status: "degraded",
        evidence: {
          directoryConfigured: true,
          count: 0,
          bytes: 0,
          readable: false,
          errorCode: error?.code ?? "PI_SUBAGENT_SESSIONS_UNREADABLE",
        },
        remediation:
          "Check the private subagent-session directory permissions; no session content was read.",
      }
    }
  }
}

function createRegistrationProbe(state) {
  return () => ({
    status: state.registered ? "pass" : "fail",
    evidence: {
      settingsPath: state.settingsPath,
      readable: state.readable,
      registered: state.registered,
      errorCode: state.errorCode,
    },
    remediation: state.registered
      ? null
      : "Install the package through the existing Pi installer so Pi can update its native settings.",
  })
}

function declaredSkillName(filePath) {
  try {
    const { frontmatter } = parseSkillFrontmatter(fs.readFileSync(filePath, "utf8"))
    const name = typeof frontmatter.name === "string" ? frontmatter.name.trim() : ""
    const description =
      typeof frontmatter.description === "string" ? frontmatter.description.trim() : ""
    if (!name || !description || name.length > 64 || description.length > 1024) return null
    return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) ? name : null
  } catch {
    return null
  }
}

function collectSkillNames(root, names, visited, source) {
  try {
    if (!fs.statSync(root).isDirectory()) return
  } catch {
    return
  }
  const stack = [{ directory: root, topLevel: true }]
  while (stack.length) {
    const { directory, topLevel } = stack.pop()
    let real
    try {
      real = fs.realpathSync(directory)
    } catch {
      continue
    }
    if (visited.has(real)) continue
    visited.add(real)
    let entries
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue
      const fullPath = path.join(directory, entry.name)
      let stats
      try {
        stats = fs.statSync(fullPath)
      } catch {
        continue
      }
      if (stats.isDirectory()) {
        stack.push({ directory: fullPath, topLevel: false })
        continue
      }
      if (!stats.isFile()) continue
      if (entry.name !== "SKILL.md" && !(topLevel && entry.name.endsWith(".md"))) continue
      const name = declaredSkillName(fullPath)
      if (name) {
        if (!names.has(name)) names.set(name, new Set())
        names.get(name).add(source)
      }
    }
  }
}

function projectSkillRoots(cwd) {
  const roots = [path.join(cwd, ".pi", "skills")]
  let current = path.resolve(cwd)
  while (true) {
    roots.push(path.join(current, ".agents", "skills"))
    if (fs.existsSync(path.join(current, ".git"))) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return roots
}

function createPiInstalledSkillProbe({
  expectedSkills,
  skillCache,
  configDir,
  home,
  cwd,
  isProjectTrusted,
}) {
  const expected = expectedSkillList(expectedSkills)
  const cachedProbe = createSkillFileProbe({
    expectedSkills: expected,
    pathForSkill: (skill) => path.join(skillCache, skill.id, "SKILL.md"),
  })
  return () => {
    const cached = cachedProbe().skills
    const names = new Map()
    const visited = new Set()
    const roots = [
      { directory: path.join(configDir, "skills"), source: "config-skills" },
      { directory: path.join(home, ".agents", "skills"), source: "user-agents" },
    ]
    if (isProjectTrusted === true) {
      const [projectPi, ...projectAgents] = projectSkillRoots(cwd)
      roots.push(
        { directory: projectPi, source: "project-pi" },
        ...projectAgents.map((directory) => ({ directory, source: "project-agents" }))
      )
    }
    for (const { directory, source } of roots) {
      collectSkillNames(directory, names, visited, source)
    }
    const overriddenIds = expected
      .filter((skill) => names.has(skill.id) || names.has(skill.name))
      .map((skill) => skill.id)
      .sort()
    const shadowedSkills = expected
      .flatMap((skill) => {
        const sources = new Set([...(names.get(skill.id) ?? []), ...(names.get(skill.name) ?? [])])
        return [...sources].map((source) => ({ id: skill.id, source }))
      })
      .sort(
        (left, right) => left.id.localeCompare(right.id) || left.source.localeCompare(right.source)
      )
    if (typeof isProjectTrusted !== "boolean") {
      return {
        status: "not_checked",
        evidence: {
          reason: "project_trust_unknown",
          expectedCount: expected.length,
          cachedCount: cached.length,
          overriddenIds,
          shadowedSkills,
        },
        remediation: "Determine Pi project trust before assessing trusted-project skill overrides.",
      }
    }
    return {
      status: shadowedSkills.length > 0 ? "warn" : "pass",
      skills: [...new Set([...cached, ...overriddenIds])].sort(),
      evidence: { cachedCount: cached.length, overriddenIds, shadowedSkills },
      remediation:
        shadowedSkills.length > 0
          ? "Higher-priority skill definitions shadow the listed bundled skills, so each Core copy is inactive. Compare the active and bundled definitions before making changes; diagnosis never modifies skill files."
          : null,
    }
  }
}

function piMcpDefinition(definition, source, { allowOverride = false } = {}) {
  return normalizeMcpServerDefinition(definition, {
    source,
    allowOverride,
    allowStringCommand: true,
  })
}

function readPiMcpConfig(filePath, source) {
  try {
    if (!fs.statSync(filePath).isFile()) return { servers: {}, errors: [] }
    const parsed = readJsonOrJsonc(filePath)
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      (parsed.mcpServers !== undefined &&
        (!parsed.mcpServers ||
          typeof parsed.mcpServers !== "object" ||
          Array.isArray(parsed.mcpServers)))
    ) {
      return { servers: {}, errors: [{ path: filePath, errorCode: "INVALID_MCP_CONFIG" }] }
    }
    const servers = {}
    const errors = []
    for (const [name, definition] of Object.entries(parsed.mcpServers ?? {})) {
      try {
        const overrideOnly =
          source === "project_config" &&
          definition &&
          typeof definition === "object" &&
          !definition.command &&
          !definition.url
        servers[name] = overrideOnly
          ? { override: piMcpDefinition(definition, source, { allowOverride: true }), source }
          : piMcpDefinition(definition, source)
      } catch {
        errors.push({ path: filePath, server: name, errorCode: "INVALID_MCP_SERVER" })
      }
    }
    return { servers, errors }
  } catch (error) {
    return {
      servers: {},
      errors:
        error.code === "ENOENT"
          ? []
          : [{ path: filePath, errorCode: error.code ?? "INVALID_MCP_CONFIG" }],
    }
  }
}

function createPiMcpProbe({
  defaults,
  configDir,
  cwd,
  isProjectTrusted,
  secrets,
  registrationState,
  source = "resolved_defaults",
}) {
  if (!registrationState.registered) {
    const probe = () => ({
      status: "not_checked",
      evidence: {
        source,
        effectiveConfigKnown: false,
        catalogValid: true,
        resolvedDefaults: true,
        reason: registrationState.errorCode ? "invalid_pi_settings" : "omagents_package_not_active",
        servers: sanitizeMcpServers(defaults, { secrets }),
      },
      remediation:
        "Enable the exact OmAgents package and its extension before assessing effective MCP health.",
    })
    probe.servers = defaults
    return probe
  }

  const globalConfig = readPiMcpConfig(path.join(configDir, "mcp.json"), "user_config")
  const projectConfig =
    isProjectTrusted === true
      ? readPiMcpConfig(path.join(cwd, ".pi", "mcp.json"), "project_config")
      : { servers: {}, errors: [] }
  const errors = [...globalConfig.errors, ...projectConfig.errors]
  const effectiveConfigKnown = typeof isProjectTrusted === "boolean" && errors.length === 0
  const effective = Object.fromEntries(
    Object.entries(defaults).map(([name, definition]) => [
      name,
      { ...definition, source: "resolved_default" },
    ])
  )
  for (const config of [globalConfig, projectConfig]) {
    for (const [name, definition] of Object.entries(config.servers)) {
      if (definition.override) {
        const base = effective[name]
        if (!base) {
          errors.push({ server: name, errorCode: "MCP_OVERRIDE_WITHOUT_BASE" })
          continue
        }
        try {
          effective[name] = mergeMcpServerOverride(base, definition.override, {
            source: definition.source,
          })
        } catch {
          errors.push({ server: name, errorCode: "INVALID_MCP_SERVER" })
        }
      } else effective[name] = definition
    }
  }
  const known = effectiveConfigKnown && errors.length === 0
  const servers = known ? effective : defaults
  const probe = () => {
    const sanitized = sanitizeMcpServers(servers, { secrets })
    const malformedDefinition = errors.some(
      (error) =>
        error.errorCode === "INVALID_MCP_SERVER" || error.errorCode === "MCP_OVERRIDE_WITHOUT_BASE"
    )
    return {
      status: malformedDefinition
        ? "fail"
        : sanitized.length === 0
          ? "unavailable"
          : known
            ? "pass"
            : "not_checked",
      evidence: {
        source: known ? "host_effective_config" : "resolved_defaults",
        effectiveConfigKnown: known,
        catalogValid: errors.length === 0,
        resolvedDefaults: !known,
        ...(typeof isProjectTrusted !== "boolean" ? { reason: "project_trust_unknown" } : {}),
        ...(errors.length ? { errors } : {}),
        servers: sanitized,
      },
      remediation: malformedDefinition
        ? "Correct malformed Pi MCP definitions before effective configuration or deep probing."
        : known
          ? null
          : "Determine Pi project trust and read every MCP override before assessing effective health.",
    }
  }
  probe.servers = servers
  return probe
}

export function createPiDoctorAdapter(options = {}) {
  const env = options.env ?? process.env
  const home = options.home ?? os.homedir()
  const cwd = options.cwd ?? process.cwd()
  const configDir = options.configDir ?? env.PI_CODING_AGENT_DIR ?? path.join(home, ".pi", "agent")
  const settingsPath = options.settingsPath ?? path.join(configDir, "settings.json")
  const registrationState = readPiRegistration(settingsPath)
  const coreVersion = options.coreVersion ?? resolveCoreVersion()
  const skillCache = path.join(configDir, "omagents", "skills", coreVersion)
  const configLocations = options.configLocations ?? [
    { id: "pi-settings", path: settingsPath, kind: "json" },
    { id: "pi-skill-cache", path: skillCache, kind: "directory" },
  ]
  const expectedSkills = options.expectedSkills ?? {
    skills: listSkillDefinitions({ host: "pi" }),
  }
  const mcpServers = options.mcpServers ?? resolveMcpServers({ env })
  const secrets = options.secrets ?? credentialSecrets(env)
  const usesResolvedMcp = options.mcpServers === undefined
  const resolvedMcpRoute =
    usesResolvedMcp || !registrationState.registered
      ? createPiMcpProbe({
          defaults: mcpServers,
          configDir,
          cwd,
          isProjectTrusted: options.isProjectTrusted,
          secrets,
          registrationState,
          source: usesResolvedMcp ? "resolved_defaults" : "injected_config",
        })
      : null
  const resolvedMcpDeep = createStdioMcpDeepProbe({ servers: mcpServers, env, cwd })
  const interpreter =
    options.interpreter ??
    getVenvPython(
      options.baseVenvPath ?? path.join(home, ".venvs", "omagents"),
      options.platform ?? process.platform
    )
  const boardPath = options.boardPath ?? path.join(configDir, "omagents", "job-board.json")
  const defaultProbes = {
    hostVersion: options.hostVersion
      ? undefined
      : createCommandVersionProbe({
          command: options.hostCommand ?? "pi",
          env,
          cwd,
          platform: options.platform ?? process.platform,
          execPath: options.execPath ?? process.execPath,
        }),
    registration: createRegistrationProbe(registrationState),
    subagentSessions: createSubagentSessionProbe({ configDir }),
    skills: createPiInstalledSkillProbe({
      expectedSkills,
      skillCache,
      configDir,
      home,
      cwd,
      isProjectTrusted: options.isProjectTrusted,
    }),
    python: createPythonProbe({ interpreter, env, cwd }),
    board: createFileBoardProbe({
      filePath: boardPath,
      lockPath: options.lockPath ?? path.join(configDir, "omagents", "job-board.lock"),
      hostname: options.hostname,
      processAlive: options.processAlive,
    }),
    mcpDeep: resolvedMcpRoute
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
    host: "pi",
    hostVersion: options.hostVersion ?? null,
    coreVersion,
    configLocations,
    expectedSkills,
    credentials: options.credentials ?? credentialSnapshot(env),
    secrets,
    mcpServers,
    mcpSource: usesResolvedMcp ? "resolved_defaults" : "injected_config",
    mcpEffectiveKnown: !usesResolvedMcp && registrationState.registered,
    probes: { ...defaultProbes, ...(options.probes ?? {}) },
    health: options.runtimeHealth,
    healthCheckIds: HEALTH_CHECK_IDS,
    diagnostics: [...runtimeDiagnostics(options.runtimeHealth), ...(options.diagnostics ?? [])],
    repair: options.repair,
  }
}

async function runPiDoctor(options = {}) {
  return runDoctor(createPiDoctorAdapter(options), options)
}

async function runPiDoctorCli({ argv = process.argv.slice(2), ...io } = {}) {
  const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  return runDoctorCli({
    argv,
    packageVersion: manifest.version,
    executable: "omagents-pi-doctor",
    createAdapter: () => createPiDoctorAdapter(),
    ...io,
  })
}

if (isDirectExecution(import.meta.url)) {
  const exitCode = await runPiDoctorCli()
  process.exitCode = exitCode
}
