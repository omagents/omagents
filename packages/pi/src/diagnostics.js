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

export function createDiagnostics({
  limit = DEFAULT_LIMIT,
  now = () => new Date().toISOString(),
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
    records.push({
      code,
      message: String(message ?? ""),
      severity: options.severity ?? "warning",
      status: options.status,
      detail: options.detail,
      at: now(),
    })
    return true
  }

  function list() {
    return records.map((entry) => ({ ...entry }))
  }

  /** Compact footer chip; `undefined` means the footer stays clean. */
  function statusText() {
    const chips = [...new Set(records.map((entry) => entry.status).filter(Boolean))]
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
      ...ordered.map((entry) => `- ${entry.code}: ${entry.message}`),
    ].join("\n")
  }

  return {
    record,
    list,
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
