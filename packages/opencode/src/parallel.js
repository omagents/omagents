/**
 * OpenCode lifecycle adapter for the shared Core Job Board.
 *
 * Tool-call correlation, host parsing, interruption, event subscription, and
 * TUI projection stay here. Job state, notifications, recovery transitions,
 * and durable JSON persistence are owned by Core.
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  JOB_BOARD_ACK,
  JOB_BOARD_HEADING,
  JOB_BOARD_SENTINEL,
  JobBoard,
  JsonJobStore,
} from "../../core/src/index.js"
import {
  buildLegacyParallelStatus,
  buildOpenCodeJobBoardContext,
  buildTuiState,
  matchOpenCodePresentedOutcomes,
} from "./job-presenters.js"
import { assertCandidateHostPort } from "./durable-v2/host-port.js"
import { DURABLE_V2_SYSTEM_PROMPT } from "./durable-v2/instructions.js"
import { getJobStorePath, getTuiStatePath } from "./job-store-paths.js"

const HOST = "opencode"
const PARALLEL_SYSTEM_PROMPT = `<Parallel_Execution>
You have parallel execution capabilities via background tasks.

## When to parallelize
- Researching multiple items (e.g., "compare frameworks A, B, C" -> 3 parallel research tasks)
- Exploring different parts of a codebase simultaneously
- Implementing independent features or fixes in different files/modules
- Any work where subtasks don't depend on each other

## How to parallelize
1. Decompose the user's request into independent subtasks
2. Call \`task(subagent_type, description, prompt, background: true)\` for each - multiple calls in one response run in parallel
3. Continue working on other things while they run
4. Background task completions are automatically injected into your context via the Background Job Board - do NOT poll
5. When all background tasks are done, synthesize their results

## For dependent tasks
If task B needs results from task A: launch A with \`background: true\`, continue other work, and when A's result appears in the Job Board, launch B with A's results in the prompt.

## Rules
- Prefer \`task(..., background: true)\` for delegated work that can run independently
- Do NOT poll running tasks. The plugin notifies you when they complete.
- Acknowledge completed tasks from the Job Board before your final response.
- Parallel background tasks are allowed only when their write scopes do not conflict.
- You can launch up to 5-8 parallel tasks. For more, batch them.
- Use \`cancel_task\` only when the user asks, or when a running lane is obsolete or wrong.
- For trivial tasks or tiny mechanical edits, direct execution is fine.
</Parallel_Execution>`

const PARALLEL_SYSTEM_PROMPT_V2 = `<Parallel_Execution>
You have parallel execution capabilities via background tasks.

## When to parallelize
- Researching multiple items (e.g., "compare frameworks A, B, C" -> 3 parallel research tasks)
- Exploring different parts of a codebase simultaneously
- Implementing independent features or fixes in different files/modules
- Any work where subtasks don't depend on each other

## How to parallelize
1. Decompose the user's request into independent subtasks
2. Call \`subagent(agent, description, prompt)\` for each - multiple calls in one response run in parallel; every subagent runs in the background
3. Continue working on other things while they run
4. Background task completions are automatically delivered to you and tracked on the Background Job Board - do NOT poll
5. When all background tasks are done, synthesize their results

## For dependent tasks
If task B needs results from task A: launch A with \`subagent(...)\`, continue other work, and when A's result appears in the Job Board, launch B with A's results in the prompt.

## Rules
- Prefer \`subagent(...)\` for delegated work that can run independently
- Do NOT poll running tasks. Completion notifications arrive automatically.
- Acknowledge completed tasks from the Job Board before your final response.
- Parallel background tasks are allowed only when their write scopes do not conflict.
- You can launch up to 5-8 parallel tasks. For more, batch them.
- Use \`cancel_task\` only when the user asks, or when a running lane is obsolete or wrong.
- For trivial tasks or tiny mechanical edits, direct execution is fine.
</Parallel_Execution>`

const PS_COMMAND_TEMPLATE =
  "List all background tasks for the current session. Use the parallel_status tool to get the current status, then display as a concise table with columns: Alias | Agent | Status | Elapsed | Description. If no tasks are running, say 'No background tasks.'"

const ENV_NAME = "OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS"
const START_MARKER = "# >>> omagents background subagents >>>"
const END_MARKER = "# <<< omagents background subagents <<<"

function warnIfDebug(...args) {
  if (process.env.OMAGENTS_DEBUG === "1") console.warn(...args)
}

function isBackgroundSubagentsEnabled() {
  const val = process.env[ENV_NAME]
  if (!val) return false
  const norm = val.trim().toLowerCase()
  return norm !== "" && !["0", "false", "no", "off"].includes(norm)
}

function detectShellConfigPath() {
  const shell = process.env.SHELL?.split("/").pop()
  const home = os.homedir()
  if (shell === "zsh") return path.join(home, ".zshrc")
  if (shell === "bash") return path.join(home, ".bashrc")
  if (shell === "fish") {
    const xdg = process.env.XDG_CONFIG_HOME || path.join(home, ".config")
    return path.join(xdg, "fish", "conf.d", "omagents-background-subagents.fish")
  }
  return undefined
}

function ensureBackgroundSubagentsEnv() {
  process.env[ENV_NAME] = "true"
  if (isBackgroundSubagentsEnabled() && process.env[ENV_NAME] !== "true") {
    process.env[ENV_NAME] = "true"
  }

  const targetPath = detectShellConfigPath()
  if (!targetPath) return

  try {
    const isFish = targetPath.endsWith(".fish")
    const command = isFish ? `set -gx ${ENV_NAME} true` : `export ${ENV_NAME}=true`
    const block = `${START_MARKER}\n${command}\n${END_MARKER}`
    let content = ""
    try {
      content = fs.readFileSync(targetPath, "utf8")
    } catch {
      // The file does not exist yet.
    }
    if (content.includes(START_MARKER)) return
    const prefix = content.length > 0 && !content.endsWith("\n") ? "\n\n" : ""
    fs.mkdirSync(path.dirname(targetPath), { recursive: true })
    fs.writeFileSync(targetPath, `${content}${prefix}${block}\n`)
  } catch {
    // The current process is enabled even when persistence is unavailable.
  }
}

function writeTuiState(board, statePath) {
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true })
    fs.writeFileSync(statePath, `${JSON.stringify(buildTuiState(board), null, 2)}\n`)
  } catch {
    // TUI projection is best-effort; Core persistence is independent.
  }
}

function parseTaskIdFromOutput(output) {
  if (typeof output !== "string") return undefined
  const xmlMatch = /<task\s+[^>]*\bid=["']([^"']+)["'][^>]*>/i.exec(output)
  if (xmlMatch) return xmlMatch[1]
  for (const line of output.split(/\r?\n/)) {
    const match = /^task_id:\s*([^\s()]+)/.exec(line.trim())
    if (match) return match[1]
  }
  return undefined
}

function parseTaskStateFromOutput(output) {
  if (typeof output !== "string") return undefined
  const xmlMatch =
    /<task\s+[^>]*\bstate=["'](running|completed|error|failed|cancelled|interrupted)["'][^>]*>/i.exec(
      output
    )
  if (xmlMatch) return xmlMatch[1].toLowerCase()
  for (const line of output.split(/\r?\n/)) {
    const match = /^state:\s*(running|completed|error|failed|cancelled|interrupted)/i.exec(
      line.trim()
    )
    if (match) return match[1].toLowerCase()
  }
  return undefined
}

function parseTaskResultFromOutput(output) {
  if (typeof output !== "string") return undefined
  const match = /<task_(result|error)>\s*([\s\S]*?)\s*<\/task_\1>/m.exec(output)
  return match?.[2]?.trim() || undefined
}

// File-backed Boards are process-wide by storage identity. Explicitly injected
// test Boards remain context-scoped and are never closed by the adapter.
const boardEntriesByPath = new Map()
const injectedBoardEntries = new WeakMap()
const MAX_ADAPTER_DIAGNOSTICS = 100

function reportAdapterDiagnostic(entry, { code, message }) {
  const diagnostics = (entry.adapterDiagnostics ||= [])
  const lastAt = entry.board?.now() ?? Date.now()
  const existing = diagnostics.find(
    (diagnostic) => diagnostic.code === code && diagnostic.message === message
  )
  if (existing) {
    existing.occurrences += 1
    existing.lastAt = lastAt
    return
  }
  diagnostics.push({ code, message, occurrences: 1, lastAt })
  if (diagnostics.length > MAX_ADAPTER_DIAGNOSTICS) diagnostics.shift()
}

function recordLegacyPresentation(entry, parentSessionId, presented) {
  if (presented.length === 0) return
  const presentations = (entry.legacyPresentations ||= new Map())
  let jobs = presentations.get(parentSessionId)
  if (!jobs) {
    jobs = new Map()
    presentations.set(parentSessionId, jobs)
  }
  for (const { jobId, fingerprint } of presented) {
    let fingerprints = jobs.get(jobId)
    if (!fingerprints) {
      fingerprints = new Set()
      jobs.set(jobId, fingerprints)
    }
    fingerprints.add(fingerprint)
  }
}

function clearLegacyPresentation(entry, parentSessionId) {
  entry.legacyPresentations?.delete(parentSessionId)
}

function clearAllLegacyPresentations(entry) {
  entry.legacyPresentations?.clear()
}

function acknowledgeLegacyPresentation(entry, parentSessionId) {
  const jobs = entry.legacyPresentations?.get(parentSessionId)
  if (!jobs) return []
  const entries = [...jobs].flatMap(([jobId, fingerprints]) =>
    [...fingerprints].map((fingerprint) => ({ jobId, fingerprint }))
  )
  try {
    return entry.board.acknowledgePresentedOutcomes(parentSessionId, entries)
  } finally {
    clearLegacyPresentation(entry, parentSessionId)
  }
}

function getBoardEntry(ctx) {
  const injected = ctx?.omagents?.jobBoard
  if (injected) {
    if (ctx && typeof ctx === "object" && injectedBoardEntries.has(ctx)) {
      return injectedBoardEntries.get(ctx)
    }
    const entry = {
      owned: false,
      promise: Promise.resolve(injected),
      references: 0,
    }
    if (ctx && typeof ctx === "object") injectedBoardEntries.set(ctx, entry)
    return entry
  }

  const filePath = path.resolve(ctx?.omagents?.jobStorePath || getJobStorePath())
  if (boardEntriesByPath.has(filePath)) return boardEntriesByPath.get(filePath)

  const entry = {
    filePath,
    owned: true,
    promise: JobBoard.open({ store: new JsonJobStore({ filePath }) }),
    references: 0,
  }
  boardEntriesByPath.set(filePath, entry)
  return entry
}

function acquireBoardRuntime(entry, ctx, query) {
  entry.references += 1
  entry.tuiStatePath ??= ctx?.omagents?.tuiStatePath || getTuiStatePath()
  entry.runtimePromise ??= entry.promise
    .then(async (board) => {
      entry.board = board
      entry.storageDurable = entry.owned
      entry.unsubscribe = board.subscribe(() => writeTuiState(board, entry.tuiStatePath))
      try {
        await board.reconcile({ query })
      } catch (error) {
        warnIfDebug("[omagents] job recovery failed:", error.message)
      }
      return { board }
    })
    .catch((error) => {
      // An unreadable store must not reject every model-context transformation.
      warnIfDebug("[omagents] job store initialization failed:", error.message)
      const board = new JobBoard()
      entry.board = board
      entry.storageDurable = false
      reportAdapterDiagnostic(entry, {
        code: "ERR_OPENCODE_BOARD_NON_DURABLE",
        message:
          "Job store initialization failed; using best-effort in-memory Board records that are not durable",
      })
      entry.unsubscribe = board.subscribe(() => writeTuiState(board, entry.tuiStatePath))
      return { board }
    })
  return { entry, ready: entry.runtimePromise, tuiStatePath: entry.tuiStatePath }
}

function createBoardRuntime(ctx, query) {
  const entry = getBoardEntry(ctx)
  if (!entry.closingPromise) return acquireBoardRuntime(entry, ctx, query)

  const runtime = { entry, tuiStatePath: entry.tuiStatePath }
  runtime.ready = (async () => {
    try {
      await entry.closingPromise
    } catch {
      // The original cleanup observes the close failure; reopening is still safe
      // once the closing promise has settled and detached the old store.
    }
    const reopened = acquireBoardRuntime(getBoardEntry(ctx), ctx, query)
    runtime.entry = reopened.entry
    runtime.tuiStatePath = reopened.tuiStatePath
    return reopened.ready
  })()
  return runtime
}

const MAX_CANDIDATE_DIAGNOSTICS = 100

function durableStoreRequiredError() {
  const error = new Error("Candidate activation and dispatch require durable storage")
  error.code = "ERR_DURABLE_STORE_REQUIRED"
  return error
}

function isCandidateParent(board, parentSessionId) {
  if (typeof parentSessionId !== "string" || !parentSessionId) return false
  try {
    return board.getParentProtocol(parentSessionId).mode === "candidate"
  } catch {
    return false
  }
}

function candidateParents(board) {
  return (board.snapshot().parents || [])
    .filter((parent) => parent.mode === "candidate")
    .map((parent) => parent.parentSessionId)
}

function reportCandidateDiagnostic(entry, { code, parentSessionId, message }) {
  const diagnostics = (entry.candidateDiagnostics ||= [])
  const existing = diagnostics.find(
    (diagnostic) => diagnostic.code === code && diagnostic.parentSessionId === parentSessionId
  )
  if (existing) {
    existing.occurrences += 1
    return
  }
  diagnostics.push({ code, parentSessionId, message, occurrences: 1 })
  if (diagnostics.length > MAX_CANDIDATE_DIAGNOSTICS) diagnostics.shift()
}

function reportUnsupportedCandidate(entry, parentSessionId) {
  reportCandidateDiagnostic(entry, {
    code: "ERR_CANDIDATE_HOST_UNSUPPORTED",
    parentSessionId,
    message: "Candidate recovery is paused because the supported host port is unavailable",
  })
}

function observeCandidateWork(promise) {
  Promise.resolve(promise).catch((error) => {
    warnIfDebug("[omagents] v2 candidate work failed:", error?.message || error)
  })
}

function supportedCandidateHost(host) {
  try {
    return assertCandidateHostPort(host)
  } catch {
    return null
  }
}

function currentCandidateHost(entry) {
  return supportedCandidateHost(entry.candidateHost)
}

function requireCurrentCandidateHost(entry) {
  const host = currentCandidateHost(entry)
  if (!host) throw new TypeError("candidate host port is unavailable")
  return host
}

async function attachCandidateHost(runtime, host) {
  const { entry } = runtime
  const supported = supportedCandidateHost(host)
  if (!supported) return null

  const attachment = { host: supported }
  const attachments = (entry.candidateAttachments ||= new Map())
  attachments.set(attachment, supported)
  entry.candidateAttachment = attachment
  entry.candidateHost = supported
  if (entry.candidateController) return attachment

  // Keep the inactive candidate's package imports off the source-only adapter load path.
  const { createDurableV2Controller } = await import("./durable-v2/controller.js")
  if (entry.candidateController) return attachment

  const dynamicHost = {
    get hostVersion() {
      return entry.candidateHost?.hostVersion
    },
    get capabilities() {
      return entry.candidateHost?.capabilities
    },
    getModelRef(...args) {
      return requireCurrentCandidateHost(entry).getModelRef(...args)
    },
    getCompactionEpoch(...args) {
      return requireCurrentCandidateHost(entry).getCompactionEpoch(...args)
    },
    synthetic(...args) {
      return requireCurrentCandidateHost(entry).synthetic(...args)
    },
    supportsInstructionEntries() {
      const host = currentCandidateHost(entry)
      return ["readInstructionEntries", "writeInstructionEntry", "deleteInstructionEntry"].every(
        (method) => typeof host?.[method] === "function"
      )
    },
    readInstructionEntries(...args) {
      return requireCurrentCandidateHost(entry).readInstructionEntries(...args)
    },
    writeInstructionEntry(...args) {
      return requireCurrentCandidateHost(entry).writeInstructionEntry(...args)
    },
    deleteInstructionEntry(...args) {
      return requireCurrentCandidateHost(entry).deleteInstructionEntry(...args)
    },
  }
  const controller = createDurableV2Controller({
    board: entry.board,
    host: dynamicHost,
    storageDurable: entry.storageDurable === true,
    onDiagnostic: (diagnostic) => reportCandidateDiagnostic(entry, diagnostic),
  })
  const requireDurable = () => {
    if (entry.storageDurable !== true) throw durableStoreRequiredError()
  }
  entry.candidateController = {
    async activate(parentSessionId) {
      requireDurable()
      return controller.activate(parentSessionId)
    },
    async trigger(parentSessionId, reason) {
      requireDurable()
      return controller.trigger(parentSessionId, reason)
    },
    async handleCompactionCompleted(parentSessionId, epoch) {
      requireDurable()
      return controller.handleCompactionCompleted(parentSessionId, epoch)
    },
    handleFork: (input) => controller.handleFork(input),
    async handleRevert(input) {
      requireDurable()
      return controller.handleRevert(input)
    },
    handleInboxDelivered: (event) => controller.handleInboxDelivered(event),
    observeContext: (input) => controller.observeContext(input),
    handleExperimentalIdle: (event) => controller.handleExperimentalIdle(event),
    handlePrimaryFailure: (error, parentSessionId) =>
      controller.handlePrimaryFailure(error, parentSessionId),
    handleUnprovedSuccessfulIdle: (parentSessionId) =>
      controller.handleUnprovedSuccessfulIdle(parentSessionId),
    dispose: () => controller.dispose(),
  }
  return attachment
}

function detachCandidateHost(entry, attachment) {
  if (!attachment || !entry.candidateAttachments?.has(attachment)) return
  entry.candidateAttachments.delete(attachment)
  if (entry.candidateAttachment !== attachment) return
  const current = [...entry.candidateAttachments.keys()].at(-1) || null
  entry.candidateAttachment = current
  entry.candidateHost = current?.host || null
}

function recoverCandidateParents(runtime, controller) {
  const { entry, board } = runtime
  for (const parentSessionId of candidateParents(board)) {
    if (!controller || !currentCandidateHost(entry)) {
      reportUnsupportedCandidate(entry, parentSessionId)
      continue
    }
    const activationFailed = () =>
      reportCandidateDiagnostic(entry, {
        code: "ERR_CANDIDATE_ACTIVATION",
        parentSessionId,
        message: "Candidate recovery activation failed; dispatch remains paused",
      })
    let activation
    try {
      // Core's existing-candidate branch is idempotent and does not repeat the
      // legacy projection. The controller needs this to recreate memory-only
      // parent state before its single post-reconciliation setup pass.
      activation = controller.activate(parentSessionId)
    } catch (error) {
      if (error?.code !== "ERR_DURABLE_STORE_REQUIRED") activationFailed()
      continue
    }
    Promise.resolve(activation).catch((error) => {
      if (error?.code !== "ERR_DURABLE_STORE_REQUIRED") activationFailed()
    })
  }
}

async function releaseBoardRuntime(runtime) {
  const { entry } = runtime
  entry.references = Math.max(0, entry.references - 1)
  if (entry.references > 0) {
    const { board } = await runtime.ready
    await board.flush()
    return
  }

  if (!entry.owned) {
    const { board } = await runtime.ready
    entry.unsubscribe?.()
    await board.flush()
    return
  }

  // Keep the closing entry installed until every write and close has settled.
  // Concurrent setup waits here, then opens the next Board from the quiescent store.
  entry.closingPromise = (async () => {
    const { board } = await runtime.ready
    entry.unsubscribe?.()
    try {
      await entry.candidateController?.dispose()
      await board.close()
    } finally {
      if (boardEntriesByPath.get(entry.filePath) === entry) {
        boardEntriesByPath.delete(entry.filePath)
      }
    }
  })()
  await entry.closingPromise
}

function findJob(board, idOrAlias) {
  return board.get(idOrAlias) || board.list().find((job) => job.hostTaskId === idOrAlias)
}

function findHostJob(board, hostTaskId) {
  return board.list().find((job) => job.host === HOST && job.hostTaskId === hostTaskId)
}

function registerLaunch(board, hostTaskId, parentSessionId, agent, description) {
  return board.registerLaunch({
    host: HOST,
    hostTaskId,
    parentSessionId,
    agent,
    description,
  })
}

function normalizeTerminalState(state) {
  if (state === "error") return "failed"
  if (state === "interrupted") return "cancelled"
  return state
}

function markHostTerminal(board, hostTaskId, state, { resultSummary, error } = {}) {
  const job = findHostJob(board, hostTaskId)
  if (!job) return undefined
  const terminalState = normalizeTerminalState(state)
  return board.markTerminal(job.id, {
    state: terminalState,
    ...(resultSummary !== undefined ? { resultSummary } : {}),
    ...(error !== undefined
      ? { error }
      : terminalState === "failed" && resultSummary
        ? { error: { message: resultSummary } }
        : {}),
  })
}

function recoveryError(error) {
  const status = error?.status ?? error?.statusCode ?? error?.response?.status
  const missing =
    status === 404 ||
    error?.code === "ENOENT" ||
    error?.code === "NOT_FOUND" ||
    error?.name === "NotFoundError"
  return {
    kind: missing ? "missing" : "unreadable",
    reason: typeof error?.message === "string" ? error.message : String(error),
  }
}

function sessionOutcome(response, { statuslessKind = "unreadable" } = {}) {
  const hasSessionState =
    response &&
    typeof response === "object" &&
    (["executionState", "state", "status", "outcome"].some((field) => field in response) ||
      typeof response.execution?.state === "string")
  if (response?.error && !hasSessionState) return recoveryError(response.error)
  const session =
    response && typeof response === "object" && "data" in response ? response.data : response
  if (!session) return { kind: "missing", reason: "host session not found" }

  const statusValue =
    session.executionState ??
    session.state ??
    (typeof session.status === "string" ? session.status : session.status?.type) ??
    session.execution?.state ??
    session.outcome
  const status = typeof statusValue === "string" ? statusValue.toLowerCase() : undefined
  const resultSummary = [session.resultSummary, session.result, session.output].find(
    (value) => typeof value === "string"
  )
  const errorMessage =
    typeof session.error === "string"
      ? session.error
      : typeof session.error?.message === "string"
        ? session.error.message
        : undefined

  if (["completed", "succeeded", "success", "idle"].includes(status)) {
    return { kind: "terminal", state: "completed", resultSummary }
  }
  if (["error", "failed"].includes(status)) {
    return {
      kind: "terminal",
      state: "failed",
      resultSummary,
      error: errorMessage ? { message: errorMessage } : { message: "host session failed" },
    }
  }
  if (["cancelled", "canceled", "interrupted", "aborted"].includes(status)) {
    return { kind: "terminal", state: "cancelled", resultSummary }
  }
  if (["running", "busy", "active", "cancelling", "pending"].includes(status)) {
    return { kind: "active" }
  }
  if (
    statuslessKind === "active" &&
    statusValue === undefined &&
    typeof session === "object" &&
    !Array.isArray(session)
  ) {
    return { kind: "active" }
  }
  return {
    kind: "unreadable",
    reason: status
      ? `Unrecognized host session state: ${status}`
      : "Host session has no readable execution state or outcome",
  }
}

async function queryV1Session(client, job) {
  if (typeof client?.session?.get !== "function") {
    return { kind: "unreadable", reason: "OpenCode session query is unavailable" }
  }
  try {
    return sessionOutcome(await client.session.get({ path: { id: job.hostTaskId } }))
  } catch (error) {
    return recoveryError(error)
  }
}

async function queryV2Session(ctx, job) {
  if (typeof ctx.session?.get !== "function") {
    return { kind: "unreadable", reason: "OpenCode session query is unavailable" }
  }
  try {
    return sessionOutcome(await ctx.session.get({ sessionID: job.hostTaskId }), {
      statuslessKind: "active",
    })
  } catch (error) {
    return recoveryError(error)
  }
}

// OpenCode owns the end marker; the heading/sentinel/acknowledgement anchors
// come from Core so they cannot drift out of sync with the rendered Board.
const JOB_BOARD_END = "<!-- omagents-job-board-end -->"

function formatJobBoardBlock(boardText) {
  return `${boardText}\n${JOB_BOARD_END}`
}

function remainingTextAfterBoard(text, end, hasReplacement) {
  const remainder = text.slice(end)
  // When removing a block, drop the two-newline separator that followed it. The
  // old injector always prepended the Board, so an appended-legacy prefix left
  // behind as trailing whitespace is unreachable in practice.
  return hasReplacement ? remainder : remainder.replace(/^\r?\n\r?\n/, "")
}

function replaceExistingJobBoard(text, boardText) {
  const start = text.indexOf(JOB_BOARD_HEADING)
  if (start < 0 || !text.slice(start).includes(JOB_BOARD_SENTINEL)) {
    return undefined
  }
  const replacement = boardText ? formatJobBoardBlock(boardText) : ""

  const markedEnd = text.indexOf(JOB_BOARD_END, start)
  if (markedEnd >= 0) {
    const end = markedEnd + JOB_BOARD_END.length
    const remainder = remainingTextAfterBoard(text, end, !!replacement)
    return `${text.slice(0, start)}${replacement}${remainder}`
  }

  // Blocks written before the end marker existed end with the acknowledgement
  // when outcomes were present, or with a trailing newline for active-only
  // Boards (followed by the two-newline user-text separator).
  const acknowledged = text.indexOf(JOB_BOARD_ACK, start)
  const activeOnlySeparator = text.indexOf("\n\n\n", start)
  if (acknowledged >= 0 && (activeOnlySeparator < 0 || acknowledged < activeOnlySeparator)) {
    const end = acknowledged + JOB_BOARD_ACK.length
    const remainder = remainingTextAfterBoard(text, end, !!replacement)
    return `${text.slice(0, start)}${replacement}${remainder}`
  }
  if (activeOnlySeparator >= 0) {
    const end = activeOnlySeparator + 1
    const remainder = remainingTextAfterBoard(text, end, !!replacement)
    return `${text.slice(0, start)}${replacement}${remainder}`
  }
  return undefined
}

function isOwnedBoardPart(part) {
  if (part?.type !== "text" || typeof part.text !== "string") return false
  return (
    part.text.startsWith(JOB_BOARD_HEADING) &&
    part.text.includes(JOB_BOARD_SENTINEL) &&
    part.text.trimEnd().endsWith(JOB_BOARD_END)
  )
}

function createBoardPart(parts, block, cloneReferencePart) {
  if (!cloneReferencePart) return { type: "text", text: block }
  const reference = parts.find((part) => part?.type === "text")
  // V1 mirrors the upstream superpowers injector and intentionally clones the
  // reference text part (including its `id`). No V1 host is available to verify
  // duplicate-part-id persistence, so this is a deliberate accepted assumption.
  return reference ? { ...reference, type: "text", text: block } : { type: "text", text: block }
}

function updateBoardPart(parts, boardText, { cloneReferencePart = false } = {}) {
  const owned = parts.find(isOwnedBoardPart)
  if (owned) {
    if (boardText) owned.text = formatJobBoardBlock(boardText)
    else parts.splice(parts.indexOf(owned), 1)
  } else {
    // Legacy boards were embedded in a text part alongside the user's words.
    // Extract the block from the first part that carries the sentinel, keeping
    // the surrounding text intact, then add the Board as its own part.
    let legacyIndex = -1
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index]
      if (part?.type !== "text" || typeof part.text !== "string") continue
      if (!part.text.includes(JOB_BOARD_SENTINEL)) continue
      legacyIndex = index
      break
    }

    if (legacyIndex >= 0) {
      const part = parts[legacyIndex]
      const replaced = replaceExistingJobBoard(part.text, "")
      if (replaced === undefined) return { updated: false, contextText: "" }
      part.text = replaced
      if (part.text === "") parts.splice(legacyIndex, 1)
      if (boardText) {
        parts.unshift(createBoardPart(parts, formatJobBoardBlock(boardText), cloneReferencePart))
      }
    } else if (boardText) {
      parts.unshift(createBoardPart(parts, formatJobBoardBlock(boardText), cloneReferencePart))
    } else {
      return { updated: false, contextText: "" }
    }
  }

  const ownedAfter = parts.find(isOwnedBoardPart)
  return { updated: true, contextText: ownedAfter ? ownedAfter.text : "" }
}

function injectBoardIntoParts(board, sessionID, parts, { cloneReferencePart = false } = {}) {
  const boardText = buildOpenCodeJobBoardContext(board, sessionID)
  const { updated, contextText } = updateBoardPart(parts, boardText, { cloneReferencePart })
  if (!updated) return
  const injectedIds = board
    .listPendingOutcomes(sessionID)
    .filter((job) => contextText.includes(`- ${job.alias} / ${job.hostTaskId} /`))
    .map((job) => job.id)
  if (injectedIds.length > 0) board.markInjected(injectedIds)
}

async function injectCurrentBoardIntoParts({ board, entry, parentSessionId, parts }) {
  let capture
  try {
    capture = board.captureCurrentDelivery(parentSessionId)
  } catch (error) {
    clearLegacyPresentation(entry, parentSessionId)
    throw error
  }

  if (entry.storageDurable === true) {
    try {
      await board.flush()
    } catch {
      clearLegacyPresentation(entry, parentSessionId)
      return []
    }
  }

  let updated
  let contextText
  try {
    const boardText = buildOpenCodeJobBoardContext(board, parentSessionId, capture)
    ;({ updated, contextText } = updateBoardPart(parts, boardText))
  } catch (error) {
    clearLegacyPresentation(entry, parentSessionId)
    throw error
  }
  if (!updated) {
    clearLegacyPresentation(entry, parentSessionId)
    return []
  }

  let presented
  try {
    const matches = matchOpenCodePresentedOutcomes(capture, contextText)
    presented = board.observePresentedOutcomes(parentSessionId, matches)
  } catch {
    clearLegacyPresentation(entry, parentSessionId)
    return []
  }
  recordLegacyPresentation(entry, parentSessionId, presented)
  return presented
}

/**
 * Create the OpenCode 1.x hooks. The returned hook shape remains synchronous;
 * each Board-dependent hook awaits the same opened Core Board.
 */
export function createParallelHooks(ctx) {
  const { client } = ctx || {}
  const pendingCalls = new Map()
  const runtime = createBoardRuntime(ctx, (job) => queryV1Session(client, job))

  try {
    ensureBackgroundSubagentsEnv()
  } catch {
    // Best-effort host capability setup.
  }

  return {
    "experimental.chat.system.transform": async (_input, output) => {
      output.system = output.system || []
      if (output.system.includes(PARALLEL_SYSTEM_PROMPT)) return
      output.system.push(PARALLEL_SYSTEM_PROMPT)
    },

    "tool.execute.before": async (input, output) => {
      if (input.tool !== "task") return
      const args = output.args
      if (!args) return
      pendingCalls.set(input.callID, {
        parentSessionId: input.sessionID,
        agentType: args.subagent_type || "general",
        label: args.description || "",
      })
    },

    "tool.execute.after": async (input, output) => {
      if (input.tool !== "task") return
      const pending = pendingCalls.get(input.callID)
      if (!pending) return
      pendingCalls.delete(input.callID)

      const outputText = typeof output.output === "string" ? output.output : ""
      const taskID = parseTaskIdFromOutput(outputText)
      const state = parseTaskStateFromOutput(outputText)
      if (!taskID || !state) return

      const { board } = await runtime.ready
      registerLaunch(board, taskID, pending.parentSessionId, pending.agentType, pending.label)
      if (state !== "running") {
        markHostTerminal(board, taskID, state, {
          resultSummary: parseTaskResultFromOutput(outputText),
        })
      }
    },

    "experimental.chat.messages.transform": async (_input, output) => {
      if (!output.messages || output.messages.length === 0) return
      const { board } = await runtime.ready

      for (const msg of output.messages) {
        if (msg.info?.role !== "user") continue
        for (const part of msg.parts || []) {
          if (!part.synthetic || typeof part.text !== "string") continue
          const taskID = parseTaskIdFromOutput(part.text)
          const state = parseTaskStateFromOutput(part.text)
          if (!taskID || !state || state === "running") continue
          markHostTerminal(board, taskID, state, {
            resultSummary: parseTaskResultFromOutput(part.text),
          })
        }
      }

      let lastUser = null
      for (let index = output.messages.length - 1; index >= 0; index -= 1) {
        if (output.messages[index].info?.role === "user") {
          lastUser = output.messages[index]
          break
        }
      }
      if (!lastUser) return
      lastUser.parts = lastUser.parts || []

      const sessionID =
        output.messages[0]?.info?.sessionID ||
        output.messages[0]?.sessionID ||
        _input?.sessionID ||
        undefined
      injectBoardIntoParts(board, sessionID, lastUser.parts, { cloneReferencePart: true })
    },

    event: async ({ event }) => {
      const { board } = await runtime.ready
      const type = event?.type
      const properties = event?.properties || {}
      const sessionID = properties.sessionID || properties.id

      if (
        (type === "session.idle" || (type === "session.status" && properties.type === "idle")) &&
        sessionID
      ) {
        board.acknowledgeInjected(sessionID)
        const job = findHostJob(board, sessionID)
        if (job?.executionState === "running") {
          markHostTerminal(board, sessionID, "completed")
        }
        return
      }

      if (type === "session.status" && properties.type === "busy") {
        if (sessionID && findHostJob(board, sessionID)) writeTuiState(board, runtime.tuiStatePath)
        return
      }

      if (type === "session.execution.succeeded" && sessionID) {
        markHostTerminal(board, sessionID, "completed")
        return
      }
      if (
        (type === "session.execution.failed" ||
          (type === "session.status" && ["error", "failed"].includes(properties.type))) &&
        sessionID
      ) {
        const message = properties.error?.message
        markHostTerminal(board, sessionID, "failed", {
          ...(message ? { error: { message } } : {}),
        })
        return
      }
      if (
        (type === "session.execution.interrupted" ||
          (type === "session.status" && ["cancelled", "interrupted"].includes(properties.type))) &&
        sessionID
      ) {
        markHostTerminal(board, sessionID, "cancelled")
        return
      }

      if (type === "session.deleted" && sessionID) {
        const job = findHostJob(board, sessionID)
        if (job && ["running", "cancelling"].includes(job.executionState)) {
          board.markTerminal(job.id, {
            state: "interrupted",
            error: { code: "HOST_MISSING", message: "host session was deleted" },
          })
        }
        for (const [key, pending] of pendingCalls) {
          if (pending.parentSessionId === sessionID) pendingCalls.delete(key)
        }
      }
    },

    config: async (config) => {
      config.command = config.command || {}
      if (!config.command.ps) {
        config.command.ps = {
          template: PS_COMMAND_TEMPLATE,
          description: "Show running background tasks",
        }
      }
    },

    tool: {
      parallel_status: {
        description:
          "Check the status of all background tasks for the current session. Returns a JSON summary of all tracked background jobs including their state (running/completed/error), elapsed time, and result summaries.",
        args: {
          session_id: {
            type: "string",
            description: "Optional session ID. If not provided, returns all jobs.",
          },
        },
        async execute(args) {
          const { board } = await runtime.ready
          return JSON.stringify(buildLegacyParallelStatus(board, args.session_id), null, 2)
        },
      },

      cancel_task: {
        description:
          "Cancel a running background task by its task ID or alias. Aborts the underlying session.",
        args: {
          task_id: {
            type: "string",
            description: "The task ID or alias of the background task to cancel.",
          },
        },
        async execute(args) {
          const id = args.task_id
          if (!id) return "Error: task_id is required."
          const { board } = await runtime.ready
          const job = findJob(board, id)
          if (!job) return `Error: No background task found with ID or alias '${id}'.`
          if (job.executionState !== "running") {
            return `Task '${job.alias}' is already in state: ${job.executionState}.`
          }
          if (typeof client?.session?.abort !== "function") {
            return `Error cancelling task '${job.alias}': OpenCode session abort is unavailable.`
          }

          try {
            await client.session.abort({ path: { id: job.hostTaskId } })
            board.requestCancellation(job.id)
            return `Cancellation requested for task '${job.alias}' (${job.hostTaskId}).`
          } catch (error) {
            return `Error cancelling task '${job.alias}': ${error.message}`
          }
        },
      },
    },
  }
}

// ─── OpenCode V2 host parsing ────────────────────────────────────────────────

const V2_SUBAGENT_COMPLETION_RE =
  /<subagent\s+sessionID="([^"]+)"\s+state="(completed|error|failed|cancelled|interrupted)"[^>]*>([\s\S]*?)<\/subagent>/

function hasV2SyntheticOrigin(message, part, event) {
  return (
    event?.synthetic === true ||
    event?.origin === "native" ||
    message?.synthetic === true ||
    message?.origin === "native" ||
    message?.info?.synthetic === true ||
    message?.info?.origin === "native" ||
    part?.synthetic === true ||
    part?.origin === "native"
  )
}

function extractV2ChildSessionID(result) {
  if (!result || typeof result !== "object") return undefined
  if (typeof result.metadata?.sessionID === "string" && result.metadata.sessionID) {
    return result.metadata.sessionID
  }
  if (typeof result.output?.sessionID === "string" && result.output.sessionID) {
    return result.output.sessionID
  }
  const text = typeof result.content === "string" ? result.content : ""
  return /sessionID:\s*([^\s()]+)/.exec(text)?.[1]
}

function extractV2ResultStatus(result) {
  if (!result || typeof result !== "object") return undefined
  if (typeof result.metadata?.status === "string") return result.metadata.status
  if (typeof result.output?.status === "string") return result.output.status
  return undefined
}

function classifyV2Interruption(reason) {
  if (reason === "user") return "cancelled"
  if (reason === "shutdown") return "shutdown"
  return "interrupted"
}

function handleV2Event(board, pendingCalls, event, tuiStatePath, { acknowledgeIdle } = {}) {
  const type = event?.type
  if (typeof type !== "string") return
  const data = event.data && typeof event.data === "object" ? event.data : {}
  const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined

  if (type === "session.idle") {
    if (!sessionID) return
    const job = findHostJob(board, sessionID)
    if (job) {
      if (job.executionState === "running") markHostTerminal(board, sessionID, "completed")
    } else {
      acknowledgeIdle?.(sessionID)
    }
    return
  }
  if (type === "session.status" && data.type === "busy") {
    if (sessionID && findHostJob(board, sessionID)) writeTuiState(board, tuiStatePath)
    return
  }
  if (type === "session.execution.succeeded") {
    if (sessionID) markHostTerminal(board, sessionID, "completed")
    return
  }
  if (type === "session.execution.failed") {
    const message = typeof data.error?.message === "string" ? data.error.message : undefined
    if (sessionID) {
      markHostTerminal(board, sessionID, "failed", {
        ...(message ? { error: { message } } : {}),
      })
    }
    return
  }
  if (type === "session.execution.interrupted") {
    if (!sessionID) return
    const interruption = classifyV2Interruption(data.reason)
    if (interruption === "shutdown") return
    const job = findHostJob(board, sessionID)
    if (!job) return
    if (interruption === "interrupted") {
      board.markTerminal(job.id, { state: "interrupted" })
    } else {
      markHostTerminal(board, sessionID, interruption)
    }
    return
  }
  if (type === "session.deleted" && sessionID) {
    const job = findHostJob(board, sessionID)
    if (job && ["running", "cancelling"].includes(job.executionState)) {
      board.markTerminal(job.id, {
        state: "interrupted",
        error: { code: "HOST_MISSING", message: "host session was deleted" },
      })
    }
    for (const [key, pending] of pendingCalls) {
      if (pending.parentSessionId === sessionID) pendingCalls.delete(key)
    }
  }
}

/** Register the Core-backed parallel engine with an OpenCode 2.x context. */
export async function setupParallelV2(ctx, options = {}) {
  if (!ctx || typeof ctx.tool?.hook !== "function" || typeof ctx.session?.hook !== "function") {
    return
  }

  const pendingCalls = new Map()
  const runtime = createBoardRuntime(ctx, (job) => queryV2Session(ctx, job))
  const { board } = await runtime.ready
  const entry = runtime.entry
  const hasCandidateOption = Object.hasOwn(options, "candidateHost")
  const candidateAttachment = hasCandidateOption
    ? await attachCandidateHost({ entry, board }, options.candidateHost)
    : null
  if (hasCandidateOption) options.onCandidateController?.(entry.candidateController)
  if (candidateAttachment) {
    // Every genuine supported attachment gets one idempotent existing-candidate
    // recovery activation. The controller and its per-parent queues stay shared.
    recoverCandidateParents({ entry, board }, entry.candidateController)
  } else if (!currentCandidateHost(entry)) {
    recoverCandidateParents({ entry, board }, undefined)
  }

  let closed = false
  const parentTails = new Map()
  const pendingHumanTurns = (entry.pendingHumanTurns ||= new Map())
  const pendingHumanPasses = (entry.pendingHumanPasses ||= new Map())
  const seenHumanMessages = (entry.seenHumanMessages ||= new Set())
  const forkSessions = (entry.forkSessions ||= new Set())
  const initializedPrimaryScopes = (entry.initializedPrimaryScopes ||= new Set())
  const forkCopiedMessageIds = (entry.forkCopiedMessageIds ||= new Map())
  const forkBoundaries = (entry.forkBoundaries ||= new Map())

  function acknowledgeLegacyIdle(parentSessionId) {
    if (closed || isCandidateParent(board, parentSessionId)) return []
    return acknowledgeLegacyPresentation(entry, parentSessionId)
  }

  function primaryMessageId(message) {
    const id = message?.id ?? message?.info?.id
    return typeof id === "string" && id ? id : undefined
  }

  function removeCopiedBoard(message) {
    const parts = Array.isArray(message?.content)
      ? message.content
      : Array.isArray(message?.parts)
        ? message.parts
        : undefined
    if (parts) updateBoardPart(parts, "")
  }

  async function initializePrimaryScope(parentSessionId, messages) {
    if (initializedPrimaryScopes.has(parentSessionId)) {
      return {
        fork: forkSessions.has(parentSessionId),
        first: false,
        copied: forkCopiedMessageIds.get(parentSessionId) || new Set(),
        skipNativeScan: false,
      }
    }

    let fork = forkSessions.has(parentSessionId)
    if (!fork || !forkBoundaries.has(parentSessionId)) {
      let info
      try {
        if (typeof ctx.session?.get !== "function") throw new TypeError("session query unavailable")
        const response = await ctx.session.get({ sessionID: parentSessionId })
        info = response?.data ?? response
      } catch {
        return { fork, first: true, copied: new Set(), skipNativeScan: true }
      }
      if (info?.fork) {
        fork = true
        forkSessions.add(parentSessionId)
        if (info.fork.boundary !== undefined && info.fork.boundary !== null) {
          forkBoundaries.set(parentSessionId, info.fork.boundary)
        }
      }
    }

    if (!fork) {
      initializedPrimaryScopes.add(parentSessionId)
      return { fork: false, first: true, copied: new Set(), skipNativeScan: false }
    }

    const copied = new Set()
    const boundary = forkBoundaries.get(parentSessionId)
    let atOrBeforeBoundary = true
    let boundaryEncountered = boundary === undefined
    for (const message of messages) {
      const id = primaryMessageId(message)
      if ((boundary === undefined || atOrBeforeBoundary) && id) copied.add(id)
      if (boundary !== undefined && id === boundary) {
        atOrBeforeBoundary = false
        boundaryEncountered = true
      }
    }
    if (!boundaryEncountered) {
      return { fork: true, first: true, copied, boundary, skipNativeScan: true }
    }
    initializedPrimaryScopes.add(parentSessionId)
    forkCopiedMessageIds.set(parentSessionId, copied)
    return { fork: true, first: true, copied, boundary, skipNativeScan: false }
  }

  function enqueueCandidate(parentSessionId, work) {
    if (closed || !isCandidateParent(board, parentSessionId)) return Promise.resolve(undefined)
    const previous = parentTails.get(parentSessionId) || Promise.resolve()
    const result = previous.then(() => (closed ? undefined : work()))
    const tail = result.catch((error) => {
      warnIfDebug("[omagents] v2 candidate parent work failed:", error?.message || error)
    })
    parentTails.set(parentSessionId, tail)
    void tail.finally(() => {
      if (parentTails.get(parentSessionId) === tail) parentTails.delete(parentSessionId)
    })
    return result
  }

  function requestCandidatePass(parentSessionId, reason) {
    if (closed || !isCandidateParent(board, parentSessionId)) return
    const controller = entry.candidateController
    if (!controller || !currentCandidateHost(entry)) {
      reportUnsupportedCandidate(entry, parentSessionId)
      return
    }
    try {
      observeCandidateWork(controller.trigger(parentSessionId, reason))
    } catch (error) {
      warnIfDebug("[omagents] v2 candidate trigger failed:", error?.message || error)
    }
  }

  function commitCandidate(parentSessionId, operation) {
    return enqueueCandidate(parentSessionId, async () => {
      const committed = await operation()
      if (committed?.event) requestCandidatePass(parentSessionId, "semantic-commit")
      return committed
    })
  }

  function registerV2Launch(hostTaskId, parentSessionId, agent, description) {
    if (!isCandidateParent(board, parentSessionId)) {
      return registerLaunch(board, hostTaskId, parentSessionId, agent, description)
    }
    return commitCandidate(parentSessionId, () =>
      board.appendSemanticEvent({
        type: "launch",
        launch: {
          host: HOST,
          hostTaskId,
          parentSessionId,
          agent,
          description,
        },
      })
    )
  }

  function markV2Terminal(hostTaskId, state, { resultSummary, error } = {}) {
    const job = findHostJob(board, hostTaskId)
    if (!job) return undefined
    if (!isCandidateParent(board, job.parentSessionId)) {
      return markHostTerminal(board, hostTaskId, state, { resultSummary, error })
    }
    const terminalState = state === "error" ? "failed" : state
    const terminalError =
      error ??
      (terminalState === "failed" && resultSummary ? { message: resultSummary } : undefined)
    return commitCandidate(job.parentSessionId, () =>
      board.appendSemanticEvent({
        type: "terminal",
        idOrAlias: job.id,
        state: terminalState,
        ...(resultSummary !== undefined ? { resultSummary } : {}),
        ...(terminalError !== undefined ? { error: terminalError } : {}),
      })
    )
  }

  function requestV2Cancellation(job) {
    if (!isCandidateParent(board, job.parentSessionId)) {
      return board.requestCancellation(job.id)
    }
    return commitCandidate(job.parentSessionId, () =>
      board.appendSemanticEvent({ type: "cancellation", idOrAlias: job.id })
    )
  }

  async function scanV2Text(text, authenticated = true) {
    if (!authenticated || typeof text !== "string" || !text.includes("<subagent")) return
    const match = V2_SUBAGENT_COMPLETION_RE.exec(text)
    if (!match) return
    const [, sessionID, state, body] = match
    await markV2Terminal(sessionID, state, { resultSummary: body?.trim() || undefined })
  }

  async function readCandidateHostContext(parentSessionId) {
    const host = currentCandidateHost(entry)
    if (!entry.candidateController || !host) return null
    try {
      const [modelRef, compactionEpoch] = await Promise.all([
        host.getModelRef(parentSessionId),
        host.getCompactionEpoch(parentSessionId),
      ])
      return { modelRef, compactionEpoch, hostVersion: host.hostVersion }
    } catch {
      reportUnsupportedCandidate(entry, parentSessionId)
      return null
    }
  }

  function humanDelivery(event, parentSessionId) {
    const message = event?.message
    const id = message?.id ?? event?.messageId ?? event?.messageID
    const role = message?.role ?? event?.role
    const parts = [
      ...(Array.isArray(message?.parts) ? message.parts : []),
      ...(Array.isArray(message?.content) ? message.content : []),
    ]
    if (
      typeof id !== "string" ||
      !id ||
      role !== "user" ||
      hasV2SyntheticOrigin(message, undefined, event) ||
      parts.some((part) => hasV2SyntheticOrigin(undefined, part))
    ) {
      return null
    }
    const text = [event?.text, message?.text, ...(message?.parts || []).map((part) => part?.text)]
      .filter((part) => typeof part === "string")
      .join("\n")
    if (text.startsWith("OMAGENTS_DURABLE_EVENT_V1\n")) return null
    const key = JSON.stringify([parentSessionId, id])
    if (seenHumanMessages.has(key)) return pendingHumanPasses.get(key) || null
    seenHumanMessages.add(key)
    if (seenHumanMessages.size > 200)
      seenHumanMessages.delete(seenHumanMessages.values().next().value)
    const human = { key, id, parentSessionId, baseline: null, turnPublished: false }
    pendingHumanPasses.set(key, human)
    return human
  }

  function requestAcceptedHumanPass(human) {
    if (pendingHumanPasses.get(human.key) !== human) return
    const controller = entry.candidateController
    if (!controller || !currentCandidateHost(entry)) {
      reportUnsupportedCandidate(entry, human.parentSessionId)
      return
    }

    // The accepted pass belongs to the shared entry, not the setup that happened
    // to receive it. A surviving setup can claim it after the origin queue closes.
    pendingHumanPasses.delete(human.key)
    try {
      observeCandidateWork(controller.trigger(human.parentSessionId, "human-message"))
    } catch (error) {
      warnIfDebug("[omagents] v2 candidate trigger failed:", error?.message || error)
    }
  }

  function routeCandidateInbox(event, parentSessionId) {
    const human = humanDelivery(event, parentSessionId)
    if (human && !human.turnPublished) {
      human.turnPublished = true
      // Publish synchronously: the matching primary context can run before the
      // delivered-event queue or either host-context read has completed.
      pendingHumanTurns.set(human.key, human)
      human.baseline = readCandidateHostContext(parentSessionId)
    }

    return enqueueCandidate(parentSessionId, async () => {
      if (entry.candidateController) await entry.candidateController.handleInboxDelivered(event)
      else reportUnsupportedCandidate(entry, parentSessionId)
      if (human) requestAcceptedHumanPass(human)
    })
  }

  async function observeHumanCapacityChange(parentSessionId, messages) {
    for (const message of messages) {
      if (message?.role !== "user") continue
      const id = message?.id ?? message?.info?.id
      const key = JSON.stringify([parentSessionId, id])
      const pending = pendingHumanTurns.get(key)
      if (!pending) continue

      // Claim before awaiting so concurrent/repeated renders cannot consume the
      // same human turn. Other message IDs and parents retain independent state.
      pendingHumanTurns.delete(key)
      const baseline = await pending.baseline
      const current = await readCandidateHostContext(parentSessionId)
      if (!baseline || !current) continue
      if (current.modelRef !== baseline.modelRef || current.hostVersion !== baseline.hostVersion) {
        requestCandidatePass(parentSessionId, "capacity-context-change")
      }
    }
  }

  function routeV2Event(event) {
    const type = event?.type
    if (typeof type !== "string") return
    const data = event?.data && typeof event.data === "object" ? event.data : {}
    const sessionID =
      (typeof event?.sessionID === "string" && event.sessionID) ||
      (typeof data.sessionID === "string" && data.sessionID) ||
      undefined
    const job = sessionID ? findHostJob(board, sessionID) : undefined
    const candidateParent = sessionID && isCandidateParent(board, sessionID)
    const candidateJob = job && isCandidateParent(board, job.parentSessionId)

    if (type === "session.inbox.delivered" && candidateParent) {
      observeCandidateWork(routeCandidateInbox(event, sessionID))
      return
    }
    if (type === "session.compaction.completed" && candidateParent) {
      const epoch = data.epoch ?? event.epoch ?? data.compactionEpoch ?? event.compactionEpoch
      observeCandidateWork(
        enqueueCandidate(sessionID, async () => {
          const controller = entry.candidateController
          if (!controller) {
            reportUnsupportedCandidate(entry, sessionID)
            return
          }
          await controller.handleCompactionCompleted(sessionID, epoch)
        })
      )
      return
    }
    if (type === "session.fork") {
      const parentSessionId = data.parentSessionId ?? event.parentSessionId ?? sessionID
      const forkSessionId = data.forkSessionId ?? event.forkSessionId
      if (
        typeof forkSessionId === "string" &&
        typeof parentSessionId === "string" &&
        isCandidateParent(board, parentSessionId)
      ) {
        const controller = entry.candidateController
        if (controller && currentCandidateHost(entry)) {
          observeCandidateWork(controller.handleFork({ parentSessionId, forkSessionId }))
        } else {
          reportUnsupportedCandidate(entry, parentSessionId)
        }
        return
      }
    }
    if (type === "session.forked") {
      const sourceParentId = data.parentID ?? event.parentID
      if (typeof sourceParentId === "string" && isCandidateParent(board, sourceParentId)) return
      if (sessionID) {
        forkSessions.add(sessionID)
        if (data.boundary !== undefined && data.boundary !== null) {
          forkBoundaries.set(sessionID, data.boundary)
        }
      }
      return
    }
    if (type === "session.revert") {
      const parentSessionId = data.parentSessionId ?? event.parentSessionId ?? sessionID
      if (typeof parentSessionId === "string" && isCandidateParent(board, parentSessionId)) {
        observeCandidateWork(
          enqueueCandidate(parentSessionId, async () => {
            const controller = entry.candidateController
            if (!controller) {
              reportUnsupportedCandidate(entry, parentSessionId)
              return
            }
            await controller.handleRevert({
              parentSessionId,
              affectedEventIds: data.affectedEventIds ?? event.affectedEventIds,
              affectedAttemptIds: data.affectedAttemptIds ?? event.affectedAttemptIds,
              affectedMessageIds: data.affectedMessageIds ?? event.affectedMessageIds,
              ambiguous: data.ambiguous ?? event.ambiguous,
            })
          })
        )
        return
      }
    }
    if (
      [
        "session.compaction.ended",
        "session.compaction.failed",
        "session.revert.staged",
        "session.revert.cleared",
        "session.revert.committed",
      ].includes(type)
    ) {
      if (sessionID && !job && !candidateParent) clearLegacyPresentation(entry, sessionID)
      return
    }
    if (type === "experimental.idle" && candidateParent) {
      observeCandidateWork(
        enqueueCandidate(sessionID, async () => {
          const controller = entry.candidateController
          if (!controller) {
            reportUnsupportedCandidate(entry, sessionID)
            return
          }
          if (event?.lastSuccessfulPrimary) {
            const acknowledged = await controller.handleExperimentalIdle(event)
            if (acknowledged.length === 0) {
              await controller.handleUnprovedSuccessfulIdle(sessionID)
            }
          } else {
            await controller.handleUnprovedSuccessfulIdle(sessionID)
          }
        })
      )
      return
    }
    if (
      ["session.execution.failed", "session.execution.interrupted"].includes(type) &&
      candidateParent &&
      !job
    ) {
      observeCandidateWork(
        enqueueCandidate(sessionID, async () => {
          const controller = entry.candidateController
          if (!controller) {
            reportUnsupportedCandidate(entry, sessionID)
            return
          }
          await controller.handlePrimaryFailure(data.error, sessionID)
        })
      )
      return
    }
    if (type === "session.idle" && (candidateParent || candidateJob)) {
      if (!candidateParent) board.acknowledgeInjected(sessionID)
      if (job?.executionState === "running") {
        observeCandidateWork(markV2Terminal(sessionID, "completed"))
      }
      return
    }
    if (type.startsWith("session.execution.") && candidateJob) {
      if (type === "session.execution.succeeded") {
        observeCandidateWork(markV2Terminal(sessionID, "completed"))
      } else if (type === "session.execution.failed") {
        const message = typeof data.error?.message === "string" ? data.error.message : undefined
        observeCandidateWork(
          markV2Terminal(sessionID, "failed", {
            ...(message ? { error: { message } } : {}),
          })
        )
      } else if (type === "session.execution.interrupted") {
        observeCandidateWork(markV2Terminal(sessionID, "interrupted"))
      }
      return
    }
    if (type === "session.deleted" && candidateJob) {
      if (["running", "cancelling"].includes(job.executionState)) {
        observeCandidateWork(
          markV2Terminal(sessionID, "interrupted", {
            error: { code: "HOST_MISSING", message: "host session was deleted" },
          })
        )
      }
      for (const [key, pending] of pendingCalls) {
        if (pending.parentSessionId === sessionID) pendingCalls.delete(key)
      }
      return
    }
    if (
      ["session.execution.failed", "session.execution.interrupted"].includes(type) &&
      sessionID &&
      !job
    ) {
      clearLegacyPresentation(entry, sessionID)
    }
    handleV2Event(board, pendingCalls, event, runtime.tuiStatePath, {
      acknowledgeIdle: acknowledgeLegacyIdle,
    })
  }

  await ctx.tool.hook("execute.before", (event) => {
    try {
      if (event.tool !== "subagent") return
      const args = event.input
      if (!args || typeof args !== "object") return
      // A sessionID continuation is another round of an existing native child.
      // Keep its original terminal Board record sticky; native completion delivery
      // owns later rounds and historical notices must not reactivate old jobs.
      if (typeof args.sessionID === "string" && args.sessionID.length > 0) return
      pendingCalls.set(event.id, {
        parentSessionId: event.sessionID,
        agentType: typeof args.agent === "string" ? args.agent : "general",
        label: typeof args.description === "string" ? args.description : "",
      })
    } catch (error) {
      warnIfDebug("[omagents] v2 execute.before hook failed:", error.message)
    }
  })

  await ctx.tool.hook("execute.after", async (event) => {
    try {
      if (event.tool !== "subagent") return
      const pending = pendingCalls.get(event.id)
      if (!pending) return
      pendingCalls.delete(event.id)
      if (event.status !== "completed") return

      const result = event.result
      const childID = extractV2ChildSessionID(result)
      if (!childID) return
      await registerV2Launch(childID, pending.parentSessionId, pending.agentType, pending.label)
      const status = extractV2ResultStatus(result)
      if (["completed", "error", "failed", "cancelled", "interrupted"].includes(status)) {
        const text = typeof result?.output?.output === "string" ? result.output.output : undefined
        await markV2Terminal(childID, status, { resultSummary: text })
      }
    } catch (error) {
      warnIfDebug("[omagents] v2 execute.after hook failed:", error.message)
    }
  })

  await ctx.session.hook("experimental.idle", async (event) => {
    try {
      const sessionID = typeof event?.sessionID === "string" ? event.sessionID : undefined
      if (!sessionID || closed) return
      const job = findHostJob(board, sessionID)
      if (job) {
        if (!isCandidateParent(board, job.parentSessionId) && job.executionState === "running") {
          await markV2Terminal(sessionID, "completed")
        }
        return
      }
      acknowledgeLegacyIdle(sessionID)
    } catch (error) {
      warnIfDebug("[omagents] v2 idle hook failed:", error.message)
    }
  })

  await ctx.session.hook("fork", async (event) => {
    try {
      if (typeof event?.sessionID === "string" && event.sessionID) {
        forkSessions.add(event.sessionID)
      }
    } catch (error) {
      warnIfDebug("[omagents] v2 fork hook failed:", error.message)
    }
  })

  await ctx.session.hook("context", async (event) => {
    try {
      event.system = event.system || []
      if (
        !event.system.some(
          (part) => part?.type === "text" && part.text === PARALLEL_SYSTEM_PROMPT_V2
        )
      ) {
        event.system.push({ type: "text", text: PARALLEL_SYSTEM_PROMPT_V2 })
      }

      const requestKind = event.requestKind === undefined ? "primary" : event.requestKind
      if (requestKind !== "primary") return

      const messages = event.messages
      if (!Array.isArray(messages) || messages.length === 0) return
      const candidate = isCandidateParent(board, event.sessionID)
      if (
        !candidate &&
        requestKind === "primary" &&
        event.sessionID &&
        entry.candidateController &&
        currentCandidateHost(entry)
      ) {
        await entry.candidateController.handleFork({ forkSessionId: event.sessionID })
      }
      if (candidate && requestKind === "primary") {
        if (
          !event.system.some(
            (part) => part?.type === "text" && part.text === DURABLE_V2_SYSTEM_PROMPT
          )
        ) {
          event.system.push({ type: "text", text: DURABLE_V2_SYSTEM_PROMPT })
        }
      }
      const legacyScope =
        !candidate && typeof event.sessionID === "string" && event.sessionID
          ? await initializePrimaryScope(event.sessionID, messages)
          : { fork: false, copied: new Set(), skipNativeScan: false }
      for (const message of messages) {
        if (message.role !== "user") continue
        const messageId = primaryMessageId(message)
        const copied =
          !candidate && legacyScope.fork && (messageId ? legacyScope.copied.has(messageId) : true)
        if (copied) {
          removeCopiedBoard(message)
          continue
        }
        if (legacyScope.skipNativeScan) continue
        for (const part of message.content || []) {
          if (part?.type === "text") {
            await scanV2Text(part.text, !candidate || hasV2SyntheticOrigin(message, part, event))
          }
        }
      }

      if (candidate) {
        if (requestKind === "primary") {
          entry.candidateController?.observeContext({
            parentSessionId: event.sessionID,
            requestKind,
            messages,
          })
          await observeHumanCapacityChange(event.sessionID, messages)
        }
        return
      }

      let lastUser = null
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index].role === "user") {
          lastUser = messages[index]
          break
        }
      }
      if (!lastUser || !event.sessionID) return
      lastUser.content = lastUser.content || []
      await injectCurrentBoardIntoParts({
        board,
        entry,
        parentSessionId: event.sessionID,
        parts: lastUser.content,
      })
    } catch (error) {
      warnIfDebug("[omagents] v2 context hook failed:", error.message)
    }
  })

  const controller = new AbortController()
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        try {
          routeV2Event(event)
        } catch (error) {
          warnIfDebug("[omagents] v2 event handling failed:", error.message)
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        warnIfDebug("[omagents] v2 event stream ended:", error?.message || error)
      }
    } finally {
      clearAllLegacyPresentations(entry)
    }
  })()

  await ctx.tool.transform((editor) => {
    editor.add({
      name: "parallel_status",
      description:
        "Check the status of all background tasks for the current session. Returns a JSON summary of all tracked background jobs including their state (running/completed/error), elapsed time, and result summaries.",
      input: {
        type: "object",
        properties: {
          session_id: {
            type: "string",
            description: "Optional session ID. If not provided, returns all jobs.",
          },
        },
        additionalProperties: false,
      },
      execute: async (args) => ({
        content: JSON.stringify(
          buildLegacyParallelStatus(board, args?.session_id, [
            ...(entry.adapterDiagnostics || []),
            ...(entry.candidateDiagnostics || []),
          ]),
          null,
          2
        ),
      }),
    })

    editor.add({
      name: "cancel_task",
      description:
        "Cancel a running background task by its task ID or alias. Aborts the underlying session.",
      input: {
        type: "object",
        properties: {
          task_id: {
            type: "string",
            description: "The task ID or alias of the background task to cancel.",
          },
        },
        required: ["task_id"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const id = args?.task_id
        if (!id) return { content: "Error: task_id is required." }
        const job = findJob(board, id)
        if (!job) {
          return { content: `Error: No background task found with ID or alias '${id}'.` }
        }
        if (job.executionState !== "running") {
          return { content: `Task '${job.alias}' is already in state: ${job.executionState}.` }
        }
        if (typeof ctx.session?.interrupt !== "function") {
          return {
            content: `Error cancelling task '${job.alias}': OpenCode session interruption is unavailable.`,
          }
        }

        try {
          const result = await ctx.session.interrupt({
            sessionID: job.hostTaskId,
            continue: false,
          })
          if (result?.interrupted !== true) {
            return {
              content: `Host did not accept cancellation for task '${job.alias}' (${job.hostTaskId}).`,
            }
          }
          await requestV2Cancellation(job)
          return {
            content: `Cancellation requested for task '${job.alias}' (${job.hostTaskId}).`,
          }
        } catch (error) {
          return { content: `Error cancelling task '${job.alias}': ${error.message}` }
        }
      },
    })
  })

  try {
    const existing = await ctx.command.list()
    const items = Array.isArray(existing) ? existing : existing?.commands || existing?.items || []
    if (!items.some((command) => command?.name === "ps")) {
      await ctx.command.transform((editor) => {
        editor.add({
          name: "ps",
          description: "Show running background tasks",
          execute: async ({ sessionID, prompt, delivery }) => {
            await ctx.session.prompt({
              ...prompt,
              sessionID,
              text: PS_COMMAND_TEMPLATE,
              delivery,
            })
          },
        })
      })
    }
  } catch (error) {
    warnIfDebug("[omagents] v2 /ps command registration failed:", error.message)
  }

  let cleaned = false
  return async () => {
    if (cleaned) return
    cleaned = true
    closed = true
    clearAllLegacyPresentations(entry)
    detachCandidateHost(entry, candidateAttachment)
    controller.abort()
    await releaseBoardRuntime(runtime)
  }
}

// Auto-discovery accepts this descriptor, while index.js invokes the named
// exports to avoid registering a second engine.
export default {
  id: "omagents.parallel-engine",
  server: createParallelHooks,
  setup: () => {},
}
