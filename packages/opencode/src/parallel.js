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
  createBoardServiceClient,
  createInvocationContext,
  createTrustedResultWriter,
  describeUnsupportedJobSnapshot,
  fingerprintCurrentOutcome,
  fingerprintRequestManifest,
  isJobBoardPersistenceDegraded,
  isUnsupportedJobSnapshotVersionError,
  JOB_BOARD_ACK,
  JOB_BOARD_HEADING,
  JOB_BOARD_SENTINEL,
  renderHostToolPolicy,
  resolveBoardServicePaths,
  resolveHostCapabilities,
  resolveHostToolPolicy,
  sanitizePublicText,
  unsupportedResearchNativeEntry,
  view,
} from "../../core/src/index.js"
import {
  buildOpenCodeJobBoardContext,
  buildOpenCodeParallelStatus,
  buildTuiState,
  matchOpenCodePresentedOutcomes,
} from "./job-presenters.js"
import { assertCandidateHostPort } from "./durable-v2/host-port.js"
import { DURABLE_V2_SYSTEM_PROMPT } from "./durable-v2/instructions.js"
import { getJobStorePath, getTuiStatePath } from "./job-store-paths.js"

const HOST = "opencode-v2"

/**
 * Request-composition evidence owned by the plugin entry: the resident
 * contract text, the registered skill count, and the MCP server names.
 * `setupParallelV2()` keeps its single-argument production call shape (the
 * inactive-durable guard pins it), so evidence travels beside the call instead
 * of through an options port that could mask candidate activation.
 */
const requestEvidenceByContext = new WeakMap()

export function setRequestEvidence(ctx, evidence) {
  if (ctx === null || typeof ctx !== "object") return
  requestEvidenceByContext.set(ctx, evidence ?? {})
}

function readRequestEvidence(ctx) {
  if (ctx === null || typeof ctx !== "object") return {}
  return requestEvidenceByContext.get(ctx) ?? {}
}

/**
 * A newer file's custody is closed: no durable write, launch admission, replay,
 * or artifact write is possible while it stands.
 */
function isUnsupportedCustody(entry) {
  return entry.storageUnsupported !== undefined
}

/**
 * Live persistence evidence: an initialization failure, a lost fence, or a
 * rejected save/flush all withdraw durable admission immediately.
 */
function persistenceDegraded(entry) {
  if (entry.storageUnsupported !== undefined) return true
  if (entry.serviceUnavailable !== undefined) return true
  if (entry.client !== undefined && entry.client.durable !== true) return true
  if (entry.storageDurable !== true) return false
  return isJobBoardPersistenceDegraded(entry.board?.diagnostics)
}

function durableAdmissionOpen(entry) {
  return (
    entry.owned === true &&
    entry.ownership?.status === "owned" &&
    entry.storageDurable === true &&
    !persistenceDegraded(entry)
  )
}

/**
 * Runtime capability evidence for this storage entry. Everything the adapter
 * cannot prove stays `unknown`, and an unproven operation is refused. The
 * projection is recomputed on every read so a post-start persistence failure
 * withdraws durable launch admission, replay, and artifact writes.
 */
function resolveEntryCapabilities(entry) {
  const unsupported = isUnsupportedCustody(entry)
  const unavailable = entry.serviceUnavailable !== undefined
  const durable = entry.storageDurable === true && !persistenceDegraded(entry)
  const boardStatus = unsupported || unavailable ? "unsupported" : durable ? "durable" : "inline"
  const ownership = unsupported
    ? "not-owner"
    : unavailable
      ? entry.serviceUnavailable.recoveryRequired === true
        ? "recovery-required"
        : "not-owner"
      : entry.client !== undefined
        ? entry.client.durable === true
          ? "owned"
          : "not-owner"
        : entry.ownership?.status
  return resolveHostCapabilities({
    host: "opencode-v2",
    hostVersion: entry.hostVersion,
    evidence: {
      ownership,
      board: {
        status: boardStatus,
        writable: durable,
        artifacts: durable && entry.artifacts !== undefined,
      },
      hooks: {
        "session.interrupt": entry.hostHooks?.interrupt === true,
        // Continuation exists only through the native `subagent` follow-up
        // surface, and only a real host session ID observed on that surface
        // proves it. A prompt/text reference is never evidence.
        "session.followup": entry.hostHooks?.followup === true ? true : undefined,
      },
      activation: { tools: entry.hostHooks?.tools === true },
    },
  })
}

/** The specialized refusal for native admission while custody is unsupported. */
function unsupportedCustodyError(entry) {
  const error = new Error(
    entry.storageUnsupported?.message ??
      "This Job Board was written by a newer OmAgents Core and cannot admit launches"
  )
  error.code = "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION"
  error.version = entry.storageUnsupported?.version
  return error
}
// Both OpenCode generations share one authored policy. Core renders it per
// generation so the V1 `task(..., background: true)` spelling and the V2 native
// `subagent` spelling can never drift apart again.
const PARALLEL_SYSTEM_PROMPT = renderHostToolPolicy(resolveHostToolPolicy({ host: "opencode-v1" }))
const PARALLEL_SYSTEM_PROMPT_V2 = renderHostToolPolicy(
  resolveHostToolPolicy({ host: "opencode-v2" })
)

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

/**
 * Forget only the exact presented fingerprints one acknowledgement attempt
 * consumed. Evidence a later primary recorded during the asynchronous attempt
 * must survive, so a whole-parent clear would drop unacknowledged outcomes.
 */
function forgetLegacyPresentation(entry, parentSessionId, entries) {
  const jobs = entry.legacyPresentations?.get(parentSessionId)
  if (!jobs) return
  for (const { jobId, fingerprint } of entries ?? []) {
    const fingerprints = jobs.get(jobId)
    if (!fingerprints) continue
    fingerprints.delete(fingerprint)
    if (fingerprints.size === 0) jobs.delete(jobId)
  }
  if (jobs.size === 0) entry.legacyPresentations.delete(parentSessionId)
}

function clearAllLegacyPresentations(entry) {
  entry.legacyPresentations?.clear()
}

/**
 * Heuristic acknowledgement is a durable transition, not an in-memory label.
 *
 * The service connection is revalidated (and any previously queued write
 * confirmed) immediately before the mutation, and the acknowledgement's own
 * service-backed write is confirmed afterwards. On any failure the
 * unacknowledged notification state is restored for exactly the fingerprints
 * this runtime acknowledged, the runtime-presented evidence is cleared, and no
 * durable acknowledgement is claimed.
 */
function fencedPersistenceAvailable(entry) {
  return !persistenceDegraded(entry)
}

async function confirmLegacyDurability(entry) {
  if (!fencedPersistenceAvailable(entry)) return false
  try {
    await entry.ownership?.verify?.()
  } catch {
    return false
  }
  if (entry.storageDurable === true) {
    try {
      await entry.board.flush()
    } catch {
      return false
    }
  }
  return fencedPersistenceAvailable(entry)
}

async function commitLegacyAcknowledgement(entry, parentSessionId, entries) {
  if (entries.length === 0) return []
  if (!(await confirmLegacyDurability(entry))) return []
  let acknowledged
  try {
    acknowledged = await entry.board.acknowledgePresentedOutcomes(parentSessionId, entries)
  } catch {
    reportAdapterDiagnostic(entry, {
      code: "ERR_JOB_BOARD_PERSIST",
      message: "Durable Job Board acknowledgement failed; outcomes remain unacknowledged",
    })
    return []
  }
  if (acknowledged.length === 0) return []
  try {
    await entry.board.flush()
  } catch {
    try {
      await entry.board.restorePresentedOutcomes?.(parentSessionId, acknowledged)
    } catch {
      // The public restore never depends on durable success.
    }
    try {
      // Best effort: persist the rollback so the durable record also stops
      // claiming the unconfirmed acknowledgement.
      await entry.board.flush()
    } catch {
      // Persistence is already failing; the public state is restored above.
    }
    return []
  }
  return acknowledged
}

async function acknowledgeLegacyPresentation(entry, parentSessionId) {
  const jobs = entry.legacyPresentations?.get(parentSessionId)
  if (!jobs) return []
  const entries = [...jobs].flatMap(([jobId, fingerprints]) =>
    [...fingerprints].map((fingerprint) => ({ jobId, fingerprint }))
  )
  try {
    return await commitLegacyAcknowledgement(entry, parentSessionId, entries)
  } finally {
    forgetLegacyPresentation(entry, parentSessionId, entries)
  }
}

/** The deprecated `session.idle` fallback acknowledges the parent's injected set. */
async function acknowledgeLegacyInjected(entry, parentSessionId) {
  const entries = entry.board
    .list({ parentSessionId })
    .filter((job) => job.notificationState === "injected")
    .map((job) => ({ jobId: job.id, fingerprint: fingerprintCurrentOutcome(job) }))
  return commitLegacyAcknowledgement(entry, parentSessionId, entries)
}

const SERVICE_OWNERSHIP_LOST_CODE = "ERR_OPENCODE_PROFILE_TENURE_LOST"

/**
 * Adapter ownership facade over the shared Board Service connection.
 *
 * The service process, not this host, owns the profile tenure, mutation queue,
 * Board store, and artifact root. This handle only proves that the live service
 * connection is still admitting durable operations, so existing fail-closed
 * checks keep their meaning without opening a second writer here.
 */
function createServiceOwnership(client, entry) {
  const lost = () => {
    const error = new Error(
      "Profile tenure is no longer provable; durable Job Board writes are closed"
    )
    error.code = SERVICE_OWNERSHIP_LOST_CODE
    return error
  }
  return {
    status: "owned",
    owned: true,
    get admissionOpen() {
      return client.durable === true && !persistenceDegraded(entry)
    },
    assertOwned() {
      if (!this.admissionOpen) throw lost()
    },
    async verify() {
      if (client.durable !== true || persistenceDegraded(entry)) throw lost()
      return true
    },
    async close() {
      await client.dispose?.()
    },
  }
}

function createUnavailableBoard(profileId) {
  let listeners = new Set()
  const unavailable = () => {
    const error = new Error(
      "The profile Board Service is unavailable; durable Board operations are closed"
    )
    error.code = "ERR_BOARD_SERVICE_UNAVAILABLE"
    throw error
  }
  const snapshot = () => ({
    version: 2,
    revision: 0,
    jobs: [],
    parents: [],
    deliveries: [],
    gates: [],
    checkpoints: [],
    tombstones: [],
  })
  return {
    profileId,
    revision: 0,
    diagnostics: [],
    mutationQueue: undefined,
    now: () => Date.now(),
    get: () => undefined,
    list: () => [],
    listPendingOutcomes: () => [],
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    snapshot,
    exportLegacySnapshot: () => ({ version: 1, revision: 0, jobs: [], deliveries: [] }),
    getParentProtocol: () => undefined,
    listSemanticEvents: () => [],
    getLaunchGate: () => undefined,
    flush: unavailable,
    close: async () => {
      listeners = new Set()
    },
    registerLaunch: unavailable,
    bindHostTask: unavailable,
    prepareLaunch: unavailable,
    requestCancellation: unavailable,
    markTerminal: unavailable,
    markInjected: unavailable,
    acknowledgeInjected: unavailable,
    recordResult: unavailable,
    reconcile: unavailable,
    updateReaping: unavailable,
    recordLaunchAdmission: unavailable,
    markLaunchHandoff: unavailable,
    requestLaunchCancellation: unavailable,
    disposeLaunch: unavailable,
    enterLaunchGate: unavailable,
    reconcileHostRestart: unavailable,
    observePresentedOutcomes: unavailable,
    acknowledgePresentedOutcomes: unavailable,
    restorePresentedOutcomes: unavailable,
    prune: unavailable,
    activateCandidateParent: unavailable,
    appendSemanticEvent: unavailable,
    prepareCheckpoint: unavailable,
    reopenForRevert: unavailable,
    prepareAttempt: unavailable,
    recordAdmission: unavailable,
    markSegmentDelivered: unavailable,
    acknowledgeSegmentAttempt: unavailable,
    beginRecoveryPass: unavailable,
    blockCurrentAttempt: unavailable,
  }
}

function pathProfileRoot(filePath) {
  const storageRoot = path.dirname(filePath)
  return path.basename(storageRoot) === "omagents" ? path.dirname(storageRoot) : storageRoot
}

function serviceUnavailableDiagnostic(error) {
  if (error?.code === "ERR_BOARD_SERVICE_RECOVERY_REQUIRED") {
    return {
      code: "ERR_OPENCODE_BOARD_RECOVERY_REQUIRED",
      message:
        "The profile Board Service requires explicit recovery before it admits durable Board operations",
      recoveryRequired: true,
    }
  }
  if (error?.code === "ERR_BOARD_SERVICE_SNAPSHOT_UNREADABLE") {
    return {
      code: "ERR_OPENCODE_BOARD_NON_DURABLE",
      message:
        "The durable Job Board snapshot is unreadable or corrupt; it was preserved without starting a writer, so Board operations are closed",
    }
  }
  return {
    code: "ERR_OPENCODE_BOARD_NON_DURABLE",
    message: "The profile Board Service is unavailable; durable Board operations are closed",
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

  const profileRoot = pathProfileRoot(filePath)
  const profileId = resolveBoardServicePaths(profileRoot).profileId
  const entry = {
    filePath,
    profileRoot,
    profileId,
    owned: true,
    references: 0,
    hostVersion: ctx?.omagents?.hostVersion,
    hostHooks: {
      interrupt: typeof ctx?.session?.interrupt === "function",
      tools: typeof ctx?.tool?.transform === "function",
    },
  }
  entry.promise = (async () => {
    let client
    try {
      if (ctx?.omagents?.boardServiceClient) {
        client = ctx.omagents.boardServiceClient
      } else {
        client = await createBoardServiceClient({
          profileRoot,
          host: "opencode-v2",
          profileId,
          timeoutMs: 15000,
        })
      }
      if (client.durable !== true) {
        const recoveryRequired = client.recovery?.requiresReconciliation === true
        const diagnostic = serviceUnavailableDiagnostic(
          recoveryRequired ? { code: "ERR_BOARD_SERVICE_RECOVERY_REQUIRED" } : undefined
        )
        entry.serviceUnavailable = diagnostic
        entry.storageDurable = false
        reportAdapterDiagnostic(entry, diagnostic)
        await client.dispose?.().catch(() => {})
        const board = createUnavailableBoard(profileId)
        entry.board = board
        entry.unsubscribe = board.subscribe(() => writeTuiState(board, entry.tuiStatePath))
        return board
      }
      entry.client = client
      entry.board = client.board
      entry.artifacts = client.artifacts
      entry.storageDurable = true
      entry.ownership = createServiceOwnership(client, entry)
      entry.resultWriter = createTrustedResultWriter({
        host: HOST,
        profileId,
        kind: "runner",
      })
      return entry.board
    } catch (error) {
      if (isUnsupportedJobSnapshotVersionError(error)) {
        const described = describeUnsupportedJobSnapshot(error)
        entry.storageUnsupported = described
        entry.storageDurable = false
        reportAdapterDiagnostic(entry, {
          code: "ERR_OPENCODE_JOB_STORE_UNSUPPORTED_VERSION",
          message: described.message,
        })
        const board = createUnavailableBoard(profileId)
        entry.board = board
        entry.unsubscribe = board.subscribe(() => writeTuiState(board, entry.tuiStatePath))
        return board
      }
      const diagnostic = serviceUnavailableDiagnostic(error)
      entry.serviceUnavailable = diagnostic
      entry.storageDurable = false
      reportAdapterDiagnostic(entry, diagnostic)
      await client?.dispose?.().catch(() => {})
      const board = createUnavailableBoard(profileId)
      entry.board = board
      entry.unsubscribe = board.subscribe(() => writeTuiState(board, entry.tuiStatePath))
      return board
    }
  })()
  boardEntriesByPath.set(filePath, entry)
  return entry
}

function acquireBoardRuntime(entry, ctx, query) {
  entry.references += 1
  entry.tuiStatePath ??= ctx?.omagents?.tuiStatePath || getTuiStatePath()
  entry.runtimePromise ??= entry.promise
    .then(async (board) => {
      entry.board = board
      entry.storageDurable ??= entry.owned && entry.ownership?.status === "owned"
      entry.unsubscribe = board.subscribe(() => writeTuiState(board, entry.tuiStatePath))
      // A newer snapshot or unavailable service is never reconciled: unknown
      // jobs are not replayed and no host-local fallback exists.
      if (entry.storageUnsupported === undefined && entry.serviceUnavailable === undefined) {
        try {
          await board.reconcile({ query })
        } catch (error) {
          warnIfDebug("[omagents] job recovery failed:", error.message)
        }
      } else if (entry.storageUnsupported !== undefined) {
        reportAdapterDiagnostic(entry, {
          code: "ERR_OPENCODE_JOB_STORE_UNSUPPORTED_VERSION",
          message: entry.storageUnsupported.message,
        })
      }
      return { board, entry }
    })
    .catch(async (error) => {
      // Reservation for unexpected initialization failures: fail closed with an
      // unavailable Board instead of an in-memory durable-looking fallback.
      warnIfDebug("[omagents] job store initialization failed:", error.message)
      try {
        await entry.artifacts?.close()
      } catch {
        // Preserve the original initialization failure.
      }
      entry.artifacts = undefined
      try {
        await entry.ownership?.close?.()
      } catch {
        // Preserve the original initialization failure.
      }
      entry.ownership = undefined
      const diagnostic = serviceUnavailableDiagnostic(error)
      entry.serviceUnavailable = diagnostic
      entry.storageDurable = false
      reportAdapterDiagnostic(entry, diagnostic)
      const board = createUnavailableBoard(entry.profileId)
      entry.board = board
      entry.unsubscribe = board.subscribe(() => writeTuiState(board, entry.tuiStatePath))
      return { board, entry }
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
    // Live evidence: a post-start persistence failure closes durable admission.
    if (!durableAdmissionOpen(entry)) throw durableStoreRequiredError()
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
      if (entry.storageDurable === true) await board.flush()
      await board.close()
    } finally {
      try {
        await entry.artifacts?.close()
      } finally {
        try {
          await entry.ownership?.close?.()
        } catch {
          // The profile tenure is cleaned up by the next maintenance window.
        } finally {
          if (boardEntriesByPath.get(entry.filePath) === entry) {
            boardEntriesByPath.delete(entry.filePath)
          }
        }
      }
    }
  })()
  await entry.closingPromise
}

function sessionIdFromToolContext(context) {
  const id =
    context?.sessionID ??
    context?.session?.id ??
    context?.session?.sessionID ??
    context?.info?.sessionID
  return typeof id === "string" && id.length > 0 ? id : undefined
}

function sessionInvocation(entry, parentSessionId) {
  const profileId = entry?.profileId ?? entry?.board?.profileId
  if (!parentSessionId || !profileId) return undefined
  return createInvocationContext({
    principal: {
      host: HOST,
      profileId,
      sessionId: parentSessionId,
      kind: "local",
    },
    scope: { host: HOST, profileId, parentSessionId },
  })
}

async function readArtifact(entry, args = {}, parentSessionId) {
  const invocation = sessionInvocation(entry, parentSessionId)
  if (!invocation || !entry.artifacts) {
    return "Error: artifact reads require a real session-scoped invocation."
  }
  try {
    const read = await entry.artifacts.readArtifact(
      {
        artifactId: args.artifact_id,
        offsetBytes: args.offset_bytes ?? 0,
        maxBytes: args.max_bytes ?? 65536,
      },
      invocation
    )
    return read.bytes.toString("utf8")
  } catch (error) {
    return `Error reading artifact: ${sanitizePublicText(error.message)}`
  }
}

function findJob(board, idOrAlias) {
  return board.get(idOrAlias) || board.list().find((job) => job.hostTaskId === idOrAlias)
}

function findHostJob(board, hostTaskId) {
  return board.list().find((job) => job.host === HOST && job.hostTaskId === hostTaskId)
}

function registerLaunch(board, hostTaskId, parentSessionId, agent, description) {
  if (typeof board.bindHostTask === "function") {
    return board.bindHostTask({
      host: HOST,
      hostTaskId,
      parentSessionId,
      agent,
      description,
      attemptId: hostTaskId,
    })
  }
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

async function injectBoardIntoParts(
  entry,
  board,
  sessionID,
  parts,
  { cloneReferencePart = false } = {}
) {
  const invocation = sessionInvocation(entry, sessionID)
  if (!invocation) return
  const boardText = buildOpenCodeJobBoardContext(board, invocation)
  const { updated, contextText } = updateBoardPart(parts, boardText, { cloneReferencePart })
  if (!updated) return
  const injectedIds = board
    .listPendingOutcomes(sessionID)
    .filter((job) => contextText.includes(`- ${job.alias} / ${job.id} /`))
    .map((job) => job.id)
  if (injectedIds.length > 0) await board.markInjected(injectedIds)
}

async function injectCurrentBoardIntoParts({ board, entry, parentSessionId, parts }) {
  let capture
  try {
    capture = await board.captureCurrentDelivery(parentSessionId)
  } catch (error) {
    clearLegacyPresentation(entry, parentSessionId)
    throw error
  }

  if (entry.storageDurable === true) {
    try {
      await board.flush()
    } catch {
      clearLegacyPresentation(entry, parentSessionId)
      return { presented: [], contextText: "" }
    }
  }

  const invocation = sessionInvocation(entry, parentSessionId)
  if (!invocation) {
    clearLegacyPresentation(entry, parentSessionId)
    return { presented: [], contextText: "" }
  }

  let updated
  let contextText
  try {
    const boardText = buildOpenCodeJobBoardContext(board, invocation, capture)
    ;({ updated, contextText } = updateBoardPart(parts, boardText))
  } catch (error) {
    clearLegacyPresentation(entry, parentSessionId)
    throw error
  }
  if (!updated) {
    clearLegacyPresentation(entry, parentSessionId)
    return { presented: [], contextText: "" }
  }

  let presented
  try {
    const matches = matchOpenCodePresentedOutcomes(capture, contextText, invocation)
    presented = await board.observePresentedOutcomes(parentSessionId, matches)
  } catch {
    clearLegacyPresentation(entry, parentSessionId)
    return { presented: [], contextText: "" }
  }
  recordLegacyPresentation(entry, parentSessionId, presented)
  return { presented, contextText }
}

const PARALLEL_PROMPT_MARKER = "omagents:opencode-parallel-prompt"
const STATE_NOTE_MARKER = "omagents:opencode-state-preservation"

/**
 * Contract evidence is read back from the text actually assembled into this
 * request — the guided bootstrap carried by a message part, the parallel system
 * prompt, and the state-preservation note — instead of from a static
 * expectation. A request kind that carries none of them reports `unknown`.
 */
function contractEvidence(event, evidence) {
  const messages = Array.isArray(event?.messages) ? event.messages : []
  const system = Array.isArray(event?.system) ? event.system : []
  const texts = []
  let marker

  for (const message of messages) {
    for (const part of message?.content ?? []) {
      if (
        typeof evidence.contractMarker === "string" &&
        typeof part?.text === "string" &&
        part.text.startsWith(evidence.contractMarker)
      ) {
        texts.push(part.text)
        marker ??= evidence.contractMarker
      }
    }
  }
  if (system.some((part) => part?.type === "text" && part.text === PARALLEL_SYSTEM_PROMPT_V2)) {
    texts.push(PARALLEL_SYSTEM_PROMPT_V2)
    marker ??= PARALLEL_PROMPT_MARKER
  }
  if (
    typeof evidence.stateNote === "string" &&
    system.some((part) => part?.type === "text" && part.text === evidence.stateNote)
  ) {
    texts.push(evidence.stateNote)
    marker ??= STATE_NOTE_MARKER
  }

  if (texts.length === 0 || marker === undefined) return undefined
  return { marker, version: 1, text: texts.join("\n\n") }
}

/**
 * Publish request-manifest evidence for the request about to be sent. The
 * manifest is never injected: only this side channel sees it. A manifest
 * failure can never fail the model request.
 */
function publishRequestManifest({ entry, ctx, evidence, event, board }) {
  const observe = ctx?.omagents?.onRequestManifest
  if (typeof observe !== "function") return
  try {
    const manifest = fingerprintRequestManifest({
      host: "opencode-v2",
      hostVersion: entry.hostVersion,
      capabilities: resolveEntryCapabilities(entry),
      cwd: ctx?.location?.project?.directory ?? ctx?.location?.directory,
      contract: contractEvidence(event, evidence),
      board,
      messages: event.messages,
      skills: evidence.skills,
      mcp: evidence.mcp,
    })
    observe(manifest)
  } catch (error) {
    warnIfDebug("[omagents] request manifest failed:", error.message)
  }
}

/**
 * Continuation is proven only from authoritative host evidence: the completed
 * native call identifies the same session, that session is an existing native
 * child this adapter registered on the Board, and the host session surface
 * resolves it. A fabricated, failed, or unresolved ID never opens the gate.
 */
async function proveNativeContinuation({ board, ctx, entry, sessionID, result }) {
  if (entry.hostHooks?.followup === true) return
  // A known native child of this adapter is the only continuation target.
  if (!findHostJob(board, sessionID)) return
  // The completed call must carry the same structured session identity; text
  // parsing is never continuation proof.
  const resultSessionID =
    (typeof result?.metadata?.sessionID === "string" && result.metadata.sessionID) ||
    (typeof result?.output?.sessionID === "string" && result.output.sessionID) ||
    undefined
  if (resultSessionID !== sessionID) return
  if (typeof ctx?.session?.get !== "function") return
  let response
  try {
    response = await ctx.session.get({ sessionID })
  } catch {
    return
  }
  if (response === null || typeof response !== "object" || Array.isArray(response)) return
  if (response.error != null || response.response?.ok === false) return
  const session = "data" in response ? response.data : response
  if (session === null || typeof session !== "object" || Array.isArray(session)) return
  if (typeof session.id === "string" && session.id !== sessionID) return
  ;(entry.hostHooks ||= {}).followup = true
}

/**
 * Create the OpenCode 1.x hooks. The returned hook shape remains synchronous;
 * each Board-dependent hook awaits the same opened Core Board.
 */
export function createParallelHooks(ctx) {
  const { client } = ctx || {}
  const pendingCalls = new Map()
  const runtime = createBoardRuntime(ctx, (job) => queryV1Session(client, job))
  const entry = runtime.entry

  try {
    ensureBackgroundSubagentsEnv()
  } catch {
    // Best-effort host capability setup.
  }

  const hooks = {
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
      await registerLaunch(board, taskID, pending.parentSessionId, pending.agentType, pending.label)
      if (state !== "running") {
        await markHostTerminal(board, taskID, state, {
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
          await markHostTerminal(board, taskID, state, {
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
      await injectBoardIntoParts(entry, board, sessionID, lastUser.parts, {
        cloneReferencePart: true,
      })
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
        await board.acknowledgeInjected(sessionID)
        const job = findHostJob(board, sessionID)
        if (job?.executionState === "running") {
          await markHostTerminal(board, sessionID, "completed")
        }
        return
      }

      if (type === "session.status" && properties.type === "busy") {
        if (sessionID && findHostJob(board, sessionID)) writeTuiState(board, runtime.tuiStatePath)
        return
      }

      if (type === "session.execution.succeeded" && sessionID) {
        await markHostTerminal(board, sessionID, "completed")
        return
      }
      if (
        (type === "session.execution.failed" ||
          (type === "session.status" && ["error", "failed"].includes(properties.type))) &&
        sessionID
      ) {
        const message = properties.error?.message
        await markHostTerminal(board, sessionID, "failed", {
          ...(message ? { error: { message } } : {}),
        })
        return
      }
      if (
        (type === "session.execution.interrupted" ||
          (type === "session.status" && ["cancelled", "interrupted"].includes(properties.type))) &&
        sessionID
      ) {
        await markHostTerminal(board, sessionID, "cancelled")
        return
      }

      if (type === "session.deleted" && sessionID) {
        const job = findHostJob(board, sessionID)
        if (job && ["running", "cancelling"].includes(job.executionState)) {
          await board.markTerminal(job.id, {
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
          "Check the status of background tasks for the current session. Returns the shared public job projection for every retained record, including execution and notification state, elapsed time, bounded result previews, artifact references, and sanitized diagnostics.",
        args: {},
        async execute(args, context) {
          const { board, entry } = await runtime.ready
          const invocation = sessionInvocation(entry, sessionIdFromToolContext(context))
          if (!invocation) {
            return "Error: parallel_status requires a real session-scoped invocation."
          }
          return JSON.stringify(buildOpenCodeParallelStatus(board, invocation), null, 2)
        },
      },

      read_artifact: {
        description:
          "Read one authorized result artifact by opaque ID. Every call re-checks the job scope, offsets are byte-based, and a single read returns at most 65536 bytes.",
        args: {
          artifact_id: {
            type: "string",
            description: "Opaque ArtifactRef id from parallel_status.",
          },
          offset_bytes: {
            type: "number",
            description: "Non-negative byte offset. Defaults to 0.",
          },
          max_bytes: {
            type: "number",
            description: "Maximum bytes to read (1-65536). Defaults to 65536.",
          },
        },
        async execute(args, context) {
          const { entry } = await runtime.ready
          return readArtifact(entry, args, sessionIdFromToolContext(context))
        },
      },

      research_dispatch: {
        description:
          "Trusted Deep Research dispatch. OpenCode starts native subagents only through the model-invoked subagent tool, so this host cannot provide the durable pre-start research lease barrier and reports an explicit unsupported capability without reading a plan or starting work.",
        args: {
          run_id: { type: "string", description: "Research run identity." },
          dispatch_id: { type: "string", description: "Research dispatch identity." },
        },
        async execute() {
          return JSON.stringify(
            unsupportedResearchNativeEntry({
              host: "opencode",
              reason:
                "OpenCode native subagents start from the model tools surface; a durable pre-start research lease barrier is unavailable",
            }),
            null,
            2
          )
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
        async execute(args, context) {
          const id = args.task_id
          if (!id) return "Error: task_id is required."
          const { board, entry } = await runtime.ready
          const invocation = sessionInvocation(entry, sessionIdFromToolContext(context))
          const job = findJob(board, id)
          const projected =
            invocation && job
              ? (() => {
                  try {
                    return view(job, invocation, { now: board.now() })
                  } catch {
                    return undefined
                  }
                })()
              : undefined
          if (!job || !projected) {
            return `Error: No background task found with ID or alias '${id}'.`
          }
          if (job.executionState !== "running") {
            return `Task '${projected.alias}' is already in state: ${job.executionState}.`
          }
          if (typeof client?.session?.abort !== "function") {
            return `Error cancelling task '${projected.alias}': OpenCode session abort is unavailable.`
          }

          try {
            await client.session.abort({ path: { id: job.hostTaskId } })
            await board.requestCancellation(job.id)
            // Reauthorize after the awaited side effect before returning a body.
            const current = board.get(job.id)
            const after = current
              ? (() => {
                  try {
                    return view(current, invocation, { now: board.now() })
                  } catch {
                    return undefined
                  }
                })()
              : undefined
            if (!after) return `Error: No background task found with ID or alias '${id}'.`
            return `Cancellation requested for task '${after.alias}'.`
          } catch (error) {
            return `Error cancelling task '${projected.alias}': ${sanitizePublicText(error.message)}`
          }
        },
      },
    },
  }
  // Non-enumerable lifecycle hook for embedders and tests. Hosts enumerate the
  // hook surface; an explicit disposer closes the shared service connection
  // without becoming a V1 hook name.
  let disposed
  Object.defineProperty(hooks, "dispose", {
    enumerable: false,
    value: async () => {
      disposed ??= releaseBoardRuntime(runtime)
      return disposed
    },
  })
  return hooks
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

async function handleV2Event(board, pendingCalls, event, tuiStatePath, { acknowledgeIdle } = {}) {
  const type = event?.type
  if (typeof type !== "string") return
  const data = event.data && typeof event.data === "object" ? event.data : {}
  const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined

  if (type === "session.idle") {
    if (!sessionID) return
    const job = findHostJob(board, sessionID)
    if (job) {
      if (job.executionState === "running") await markHostTerminal(board, sessionID, "completed")
    } else {
      await acknowledgeIdle?.(sessionID)
    }
    return
  }
  if (type === "session.status" && data.type === "busy") {
    if (sessionID && findHostJob(board, sessionID)) writeTuiState(board, tuiStatePath)
    return
  }
  if (type === "session.execution.succeeded") {
    if (sessionID) await markHostTerminal(board, sessionID, "completed")
    return
  }
  if (type === "session.execution.failed") {
    const message = typeof data.error?.message === "string" ? data.error.message : undefined
    if (sessionID) {
      await markHostTerminal(board, sessionID, "failed", {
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
      await board.markTerminal(job.id, { state: "interrupted" })
    } else {
      await markHostTerminal(board, sessionID, interruption)
    }
    return
  }
  if (type === "session.deleted" && sessionID) {
    const job = findHostJob(board, sessionID)
    if (job && ["running", "cancelling"].includes(job.executionState)) {
      await board.markTerminal(job.id, {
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
  const evidence = readRequestEvidence(ctx)
  const runtime = createBoardRuntime(ctx, (job) => queryV2Session(ctx, job))
  const { board } = await runtime.ready
  const entry = runtime.entry
  // A live reader: durable admission and artifact support can be withdrawn later.
  options.onCapabilities?.(() => resolveEntryCapabilities(entry))
  options.onBoardServiceClient?.(entry.client)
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
  const continuationCalls = new Map()
  const parentTails = new Map()
  const pendingHumanTurns = (entry.pendingHumanTurns ||= new Map())
  const pendingHumanPasses = (entry.pendingHumanPasses ||= new Map())
  const seenHumanMessages = (entry.seenHumanMessages ||= new Set())
  const forkSessions = (entry.forkSessions ||= new Set())
  const initializedPrimaryScopes = (entry.initializedPrimaryScopes ||= new Set())
  const forkCopiedMessageIds = (entry.forkCopiedMessageIds ||= new Map())
  const forkBoundaries = (entry.forkBoundaries ||= new Map())

  async function acknowledgeLegacyIdle(parentSessionId) {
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

  // First match wins. Some candidate guards deliberately fall through when
  // their identity preconditions do not hold, so this ordered table must not
  // become an event map or an unordered bus.
  const v2EventRoutes = [
    {
      name: "candidate-inbox-delivered",
      matches: ({ type, candidateParent }) => type === "session.inbox.delivered" && candidateParent,
      handle: ({ event, sessionID }) => {
        observeCandidateWork(routeCandidateInbox(event, sessionID))
      },
    },
    {
      name: "candidate-compaction-completed",
      matches: ({ type, candidateParent }) =>
        type === "session.compaction.completed" && candidateParent,
      handle: ({ event, data, sessionID }) => {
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
      },
    },
    {
      name: "candidate-fork",
      matches: ({ type, event, data, sessionID }) => {
        if (type !== "session.fork") return false
        const parentSessionId = data.parentSessionId ?? event.parentSessionId ?? sessionID
        const forkSessionId = data.forkSessionId ?? event.forkSessionId
        if (
          typeof forkSessionId === "string" &&
          typeof parentSessionId === "string" &&
          isCandidateParent(board, parentSessionId)
        ) {
          return { parentSessionId, forkSessionId }
        }
        return false
      },
      handle: (_context, { parentSessionId, forkSessionId }) => {
        const controller = entry.candidateController
        if (controller && currentCandidateHost(entry)) {
          observeCandidateWork(controller.handleFork({ parentSessionId, forkSessionId }))
        } else {
          reportUnsupportedCandidate(entry, parentSessionId)
        }
      },
    },
    {
      name: "forked-session-boundary",
      matches: ({ type }) => type === "session.forked",
      handle: ({ event, data, sessionID }) => {
        const sourceParentId = data.parentID ?? event.parentID
        if (typeof sourceParentId === "string" && isCandidateParent(board, sourceParentId)) return
        if (sessionID) {
          forkSessions.add(sessionID)
          if (data.boundary !== undefined && data.boundary !== null) {
            forkBoundaries.set(sessionID, data.boundary)
          }
        }
      },
    },
    {
      name: "candidate-revert",
      matches: ({ type, event, data, sessionID }) => {
        if (type !== "session.revert") return false
        const parentSessionId = data.parentSessionId ?? event.parentSessionId ?? sessionID
        if (typeof parentSessionId === "string" && isCandidateParent(board, parentSessionId)) {
          return { parentSessionId }
        }
        return false
      },
      handle: ({ event, data }, { parentSessionId }) => {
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
      },
    },
    {
      name: "legacy-presentation-lifecycle-boundary",
      matches: ({ type }) =>
        [
          "session.compaction.ended",
          "session.compaction.failed",
          "session.revert.staged",
          "session.revert.cleared",
          "session.revert.committed",
        ].includes(type),
      handle: ({ sessionID, job, candidateParent }) => {
        if (sessionID && !job && !candidateParent) clearLegacyPresentation(entry, sessionID)
      },
    },
    {
      name: "candidate-experimental-idle",
      matches: ({ type, candidateParent }) => type === "experimental.idle" && candidateParent,
      handle: ({ event, sessionID }) => {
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
      },
    },
    {
      name: "candidate-primary-failure",
      matches: ({ type, candidateParent, job }) =>
        ["session.execution.failed", "session.execution.interrupted"].includes(type) &&
        candidateParent &&
        !job,
      handle: ({ data, sessionID }) => {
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
      },
    },
    {
      name: "candidate-idle",
      matches: ({ type, candidateParent, candidateJob }) =>
        type === "session.idle" && (candidateParent || candidateJob),
      handle: async ({ sessionID, candidateParent, job }) => {
        if (!candidateParent) await acknowledgeLegacyInjected(entry, sessionID)
        if (job?.executionState === "running") {
          observeCandidateWork(markV2Terminal(sessionID, "completed"))
        }
      },
    },
    {
      name: "candidate-child-execution",
      matches: ({ type, candidateJob }) => type.startsWith("session.execution.") && candidateJob,
      handle: ({ type, data, sessionID }) => {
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
      },
    },
    {
      name: "candidate-child-deleted",
      matches: ({ type, candidateJob }) => type === "session.deleted" && candidateJob,
      handle: ({ sessionID, job }) => {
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
      },
    },
  ]

  async function routeLegacyV2Fallback({ event, type, sessionID, job }) {
    if (
      ["session.execution.failed", "session.execution.interrupted"].includes(type) &&
      sessionID &&
      !job
    ) {
      clearLegacyPresentation(entry, sessionID)
    }
    await handleV2Event(board, pendingCalls, event, runtime.tuiStatePath, {
      acknowledgeIdle: acknowledgeLegacyIdle,
    })
  }

  async function routeV2Event(event) {
    const type = event?.type
    if (typeof type !== "string") return
    const data = event?.data && typeof event.data === "object" ? event.data : {}
    const sessionID =
      (typeof event?.sessionID === "string" && event.sessionID) ||
      (typeof data.sessionID === "string" && data.sessionID) ||
      undefined
    const job = sessionID ? findHostJob(board, sessionID) : undefined
    const context = {
      event,
      type,
      data,
      sessionID,
      job,
      candidateParent: sessionID && isCandidateParent(board, sessionID),
      candidateJob: job && isCandidateParent(board, job.parentSessionId),
    }

    for (const route of v2EventRoutes) {
      const match = route.matches(context)
      if (match) return route.handle(context, match)
    }
    return routeLegacyV2Fallback(context)
  }

  // Compaction and generate requests carry the same resident contract and no
  // Board note. Publishing their manifest keeps cache evidence complete while
  // leaving their message history untouched.
  for (const hookName of ["compaction", "generate"]) {
    try {
      await ctx.session.hook(hookName, (event) => {
        publishRequestManifest({ entry, ctx, evidence, event })
      })
    } catch (error) {
      warnIfDebug("[omagents] request manifest hook registration failed:", error.message)
    }
  }

  await ctx.tool.hook("execute.before", (event) => {
    if (event.tool !== "subagent") return
    // Unsupported custody refuses native admission before the child can start.
    // This throw is deliberately outside the diagnostic try/catch: swallowing it
    // would let the host launch a child this adapter cannot durably represent.
    if (isUnsupportedCustody(entry)) throw unsupportedCustodyError(entry)
    try {
      const args = event.input
      if (!args || typeof args !== "object") return
      // A sessionID continuation is another round of an existing native child.
      // Keep its original terminal Board record sticky; native completion delivery
      // owns later rounds and historical notices must not reactivate old jobs.
      // The claimed session is unverified here, so it only becomes continuation
      // evidence after the host completes the call for that exact session.
      if (typeof args.sessionID === "string" && args.sessionID.length > 0) {
        continuationCalls.set(event.id, args.sessionID)
        return
      }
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
    if (event.tool === "subagent" && isUnsupportedCustody(entry)) {
      // Defense in depth: an admission that raced the custody latch is never
      // registered as a launch or replayed from the unsupported file.
      pendingCalls.delete(event.id)
      continuationCalls.delete(event.id)
      return
    }
    try {
      if (event.tool !== "subagent") return
      const continuedSessionID = continuationCalls.get(event.id)
      if (continuedSessionID !== undefined) {
        continuationCalls.delete(event.id)
        if (event.status === "completed") {
          await proveNativeContinuation({
            board,
            ctx,
            entry,
            sessionID: continuedSessionID,
            result: event.result,
          })
        }
        return
      }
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
      await acknowledgeLegacyIdle(sessionID)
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
      let lastUserIndex = -1
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index].role === "user") {
          lastUser = messages[index]
          lastUserIndex = index
          break
        }
      }
      let boardEvidence
      if (lastUser) {
        let boardText = ""
        if (event.sessionID) {
          lastUser.content = lastUser.content || []
          const delivery = await injectCurrentBoardIntoParts({
            board,
            entry,
            parentSessionId: event.sessionID,
            parts: lastUser.content,
          })
          boardText = delivery.contextText
        }
        // The owned Board part lives on the last user turn. When tool results
        // follow that turn the note is mid-history, and the manifest records the
        // real index instead of claiming a request tail.
        boardEvidence = {
          placement: "final-user-turn",
          text: boardText,
          messageIndex: lastUserIndex,
          messageCount: messages.length,
        }
      }
      publishRequestManifest({ entry, ctx, evidence, event, board: boardEvidence })
    } catch (error) {
      warnIfDebug("[omagents] v2 context hook failed:", error.message)
    }
  })

  const controller = new AbortController()
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        try {
          await routeV2Event(event)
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
    try {
      editor.add({
        name: "research_dispatch",
        description:
          "Trusted Deep Research dispatch. OpenCode cannot provide the durable pre-start research lease barrier and reports an explicit unsupported capability without reading a plan or starting work.",
        input: {
          type: "object",
          properties: {
            run_id: { type: "string", description: "Research run identity." },
            dispatch_id: { type: "string", description: "Research dispatch identity." },
          },
          additionalProperties: false,
        },
        execute: async () => ({
          content: JSON.stringify(
            unsupportedResearchNativeEntry({
              host: "opencode",
              reason:
                "OpenCode native subagents start from the model tools surface; a durable pre-start research lease barrier is unavailable",
            }),
            null,
            2
          ),
        }),
      })
    } catch (error) {
      warnIfDebug("[omagents] v2 research tool registration failed:", error.message)
    }
    editor.add({
      name: "parallel_status",
      description:
        "Check the status of background tasks for the current session. Returns the shared public job projection for every retained record, including execution and notification state, elapsed time, bounded result previews, artifact references, and sanitized diagnostics.",
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: async (args, context) => {
        const invocation = sessionInvocation(entry, sessionIdFromToolContext(context))
        if (!invocation) {
          return { content: "Error: parallel_status requires a real session-scoped invocation." }
        }
        return {
          content: JSON.stringify(
            buildOpenCodeParallelStatus(board, invocation, [
              ...(entry.adapterDiagnostics || []),
              ...(entry.candidateDiagnostics || []),
            ]),
            null,
            2
          ),
        }
      },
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
      execute: async (args, context) => {
        const id = args?.task_id
        if (!id) return { content: "Error: task_id is required." }
        const invocation = sessionInvocation(entry, sessionIdFromToolContext(context))
        const job = findJob(board, id)
        const projected =
          invocation && job
            ? (() => {
                try {
                  return view(job, invocation, { now: board.now() })
                } catch {
                  return undefined
                }
              })()
            : undefined
        if (!job || !projected) {
          return { content: `Error: No background task found with ID or alias '${id}'.` }
        }
        if (job.executionState !== "running") {
          return {
            content: `Task '${projected.alias}' is already in state: ${job.executionState}.`,
          }
        }
        if (typeof ctx.session?.interrupt !== "function") {
          return {
            content: `Error cancelling task '${projected.alias}': OpenCode session interruption is unavailable.`,
          }
        }

        try {
          const result = await ctx.session.interrupt({
            sessionID: job.hostTaskId,
            continue: false,
          })
          if (result?.interrupted !== true) {
            return {
              content: `Host did not accept cancellation for task '${projected.alias}'.`,
            }
          }
          await requestV2Cancellation(job)
          const current = board.get(job.id)
          const after = current
            ? (() => {
                try {
                  return view(current, invocation, { now: board.now() })
                } catch {
                  return undefined
                }
              })()
            : undefined
          if (!after) {
            return { content: `Error: No background task found with ID or alias '${id}'.` }
          }
          return { content: `Cancellation requested for task '${after.alias}'.` }
        } catch (error) {
          return {
            content: `Error cancelling task '${projected.alias}': ${sanitizePublicText(error.message)}`,
          }
        }
      },
    })

    editor.add({
      name: "read_artifact",
      description:
        "Read one authorized result artifact by opaque ID. Every call re-checks the job scope, offsets are byte-based, and a single read returns at most 65536 bytes.",
      input: {
        type: "object",
        properties: {
          artifact_id: { type: "string", description: "Opaque ArtifactRef id." },
          offset_bytes: { type: "number", description: "Non-negative byte offset." },
          max_bytes: { type: "number", description: "Maximum bytes to read (1-65536)." },
        },
        required: ["artifact_id"],
        additionalProperties: false,
      },
      execute: async (args, context) => ({
        content: await readArtifact(entry, args, sessionIdFromToolContext(context)),
      }),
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
    continuationCalls.clear()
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
