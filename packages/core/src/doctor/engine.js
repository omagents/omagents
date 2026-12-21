import { validateMcpCatalog } from "./catalog.js"
import { expectedSkillList, inspectConfigLocations, installedSkillIds } from "./files.js"
import { sanitizeMcpServers } from "./mcp.js"
import { cancellationError, timeoutError } from "./process.js"
import { redact } from "./redaction.js"
import { resolveDoctorHealth } from "../health.js"

export const DOCTOR_SCHEMA_VERSION = 1
export const DOCTOR_STATUSES = Object.freeze(["pass", "warn", "fail", "unavailable", "not_checked"])

const CHECK_ORDER = [
  "versions",
  "configuration",
  "registration",
  "skills",
  "credentials",
  "python",
  "board",
  "mcp.route",
  "mcp.deep",
  "online",
  "subagents",
]

function diagnostic(checkId, code, message) {
  return { checkId, code, message }
}

function skipped(id, reason, remediation = null) {
  return {
    check: { id, status: "not_checked", evidence: { reason }, remediation },
    diagnostics: [],
  }
}

export function validateDoctorNativeResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return "malformed_native_result"
  }
  if (!DOCTOR_STATUSES.includes(result.status)) return "malformed_native_status"
  if (
    result.evidence !== undefined &&
    (!result.evidence || typeof result.evidence !== "object" || Array.isArray(result.evidence))
  ) {
    return "malformed_native_evidence"
  }
  if (result.diagnostics !== undefined && !Array.isArray(result.diagnostics)) {
    return "malformed_native_diagnostics"
  }
  return null
}

function normalizeNativeResult(id, result, fallbackRemediation) {
  const problem = validateDoctorNativeResult(result)
  if (problem) {
    return {
      check: {
        id,
        status: "fail",
        evidence: {
          reason: problem,
          ...(result !== undefined && (result === null || typeof result !== "object")
            ? { value: result }
            : {}),
        },
        remediation: fallbackRemediation,
      },
      diagnostics: [],
    }
  }
  return {
    check: {
      id,
      status: result.status,
      evidence: result.evidence ?? {},
      remediation: result.remediation === undefined ? fallbackRemediation : result.remediation,
    },
    diagnostics: (result.diagnostics ?? []).map((entry) => ({
      checkId: entry?.checkId ?? id,
      code: entry?.code ?? "NATIVE_DIAGNOSTIC",
      message: entry?.message ?? String(entry),
    })),
  }
}

async function executeCheck(id, signal, timeoutMs, callback, fallbackRemediation = null) {
  if (signal?.aborted) {
    return {
      check: {
        id,
        status: "not_checked",
        evidence: { reason: "cancelled" },
        remediation: null,
      },
      diagnostics: [diagnostic(id, "DOCTOR_CHECK_CANCELLED", "Check was cancelled before it ran")],
    }
  }

  const controller = new AbortController()
  let timedOut = false
  const onAbort = () => controller.abort(cancellationError(signal.reason))
  signal?.addEventListener("abort", onAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(timeoutError(timeoutMs))
  }, timeoutMs)
  timer.unref?.()

  const aborted = new Promise((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
      once: true,
    })
  })

  try {
    const result = await Promise.race([
      Promise.resolve().then(() => callback({ signal: controller.signal, timeoutMs })),
      aborted,
    ])
    return normalizeNativeResult(id, result, fallbackRemediation)
  } catch (error) {
    if (timedOut || error?.code === "DOCTOR_TIMEOUT") {
      return {
        check: {
          id,
          status: "unavailable",
          evidence: { reason: "timeout", timeoutMs },
          remediation: "Retry with a larger explicit timeout or inspect the native probe.",
        },
        diagnostics: [diagnostic(id, "DOCTOR_CHECK_TIMEOUT", `Check exceeded ${timeoutMs} ms`)],
      }
    }
    if (signal?.aborted || error?.code === "DOCTOR_CANCELLED") {
      return {
        check: {
          id,
          status: "not_checked",
          evidence: { reason: "cancelled" },
          remediation: null,
        },
        diagnostics: [diagnostic(id, "DOCTOR_CHECK_CANCELLED", "Check was cancelled")],
      }
    }
    const fallbackAvailable = error?.fallbackAvailable === true
    const status =
      error?.status && DOCTOR_STATUSES.includes(error.status)
        ? error.status
        : fallbackAvailable || error?.code === "DOCTOR_UNAVAILABLE"
          ? "unavailable"
          : "fail"
    return {
      check: {
        id,
        status,
        evidence: {
          reason: fallbackAvailable ? "auth_fallback_available" : "probe_error",
          ...(error?.code ? { errorCode: String(error.code) } : {}),
          message: error?.message ?? String(error),
        },
        remediation: fallbackAvailable
          ? "Configure the optional credential to use the primary route, or continue with the available fallback."
          : fallbackRemediation,
      },
      diagnostics: [
        diagnostic(
          id,
          fallbackAvailable ? "DOCTOR_AUTH_UNAVAILABLE" : "DOCTOR_CHECK_FAILED",
          error?.message ?? String(error)
        ),
      ],
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", onAbort)
  }
}

function evaluateCredentials(credentials) {
  const entries = (credentials ?? []).map((credential) => ({
    id: credential.id,
    present: Boolean(credential.present),
    fallbackAvailable: Boolean(credential.fallbackAvailable),
    required: Boolean(credential.required),
  }))
  const missingRequired = entries.filter(
    (credential) => credential.required && !credential.present && !credential.fallbackAvailable
  )
  const fallback = entries.filter(
    (credential) => !credential.present && credential.fallbackAvailable
  )
  const optionalMissing = entries.filter(
    (credential) => !credential.required && !credential.present && !credential.fallbackAvailable
  )
  return {
    status:
      missingRequired.length > 0
        ? "fail"
        : fallback.length > 0
          ? "unavailable"
          : optionalMissing.length > 0
            ? "warn"
            : "pass",
    evidence: { credentials: entries },
    remediation:
      missingRequired.length > 0
        ? "Set the required credential in the host environment or secret store."
        : fallback.length > 0
          ? "The primary authenticated route is unavailable; an explicit or anonymous fallback remains available."
          : null,
  }
}

function evaluateSkills(expectedSkills, nativeResult) {
  const expected = expectedSkillList(expectedSkills)
  if (!nativeResult || nativeResult.skills === undefined) {
    if (nativeResult?.status === "not_checked" || nativeResult?.status === "unavailable") {
      return {
        ...nativeResult,
        evidence: { expectedCount: expected.length, ...(nativeResult.evidence ?? {}) },
      }
    }
    return {
      status: "fail",
      evidence: {
        reason: "malformed_skill_evidence",
        expectedCount: expected.length,
        ...(nativeResult?.evidence ?? {}),
      },
      remediation:
        "Return the native installed-skill catalog; an empty result is not evidence of installation.",
    }
  }
  const installed = installedSkillIds(nativeResult)
  const expectedIds = expected.map((skill) => skill.id)
  const expectedSet = new Set(expectedIds)
  const installedSet = new Set(installed)
  const missing = expectedIds.filter((id) => !installedSet.has(id))
  const unexpected = installed.filter((id) => !expectedSet.has(id))
  const mismatched = missing.length > 0 || unexpected.length > 0
  return {
    status: nativeResult.status === "fail" || mismatched ? "fail" : (nativeResult.status ?? "pass"),
    evidence: {
      expectedCount: expected.length,
      installedCount: installed.length,
      missing,
      unexpected,
      ...(nativeResult.evidence ?? {}),
    },
    remediation: mismatched
      ? "Reconcile installation through the host's explicit installer or native registration flow; diagnosis does not change skills."
      : (nativeResult.remediation ?? null),
    diagnostics: nativeResult.diagnostics ?? [],
  }
}

function validateAdapter(adapter) {
  if (!adapter || typeof adapter !== "object") throw new TypeError("runDoctor requires an adapter")
  if (typeof adapter.host !== "string" || !adapter.host) {
    throw new TypeError("Doctor adapter must declare its host explicitly")
  }
  if (typeof adapter.coreVersion !== "string" || !adapter.coreVersion) {
    throw new TypeError("Doctor adapter must declare coreVersion")
  }
  if (!Array.isArray(adapter.configLocations)) {
    throw new TypeError("Doctor adapter must inject configLocations")
  }
  expectedSkillList(adapter.expectedSkills)
  if (!adapter.probes || typeof adapter.probes !== "object") {
    throw new TypeError("Doctor adapter must inject native probes")
  }
}

function orderedDiagnostics(outcomes, nativeDiagnostics) {
  const order = new Map(CHECK_ORDER.map((id, index) => [id, index]))
  return [...outcomes.flatMap((outcome) => outcome.diagnostics), ...(nativeDiagnostics ?? [])]
    .map((entry) => ({
      checkId: entry.checkId ?? null,
      code: entry.code ?? "NATIVE_DIAGNOSTIC",
      message: entry.message ?? String(entry),
    }))
    .sort(
      (left, right) =>
        (order.get(left.checkId) ?? CHECK_ORDER.length) -
          (order.get(right.checkId) ?? CHECK_ORDER.length) ||
        left.code.localeCompare(right.code) ||
        left.message.localeCompare(right.message)
    )
}

export async function runDoctor(adapter, options = {}) {
  validateAdapter(adapter)
  if (options.repair !== undefined && options.repair !== false) {
    throw new TypeError("Repair is a separate explicit action; use repairDoctor with confirmation")
  }
  const deep = options.deep === true
  const online = options.online === true
  const subagents = options.subagents === true
  const timeoutMs = options.timeoutMs ?? 5000
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("Doctor timeoutMs must be a positive finite number")
  }
  const signal = options.signal
  const outcomes = []
  const run = async (id, callback, remediation) => {
    const outcome = await executeCheck(id, signal, timeoutMs, callback, remediation)
    outcomes.push(outcome)
    return outcome
  }

  let resolvedHostVersion = adapter.hostVersion ?? null
  const versions = await run("versions", async (context) => {
    if (adapter.probes.hostVersion) {
      resolvedHostVersion = await adapter.probes.hostVersion(context)
    }
    return {
      status: resolvedHostVersion ? "pass" : "unavailable",
      evidence: { hostVersion: resolvedHostVersion, coreVersion: adapter.coreVersion },
      remediation: resolvedHostVersion
        ? null
        : "Install the host CLI or inject its native version probe.",
    }
  })
  if (versions.check.evidence.hostVersion !== undefined) {
    resolvedHostVersion = versions.check.evidence.hostVersion
  }

  await run("configuration", () => inspectConfigLocations(adapter.configLocations))
  await run(
    "registration",
    (context) =>
      adapter.probes.registration
        ? adapter.probes.registration(context)
        : { status: "not_checked", evidence: { reason: "native_probe_unavailable" } },
    "Register OmAgents through the host's explicit installation flow."
  )
  await run("skills", async (context) => {
    if (!adapter.probes.skills) {
      return {
        status: "not_checked",
        evidence: {
          reason: "native_probe_unavailable",
          expectedCount: expectedSkillList(adapter.expectedSkills).length,
        },
      }
    }
    return evaluateSkills(adapter.expectedSkills, await adapter.probes.skills(context))
  })
  await run("credentials", async (context) =>
    evaluateCredentials(
      typeof adapter.credentials === "function"
        ? await adapter.credentials(context)
        : adapter.credentials
    )
  )
  await run("python", (context) =>
    adapter.probes.python
      ? adapter.probes.python(context)
      : {
          status: "not_checked",
          evidence: { reason: "native_probe_unavailable" },
          remediation: "Inject the host's Python interpreter and import probe.",
        }
  )
  await run("board", (context) =>
    adapter.probes.board
      ? adapter.probes.board(context)
      : {
          status: "not_checked",
          evidence: { reason: "board_not_supported_or_probe_unavailable" },
          remediation: null,
        }
  )
  const mcpRoute = await run("mcp.route", async (context) => {
    if (adapter.probes.mcpRoute) return adapter.probes.mcpRoute(context)
    const servers =
      typeof adapter.mcpServers === "function"
        ? await adapter.mcpServers(context)
        : adapter.mcpServers
    if (servers === undefined || servers === null) {
      return {
        status: "not_checked",
        evidence: {
          reason: "effective_config_unknown",
          source: adapter.mcpSource ?? "resolved_defaults",
          effectiveConfigKnown: false,
          servers: [],
        },
        remediation: "Resolve the host-effective MCP configuration before assessing route health.",
      }
    }
    if (typeof servers !== "object" || Array.isArray(servers)) {
      return {
        status: "fail",
        evidence: { reason: "malformed_mcp_catalog", effectiveConfigKnown: false },
        remediation: "Return an MCP server catalog object from the native host adapter.",
      }
    }
    const validated = validateMcpCatalog(servers)
    const sanitized = sanitizeMcpServers(servers, { secrets: adapter.secrets })
    const malformed = validated.errors.length > 0
    const effectiveConfigKnown = adapter.mcpEffectiveKnown === true
    return {
      status:
        sanitized.length === 0
          ? "unavailable"
          : malformed
            ? "fail"
            : effectiveConfigKnown
              ? "pass"
              : "not_checked",
      evidence: {
        ...(sanitized.length === 0
          ? { reason: "empty_mcp_catalog" }
          : malformed
            ? { reason: "malformed_mcp_catalog" }
            : {}),
        source: adapter.mcpSource ?? "resolved_defaults",
        effectiveConfigKnown,
        catalogValid: !malformed,
        servers: sanitized,
      },
      remediation:
        sanitized.length === 0
          ? "Resolve a non-empty host-effective MCP catalog."
          : malformed
            ? "Correct malformed MCP server entries before assessing route health."
            : effectiveConfigKnown
              ? null
              : "Resolved defaults are informational; resolve user overrides before assessing effective health.",
    }
  })

  if (!deep) outcomes.push(skipped("mcp.deep", "deep_not_requested"))
  else if (mcpRoute.check.evidence.effectiveConfigKnown !== true) {
    outcomes.push(
      skipped(
        "mcp.deep",
        "effective_config_unknown",
        "Resolve host-effective MCP configuration before deep probing."
      )
    )
  } else if (mcpRoute.check.evidence.catalogValid !== true) {
    outcomes.push(
      skipped(
        "mcp.deep",
        "mcp_catalog_not_validated",
        "Validate the complete effective MCP catalog before deep probing."
      )
    )
  } else {
    await run("mcp.deep", (context) =>
      adapter.probes.mcpDeep
        ? adapter.probes.mcpDeep(context)
        : {
            status: "unavailable",
            evidence: { reason: "native_probe_unavailable" },
            remediation: "Inject a bounded MCP initialize/tools/list probe.",
          }
    )
  }
  if (!online) outcomes.push(skipped("online", "online_not_requested"))
  else {
    await run("online", (context) =>
      adapter.probes.online
        ? adapter.probes.online(context)
        : {
            status: "unavailable",
            evidence: { reason: "native_probe_unavailable" },
            remediation:
              "Inject an explicit online probe; diagnosis never performs one implicitly.",
          }
    )
  }
  if (!subagents) outcomes.push(skipped("subagents", "subagents_not_requested"))
  else {
    await run("subagents", (context) =>
      adapter.probes.subagents
        ? adapter.probes.subagents(context)
        : {
            status: "unavailable",
            evidence: { reason: "native_probe_unavailable" },
            remediation:
              "Inject an explicit end-to-end subagent probe; diagnosis never starts one implicitly.",
          }
    )
  }

  const report = {
    schemaVersion: DOCTOR_SCHEMA_VERSION,
    host: adapter.host,
    hostVersion: resolvedHostVersion,
    coreVersion: adapter.coreVersion,
    checks: outcomes.map((outcome) => outcome.check),
    diagnostics: orderedDiagnostics(outcomes, adapter.diagnostics),
  }
  report.health = resolveDoctorHealth({
    checks: report.checks,
    diagnostics: report.diagnostics,
    runtimeHealth: adapter.health,
    healthCheckIds: adapter.healthCheckIds,
    secrets: adapter.secrets,
  })
  return redact(report, { secrets: adapter.secrets })
}

export async function repairDoctor(adapter, options = {}) {
  validateAdapter(adapter)
  if (options.confirm !== true) {
    throw new TypeError("Repair requires explicit confirm: true and a native repair action")
  }
  const timeoutMs = options.timeoutMs ?? 5000
  const outcome = await executeCheck(
    "repair",
    options.signal,
    timeoutMs,
    (context) =>
      adapter.repair
        ? adapter.repair(context)
        : {
            status: "unavailable",
            evidence: { reason: "native_repair_unavailable" },
            remediation: "No repair was performed.",
          },
    "No repair was performed."
  )
  const report = {
    schemaVersion: DOCTOR_SCHEMA_VERSION,
    host: adapter.host,
    hostVersion: adapter.hostVersion ?? null,
    coreVersion: adapter.coreVersion,
    action: "repair",
    checks: [outcome.check],
    diagnostics: outcome.diagnostics,
  }
  report.health = resolveDoctorHealth({
    checks: report.checks,
    diagnostics: report.diagnostics,
    secrets: adapter.secrets,
  })
  return redact(report, { secrets: adapter.secrets })
}
