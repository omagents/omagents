function plainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function invalid(message) {
  const error = new TypeError(message)
  error.code = "INVALID_MCP_SERVER"
  return error
}

function optionalMap(value, label) {
  if (value === undefined) return undefined
  if (!plainObject(value)) throw invalid(`MCP ${label} must be an object`)
  return value
}

function validateMcpServerShape(definition) {
  if (!plainObject(definition)) throw invalid("MCP server definition must be a plain object")
  if (definition.enabled !== undefined && typeof definition.enabled !== "boolean") {
    throw invalid("MCP enabled must be a boolean")
  }
  if (
    definition.type !== undefined &&
    definition.type !== "local" &&
    definition.type !== "remote"
  ) {
    throw invalid("MCP type must be local or remote")
  }
}

function validateMcpServerRoute(definition, allowOverride) {
  const hasCommand = definition.command !== undefined
  const hasUrl = definition.url !== undefined
  if (hasCommand && hasUrl) throw invalid("MCP server cannot declare both command and url")
  if (!hasCommand && !hasUrl && (!allowOverride || definition.type !== undefined)) {
    throw invalid("MCP server requires a local command or remote url")
  }
  return { hasCommand, hasUrl }
}

function validateMcpServerArgs(definition, hasCommand) {
  if (definition.args === undefined) return
  if (
    !Array.isArray(definition.args) ||
    definition.args.some((argument) => typeof argument !== "string")
  ) {
    throw invalid("MCP args must be an array of strings")
  }
  if (hasCommand && typeof definition.command !== "string") {
    throw invalid("MCP args are valid only with a string command")
  }
}

function normalizeSharedMcpServerFields(definition, source) {
  if (definition.env !== undefined && definition.environment !== undefined) {
    throw invalid("MCP server cannot declare both env and environment")
  }
  const environment = optionalMap(definition.environment ?? definition.env, "environment")
  const headers = optionalMap(definition.headers, "headers")
  const common = {
    ...(definition.enabled !== undefined ? { enabled: definition.enabled } : {}),
    ...(source !== undefined
      ? { source }
      : definition.source
        ? { source: String(definition.source) }
        : {}),
  }
  return { common, environment, headers }
}

function normalizeLocalMcpServerDefinition(
  definition,
  { common, environment, headers },
  allowStringCommand
) {
  if (definition.type === "remote") throw invalid("A remote MCP server cannot have a command")
  if (headers !== undefined) throw invalid("A local MCP server cannot declare headers")
  let command
  if (Array.isArray(definition.command)) {
    if (
      definition.command.length === 0 ||
      definition.command.some((part) => typeof part !== "string") ||
      !definition.command[0].trim()
    ) {
      throw invalid("MCP local command must be a non-empty string array")
    }
    command = [...definition.command]
  } else if (allowStringCommand && typeof definition.command === "string") {
    if (!definition.command.trim()) throw invalid("MCP local command must not be empty")
    command = [definition.command, ...(definition.args ?? [])]
  } else {
    throw invalid("MCP local command must be a non-empty string array")
  }
  return {
    ...common,
    type: "local",
    command,
    ...(environment !== undefined ? { environment } : {}),
    ...(definition.oauth !== undefined ? { oauth: definition.oauth } : {}),
  }
}

function normalizeRemoteMcpServerDefinition(definition, { common, environment, headers }) {
  if (definition.type === "local") throw invalid("A local MCP server cannot have a url")
  if (typeof definition.url !== "string" || !definition.url.trim()) {
    throw invalid("MCP remote url must be a non-empty string")
  }
  if (definition.args !== undefined || environment !== undefined) {
    throw invalid("A remote MCP server cannot declare args or environment")
  }
  return {
    ...common,
    type: "remote",
    url: definition.url,
    ...(headers !== undefined ? { headers } : {}),
    ...(definition.oauth !== undefined ? { oauth: definition.oauth } : {}),
  }
}

function normalizeMcpServerOverrideFields(definition, { common, environment, headers }) {
  return {
    ...common,
    ...(definition.args !== undefined ? { args: [...definition.args] } : {}),
    ...(environment !== undefined ? { environment } : {}),
    ...(headers !== undefined ? { headers } : {}),
  }
}

/**
 * Validate and canonicalize one MCP route. Generic catalogs use command arrays;
 * host JSON adapters may opt into their command/args and env spellings.
 */
export function normalizeMcpServerDefinition(
  definition,
  { source, allowOverride = false, allowStringCommand = false } = {}
) {
  validateMcpServerShape(definition)
  const { hasCommand, hasUrl } = validateMcpServerRoute(definition, allowOverride)
  validateMcpServerArgs(definition, hasCommand)
  const shared = normalizeSharedMcpServerFields(definition, source)

  if (hasCommand) {
    return normalizeLocalMcpServerDefinition(definition, shared, allowStringCommand)
  }
  if (hasUrl) return normalizeRemoteMcpServerDefinition(definition, shared)
  return normalizeMcpServerOverrideFields(definition, shared)
}

/** Apply an enabled/args/env/headers-only override without losing its base route. */
export function mergeMcpServerOverride(base, override, { source } = {}) {
  const normalizedBase = normalizeMcpServerDefinition(base)
  const normalizedOverride = normalizeMcpServerDefinition(override, {
    source: source ?? override?.source,
    allowOverride: true,
    allowStringCommand: true,
  })
  if (normalizedOverride.command || normalizedOverride.url) return normalizedOverride

  const merged = { ...normalizedBase, ...normalizedOverride }
  delete merged.args
  if (normalizedOverride.args !== undefined) {
    if (normalizedBase.type !== "local") {
      throw invalid("Args-only MCP overrides require a local base route")
    }
    merged.command = [normalizedBase.command[0], ...normalizedOverride.args]
  }
  if (normalizedOverride.environment !== undefined && normalizedBase.type !== "local") {
    throw invalid("Env-only MCP overrides require a local base route")
  }
  if (normalizedOverride.headers !== undefined && normalizedBase.type !== "remote") {
    throw invalid("Header-only MCP overrides require a remote base route")
  }
  merged.source = source ?? override?.source ?? normalizedBase.source
  return normalizeMcpServerDefinition(merged)
}

/** Validate an entire catalog before any route can be probed or launched. */
export function validateMcpCatalog(catalog) {
  if (!plainObject(catalog)) {
    return {
      servers: {},
      errors: [{ errorCode: "INVALID_MCP_CATALOG", message: "MCP catalog must be a plain object" }],
    }
  }
  const servers = {}
  const errors = []
  for (const [name, definition] of Object.entries(catalog)) {
    try {
      servers[name] = normalizeMcpServerDefinition(definition)
    } catch (error) {
      errors.push({
        server: name,
        errorCode: error.code ?? "INVALID_MCP_SERVER",
        message: error.message,
      })
    }
  }
  return { servers, errors }
}
