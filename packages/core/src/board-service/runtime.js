import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import {
  createArtifactAbandonmentGrant,
  createArtifactStore,
  createProfileMutationQueue,
} from "../artifacts.js"
import {
  authorizeJob,
  createInvocationContext,
  createTrustedResultWriter,
} from "../authorization.js"
import { buildScopedJobStatus, view } from "../job-dto.js"
import { resultArtifacts } from "../job-board/result.js"
import { JobBoard } from "../job-board/job-board.js"
import { createAuthoritativeTerminalRetryGrant } from "../job-board/launch.js"
import { createLspEngine } from "../lsp/engine.js"
import { createLspEnginePool } from "../lsp/engine-pool.js"
import { resolveLspConfig } from "../lsp/config.js"
import {
  acquireProfileOwnership,
  assertProfileWriterWindow,
  inspectProfileWriter,
  writeProfileWriterMarker,
} from "../profile-ownership.js"
import { createPythonResearchEngine, researchEnginePaths } from "../research-engine.js"
import { createResearchDispatcher } from "../research-dispatch.js"
import { createResearchRegistrationStore } from "../research-registration.js"
import { createResearchIngestion } from "../research-result.js"
import { JsonJobStore } from "../storage/json-job-store.js"
import { getCorePaths } from "../paths.js"
import { resolveBoardServicePaths } from "./paths.js"

const BOARD_MUTATIONS = new Set([
  "enterLaunchGate",
  "recordLaunchAdmission",
  "markLaunchHandoff",
  "readbackLaunch",
  "requestLaunchCancellation",
  "disposeLaunch",
  "updateReaping",
  "observePresentedOutcomes",
  "acknowledgePresentedOutcomes",
  "restorePresentedOutcomes",
  "acknowledgeInjected",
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
])

/**
 * How long after a cold service start a host may settle its orphaned jobs.
 * The service exits when it has no connections, so a service that is still
 * running with clients is never treated as a restart window.
 */
export const BOARD_SERVICE_RESTART_WINDOW_MS = 60_000

function failure(code, message, details) {
  const error = new Error(message)
  error.code = code
  if (details !== undefined) error.details = details
  return error
}

function requiredBoard(runtime) {
  if (!runtime.board) {
    throw failure(
      "ERR_BOARD_SERVICE_RECOVERY_REQUIRED",
      "The Board Service cannot admit Board operations until profile ownership and crash effects are reconciled"
    )
  }
  return runtime.board
}

/**
 * Fence every service-side durable Board write with the profile tenure. The
 * service is the sole writer, but a replaced or unreadable tenure must still
 * close durable admission rather than clobbering another writer's profile.
 * The first verification failure is sticky, so no later write can revive a
 * runtime whose ownership is no longer provable.
 */
function createTenureFencedStore(store, ownership) {
  let failure
  let tail = Promise.resolve()
  const assertOwned = async () => {
    if (failure !== undefined) throw failure
    try {
      await ownership.verify()
    } catch (error) {
      failure = error
      throw error
    }
  }
  const settle = async () => {
    while (true) {
      const pending = tail
      await pending
      if (pending === tail) return
    }
  }
  return {
    get filePath() {
      return store.filePath
    },
    get diagnostics() {
      return store.diagnostics
    },
    get degraded() {
      return failure !== undefined
    },
    async load() {
      await assertOwned()
      return store.load()
    },
    save(snapshot) {
      // Preserve invocation order: verification is asynchronous, so two
      // concurrent commits must not race to schedule their snapshot writes.
      const admitted = tail.then(async () => {
        await assertOwned()
        return store.save(snapshot)
      })
      tail = admitted.then(
        () => {},
        () => {}
      )
      return admitted
    },
    async flush() {
      await settle()
      await assertOwned()
      return store.flush()
    },
    async close() {
      await settle()
      return store.close()
    },
  }
}

function authorizeCandidateParent(runtime, invocation, parentSessionId) {
  if (invocation.scope.profileId !== runtime.paths.profileId) {
    throw failure("ERR_JOB_NOT_AUTHORIZED", "No authorized job exists for this identity")
  }
  if (invocation.manageAll === true && invocation.principal.kind === "local") return
  if (
    typeof parentSessionId !== "string" ||
    parentSessionId.length === 0 ||
    invocation.scope.parentSessionId !== parentSessionId
  ) {
    throw failure("ERR_JOB_NOT_AUTHORIZED", "No authorized job exists for this identity")
  }
}

function authorizeCandidateMutation(runtime, name, args, board, invocation) {
  const input = args[0]
  if (name === "appendSemanticEvent") {
    if (input?.type === "launch") {
      authorizeCandidateParent(runtime, invocation, input.launch?.parentSessionId)
      return
    }
    authorizeExisting(board, input?.idOrAlias, invocation)
    return
  }
  if (
    name === "activateCandidateParent" ||
    name === "prepareCheckpoint" ||
    name === "beginRecoveryPass" ||
    name === "observePresentedOutcomes" ||
    name === "acknowledgePresentedOutcomes" ||
    name === "restorePresentedOutcomes"
  ) {
    authorizeCandidateParent(runtime, invocation, input)
    return
  }
  if (name === "reopenForRevert") {
    authorizeCandidateParent(runtime, invocation, input?.parentSessionId)
    return
  }
  if (
    name === "prepareAttempt" ||
    name === "recordAdmission" ||
    name === "markSegmentDelivered" ||
    name === "acknowledgeSegmentAttempt" ||
    name === "blockCurrentAttempt"
  ) {
    authorizeCandidateParent(runtime, invocation, input?.parentSessionId)
  }
}

function invocationFrom(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("invocation is required")
  }
  return createInvocationContext({
    principal: {
      host: value.principal?.host,
      profileId: value.principal?.profileId,
      sessionId: value.principal?.sessionId,
      kind: value.principal?.kind,
    },
    scope: {
      host: value.scope?.host,
      profileId: value.scope?.profileId,
      parentSessionId: value.scope?.parentSessionId,
    },
    manageAll: value.manageAll === true,
    ...(value.trustedRoot === undefined ? {} : { trustedRoot: value.trustedRoot }),
  })
}

function jobFor(board, identity) {
  const job = board.get(identity)
  if (!job) throw failure("ERR_JOB_NOT_AUTHORIZED", "No authorized job exists for this identity")
  return job
}

function authorizeExisting(board, identity, invocation) {
  const job = jobFor(board, identity)
  authorizeJob(job, invocation)
  return job
}

function authorizeLaunch(launch, invocation) {
  if (!launch || typeof launch !== "object" || Array.isArray(launch)) {
    throw new TypeError("launch must be an object")
  }
  if (
    launch.host !== invocation.scope.host ||
    launch.profileId !== invocation.scope.profileId ||
    (!invocation.manageAll && launch.parentSessionId !== invocation.scope.parentSessionId)
  ) {
    throw failure("ERR_JOB_NOT_AUTHORIZED", "No authorized job exists for this identity")
  }
}

function encodeArtifactRead(read) {
  return {
    ...read,
    bytes: read.bytes.toString("base64"),
    encoding: "base64",
  }
}

function authorizedSnapshot(board, invocation) {
  if (invocation.manageAll !== true || invocation.principal.kind !== "local") {
    throw failure("ERR_JOB_NOT_AUTHORIZED", "A host-local management invocation is required")
  }
  const snapshot = board.snapshot()
  const jobs = snapshot.jobs.filter((job) => {
    try {
      authorizeJob(job, invocation)
      return true
    } catch {
      return false
    }
  })
  const ids = new Set(jobs.map((job) => job.id))
  const parents = new Set(jobs.map((job) => job.parentSessionId))
  // Launch gates are process-local state machine state, but a remote launcher is
  // a different process: the management snapshot carries only the gates of the
  // jobs it already sees, so a late `prepare -> starting` gate, a cancel intent,
  // or a disposal intent is never invisible to the process holding the handle.
  const gates =
    typeof board.getLaunchGate === "function"
      ? jobs
          .map((job) => ({ jobId: job.id, gate: board.getLaunchGate(job.id) }))
          .filter((entry) => entry.gate !== undefined)
      : []
  return {
    ...snapshot,
    diagnostics: board.diagnostics,
    jobs,
    // A candidate parent has protocol state before its first job exists, and the
    // controller needs that record to recognize the parent. This snapshot is
    // management-only (authorized above), so parent protocol and checkpoint
    // records travel intact while job/delivery records stay job-authorized.
    parents: snapshot.parents,
    deliveries: snapshot.deliveries.filter((delivery) => ids.has(delivery.jobId)),
    gates,
    checkpoints: snapshot.checkpoints,
    tombstones: snapshot.tombstones.filter((tombstone) => ids.has(tombstone.jobId ?? tombstone.id)),
  }
}

async function canonicalDirectory(value) {
  if (typeof value !== "string" || !path.isAbsolute(value)) return undefined
  try {
    const root = await fs.realpath(value)
    return (await fs.stat(root)).isDirectory() ? root : undefined
  } catch {
    return undefined
  }
}

export async function createBoardServiceRuntime({ profileRoot, recovery } = {}) {
  const paths = resolveBoardServicePaths(profileRoot)
  const mutationQueue = createProfileMutationQueue()
  const enginePool = createLspEnginePool()
  const runtime = {
    paths,
    mutationQueue,
    ownership: undefined,
    board: undefined,
    artifacts: undefined,
    diagnostics: [],
    research: undefined,
    enginePool,
    // A cold service start is the only moment at which no client can be holding
    // a live native attempt: the service exits as soon as it has no connections
    // and a crash is `recovery_required` (no Board at all). Hosts may therefore
    // ask, once per host, for their orphaned jobs to be settled.
    startedAt: Date.now(),
    hostRestartReconciled: new Set(),
    // Exactly one host process at a time may write this profile's research
    // registration files. The lease is bound to the connection, so a crashed
    // host releases it when the service notices the socket close.
    researchWriter: undefined,
  }

  if (!recovery?.requiresReconciliation) {
    const ownership = await acquireProfileOwnership({
      lockDirectory: path.join(profileRoot, "omagents", "profile-tenure"),
    })
    if (ownership.status === "owned") {
      try {
        await startOwnedRuntime()
      } catch (error) {
        // The candidate never published an endpoint, so no client ever observed
        // a durable effect from this attempt. Releasing the tenure here keeps a
        // deterministic startup failure (an unreadable writer marker, a refused
        // mixed-version write, an unreadable store) retryable; a process that
        // dies while serving still leaves `recovery_required` evidence.
        runtime.ownership = undefined
        runtime.board = undefined
        runtime.store = undefined
        runtime.artifacts = undefined
        await ownership.close?.().catch(() => {})
        throw error
      }
    } else {
      runtime.diagnostics.push({
        code: ownership.code ?? "ERR_BOARD_SERVICE_OWNERSHIP",
        message: "The Board Service does not own the profile tenure; durable operations are closed",
      })
    }

    async function startOwnedRuntime() {
      runtime.ownership = ownership
      const boardPath = path.join(profileRoot, "omagents", "job-board.json")
      // The service now holds the exclusive kernel lock and the profile tenure,
      // so it is the only live writer for this profile. A legacy board written
      // without a writer marker is adopted (mixed-version concurrent writers
      // remain unsupported); any other mismatch still requires a maintenance
      // window.
      const inspected = await inspectProfileWriter({ boardPath })
      if (inspected.unreadable === true) {
        throw new Error("The profile writer evidence is unreadable; refusing to adopt the Board")
      }
      if (inspected.hasBoard === true && inspected.protocol === undefined) {
        runtime.diagnostics.push({
          code: "ERR_BOARD_SERVICE_LEGACY_ADOPTION",
          message: "Adopted a legacy profile Board without a writer marker",
        })
      } else {
        await assertProfileWriterWindow({
          boardPath,
          host: "board-service",
          confirmMaintenanceWindow: process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW === "1",
        })
      }
      const store = createTenureFencedStore(new JsonJobStore({ filePath: boardPath }), ownership)
      runtime.store = store
      runtime.board = await JobBoard.open({
        store,
        mutationQueue,
        keyedLaunch: true,
        ownership,
        profileId: paths.profileId,
      })
      await writeProfileWriterMarker({ boardPath, host: "board-service" })
      // The service owns this profile, so a pre-existing job without a profile
      // scope belongs to it regardless of which host wrote it.
      try {
        await runtime.board.adoptLegacyJobs({ profileId: paths.profileId })
      } catch (error) {
        runtime.diagnostics.push({
          code: "ERR_BOARD_SERVICE_LEGACY_ADOPTION",
          message: `Legacy Board adoption failed: ${error?.message ?? String(error)}`,
        })
      }
      runtime.artifacts = createArtifactStore({
        root: path.join(profileRoot, "omagents", "artifacts"),
        ownership,
        mutationQueue,
        authorize: { job: (owner) => runtime.board.get(owner.jobId) },
      })
    }
  }

  async function researchRuntime() {
    const board = requiredBoard(runtime)
    if (!runtime.artifacts || !runtime.ownership) {
      throw failure(
        "ERR_BOARD_SERVICE_RECOVERY_REQUIRED",
        "Trusted research requires durable service ownership"
      )
    }
    if (runtime.research) return runtime.research
    const root = path.join(profileRoot, "omagents", "research")
    const registrations = createResearchRegistrationStore({
      root,
      ownership: runtime.ownership,
      mutationQueue,
      newRunId: () => `service-${randomUUID().replace(/-/g, "")}`,
    })
    const pathsForEngine = researchEnginePaths({
      scriptsDir: path.join(getCorePaths().skillsDir, "deep-research", "scripts"),
    })
    const engine = createPythonResearchEngine({
      python:
        process.env.OMAGENTS_SERVICE_PYTHON ??
        (process.platform === "win32" ? "python" : "python3"),
      scriptPath: pathsForEngine.scriptPath,
      registrationDir: path.join(root, "engine"),
      cwd: undefined,
      env: {},
    })
    const dispatcher = createResearchDispatcher({ registrations, engine, board })
    const ingestion = createResearchIngestion({
      registrations,
      board,
      artifacts: runtime.artifacts,
      engine,
      stagingRoot: path.join(root, "staging"),
    })
    runtime.research = { root, registrations, engine, dispatcher, ingestion }
    return runtime.research
  }

  async function lsp(params) {
    const invocation = invocationFrom(params?.invocation)
    const root = await canonicalDirectory(params?.root)
    if (!root || invocation.trustedRoot !== root) {
      return {
        schemaVersion: 1,
        action: typeof params?.request?.action === "string" ? params.request.action : "diagnostics",
        ok: false,
        error: {
          code: "unauthorized",
          message: "the lsp operation requires an authorized canonical workspace",
          retryable: false,
        },
      }
    }
    const evidence = {
      ...(params?.evidence && typeof params.evidence === "object" ? params.evidence : {}),
    }
    let resolved
    try {
      resolved = resolveLspConfig({
        root,
        home: params.home ?? os.homedir(),
        env: process.env,
        evidence,
      })
    } catch {
      return {
        schemaVersion: 1,
        action: params?.request?.action ?? "diagnostics",
        ok: false,
        error: {
          code: "configuration_invalid",
          message: "the LSP configuration is invalid",
          retryable: false,
        },
      }
    }
    if (resolved.servers.length === 0) {
      return {
        schemaVersion: 1,
        action: params?.request?.action ?? "diagnostics",
        ok: false,
        error: {
          code: "not_configured",
          message: "no LSP server is configured or reliably detected for this workspace",
          retryable: false,
        },
      }
    }
    const lease = await enginePool.acquire({
      root,
      generation: resolved.generation,
      createEngine: () => {
        const engine = createLspEngine({
          root,
          servers: resolved.servers,
          env: { base: process.env },
          evidence,
          config: resolved.config,
        })
        void engine.recoveryOnStartup().catch(() => {})
        return engine
      },
    })
    try {
      // Grants are deliberately not deserialized. Stock hosts retain the
      // preview/unsupported mutation contract across the RPC boundary.
      return await lease.engine.execute(params.request ?? {}, { invocation })
    } finally {
      await lease.release()
    }
  }

  // Reads never need a flush; every other Board method does. `cancel_task` is
  // the public tool alias for a Board mutation.
  const BOARD_READ_METHODS = new Set([
    "board.snapshot",
    "board.captureCurrentDelivery",
    "board.readbackLaunch",
    "board.reconcileLaunchHandoffs",
  ])
  const isMutatingMethod = (method) =>
    method === "cancel_task" ||
    method === "artifact.abandon" ||
    (method.startsWith("board.") && !BOARD_READ_METHODS.has(method))

  async function executeUnfenced(method, params = {}, { peer, writers } = {}) {
    if (method === "parallel_status") {
      const invocation = invocationFrom(params.invocation)
      return buildScopedJobStatus(requiredBoard(runtime), invocation, {
        ...(params.parentSessionId === undefined
          ? {}
          : { parentSessionId: params.parentSessionId }),
      })
    }
    if (method === "cancel_task") {
      const board = requiredBoard(runtime)
      const invocation = invocationFrom(params.invocation)
      const before = authorizeExisting(board, params.jobId, invocation)
      if (before.executionState === "running") board.requestCancellation(before.id)
      return view(board.get(before.id), invocation, { now: board.now() })
    }
    if (method === "read_artifact") {
      if (!runtime.artifacts) {
        throw failure(
          "ERR_BOARD_SERVICE_RECOVERY_REQUIRED",
          "Artifact reads require durable service ownership"
        )
      }
      const read = await runtime.artifacts.readArtifact(
        {
          artifactId: params.artifactId,
          offsetBytes: params.offsetBytes ?? 0,
          maxBytes: params.maxBytes ?? 65536,
        },
        invocationFrom(params.invocation)
      )
      return encodeArtifactRead(read)
    }
    if (method === "lsp") return lsp(params)

    if (method === "board.snapshot") {
      return authorizedSnapshot(requiredBoard(runtime), invocationFrom(params.invocation))
    }
    if (method === "board.registerLaunch" || method === "board.bindHostTask") {
      const board = requiredBoard(runtime)
      const invocation = invocationFrom(params.invocation)
      authorizeLaunch(params.launch, invocation)
      return method.endsWith("registerLaunch")
        ? board.registerLaunch(params.launch)
        : board.bindHostTask(params.launch)
    }
    if (method === "board.prepareLaunch") {
      const board = requiredBoard(runtime)
      const invocation = invocationFrom(params.invocation)
      authorizeLaunch(params.launch, invocation)
      const launch = {
        ...params.launch,
        ...(params.launch.retryGrant === undefined
          ? {}
          : { retryGrant: createAuthoritativeTerminalRetryGrant(params.launch.retryGrant) }),
      }
      const prepared = await board.prepareLaunch(launch)
      if (prepared.job) authorizeJob(prepared.job, invocation)
      return prepared
    }
    if (
      method === "board.requestCancellation" ||
      method === "board.markTerminal" ||
      method === "board.markInjected"
    ) {
      const board = requiredBoard(runtime)
      const invocation = invocationFrom(params.invocation)
      if (method.endsWith("markInjected")) {
        for (const id of params.ids ?? []) authorizeExisting(board, id, invocation)
        return board.markInjected(params.ids)
      }
      const job = authorizeExisting(board, params.idOrAlias ?? params.jobId, invocation)
      return method.endsWith("requestCancellation")
        ? board.requestCancellation(job.id)
        : board.markTerminal(job.id, params.update)
    }
    if (method === "board.recordResult") {
      const board = requiredBoard(runtime)
      const invocation = invocationFrom(params.invocation)
      const job = authorizeExisting(board, params.idOrAlias, invocation)
      if (params.writer?.host !== job.host || params.writer?.profileId !== job.profileId) {
        throw failure(
          "ERR_RESULT_WRITER_SCOPE_MISMATCH",
          "The result writer is not bound to this job"
        )
      }
      const writer = createTrustedResultWriter({
        host: job.host,
        profileId: job.profileId,
        kind: params.writer.kind === "research-ingestion" ? "research-ingestion" : "runner",
      })
      return board.recordResult(job.id, params.result, {
        writer,
        ...(params.attemptId === undefined ? {} : { attemptId: params.attemptId }),
      })
    }
    if (method === "board.reconcile") {
      const board = requiredBoard(runtime)
      const invocation = invocationFrom(params.invocation)
      if (!peer)
        throw failure(
          "ERR_BOARD_SERVICE_CALLBACK",
          "Native reconciliation requires a bidirectional connection"
        )
      return board.reconcile({
        query: async (job) => {
          try {
            authorizeJob(job, invocation)
          } catch {
            return { kind: "active" }
          }
          return peer.request("board.reconcile.query", { job })
        },
      })
    }
    if (method === "board.reconcileLaunchHandoffs") {
      // No native interrupt is inferred or replayed by the service. Unknown
      // handoffs remain unknown until a host explicitly reconciles them.
      return requiredBoard(runtime).reconcileLaunchHandoffs({})
    }
    if (method === "board.reconcileHostRestart") {
      const board = requiredBoard(runtime)
      const invocation = invocationFrom(params.invocation)
      if (invocation.manageAll !== true || invocation.principal.kind !== "local") {
        throw failure("ERR_JOB_NOT_AUTHORIZED", "A host-local management invocation is required")
      }
      const host = params.host
      if (typeof host !== "string" || host.length === 0) {
        throw new TypeError("board.reconcileHostRestart requires a host")
      }
      if (runtime.hostRestartReconciled.has(host)) {
        return { host, reconciled: 0, reason: "already-reconciled" }
      }
      if (Date.now() - runtime.startedAt > BOARD_SERVICE_RESTART_WINDOW_MS) {
        // Outside the cold-start window a live host may own running jobs, so
        // nothing is inferred: the caller keeps its own native evidence.
        return { host, reconciled: 0, reason: "window-closed" }
      }
      runtime.hostRestartReconciled.add(host)
      const error =
        params.error && typeof params.error === "object"
          ? params.error
          : {
              code: "HOST_RESTARTED",
              message: "HOST_RESTARTED: the host process ended before this job settled",
            }
      const orphaned = board
        .list()
        .filter(
          (job) =>
            job.host === host &&
            (job.executionState === "running" || job.executionState === "cancelling")
        )
      for (const job of orphaned) board.markTerminal(job.id, { state: "interrupted", error })
      return { host, reconciled: orphaned.length }
    }
    if (method === "board.captureCurrentDelivery") {
      const board = requiredBoard(runtime)
      const invocation = invocationFrom(params.invocation)
      const capture = board.captureCurrentDelivery(params.parentSessionId)
      for (const entry of capture.outcomes) authorizeJob(entry.job, invocation)
      return capture
    }
    if (method === "board.flush") {
      invocationFrom(params.invocation)
      return requiredBoard(runtime).flush()
    }
    if (method?.startsWith("board.")) {
      const name = method.slice("board.".length)
      if (!BOARD_MUTATIONS.has(name)) {
        throw failure("ERR_BOARD_SERVICE_METHOD", `Unsupported Board operation: ${name}`)
      }
      const board = requiredBoard(runtime)
      const invocation = invocationFrom(params.invocation)
      const identity =
        params.jobId ?? params.idOrAlias ?? params.input?.jobId ?? params.input?.idOrAlias
      if (identity !== undefined) authorizeExisting(board, identity, invocation)
      const args = params.args ?? []
      authorizeCandidateMutation(runtime, name, args, board, invocation)
      return board[name](...args)
    }

    if (method === "artifact.write") {
      const board = requiredBoard(runtime)
      const invocation = invocationFrom(params.invocation)
      const owner = params.owner
      const job = authorizeExisting(board, owner?.jobId, invocation)
      if (
        owner.kind !== "job" ||
        owner.host !== job.host ||
        owner.profileId !== job.profileId ||
        owner.parentSessionId !== job.parentSessionId
      ) {
        throw failure(
          "ERR_JOB_NOT_AUTHORIZED",
          "No authorized artifact owner exists for this identity"
        )
      }
      return runtime.artifacts.writeArtifact(owner, params.importKey, {
        ...params.options,
        bytes: Buffer.from(params.options?.bytes ?? "", "base64"),
      })
    }
    if (method === "artifact.writerStart") {
      const board = requiredBoard(runtime)
      const invocation = invocationFrom(params.invocation)
      const owner = params.owner
      const job = authorizeExisting(board, owner?.jobId, invocation)
      if (
        owner.kind !== "job" ||
        owner.host !== job.host ||
        owner.profileId !== job.profileId ||
        owner.parentSessionId !== job.parentSessionId
      ) {
        throw failure(
          "ERR_JOB_NOT_AUTHORIZED",
          "No authorized artifact owner exists for this identity"
        )
      }
      const writer = runtime.artifacts.createArtifactWriter(owner, params.importKey, params.options)
      await writer.start()
      const writerId = randomUUID()
      writers?.set(writerId, writer)
      return { writerId }
    }
    if (
      method === "artifact.writerWrite" ||
      method === "artifact.writerFinalize" ||
      method === "artifact.writerAbort"
    ) {
      const writer = writers?.get(params.writerId)
      if (!writer) throw failure("ERR_BOARD_SERVICE_WRITER", "Unknown artifact writer")
      try {
        if (method.endsWith("Write"))
          return await writer.write(Buffer.from(params.bytes ?? "", "base64"))
        if (method.endsWith("Finalize")) return await writer.finalize(params.options)
        return await writer.abort()
      } finally {
        if (!method.endsWith("Write")) writers.delete(params.writerId)
      }
    }
    if (method === "artifact.import") {
      const board = requiredBoard(runtime)
      const invocation = invocationFrom(params.invocation)
      const job = authorizeExisting(board, params.owner?.jobId, invocation)
      if (
        params.owner?.kind !== "job" ||
        params.owner.host !== job.host ||
        params.owner.profileId !== job.profileId ||
        params.owner.parentSessionId !== job.parentSessionId
      ) {
        throw failure(
          "ERR_JOB_NOT_AUTHORIZED",
          "No authorized artifact owner exists for this identity"
        )
      }
      const options = params.options ?? {}
      return runtime.artifacts.importArtifact(params.owner, params.importKey, {
        ...options,
        ...(options.encoding === "base64" && options.bytes !== undefined
          ? { bytes: Buffer.from(String(options.bytes), "base64") }
          : {}),
      })
    }
    if (method === "artifact.abandon") {
      if (!runtime.artifacts || !runtime.ownership) {
        throw failure(
          "ERR_BOARD_SERVICE_RECOVERY_REQUIRED",
          "Artifact abandonment requires durable service ownership"
        )
      }
      const board = requiredBoard(runtime)
      const invocation = invocationFrom(params.invocation)
      const owner = params.owner
      const job = authorizeExisting(board, owner?.jobId, invocation)
      if (
        owner?.kind !== "job" ||
        owner.host !== job.host ||
        owner.profileId !== job.profileId ||
        owner.parentSessionId !== job.parentSessionId
      ) {
        throw failure(
          "ERR_BOARD_SERVICE_OWNER",
          "No authorized artifact owner exists for this identity"
        )
      }
      if (typeof params.reason !== "string" || params.reason.length === 0) {
        throw failure("ERR_BOARD_SERVICE_ABANDON", "Artifact abandonment requires a reason")
      }
      const artifactId = runtime.artifacts.artifactIdFor(owner, params.importKey)
      if (resultArtifacts(job).some((artifact) => artifact.id === artifactId)) {
        throw failure(
          "ERR_BOARD_SERVICE_ABANDON",
          "An artifact referenced by the job result cannot be abandoned"
        )
      }
      const grant = createArtifactAbandonmentGrant({
        host: job.host,
        profileId: job.profileId,
        reason: params.reason.slice(0, 200),
      })
      return runtime.artifacts.abandonArtifact(artifactId, {
        grant,
        confirmAbandonment: true,
      })
    }
    if (method === "artifact.markReferenced") return runtime.artifacts.markReferenced(params.ids)
    if (method === "artifact.abortReservation")
      return runtime.artifacts.abortReservation(params.artifactId)
    if (method === "artifact.maintenance") {
      return runtime.artifacts.reconcileMaintenance({
        confirmQuiescent: params.confirmQuiescent === true,
        board: requiredBoard(runtime),
      })
    }

    if (method === "research_writer_acquire") {
      const invocation = invocationFrom(params.invocation)
      if (invocation.manageAll !== true || invocation.principal.kind !== "local") {
        throw failure("ERR_JOB_NOT_AUTHORIZED", "A host-local management invocation is required")
      }
      if (!runtime.ownership || !runtime.board) {
        throw failure(
          "ERR_BOARD_SERVICE_RECOVERY_REQUIRED",
          "Research writing requires durable service ownership"
        )
      }
      if (runtime.researchWriter && runtime.researchWriter.peer !== peer) {
        throw failure(
          "ERR_RESEARCH_WRITER_TAKEN",
          "Another host process holds this profile's research writer lease"
        )
      }
      const token = runtime.researchWriter?.token ?? randomUUID()
      runtime.researchWriter = { token, peer }
      return { token }
    }
    if (method === "research_writer_verify") {
      const current = runtime.researchWriter
      if (!current || current.peer !== peer || current.token !== params.token) {
        throw failure(
          "ERR_RESEARCH_WRITER_LOST",
          "This process no longer holds the profile research writer lease"
        )
      }
      if (typeof runtime.ownership?.verify === "function") await runtime.ownership.verify()
      return { owned: true }
    }
    if (method === "research_writer_release") {
      if (runtime.researchWriter?.peer === peer && runtime.researchWriter.token === params.token) {
        runtime.researchWriter = undefined
        return { released: true }
      }
      return { released: false }
    }

    if (method?.startsWith("research_")) {
      const state = await researchRuntime()
      const invocation = invocationFrom(params.invocation)
      if (method === "research_create_run") {
        return state.registrations.createRun({
          invocation,
          workspace: params.workspace,
          projectRoot: params.projectRoot,
        })
      }
      if (method === "research_seal_run")
        return state.registrations.sealRun({ invocation, runId: params.runId })
      if (method === "research_status")
        return state.registrations.getRun({ invocation, runId: params.runId })
      if (method === "research_find_by_job") {
        return state.registrations.findByJob({ invocation, jobId: params.jobId })
      }
      if (method === "research_dispatch") {
        if (!peer)
          throw failure(
            "ERR_BOARD_SERVICE_CALLBACK",
            "Research dispatch requires a native start callback"
          )
        return state.dispatcher.dispatchToNative({
          invocation,
          runId: params.runId,
          dispatchId: params.dispatchId,
          startNative: (payload) =>
            peer.request("research.startNative", payload, { timeout: 5 * 60 * 1000 }),
        })
      }
      if (method === "research_ingest") {
        return state.ingestion.ingestBoundResult({
          invocation,
          runId: params.runId,
          dispatchId: params.dispatchId,
          jobId: params.jobId,
        })
      }
      if (method === "research_reconcile_terminal") {
        return state.dispatcher.reconcileTerminal({
          invocation,
          runId: params.runId,
          dispatchId: params.dispatchId,
        })
      }
    }
    throw failure("ERR_BOARD_SERVICE_METHOD", `Unsupported Board Service method: ${method}`)
  }

  /**
   * A host-visible acknowledgement must mean durable. Core's synchronous Board
   * mutations only schedule the store save (#commit -> #persist), so the service
   * serializes the call through the mutation queue and flushes it before
   * answering; otherwise two overlapping RPC mutations can leave the durable
   * snapshot behind what the hosts were told.
   */
  async function execute(method, params = {}, context = {}) {
    if (!isMutatingMethod(method)) return executeUnfenced(method, params, context)
    const result = await runtime.mutationQueue.run(() => executeUnfenced(method, params, context))
    const board = requiredBoard(runtime)
    if (typeof board.flush === "function") await board.flush()
    return result
  }

  runtime.releaseResearchWriter = (peer) => {
    if (peer !== undefined && runtime.researchWriter?.peer === peer) {
      runtime.researchWriter = undefined
    }
  }
  runtime.execute = execute
  runtime.readDiagnostics = () => [
    ...runtime.diagnostics,
    ...(runtime.board?.diagnostics ?? []),
    ...(runtime.store?.diagnostics ?? []),
  ]
  runtime.close = async () => {
    let failure
    try {
      await enginePool.dispose()
    } catch (error) {
      failure = error
    }
    try {
      await runtime.artifacts?.close()
    } catch (error) {
      failure ??= error
    }
    try {
      await runtime.board?.close()
    } catch (error) {
      failure ??= error
    }
    try {
      await runtime.ownership?.close()
    } catch (error) {
      failure ??= error
    }
    if (failure) throw failure
  }
  return runtime
}
