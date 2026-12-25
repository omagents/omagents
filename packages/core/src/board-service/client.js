import { randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import { existsSync as defaultExists } from "node:fs"
import fs from "node:fs/promises"
import net from "node:net"
import { fileURLToPath } from "node:url"

import { buildRestrictedEnv } from "../env.js"
import { platformPath } from "../platform-path.js"

const path = platformPath(process.platform)
import { createInvocationContext } from "../authorization.js"
import { inspectJobSnapshotVersion } from "../storage/json-job-store.js"
import { UnsupportedJobSnapshotVersionError } from "../storage/schema.js"
import { readJsonFile } from "./files.js"
import {
  BOARD_SERVICE_LOOPBACK,
  BOARD_SERVICE_PROTOCOL,
  resolveBoardServicePaths,
} from "./paths.js"
import { createBoardServicePeer } from "./protocol.js"

const serviceEntry = fileURLToPath(new URL("./process.js", import.meta.url))
const pendingStarts = new Map()
const JS_RUNTIME_BASENAMES = /^(node|nodejs|bun)(\.exe)?$/i

/**
 * The Board Service is a JavaScript entry, not a host application. A packaged
 * Bun host such as Pi reports its own executable in `process.execPath`, so
 * spawning that path turns the service arguments into host CLI arguments and
 * the service never starts (the host logs "Unknown options"). Resolve an actual
 * JavaScript runtime: an explicit `OMAGENTS_NODE` override, a current
 * node/bun executable, the embedded Bun runtime of a compiled Bun application
 * (`BUN_BE_BUN=1` makes that executable behave as the Bun CLI), or node/bun on
 * PATH. Returning the runtime's extra environment keeps the caller's
 * restricted-environment contract explicit.
 */
export function resolveBoardServiceRuntime({
  env = process.env,
  execPath = process.execPath,
  platform = process.platform,
  exists = defaultExists,
  versions = process.versions,
} = {}) {
  const runtimePath = platformPath(platform)
  const override = env.OMAGENTS_NODE
  if (typeof override === "string" && override.trim() && exists(override)) {
    return { command: runtimePath.resolve(override), env: {} }
  }
  if (exists(execPath) && JS_RUNTIME_BASENAMES.test(runtimePath.basename(execPath))) {
    return { command: execPath, env: {} }
  }
  if (versions?.bun && exists(execPath)) {
    return { command: execPath, env: { BUN_BE_BUN: "1" } }
  }
  const names = platform === "win32" ? ["node.exe", "bun.exe"] : ["node", "bun"]
  const searchPath = env.PATH ?? env.Path ?? ""
  for (const dir of String(searchPath).split(runtimePath.delimiter)) {
    if (!dir) continue
    for (const name of names) {
      const candidate = runtimePath.join(dir, name)
      if (exists(candidate)) return { command: candidate, env: {} }
    }
  }
  return undefined
}
const UNAVAILABLE_CODES = new Set([
  "ENOENT",
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ERR_BOARD_SERVICE_CLOSED",
  "ERR_BOARD_SERVICE_TIMEOUT",
  "ERR_BOARD_SERVICE_UNAVAILABLE",
])

/**
 * Bounded startup polling, in milliseconds. A cold start downloads nothing, but
 * the candidate must acquire the kernel lock, open the Board, and publish its
 * endpoint; a fixed tight loop would burn CPU on every host start. The delays
 * grow to a small ceiling and always stay inside the caller's deadline.
 */
const START_BACKOFF_MS = Object.freeze([5, 10, 20, 40, 80, 120])

// A candidate that exits is not immediately fatal: another starter may have won
// the kernel lock and be about to publish its endpoint. Exit evidence becomes
// fatal only once the deadline expires with no service reachable.
const START_SETTLE_MS = 250

/**
 * How many service candidates one cold start may spawn. A candidate that exits
 * cleanly is the normal losing path while a winner is starting, but if no
 * endpoint appears after the settle window the winner may have died before
 * publishing (or the kernel-lock race produced no winner at all). Spawning a
 * bounded replacement makes the client self-healing instead of waiting for a
 * phantom winner until the startup deadline.
 */
const MAX_START_CANDIDATES = 3

/**
 * A failed service candidate is the only evidence of *why* a start failed, and
 * `stdio: "ignore"` threw that evidence away. The candidate writes its bounded
 * stderr into the profile's private service directory instead, and a start
 * failure quotes the tail so the degraded diagnostic is diagnosable.
 */
const SERVICE_LOG_MAX_BYTES = 8192

function serviceLogPath(paths) {
  return path.join(paths.directory, "service.log")
}

function serviceLogTail(text, profileRoot, maxBytes = SERVICE_LOG_MAX_BYTES) {
  const normalized = String(text ?? "")
    .split(profileRoot)
    .join("<profile>")
    .trim()
  if (normalized.length === 0) return ""
  return Buffer.byteLength(normalized) > maxBytes
    ? Buffer.from(normalized).subarray(-maxBytes).toString("utf8")
    : normalized
}

async function readServiceLog(paths, profileRoot) {
  try {
    return serviceLogTail(await fs.readFile(serviceLogPath(paths), "utf8"), profileRoot)
  } catch {
    return ""
  }
}

/** Test seam: the bounded, path-redacted log tail without file access. */
export function boardServiceServiceLogTailForTest(text, profileRoot) {
  return serviceLogTail(text, profileRoot)
}

async function serviceFailureDetail(paths, profileRoot) {
  const tail = await readServiceLog(paths, profileRoot)
  return tail.length === 0 ? "" : `\n${tail}`
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function serviceError(code, message, details) {
  const error = new Error(message)
  error.code = code
  if (details !== undefined) error.details = details
  return error
}

function startFailure(code, message, details, cause) {
  const error = serviceError(code, message, details)
  if (cause !== undefined) error.cause = cause
  return error
}

async function readEndpoint(paths) {
  let endpoint
  try {
    endpoint = await readJsonFile(paths.endpointPath)
  } catch {
    return null
  }
  const valid =
    endpoint?.protocol === BOARD_SERVICE_PROTOCOL &&
    endpoint?.profileId === paths.profileId &&
    endpoint?.host === BOARD_SERVICE_LOOPBACK &&
    Number.isInteger(endpoint?.port) &&
    endpoint.port > 0 &&
    endpoint.port <= 65535 &&
    typeof endpoint?.serviceId === "string" &&
    Number.isInteger(endpoint?.pid) &&
    endpoint.pid > 0 &&
    typeof endpoint?.token === "string"
  return valid ? endpoint : null
}

async function openPeer(endpoint, { onRequest, onNotification, onClose } = {}) {
  const socket = net.createConnection({ host: endpoint.host, port: endpoint.port })
  let peer
  const connected = new Promise((resolve, reject) => {
    socket.once("connect", resolve)
    socket.once("error", reject)
  })
  peer = createBoardServicePeer(socket, {
    protocol: BOARD_SERVICE_PROTOCOL,
    profileId: endpoint.profileId,
    token: endpoint.token,
    service: { serviceId: endpoint.serviceId, pid: endpoint.pid },
    onRequest,
    onNotification,
    onClose,
  })
  await connected
  return { socket, peer }
}

async function request(endpoint, method, params, timeoutMs, { allowUnavailable = false } = {}) {
  let connection
  try {
    connection = await openPeer(endpoint)
    return await connection.peer.request(method, params, { timeout: timeoutMs })
  } catch (error) {
    if (allowUnavailable && UNAVAILABLE_CODES.has(error?.code)) return null
    throw error
  } finally {
    connection?.peer.close()
  }
}

/**
 * Connect first. Missing, stale, and refused endpoints are not liveness, and
 * neither is a slow status reply: during a cold-start storm the first frames
 * can take longer than one probe budget, and the caller's own bounded loop
 * decides when waiting has gone on too long. That keeps a transient timeout a
 * retry rather than a fatal start failure.
 */
export async function connectBoardService({ profileRoot, timeoutMs = 500 } = {}) {
  const paths = resolveBoardServicePaths(profileRoot)
  const endpoint = await readEndpoint(paths)
  if (!endpoint) return null
  return request(endpoint, "status", undefined, timeoutMs, { allowUnavailable: true })
}

/** Invoke one versioned JSON-RPC operation on the local per-profile service. */
export async function callBoardService({ profileRoot, method, params, timeoutMs = 15000 } = {}) {
  const paths = resolveBoardServicePaths(profileRoot)
  const endpoint = await readEndpoint(paths)
  if (!endpoint) throw serviceError("ERR_BOARD_SERVICE_UNAVAILABLE", "Board Service is unavailable")
  return request(endpoint, method, params, timeoutMs)
}

export async function stopBoardService({ profileRoot, timeoutMs = 5000 } = {}) {
  const paths = resolveBoardServicePaths(profileRoot)
  const endpoint = await readEndpoint(paths)
  if (!endpoint) return null
  const response = await request(endpoint, "shutdown", undefined, Math.min(timeoutMs, 1000))
  if (!response) return null

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(endpoint.pid, 0)
    } catch (error) {
      if (error?.code === "ESRCH") return response
      if (error?.code !== "EPERM") throw error
    }
    await delay(20)
  }
  throw serviceError("ERR_BOARD_SERVICE_STOP", "Board Service did not stop before the deadline")
}

async function ensureFresh({
  profileRoot,
  timeoutMs,
  spawnImpl,
  runtime,
  env,
  backoffMs = START_BACKOFF_MS,
}) {
  const paths = resolveBoardServicePaths(profileRoot)
  const startRequestId = randomUUID()
  // The service is a trusted OmAgents child, so it receives the explicit
  // operator/runtime controls the service runtime documents. Every other
  // inherited variable stays stripped by the allowlist; `BUN_BE_BUN` is set
  // only when the resolver selected the host's embedded Bun runtime.
  const baseEnv = Object.fromEntries(
    Object.entries(env).filter(([name]) => name.toUpperCase() !== "BUN_BE_BUN")
  )
  const childEnvironment = buildRestrictedEnv({
    base: { ...baseEnv, ...runtime.env },
    allow: [
      "OMAGENTS_PROFILE_MAINTENANCE_WINDOW",
      "OMAGENTS_BOARD_SERVICE_IDLE_MS",
      "OMAGENTS_SERVICE_PYTHON",
      "BUN_BE_BUN",
    ],
  }).env
  let serviceLog
  try {
    await fs.mkdir(paths.directory, { recursive: true, mode: 0o700 })
    serviceLog = await fs.open(serviceLogPath(paths), "a")
  } catch (error) {
    throw startFailure(
      "ERR_BOARD_SERVICE_SPAWN_FAILED",
      `Board Service log could not be opened: ${error?.message ?? String(error)}`,
      { profileRoot: paths.profileRoot },
      error
    )
  }

  try {
    let candidate
    let candidatesSpawned = 0
    const spawnCandidate = () => {
      candidatesSpawned += 1
      const state = {
        spawnedAt: Date.now(),
        exit: undefined,
        spawnFailure: undefined,
        child: undefined,
      }
      let child
      try {
        child = spawnImpl(
          runtime.command,
          [serviceEntry, "--profile-root", paths.profileRoot, "--start-request-id", startRequestId],
          {
            detached: true,
            stdio: ["ignore", "ignore", serviceLog.fd],
            windowsHide: true,
            shell: false,
            env: childEnvironment,
          }
        )
      } catch (error) {
        throw startFailure(
          "ERR_BOARD_SERVICE_SPAWN_FAILED",
          `Board Service candidate could not start: ${error?.message ?? String(error)}`,
          { profileRoot: paths.profileRoot },
          error
        )
      }
      state.child = child
      // Late events from a replaced candidate must not overwrite the active
      // candidate's evidence.
      child.once?.("error", (error) => {
        if (candidate === state) state.spawnFailure = error
      })
      child.once?.("exit", (code, signal) => {
        if (candidate === state) state.exit = { code, signal }
      })
      child.unref?.()
      candidate = state
      return state
    }

    spawnCandidate()

    const startedAt = Date.now()
    const deadline = startedAt + timeoutMs
    let reusableStatus
    let attempt = 0

    while (Date.now() < deadline) {
      const remaining = deadline - Date.now()
      const status = await connectBoardService({
        profileRoot: paths.profileRoot,
        timeoutMs: Math.max(1, Math.min(backoffMs[backoffMs.length - 1], remaining)),
      })
      if (status?.startRequestId === startRequestId) {
        return { ...status, started: true, reused: false }
      }
      if (status) reusableStatus = status

      if (candidate.spawnFailure) {
        throw startFailure(
          "ERR_BOARD_SERVICE_SPAWN_FAILED",
          `Board Service candidate could not start: ${candidate.spawnFailure.message}`,
          { profileRoot: paths.profileRoot },
          candidate.spawnFailure
        )
      }

      // A losing candidate has already exited: the winner's endpoint answers, so
      // reuse it rather than spawning a second service.
      if (reusableStatus && candidate.exit) {
        return { ...reusableStatus, started: false, reused: true }
      }

      if (candidate.exit && Date.now() - candidate.spawnedAt >= START_SETTLE_MS) {
        // A non-zero exit is a service startup failure, never liveness evidence
        // for another candidate (a live service would have answered above).
        if (candidate.exit.code !== 0) {
          throw startFailure(
            "ERR_BOARD_SERVICE_START_FAILED",
            `Board Service candidate exited with code ${candidate.exit.code}${await serviceFailureDetail(paths, paths.profileRoot)}`,
            { profileRoot: paths.profileRoot, exitCode: candidate.exit.code }
          )
        }
        // A zero exit is the documented losing-candidate path while a winner
        // is publishing. If no service answers after the settle window, spawn
        // a bounded replacement instead of waiting for a winner that may not
        // exist.
        if (!reusableStatus && candidatesSpawned < MAX_START_CANDIDATES) {
          spawnCandidate()
          attempt = 0
          continue
        }
      }

      const backoff = backoffMs[Math.min(attempt, backoffMs.length - 1)]
      attempt += 1
      await delay(Math.max(1, Math.min(backoff, deadline - Date.now())))
    }

    // One last probe: the deadline may have expired in the same tick the winning
    // candidate published its endpoint.
    const lastChance = await connectBoardService({
      profileRoot: paths.profileRoot,
      timeoutMs: 250,
    })
    if (lastChance) {
      return {
        ...lastChance,
        started: lastChance.startRequestId === startRequestId,
        reused: lastChance.startRequestId !== startRequestId,
      }
    }
    const timeoutDetail = await serviceFailureDetail(paths, paths.profileRoot)
    throw startFailure(
      "ERR_BOARD_SERVICE_START_TIMEOUT",
      `Board Service startup timed out${timeoutDetail}`,
      {
        profileRoot: paths.profileRoot,
        elapsedMs: Date.now() - startedAt,
        candidateExited: candidate?.exit !== undefined,
      }
    )
  } finally {
    await serviceLog.close().catch(() => {})
  }
}

/**
 * Resolve one live per-profile service, starting it on demand.
 *
 * Starts are coalesced per canonical profile path inside this process: every
 * concurrent caller shares one in-flight start, so a host that connects from
 * several capabilities never spawns competing candidates.
 */
export function ensureBoardService({
  profileRoot,
  timeoutMs = 15000,
  spawnImpl = spawn,
  execPath = process.execPath,
  env = process.env,
  platform = process.platform,
  exists = defaultExists,
  versions = process.versions,
  backoffMs = START_BACKOFF_MS,
} = {}) {
  const paths = resolveBoardServicePaths(profileRoot)
  const existing = pendingStarts.get(paths.profileRoot)
  if (existing) return existing

  const pending = (async () => {
    try {
      const connected = await connectBoardService({ profileRoot: paths.profileRoot })
      if (connected) return { ...connected, started: false, reused: true }
      const runtime = resolveBoardServiceRuntime({ env, execPath, platform, exists, versions })
      if (!runtime) {
        throw startFailure(
          "ERR_BOARD_SERVICE_RUNTIME_UNAVAILABLE",
          "No JavaScript runtime is available to start the Board Service; use a Node.js or Bun host runtime or set OMAGENTS_NODE",
          { profileRoot: paths.profileRoot }
        )
      }
      return await ensureFresh({
        profileRoot: paths.profileRoot,
        timeoutMs,
        spawnImpl,
        runtime,
        env,
        backoffMs,
      })
    } finally {
      // Clear the coalesced entry with the start itself, so a caller that
      // observes the rejection also observes that no start is pending.
      if (pendingStarts.get(paths.profileRoot) === pending) pendingStarts.delete(paths.profileRoot)
    }
  })()
  pendingStarts.set(paths.profileRoot, pending)
  return pending
}

/** Number of in-flight starts in this process; test evidence for coalescing. */
export function pendingBoardServiceStarts() {
  return pendingStarts.size
}

function localInvocation(host, profileId, parentSessionId = "__board_service__", manageAll = true) {
  return createInvocationContext({
    principal: { host, profileId, sessionId: parentSessionId, kind: "local" },
    scope: { host, profileId, parentSessionId },
    manageAll,
  })
}

function createRemoteBoard(client, management) {
  let snapshot = {
    version: 2,
    revision: 0,
    jobs: [],
    parents: [],
    deliveries: [],
    gates: [],
    checkpoints: [],
    tombstones: [],
  }
  const listeners = new Set()
  // Safety intents are registered synchronously, before any await, exactly like
  // the in-process Board: a cancellation or disposal that races a native start
  // must be visible to the launcher immediately, even though the durable record
  // arrives over RPC.
  const localIntents = new Map()
  const recordIntent = (jobId, intent) => {
    const current = localIntents.get(jobId) ?? {}
    localIntents.set(jobId, { ...current, [intent]: true })
  }
  const rawCall = (method, params = {}) =>
    client.request(method, { invocation: management, ...params })

  // Every read and mutation settles against the newest snapshot this client has
  // observed. Concurrent refreshes are coalesced into one in-flight read, and a
  // late response from an older revision can never replace a newer one: the
  // service owns revision monotonicity, and the mirror only moves forward.
  let inflightRefresh
  let notificationJobId
  const applySnapshot = (next) => {
    if (next.revision < snapshot.revision) return snapshot
    snapshot = next
    if (Array.isArray(snapshot.diagnostics)) client.diagnostics = snapshot.diagnostics
    const jobId = notificationJobId
    notificationJobId = undefined
    for (const listener of [...listeners]) {
      listener({ revision: snapshot.revision, ...(jobId === undefined ? {} : { jobId }) })
    }
    return snapshot
  }
  const startRefresh = () => {
    const pending = (async () => applySnapshot(await rawCall("board.snapshot")))()
    inflightRefresh = pending
    return pending.finally(() => {
      if (inflightRefresh === pending) inflightRefresh = undefined
    })
  }
  const refresh = () => {
    if (inflightRefresh) return inflightRefresh
    return startRefresh()
  }
  // A mutation's own snapshot request must start after the mutation resolved.
  // Joining a refresh that was already in flight can return a snapshot taken
  // before the mutation committed (the mirror would then disagree with the
  // RPC result until a later notification refreshes it).
  const refreshAfterMutation = async () => {
    if (inflightRefresh) await inflightRefresh.catch(() => {})
    return inflightRefresh ?? startRefresh()
  }
  // A rejected mutation may still have durably recorded a persistence failure
  // or partial state on the service (for example a fenced store refusal). Pull
  // the authoritative snapshot and diagnostics before surfacing the rejection,
  // so the host mirror never keeps stale durable-looking state.
  const call = async (method, params = {}) => {
    try {
      return await rawCall(method, params)
    } catch (error) {
      await refreshAfterMutation().catch(() => {})
      throw error
    }
  }
  client.refreshBoard = refresh
  client.notifyBoard = (jobId) => {
    if (jobId !== undefined) notificationJobId = jobId
    return refresh()
  }

  const board = {
    client,
    get profileId() {
      return client.profileId
    },
    get revision() {
      return snapshot.revision
    },
    get diagnostics() {
      return client.diagnostics
    },
    get mutationQueue() {
      return undefined
    },
    now: () => Date.now(),
    get: (idOrAlias) =>
      snapshot.jobs.find((job) => job.id === idOrAlias || job.alias === idOrAlias),
    list: ({ parentSessionId } = {}) =>
      parentSessionId === undefined
        ? [...snapshot.jobs]
        : snapshot.jobs.filter((job) => job.parentSessionId === parentSessionId),
    listPendingOutcomes(parentSessionId) {
      return board
        .list(parentSessionId === undefined ? {} : { parentSessionId })
        .filter((job) => job.notificationState === "pending")
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    snapshot: () => structuredClone(snapshot),
    exportLegacySnapshot: () =>
      structuredClone({
        version: 1,
        revision: snapshot.revision,
        jobs: snapshot.jobs,
        deliveries: snapshot.deliveries,
      }),
    getParentProtocol(parentSessionId) {
      return (
        snapshot.parents.find((parent) => parent.parentSessionId === parentSessionId) ?? {
          parentSessionId,
          mode: "legacy",
        }
      )
    },
    listSemanticEvents(parentSessionId) {
      return snapshot.deliveries.filter((event) => event.parentSessionId === parentSessionId)
    },
    getLaunchGate(jobId) {
      // Read from the newest snapshot so intents recorded by another host
      // process or by the service are visible here, and overlay this process's
      // own synchronous intents, which are authoritative immediately.
      const target = snapshot.jobs.find((job) => job.id === jobId || job.alias === jobId)
      const id = target?.id ?? jobId
      const entry = (snapshot.gates ?? []).find((candidate) => candidate.jobId === id)
      const local = localIntents.get(id)
      if (entry === undefined && local === undefined) return undefined
      const gate = entry === undefined ? {} : structuredClone(entry.gate)
      if (local?.cancel === true) gate.cancelIntent = true
      if (local?.dispose === true) gate.disposeIntent = true
      return gate
    },
    refresh,
    flush: async () => {
      try {
        return await call("board.flush")
      } catch (error) {
        client.durable = false
        client.persistence = "unavailable"
        client.diagnostics.push({
          code: error.code ?? "ERR_JOB_BOARD_PERSIST",
          message: error.message,
        })
        client.onDisconnect?.()
        throw error
      }
    },
    close: async () => {},
    registerLaunch: async (launch) => {
      if (!client.durable)
        throw serviceError(
          "ERR_BOARD_SERVICE_DEGRADED",
          "The Board Service is closed or not admitting launches"
        )
      const job = await call("board.registerLaunch", {
        launch: { ...launch, host: client.host, profileId: client.profileId },
      })
      await refreshAfterMutation()
      return board.get(job.id) ?? job
    },
    bindHostTask: async (launch) => {
      if (!client.durable)
        throw serviceError(
          "ERR_BOARD_SERVICE_DEGRADED",
          "The Board Service is closed or not admitting launches"
        )
      const job = await call("board.bindHostTask", {
        launch: { ...launch, host: client.host, profileId: client.profileId },
      })
      await refreshAfterMutation()
      return board.get(job.id) ?? job
    },
    prepareLaunch: async (launch) => {
      if (!client.durable)
        throw serviceError(
          "ERR_BOARD_SERVICE_DEGRADED",
          "The Board Service is closed or not admitting launches"
        )
      const prepared = await call("board.prepareLaunch", {
        launch: { ...launch, host: client.host, profileId: client.profileId },
      })
      await refreshAfterMutation()
      if (prepared.job) prepared.job = board.get(prepared.job.id) ?? prepared.job
      return prepared
    },
    requestCancellation: async (idOrAlias) => {
      recordIntent(board.get(idOrAlias)?.id ?? idOrAlias, "cancel")
      const job = await call("board.requestCancellation", { idOrAlias })
      await refreshAfterMutation()
      return board.get(job.id) ?? job
    },
    markTerminal: async (idOrAlias, update) => {
      const job = await call("board.markTerminal", { idOrAlias, update })
      await refreshAfterMutation()
      return board.get(job.id) ?? job
    },
    markInjected: async (ids) => {
      const result = await call("board.markInjected", { ids })
      await refreshAfterMutation()
      return result
    },
    acknowledgeInjected: async (parentSessionId) => {
      const result = await call("board.acknowledgeInjected", { args: [parentSessionId] })
      await refreshAfterMutation()
      return result
    },
    recordResult: async (idOrAlias, result, { writer, attemptId } = {}) => {
      const job = await call("board.recordResult", { idOrAlias, result, writer, attemptId })
      await refreshAfterMutation()
      return board.get(job.id) ?? job
    },
    reconcileLaunchHandoffs: () => call("board.reconcileLaunchHandoffs"),
    reconcile: async ({ query }) => {
      const previous = client.reconcileQuery
      client.reconcileQuery = query
      try {
        return await call("board.reconcile")
      } finally {
        client.reconcileQuery = previous
        await refreshAfterMutation()
      }
    },
    captureCurrentDelivery: (parentSessionId) =>
      call("board.captureCurrentDelivery", { parentSessionId }),
    readbackLaunch: async (input) =>
      call("board.readbackLaunch", { jobId: input.jobId, args: [input] }),
    updateReaping: async (jobId, reaping) => {
      const result = await call("board.updateReaping", { jobId, args: [jobId, reaping] })
      await refreshAfterMutation()
      return result
    },
    recordLaunchAdmission: async (input) => {
      const result = await call("board.recordLaunchAdmission", {
        jobId: input.jobId,
        args: [input],
      })
      await refreshAfterMutation()
      return result
    },
    markLaunchHandoff: async (input) => {
      const result = await call("board.markLaunchHandoff", { jobId: input.jobId, args: [input] })
      await refreshAfterMutation()
      return result
    },
    requestLaunchCancellation: async (jobId, attemptId, options = {}) => {
      recordIntent(jobId, "cancel")
      const result = await call("board.requestLaunchCancellation", {
        jobId,
        args: [jobId, attemptId, options],
      })
      await refreshAfterMutation()
      return result
    },
    disposeLaunch: async (jobId, attemptId, options = {}) => {
      recordIntent(jobId, "dispose")
      const result = await call("board.disposeLaunch", { jobId, args: [jobId, attemptId, options] })
      await refreshAfterMutation()
      return result
    },
    enterLaunchGate: async (jobId, attemptId, options = {}) => {
      const gate = await call("board.enterLaunchGate", { jobId, args: [jobId, attemptId, options] })
      await refreshAfterMutation()
      return gate
    },
    reconcileHostRestart: async (host, error) => {
      const result = await call("board.reconcileHostRestart", { host, error })
      await refreshAfterMutation()
      return result
    },
  }

  for (const name of [
    "observePresentedOutcomes",
    "acknowledgePresentedOutcomes",
    "restorePresentedOutcomes",
    "prune",
    "activateCandidateParent",
    "appendSemanticEvent",
    "prepareCheckpoint",
    "reopenForRevert",
    "prepareAttempt",
    "recordAdmission",
    "markSegmentDelivered",
    "acknowledgeSegmentAttempt",
    "beginRecoveryPass",
    "blockCurrentAttempt",
  ]) {
    board[name] = async (...args) => {
      const result = await call(`board.${name}`, { args })
      await refreshAfterMutation()
      return result
    }
  }
  return board
}

function createRemoteArtifacts(client) {
  const ownerInvocation = (owner) =>
    localInvocation(client.host, client.profileId, owner.parentSessionId, false)
  return {
    async writeArtifact(owner, importKey, options = {}) {
      return client.request("artifact.write", {
        invocation: ownerInvocation(owner),
        owner,
        importKey,
        options: { ...options, bytes: Buffer.from(options.bytes ?? "").toString("base64") },
      })
    },
    async abandonArtifact(owner, importKey, options = {}) {
      return client.request("artifact.abandon", {
        invocation: ownerInvocation(owner),
        owner,
        importKey,
        reason: options.reason ?? "abandon unreferenced artifact",
      })
    },
    createArtifactWriter(owner, importKey, options = {}) {
      let writerId
      return {
        async start() {
          const started = await client.request("artifact.writerStart", {
            invocation: ownerInvocation(owner),
            owner,
            importKey,
            options,
          })
          writerId = started.writerId
          return started
        },
        write(bytes) {
          return client.request("artifact.writerWrite", {
            writerId,
            bytes: Buffer.from(bytes).toString("base64"),
          })
        },
        finalize(options) {
          return client.request("artifact.writerFinalize", { writerId, options })
        },
        abort() {
          return client.request("artifact.writerAbort", { writerId })
        },
      }
    },
    importArtifact(owner, importKey, options = {}) {
      // Staging bytes cross the frame boundary as base64: a JSON round-trip of a
      // Buffer is an object, and the service must never receive one as bytes.
      const encoded =
        options.bytes === undefined
          ? options
          : { ...options, bytes: Buffer.from(options.bytes).toString("base64"), encoding: "base64" }
      return client.request("artifact.import", {
        invocation: ownerInvocation(owner),
        owner,
        importKey,
        options: encoded,
      })
    },
    markReferenced(ids) {
      return client.request("artifact.markReferenced", { ids })
    },
    abortReservation(artifactId) {
      return client.request("artifact.abortReservation", { artifactId })
    },
    reconcileMaintenance(options) {
      return client.request("artifact.maintenance", options)
    },
    async readArtifact(options, invocation) {
      const read = await client.readArtifact(options, invocation)
      return read
    },
    close: async () => {},
  }
}

/**
 * A profile root that cannot be addressed as a directory is an availability
 * failure, not a corrupt Board: nothing durable exists to preserve, so the host
 * keeps running with its bounded in-memory Board.
 */
async function assertUsableProfileRoot(profileRoot) {
  try {
    const stat = await fs.stat(profileRoot)
    if (!stat.isDirectory()) {
      throw serviceError(
        "ERR_BOARD_SERVICE_UNAVAILABLE",
        "The Board Service profile root is not a directory"
      )
    }
  } catch (error) {
    if (error?.code === "ENOENT") return
    if (error?.code === "ERR_BOARD_SERVICE_UNAVAILABLE") throw error
    throw serviceError(
      "ERR_BOARD_SERVICE_UNAVAILABLE",
      `The Board Service profile root is unusable (${error?.code ?? error?.message})`
    )
  }
}

/** Connect a host adapter to the shared service; no local Board fallback exists. */
export async function createBoardServiceClient({
  profileRoot,
  host,
  profileId,
  timeoutMs = 15000,
  inspectSnapshot = inspectJobSnapshotVersion,
} = {}) {
  if (typeof host !== "string" || host.length === 0) throw new TypeError("host is required")
  const paths = resolveBoardServicePaths(profileRoot)
  await assertUsableProfileRoot(paths.profileRoot)
  const inspected = await inspectSnapshot(
    path.join(paths.profileRoot, "omagents", "job-board.json")
  )
  if (inspected.status === "unsupported") {
    throw new UnsupportedJobSnapshotVersionError(inspected.version)
  }
  if (inspected.status === "corrupt" || inspected.status === "unreadable") {
    throw serviceError(
      "ERR_BOARD_SERVICE_SNAPSHOT_UNREADABLE",
      "The durable Job Board snapshot is unreadable or corrupt; it was preserved without starting a writer"
    )
  }
  const service = await ensureBoardService({ profileRoot: paths.profileRoot, timeoutMs })
  const endpoint = await readEndpoint(paths)
  if (!endpoint)
    throw serviceError("ERR_BOARD_SERVICE_UNAVAILABLE", "Board Service endpoint is unavailable")
  const resolvedProfileId = profileId ?? paths.profileId
  const admitting =
    service.board === "durable" &&
    (service.mutationAdmission === undefined || service.mutationAdmission === "exclusive")
  const client = {
    host,
    profileId: resolvedProfileId,
    profileRoot: paths.profileRoot,
    serviceId: service.serviceId,
    servicePid: service.pid,
    service,
    persistence: admitting ? "durable" : "unavailable",
    durable: admitting,
    mutationAdmission: service.mutationAdmission ?? "exclusive",
    recovery: service.recovery,
    diagnostics:
      service.recovery?.requiresReconciliation === true
        ? [{ ...service.recovery }]
        : Array.isArray(service.diagnostics)
          ? [...service.diagnostics]
          : [],
    reconcileQuery: undefined,
    researchStartNative: undefined,
  }
  const { peer } = await openPeer(endpoint, {
    onRequest: async (method, params) => {
      if (method === "board.reconcile.query") {
        if (typeof client.reconcileQuery !== "function")
          throw serviceError(
            "ERR_BOARD_SERVICE_CALLBACK",
            "No native reconciliation callback is registered"
          )
        return client.reconcileQuery(params.job)
      }
      if (method === "research.startNative") {
        if (typeof client.researchStartNative !== "function")
          throw serviceError(
            "ERR_BOARD_SERVICE_CALLBACK",
            "No native research start callback is registered"
          )
        return client.researchStartNative(params)
      }
      throw serviceError("ERR_BOARD_SERVICE_CALLBACK", `Unsupported client callback: ${method}`)
    },
    onNotification: (method, params) => {
      if (method === "board.changed") void client.refreshBoard?.(params?.jobId).catch(() => {})
    },
    onClose: () => client.disconnect?.(),
  })
  client.peer = peer
  client.request = (method, params, options) => peer.request(method, params, options)
  client.disconnect = () => {
    if (!client.durable) return
    client.durable = false
    client.persistence = "unavailable"
    client.diagnostics.push({
      code: "ERR_BOARD_SERVICE_CLOSED",
      message: "The Board Service connection closed",
    })
    client.onDisconnect?.()
  }
  const management = localInvocation(host, resolvedProfileId)
  client.managementInvocation = management
  client.board = createRemoteBoard(client, management)
  client.artifacts = createRemoteArtifacts(client)
  client.parallelStatus = (invocation, parentSessionId) =>
    client.request("parallel_status", { invocation, parentSessionId })
  client.cancelTask = async (jobId, invocation) => {
    const dto = await client.request("cancel_task", { jobId, invocation })
    await client.refreshBoard?.()
    return dto
  }
  client.readArtifact = async (options, invocation) => {
    const read = await client.request("read_artifact", { ...options, invocation })
    return { ...read, bytes: Buffer.from(read.bytes, "base64") }
  }
  client.lsp = (request, { invocation, root, evidence, home } = {}) =>
    client.request("lsp", { request, invocation, root, evidence, home })
  for (const method of [
    "create_run",
    "seal_run",
    "status",
    "find_by_job",
    "dispatch",
    "ingest",
    "reconcile_terminal",
  ]) {
    client[`research_${method}`] = async (params) => client.request(`research_${method}`, params)
  }
  client.researchDispatch = async (params, startNative) => {
    const previous = client.researchStartNative
    client.researchStartNative = startNative
    try {
      return await client.request("research_dispatch", params, { timeout: 5 * 60 * 1000 })
    } finally {
      client.researchStartNative = previous
      await client.refreshBoard?.()
    }
  }
  client.dispose = async () => {
    peer.close()
  }
  client.close = client.dispose

  /**
   * Acquire the profile's single research writer lease.
   *
   * Research registration files live in the profile, and only one host process
   * may write them. The service (the profile's tenure holder) grants the lease
   * to exactly one live connection, so a second process is refused instead of
   * racing the first one's registration writes.
   */
  client.acquireResearchWriter = async () => {
    const { token } = await client.request("research_writer_acquire", {
      invocation: management,
    })
    let lost
    return {
      status: "owned",
      get admissionOpen() {
        return lost === undefined
      },
      assertOwned() {
        if (lost !== undefined) throw lost
      },
      async verify() {
        try {
          await client.request("research_writer_verify", { token })
        } catch (error) {
          lost = error
          throw error
        }
      },
      async close() {
        await client.request("research_writer_release", { token }).catch(() => {})
      },
    }
  }

  if (admitting) {
    // Subscribe before the first read: a mutation that commits between the
    // initial snapshot and the subscription would otherwise be invisible until
    // the next local mutation. A notification that arrives first only costs one
    // extra (coalesced) refresh. A service that is not admitting mutations has
    // no readable Board, so the caller keeps an empty mirror and the explicit
    // recovery diagnostics instead.
    try {
      await client.request("board.subscribe", { invocation: management })
      await client.board.refresh()
    } catch (error) {
      peer.close()
      throw error
    }
  }
  return client
}
