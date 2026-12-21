import { sanitizePublicText } from "../public-error.js"

const REDACTED = "[REDACTED]"
const SENSITIVE_KEYS = new Set([
  "apikey",
  "accesstoken",
  "authorization",
  "bearer",
  "clientsecret",
  "context7apikey",
  "cookie",
  "credential",
  "credentials",
  "environment",
  "exaapikey",
  "githubtoken",
  "keenableapikey",
  "passwd",
  "password",
  "proxyauthorization",
  "refreshtoken",
  "secret",
  "setcookie",
  "token",
  "xapikey",
  "ydcapikey",
])

const QUOTED_VALUE = "(?:\"(?:\\\\.|[^\"\\\\])*\"|'(?:\\\\.|[^'\\\\])*')"
const ASSIGNMENT_VALUE = `(?:${QUOTED_VALUE}|[^\\s,;&#}]+)`
const ASSIGNMENT_KEY =
  "(?:\"(?:\\\\.|[^\"\\\\])*\"|'(?:\\\\.|[^'\\\\])*'|[A-Za-z_][A-Za-z0-9_. -]*)"
const SENSITIVE_ASSIGNMENT = new RegExp(
  `(^|[?&\\s,{;])(${ASSIGNMENT_KEY})(\\s*(?:=|:)\\s*)(${ASSIGNMENT_VALUE})`,
  "gi"
)
const SENSITIVE_OPTION_ASSIGNMENT = new RegExp(
  `(^|\\s)(--?[A-Za-z0-9][A-Za-z0-9_.-]*)(=|\\s+)(${ASSIGNMENT_VALUE})`,
  "gi"
)
const SENSITIVE_QUERY_ASSIGNMENT = new RegExp(
  `([?&])(${ASSIGNMENT_KEY})(\\s*=\\s*)(${ASSIGNMENT_VALUE})`,
  "gi"
)

function normalizedKey(key) {
  return String(key)
    .replace(/[^a-zA-Z0-9]/g, "")
    .toLowerCase()
}

function sensitiveKey(normalized) {
  return (
    SENSITIVE_KEYS.has(normalized) ||
    normalized === "pat" ||
    normalized.endsWith("pat") ||
    normalized.includes("secret") ||
    normalized.includes("privatekey") ||
    normalized.includes("sessiontoken") ||
    normalized.includes("accesstoken") ||
    normalized.includes("refreshtoken") ||
    normalized.endsWith("token") ||
    normalized.includes("apikey") ||
    normalized.includes("credential") ||
    normalized.includes("password") ||
    normalized.includes("passphrase") ||
    normalized.endsWith("authorization") ||
    (normalized.endsWith("header") && normalized !== "header")
  )
}

function headerMap(normalized) {
  return normalized === "header" || normalized.endsWith("headers")
}

function secretList(secrets) {
  return [
    ...new Set((secrets ?? []).filter((value) => typeof value === "string" && value.length)),
  ].sort((left, right) => right.length - left.length)
}

function assignmentKey(value) {
  const trimmed = value.trim()
  return trimmed.length >= 2 && (trimmed[0] === '"' || trimmed[0] === "'")
    ? trimmed.slice(1, -1)
    : trimmed
}

export function redactText(value, secrets = []) {
  if (typeof value !== "string") return value
  let output = value
  for (const secret of secretList(secrets)) output = output.split(secret).join(REDACTED)
  output = output.replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, "$1 [REDACTED]")
  output = output.replace(
    SENSITIVE_OPTION_ASSIGNMENT,
    (match, boundary, option, separator, assigned) => {
      if (assigned === REDACTED || !sensitiveKey(normalizedKey(option))) return match
      return `${boundary}${option}${separator}${REDACTED}`
    }
  )
  output = output.replace(
    SENSITIVE_QUERY_ASSIGNMENT,
    (match, boundary, key, separator, assigned) => {
      if (assigned === REDACTED || !sensitiveKey(normalizedKey(assignmentKey(key)))) return match
      return `${boundary}${key}${separator}${REDACTED}`
    }
  )
  output = output.replace(SENSITIVE_ASSIGNMENT, (match, boundary, key, separator, assigned) => {
    if (assigned === REDACTED || !sensitiveKey(normalizedKey(assignmentKey(key)))) return match
    return `${boundary}${key}${separator}${REDACTED}`
  })
  return sanitizePublicText(output)
}

/** Redact inline --key=value and separated --key value command arguments. */
export function redactCommandArguments(command, secrets = []) {
  let redactNext = false
  return command.map((part) => {
    const text = String(part)
    if (redactNext) {
      redactNext = false
      return REDACTED
    }
    const option = text.match(/^(--?[^=\s]+)(?:=([\s\S]*))?$/)
    if (option && sensitiveKey(normalizedKey(option[1]))) {
      if (option[2] !== undefined) return `${option[1]}=${REDACTED}`
      redactNext = true
      return text
    }
    return redactText(text, secrets)
  })
}

export function sanitizeUrl(value, secrets = []) {
  if (typeof value !== "string") return value
  try {
    const parsed = new URL(value)
    parsed.username = ""
    parsed.password = ""
    parsed.search = ""
    parsed.hash = ""
    return redactText(parsed.toString().replace(/\/$/, parsed.pathname === "/" ? "" : "/"), secrets)
  } catch {
    return redactText(value, secrets)
  }
}

function redactEnvironment(environment, secrets) {
  if (!environment || typeof environment !== "object" || Array.isArray(environment)) {
    return REDACTED
  }
  return Object.fromEntries(
    Object.keys(environment)
      .sort()
      .map((key) => [redactText(key, secrets), Boolean(environment[key])])
  )
}

/** Return JSON-safe evidence without credential values or non-finite numbers. */
export function redact(value, { secrets = [], key = "" } = {}, seen = new WeakSet()) {
  if (value === undefined) return null
  if (value === null || typeof value === "boolean") return value
  if (typeof value === "string") return redactText(value, secrets)
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value)
  if (typeof value === "bigint") return String(value)
  if (typeof value === "function" || typeof value === "symbol") return String(value)
  if (value instanceof Error) {
    return {
      ...(value.code ? { code: redactText(String(value.code), secrets) } : {}),
      message: redactText(value.message || String(value), secrets),
    }
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]"
    seen.add(value)
    const result = value.map((entry) => redact(entry, { secrets }, seen))
    seen.delete(value)
    return result
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]"
    seen.add(value)
    const result = {}
    for (const entryKey of Object.keys(value)) {
      const entry = value[entryKey]
      const normalized = normalizedKey(entryKey)
      if (normalized === "environment" || normalized === "env") {
        result[entryKey] = redactEnvironment(entry, secrets)
      } else if (headerMap(normalized)) {
        result[entryKey] = redactEnvironment(entry, secrets)
      } else if (sensitiveKey(normalized)) {
        result[entryKey] =
          typeof entry === "boolean"
            ? entry
            : normalized === "credentials" && Array.isArray(entry)
              ? redact(entry, { secrets }, seen)
              : REDACTED
      } else if (normalized === "url" && typeof entry === "string") {
        result[entryKey] = sanitizeUrl(entry, secrets)
      } else {
        result[entryKey] = redact(entry, { secrets, key: entryKey }, seen)
      }
    }
    seen.delete(value)
    return result
  }
  return redactText(String(value), secrets)
}
