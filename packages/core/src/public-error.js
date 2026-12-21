/**
 * The single bounded, sanitized text boundary for every public error and
 * diagnostic. Core DTOs, host tools, presenters, and health surfaces all use
 * this module, so a raw URI, credential, target URL, query string, physical
 * path, stack, or host exception can never cross a model or Remote boundary,
 * and a public message has exactly one size contract.
 */

export const PUBLIC_MESSAGE_MAX_BYTES = 1024
export const PUBLIC_CODE_MAX_BYTES = 128
export const PUBLIC_FALLBACK_MESSAGE = "Job failed"
export const PUBLIC_DIAGNOSTIC_FALLBACK_MESSAGE =
  "Internal persistence evidence is unavailable; durable state is not confirmed"

/** Fields a public diagnostic may carry. Everything else is untrusted context. */
export const PUBLIC_DIAGNOSTIC_FIELDS = Object.freeze([
  "code",
  "message",
  "operation",
  "phase",
  "occurrences",
  "lastAt",
])

const URL_PATTERN = /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>`]+/g
const BEARER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi
const CREDENTIAL_PATTERN =
  /\b(authorization|proxy-authorization|token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|passphrase|credential|credentials|cookie|set-cookie)\b(\s*[:=]?\s*)("[^"]*"|'[^']*'|[^\s"',;)]+)?/gi
const QUERY_PATTERN = /\?[^\s"'<>`]+/g
// POSIX and Windows path-shaped runs, including a URL path that survived the
// URL replacement (for example a scheme the URL pattern did not match).
const PATH_PATTERN = /(?:[A-Za-z]:\\[^\s"']+|\/(?:[^\s/"':]+[\\/])+[^\s"':]*)/g

export function truncatePublicText(value, maxBytes) {
  if (typeof value !== "string") return { value, truncated: false }
  const bytes = Buffer.from(value, "utf8")
  if (bytes.length <= maxBytes) return { value, truncated: false }
  let text = bytes.subarray(0, maxBytes).toString("utf8")
  // A truncated multi-byte sequence becomes U+FFFD; drop it instead of shipping
  // a replacement character as if it were content.
  while (text.endsWith("\uFFFD")) text = text.slice(0, -1)
  return { value: text, truncated: true }
}

/**
 * Redact every non-semantic run: URLs, query strings, bearer/basic credentials,
 * credential assignments, and physical paths. The replacements are stable
 * markers, so a caller can assert both "the secret is gone" and "the readable
 * reason survived".
 */
export function sanitizePublicText(value, { maxBytes = PUBLIC_MESSAGE_MAX_BYTES } = {}) {
  if (value === undefined) return ""
  const text = typeof value === "string" ? value : String(value)
  const redacted = text
    .replace(URL_PATTERN, "[url]")
    .replace(QUERY_PATTERN, "[query]")
    .replace(BEARER_PATTERN, (_match, scheme) => `${scheme} [redacted]`)
    .replace(CREDENTIAL_PATTERN, (match, name, separator, assigned) =>
      assigned === undefined || assigned === "[redacted]" || assigned === "[REDACTED]"
        ? match
        : `${name}${separator}[redacted]`
    )
    .replace(PATH_PATTERN, "[path]")
  return truncatePublicText(redacted, maxBytes).value
}

function boundedCode(value) {
  if (typeof value !== "string" || value.length === 0) return undefined
  return truncatePublicText(
    sanitizePublicText(value, { maxBytes: PUBLIC_CODE_MAX_BYTES }),
    PUBLIC_CODE_MAX_BYTES
  ).value
}

/**
 * Project one thrown or recorded error into the only public error shape: a
 * bounded code and sanitized message. Stacks, causes, details, and physical
 * context never survive.
 */
export function sanitizePublicError(error) {
  if (error === undefined) return undefined
  if (typeof error === "string") {
    return { message: sanitizePublicText(error) || PUBLIC_FALLBACK_MESSAGE }
  }
  if (error === null || typeof error !== "object") {
    return { message: sanitizePublicText(String(error)) || PUBLIC_FALLBACK_MESSAGE }
  }
  const bounded = {}
  const code = boundedCode(error.code)
  if (code !== undefined) bounded.code = code
  if (typeof error.message === "string" && error.message.length > 0) {
    bounded.message = sanitizePublicText(error.message) || PUBLIC_FALLBACK_MESSAGE
  }
  if (bounded.code === undefined && bounded.message === undefined) {
    return { message: PUBLIC_FALLBACK_MESSAGE }
  }
  return bounded
}

/**
 * Project one host or Core diagnostic. A diagnostic that carries a `cause` is
 * raw internal evidence (a store exception, a tenure failure), so only its
 * code/operation/phase survive and the message becomes generic; a host-authored
 * diagnostic without a cause keeps a sanitized, bounded message.
 */
export function sanitizePublicDiagnostic(diagnostic) {
  if (diagnostic === null || typeof diagnostic !== "object") return undefined
  const code = boundedCode(diagnostic.code) ?? "ERR_DIAGNOSTIC"
  const projected = { code }
  const rawInternal = diagnostic.cause !== undefined
  const message = rawInternal
    ? PUBLIC_DIAGNOSTIC_FALLBACK_MESSAGE
    : sanitizePublicText(diagnostic.message)
  projected.message = message || PUBLIC_DIAGNOSTIC_FALLBACK_MESSAGE
  if (typeof diagnostic.operation === "string" && diagnostic.operation.length > 0) {
    projected.operation = sanitizePublicText(diagnostic.operation, { maxBytes: 64 })
  }
  if (typeof diagnostic.phase === "string" && diagnostic.phase.length > 0) {
    projected.phase = sanitizePublicText(diagnostic.phase, { maxBytes: 64 })
  }
  if (Number.isSafeInteger(diagnostic.occurrences) && diagnostic.occurrences > 0) {
    projected.occurrences = diagnostic.occurrences
  }
  if (typeof diagnostic.lastAt === "number" && Number.isFinite(diagnostic.lastAt)) {
    projected.lastAt = diagnostic.lastAt
  }
  return projected
}

export function sanitizePublicDiagnostics(diagnostics) {
  if (!Array.isArray(diagnostics)) return []
  const projected = []
  for (const diagnostic of diagnostics) {
    const sanitized = sanitizePublicDiagnostic(diagnostic)
    if (sanitized !== undefined) projected.push(sanitized)
  }
  return projected
}
