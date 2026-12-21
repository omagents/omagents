import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { createArtifactStore, createProfileMutationQueue } from "../artifacts.js"
import {
  authorizeJob,
  createInvocationContext,
  createTrustedResultWriter,
} from "../authorization.js"
import { buildScopedJobStatus, view } from "../job-dto.js"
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
  "reopenForRevert",
  "prepareAttempt",
  "recordAdmission",
  "markSegmentDelivered",
  "acknowledgeSegmentAttempt",
  "beginRecoveryPass",
  "blockCurrentAttempt",
])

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
  return {
    ...snapshot,
    diagnostics: board.diagnostics,
    jobs,
    parents: snapshot.parents.filter((parent) => parents.has(parent.parentSessionId)),
    deliveries: snapshot.deliveries.filter((delivery) => ids.has(delivery.jobId)),
    checkpoints: snapshot.checkpoints.filter((checkpoint) =>
      parents.has(checkpoint.parentSessionId)
    ),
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
  }

  if (!recovery?.requiresReconciliation) {
    const ownership = await acquireProfileOwnership({
      lockDirectory: path.join(profileRoot, "omagents", "profile-tenure"),
    })
    if (ownership.status === "owned") {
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
      const store = new JsonJobStore({ filePath: boardPath })
      runtime.store = store
      runtime.board = await JobBoard.open({
        store,
        mutationQueue,
        keyedLaunch: true,
        ownership,
      })
      await writeProfileWriterMarker({ boardPath, host: "board-service" })
      runtime.artifacts = createArtifactStore({
        root: path.join(profileRoot, "omagents", "artifacts"),
        ownership,
        mutationQueue,
        authorize: { job: (owner) => runtime.board.get(owner.jobId) },
      })
    } else {
      runtime.diagnostics.push({
        code: ownership.code ?? "ERR_BOARD_SERVICE_OWNERSHIP",
        message: "The Board Service does not own the profile tenure; durable operations are closed",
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

  async function execute(method, params = {}, { peer, writers } = {}) {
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
      return runtime.artifacts.importArtifact(params.owner, params.importKey, params.options)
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

  runtime.execute = execute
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
