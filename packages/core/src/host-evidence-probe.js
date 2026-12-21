import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { runBoundedProcess } from "./doctor/process.js"
import { evaluateEvidence } from "./evidence.js"

export const HOST_EVIDENCE_PROBE_SCHEMA_VERSION = 1

const CHANNEL_REQUIREMENTS = Object.freeze({
  connectionIsolation: "lsp:connection-attestation",
  sessionBinding: "lsp:session-binding",
  workspaceRoot: "lsp:workspace-root",
  sessionRole: "lsp:session-role",
  trust: "trust:trusted",
  mutationGrant: "lsp:mutation-grant",
  recoveryGrant: "lsp:recovery-grant",
  researchPreStartBarrier: "hook:research.pre-start-barrier",
})

const DSH_BINDING = Object.freeze([
  CHANNEL_REQUIREMENTS.sessionBinding,
  CHANNEL_REQUIREMENTS.workspaceRoot,
  CHANNEL_REQUIREMENTS.sessionRole,
])

const HOST_REQUIREMENTS = Object.freeze({
  codex: Object.freeze({
    lspBinding: Object.freeze([CHANNEL_REQUIREMENTS.connectionIsolation, ...DSH_BINDING]),
  }),
  dsh: Object.freeze({ lspBinding: DSH_BINDING }),
})

function evaluation(requirements, evidence) {
  return evaluateEvidence({ allOf: requirements }, evidence)
}

/** Evaluate host-observed evidence without promoting missing or malformed values. */
export function evaluateHostEvidence(host, evidence = {}) {
  const requirements = HOST_REQUIREMENTS[host]
  if (!requirements) throw new TypeError(`Unsupported host evidence probe: ${host}`)

  const channels = {}
  for (const [channel, descriptor] of Object.entries(CHANNEL_REQUIREMENTS)) {
    const result = evaluation([descriptor], evidence)
    channels[channel] = Object.freeze({
      requirement: descriptor,
      status: result.status,
      proven: result.status === "supported",
      evaluation: result,
    })
  }

  return Object.freeze({
    host,
    channels: Object.freeze(channels),
    evaluations: Object.freeze({
      lspBinding: evaluation(requirements.lspBinding, evidence),
      secureMutation: evaluation(
        [
          ...requirements.lspBinding,
          CHANNEL_REQUIREMENTS.trust,
          CHANNEL_REQUIREMENTS.mutationGrant,
          "os:secure-mutation",
        ],
        evidence
      ),
      researchDispatch: evaluation(
        [...DSH_BINDING, CHANNEL_REQUIREMENTS.researchPreStartBarrier],
        evidence
      ),
    }),
  })
}

function defaultPackageResolver(cwd) {
  const require = createRequire(path.join(cwd, "host-evidence-probe.cjs"))
  return (request) => require.resolve(request)
}

function versionFromText(text) {
  if (typeof text !== "string") return undefined
  return text.match(/\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/)?.[0]
}

function packageVersion(manifestPath, expectedName, fileSystem) {
  const manifest = JSON.parse(fileSystem.readFileSync(manifestPath, "utf8"))
  if (manifest?.name !== expectedName) throw new Error("unexpected host package")
  const version = versionFromText(manifest?.version)
  if (!version || manifest.version !== version) throw new Error("invalid host package version")
  return version
}

function findExecutableOnPath(
  command,
  env = process.env,
  platform = process.platform,
  fileSystem = fs
) {
  const pathValue = env.PATH ?? env.Path ?? env.path ?? ""
  const directories = pathValue.split(path.delimiter).filter(Boolean)
  const extensions =
    platform === "win32"
      ? [...(env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean), ""]
      : [""]
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = path.join(directory, `${command}${extension.toLowerCase()}`)
      try {
        if (!fileSystem.statSync(candidate).isFile()) continue
        if (platform !== "win32") fileSystem.accessSync(candidate, fs.constants.X_OK)
        return candidate
      } catch {
        // Try the next executable candidate without turning absence into proof.
      }
    }
  }
  return undefined
}

function resolveCodexPackage(resolve, findExecutable, fileSystem) {
  try {
    return resolve("@openai/codex/package.json")
  } catch (resolutionError) {
    const executable = findExecutable()
    if (!executable) throw resolutionError
    const realExecutable = fileSystem.realpathSync(executable)
    const root = path.resolve(path.dirname(realExecutable), "..")
    const manifestPath = path.join(root, "package.json")
    const manifest = JSON.parse(fileSystem.readFileSync(manifestPath, "utf8"))
    if (
      manifest?.name !== "@openai/codex" ||
      typeof manifest.bin?.codex !== "string" ||
      path.resolve(root, manifest.bin.codex) !== realExecutable
    ) {
      throw resolutionError
    }
    return manifestPath
  }
}

async function codexCommand(runProcess, args, options) {
  try {
    const result = await runProcess("codex", args, options)
    return { ok: result.code === 0, result }
  } catch (error) {
    return { ok: false, error }
  }
}

/**
 * Inspect Codex's bounded CLI and schema surfaces. Configuration and environment
 * values are deliberately not evidence: only a separately verified host channel
 * may add concrete evidence to this report.
 */
export async function probeCodexHost({
  runProcess = runBoundedProcess,
  resolvePackage,
  findExecutable = () => findExecutableOnPath("codex", env, process.platform, fileSystem),
  fileSystem = fs,
  env = process.env,
  cwd = process.cwd(),
  timeoutMs = 5000,
} = {}) {
  const resolve = resolvePackage ?? defaultPackageResolver(cwd)
  let inspectedPackageVersion
  let packageInterface
  try {
    inspectedPackageVersion = packageVersion(
      resolveCodexPackage(resolve, findExecutable, fileSystem),
      "@openai/codex",
      fileSystem
    )
    packageInterface = { status: "available", reason: null }
  } catch {
    packageInterface = { status: "unavailable", reason: "package-unavailable" }
  }

  const commandOptions = {
    timeoutMs,
    env,
    cwd,
    maxOutputBytes: 2 * 1024 * 1024,
  }
  const versionResult = await codexCommand(runProcess, ["--version"], commandOptions)
  const cliVersion = versionResult.ok ? versionFromText(versionResult.result.stdout) : undefined
  const cli = cliVersion
    ? { status: "available", reason: null }
    : {
        status: "unavailable",
        reason: versionResult.error?.code === "ENOENT" ? "missing-cli" : "cli-version-failed",
      }

  let configSchema = { status: "unknown", reason: "cli-unavailable" }
  if (cliVersion) {
    const help = await codexCommand(runProcess, ["--help"], commandOptions)
    if (!help.ok) {
      configSchema = { status: "unknown", reason: "cli-help-failed" }
    } else if (!/\bdebug\b/.test(help.result.stdout ?? "")) {
      configSchema = { status: "unknown", reason: "config-schema-not-advertised" }
    } else {
      const debugHelp = await codexCommand(runProcess, ["debug", "--help"], commandOptions)
      if (!debugHelp.ok) {
        configSchema = { status: "unknown", reason: "config-schema-unverifiable" }
      } else if (!/\bconfig-schema\b/.test(debugHelp.result.stdout ?? "")) {
        configSchema = { status: "unknown", reason: "config-schema-not-advertised" }
      } else {
        const schemaResult = await codexCommand(
          runProcess,
          ["debug", "config-schema"],
          commandOptions
        )
        if (!schemaResult.ok) {
          configSchema = { status: "unknown", reason: "config-schema-failed" }
        } else {
          try {
            const schema = JSON.parse(schemaResult.result.stdout)
            configSchema =
              schema !== null && typeof schema === "object" && !Array.isArray(schema)
                ? { status: "available", reason: null }
                : { status: "unknown", reason: "config-schema-invalid" }
          } catch {
            configSchema = { status: "unknown", reason: "config-schema-invalid" }
          }
        }
      }
    }
  }

  return Object.freeze({
    ...evaluateHostEvidence("codex", {}),
    version: cliVersion ?? inspectedPackageVersion ?? null,
    interfaces: Object.freeze({
      cli: Object.freeze(cli),
      package: Object.freeze(packageInterface),
      configSchema: Object.freeze(configSchema),
    }),
  })
}

async function dshCommand(runProcess, command, args, options) {
  try {
    const result = await runProcess(command, args, options)
    return { ok: result.code === 0, result }
  } catch (error) {
    return { ok: false, error }
  }
}

function readDshPackage(resolve, fileSystem) {
  const manifestPath = resolve("@deepseek-ai/dsh/package.json")
  const manifest = JSON.parse(fileSystem.readFileSync(manifestPath, "utf8"))
  if (manifest?.name !== "@deepseek-ai/dsh") throw new Error("unexpected DSH package")
  const version = versionFromText(manifest.version)
  if (!version || manifest.version !== version) throw new Error("invalid DSH package version")
  const root = path.dirname(manifestPath)
  const bin = typeof manifest.bin?.dsh === "string" ? manifest.bin.dsh : undefined
  const binPath = bin === undefined ? undefined : path.resolve(root, bin)
  if (binPath && !binPath.startsWith(`${root}${path.sep}`)) {
    throw new Error("invalid DSH package entry")
  }
  return { version, binPath }
}

const DSH_API_SOURCES = Object.freeze({
  agentTypes: Object.freeze([
    "@deepseek-ai/dsh-agent/package.json",
    "@deepseek-ai/dsh-agent",
    "lib/types/types.d.ts",
  ]),
  agentRuntime: Object.freeze([
    "@deepseek-ai/dsh-agent/package.json",
    "@deepseek-ai/dsh-agent",
    "lib/types/runtime-types.d.ts",
  ]),
  sessionTypes: Object.freeze([
    "@deepseek-ai/dsh-session/package.json",
    "@deepseek-ai/dsh-session",
    "lib/types/types.d.ts",
  ]),
  sessionInterface: Object.freeze([
    "@deepseek-ai/dsh-session/package.json",
    "@deepseek-ai/dsh-session",
    "lib/types/session.d.ts",
  ]),
  toolContracts: Object.freeze([
    "@deepseek-ai/dsh-tools/package.json",
    "@deepseek-ai/dsh-tools",
    "lib/types/contracts.d.ts",
  ]),
})

function inspectDshApi(resolve, expectedVersion, fileSystem) {
  const declarations = {}
  try {
    for (const [id, [request, expectedName, relativePath]] of Object.entries(DSH_API_SOURCES)) {
      const manifestPath = resolve(request)
      const manifest = JSON.parse(fileSystem.readFileSync(manifestPath, "utf8"))
      if (manifest?.name !== expectedName || manifest?.version !== expectedVersion) {
        return { evidence: {}, reason: "host-api-version-mismatch" }
      }
      declarations[id] = fileSystem.readFileSync(
        path.join(path.dirname(manifestPath), relativePath),
        "utf8"
      )
    }
  } catch {
    return { evidence: {}, reason: "host-api-unavailable" }
  }

  const sessionBinding =
    /readonly id:\s*SessionId/.test(declarations.agentTypes) &&
    /readonly session:\s*Session/.test(declarations.agentRuntime) &&
    /readonly agent\?:\s*Agent/.test(declarations.toolContracts)
  const workspaceRoot =
    /readonly header:\s*SessionHeader/.test(declarations.sessionInterface) &&
    /Canonical absolute working directory[\s\S]*?readonly cwd\?:\s*string/.test(
      declarations.sessionTypes
    )
  const sessionRole =
    /readonly origin\?:\s*SessionOrigin/.test(declarations.sessionTypes) &&
    /type SessionOrigin\s*=\s*'subagent'\s*\|/.test(declarations.sessionTypes)
  return {
    evidence: {
      lsp: {
        ...(sessionBinding ? { "session-binding": true } : {}),
        ...(workspaceRoot ? { "workspace-root": true } : {}),
        ...(sessionRole ? { "session-role": true } : {}),
      },
    },
    reason: sessionBinding && workspaceRoot && sessionRole ? null : "host-api-incomplete",
  }
}

async function inspectDshEntryPoint(resolve, importEntryPoint) {
  try {
    const entry = await importEntryPoint(
      pathToFileURL(resolve("@deepseek-ai/dsh/profile-boot")).href
    )
    return typeof entry?.prepareProfile === "function" && typeof entry?.runProfile === "function"
      ? { status: "available", reason: null }
      : { status: "unknown", reason: "host-entry-point-incomplete" }
  } catch {
    return { status: "unknown", reason: "host-entry-point-unavailable" }
  }
}

async function inspectDshSchema({
  selected,
  help,
  runProcess,
  commandOptions,
  env,
  schemaHome,
  fileSystem,
}) {
  if (!help.ok) return { status: "unknown", reason: "cli-help-failed" }
  if (!/--dump-config-schema\b/.test(help.result.stdout ?? "")) {
    return { status: "unknown", reason: "config-schema-not-advertised" }
  }

  const ownsHome = schemaHome === undefined
  let isolatedHome = schemaHome
  try {
    isolatedHome ??= fileSystem.mkdtempSync(path.join(os.tmpdir(), "omagents-dsh-schema-"))
    const result = await dshCommand(
      runProcess,
      selected.command,
      [...selected.args, "--profile", "web", "--dump-config-schema"],
      {
        ...commandOptions,
        env: { ...env, DSH_HOME: isolatedHome },
      }
    )
    if (!result.ok) return { status: "unknown", reason: "config-schema-failed" }
    try {
      const schema = JSON.parse(result.result.stdout)
      return schema?.["x-cordis"]?.complete === true
        ? { status: "available", reason: null }
        : { status: "unknown", reason: "config-schema-incomplete" }
    } catch {
      return { status: "unknown", reason: "config-schema-invalid" }
    }
  } catch {
    return { status: "unknown", reason: "config-schema-unverifiable" }
  } finally {
    if (ownsHome && isolatedHome) {
      try {
        fileSystem.rmSync(isolatedHome, { recursive: true, force: true })
      } catch {
        // Cleanup failures never add host evidence or expose local paths.
      }
    }
  }
}

/** Inspect the real DSH package, declarations, entry point, CLI, and schema. */
export async function probeDshHost({
  runProcess = runBoundedProcess,
  resolvePackage,
  importEntryPoint = (specifier) => import(specifier),
  fileSystem = fs,
  env = process.env,
  cwd = process.cwd(),
  timeoutMs = 5000,
  schemaHome,
} = {}) {
  const resolve = resolvePackage ?? defaultPackageResolver(cwd)
  let inspectedPackage
  let packageInterface
  try {
    inspectedPackage = readDshPackage(resolve, fileSystem)
    packageInterface = { status: "available", reason: null }
  } catch {
    packageInterface = { status: "unavailable", reason: "package-unavailable" }
  }

  const commandOptions = {
    timeoutMs,
    env,
    cwd,
    maxOutputBytes: 4 * 1024 * 1024,
  }
  let selected = { command: "dsh", args: [] }
  let versionResult = await dshCommand(runProcess, selected.command, ["--version"], commandOptions)
  let cliVersion = versionResult.ok ? versionFromText(versionResult.result.stdout) : undefined
  let source = "path"
  let globalError = versionResult.error
  if (!cliVersion && inspectedPackage?.binPath) {
    const packageSelection = {
      command: process.execPath,
      args: [inspectedPackage.binPath],
    }
    const packageResult = await dshCommand(
      runProcess,
      packageSelection.command,
      [...packageSelection.args, "--version"],
      commandOptions
    )
    const packageVersion = packageResult.ok
      ? versionFromText(packageResult.result.stdout)
      : undefined
    if (packageVersion) {
      selected = packageSelection
      versionResult = packageResult
      cliVersion = packageVersion
      source = "package-entry"
    } else {
      globalError = packageResult.error ?? globalError
    }
  }
  const cli = cliVersion
    ? { status: "available", reason: null, source }
    : {
        status: "unavailable",
        reason: globalError?.code === "ENOENT" ? "missing-cli" : "cli-version-failed",
      }

  let hostApi = { status: "unknown", reason: "package-unavailable" }
  let entryPoint = { status: "unknown", reason: "package-unavailable" }
  let evidence = {}
  if (inspectedPackage) {
    if (cliVersion && cliVersion !== inspectedPackage.version) {
      hostApi = { status: "unknown", reason: "host-api-version-mismatch" }
      entryPoint = { status: "unknown", reason: "host-api-version-mismatch" }
    } else {
      const api = inspectDshApi(resolve, inspectedPackage.version, fileSystem)
      evidence = api.evidence
      hostApi = {
        status: api.reason === null ? "available" : "unknown",
        reason: api.reason,
      }
      entryPoint = await inspectDshEntryPoint(resolve, importEntryPoint)
    }
  }

  let configSchema = { status: "unknown", reason: "cli-unavailable" }
  if (cliVersion) {
    const help = await dshCommand(
      runProcess,
      selected.command,
      [...selected.args, "--help"],
      commandOptions
    )
    configSchema = await inspectDshSchema({
      selected,
      help,
      runProcess,
      commandOptions,
      env,
      schemaHome,
      fileSystem,
    })
  }

  return Object.freeze({
    ...evaluateHostEvidence("dsh", evidence),
    version: cliVersion ?? inspectedPackage?.version ?? null,
    interfaces: Object.freeze({
      cli: Object.freeze(cli),
      package: Object.freeze(packageInterface),
      hostApi: Object.freeze(hostApi),
      entryPoint: Object.freeze(entryPoint),
      configSchema: Object.freeze(configSchema),
    }),
  })
}

function failedHostProbe(host) {
  return {
    ...evaluateHostEvidence(host, {}),
    version: null,
    interfaces: { probe: { status: "unknown", reason: "host-probe-failed" } },
  }
}

async function settleHostProbe(host, probe, options) {
  try {
    const report = await probe(options)
    if (report?.host !== host || !report.channels || !report.evaluations) {
      return failedHostProbe(host)
    }
    return report
  } catch {
    return failedHostProbe(host)
  }
}

/** Probe both hosts independently; one unavailable host never hides the other. */
export async function probeHostEvidence({ probes = {}, codex, dsh } = {}) {
  const [codexReport, dshReport] = await Promise.all([
    settleHostProbe("codex", probes.codex ?? probeCodexHost, codex),
    settleHostProbe("dsh", probes.dsh ?? probeDshHost, dsh),
  ])
  return Object.freeze({
    schemaVersion: HOST_EVIDENCE_PROBE_SCHEMA_VERSION,
    hosts: Object.freeze({ codex: codexReport, dsh: dshReport }),
  })
}
