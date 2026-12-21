/**
 * Pi native `lsp` tool.
 *
 * A thin host binding over the shared Core engine. Registration is deferred to
 * the real session context (`session_start`), because that is the first point
 * where Pi exposes the session id, the canonical workspace, and project trust.
 * An unproven trust level can therefore never activate a project configuration:
 * before a session exists, and in an untrusted workspace, the tool is absent.
 * Every call derives its InvocationContext from the Pi session and canonical
 * project directory — the model request never carries a principal, root, or
 * grant. Real writes need a host-issued grant *and* a proven secure mutation
 * capability, so a stock Pi host previews but never applies.
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { Type } from "typebox"

import * as core from "@omagents/core"

const POSITION = Type.Object({
  line: Type.Integer({ minimum: 0, description: "Zero-based line." }),
  character: Type.Integer({ minimum: 0, description: "Zero-based UTF-16 character offset." }),
})

const RANGE = Type.Object({ start: POSITION, end: POSITION })

const FORMAT_OPTIONS = Type.Object({
  tabSize: Type.Integer({ minimum: 0, description: "Spaces per indentation level." }),
  insertSpaces: Type.Boolean({ description: "Prefer spaces over tabs." }),
  trimTrailingWhitespace: Type.Optional(Type.Boolean()),
  insertFinalNewline: Type.Optional(Type.Boolean()),
  trimFinalNewlines: Type.Optional(Type.Boolean()),
})

const DIAGNOSTIC = Type.Object({
  range: RANGE,
  message: Type.String(),
  severity: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })),
  code: Type.Optional(Type.Union([Type.String(), Type.Integer()])),
  source: Type.Optional(Type.String()),
})

/**
 * One generic parameter surface for the shared closed request union. The union
 * itself is authoritative: the Core schema rejects an unknown field or a field
 * belonging to another action, so this schema only has to be open enough to
 * carry every legal request to that validator.
 */
const LSP_TOOL_PARAMETERS = Type.Object(
  {
    action: Type.String({
      description:
        "diagnostics | definition | type_definition | implementation | references | hover | symbols | status | capabilities | reload | format | rename | rename_file | code_actions | recovery",
    }),
    file: Type.Optional(Type.String({ description: "Absolute native path." })),
    source: Type.Optional(Type.String({ description: "Absolute native path to rename." })),
    destination: Type.Optional(Type.String({ description: "Absolute native rename target." })),
    position: Type.Optional(POSITION),
    range: Type.Optional(RANGE),
    cursor: Type.Optional(Type.String({ description: "Opaque cursor from a previous page." })),
    query: Type.Optional(Type.String({ description: "Workspace symbol query." })),
    server: Type.Optional(Type.String({ description: "Restrict to one configured server." })),
    includeDeclaration: Type.Optional(Type.Boolean()),
    newName: Type.Optional(Type.String()),
    apply: Type.Optional(
      Type.Boolean({ description: "false previews; true requires an apply token." })
    ),
    applyToken: Type.Optional(Type.String({ description: "Token from a preview response." })),
    operation: Type.Optional(Type.String({ description: "code_actions: list | select | apply." })),
    options: Type.Optional(FORMAT_OPTIONS),
    diagnostics: Type.Optional(Type.Array(DIAGNOSTIC)),
    codeActionId: Type.Optional(Type.String()),
    transactionId: Type.Optional(Type.String()),
    decision: Type.Optional(Type.String({ description: "recovery: inspect | accept | rollback." })),
  },
  {
    additionalProperties: true,
    description:
      "OmAgents LSP request. Use absolute native paths inside the workspace; the shared schema validates the exact fields for the chosen action.",
  }
)

const LSP_GRANT_REQUIREMENTS = Object.freeze({
  anyOf: Object.freeze(["lsp:mutation-grant", "lsp:recovery-grant"]),
})

export const LSP_TOOL_DESCRIPTION = [
  "Semantic code intelligence from a real language server: diagnostics, definition,",
  "type definition, implementation, references, hover, and document or workspace symbols,",
  "plus previewed format/rename/code-action workspace edits.",
  "Paths must be absolute native paths inside the current project. Reads are authorized",
  "and re-hashed at settlement, so a stale answer is reported instead of invented, and",
  "every write action returns a preview unless the host granted and proved a secure",
  "mutation capability. Text search (grep), syntax search (ast-grep/codegraph), and",
  "project lint/typecheck/tests stay the right tools outside semantic navigation.",
].join(" ")

/** A real, absolute, existing directory; never a lexical alias. */
function canonicalDirectory(value) {
  if (typeof value !== "string" || !path.isAbsolute(value)) return undefined
  try {
    const canonical = fs.realpathSync(value)
    return fs.statSync(canonical).isDirectory() ? canonical : undefined
  } catch {
    return undefined
  }
}

function requestAction(args) {
  return typeof args?.action === "string" ? args.action : "diagnostics"
}

function failure(action, code, message, details) {
  return core.lspFailurePayload(action, code, message, details)
}

function textResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    details: payload,
    isError: payload?.ok !== true,
  }
}

function trustOf(ctx) {
  try {
    if (typeof ctx?.isProjectTrusted === "function") {
      return ctx.isProjectTrusted() ? "trusted" : "untrusted"
    }
  } catch {
    return "untrusted"
  }
  return "untrusted"
}

function sessionIdOf(ctx) {
  try {
    const id = ctx?.sessionManager?.getSessionId?.()
    return typeof id === "string" && id.length > 0 ? id : undefined
  } catch {
    return undefined
  }
}

/**
 * Register the native `lsp` tool for Pi and own its engine lifetime.
 *
 * `sessionStart(ctx)` is the conditional registration point: it is called from
 * the host's `session_start` lifecycle, where `ctx.cwd` and
 * `ctx.isProjectTrusted()` are the host's real context. Nothing is registered
 * before that, so a project configuration can never activate at an unproven
 * trust level, and a workspace that resolves no server gets no tool and no
 * process. Later sessions may retry registration (for example a workspace that
 * does have a server); existing registrations stay and their per-call
 * resolution re-checks trust and configuration, failing closed on change.
 */
export function setupPiLsp(pi, options = {}) {
  const coreModule = options.core ?? core
  const env = options.env ?? process.env
  const home = options.home ?? os.homedir()
  const isSubagent = options.isSubagent ?? env.OMAGENTS_PI_ROLE === "subagent"
  const profileId = options.profileId ?? "pi"
  const report = options.report ?? (() => {})

  const evidenceFor = (trust) => ({
    // Host evidence is forwarded, never synthesized: trust is the only value
    // this adapter can prove, and a host that can attest more passes it here.
    ...(options.evidence ?? {}),
    trust,
    ...(options.commandAllowlist === undefined
      ? {}
      : { commandAllowlist: options.commandAllowlist }),
  })

  const engines = new Map()
  const replacements = new Map()
  let disposed = false
  let registered = false

  function disposeEngine(engine) {
    return Promise.resolve()
      .then(() => engine.dispose())
      .catch(() => {})
  }

  /**
   * Serialize engine replacement per canonical root. Every await is followed by
   * a disposal recheck, so a reload racing a reload (or a disposal) can neither
   * create a second engine for one root nor resurrect a disposed one.
   */
  function engineFor(root, trust, action) {
    const previous = replacements.get(root) ?? Promise.resolve()
    const attempt = previous.then(
      () => resolveEngine(root, trust, action),
      () => resolveEngine(root, trust, action)
    )
    const settled = attempt.then(
      () => {},
      () => {}
    )
    replacements.set(root, settled)
    return attempt.finally(() => {
      if (replacements.get(root) === settled) replacements.delete(root)
    })
  }

  async function resolveEngine(root, trust, action) {
    if (disposed) {
      return { failure: failure(action, "server_error", "the LSP engine is disposed") }
    }
    const evidence = evidenceFor(trust)
    let resolved
    try {
      resolved = coreModule.resolveLspConfig({ root, home, env, evidence })
    } catch {
      return {
        failure: failure(action, "configuration_invalid", "the LSP configuration is invalid"),
      }
    }
    if (resolved.servers.length === 0) {
      return {
        failure: failure(
          action,
          "not_configured",
          "no LSP server is configured or reliably detected for this workspace"
        ),
      }
    }
    const existing = engines.get(root)
    if (existing && existing.generation === resolved.generation) return { engine: existing.engine }
    if (existing) {
      engines.delete(root)
      await disposeEngine(existing.engine)
      if (disposed) {
        return { failure: failure(action, "server_error", "the LSP engine is disposed") }
      }
    }
    const current = engines.get(root)
    if (current && current.generation === resolved.generation) return { engine: current.engine }
    let engine
    try {
      engine = coreModule.createLspEngine({
        root,
        servers: resolved.servers,
        env: { base: env },
        evidence,
        config: resolved.config,
      })
    } catch {
      return { failure: failure(action, "server_error", "the LSP engine is unavailable") }
    }
    if (disposed) {
      await disposeEngine(engine)
      return { failure: failure(action, "server_error", "the LSP engine is disposed") }
    }
    void engine.recoveryOnStartup().catch(() => {})
    engines.set(root, { generation: resolved.generation, engine })
    return { engine }
  }

  function register() {
    if (registered || disposed) return registered
    if (typeof pi?.registerTool !== "function") return false
    try {
      pi.registerTool({
        name: "lsp",
        label: "LSP",
        description: LSP_TOOL_DESCRIPTION,
        parameters: LSP_TOOL_PARAMETERS,
        async execute(toolCallId, params = {}, signal, onUpdate, ctx) {
          const action = requestAction(params)
          if (disposed) {
            return textResult(failure(action, "server_error", "the LSP engine is disposed"))
          }
          const sessionId = sessionIdOf(ctx)
          if (!sessionId) {
            return textResult(
              failure(action, "unauthorized", "the lsp tool requires a real Pi session")
            )
          }
          const root = canonicalDirectory(ctx?.cwd)
          if (!root) {
            return textResult(
              failure(action, "unauthorized", "the lsp tool requires a canonical workspace", {
                reason: "workspace-root-unproven",
              })
            )
          }
          const { engine, failure: refusal } = await engineFor(root, trustOf(ctx), action)
          if (!engine) return textResult(refusal)
          if (disposed) {
            return textResult(failure(action, "server_error", "the LSP engine is disposed"))
          }
          let invocation
          try {
            invocation = coreModule.createInvocationContext({
              principal: {
                host: "pi",
                profileId,
                sessionId,
                kind: isSubagent ? "subagent" : "local",
              },
              scope: { host: "pi", profileId, parentSessionId: sessionId },
              trustedRoot: root,
            })
          } catch {
            return textResult(
              failure(action, "unauthorized", "the workspace cannot be authorized for this session")
            )
          }
          let grant
          if (typeof options.grantProvider === "function") {
            try {
              grant = await options.grantProvider({
                request: params,
                context: ctx,
                invocation,
                engine,
              })
            } catch {
              grant = undefined
            }
          }
          const grantEvidence =
            grant === undefined
              ? { lsp: {} }
              : {
                  lsp: {
                    "mutation-grant": coreModule.isLspMutationGrant(grant),
                    "recovery-grant": coreModule.isLspRecoveryGrant(grant),
                  },
                }
          const grantEvaluation = coreModule.evaluateEvidence(LSP_GRANT_REQUIREMENTS, grantEvidence)
          const result = await engine.execute(params ?? {}, {
            invocation,
            signal: signal instanceof AbortSignal ? signal : undefined,
            // A missing grant stays unknown and an unbranded value is refuted;
            // neither is promoted into authority before the engine revalidates it.
            grant: grantEvaluation.status === "supported" ? grant : undefined,
          })
          return textResult(result)
        },
      })
      registered = true
    } catch (error) {
      report("ERR_PI_LSP_TOOL", `Pi lsp tool registration failed: ${error.message}`)
    }
    return registered
  }

  /**
   * Host lifecycle hook. Uses the real session context to decide whether this
   * workspace has an LSP server under the trust the host can actually prove.
   */
  async function sessionStart(ctx) {
    if (disposed || registered) return false
    const root = canonicalDirectory(ctx?.cwd)
    if (!root) return false
    // Trust comes from the real session context only. Without a host trust
    // surface the project layer stays off, so only user configuration can
    // resolve — and no project configuration ever activates unproven.
    const trust = trustOf(ctx)
    let resolved
    try {
      resolved = coreModule.resolveLspConfig({ root, home, env, evidence: evidenceFor(trust) })
    } catch {
      return false
    }
    if (resolved.servers.length === 0) return false
    return register()
  }

  async function dispose() {
    if (disposed) return
    disposed = true
    const pending = [...engines.values()]
    engines.clear()
    await Promise.all(pending.map((entry) => disposeEngine(entry.engine)))
  }

  return {
    sessionStart,
    dispose,
    registered: () => registered,
  }
}
