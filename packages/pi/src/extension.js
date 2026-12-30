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
import { createTipRotation } from "./tips.js"
import { projectPiLanes, laneRootId, resolveLaneReference } from "./lanes.js"
import { createAgentsComponent, formatRosterLines } from "./agents-view.js"
import { formatTranscriptEntry, formatTranscriptEntryHuman, sliceTranscript } from "./transcript.js"
import { registerPiTools } from "./tools.js"
import { createHistoryComponent, createWidgetComponent } from "./viewer.js"
import { createPiWake } from "./wake.js"
import { createPiGoal } from "./goal.js"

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
        ensureBoard: (parentSessionId) => ensureBoard(parentSessionId),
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
  let boardSessionId
  let boardGeneration = 0
  let boardDisposePromise = Promise.resolve()
  let activeSessionId
  let currentBoard
  let sessionCtx
  let pinnedJobId
  let pinnedSessionId
  let pinnedCache = { jobId: undefined, lines: [], reason: undefined }
  const agentTranscriptCache = new Map()
  let agentLaneStatusCache = new Map()
  let agentLaneStatusGeneration = 0
  let widgetMounted = false
  let widgetComponent
  let widgetTui
  let widgetTheme
  let widgetTimer
  let tipTimer
  let widgetFrame = 0
  let mainRunActive = false
  const tipRotation = createTipRotation({ random: options.tipRandom })
  const tipIntervalMs = Number.isFinite(options.tipIntervalMs)
    ? Math.max(1, options.tipIntervalMs)
    : 15_000
  let widgetActiveSessionId
  let boardSubscriptions = []
  let observedJobStates = new Map()
  let retainedTerminalIds = []
  // Parent tool calls that are executing right now. They share the live strip
  // with background lanes so the widget answers one question: what is running?
  const inflightTools = new Map()
  const pendingToolRowTimers = new Map()
  const MAX_INFLIGHT_TOOLS = 32
  // Tools that finish faster than this never enter the strip: their result is
  // already in the transcript, and flashing a row for one frame is noise.
  const toolRowMountMs = Number.isFinite(options.toolRowMountMs)
    ? Math.max(0, options.toolRowMountMs)
    : 300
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
    if (error?.code === "ERR_PI_SESSION_SUPERSEDED") return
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
    let lane
    try {
      lane = resolveLaneReference(board.board.list({ parentSessionId }), ref)
    } catch {
      return undefined
    }
    const job = lane.job
    const dto = publicJobFor(coreModule, invocation, job)
    if (!dto) return undefined
    return { job, dto, invocation, lane }
  }

  function safeLaneRootId(board, job) {
    try {
      return laneRootId(job, new Map(board.board.list().map((entry) => [entry.id, entry])))
    } catch {
      return job.id
    }
  }

  function transcriptLinesFor(result) {
    return Array.isArray(result?.entries)
      ? result.entries.map((entry) => formatTranscriptEntryHuman(entry))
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

  function stopTipTimer() {
    if (tipTimer === undefined) return
    widgetTimers.clearInterval(tipTimer)
    tipTimer = undefined
  }

  function syncTipTimer(visible) {
    if (!visible) {
      stopTipTimer()
      return
    }
    if (tipTimer !== undefined) return
    tipTimer = widgetTimers.setInterval(() => {
      tipRotation.advance()
      try {
        widgetTui?.requestRender?.()
      } catch {
        // A render request failure never changes the transcript.
      }
    }, tipIntervalMs)
    tipTimer?.unref?.()
  }

  function teardownWidget() {
    stopWidgetTimer()
    stopTipTimer()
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

  function agentTranscriptLines(board, attemptId) {
    const handle = board?.liveTranscript?.(attemptId)
    if (handle) return handle.snapshot().entries.map(formatTranscriptEntryHuman)
    return agentTranscriptCache.get(attemptId)?.lines ?? []
  }

  async function refreshAgentLaneStatusCache() {
    const board = currentBoard
    const parentSessionId = activeSessionId
    if (!board || !parentSessionId || typeof board.laneStatuses !== "function") return
    const generation = ++agentLaneStatusGeneration
    try {
      const statuses = await board.laneStatuses(parentSessionId)
      if (
        generation !== agentLaneStatusGeneration ||
        board !== currentBoard ||
        parentSessionId !== activeSessionId
      )
        return
      agentLaneStatusCache = new Map(statuses.map((lane) => [lane.id, lane]))
      widgetTui?.requestRender?.()
    } catch {
      // Keep the last proven status when a refresh fails.
    }
  }

  function agentsModel(laneRef, selectionRef) {
    const board = currentBoard
    if (!board || !activeSessionId) return { lanes: [], transcript: { lines: [] } }
    const jobs = board.board.list({ parentSessionId: activeSessionId })
    const jobsById = new Map(jobs.map((job) => [job.id, job]))
    const liveOwned = new Set(board.board.snapshot?.().liveOwnedJobIds ?? [])
    const queuedAttemptIds = new Set(
      jobs
        .filter(
          (job) =>
            job.launch?.admission === "prepared" &&
            board.board.getLaunchGate?.(job.id)?.state === "prepared" &&
            liveOwned.has(job.id)
        )
        .map((job) => job.id)
    )
    const orphanAttemptIds = new Set(
      jobs
        .filter(
          (job) =>
            job.launch?.admission === "prepared" &&
            !queuedAttemptIds.has(job.id) &&
            !liveOwned.has(job.id)
        )
        .map((job) => job.id)
    )
    const now = typeof board.board.now === "function" ? board.board.now() : Date.now()
    const resumableRoots = new Map(
      [...agentLaneStatusCache.values()].map((lane) => [lane.id, lane.resumable])
    )
    const lanes = projectPiLanes(jobs, { queuedAttemptIds, orphanAttemptIds, resumableRoots }).map(
      (lane) => {
        const attempts = lane.attemptIds.map((id) => jobsById.get(id)).filter(Boolean)
        const active = lane.activeAttemptId ? jobsById.get(lane.activeAttemptId) : undefined
        const latest = jobsById.get(lane.latestJobId) ?? attempts.at(-1)
        const elapsedJob = active ?? latest
        const end = active ? now : Number(latest?.terminalAt ?? now)
        const elapsedSeconds = Math.max(
          0,
          Math.round((end - Number(elapsedJob?.launchedAt ?? now)) / 1000)
        )
        const attemptId =
          lane.activeAttemptId ??
          attempts.filter((job) => !queuedAttemptIds.has(job.id)).at(-1)?.id ??
          lane.latestJobId
        return {
          ...lane,
          childName: lane.name,
          alias: latest?.alias ?? lane.name,
          aliases: [...new Set([lane.name, ...attempts.map((job) => job.alias)].filter(Boolean))],
          executionState:
            lane.state === "queued" ? "queued" : (active?.executionState ?? lane.executionState),
          activeExecutionState: active?.executionState,
          elapsedSeconds,
          activity: active ? board.activityFor?.(active.id, 80) : undefined,
          selectedAttemptId: attemptId,
        }
      }
    )
    const reference = selectionRef ?? laneRef
    const selectedLaneId = reference
      ? (lanes.find(
          (lane) =>
            lane.id === reference ||
            lane.name === reference ||
            lane.aliases?.includes(reference) ||
            lane.attemptIds?.includes(reference)
        )?.id ?? reference)
      : lanes[0]?.id
    const selectedLane = lanes.find((lane) => lane.id === selectedLaneId) ?? lanes[0]
    const attemptId =
      selectedLane?.selectedAttemptId ?? selectedLane?.activeAttemptId ?? selectedLane?.latestJobId
    return {
      lanes,
      selectedLaneId,
      frame: widgetFrame,
      transcript: {
        lines: agentTranscriptLines(board, attemptId),
        activeAttemptId: attemptId,
        queuedCount: selectedLane?.queuedAttemptIds?.length ?? 0,
      },
    }
  }

  async function prefetchAgentTranscript(board, attemptId) {
    if (!board || !attemptId) return
    const invocation = parentInvocationFor(board, activeSessionId)
    if (!invocation) return
    try {
      const result = await board.readTranscript(board.board.get(attemptId), invocation, {
        tail: 50,
      })
      if (result?.available) {
        agentTranscriptCache.set(attemptId, {
          lines: result.entries.map(formatTranscriptEntryHuman),
          reason: undefined,
        })
      } else {
        agentTranscriptCache.set(attemptId, {
          lines: [],
          reason: result?.reason ?? "No transcript available",
        })
      }
    } catch {
      // Keep the previous transcript when a refresh fails.
    } finally {
      try {
        widgetTui?.requestRender?.()
      } catch {
        // A closed TUI must not turn transcript prefetch into a Board error.
      }
    }
  }

  async function cancelExactAttempt(target) {
    if (!currentBoard || typeof currentBoard.cancelExactAttempt !== "function") {
      return { accepted: false, executionState: "stale" }
    }
    try {
      return await currentBoard.cancelExactAttempt(target)
    } catch {
      return { accepted: false, executionState: "stale" }
    }
  }

  async function openAgents(ctx, laneRef) {
    if (openHistory) {
      ctx?.ui?.notify?.("An agent panel is already open.", "info")
      return
    }
    const token = { pending: true }
    openHistory = token
    try {
      const board = await ensureBoard(currentSessionId(ctx))
      await board.board.refresh?.()
      await refreshAgentLaneStatusCache()
      if (!canUseUi(ctx, "custom")) {
        const model = agentsModel(laneRef)
        if (laneRef) {
          const lane = model.lanes.find((entry) => entry.id === model.selectedLaneId)
          if (lane && typeof board.detailsText === "function") {
            ctx?.ui?.notify?.(await board.detailsText({ lane }, activeSessionId), "info")
          } else {
            ctx?.ui?.notify?.(`Unknown job: ${laneRef}`, "warning")
          }
        } else {
          const rendered = formatRosterLines(model, 80, widgetTheme)
          ctx?.ui?.notify?.(rendered.lines.join("\n"), "info")
        }
        return
      }
      const initialModel = agentsModel(laneRef)
      await prefetchAgentTranscript(board, initialModel.transcript.activeAttemptId)
      const promise = ctx.ui.custom(
        (tui, theme, keybindings, done) => {
          widgetTui = tui
          widgetTheme = theme
          const component = createAgentsComponent({
            tui,
            theme,
            keybindings,
            done,
            getModel: (selectedLaneId) => agentsModel(laneRef, selectedLaneId),
            onCancel: cancelExactAttempt,
            onSelectionChange: (selectedLaneId) => {
              const selected = agentsModel(laneRef, selectedLaneId)
              void prefetchAgentTranscript(board, selected.transcript.activeAttemptId)
            },
            initialLaneId: initialModel.selectedLaneId,
          })
          Object.assign(token, { component, done })
          return component
        },
        {
          overlay: true,
          overlayOptions: {
            width: "100%",
            maxHeight: "88%",
            anchor: "center",
            margin: 0,
          },
        }
      )
      await promise
    } catch (error) {
      const message =
        typeof coreModule.sanitizePublicText === "function"
          ? coreModule.sanitizePublicText(error.message)
          : error.message
      ctx?.ui?.notify?.(`Job Board unavailable: ${message}`, "warning")
    } finally {
      if (openHistory === token) openHistory = undefined
    }
  }

  function buildInflightToolRows(now) {
    const rows = []
    for (const call of inflightTools.values()) {
      if (call.parentToolCallId) continue
      if (now - call.startedAt < toolRowMountMs) continue
      const elapsedSeconds = Math.max(0, Math.round((now - call.startedAt) / 1000))
      rows.push({
        id: `tool:${call.toolCallId}`,
        alias: call.label ?? call.toolName,
        executionState: "running",
        elapsedSeconds,
        activity: call.activity,
      })
    }
    return rows
  }

  function buildWidgetModel() {
    const board = currentBoard
    const model = { frame: widgetFrame, active: [], retained: [], pinned: undefined }
    const finish = () => {
      if (
        mainRunActive &&
        activeSessionId &&
        model.active.length === 0 &&
        model.retained.length === 0 &&
        !model.pinned
      ) {
        model.tip = tipRotation.current()
      }
      return model
    }
    const now = typeof board?.board?.now === "function" ? board.board.now() : Date.now()
    model.active.push(...buildInflightToolRows(now))
    if (!board || !activeSessionId) return finish()
    const jobs = board.board.list({ parentSessionId: activeSessionId })
    const liveOwned = new Set(board.board.snapshot?.().liveOwnedJobIds ?? [])
    const queuedAttemptIds = new Set(
      jobs
        .filter(
          (job) =>
            job.launch?.admission === "prepared" &&
            board.board.getLaunchGate?.(job.id)?.state === "prepared" &&
            liveOwned.has(job.id)
        )
        .map((job) => job.id)
    )
    const orphanAttemptIds = new Set(
      jobs
        .filter(
          (job) =>
            job.launch?.admission === "prepared" &&
            !queuedAttemptIds.has(job.id) &&
            !liveOwned.has(job.id)
        )
        .map((job) => job.id)
    )
    const lanes = projectPiLanes(jobs, { queuedAttemptIds, orphanAttemptIds })
    const waitingOnLanes = [...inflightTools.values()].some(
      (call) => call.toolName === "wait_for_jobs" && call.waitCoversLanes === true
    )
    for (const lane of lanes) {
      if (waitingOnLanes && lane.state !== "idle") continue
      if (lane.state === "idle" && !retainedTerminalIds.includes(lane.latestJobId)) continue
      const attemptId = lane.activeAttemptId ?? lane.latestJobId
      const attempt = jobs.find((job) => job.id === attemptId) ?? jobs.at(-1)
      if (!attempt) continue
      const end = Number.isFinite(attempt.terminalAt) ? attempt.terminalAt : now
      const entry = {
        id: lane.id,
        alias: attempt.alias ?? lane.alias ?? lane.name,
        childName: lane.name,
        executionState:
          lane.state === "orphaned"
            ? "failed"
            : lane.state === "queued"
              ? "queued"
              : lane.executionState,
        elapsedSeconds: Math.max(0, Math.round((end - Number(attempt.launchedAt ?? now)) / 1000)),
      }
      if (lane.state !== "idle") {
        const activity = board.activityFor?.(attemptId, 120)
        if (activity) entry.activity = activity
        model.active.push(entry)
      } else if (attempt.notificationState === "pending") {
        const completion = board.completionSummaryFor?.(attemptId)
        entry.toolName = completion?.toolName
        entry.finalMessage = completion?.finalMessage ?? attempt.resultSummary
        model.retained.push(entry)
      }
    }
    return finish()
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

  function describeToolCall(toolName, input) {
    const args = input && typeof input === "object" ? input : {}
    const path = args.path ?? args.filePath
    const label = toolName.startsWith("mcp__") ? toolName : toolName
    if (toolName === "bash" && typeof args.command === "string") {
      const first = args.command.split("\n")[0]
      return first.length > 0 ? first : "bash"
    }
    if (typeof path === "string" && path.length > 0) return path
    if (toolName === "wait_for_jobs") {
      if (Array.isArray(args.jobIds) && args.jobIds.length > 0) {
        return `${args.jobIds.length} lane${args.jobIds.length > 1 ? "s" : ""}`
      }
      return "all active"
    }
    if (toolName === "subagent" || toolName === "subagent_fork") {
      return typeof args.description === "string" && args.description.trim()
        ? args.description
        : undefined
    }
    if (typeof args.pattern === "string") return args.pattern
    if (typeof args.query === "string") return args.query
    return undefined
  }

  function beginInflightTool(event) {
    if (isSubagent || !event?.toolCallId) return
    if (inflightTools.size >= MAX_INFLIGHT_TOOLS) return
    const startedAt = Date.now()
    const summary = describeToolCall(event.toolName, event.args ?? event.input)
    inflightTools.set(event.toolCallId, {
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      parentToolCallId: event.parentToolCallId,
      startedAt,
      label: event.toolName,
      activity: summary,
    })
    if (toolRowMountMs > 0 && !pendingToolRowTimers.has(event.toolCallId)) {
      const timer = widgetTimers.setTimeout(() => {
        pendingToolRowTimers.delete(event.toolCallId)
        syncWidget(sessionCtx ?? statusCtx)
      }, toolRowMountMs)
      timer?.unref?.()
      pendingToolRowTimers.set(event.toolCallId, timer)
    }
    syncWidget(sessionCtx ?? statusCtx)
  }

  function clearPendingToolRowTimer(toolCallId) {
    const timer = pendingToolRowTimers.get(toolCallId)
    if (timer === undefined) return
    pendingToolRowTimers.delete(toolCallId)
    try {
      widgetTimers.clearTimeout(timer)
    } catch {
      // A cleared mount timer never affects the call it was waiting for.
    }
  }

  // A running wait summarizes its lanes in one row instead of repeating the
  // lane rows that the Board already shows in the same strip.
  function updateInflightWait(toolCallId, details) {
    const call = inflightTools.get(toolCallId)
    if (!call || call.toolName !== "wait_for_jobs") return
    const jobs = Array.isArray(details?.jobs) ? details.jobs : []
    const active = Number.isFinite(details?.activeAttemptCount)
      ? details.activeAttemptCount
      : jobs.filter((job) => ["running", "cancelling", "queued"].includes(job.executionState))
          .length
    const observed = Number.isFinite(details?.observedAttemptCount)
      ? details.observedAttemptCount
      : jobs.length
    const finished = Math.max(0, observed - active)
    const lanes = Math.max(observed, active)
    call.waitCoversLanes = lanes > 0 || details?.reason === "waiting"
    call.activity = `${lanes} lane${lanes === 1 ? "" : "s"} · ${active} running · ${finished} done`
    if (details && details.reason && details.reason !== "waiting") {
      call.activity = `${call.activity} · ${details.reason}`
    }
    syncWidget(sessionCtx ?? statusCtx)
  }

  function endInflightTool(event) {
    if (isSubagent || !event?.toolCallId) return
    clearPendingToolRowTimer(event.toolCallId)
    inflightTools.delete(event.toolCallId)
    syncWidget(sessionCtx ?? statusCtx)
  }

  function syncWidget(ctx) {
    if (isSubagent) return
    const uiCtx = ctx?.ui ? ctx : sessionCtx?.ui ? sessionCtx : statusCtx
    if (!canUseUi(uiCtx, "setWidget")) {
      stopWidgetTimer()
      stopTipTimer()
      return
    }
    if (widgetMounted && widgetActiveSessionId !== activeSessionId) {
      teardownWidget()
    }
    const model = buildWidgetModel()
    const shouldMount =
      model.active.length > 0 ||
      model.retained.length > 0 ||
      Boolean(model.pinned) ||
      Boolean(model.tip)
    if (!shouldMount) {
      if (widgetMounted) {
        try {
          uiCtx.ui.setWidget("omagents", undefined)
        } catch {
          // Clearing a widget never affects the session.
        }
        widgetMounted = false
        stopWidgetTimer()
        stopTipTimer()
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
        widgetComponent = createWidgetComponent({
          tui,
          theme,
          getModel: buildWidgetModel,
          getMaxLines: () => {
            const rows = Number(tui?.terminal?.rows)
            if (!Number.isFinite(rows) || rows <= 0) return 12
            return Math.max(4, Math.floor(rows * 0.4))
          },
          onOpenLane: (laneId) => openAgents(sessionCtx ?? statusCtx, laneId),
        })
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
    syncTipTimer(Boolean(model.tip))
  }

  function clearRetainedTerminals() {
    retainedTerminalIds = []
  }

  function supersededBoardError() {
    const error = new Error("The Session Board was replaced before initialization completed")
    error.code = "ERR_PI_SESSION_SUPERSEDED"
    return error
  }

  async function ensureBoard(parentSessionId) {
    const targetSessionId = parentSessionId ?? activeSessionId
    if (targetSessionId && targetSessionId !== boardSessionId) {
      const previous = currentBoard
      const previousPromise = boardPromise
      currentBoard = undefined
      boardPromise = undefined
      boardFailure = undefined
      boardSessionId = targetSessionId
      boardGeneration += 1
      activeSessionId = targetSessionId
      agentTranscriptCache.clear()
      agentLaneStatusCache = new Map()
      observedJobStates = new Map()
      detachBoardWatchers()
      teardownWidget()
      boardDisposePromise = boardDisposePromise
        .catch(() => {})
        .then(async () => {
          if (previous) {
            await previous.dispose({ interrupt: false })
          } else if (previousPromise) {
            const settled = await previousPromise.catch(() => undefined)
            await settled?.dispose?.({ interrupt: false })
          }
        })
    }
    if (isSubagent) return Promise.resolve(undefined)
    if (boardFailure) return Promise.reject(unavailableBoardError())
    if (!boardPromise) {
      const requestedSessionId = boardSessionId ?? targetSessionId
      const generation = boardGeneration
      const disposeBeforeOpen = boardDisposePromise
      boardPromise = (async () => {
        await disposeBeforeOpen.catch(() => {})
        if (generation !== boardGeneration || requestedSessionId !== boardSessionId) {
          throw supersededBoardError()
        }
        const board = await createPiBoard({
          core: coreModule,
          configDir,
          parentSessionId: requestedSessionId,
          runner,
          hostVersion,
          supervisorCapabilities: runner.supervisorCapabilities,
          clock: options.clock,
          idGenerator: options.idGenerator,
          report: (code, message) => note(code, message),
          onTerminal: (job) => {
            wake.terminal(job)
            research?.terminal(job)
          },
        })
        if (generation !== boardGeneration || requestedSessionId !== boardSessionId) {
          await board.dispose({ interrupt: false })
          throw supersededBoardError()
        }
        research?.attachBoard?.(board)
        currentBoard = board
        attachBoardWatchers(board)
        if (board.persistence === "isolated") {
          const reason = board.lockError?.code
          const message =
            reason === "ERR_PI_SESSION_READ_ONLY"
              ? "This Session Board is read-only because another live Pi process owns its session.lock. Native work continues, but this process cannot launch, cancel, or continue lanes; use the owning Pi session or /ps for details."
              : reason === "ERR_PI_SESSION_EPHEMERAL"
                ? "The Session Board is memory-only because its private directory is unavailable. Native work continues, but durable continuation and restart recovery are unavailable; run /ps for details."
                : `The Session Board could not be opened (${board.lockError?.message ?? "unknown failure"}). Native work continues, but this process uses an isolated in-memory Board and cannot provide durable continuation.`
          note(reason ?? "ERR_PI_BOARD_UNWRITABLE", message, {
            status: "board: in-memory",
            detail: { lockPath: board.lockPath, owner: board.owner ?? null },
          })
        }
        syncWidget()
        return board
      })().catch((error) => {
        if (generation === boardGeneration && requestedSessionId === boardSessionId) {
          boardPromise = undefined
          boardSessionId = undefined
        }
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
          text: buildPiContract({ child: isSubagent }),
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
  const goal = createPiGoal({
    pi,
    currentSessionId,
    maxContinuations: options.goalMaxContinuations,
    hasActiveJobs: (parentSessionId) => {
      if (!currentBoard) return false
      return currentBoard.board
        .list({ parentSessionId })
        .some(
          (job) =>
            job.executionState === "running" ||
            job.executionState === "cancelling" ||
            job.launch?.admission === "prepared"
        )
    },
    notify: (ctx, text, level) => ctx?.ui?.notify?.(text, level),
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
      tipRotation.reset()
      try {
        openHistory?.component?.close?.()
      } catch {
        // Closing a history overlay during session switch stays best-effort.
      }
      openHistory = undefined
    }
    mainRunActive = false
    activeSessionId = nextSessionId
    sessionCtx = ctx
    syncStatus(ctx)
    wake.sessionStart(ctx)
    goal.sessionStart(ctx)
    try {
      await lsp.sessionStart(ctx)
    } catch (error) {
      // LSP failures never affect skills, MCP, the Board, or startup.
      note("ERR_PI_LSP_SESSION", `LSP registration failed: ${error.message}`)
    }
    if (!isSubagent) {
      try {
        await ensureBoard(currentSessionId(ctx))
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
  pi.on("before_agent_start", async (event, ctx) => {
    goal.beforeAgentStart(event, ctx)
    if (typeof event?.systemPrompt !== "string") return undefined
    const systemPrompt = appendPolicyToSystemPrompt(event.systemPrompt, { child: isSubagent })
    return systemPrompt === event.systemPrompt ? undefined : { systemPrompt }
  })

  // The live strip lists parent tool calls while they execute; nested calls
  // (parentToolCallId) stay invisible because the outer call already owns the row.
  pi.on("tool_execution_start", (event) => {
    beginInflightTool(event)
    return undefined
  })
  pi.on("tool_execution_end", (event) => {
    endInflightTool(event)
    return undefined
  })
  pi.on("turn_end", () => {
    for (const toolCallId of pendingToolRowTimers.keys()) clearPendingToolRowTimer(toolCallId)
    inflightTools.clear()
    syncWidget(sessionCtx ?? statusCtx)
    return undefined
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

  if (!isSubagent) {
    pi.on("agent_before_settle", async (event, ctx) => goal.beforeSettle(event, ctx))
  }

  pi.on("context", async (event, ctx) => {
    activeSessionId = currentSessionId(ctx) ?? activeSessionId
    if (ctx?.ui) sessionCtx = ctx
    wake.context(ctx)
    goal.context(event, ctx)
    const withContract = injectContract(event.messages, { child: isSubagent })
    let messages = withContract?.messages ?? event.messages
    let changed = Boolean(withContract)
    let capabilities = isSubagent ? capabilitiesFor({ status: "inline" }) : undefined
    let boardNote = ""

    if (!isSubagent) {
      try {
        const board = await ensureBoard(currentSessionId(ctx))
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
            retainedTerminalIds = retainedTerminalIds.filter(
              (id) => board.board.get(id)?.notificationState === "pending"
            )
            syncWidget(ctx)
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
      mainRunActive = true
      if (ctx?.ui) sessionCtx = ctx
      clearRetainedTerminals()
      syncWidget(ctx)
      wake.agentStart(ctx)
    })
    pi.on("turn_start", (_event, ctx) => {
      mainRunActive = true
      if (ctx?.ui) sessionCtx = ctx
      clearRetainedTerminals()
      syncWidget(ctx)
    })
    pi.on("agent_settled", async (_event, ctx) => {
      mainRunActive = false
      goal.agentSettled(_event, ctx)
      syncWidget(ctx)
      await wake.agentSettled(_event, ctx)
    })

    registerPiTools(pi, {
      core: coreModule,
      ensureBoard,
      getSessionId: () => activeSessionId,
      waitTimers: options.waitTimers,
      diagnostics,
      onWaitUpdate: updateInflightWait,
    })
    research?.registerTools(pi)

    if (typeof pi.registerCommand === "function") {
      pi.registerCommand("ps", {
        description:
          "Show the background Job Board, open a lane detail, or read its transcript history",
        handler: async (args, ctx) => {
          let board
          try {
            board = await ensureBoard(currentSessionId(ctx))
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
                    "\n\nSession Board degraded: this Session is read-only or memory-only, so jobs may not be durable or continuable; see the persistence capability health below."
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
            const laneId = safeLaneRootId(board, resolved.job)
            await openAgents(ctx, laneId)
            return
          }
          if (tokens.length === 2 && tokens[0] === "history") {
            if (openHistory && canUseUi(ctx, "custom")) {
              ctx?.ui?.notify?.("An agent panel is already open.", "info")
              return
            }
            const token = { pending: true }
            openHistory = token
            try {
              const resolved = await resolveJobRef(board, parentSessionId, tokens[1])
              if (!resolved) {
                ctx?.ui?.notify?.(`Unknown job: ${tokens[1]}`, "warning")
                return
              }
              let job = resolved.job
              if (resolved.lane?.kind === "lane") {
                const attempts = resolved.lane.attempts ?? []
                job =
                  attempts
                    .filter(
                      (attempt) =>
                        attempt.launch?.admission !== "prepared" &&
                        (attempt.executionState === "running" ||
                          attempt.executionState === "cancelling")
                    )
                    .at(-1) ??
                  attempts.filter((attempt) => attempt.launch?.admission !== "prepared").at(-1) ??
                  resolved.lane.latest
              }
              const dto = publicJobFor(coreModule, resolved.invocation, job) ?? resolved.dto
              const invocation = resolved.invocation
              const displayState =
                job.launch?.admission === "prepared" && job.executionState === "running"
                  ? "queued"
                  : job.executionState
              if (canUseUi(ctx, "custom")) {
                const result = await board.readTranscript(job, invocation, { all: true })
                let lines = transcriptLinesFor(result)
                if (lines.length === 0) {
                  lines = result?.available
                    ? ["(no transcript entries)"]
                    : [`No transcript available: ${result?.reason ?? "unavailable"}`]
                }
                const title = `${dto.alias} ${displayState} · transcript`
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
                            const next = await board.readTranscript(job, invocation, { all: true })
                            if (next?.available) lines = transcriptLinesFor(next)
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
                    Object.assign(token, { component, done })
                    return component
                  },
                  {
                    overlay: true,
                    overlayOptions: {
                      width: "100%",
                      maxHeight: "88%",
                      anchor: "center",
                      margin: 0,
                    },
                  }
                )
                await promise
                return
              }
              const laneId = safeLaneRootId(board, resolved.job)
              const model = agentsModel(laneId)
              const lane = model.lanes.find((entry) => entry.id === model.selectedLaneId)
              if (lane && typeof board.detailsText === "function") {
                ctx?.ui?.notify?.(
                  await board.detailsText(
                    { lane: { ...lane, selectedAttemptId: job.id } },
                    parentSessionId
                  ),
                  "info"
                )
              } else {
                ctx?.ui?.notify?.(`${dto.alias} · transcript unavailable`, "info")
              }
            } catch (error) {
              const message =
                typeof coreModule.sanitizePublicText === "function"
                  ? coreModule.sanitizePublicText(error.message)
                  : error.message
              ctx?.ui?.notify?.(`Transcript unavailable: ${message}`, "warning")
            } finally {
              if (openHistory === token) openHistory = undefined
            }
            return
          }
          ctx?.ui?.notify?.("Usage: /ps | /ps <job-id> | /ps history <job-id>", "warning")
        },
      })
    }
  }

  if (!isSubagent) {
    pi.registerCommand("send", {
      description: "Send a follow-up to a background subagent: /send <job-id> <message>",
      handler: async (args, ctx) => {
        const [reference, ...messageParts] = String(args ?? "")
          .trim()
          .split(/\s+/)
        if (!reference || messageParts.length === 0) {
          ctx?.ui?.notify?.("Usage: /send <job-id> <message>", "warning")
          return
        }
        try {
          const board = await ensureBoard(currentSessionId(ctx))
          const parentSessionId = currentSessionId(ctx)
          if (!parentSessionId) {
            ctx?.ui?.notify?.(
              "Cannot send a follow-up before the Pi session is initialized.",
              "warning"
            )
            return
          }
          const result = await board.sendMessage({
            parentSessionId,
            reference,
            message: messageParts.join(" "),
            cwd: ctx?.cwd,
            model: ctx?.model,
            thinking: ctx?.thinkingLevel,
          })
          if (result.delivery === "failed" || result.job.executionState === "failed") {
            const failure = result.job.error?.message ?? "the follow-up could not start"
            const message =
              typeof coreModule.sanitizePublicText === "function"
                ? coreModule.sanitizePublicText(failure)
                : failure
            ctx?.ui?.notify?.(`Follow-up failed: ${message}`, "warning")
            return
          }
          ctx?.ui?.notify?.(
            `Accepted ${result.job.childName ?? result.job.alias}: ${result.delivery}.`,
            "info"
          )
        } catch (error) {
          const message =
            typeof coreModule.sanitizePublicText === "function"
              ? coreModule.sanitizePublicText(error.message)
              : error.message
          ctx?.ui?.notify?.(message, "warning")
        }
      },
    })
  }

  if (!isSubagent) {
    pi.registerCommand("agents", {
      description: "Inspect background subagents and open a lane's live transcript",
      handler: async (args, ctx) => {
        const reference = String(args ?? "").trim()
        await openAgents(ctx, reference || undefined)
      },
    })
    pi.registerCommand("goal", {
      description: "Run an unattended goal with delegated work and bounded continuation",
      handler: async (args, ctx) => {
        const result = await goal.command(args, ctx)
        const message =
          typeof coreModule.sanitizePublicText === "function"
            ? coreModule.sanitizePublicText(result.message)
            : result.message
        ctx?.ui?.notify?.(message, result.level)
      },
    })
  }

  pi.on("session_shutdown", async (event) => {
    try {
      await fileHistory.dispose(event)
    } catch {
      // File-history disposal stays best-effort.
    }
    wake.shutdown()
    goal.shutdown()
    try {
      openHistory?.component?.close?.()
    } catch {
      // Closing an open history overlay stays best-effort.
    }
    openHistory = undefined
    detachBoardWatchers()
    for (const toolCallId of pendingToolRowTimers.keys()) clearPendingToolRowTimer(toolCallId)
    inflightTools.clear()
    teardownWidget()
    try {
      await disposeLsp()
    } catch (error) {
      note("ERR_PI_LSP_DISPOSAL", `LSP disposal failed: ${error.message}`)
    }
    const pending = boardPromise
    boardPromise = undefined
    currentBoard = undefined
    boardSessionId = undefined
    boardGeneration += 1
    boardFailure = undefined
    activeSessionId = undefined
    await boardDisposePromise.catch(() => {})
    try {
      await (await pending)?.dispose?.()
    } catch (error) {
      if (error?.code !== "ERR_PI_SESSION_SUPERSEDED") {
        note("ERR_PI_BOARD_DISPOSAL", `Job Board disposal failed: ${error.message}`)
      }
    }
    observedJobStates.clear()
    retainedTerminalIds = []
    agentLaneStatusCache = new Map()
    agentLaneStatusGeneration += 1
    agentTranscriptCache.clear()
    syncStatus()
  })
}
