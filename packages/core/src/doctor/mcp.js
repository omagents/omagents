import { spawn } from "node:child_process"

import { validateMcpCatalog } from "./catalog.js"
import {
  cancellationError,
  DoctorProbeError,
  resolveProcessCommand,
  stopProcessTree,
  throwIfAborted,
  timeoutError,
} from "./process.js"
import { redactCommandArguments, sanitizeUrl } from "./redaction.js"

function presenceMap(values) {
  if (!values || typeof values !== "object") return undefined
  return Object.fromEntries(
    Object.keys(values)
      .sort()
      .map((key) => [key, Boolean(values[key])])
  )
}

/** Resolve route metadata only. Header and environment values become booleans. */
export function sanitizeMcpServers(servers, { secrets = [] } = {}) {
  const validated = validateMcpCatalog(servers ?? {})
  const sanitized = Object.entries(validated.servers).map(([name, definition]) => {
    const common = {
      name,
      ...(definition.enabled !== undefined ? { enabled: definition.enabled } : {}),
      ...(definition.source ? { source: String(definition.source) } : {}),
    }
    if (definition.type === "local") {
      return {
        ...common,
        type: "local",
        command: redactCommandArguments(definition.command, secrets),
        ...(definition.environment ? { environment: presenceMap(definition.environment) } : {}),
      }
    }
    return {
      ...common,
      type: "remote",
      url: sanitizeUrl(definition.url, secrets),
      ...(definition.oauth !== undefined ? { oauth: Boolean(definition.oauth) } : {}),
      ...(definition.headers ? { headers: presenceMap(definition.headers) } : {}),
    }
  })
  for (const error of validated.errors) {
    if (error.server) sanitized.push({ name: error.server, type: "invalid" })
  }
  return sanitized.sort((left, right) => left.name.localeCompare(right.name))
}

function protocolError(message) {
  return new DoctorProbeError("MCP_PROTOCOL_ERROR", message)
}

function protocolObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function nonBlankString(value) {
  return typeof value === "string" && value.trim().length > 0
}

function validInputSchema(value) {
  if (!protocolObject(value) || value.type !== "object") return false
  if (value.properties !== undefined) {
    if (!protocolObject(value.properties)) return false
    if (
      Object.values(value.properties).some(
        (schema) => typeof schema !== "boolean" && !protocolObject(schema)
      )
    ) {
      return false
    }
  }
  if (value.required !== undefined) {
    if (
      !Array.isArray(value.required) ||
      value.required.some((entry) => typeof entry !== "string")
    ) {
      return false
    }
    if (new Set(value.required).size !== value.required.length) return false
  }
  return true
}

function validateInitializeResult(name, initialized) {
  if (!protocolObject(initialized)) {
    throw protocolError(`MCP server ${name} returned an invalid initialize result`)
  }
  if (!nonBlankString(initialized.protocolVersion)) {
    throw protocolError(`MCP server ${name} returned no initialize protocolVersion`)
  }
  if (!protocolObject(initialized.capabilities)) {
    throw protocolError(`MCP server ${name} returned invalid initialize capabilities`)
  }
  if (
    !protocolObject(initialized.serverInfo) ||
    !nonBlankString(initialized.serverInfo.name) ||
    !nonBlankString(initialized.serverInfo.version)
  ) {
    throw protocolError(`MCP server ${name} returned invalid initialize serverInfo`)
  }
}

/** Resolve npm's JavaScript entry so Windows never needs a shell for npx. */
export function resolveMcpCommand(command, args, options = {}) {
  return resolveProcessCommand(command, args, options)
}

/** Perform only initialize, initialized notification, and tools/list on one stdio server. */
export async function probeStdioMcpServer(
  name,
  definition,
  {
    signal,
    timeoutMs = 10000,
    env = process.env,
    cwd,
    maxBufferedBytes = 1024 * 1024,
    maxLineBytes = 256 * 1024,
    maxResponseBytes = 256 * 1024,
    maxToolCount = 1024,
    maxToolMetadataBytes = 256 * 1024,
  } = {}
) {
  throwIfAborted(signal)
  if (!Array.isArray(definition.command) || definition.command.length === 0) {
    throw new TypeError(`MCP server ${name} has no stdio command`)
  }
  const [command, ...args] = resolveMcpCommand(definition.command[0], definition.command.slice(1), {
    env,
  })
  const child = spawn(command, args, {
    cwd,
    env: { ...env, ...(definition.environment ?? {}) },
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  })
  const pending = new Map()
  let nextId = 1
  let buffered = ""
  let bufferedBytes = 0
  let spawnError
  let closeError
  let protocolFailure
  let stopReason = null
  let cleanup = null

  const rejectPending = (error) => {
    for (const { reject } of pending.values()) reject(error)
    pending.clear()
  }
  const failProtocol = (error) => {
    protocolFailure ??= error
    rejectPending(protocolFailure)
  }
  const stop = (reason) => {
    if (stopReason) return
    stopReason = reason
    cleanup = stopProcessTree(child)
    rejectPending(reason)
  }

  const handleLine = (line) => {
    if (!line.trim() || protocolFailure) return
    let message
    try {
      message = JSON.parse(line)
    } catch {
      failProtocol(protocolError(`MCP server ${name} emitted invalid JSON`))
      return
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      failProtocol(protocolError(`MCP server ${name} emitted a non-object response`))
      return
    }
    const waiter = pending.get(message.id)
    if (!waiter) return
    pending.delete(message.id)
    if (message.error) {
      const error = new DoctorProbeError(
        "MCP_RPC_ERROR",
        `MCP server ${name} returned error code ${message.error.code ?? "unknown"}`
      )
      rejectPending(error)
      waiter.reject(error)
    } else {
      waiter.resolve(message.result)
    }
  }

  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk) => {
    if (protocolFailure) return
    const chunkBytes = Buffer.byteLength(chunk, "utf8")
    if (bufferedBytes + chunkBytes > maxBufferedBytes) {
      failProtocol(
        new DoctorProbeError(
          "MCP_OUTPUT_LIMIT",
          `MCP server ${name} exceeded the buffered-byte limit`
        )
      )
      return
    }
    buffered += chunk
    bufferedBytes += chunkBytes
    let newline = buffered.indexOf("\n")
    while (newline >= 0 && !protocolFailure) {
      const line = buffered.slice(0, newline).replace(/\r$/, "")
      const lineBytes = Buffer.byteLength(line, "utf8")
      if (lineBytes > maxLineBytes || lineBytes > maxResponseBytes) {
        failProtocol(
          new DoctorProbeError(
            "MCP_OUTPUT_LIMIT",
            `MCP server ${name} exceeded the response-line limit`
          )
        )
        return
      }
      handleLine(line)
      buffered = buffered.slice(newline + 1)
      bufferedBytes = Buffer.byteLength(buffered, "utf8")
      newline = buffered.indexOf("\n")
    }
    if (!protocolFailure && bufferedBytes > maxLineBytes) {
      failProtocol(
        new DoctorProbeError(
          "MCP_OUTPUT_LIMIT",
          `MCP server ${name} exceeded the incomplete-line limit`
        )
      )
    }
  })
  child.stdin.on("error", (error) => {
    spawnError ??= error
    rejectPending(error)
  })
  child.stderr.resume()
  child.on("error", (error) => {
    spawnError ??= error
    rejectPending(error)
  })
  child.on("close", (code) => {
    closeError ??= new DoctorProbeError(
      "MCP_SERVER_EXITED",
      `MCP server ${name} exited before the handshake completed (code ${code ?? "unknown"})`
    )
    rejectPending(closeError)
  })

  const request = (method, params) => {
    throwIfAborted(signal)
    if (stopReason) throw stopReason
    if (protocolFailure) throw protocolFailure
    if (spawnError) throw spawnError
    if (closeError) throw closeError
    const id = nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, method })
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (error) => {
        if (error) {
          pending.delete(id)
          reject(error)
        }
      })
    })
  }

  const onAbort = () => stop(cancellationError(signal.reason))
  signal?.addEventListener("abort", onAbort, { once: true })
  const timer = setTimeout(() => stop(timeoutError(timeoutMs)), timeoutMs)
  timer.unref?.()

  try {
    const initialized = await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "omagents-doctor", version: "1" },
    })
    validateInitializeResult(name, initialized)
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`
    )
    const listed = await request("tools/list", {})
    if (!protocolObject(listed) || !Array.isArray(listed.tools)) {
      throw protocolError(`MCP server ${name} returned no tools array`)
    }
    if (listed.tools.length > maxToolCount) {
      throw new DoctorProbeError("MCP_TOOL_LIMIT", `MCP server ${name} returned too many tools`)
    }
    let retainedBytes = 0
    const tools = listed.tools.map((tool) => {
      if (!protocolObject(tool) || !nonBlankString(tool.name)) {
        throw protocolError(`MCP server ${name} returned a tool without a valid name`)
      }
      if (!validInputSchema(tool.inputSchema)) {
        throw protocolError(`MCP server ${name} returned a tool without a valid inputSchema`)
      }
      retainedBytes += Buffer.byteLength(tool.name, "utf8")
      if (retainedBytes > maxToolMetadataBytes) {
        throw new DoctorProbeError(
          "MCP_TOOL_LIMIT",
          `MCP server ${name} exceeded retained tool metadata limits`
        )
      }
      return tool.name
    })
    return {
      name,
      status: listed.tools.length === 0 ? "unavailable" : "pass",
      ...(listed.tools.length === 0 ? { reason: "empty_tool_catalog" } : {}),
      protocolVersion: initialized.protocolVersion,
      serverInfo: {
        name: initialized.serverInfo.name,
        version: initialized.serverInfo.version,
      },
      toolCount: listed.tools.length,
      tools: tools.sort(),
    }
  } catch (error) {
    if (stopReason) throw stopReason
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", onAbort)
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
    await (cleanup ?? stopProcessTree(child))
    pending.clear()
    buffered = ""
  }
}

export function createStdioMcpDeepProbe({ servers, env, cwd, offline = true } = {}) {
  const probeEnv = offline
    ? { ...(env ?? process.env), npm_config_offline: "true", npm_config_update_notifier: "false" }
    : env
  return async ({ signal, timeoutMs }) => {
    const validated = validateMcpCatalog(servers ?? {})
    if (validated.errors.length > 0) {
      return {
        status: "fail",
        evidence: {
          reason: "malformed_mcp_catalog",
          errors: validated.errors,
          servers: validated.errors
            .filter((error) => error.server)
            .map((error) => ({ name: error.server, status: "fail", errorCode: error.errorCode })),
        },
        remediation:
          "Correct every MCP definition before any initialize/tools/list probe is launched.",
      }
    }
    const entries = Object.entries(validated.servers).sort(([left], [right]) =>
      left.localeCompare(right)
    )
    if (entries.length === 0) {
      return {
        status: "unavailable",
        evidence: { reason: "empty_mcp_catalog", servers: [] },
        remediation: "Resolve a non-empty host-effective MCP catalog before deep probing.",
      }
    }
    const results = []
    for (const [name, definition] of entries) {
      throwIfAborted(signal)
      if (definition?.enabled === false) {
        results.push({ name, status: "not_checked", reason: "disabled" })
        continue
      }
      if (!definition || typeof definition !== "object" || Array.isArray(definition)) {
        results.push({
          name,
          status: "fail",
          errorCode: "MCP_INVALID_DEFINITION",
          message: "MCP server definition must be an object",
        })
        continue
      }
      if (definition.type === "remote") {
        results.push({
          name,
          status: "not_checked",
          reason: "remote_requires_online_native_probe",
        })
        continue
      }
      try {
        results.push(
          await probeStdioMcpServer(name, definition, { signal, timeoutMs, env: probeEnv, cwd })
        )
      } catch (error) {
        if (error.code === "DOCTOR_CANCELLED") throw error
        if (error.code === "DOCTOR_TIMEOUT") throw error
        results.push({
          name,
          status: error.fallbackAvailable || error.code === "ENOENT" ? "unavailable" : "fail",
          errorCode: error.code ?? "MCP_PROBE_FAILED",
          message: error.message,
        })
      }
    }
    const statuses = new Set(results.map((result) => result.status))
    const status = statuses.has("fail")
      ? "fail"
      : statuses.has("unavailable")
        ? "unavailable"
        : statuses.size === 1 && statuses.has("not_checked")
          ? "not_checked"
          : statuses.has("not_checked")
            ? "warn"
            : "pass"
    return {
      status,
      evidence: { operation: "initialize/tools/list", servers: results },
      remediation:
        status === "pass"
          ? null
          : "Only MCP initialization and tool listing were attempted; no MCP tool was called.",
    }
  }
}
