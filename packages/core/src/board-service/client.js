import { randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import net from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { buildRestrictedEnv } from "../env.js"
import { createInvocationContext } from "../authorization.js"
import { inspectJobSnapshotVersion } from "../storage/json-job-store.js"
import { UnsupportedJobSnapshotVersionError } from "../storage/schema.js"
import { readJsonFile } from "./files.js"
import { BOARD_SERVICE_PROTOCOL, resolveBoardServicePaths } from "./paths.js"
import { createBoardServicePeer } from "./protocol.js"

const serviceEntry = fileURLToPath(new URL("./process.js", import.meta.url))
const pendingStarts = new Map()
const UNAVAILABLE_CODES = new Set([
  "ENOENT",
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ERR_BOARD_SERVICE_CLOSED",
])

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function serviceError(code, message) {
  const error = new Error(message)
  error.code = code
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
    endpoint?.socketPath === paths.socketPath &&
    typeof endpoint?.serviceId === "string" &&
    Number.isInteger(endpoint?.pid) &&
    endpoint.pid > 0 &&
    typeof endpoint?.token === "string"
  return valid ? endpoint : null
}

async function openPeer(endpoint, { onRequest, onNotification, onClose } = {}) {
  const socket = net.createConnection(endpoint.socketPath)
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

/** Connect first. Missing, stale, and refused endpoints are not liveness. */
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

async function ensureFresh({ profileRoot, timeoutMs, spawnImpl, execPath, env }) {
  const paths = resolveBoardServicePaths(profileRoot)
  const startRequestId = randomUUID()
  const childEnvironment = buildRestrictedEnv({ base: env }).env
  let spawnFailure
  let candidateExit
  const child = spawnImpl(
    execPath,
    [serviceEntry, "--profile-root", paths.profileRoot, "--start-request-id", startRequestId],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      shell: false,
      env: childEnvironment,
    }
  )
  child.once("error", (error) => {
    spawnFailure = error
  })
  child.once("exit", (code, signal) => {
    candidateExit = { code, signal }
  })
  child.unref()

  const deadline = Date.now() + timeoutMs
  let reusableStatus
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now()
    const status = await connectBoardService({
      profileRoot: paths.profileRoot,
      timeoutMs: Math.max(1, Math.min(250, remaining)),
    })
    if (status?.startRequestId === startRequestId) {
      return { ...status, started: true, reused: false }
    }
    if (status) reusableStatus = status

    // A reused candidate must have lost and exited before this call returns.
    if (reusableStatus && (spawnFailure || candidateExit)) {
      return { ...reusableStatus, started: false, reused: true }
    }
    if (spawnFailure) throw spawnFailure
    if (candidateExit && candidateExit.code !== 0) {
      throw serviceError(
        "ERR_BOARD_SERVICE_START_FAILED",
        `Board Service candidate exited with code ${candidateExit.code}`
      )
    }
    await delay(Math.min(25, Math.max(1, deadline - Date.now())))
  }
  throw serviceError("ERR_BOARD_SERVICE_START_TIMEOUT", "Board Service startup timed out")
}

export function ensureBoardService({
  profileRoot,
  timeoutMs = 15000,
  spawnImpl = spawn,
  execPath = process.execPath,
  env = process.env,
} = {}) {
  const paths = resolveBoardServicePaths(profileRoot)
  const existing = pendingStarts.get(paths.profileRoot)
  if (existing) return existing

  const pending = (async () => {
    const connected = await connectBoardService({ profileRoot: paths.profileRoot })
    if (connected) return { ...connected, started: false, reused: true }
    return ensureFresh({ profileRoot: paths.profileRoot, timeoutMs, spawnImpl, execPath, env })
  })()
  pendingStarts.set(paths.profileRoot, pending)
  return pending.finally(() => {
    if (pendingStarts.get(paths.profileRoot) === pending) pendingStarts.delete(paths.profileRoot)
  })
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
    checkpoints: [],
    tombstones: [],
  }
  const listeners = new Set()
  const gates = new Map()
  const call = (method, params = {}) =>
    client.request(method, { invocation: management, ...params })
  const refresh = async () => {
    snapshot = await call("board.snapshot")
    if (Array.isArray(snapshot.diagnostics)) client.diagnostics = snapshot.diagnostics
    for (const listener of [...listeners]) listener({ revision: snapshot.revision })
    return snapshot
  }
  client.refreshBoard = refresh
  client.notifyBoard = () => {
    for (const listener of [...listeners]) listener({ revision: snapshot.revision })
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
      const gate = gates.get(jobId)
      return gate === undefined ? undefined : { ...gate }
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
      await refresh()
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
      await refresh()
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
      await refresh()
      if (prepared.job) prepared.job = board.get(prepared.job.id) ?? prepared.job
      return prepared
    },
    requestCancellation: async (idOrAlias) => {
      const job = await call("board.requestCancellation", { idOrAlias })
      await refresh()
      return board.get(job.id) ?? job
    },
    markTerminal: async (idOrAlias, update) => {
      const job = await call("board.markTerminal", { idOrAlias, update })
      await refresh()
      return board.get(job.id) ?? job
    },
    markInjected: async (ids) => {
      const result = await call("board.markInjected", { ids })
      await refresh()
      return result
    },
    acknowledgeInjected: async (parentSessionId) => {
      const result = await call("board.acknowledgeInjected", { args: [parentSessionId] })
      await refresh()
      return result
    },
    recordResult: async (idOrAlias, result, { writer, attemptId } = {}) => {
      const job = await call("board.recordResult", { idOrAlias, result, writer, attemptId })
      await refresh()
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
        await refresh()
      }
    },
    captureCurrentDelivery: (parentSessionId) =>
      call("board.captureCurrentDelivery", { parentSessionId }),
    readbackLaunch: async (input) =>
      call("board.readbackLaunch", { jobId: input.jobId, args: [input] }),
    updateReaping: async (jobId, reaping) => {
      const result = await call("board.updateReaping", { jobId, args: [jobId, reaping] })
      await refresh()
      return result
    },
    recordLaunchAdmission: async (input) => {
      const result = await call("board.recordLaunchAdmission", {
        jobId: input.jobId,
        args: [input],
      })
      await refresh()
      return result
    },
    markLaunchHandoff: async (input) => {
      const result = await call("board.markLaunchHandoff", { jobId: input.jobId, args: [input] })
      await refresh()
      return result
    },
    requestLaunchCancellation: async (jobId, attemptId, options = {}) => {
      const result = await call("board.requestLaunchCancellation", {
        jobId,
        args: [jobId, attemptId, options],
      })
      await refresh()
      return result
    },
    disposeLaunch: async (jobId, attemptId, options = {}) => {
      const result = await call("board.disposeLaunch", { jobId, args: [jobId, attemptId, options] })
      await refresh()
      return result
    },
    enterLaunchGate: async (jobId, attemptId, options = {}) => {
      const gate = await call("board.enterLaunchGate", { jobId, args: [jobId, attemptId, options] })
      if (gate) gates.set(jobId, gate)
      await refresh()
      return gate
    },
  }

  for (const name of [
    "observePresentedOutcomes",
    "acknowledgePresentedOutcomes",
    "restorePresentedOutcomes",
    "prune",
    "activateCandidateParent",
    "appendSemanticEvent",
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
      await refresh()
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
    importArtifact(owner, importKey, options) {
      return client.request("artifact.import", {
        invocation: ownerInvocation(owner),
        owner,
        importKey,
        options,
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
  const client = {
    host,
    profileId: resolvedProfileId,
    profileRoot: paths.profileRoot,
    serviceId: service.serviceId,
    servicePid: service.pid,
    service,
    persistence: service.board === "durable" ? "durable" : "unavailable",
    durable: service.board === "durable",
    diagnostics: service.recovery?.requiresReconciliation ? [service.recovery] : [],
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
    onNotification: (method) => {
      if (method === "board.changed") void client.refreshBoard?.().catch(() => {})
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
  await client.board.refresh()
  await client.request("board.subscribe", { invocation: management })
  return client
}
