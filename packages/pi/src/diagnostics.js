import {
  defaultHealthRemediation,
  normalizeHealthDiagnostic,
  normalizeHealthRecords,
  sanitizePublicText,
} from "@omagents/core"

/**
 * Adapter-owned diagnostics.
 *
 * Pi draws everything an extension writes to stderr above the TUI before the
 * first frame, so the user sees a red line that is gone before it can be read,
 * and learns nothing from it. A supported-but-degraded state therefore never
 * belongs on stderr: it is recorded here and surfaced only where it can be
 * acted on — the footer status, `/ps`, `parallel_status`, and
 * `omagents-pi-doctor`.
 */

const DEFAULT_LIMIT = 32

/** Stable render order so the footer never flickers between two orders. */
const SEVERITY_ORDER = Object.freeze({ error: 0, warning: 1, info: 2 })

const CAPABILITY_PREFIXES = Object.freeze([
  ["ERR_PI_BOARD", "persistence"],
  ["ERR_PI_TYPED_RESULT", "persistence"],
  ["ERR_PI_MCP", "mcp"],
  ["ERR_PI_SKILL", "skills"],
  ["ERR_PI_LSP", "lsp"],
  ["ERR_PI_PYTHON", "python"],
  ["ERR_PI_CHILD_ENV", "child-environment"],
  ["ERR_PI_REAPING", "process"],
  ["ERR_PI_RESEARCH", "research"],
  ["ERR_PI_TRANSCRIPT", "transcript"],
  ["ERR_PI_FILE_HISTORY", "file-history"],
])

const REMEDIATION = Object.freeze({
  persistence:
    "Run /ps or parallel_status. If persistence is recovery_required, stop every host using this profile and run omagents-pi-doctor --repair --yes to archive the Board Service recovery evidence and clear stale profile tenure, then restart Pi. Otherwise repair profile access and restart Pi.",
  mcp: "Review Pi MCP configuration with omagents-pi-doctor, correct registration, and restart Pi.",
  skills:
    "Reinstall the package through the Pi installer, repeat native resource discovery, and retry the affected skill.",
  lsp: "Review the workspace LSP configuration and restart the session; OmAgents never downloads a language server.",
  python:
    "Install Python 3.11+, retry a Python-dependent skill, and confirm the base with omagents-pi-doctor.",
  "child-environment":
    "Keep the restricted child environment; remove implicit loader hooks from the parent launch configuration if they are required explicitly.",
  process:
    "Inspect the child outcome with parallel_status and restart Pi before launching replacement work; do not infer descendant reaping.",
  research:
    "Inspect the registered run with research_status and reconcile its existing attempt before any retry.",
  transcript:
    "Inspect the job with parallel_status and subagent_log where available, and run omagents-pi-doctor if transcript capture keeps degrading.",
  "file-history":
    "Stop every Pi process using this worktree, then inspect or repair the workspace with omagents-pi-history recovery inspect and the documented apply commands.",
})

function capabilityFor(code, options) {
  if (typeof options.capability === "string" && options.capability.length > 0) {
    return options.capability
  }
  for (const [prefix, capability] of CAPABILITY_PREFIXES) {
    if (code.startsWith(prefix)) return capability
  }
  return "host"
}

function remediationFor(capability) {
  return REMEDIATION[capability] ?? defaultHealthRemediation(capability)
}

function publicMetadata(value, secrets, maxBytes) {
  const sanitized = normalizeHealthDiagnostic(
    { code: "HEALTH_METADATA", reason: value },
    { capability: "host", secrets }
  ).reason
  return sanitizePublicText(sanitized, { maxBytes })
}

export function createDiagnostics({
  limit = DEFAULT_LIMIT,
  now = () => new Date().toISOString(),
  secrets,
} = {}) {
  const records = []
  const seen = new Set()

  /**
   * Record one degradation. The first occurrence of a code wins: a capability
   * that fails on every request must not push every other code out of a
   * bounded list, and it must not re-order the footer.
   */
  function record(code, message, options = {}) {
    if (typeof code !== "string" || code.length === 0) return false
    if (seen.has(code)) return false
    if (records.length >= limit) return false
    seen.add(code)
    const capability = publicMetadata(capabilityFor(code, options), secrets, 64) || "host"
    const diagnostic = normalizeHealthDiagnostic(
      { code, reason: message, remediation: options.remediation },
      { capability, remediation: remediationFor(capability), secrets }
    )
    const severity = ["error", "warning", "info"].includes(options.severity)
      ? options.severity
      : "warning"
    const healthStatus = ["ready", "degraded", "unknown"].includes(options.healthStatus)
      ? options.healthStatus
      : severity === "info"
        ? "unknown"
        : "degraded"
    records.push({
      ...diagnostic,
      // Compatibility for adapter-internal readers; public health uses reason.
      message: diagnostic.reason,
      capability,
      healthStatus,
      severity,
      status:
        options.status === undefined ? undefined : publicMetadata(options.status, secrets, 128),
      at: now(),
    })
    return true
  }

  function list() {
    return records.map((entry) => ({ ...entry }))
  }

  /** Canonical health shared with parallel_status and exported doctor evidence. */
  function health() {
    const recordsByCapability = {}
    for (const entry of records) {
      const current = recordsByCapability[entry.capability]
      if (!current) {
        recordsByCapability[entry.capability] = {
          status: entry.healthStatus,
          diagnostics: [
            {
              code: entry.code,
              reason: entry.reason,
              remediation: entry.remediation,
            },
          ],
        }
        continue
      }
      if (entry.healthStatus === "degraded") current.status = "degraded"
      current.diagnostics.push({
        code: entry.code,
        reason: entry.reason,
        remediation: entry.remediation,
      })
    }
    return normalizeHealthRecords(recordsByCapability, {
      secrets,
      remediation: (capability) => remediationFor(capability),
    })
  }

  /** Compact footer chip; `undefined` means the footer stays clean. */
  function statusText() {
    const chips = [
      ...new Set(
        records
          .map(
            (entry) =>
              entry.status ??
              (entry.healthStatus === "degraded" ? `${entry.capability}: degraded` : undefined)
          )
          .filter(Boolean)
      ),
    ]
    return chips.length === 0 ? undefined : chips.join(" · ")
  }

  /** Human-readable block for `/ps` and the doctor; empty when clean. */
  function describe() {
    if (records.length === 0) return ""
    const ordered = [...records].sort(
      (left, right) => (SEVERITY_ORDER[left.severity] ?? 9) - (SEVERITY_ORDER[right.severity] ?? 9)
    )
    return [
      "OmAgents diagnostics for this session:",
      ...ordered.map(
        (entry) =>
          `- ${entry.capability} ${entry.code}: ${entry.reason}\n  Remediation: ${entry.remediation}`
      ),
    ].join("\n")
  }

  return {
    record,
    list,
    health,
    statusText,
    describe,
    has: (code) => seen.has(code),
    get size() {
      return records.length
    },
    clear() {
      records.length = 0
      seen.clear()
    },
  }
}
