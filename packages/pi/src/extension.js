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
import { registerPiFileHistory } from "./file-history.js"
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
import { formatTranscriptEntry, sliceTranscript } from "./transcript.js"
import { registerPiTools } from "./tools.js"
import { boundedPlainText, createHistoryComponent, createWidgetComponent } from "./viewer.js"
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
  let currentBoard
  let sessionCtx
  let pinnedJobId
  let pinnedSessionId
  let pinnedCache = { jobId: undefined, lines: [], reason: undefined }
  let widgetMounted = false
  let widgetComponent
  let widgetTui
  let widgetTheme
  let widgetTimer
  let widgetFrame = 0
  let widgetActiveSessionId
  let boardSubscriptions = []
  let observedJobStates = new Map()
  let retainedTerminalIds = []
  let openHistory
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

  const TERMINAL_STATES = new Set(["completed", "failed", "cancelled", "interrupted"])
  const ACTIVE_STATES = new Set(["running", "cancelling"])
  const widgetTimers = options.waitTimers ?? globalThis

  function canUseUi(ctx, method) {
    return ctx?.mode === "tui" && ctx?.hasUI !== false && typeof ctx?.ui?.[method] === "function"
  }

  function parentInvocationFor(board, parentSessionId) {
    const profileId = board?.board?.profileId ?? board?.profileId
    if (!parentSessionId || !profileId) return undefined
    if (typeof coreModule.createInvocationContext !== "function") return undefined
    return coreModule.createInvocationContext({
      principal: {
        host: "pi",
        profileId,
        sessionId: parentSessionId,
        kind: "local",
      },
      scope: { host: "pi", profileId, parentSessionId },
    })
  }

  function publicJobFor(core, invocation, job) {
    const project = typeof core?.view === "function" ? core.view : core?.toPublicJobDto
    if (!job || !invocation || typeof project !== "function") return undefined
    try {
      return project(job, invocation, { now: Date.now() })
    } catch {
      return undefined
    }
  }

  async function resolveJobRef(board, parentSessionId, ref) {
    await board.board.refresh?.()
    const invocation = parentInvocationFor(board, parentSessionId)
    if (!invocation) return undefined
    const job = board.board.get(ref)
    if (!job) return undefined
    const dto = publicJobFor(coreModule, invocation, job)
    if (!dto) return undefined
    return { job, dto, invocation }
  }

  function transcriptLinesFor(result) {
    return Array.isArray(result?.entries)
      ? result.entries.map((entry) => formatTranscriptEntry(entry))
      : []
  }

  function observeJobs(board) {
    if (!board || !activeSessionId) return
    const jobs = board.board.list({ parentSessionId: activeSessionId })
    for (const job of jobs) {
      const previous = observedJobStates.get(job.id)
      observedJobStates.set(job.id, job.executionState)
      if (TERMINAL_STATES.has(job.executionState) && ACTIVE_STATES.has(previous)) {
        retainedTerminalIds = [...retainedTerminalIds.filter((id) => id !== job.id), job.id].slice(
          -3
        )
      }
    }
    if (observedJobStates.size > 256) {
      const visible = new Set(jobs.map((job) => job.id))
      for (const id of observedJobStates.keys()) {
        if (!visible.has(id)) observedJobStates.delete(id)
      }
    }
  }

  function attachBoardWatchers(board) {
    if (boardSubscriptions.length > 0) return
    if (typeof board.board?.subscribe === "function") {
      boardSubscriptions.push(
        board.board.subscribe(() => {
          observeJobs(board)
          syncWidget()
        })
      )
    }
    if (typeof board.subscribeActivity === "function") {
      boardSubscriptions.push(
        board.subscribeActivity(() => {
          syncWidget()
        })
      )
    }
  }

  function detachBoardWatchers() {
    for (const unsubscribe of boardSubscriptions) {
      try {
        unsubscribe?.()
      } catch {
        // Listener cleanup stays best-effort.
      }
    }
    boardSubscriptions = []
  }

  function stopWidgetTimer() {
    if (widgetTimer === undefined) return
    widgetTimers.clearInterval(widgetTimer)
    widgetTimer = undefined
  }

  function startWidgetTimer() {
    if (widgetTimer !== undefined) return
    widgetTimer = widgetTimers.setInterval(() => {
      widgetFrame += 1
      try {
        widgetTui?.requestRender?.()
      } catch {
        // A render request failure never changes the transcript.
      }
    }, 250)
    widgetTimer?.unref?.()
  }

  function teardownWidget() {
    stopWidgetTimer()
    if (widgetMounted) {
      const ui = sessionCtx?.ui ?? statusCtx?.ui
      try {
        ui?.setWidget?.("omagents", undefined)
      } catch {
        // Clearing a widget never affects the session.
      }
    }
    widgetMounted = false
    try {
      widgetComponent?.dispose?.()
    } catch {
      // Component disposal is best-effort.
    }
    widgetComponent = undefined
    widgetTui = undefined
    widgetTheme = undefined
    widgetActiveSessionId = undefined
  }

  function pinnedTranscriptLines(board, job) {
    const handle = board?.liveTranscript?.(job.id)
    if (handle) {
      const slice = sliceTranscript(handle.snapshot(), { tail: 8 })
      return slice.entries.map((entry) => formatTranscriptEntry(entry))
    }
    if (pinnedCache.jobId === job.id) return pinnedCache.lines
    return []
  }

  function pinnedTranscriptReason(board, job) {
    const status = board?.transcriptStatusFor?.(job)
    if (status && status.available === false) return status.reason
    if (pinnedCache.jobId === job.id && pinnedCache.reason) return pinnedCache.reason
    return undefined
  }

  function buildWidgetModel() {
    const board = currentBoard
    const model = { frame: widgetFrame, active: [], retained: [], pinned: undefined }
    if (!board || !activeSessionId) return model
    const jobs = board.board.list({ parentSessionId: activeSessionId })
    const now = typeof board.board.now === "function" ? board.board.now() : Date.now()
    const toModel = (job, withActivity) => {
      const end = Number.isFinite(job.terminalAt) ? job.terminalAt : now
      const elapsedSeconds = Math.max(0, Math.round((end - Number(job.launchedAt ?? now)) / 1000))
      const entry = {
        id: job.id,
        alias: job.alias,
        executionState: job.executionState,
        elapsedSeconds,
      }
      if (withActivity) {
        const activity = board.activityFor?.(job.id, 120)
        if (activity) entry.activity = activity
      }
      return entry
    }
    for (const job of jobs) {
      if (ACTIVE_STATES.has(job.executionState)) {
        model.active.push({ ...toModel(job, true), pinned: job.id === pinnedJobId })
      } else if (retainedTerminalIds.includes(job.id)) {
        model.retained.push(toModel(job, false))
      }
    }
    if (pinnedJobId && pinnedSessionId === activeSessionId) {
      const pinnedJob = jobs.find((job) => job.id === pinnedJobId) ?? board.board.get(pinnedJobId)
      if (pinnedJob && pinnedJob.parentSessionId === activeSessionId) {
        model.pinned = {
          ...toModel(pinnedJob, false),
          entries: pinnedTranscriptLines(board, pinnedJob),
          reason: pinnedTranscriptReason(board, pinnedJob),
        }
      }
    }
    return model
  }

  async function refreshPinnedCache(board) {
    if (!pinnedJobId || pinnedSessionId !== activeSessionId) {
      pinnedCache = { jobId: undefined, lines: [], reason: undefined }
      return
    }
    const job = board.board.get(pinnedJobId)
    if (!job || job.parentSessionId !== activeSessionId) return
    const handle = board.liveTranscript?.(job.id)
    if (handle) return
    const invocation = parentInvocationFor(board, activeSessionId)
    if (!invocation) return
    const result = await board.readTranscript(job, invocation, { tail: 8 })
    if (pinnedJobId !== job.id) return
    pinnedCache = result?.available
      ? { jobId: job.id, lines: transcriptLinesFor(result), reason: undefined }
      : {
          jobId: job.id,
          lines: [],
          reason: result?.reason ?? "no transcript is available",
        }
  }

  function syncWidget(ctx) {
    if (isSubagent) return
    const uiCtx = ctx?.ui ? ctx : sessionCtx?.ui ? sessionCtx : statusCtx
    if (!canUseUi(uiCtx, "setWidget")) {
      stopWidgetTimer()
      return
    }
    if (widgetMounted && widgetActiveSessionId !== activeSessionId) {
      teardownWidget()
    }
    const model = buildWidgetModel()
    const shouldMount =
      model.active.length > 0 || model.retained.length > 0 || Boolean(model.pinned)
    if (!shouldMount) {
      if (widgetMounted) {
        try {
          uiCtx.ui.setWidget("omagents", undefined)
        } catch {
          // Clearing a widget never affects the session.
        }
        widgetMounted = false
        stopWidgetTimer()
        try {
          widgetComponent?.dispose?.()
        } catch {
          // Component disposal is best-effort.
        }
        widgetComponent = undefined
        widgetTui = undefined
        widgetTheme = undefined
        widgetActiveSessionId = undefined
      }
      return
    }
    if (!widgetMounted) {
      widgetActiveSessionId = activeSessionId
      widgetMounted = true
      widgetFrame = 0
      const factory = (tui, theme) => {
        widgetTui = tui
        widgetTheme = theme
        widgetComponent = createWidgetComponent({ tui, theme, getModel: buildWidgetModel })
        return widgetComponent
      }
      try {
        uiCtx.ui.setWidget("omagents", factory)
      } catch {
        widgetMounted = false
        widgetComponent = undefined
        widgetTui = undefined
        widgetActiveSessionId = undefined
        return
      }
    } else {
      try {
        widgetTui?.requestRender?.()
      } catch {
        // A render request failure never changes the transcript.
      }
    }
    if (model.active.length > 0) startWidgetTimer()
    else stopWidgetTimer()
  }

  function clearRetainedTerminals() {
    retainedTerminalIds = []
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
          currentBoard = board
          attachBoardWatchers(board)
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
          syncWidget()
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
    const nextSessionId = currentSessionId(ctx) ?? activeSessionId
    if (nextSessionId !== activeSessionId) {
      teardownWidget()
      clearRetainedTerminals()
      observedJobStates.clear()
      pinnedJobId = undefined
      pinnedSessionId = undefined
      pinnedCache = { jobId: undefined, lines: [], reason: undefined }
      try {
        openHistory?.component?.close?.()
      } catch {
        // Closing a history overlay during session switch stays best-effort.
      }
      openHistory = undefined
    }
    activeSessionId = nextSessionId
    sessionCtx = ctx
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
        syncWidget(ctx)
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
    if (ctx?.ui) sessionCtx = ctx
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

  const fileHistory = isSubagent
    ? { enabled: false, dispose: async () => {} }
    : registerPiFileHistory(pi, {
        configDir,
        env,
        diagnostics,
        report: note,
        platform: options.platform,
        runProcess: options.fileHistoryRunProcess,
        clock: options.clock,
        hasActiveJobs: () => {
          try {
            if (
              !currentBoard ||
              currentBoard.persistence === "isolated" ||
              typeof currentBoard.board?.list !== "function"
            ) {
              return true
            }
            const jobs = currentBoard.board.list({ parentSessionId: activeSessionId })
            return jobs.some(
              (job) => job.executionState === "running" || job.executionState === "cancelling"
            )
          } catch {
            // A Board that cannot be read cannot prove that no writer is active.
            return true
          }
        },
        ...(options.fileHistory ?? {}),
      })

  if (!isSubagent) {
    pi.on("agent_start", (_event, ctx) => {
      if (ctx?.ui) sessionCtx = ctx
      clearRetainedTerminals()
      syncWidget(ctx)
      wake.agentStart(ctx)
    })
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
        description: "Show the background Job Board, pin a job, or open its transcript history",
        handler: async (args, ctx) => {
          let board
          try {
            board = await ensureBoard()
          } catch (error) {
            ctx?.ui?.notify?.(
              `Job Board unavailable: ${
                typeof coreModule.sanitizePublicText === "function"
                  ? coreModule.sanitizePublicText(error.message)
                  : "the Job Board is unavailable"
              }`,
              "info"
            )
            return
          }
          const parentSessionId = currentSessionId(ctx)
          const tokens = String(args ?? "")
            .trim()
            .split(/\s+/)
            .filter(Boolean)
          if (tokens.length === 0) {
            let text = "No background tasks."
            try {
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
            return
          }
          if (tokens.length === 1) {
            const resolved = await resolveJobRef(board, parentSessionId, tokens[0])
            if (!resolved) {
              ctx?.ui?.notify?.(`Unknown job: ${tokens[0]}`, "warning")
              return
            }
            const alias = resolved.dto.alias
            const id = resolved.dto.id
            if (pinnedJobId === id && pinnedSessionId === parentSessionId) {
              pinnedJobId = undefined
              pinnedSessionId = undefined
              pinnedCache = { jobId: undefined, lines: [], reason: undefined }
              syncWidget(ctx)
              ctx?.ui?.notify?.(`Unpinned ${alias}.`, "info")
              return
            }
            pinnedJobId = id
            pinnedSessionId = parentSessionId
            pinnedCache = { jobId: id, lines: [], reason: undefined }
            await refreshPinnedCache(board)
            if (canUseUi(ctx, "setWidget")) {
              syncWidget(ctx)
              ctx?.ui?.notify?.(
                `Pinned ${alias}. Expanded live transcript is shown above the editor; run /ps ${alias} to unpin.`,
                "info"
              )
            } else {
              const result = await board.readTranscript(resolved.job, resolved.invocation, {
                tail: 50,
              })
              if (!result?.available) {
                ctx?.ui?.notify?.(
                  `No transcript available for ${alias} (${id}): ${
                    result?.reason ?? "unavailable"
                  }`,
                  "info"
                )
              } else {
                const text = boundedPlainText(transcriptLinesFor(result), {
                  maxLines: 50,
                  maxBytes: 8192,
                })
                ctx?.ui?.notify?.(
                  `${alias} (${id}) ${resolved.job.executionState}\n${text || "(no transcript entries)"}`,
                  "info"
                )
              }
            }
            return
          }
          if (tokens.length === 2 && tokens[0] === "history") {
            const resolved = await resolveJobRef(board, parentSessionId, tokens[1])
            if (!resolved) {
              ctx?.ui?.notify?.(`Unknown job: ${tokens[1]}`, "warning")
              return
            }
            if (canUseUi(ctx, "custom")) {
              const job = resolved.job
              const invocation = resolved.invocation
              let lines = transcriptLinesFor(
                await board.readTranscript(job, invocation, { all: true })
              )
              if (lines.length === 0) {
                const fallback = await board.readTranscript(job, invocation, { all: true })
                lines = fallback?.available
                  ? ["(no transcript entries)"]
                  : [`No transcript available: ${fallback?.reason ?? "unavailable"}`]
              }
              const title = `${resolved.dto.alias} ${resolved.job.executionState} · transcript`
              const promise = ctx.ui.custom(
                (tui, theme, keybindings, done) => {
                  const component = createHistoryComponent({
                    tui,
                    theme,
                    keybindings,
                    done,
                    title,
                    getLines: () => lines,
                    subscribe: (listener) => {
                      const refresh = async () => {
                        try {
                          const result = await board.readTranscript(job, invocation, {
                            all: true,
                          })
                          if (result?.available) lines = transcriptLinesFor(result)
                        } catch {
                          // Keep the last readable transcript on refresh failure.
                        }
                        listener?.()
                      }
                      const offActivity = board.subscribeActivity?.(refresh) ?? (() => {})
                      let offHandle
                      try {
                        offHandle = board.liveTranscript?.(job.id)?.subscribe(refresh)
                      } catch {
                        offHandle = undefined
                      }
                      return () => {
                        offActivity?.()
                        offHandle?.()
                      }
                    },
                  })
                  openHistory = { component, done }
                  return component
                },
                { overlay: true }
              )
              try {
                await promise
              } finally {
                openHistory = undefined
              }
              return
            }
            const result = await board.readTranscript(resolved.job, resolved.invocation, {
              all: true,
            })
            const lines = result?.available
              ? transcriptLinesFor(result)
              : [`No transcript available: ${result?.reason ?? "unavailable"}`]
            ctx?.ui?.notify?.(
              `${resolved.dto.alias} (${resolved.dto.id}) ${
                resolved.job.executionState
              }\n${boundedPlainText(lines)}`,
              "info"
            )
            return
          }
          ctx?.ui?.notify?.("Usage: /ps | /ps <jobRef> | /ps history <jobRef>", "warning")
        },
      })
    }
  }

  pi.on("session_shutdown", async (event) => {
    try {
      await fileHistory.dispose(event)
    } catch {
      // File-history disposal stays best-effort.
    }
    wake.shutdown()
    try {
      openHistory?.component?.close?.()
    } catch {
      // Closing an open history overlay stays best-effort.
    }
    openHistory = undefined
    detachBoardWatchers()
    teardownWidget()
    try {
      await disposeLsp()
    } catch (error) {
      note("ERR_PI_LSP_DISPOSAL", `LSP disposal failed: ${error.message}`)
    }
    const pending = boardPromise
    boardPromise = undefined
    currentBoard = undefined
    try {
      await (await pending)?.dispose?.()
    } catch (error) {
      note("ERR_PI_BOARD_DISPOSAL", `Job Board disposal failed: ${error.message}`)
    }
    observedJobStates.clear()
    retainedTerminalIds = []
    syncStatus()
  })
}
