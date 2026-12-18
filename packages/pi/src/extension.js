import * as core from "@omagents/core"

import { createPiBoard } from "./board.js"
import { injectContract, insertNote } from "./contract.js"
import { registerPiMcp } from "./mcp.js"
import { createChildRunner } from "./runner.js"
import { injectPath, piConfigDir, provisionBasePython } from "./runtime.js"
import { discoverPiSkillNames, materializePiSkills } from "./skills.js"
import { registerPiTools } from "./tools.js"
import { createPiWake } from "./wake.js"

/**
 * Pi extension entry. Pi calls this factory with its ExtensionAPI object.
 *
 * The extension never injects skill bodies; `resources_discover` points Pi at
 * the rendered catalog and Pi loads a body only when the model asks for it.
 * MCP registration and PATH injection happen once at load; the Python base is
 * provisioned in the background on the first session and never blocks it.
 *
 * A child session (`OMAGENTS_PI_ROLE=subagent`) still receives skills, MCP,
 * PATH, and the routing contract, but never registers Board tools or opens a
 * nested Board.
 */
export default function omagentsPiExtension(pi, options = {}) {
  const env = options.env ?? process.env
  const configDir = options.configDir ?? piConfigDir(env)
  const coreModule = options.core ?? core
  const isSubagent = env.OMAGENTS_PI_ROLE === "subagent"
  const runner = options.runner ?? createChildRunner({ env })

  let boardPromise
  let activeSessionId
  let ownershipReported = false

  function ownerLabel(board) {
    return board?.owner?.pid ? `another Pi process (pid ${board.owner.pid})` : "another process"
  }

  function ensureBoard() {
    if (isSubagent) return Promise.resolve(undefined)
    if (!boardPromise) {
      boardPromise = createPiBoard({
        core: coreModule,
        configDir,
        runner,
        clock: options.clock,
        idGenerator: options.idGenerator,
        processAlive: options.processAlive,
        onTerminal: (job) => wake.terminal(job),
      })
        .then((board) => {
          if (board.persistence === "isolated" && !ownershipReported) {
            ownershipReported = true
            console.error(
              board.lockError
                ? `[omagents] The Pi Job Board at ${board.lockPath} is unavailable (${board.lockError.message}); this session keeps its jobs in memory and never writes to that file.`
                : `[omagents] The Pi Job Board at ${board.lockPath} is owned by ${ownerLabel(board)}; this session keeps its jobs in memory and never writes to that file.`
            )
          }
          return board
        })
        .catch((error) => {
          boardPromise = undefined
          throw error
        })
    }
    return boardPromise
  }

  function currentSessionId(ctx) {
    try {
      return ctx?.sessionManager?.getSessionId?.() ?? activeSessionId
    } catch {
      return activeSessionId
    }
  }

  const wake = createPiWake({ pi, ensureBoard, currentSessionId })

  injectPath(env, options.pathDirs ? { dirs: options.pathDirs } : undefined)

  try {
    registerPiMcp(pi, { env, core: coreModule })
  } catch (error) {
    // A bad provider setting degrades MCP only; the session still starts.
    console.error(`[omagents] MCP registration failed: ${error.message}`)
  }

  pi.on("resources_discover", async (event, ctx) => {
    const cwd = event?.cwd ?? ctx?.cwd ?? process.cwd()
    let isProjectTrusted = false
    try {
      isProjectTrusted = Boolean(ctx?.isProjectTrusted?.())
    } catch {
      isProjectTrusted = false
    }
    const reservedNames = discoverPiSkillNames({
      configDir,
      home: options.home,
      cwd,
      isProjectTrusted,
    })
    const { skillPaths, failures } = materializePiSkills({
      configDir,
      core: coreModule,
      version: options.version,
      reservedNames,
    })
    for (const failure of failures) {
      console.error(`[omagents] Pi skill ${failure.id} is unavailable:`, failure.error.message)
    }
    return { skillPaths }
  })

  pi.on("session_start", async (_event, ctx) => {
    activeSessionId = currentSessionId(ctx) ?? activeSessionId
    wake.sessionStart(ctx)
    if (!isSubagent) {
      try {
        await ensureBoard()
      } catch (error) {
        console.error(`[omagents] Job Board unavailable: ${error.message}`)
      }
    }
    void provisionBasePython(
      options.ensureBaseEnvironment ? { ensure: options.ensureBaseEnvironment } : undefined
    )
  })

  pi.on("context", async (event, ctx) => {
    activeSessionId = currentSessionId(ctx) ?? activeSessionId
    wake.context(ctx)
    const withContract = injectContract(event.messages)
    let messages = withContract?.messages ?? event.messages
    let changed = Boolean(withContract)

    if (!isSubagent) {
      try {
        const board = await ensureBoard()
        const parentSessionId = currentSessionId(ctx)
        if (board && parentSessionId) {
          const block = board.contextBlock(parentSessionId)
          if (block.text) {
            messages = insertNote(messages, block.text)
            changed = true
            // The complete block is now in the request being assembled.
            board.markInjected(block.pendingIds)
            wake.delivered(ctx, block.pendingIds)
          }
        }
      } catch (error) {
        console.error(`[omagents] Job Board context unavailable: ${error.message}`)
      }
    }

    return changed ? { messages } : undefined
  })

  if (!isSubagent) {
    pi.on("agent_start", (_event, ctx) => wake.agentStart(ctx))
    pi.on("agent_settled", async (_event, ctx) => wake.agentSettled(_event, ctx))

    registerPiTools(pi, {
      core: coreModule,
      ensureBoard,
      getSessionId: () => activeSessionId,
      waitTimers: options.waitTimers,
    })

    if (typeof pi.registerCommand === "function") {
      pi.registerCommand("ps", {
        description: "Show the background Job Board for this session",
        handler: async (_args, ctx) => {
          let text = "No background tasks."
          try {
            const board = await ensureBoard()
            const parentSessionId = currentSessionId(ctx)
            if (board && parentSessionId) {
              text = board.snapshotText(parentSessionId)
              if (board.persistence === "isolated") {
                text += board.lockError
                  ? `\n\nIn-memory Job Board: ${board.lockPath} is unavailable (${board.lockError.message}), so these jobs are not persisted.`
                  : `\n\nIn-memory Job Board: ${board.lockPath} is owned by ${ownerLabel(board)}, so these jobs are not persisted.`
              }
            }
          } catch (error) {
            text = `Job Board unavailable: ${error.message}`
          }
          ctx?.ui?.notify?.(text, "info")
        },
      })
    }
  }

  pi.on("session_shutdown", async () => {
    wake.shutdown()
    const pending = boardPromise
    boardPromise = undefined
    try {
      await (await pending)?.dispose?.()
    } catch (error) {
      console.error(`[omagents] Job Board disposal failed: ${error.message}`)
    }
  })
}
