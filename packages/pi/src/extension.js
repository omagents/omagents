import path from "node:path"

import * as core from "@omagents/core"

import { createPiBoard } from "./board.js"
import {
  appendPolicyToSystemPrompt,
  buildPiContract,
  CONTRACT_MARKER,
  injectContract,
  insertNote,
  PI_CONTRACT_VERSION,
} from "./contract.js"
import { createDiagnostics } from "./diagnostics.js"
import { setupPiLsp } from "./lsp.js"
import { registerPiMcp } from "./mcp.js"
import { createChildRunner } from "./runner.js"
import {
  injectPath,
  piConfigDir,
  provisionBasePython,
  resolvePiCapabilities,
  resolvePiHostVersion,
} from "./runtime.js"
import { discoverPiSkillNames, materializePiSkills } from "./skills.js"
import { createPiResearch } from "./research.js"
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
  const hostVersion = options.hostVersion ?? resolvePiHostVersion(env)

  const research = isSubagent
    ? undefined
    : createPiResearch({
        core: coreModule,
        ensureBoard: () => ensureBoard(),
        getSessionId: () => activeSessionId,
        configDir,
        env,
        clock: options.clock,
        engine: options.researchEngine,
        scriptsDir: options.researchScriptsDir,
        report: (code, message) => note(code, message),
      })

  let boardPromise
  let boardFailure
  let activeSessionId
  // Degradations are recorded, never printed: Pi draws stderr above the TUI
  // before the first frame, so a supported-but-degraded state would only flash
  // past the user. The footer, `/ps`, `parallel_status`, and the doctor carry
  // the same information where it can be read and acted on.
  const diagnostics = createDiagnostics()
  let statusCtx
  // Request-manifest evidence: what this process really exposed, never a claim.
  // `null` means unproven, which the manifest reports as `unknown`.
  let skillEvidence
  let registeredMcpServers = null

  /** Record one degradation and refresh the ambient footer chip. */
  function note(code, message, options = {}) {
    if (diagnostics.record(code, message, options)) syncStatus()
  }

  /**
   * Render the current diagnostics into Pi's footer status. `undefined` clears
   * the chip, so a healthy session shows nothing at all.
   */
  function syncStatus(ctx = statusCtx) {
    if (ctx !== undefined) statusCtx = ctx
    const ui = statusCtx?.ui
    if (!ui || typeof ui.setStatus !== "function") return
    if (statusCtx?.hasUI === false) return
    try {
      ui.setStatus("omagents", diagnostics.statusText())
    } catch {
      // A footer that cannot render never affects the session.
    }
  }

  /** Runtime capability evidence for this process, never a static version claim. */
  function capabilitiesFor(boardEvidence) {
    return resolvePiCapabilities({
      hostVersion,
      board: boardEvidence,
      trust: options.trust,
      supervisorCapabilities: runner.supervisorCapabilities,
      ...(options.platform === undefined ? {} : { platform: options.platform }),
    })
  }

  function unavailableBoardError() {
    const error = new Error(boardFailure.message)
    error.code = boardFailure.code
    error.version = boardFailure.version
    error.capabilities = boardFailure.capabilities
    return error
  }

  /**
   * A latched future-version refusal is recorded once, when it is latched. The
   * session/context wrappers still surface the sanitized model/tool diagnostics,
   * and the refusal itself stays visible through the footer and `/ps`.
   */
  function reportBoardFailure(error) {
    if (boardFailure !== undefined && error?.code === boardFailure.code) return
    note(
      "ERR_PI_BOARD_UNAVAILABLE",
      `Job Board unavailable: ${error?.message ?? "unknown failure"}`,
      {
        severity: "error",
        status: "board: unavailable",
      }
    )
  }

  function ensureBoard() {
    if (isSubagent) return Promise.resolve(undefined)
    // A newer durable snapshot is not corrupt and cannot be adopted: the
    // failure is latched so no later attempt re-reads, rewrites, launches, or
    // replays anything from it. Ordinary I/O failures stay retryable.
    if (boardFailure) return Promise.reject(unavailableBoardError())
    if (!boardPromise) {
      boardPromise = createPiBoard({
        core: coreModule,
        configDir,
        runner,
        hostVersion,
        supervisorCapabilities: runner.supervisorCapabilities,
        clock: options.clock,
        idGenerator: options.idGenerator,
        // The Board reports internal failures through the same channel as every
        // other degradation instead of printing them above the TUI.
        report: (code, message) => note(code, message),
        onTerminal: (job) => {
          wake.terminal(job)
          research?.terminal(job)
        },
      })
        .then((board) => {
          if (board.persistence === "isolated") {
            const reason = board.lockError?.code
            const message =
              reason === "ERR_PI_BOARD_RECOVERY_REQUIRED"
                ? "The profile Board Service needs explicit recovery before it can admit mutations, so this session keeps its jobs in memory instead of writing the shared Board. Jobs still run; run /ps for details, stop every Pi session, run omagents-pi-doctor --repair --yes, and restart Pi."
                : reason === "ERR_PI_BOARD_IN_MEMORY"
                  ? "The profile Board Service is not admitting durable operations (another writer or an unresolved state), so this session keeps its jobs in memory instead of writing the shared Board. Jobs still run; run /ps for details."
                  : `The profile Board Service could not be opened (${board.lockError?.message ?? "unknown failure"}). Jobs still run, but this session keeps them in memory and never writes the profile Board.`
            note(reason ?? "ERR_PI_BOARD_UNWRITABLE", message, {
              status: "board: in-memory",
              detail: { lockPath: board.lockPath, owner: board.owner ?? null },
            })
          }
          return board
        })
        .catch((error) => {
          boardPromise = undefined
          if (coreModule.isUnsupportedJobSnapshotVersionError?.(error)) {
            const described = coreModule.describeUnsupportedJobSnapshot(error)
            boardFailure = {
              ...described,
              capabilities: capabilitiesFor({ status: "unsupported" }),
            }
            note("ERR_PI_BOARD_UNSUPPORTED_VERSION", described.message, {
              severity: "error",
              status: "board: unavailable",
            })
            throw unavailableBoardError()
          }
          throw error
        })
    }
    return boardPromise
  }

  /**
   * Publish request-manifest evidence for the request that was just assembled.
   * The note stays at the request tail, the contract is only hashed, and a
   * broken observer can never fail the model request.
   */
  function observeRequestManifest(ctx, messages, { capabilities, boardNote }) {
    const observe = options.onRequestManifest
    if (typeof observe !== "function") return
    if (typeof coreModule.fingerprintRequestManifest !== "function") return
    try {
      const manifest = coreModule.fingerprintRequestManifest({
        host: "pi",
        hostVersion,
        capabilities,
        cwd: path.resolve(ctx?.cwd ?? process.cwd()),
        contract: {
          marker: CONTRACT_MARKER,
          version: PI_CONTRACT_VERSION,
          text: buildPiContract(),
        },
        board: {
          placement: "request-tail",
          text: boardNote,
          messageIndex: messages.length - 1,
          messageCount: messages.length,
        },
        messages,
        skills: skillEvidence,
        mcp: registeredMcpServers === null ? undefined : { servers: registeredMcpServers },
      })
      observe(manifest)
    } catch {
      // Observation failures stay out of the request path.
    }
  }

  function currentSessionId(ctx) {
    try {
      return ctx?.sessionManager?.getSessionId?.() ?? activeSessionId
    } catch {
      return activeSessionId
    }
  }

  const wake = createPiWake({
    pi,
    ensureBoard,
    currentSessionId,
    report: (code, message) => note(code, message),
  })

  injectPath(env, options.pathDirs ? { dirs: options.pathDirs } : undefined)

  // Report the minimized environment by name only: a removed loader hook is
  // exactly the kind of implicit inheritance a child must not receive, and the
  // variable values never appear in a log line.
  const removedHooks = [
    ...new Set(
      [...(runner.environment?.child ?? []), ...(runner.environment?.supervisor ?? [])]
        .filter((entry) => entry.reason === "dangerous")
        .map((entry) => entry.name)
    ),
  ]
  if (removedHooks.length > 0) {
    note(
      "ERR_PI_CHILD_ENV_REDACTED",
      `Child Pi sessions do not inherit these implicit loader hooks: ${removedHooks.join(", ")}`,
      { severity: "info" }
    )
  }

  try {
    // Without the host registration surface, or after an aggregate failure, the
    // final server set is unproven and must stay `unknown`.
    if (typeof pi?.registerMcpServer === "function") {
      const names = registerPiMcp(pi, { env, core: coreModule })
      registeredMcpServers = Array.isArray(names) ? names : null
    }
  } catch (error) {
    registeredMcpServers = null
    // A bad provider setting degrades MCP only; the session still starts.
    note("ERR_PI_MCP_REGISTRATION", `MCP registration failed: ${error.message}`, {
      status: "mcp: degraded",
    })
  }

  // The shared LSP tool is registered from the real session lifecycle rather
  // than at extension load: only then are the session id, the canonical
  // workspace, and project trust available. A workspace with no server gets no
  // tool and no process, and a project configuration never activates before the
  // session proves trust. A child session keeps read capability under a
  // strictly weaker principal.
  const lsp = setupPiLsp(pi, {
    core: coreModule,
    env,
    home: options.home,
    profileId: options.profileId,
    isSubagent,
    commandAllowlist: options.lspCommandAllowlist,
    evidence: options.lspEvidence,
    grantProvider: options.lspGrantProvider,
    report: (code, message) => note(code, message),
  })
  const disposeLsp = () => lsp.dispose()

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
    const { skillPaths, failures, skipped } = materializePiSkills({
      configDir,
      core: coreModule,
      version: options.version,
      reservedNames,
    })
    // Count only successfully exposed catalog entries: reserved names are
    // skipped and failed materializations are removed from the catalog.
    let skillCount
    try {
      skillCount =
        coreModule.listSkillDefinitions({ host: "pi" }).length - skipped.length - failures.length
    } catch {
      skillCount = undefined
    }
    skillEvidence = { version: options.version, count: skillCount }
    for (const failure of failures) {
      note(
        `ERR_PI_SKILL_${failure.id.toUpperCase().replaceAll("-", "_")}`,
        `Pi skill ${failure.id} is unavailable: ${failure.error.message}`
      )
    }
    return { skillPaths }
  })

  pi.on("session_start", async (_event, ctx) => {
    activeSessionId = currentSessionId(ctx) ?? activeSessionId
    syncStatus(ctx)
    wake.sessionStart(ctx)
    try {
      await lsp.sessionStart(ctx)
    } catch (error) {
      // LSP failures never affect skills, MCP, the Board, or startup.
      note("ERR_PI_LSP_SESSION", `LSP registration failed: ${error.message}`)
    }
    if (!isSubagent) {
      try {
        await ensureBoard()
      } catch (error) {
        reportBoardFailure(error)
      }
    }
    void provisionBasePython({
      ...(options.ensureBaseEnvironment ? { ensure: options.ensureBaseEnvironment } : {}),
      report: (code, message) => note(code, message, { status: "python: needs repair" }),
    })
  })

  // Pi exposes a real system channel, so the base-tool policy lives there
  // instead of inside a user message. Chained and idempotent: an unchanged
  // prompt keeps the cached prefix.
  pi.on("before_agent_start", async (event) => {
    if (typeof event?.systemPrompt !== "string") return undefined
    const systemPrompt = appendPolicyToSystemPrompt(event.systemPrompt)
    return systemPrompt === event.systemPrompt ? undefined : { systemPrompt }
  })

  // Enforce the wait rule at the tool boundary. A prompt-only prohibition was
  // already shown to fail: the model knows what not to do and falls back to a
  // fixed sleep when the thing it waits on is not a Board lane.
  pi.on("tool_call", async (event) => {
    let verdict
    try {
      verdict = core.assessToolCallWait({ toolName: event?.toolName, input: event?.input })
    } catch {
      // A guard that cannot decide never blocks a call.
      return undefined
    }
    if (!verdict) return undefined
    return { block: true, reason: verdict.reason }
  })

  pi.on("context", async (event, ctx) => {
    activeSessionId = currentSessionId(ctx) ?? activeSessionId
    wake.context(ctx)
    const withContract = injectContract(event.messages)
    let messages = withContract?.messages ?? event.messages
    let changed = Boolean(withContract)
    let capabilities = isSubagent ? capabilitiesFor({ status: "inline" }) : undefined
    let boardNote = ""

    if (!isSubagent) {
      try {
        const board = await ensureBoard()
        capabilities = board?.capabilities ?? capabilities
        const parentSessionId = currentSessionId(ctx)
        if (board && parentSessionId) {
          const block = await board.contextBlock(parentSessionId)
          if (block.text) {
            messages = insertNote(messages, block.text)
            changed = true
            boardNote = block.text
            // The complete block is now in the request being assembled.
            await board.markInjected(block.pendingIds)
            wake.delivered(ctx, block.pendingIds)
          }
        }
      } catch (error) {
        // The latched refusal was recorded once at latch time.
        if (boardFailure === undefined || error?.code !== boardFailure.code) {
          note("ERR_PI_BOARD_CONTEXT", `Job Board context unavailable: ${error.message}`)
        }
      }
    }

    observeRequestManifest(ctx, messages, { capabilities, boardNote })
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
      diagnostics,
    })
    research?.registerTools(pi)

    if (typeof pi.registerCommand === "function") {
      pi.registerCommand("ps", {
        description: "Show the background Job Board for this session",
        handler: async (_args, ctx) => {
          let text = "No background tasks."
          try {
            const board = await ensureBoard()
            const parentSessionId = currentSessionId(ctx)
            if (board && parentSessionId) {
              text = await board.snapshotText(parentSessionId)
              if (board.persistence === "isolated") {
                text +=
                  "\n\nIn-memory Job Board: the profile Board Service is unavailable or not admitting mutations, so these jobs are not persisted; see the persistence capability health below."
              }
            }
          } catch (error) {
            text = `Job Board unavailable: ${
              typeof coreModule.sanitizePublicText === "function"
                ? coreModule.sanitizePublicText(error.message)
                : "the Job Board is unavailable"
            }`
          }
          const details = diagnostics.describe()
          ctx?.ui?.notify?.(details ? `${text}\n\n${details}` : text, "info")
        },
      })
    }
  }

  pi.on("session_shutdown", async () => {
    wake.shutdown()
    try {
      await disposeLsp()
    } catch (error) {
      note("ERR_PI_LSP_DISPOSAL", `LSP disposal failed: ${error.message}`)
    }
    const pending = boardPromise
    boardPromise = undefined
    try {
      await (await pending)?.dispose?.()
    } catch (error) {
      note("ERR_PI_BOARD_DISPOSAL", `Job Board disposal failed: ${error.message}`)
    }
    syncStatus()
  })
}
