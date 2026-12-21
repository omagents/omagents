import { PUBLIC_CODE_MAX_BYTES, sanitizePublicText, truncatePublicText } from "./public-error.js"

export const HEALTH_STATUSES = Object.freeze(["ready", "degraded", "unknown"])
export const HEALTH_LIMITS = Object.freeze({
  maxDiagnostics: 20,
  maxCapabilityBytes: 64,
  maxCodeBytes: PUBLIC_CODE_MAX_BYTES,
  maxReasonBytes: 512,
  maxRemediationBytes: 512,
})

const CREDENTIAL_ENV_KEYS = Object.freeze([
  "CONTEXT7_API_KEY",
  "EXA_API_KEY",
  "GITHUB_TOKEN",
  "KEENABLE_API_KEY",
  "YDC_API_KEY",
])

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function secretValues(secrets) {
  const values = [...(Array.isArray(secrets) ? secrets : [])]
  for (const key of CREDENTIAL_ENV_KEYS) {
    if (typeof process.env[key] === "string" && process.env[key].length > 0) {
      values.push(process.env[key])
    }
  }
  return [...new Set(values.filter((value) => typeof value === "string" && value.length > 0))].sort(
    (left, right) => right.length - left.length
  )
}

function boundedText(value, maxBytes, secrets) {
  let text = value === undefined || value === null ? "" : String(value)
  for (const secret of secretValues(secrets)) text = text.split(secret).join("[redacted]")
  return truncatePublicText(sanitizePublicText(text, { maxBytes }), maxBytes).value
}

function capabilityName(capability, secrets) {
  return boundedText(capability || "host", HEALTH_LIMITS.maxCapabilityBytes, secrets) || "host"
}

export function defaultHealthRemediation(capability = "host") {
  const name = capabilityName(capability)
  return `Inspect ${name} through the host health surface or doctor, resolve the reported cause through its explicit native configuration or installation flow, and restart or retry that capability.`
}

/** The one public diagnostic shape accepted from legacy message or canonical reason input. */
export function normalizeHealthDiagnostic(
  diagnostic,
  { capability = "host", remediation, secrets } = {}
) {
  const input = plainObject(diagnostic) ? diagnostic : {}
  const name = capabilityName(capability, secrets)
  const code =
    boundedText(input.code, HEALTH_LIMITS.maxCodeBytes, secrets) || "ERR_HEALTH_DIAGNOSTIC"
  const reason = input.cause
    ? "Internal capability evidence is unavailable; the original cause was not safely exportable."
    : boundedText(
        input.reason ?? input.message ?? `The ${name} capability requires attention.`,
        HEALTH_LIMITS.maxReasonBytes,
        secrets
      )
  const fallback = remediation ?? defaultHealthRemediation(name)
  const action =
    boundedText(input.remediation ?? fallback, HEALTH_LIMITS.maxRemediationBytes, secrets) ||
    defaultHealthRemediation(name)
  return {
    code,
    reason: reason || `The ${name} capability requires attention.`,
    remediation: action,
  }
}

/**
 * Canonical point-in-time health for one named capability. Only an explicit,
 * well-formed ready record with no diagnostics can claim readiness.
 */
export function normalizeHealthRecord(
  record,
  { capability = "host", remediation, secrets, proven } = {}
) {
  const name = capabilityName(capability, secrets)
  const options = { capability: name, remediation, secrets }
  const input = plainObject(record) ? record : undefined
  const diagnosticsValid = Array.isArray(input?.diagnostics)
  const sourceDiagnostics = diagnosticsValid ? input.diagnostics : []
  const diagnostics = sourceDiagnostics
    .slice(0, HEALTH_LIMITS.maxDiagnostics)
    .map((diagnostic) => normalizeHealthDiagnostic(diagnostic, options))
  const evidenceProven = proven ?? input?.proven

  if (evidenceProven === false) {
    return {
      status: "unknown",
      diagnostics: [
        normalizeHealthDiagnostic(
          {
            code: "HEALTH_UNPROVEN",
            reason: `Readiness for ${name} has not been proven.`,
          },
          options
        ),
        ...diagnostics,
      ].slice(0, HEALTH_LIMITS.maxDiagnostics),
    }
  }

  if (!input || !diagnosticsValid || !HEALTH_STATUSES.includes(input.status)) {
    return {
      status: "unknown",
      diagnostics: [
        normalizeHealthDiagnostic(
          {
            code: "HEALTH_RECORD_INVALID",
            reason: `The ${name} capability did not provide valid health evidence.`,
          },
          options
        ),
      ],
    }
  }

  if (input.status === "ready" && diagnostics.length === 0) {
    return { status: "ready", diagnostics: [] }
  }

  if (input.status === "unknown") {
    return {
      status: "unknown",
      diagnostics:
        diagnostics.length > 0
          ? diagnostics
          : [
              normalizeHealthDiagnostic(
                {
                  code: "HEALTH_UNKNOWN",
                  reason: `The ${name} capability has not proven its current state.`,
                },
                options
              ),
            ],
    }
  }

  return {
    status: "degraded",
    diagnostics:
      diagnostics.length > 0
        ? diagnostics
        : [
            normalizeHealthDiagnostic(
              {
                code: "HEALTH_DEGRADED",
                reason: `The ${name} capability reported a degraded state without details.`,
              },
              options
            ),
          ],
  }
}

export function normalizeHealthRecords(records, { remediation, secrets } = {}) {
  if (!plainObject(records)) {
    return { host: normalizeHealthRecord(undefined, { capability: "host", remediation, secrets }) }
  }
  const projected = {}
  for (const [capability, record] of Object.entries(records)) {
    const name = capabilityName(capability, secrets)
    const capabilityRemediation =
      typeof remediation === "function" ? remediation(name) : remediation
    projected[name] = normalizeHealthRecord(record, {
      capability: name,
      remediation: capabilityRemediation,
      secrets,
    })
  }
  return projected
}

function doctorStatus(status) {
  if (status === "pass") return "ready"
  if (status === "fail" || status === "warn") return "degraded"
  return "unknown"
}

/** Project the existing doctor checks without confusing not_checked with health. */
export function healthFromDoctorChecks(checks, diagnostics = [], { secrets } = {}) {
  const grouped = new Map()
  for (const diagnostic of Array.isArray(diagnostics) ? diagnostics : []) {
    const checkId = diagnostic?.checkId
    if (typeof checkId !== "string") continue
    const entries = grouped.get(checkId) ?? []
    entries.push(diagnostic)
    grouped.set(checkId, entries)
  }

  const health = {}
  for (const check of Array.isArray(checks) ? checks : []) {
    const capability = capabilityName(check?.id || "host", secrets)
    const nativeDiagnostics = grouped.get(check?.id) ?? []
    const mapped = nativeDiagnostics.slice(0, HEALTH_LIMITS.maxDiagnostics).map((diagnostic) =>
      normalizeHealthDiagnostic(
        {
          ...diagnostic,
          remediation: diagnostic.remediation ?? check?.remediation,
        },
        { capability, secrets }
      )
    )
    let status = doctorStatus(check?.status)
    if (status === "ready" && mapped.length > 0) status = "degraded"
    if (mapped.length === 0 && status !== "ready") {
      const evidence = plainObject(check?.evidence) ? check.evidence : {}
      mapped.push(
        normalizeHealthDiagnostic(
          {
            code: status === "degraded" ? "DOCTOR_CHECK_DEGRADED" : "DOCTOR_CHECK_UNKNOWN",
            reason:
              evidence.message ??
              evidence.reason ??
              (status === "degraded"
                ? `The ${capability} doctor check did not pass.`
                : `The ${capability} doctor check did not prove readiness.`),
            remediation: check?.remediation,
          },
          { capability, secrets }
        )
      )
    }
    health[capability] = { status, diagnostics: mapped }
  }

  const unmatched = (Array.isArray(diagnostics) ? diagnostics : []).filter(
    (diagnostic) => typeof diagnostic?.checkId !== "string" || !health[diagnostic.checkId]
  )
  if (unmatched.length > 0) {
    const host = health.host ?? { status: "ready", diagnostics: [] }
    const mapped = unmatched
      .slice(0, HEALTH_LIMITS.maxDiagnostics)
      .map((diagnostic) => normalizeHealthDiagnostic(diagnostic, { capability: "host", secrets }))
    health.host = {
      status: "degraded",
      diagnostics: [...host.diagnostics, ...mapped].slice(0, HEALTH_LIMITS.maxDiagnostics),
    }
  }
  return health
}

/**
 * Compose exported runtime health with independent doctor evidence. A passing
 * native probe cannot promote unknown health, and runtime-ready cannot hide a
 * failed independent check. Non-ready runtime records retain their exact host
 * diagnostics so both surfaces localize the same cause and remediation.
 */
export function resolveDoctorHealth({
  checks,
  diagnostics,
  runtimeHealth,
  healthCheckIds = {},
  secrets,
} = {}) {
  const derived = healthFromDoctorChecks(checks, diagnostics, { secrets })
  if (runtimeHealth === undefined || runtimeHealth === null) return derived
  const runtime = normalizeHealthRecords(runtimeHealth, { secrets })
  const combined = { ...derived }
  for (const [capability, record] of Object.entries(runtime)) {
    const checkId = healthCheckIds[capability]
    const independent = checkId ? derived[checkId] : undefined
    combined[capability] =
      record.status === "ready" && independent && independent.status !== "ready"
        ? independent
        : record
  }
  return combined
}
