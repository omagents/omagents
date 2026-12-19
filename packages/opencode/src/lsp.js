/**
 * OpenCode V2 native `lsp` tool.
 *
 * The tool exists only when a real server was resolved (a user/trusted-project
 * entry or a verified TypeScript layout). Registration starts no process; the
 * first call initializes the server lazily. Every call derives an
 * InvocationContext from the host session and the canonical project directory,
 * because the model-supplied request never carries a principal, root, or grant.
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

let core
try {
  core = await import("@omagents/core")
} catch {
  core = await import("../../core/src/index.js")
}
const {
  createInvocationContext,
  createLspEngine,
  LSP_ACTIONS,
  lspToolInputSchema,
  resolveLspConfig,
} = core
const ACTION_SET = new Set(LSP_ACTIONS)

const HOST = "opencode-v2"

const LSP_TOOL_DESCRIPTION = [
  "Semantic code intelligence from a real language server: diagnostics, definition,",
  "type definition, implementation, references, hover, and document or workspace symbols.",
  "Paths must be absolute native paths inside the current project. Reads are ",
  "authorized and re-hashed at settlement, so a stale answer is reported instead of ",
  "invented. Text search (grep), syntax search (ast-grep/codegraph), and project ",
  "lint/typecheck/tests stay the right tools outside semantic navigation.",
].join(" ")

function sessionIdFrom(context) {
  const id =
    context?.sessionID ??
    context?.session?.id ??
    context?.session?.sessionID ??
    context?.info?.sessionID
  return typeof id === "string" && id.length > 0 ? id : undefined
}

function requestAction(args) {
  return typeof args?.action === "string" && ACTION_SET.has(args.action)
    ? args.action
    : "diagnostics"
}

function unauthorized(args) {
  return {
    schemaVersion: 1,
    action: requestAction(args),
    ok: false,
    error: {
      code: "unauthorized",
      message: "the lsp tool requires a real session-scoped host invocation",
      retryable: false,
    },
  }
}

function toolResult(payload) {
  return { content: JSON.stringify(payload, null, 2) }
}

async function executeLspTool(engine, args, context, { root, profileId, grantProvider }) {
  const sessionId = sessionIdFrom(context)
  if (!sessionId) return toolResult(unauthorized(args))
  let invocation
  try {
    invocation = createInvocationContext({
      principal: { host: HOST, profileId, sessionId, kind: "local" },
      scope: { host: HOST, profileId, parentSessionId: sessionId },
      trustedRoot: root,
    })
  } catch {
    return toolResult(unauthorized(args))
  }
  const signal = context?.signal instanceof AbortSignal ? context.signal : undefined
  let grant
  if (typeof grantProvider === "function") {
    try {
      grant = await grantProvider({
        request: args,
        context,
        invocation,
        engine,
      })
    } catch {
      grant = undefined
    }
  }
  const result = await engine.execute(args, { invocation, signal, grant })
  return toolResult(result)
}

/**
 * Register the native `lsp` tool for one OpenCode V2 context. Returns an async
 * disposer that shuts the engine down; a context with no resolved server gets a
 * no-op disposer and no tool.
 */
export async function setupOpenCodeLsp(ctx, overrides = {}) {
  if (!ctx || typeof ctx.tool?.transform !== "function") return async () => {}
  const directory =
    overrides.directory ?? ctx.location?.project?.directory ?? ctx.location?.directory
  if (typeof directory !== "string" || !path.isAbsolute(directory)) return async () => {}
  let root = path.resolve(directory)
  try {
    root = fs.realpathSync(root)
  } catch {
    // Keep the resolved directory; a missing root simply resolves no server.
  }
  const home = overrides.home ?? ctx.omagents?.home ?? os.homedir()
  const evidence = overrides.evidence ?? ctx.omagents?.lspEvidence ?? {}

  let resolved
  try {
    resolved = resolveLspConfig({ root, home, env: process.env, evidence })
  } catch {
    return async () => {}
  }
  if (resolved.servers.length === 0) return async () => {}

  let engine
  try {
    engine = createLspEngine({
      root,
      servers: resolved.servers,
      env: { base: process.env },
      evidence,
      config: resolved.config,
      ...(overrides.limits === undefined ? {} : { limits: overrides.limits }),
      ...(overrides.transactionFault === undefined
        ? {}
        : { transactionFault: overrides.transactionFault }),
    })
  } catch {
    return async () => {}
  }

  // Startup reconciliation classifies every durable journal without replaying a
  // mutation or notification. It is background work and never blocks load.
  void engine.recoveryOnStartup().catch((error) => {
    console.error("[omagents] OpenCode LSP startup reconciliation failed:", error.message)
  })

  const profileId =
    overrides.profileId ?? ctx.omagents?.profileId ?? `opencode-${resolved.generation.slice(0, 16)}`
  try {
    await ctx.tool.transform((editor) => {
      try {
        editor.add({
          name: "lsp",
          description: LSP_TOOL_DESCRIPTION,
          input: lspToolInputSchema(),
          execute: (args, context) =>
            executeLspTool(engine, args, context, {
              root,
              profileId,
              grantProvider: overrides.grantProvider,
            }),
        })
      } catch (error) {
        console.error("[omagents] OpenCode lsp tool registration failed:", error.message)
      }
    })
  } catch (error) {
    console.error("[omagents] OpenCode lsp tool registration failed:", error.message)
    await engine.dispose()
    return async () => {}
  }

  if (typeof overrides.onEngine === "function") {
    try {
      overrides.onEngine(engine)
    } catch {
      // A host observation callback never fails tool registration.
    }
  }

  const dispose = async () => {
    await engine.dispose()
  }
  // The host writethrough hook is a deliberate, bounded integration surface:
  // it records an external write only after re-reading and hashing the file.
  dispose.engine = engine
  dispose.noteWritethrough = (filePath, options = {}) => engine.noteWritethrough(filePath, options)
  dispose.recoveryOnStartup = () => engine.recoveryOnStartup()
  return dispose
}

export { lspToolInputSchema }
