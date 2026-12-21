#!/usr/bin/env node
/**
 * Thin stdio MCP transport for the shared Core LSP engine (Codex).
 *
 * This module owns no protocol, DTO, or authorization semantics: it forwards
 * one model tool call to `createLspEngine().execute()` with a host-derived
 * InvocationContext. Authority never comes from the tool arguments.
 *
 * Host evidence is read once at process start from the environment the host
 * injected for this stdio connection, and is never re-read:
 *
 *   OMAGENTS_LSP_ATTEST          host attestation, exactly
 *                                "one-connection-one-session/v1"
 *   OMAGENTS_LSP_SESSION_ID      opaque host session served by this connection
 *   OMAGENTS_LSP_SESSION_ROLE    "primary" or "subagent" (never defaulted)
 *   OMAGENTS_LSP_WORKSPACE_ROOT  canonical absolute workspace root
 *   OMAGENTS_LSP_TRUST           "trusted" enables the project config layer
 *   OMAGENTS_LSP_COMMAND_ALLOWLIST  path-delimited approved executables for
 *                                trusted project servers (optional)
 *   OMAGENTS_LSP_HOME            user config home (default os.homedir())
 *   OMAGENTS_LSP_HOST            host label (default "codex")
 *
 * The connection id is random per process and is never read from the host.
 *
 * A functional tool is exposed only when the host explicitly attests that one
 * stdio connection serves exactly one session AND supplies a bounded session id,
 * an explicit session role, and a canonical existing workspace root AND at
 * least one LSP server resolves for that root. The attestation is the host's
 * assertion about its own process model; this transport can verify the shape and
 * the workspace, but it cannot observe how many sessions share the process, so
 * without the attestation nothing is registered and any call that still arrives
 * is a closed `unsupported` failure. This transport never synthesizes a
 * process-wide principal. Registration and `tools/list` never spawn a language
 * server; the first real call starts it lazily.
 */

import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { createInvocationContext } from "../../src/authorization.js"
import { evaluateEvidence } from "../../src/evidence.js"
import { lspToolInputSchema, resolveLspConfig } from "../../src/lsp/config.js"
import { createLspEngine, lspFailurePayload } from "../../src/lsp/engine.js"

export const LSP_MCP_SERVER_NAME = "omagents-lsp"
export const LSP_MCP_SERVER_VERSION = "1.0.0"
export const LSP_MCP_TOOL_NAME = "lsp"
/**
 * The only accepted connection-isolation attestation. A host adds this only when
 * it guarantees that the stdio process it spawns serves exactly one session;
 * any other value, and its absence, leaves the binding unproven.
 */
export const LSP_CONNECTION_ATTESTATION = "one-connection-one-session/v1"
export const LSP_EVIDENCE_ENV = Object.freeze([
  "OMAGENTS_LSP_ATTEST",
  "OMAGENTS_LSP_HOST",
  "OMAGENTS_LSP_SESSION_ID",
  "OMAGENTS_LSP_SESSION_ROLE",
  "OMAGENTS_LSP_WORKSPACE_ROOT",
  "OMAGENTS_LSP_TRUST",
  "OMAGENTS_LSP_COMMAND_ALLOWLIST",
  "OMAGENTS_LSP_HOME",
])
export const LSP_SESSION_ROLES = Object.freeze(["primary", "subagent"])

const LSP_BINDING_REQUIREMENTS = Object.freeze({
  allOf: Object.freeze([
    "lsp:connection-attestation",
    "lsp:session-binding",
    "lsp:session-role",
    "lsp:workspace-root",
  ]),
})

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-03-26", "2025-06-18", "2026-07-28"])
const DEFAULT_PROTOCOL_VERSION = "2025-06-18"
const MAX_SESSION_ID_BYTES = 256
const MAX_ALLOWLIST_ENTRIES = 16

const LSP_TOOL_DESCRIPTION = [
  "Semantic code intelligence from a real language server: diagnostics, definition,",
  "type definition, implementation, references, hover, and document or workspace symbols,",
  "plus previewed format/rename/code-action workspace edits.",
  "Paths must be absolute native paths inside the bound workspace. Reads are authorized",
  "and re-hashed at settlement, so a stale answer is reported instead of invented, and",
  "every write action returns a preview unless the host granted and proved a secure",
  "mutation capability. Text search (grep), syntax search (ast-grep/codegraph), and",
  "project lint/typecheck/tests stay the right tools outside semantic navigation.",
].join(" ")

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function negotiateProtocolVersion(requested) {
  return typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(requested)
    ? requested
    : DEFAULT_PROTOCOL_VERSION
}

function boundedSessionId(value) {
  if (typeof value !== "string" || value.length === 0) return undefined
  if (Buffer.byteLength(value, "utf8") > MAX_SESSION_ID_BYTES) return undefined
  if (/[\u0000-\u001f\u007f]/.test(value)) return undefined
  return value
}

function canonicalRoot(value) {
  if (typeof value !== "string" || value.length === 0 || !path.isAbsolute(value)) {
    return undefined
  }
  try {
    const canonical = fs.realpathSync(value)
    return fs.statSync(canonical).isDirectory() ? canonical : undefined
  } catch {
    return undefined
  }
}

function homeFor(value) {
  if (typeof value === "string" && path.isAbsolute(value)) return value
  return os.homedir()
}

/** Absolute approved executables for trusted project servers, if any. */
function commandAllowlistFor(value) {
  if (typeof value !== "string" || value.length === 0) return undefined
  const entries = value
    .split(path.delimiter)
    .filter((entry) => entry.length > 0 && path.isAbsolute(entry))
    .slice(0, MAX_ALLOWLIST_ENTRIES)
  return entries.length === 0 ? undefined : entries
}

function sessionRole(value) {
  return typeof value === "string" && LSP_SESSION_ROLES.includes(value) ? value : undefined
}

/**
 * Snapshot the host evidence for this connection. The returned object is
 * immutable for the process lifetime: a later environment change can never
 * re-scope an authorized call, and no value here is ever taken from a request.
 */
export function readLspHostEvidence(env = process.env, { home } = {}) {
  const connectionId = randomBytes(16).toString("hex")
  const host =
    typeof env?.OMAGENTS_LSP_HOST === "string" && env.OMAGENTS_LSP_HOST.length > 0
      ? env.OMAGENTS_LSP_HOST.slice(0, 32)
      : "codex"
  const attestation = env?.OMAGENTS_LSP_ATTEST
  const attested = attestation === LSP_CONNECTION_ATTESTATION
  const rawSessionId = env?.OMAGENTS_LSP_SESSION_ID
  const sessionId = boundedSessionId(rawSessionId)
  const rawRole = env?.OMAGENTS_LSP_SESSION_ROLE
  const role = sessionRole(rawRole)
  const rawRoot = env?.OMAGENTS_LSP_WORKSPACE_ROOT
  const root = canonicalRoot(rawRoot)
  const trust = env?.OMAGENTS_LSP_TRUST === "trusted" ? "trusted" : "untrusted"
  const commandAllowlist = commandAllowlistFor(env?.OMAGENTS_LSP_COMMAND_ALLOWLIST)
  const resolvedHome = homeFor(home ?? env?.OMAGENTS_LSP_HOME)
  const evaluation = evaluateEvidence(LSP_BINDING_REQUIREMENTS, {
    lsp: {
      "connection-attestation": attestation === undefined ? undefined : attested,
      "session-binding":
        sessionId !== undefined ? true : rawSessionId === undefined ? undefined : false,
      "session-role": role !== undefined ? true : rawRole === undefined ? undefined : false,
      "workspace-root": root !== undefined ? true : rawRoot === undefined ? undefined : false,
    },
  })
  // Order matters: the cheapest and most fundamental proof is reported first so
  // a host sees exactly which part of the binding contract is missing.
  const reason = !attested
    ? "connection-isolation-unproven"
    : !sessionId
      ? "host-session-binding-unproven"
      : !role
        ? "session-role-unproven"
        : !root
          ? "workspace-root-unproven"
          : undefined
  return Object.freeze({
    proven: evaluation.status === "supported",
    ...(reason === undefined ? {} : { reason }),
    evaluation,
    attested,
    host,
    sessionId,
    role,
    root,
    trust,
    home: resolvedHome,
    commandAllowlist,
    connectionId,
  })
}

/**
 * Build the only invocation this connection can ever use. It is derived from
 * the immutable host evidence snapshot, never from a request, and the claimed
 * session role survives intact: a child connection is a weaker principal.
 */
export function hostInvocation(evidence) {
  return createInvocationContext({
    principal: {
      host: evidence.host,
      profileId: `connection-${evidence.connectionId}`,
      sessionId: evidence.sessionId,
      kind: evidence.role === "subagent" ? "subagent" : "local",
    },
    scope: {
      host: evidence.host,
      profileId: `connection-${evidence.connectionId}`,
      parentSessionId: evidence.sessionId,
    },
    trustedRoot: evidence.root,
  })
}

/**
 * One MCP connection over the shared engine. The evidence snapshot is taken
 * here, so one process can only ever act for one session and one root.
 */
export function createLspMcpServer({ input, output, env = process.env, home } = {}) {
  const evidence = readLspHostEvidence(env, { home })
  let state
  let engine
  let closed = false
  let buffered = ""
  let closePromise
  const activeCalls = new Map()

  const write = (message) => {
    if (!closed) output.write(`${JSON.stringify(message)}\n`)
  }
  const respond = (id, result) => write({ jsonrpc: "2.0", id, result })
  const respondError = (id, code, message) =>
    write({ jsonrpc: "2.0", id, error: { code, message } })

  function failure(action, code, message, details) {
    return lspFailurePayload(action, code, message, details)
  }

  /**
   * Resolve the engine once per connection. An unproven binding produces no
   * functional surface; a proven binding with no resolvable server produces no
   * tool and never starts a process.
   */
  function resolveState() {
    if (state) return state
    if (!evidence.proven) {
      state = { kind: "unproven", tools: [] }
      return state
    }
    let resolved
    try {
      resolved = resolveLspConfig({
        root: evidence.root,
        home: evidence.home,
        env,
        evidence: {
          trust: evidence.trust,
          ...(evidence.commandAllowlist === undefined
            ? {}
            : { commandAllowlist: evidence.commandAllowlist }),
        },
      })
    } catch {
      state = { kind: "unavailable", tools: [] }
      return state
    }
    if (resolved.servers.length === 0) {
      state = { kind: "unavailable", tools: [] }
      return state
    }
    state = { kind: "ready", resolved, tools: [toolDefinition()] }
    return state
  }

  function engineFor(current) {
    if (engine) return engine
    engine = createLspEngine({
      root: evidence.root,
      servers: current.resolved.servers,
      env: { base: env },
      evidence: {
        trust: evidence.trust,
        host: evidence.host,
        ...(evidence.commandAllowlist === undefined
          ? {}
          : { commandAllowlist: evidence.commandAllowlist }),
      },
      config: current.resolved.config,
    })
    // Startup reconciliation classifies every durable journal without replaying
    // a mutation or notification; it never blocks the connection.
    void engine.recoveryOnStartup().catch(() => {})
    return engine
  }

  function toolDefinition() {
    return {
      name: LSP_MCP_TOOL_NAME,
      description: LSP_TOOL_DESCRIPTION,
      // The closed shared request union is the only tool input contract.
      inputSchema: lspToolInputSchema(),
    }
  }

  function requestAction(args) {
    return typeof args?.action === "string" ? args.action : "diagnostics"
  }

  async function callTool(args, signal) {
    const current = resolveState()
    if (current.kind === "unproven") {
      return failure(
        requestAction(args),
        "unsupported",
        "this connection did not prove that it serves exactly one session with a canonical workspace root",
        { reason: evidence.reason ?? "connection-isolation-unproven" }
      )
    }
    if (current.kind === "unavailable") {
      return failure(
        requestAction(args),
        "not_configured",
        "no LSP server is configured or reliably detected for the bound workspace"
      )
    }
    let invocation
    try {
      invocation = hostInvocation(evidence)
    } catch {
      return failure(
        requestAction(args),
        "unauthorized",
        "this connection cannot build a canonical workspace invocation",
        { reason: "workspace-root-unproven" }
      )
    }
    if (signal?.aborted) {
      return failure(requestAction(args), "cancelled", "the request was cancelled")
    }
    // No host grant channel exists over stdio, so apply/rollback/recovery can
    // never be authorized here; the engine reports that fail-closed state.
    return engineFor(current).execute(isObject(args) ? args : {}, { invocation, signal })
  }

  function cancelCall(entry) {
    entry.cancelled = true
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(new DOMException("The request was cancelled", "AbortError"))
    }
  }

  async function runToolCall(message) {
    const controller = new AbortController()
    const entry = { controller, cancelled: false }
    activeCalls.set(message.id, entry)
    try {
      const payload = await callTool(message.params.arguments ?? {}, controller.signal)
      if (!closed && !entry.cancelled) {
        respond(message.id, toolResult(payload))
      }
    } catch {
      if (!closed && !entry.cancelled) {
        respondError(message.id, -32603, "Internal error")
      }
    } finally {
      if (activeCalls.get(message.id) === entry) activeCalls.delete(message.id)
    }
  }

  function toolResult(payload) {
    return {
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      isError: payload?.ok !== true,
    }
  }

  function handleRequest(message) {
    if (closed) return
    switch (message.method) {
      case "initialize":
        respond(message.id, {
          protocolVersion: negotiateProtocolVersion(
            isObject(message.params) ? message.params.protocolVersion : undefined
          ),
          capabilities: { tools: {} },
          serverInfo: { name: LSP_MCP_SERVER_NAME, version: LSP_MCP_SERVER_VERSION },
        })
        return
      case "ping":
        respond(message.id, {})
        return
      case "tools/list":
        try {
          respond(message.id, { tools: resolveState().tools })
        } catch {
          respondError(message.id, -32603, "Internal error")
        }
        return
      case "tools/call": {
        if (!isObject(message.params) || typeof message.params.name !== "string") {
          respondError(message.id, -32602, "Invalid tool call parameters")
          return
        }
        if (message.params.name !== LSP_MCP_TOOL_NAME) {
          respondError(message.id, -32602, "Unknown tool")
          return
        }
        void runToolCall(message)
        return
      }
      default:
        respondError(message.id, -32601, "Method not found")
    }
  }

  function handleMessage(message) {
    if (!isObject(message)) {
      respondError(null, -32600, "Invalid Request")
      return
    }
    if (!Object.hasOwn(message, "id")) {
      if (message.method === "notifications/cancelled") {
        const entry = activeCalls.get(message.params?.requestId)
        if (entry) cancelCall(entry)
      }
      return
    }
    handleRequest(message)
  }

  function consumeLines() {
    let newline
    while (!closed && (newline = buffered.indexOf("\n")) !== -1) {
      const line = buffered.slice(0, newline).replace(/\r$/, "")
      buffered = buffered.slice(newline + 1)
      if (line.trim() === "") continue
      try {
        handleMessage(JSON.parse(line))
      } catch {
        respondError(null, -32700, "Parse error")
      }
    }
  }

  const onData = (chunk) => {
    buffered += chunk
    consumeLines()
  }

  function close() {
    if (closePromise) return closePromise
    closed = true
    for (const entry of activeCalls.values()) cancelCall(entry)
    input.off("data", onData)
    input.off("end", onInputClose)
    input.off("close", onInputClose)
    input.off("error", onInputClose)
    input.pause()
    closePromise = Promise.resolve()
      .then(() => (engine ? engine.dispose() : undefined))
      .then(
        () => {},
        () => {}
      )
    return closePromise
  }

  const onInputClose = () => {
    void close()
  }

  input.setEncoding("utf8")
  input.on("data", onData)
  input.on("end", onInputClose)
  input.on("close", onInputClose)
  input.on("error", onInputClose)

  return {
    close,
    evidence: () => evidence,
    toolNames: () => resolveState().tools.map((tool) => tool.name),
  }
}

export function runLspMcpServer({ env = process.env, home, input, output } = {}) {
  return createLspMcpServer({
    input: input ?? process.stdin,
    output: output ?? process.stdout,
    env,
    home,
  })
}

if (
  process.argv[1] &&
  fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1])
) {
  const server = runLspMcpServer()
  process.once("SIGTERM", () => {
    void server.close().catch(() => {
      process.exitCode = 1
    })
  })
}
