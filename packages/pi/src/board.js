import { createHash, randomUUID } from "node:crypto"
import path from "node:path"

export const HOST_RESTARTED = "HOST_RESTARTED"

/**
 * Legacy profile lock file. The Board Service is the profile's only durable
 * writer, so Pi never creates, refreshes, or deletes this file: a stale file
 * left by an older release stays read-only history and is never liveness
 * evidence.
 */
export const JOB_BOARD_LOCK = "job-board.lock"

const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"])

// Bounded wait for a late native handle during disposal.
const DISPOSAL_HANDOFF_TIMEOUT_MS = 5000

/**
 * Adapter diagnostics that withdraw durable launch admission and artifact
 * writes. Core's own persistence codes are recognized separately through
 * `isJobBoardPersistenceDegraded`.
 */
const DEGRADED_ADAPTER_CODES = new Set([
  "ERR_PI_JOB_BOARD_FENCE",
  "ERR_JOB_STORE_UNSUPPORTED_VERSION",
])

/**
 * Map one service/start failure onto the adapter's own persistence codes so the
 * footer, `/ps`, and the doctor group it as a Board degradation instead of an
 * unclassified host failure. The cause stays on `cause` for diagnostics.
 */
const UNAVAILABLE_BOARD_CODES = new Set([
  "ERR_BOARD_SERVICE_UNAVAILABLE",
  "ERR_BOARD_SERVICE_START_FAILED",
  "ERR_BOARD_SERVICE_START_TIMEOUT",
  "ERR_BOARD_SERVICE_SPAWN_FAILED",
  "ERR_BOARD_SERVICE_RUNTIME_UNAVAILABLE",
])

function boardFailureFor(error) {
  if (error?.code === "ERR_BOARD_SERVICE_RECOVERY_REQUIRED") {
    return Object.assign(new Error(error.message), {
      code: "ERR_PI_BOARD_RECOVERY_REQUIRED",
      cause: error,
    })
  }
  if (UNAVAILABLE_BOARD_CODES.has(error?.code)) {
    return Object.assign(new Error(error.message), {
      code: "ERR_PI_BOARD_UNWRITABLE",
      cause: error,
    })
  }
  return error
}

function restartError() {
  return {
    code: HOST_RESTARTED,
    message: "HOST_RESTARTED: the Pi process ended before this job settled",
  }
}

/**
 * Open the profile Job Board through the shared Board Service and adapt a child
 * runner to Core's lifecycle.
 *
 * Durability is no longer a per-process property: the service is the profile's
 * single durable writer, so every Pi process on the same profile shares one
 * Board and a second (or tenth) Pi is fully durable instead of degrading to an
 * in-memory Board.
 *
 * `runner.start` is asynchronous in the real adapter: registration only records
 * the job, so the model receives the Board ID immediately. Completion, failure,
 * and cancellation always come from the child outcome, never from inactivity.
 * Pi has no acknowledgement boundary, so this adapter only ever marks an
 * outcome `injected` and never `acknowledged`.
 *
 * When the service cannot be reached (an unusable profile directory, a failed
 * start, or an unresolved `recovery_required` state) the session keeps a
 * store-less in-memory Board for its own children. That is a fail-closed
 * degradation: it never writes the durable profile file, never admits keyed
 * launches, and never writes shared artifacts.
 */
export async function createPiBoard({
  core,
  configDir,
  runner,
  onTerminal,
  hostVersion,
  supervisorCapabilities,
  clock,
  idGenerator = randomUUID,
  disposalHandoffTimeoutMs = DISPOSAL_HANDOFF_TIMEOUT_MS,
  serviceTimeoutMs = 15000,
  report = () => {},
} = {}) {
  if (!configDir) throw new TypeError("createPiBoard requires configDir")
  if (!runner?.start) throw new TypeError("createPiBoard requires a runner")
  if (!core?.JobBoard) throw new TypeError("createPiBoard requires core")

  const profileId = createHash("sha256").update(path.resolve(configDir)).digest("hex")
  const lockPath = path.join(configDir, "omagents", "board-service", "service.lock")

  let client
  let durable = false
  let lockError = null
  try {
    if (typeof core.createBoardServiceClient !== "function") {
      throw new Error("This Core build cannot open the shared Board Service")
    }
    client = await core.createBoardServiceClient({
      profileRoot: configDir,
      host: "pi",
      profileId,
      timeoutMs: serviceTimeoutMs,
    })
    if (client.durable !== true) {
      // `recovery_required` and an unavailable Board are explicit states, not
      // transient failures: remember the reason for /ps and stay in-memory.
      const recoveryRequired = client.recovery?.requiresReconciliation === true
      const error = new Error(
        recoveryRequired
          ? "The profile Board Service requires explicit recovery before it admits Board mutations"
          : "The profile Board Service is not admitting durable Board operations"
      )
      error.code = recoveryRequired ? "ERR_PI_BOARD_RECOVERY_REQUIRED" : "ERR_PI_BOARD_IN_MEMORY"
      lockError = error
      await client.dispose()
      client = undefined
    } else {
      durable = true
    }
  } catch (error) {
    // A future snapshot version and an unreadable/corrupt snapshot are refused,
    // never replaced by an in-memory Board: those bytes belong to another Core
    // and must stay untouched.
    if (
      core.isUnsupportedJobSnapshotVersionError?.(error) ||
      error?.code === "ERR_BOARD_SERVICE_SNAPSHOT_UNREADABLE"
    ) {
      throw error
    }
    client = undefined
    lockError = boardFailureFor(error)
  }

  let board
  let artifacts
  const mutationQueue = core.createProfileMutationQueue?.()
  try {
    if (client) {
      board = client.board
      artifacts = client.artifacts
    } else {
      board = await core.JobBoard.open({
        // An inline-only runtime still gets a process-local scope so its own
        // jobs can be authorized; it never writes the durable profile file.
        profileId,
        clock,
        idGenerator,
        keyedLaunch: true,
        ...(mutationQueue === undefined ? {} : { mutationQueue }),
      })
    }

    if (client) {
      // Only a fresh service generation may settle orphaned jobs. The service
      // bounds that to its cold-start window and to one call per host, so a
      // second Pi sharing a live service never interrupts another process's
      // children and never infers success.
      try {
        await board.reconcileHostRestart?.("pi", restartError())
      } catch (error) {
        report(
          "ERR_PI_RECONCILE_RESTART",
          `Job Board restart reconciliation failed: ${error.message}`
        )
      }
      // Normalize a pending/unknown native cancellation handoff without claiming
      // exactly-once delivery. A host interrupt is only ever re-sent by a caller
      // that can prove host-side idempotency.
      try {
        await board.reconcileLaunchHandoffs?.({})
      } catch (error) {
        report(
          "ERR_PI_RECONCILE_HANDOFF",
          `Job Board launch handoff reconciliation failed: ${error.message}`
        )
      }
    }
  } catch (error) {
    await client?.dispose?.()
    throw error
  }
  const resultWriter = durable
    ? core.createTrustedResultWriter?.({ host: "pi", profileId, kind: "runner" })
    : undefined

  /**
   * A Board that can no longer persist must not advertise durable launch
   * admission, replay, or shared artifact writes. Board-level persistence
   * evidence covers a lost lock/fence (`ERR_JOB_BOARD_PERSIST`) as well as a
   * store-level write failure, so degradation is never inferred from only one
   * of the two layers.
   */
  function storeDegraded() {
    // The service withdrawing durable admission (a closed connection, a lost
    // tenure, or a service-side write failure) is authoritative: the mirror can
    // no longer prove durable admission, replay, or artifact writes.
    if (client && client.durable !== true) return true
    const coreDegraded =
      typeof core.isJobBoardPersistenceDegraded === "function"
        ? core.isJobBoardPersistenceDegraded(board.diagnostics)
        : false
    if (coreDegraded) return true
    return (board.diagnostics ?? []).some((diagnostic) =>
      DEGRADED_ADAPTER_CODES.has(diagnostic.code)
    )
  }

  // Runtime evidence, not a static version claim: the version Pi can prove, the
  // OS primitives the supervisor actually has, and this process's ownership and
  // Board durability. Anything unproven stays unknown and is refused.
  function readCapabilities() {
    if (typeof core.resolveHostCapabilities !== "function") return undefined
    const status = durable && !storeDegraded() ? "durable" : "inline"
    return core.resolveHostCapabilities({
      host: "pi",
      hostVersion,
      evidence: {
        ownership: durable ? "owned" : client === undefined ? "not-owner" : "recovery-required",
        board: {
          status,
          writable: status === "durable",
          artifacts: status === "durable" && artifacts !== undefined,
        },
        os: {
          "process-group": supervisorCapabilities?.group === true,
          "process-direct": supervisorCapabilities?.direct === true,
        },
        activation: { tools: true },
      },
    })
  }

  const handles = new Map()
  const pendingResults = new Set()
  const interruptedAttempts = new Set()
  const keyedStarts = new Map()
  const pendingKeyedCalls = new Map()
  const inflightLaunches = new Map()
  let disposed
  let closed = false

  async function boundedHandoff(work) {
    let timer
    try {
      return await Promise.race([
        Promise.resolve()
          .then(() => (typeof work === "function" ? work() : work))
          .then(
            (value) => ({ timedOut: false, value }),
            (error) => ({ timedOut: false, error })
          ),
        new Promise((resolve) => {
          timer = setTimeout(
            () => resolve({ timedOut: true, error: new Error("handoff timed out") }),
            disposalHandoffTimeoutMs
          )
          timer?.unref?.()
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  function trackResult(work) {
    pendingResults.add(work)
    work.finally(() => pendingResults.delete(work)).catch(() => {})
    return work
  }

  /**
   * Reaping evidence is written independently of the outcome and may arrive
   * after a terminal state. It never changes execution or notification.
   */
  function recordReaping(jobId, reaping) {
    if (closed || reaping === undefined) return undefined
    if (typeof board.updateReaping !== "function") return undefined
    // Reaping writes are tracked so disposal cannot outrun the final evidence,
    // and returned so a settlement can order them before admission evidence: a
    // failed-safe claim is only trusted when the persisted reaping agrees.
    return trackResult(
      Promise.resolve()
        .then(() => board.updateReaping(jobId, reaping))
        .catch((error) => {
          report("ERR_PI_REAPING_EVIDENCE", `Job Board reaping evidence failed: ${error.message}`)
        })
    )
  }

  // A late event addressed to another attempt/generation is evidence only; it
  // can never backfill execution, admission, or typed results.
  function isForeignAttemptEvent(event, job) {
    const boundAttempt = job.launch?.hostAttemptId
    const eventAttempt = event?.hostAttemptId
    return eventAttempt !== undefined && boundAttempt !== undefined && eventAttempt !== boundAttempt
  }

  // Admission evidence is derived from the runner's own classification; an
  // unproven or contradictory event records nothing.
  function settlementAdmissionRequest({ attemptId, event, job, keyed }) {
    if (attemptId === undefined) return undefined
    if (typeof board.recordLaunchAdmission !== "function") return undefined
    if (job.launch === undefined) return undefined
    if (!keyed && job.launch.admission === undefined) return undefined
    if (event.state !== "failed") return undefined
    const hash = job.launch.requestHash === undefined ? {} : { requestHash: job.launch.requestHash }
    if (
      event.failedSafe === true &&
      typeof core.isTrustedFailedSafeEvidence === "function" &&
      core.isTrustedFailedSafeEvidence(event.spawnEvidence)
    ) {
      return {
        admission: { state: "failed-safe", evidence: event.spawnEvidence, ...hash },
        failureCode: "ERR_PI_ADMISSION_FAILED_SAFE",
        failureLabel: "failed-safe",
      }
    }
    if (event.direct === "unknown" && job.launch.admission !== "unknown") {
      return {
        admission: {
          state: "unknown",
          nativeProcess: "unknown",
          handoff: { state: "unknown" },
          ...hash,
        },
        failureCode: "ERR_PI_ADMISSION_UNKNOWN",
        failureLabel: "unknown",
      }
    }
    return undefined
  }

  function recordSettlementAdmission({ jobId, attemptId, event, job, keyed }) {
    const request = settlementAdmissionRequest({ attemptId, event, job, keyed })
    if (request === undefined) return
    trackResult(
      board.recordLaunchAdmission({ jobId, attemptId, ...request.admission }).catch((error) => {
        report(
          request.failureCode,
          `Job Board ${request.failureLabel} admission failed: ${error.message}`
        )
      })
    )
  }

  function recordSettlementResult({ jobId, event, eventAttempt, boundAttempt, keyed }) {
    if (event.result === undefined) return
    if (typeof board.recordResult !== "function") return
    if (!resultWriter || storeDegraded()) return
    const typed = event.result
    // A keyed result must carry the runner's own attempt identity; a legacy
    // unkeyed launch may fall back to its single bound attempt.
    const resultAttempt = eventAttempt ?? (keyed ? undefined : boundAttempt)
    if (resultAttempt === undefined && keyed) return
    trackResult(
      board
        .recordResult(jobId, typed, {
          writer: resultWriter,
          ...(resultAttempt === undefined ? {} : { attemptId: resultAttempt }),
        })
        .then(async () => {
          // The Board reference is durable before its blobs are promoted, so a
          // crash leaves link_pending work for maintenance rather than an
          // unreadable artifact.
          await board.flush()
          const ids = (typed.artifacts ?? []).map((artifact) => artifact.id)
          if (ids.length > 0 && typeof artifacts?.markReferenced === "function") {
            await artifacts.markReferenced(ids)
          }
        })
        .catch((error) => {
          report("ERR_PI_TYPED_RESULT", `Job Board typed result failed: ${error.message}`)
        })
    )
  }

  async function settle(jobId, event) {
    if (closed) {
      await recordReaping(jobId, event?.reaping)
      return
    }
    const job = board.get(jobId)
    if (!job) return
    const boundAttempt = job.launch?.hostAttemptId
    const eventAttempt = event?.hostAttemptId
    if (isForeignAttemptEvent(event, job)) {
      await recordReaping(jobId, event.reaping)
      return
    }
    const attemptId = eventAttempt ?? boundAttempt
    const keyed = job.launch?.launchKey !== undefined
    const alreadyTerminal = TERMINAL.has(job.executionState)
    // The runner's terminal state is authoritative. A job merely sitting in
    // `cancelling` is not proof of cancellation: timeout, IPC, output and
    // artifact failures must stay failed.
    // Reaping evidence is durable before the terminal/admission records that a
    // failed-safe claim is validated against.
    await recordReaping(jobId, event.reaping)
    if (!alreadyTerminal) {
      await board.markTerminal(jobId, {
        state: event.state,
        ...(event.resultSummary === undefined ? {} : { resultSummary: event.resultSummary }),
        ...(event.error === undefined ? {} : { error: event.error }),
      })
      handles.delete(jobId)
    }

    recordSettlementAdmission({ jobId, attemptId, event, job, keyed })
    recordSettlementResult({ jobId, event, eventAttempt, boundAttempt, keyed })

    try {
      onTerminal?.(board.get(jobId))
    } catch (error) {
      report(
        "ERR_PI_TERMINAL_NOTIFICATION",
        `Job Board terminal notification failed: ${error.message}`
      )
    }
  }

  async function launch({ parentSessionId, description, prompt, cwd, model, thinking, onEvent }) {
    // A degraded Board keeps this launch inline-only: no shared artifact owner
    // and no durable typed result can be admitted.
    const durableNow = durable && !storeDegraded()
    // The first launch allocates the durable host attempt identity; the output
    // artifact import key is derived from it, so a finalization retry reuses the
    // same deterministic ArtifactRef.
    const hostAttemptId = idGenerator()
    const job = await board.registerLaunch({
      host: "pi",
      hostTaskId: hostAttemptId,
      parentSessionId,
      agent: "pi",
      description,
      launch: { schemaVersion: 1, hostAttemptId },
    })
    const owner = durableNow
      ? {
          kind: "job",
          host: "pi",
          profileId,
          parentSessionId,
          jobId: job.id,
        }
      : undefined
    const handle =
      runner.start({
        jobId: job.id,
        hostAttemptId,
        owner: artifacts === undefined || !durableNow ? undefined : owner,
        artifacts: artifacts === undefined || !durableNow ? undefined : artifacts,
        description,
        prompt,
        cwd,
        model,
        thinking,
        onEvent,
        onReaping: (reaping) => recordReaping(job.id, reaping),
        onExit: (event) => {
          // The runner never awaits its own settlement; track it so disposal
          // cannot outrun a terminal Board write. The promise is returned so a
          // test driver can await the exact settlement it just delivered.
          return trackResult(settle(job.id, event))
        },
      }) ?? {}
    const current = board.get(job.id)
    if (
      current &&
      (current.executionState === "running" || current.executionState === "cancelling")
    ) {
      handles.set(job.id, handle)
    } else {
      // A synchronous terminal outcome (for example a synchronous supervisor
      // start failure) must not leave a stale handle registered.
      handles.delete(job.id)
      handle?.dispose?.()
    }
    return job
  }

  /**
   * Keyed Pi launch: durable prepare, flush, and authorized readback happen
   * before the start gate, and the preallocated host attempt ID is the native
   * task ID from the first byte. The same launch key with the same canonical
   * request reuses the original job; a different request conflicts without
   * spawning. Cancel-before-start is settled by the Board gate and never
   * reaches the runner.
   */
  let unknownRequestFingerprint = 0

  function keyedRequestFingerprint(input) {
    if (typeof core.canonicalLaunchRequest !== "function") return undefined
    try {
      return core.canonicalLaunchRequest({
        host: "pi",
        profileId,
        parentSessionId: input.parentSessionId,
        agent: "pi",
        prompt: input.prompt,
        cwd: input.cwd,
        model: input.model,
        thinking: input.thinking,
        resultBinding: input.resultBinding,
        leaseAttempts: input.leaseAttempts,
        env: input.env,
        hostAttemptId: "pending-attempt",
      }).requestHash
    } catch {
      return undefined
    }
  }

  function launchKeyed(input = {}) {
    const { launchKey } = input
    if (typeof launchKey !== "string" || launchKey.length === 0) {
      return launchKeyedInner(input)
    }
    const fingerprint = keyedRequestFingerprint(input)
    const joinKey = JSON.stringify([
      "pi",
      profileId,
      input.parentSessionId ?? "",
      launchKey,
      fingerprint ?? `unfingerprinted-${++unknownRequestFingerprint}`,
    ])
    const existing = pendingKeyedCalls.get(joinKey)
    if (existing) return existing
    let resolve
    let reject
    const joined = new Promise((res, rej) => {
      resolve = res
      reject = rej
    })
    // A caller that never joins must not surface an unhandled rejection.
    joined.catch(() => {})
    pendingKeyedCalls.set(joinKey, joined)
    return launchKeyedInner(input)
      .then(
        (result) => {
          resolve(result)
          return result
        },
        (error) => {
          reject(error)
          throw error
        }
      )
      .finally(() => {
        if (pendingKeyedCalls.get(joinKey) === joined) pendingKeyedCalls.delete(joinKey)
      })
  }

  async function launchKeyedInner({
    parentSessionId,
    description,
    prompt,
    cwd,
    model,
    thinking,
    launchKey,
    resultBinding,
    leaseAttempts,
    env,
    previousJobId,
    binding,
    hostAttemptId,
    retryGrant,
    agent,
    onEvent,
  } = {}) {
    if (closed) {
      return { action: "interrupted", replay: "never", reason: "the Pi session is closing" }
    }
    const durableNow = durable && !storeDegraded()
    if (!durableNow) {
      return {
        action: "unsupported",
        replay: "never",
        reason: "keyed launch requires the durable profile Board owner",
      }
    }
    if (typeof launchKey !== "string" || launchKey.length === 0) {
      return { action: "unsupported", replay: "never", reason: "launchKey is required" }
    }

    let preparedLaunch
    try {
      preparedLaunch = await board.prepareLaunch({
        host: "pi",
        profileId,
        parentSessionId,
        agent: agent ?? "pi",
        description,
        launchKey,
        binding: binding ?? "preallocated",
        prompt,
        cwd,
        model,
        thinking,
        ...(resultBinding === undefined ? {} : { resultBinding }),
        ...(leaseAttempts === undefined ? {} : { leaseAttempts }),
        ...(env === undefined ? {} : { env }),
        ...(previousJobId === undefined ? {} : { previousJobId }),
        ...(hostAttemptId === undefined ? {} : { hostAttemptId, hostTaskId: hostAttemptId }),
        ...(retryGrant === undefined ? {} : { retryGrant }),
      })
    } catch (error) {
      if (error?.code === "LAUNCH_UNSUPPORTED") {
        return {
          action: "unsupported",
          replay: "never",
          reason:
            typeof core?.sanitizePublicText === "function"
              ? core.sanitizePublicText(error.message)
              : "the launch is unsupported on this host",
        }
      }
      throw error
    }
    if (preparedLaunch.action !== "start") {
      const attemptId = preparedLaunch.attemptId
      const inFlight = attemptId === undefined ? undefined : keyedStarts.get(attemptId)
      if (
        inFlight &&
        (preparedLaunch.effects === "pending" ||
          (preparedLaunch.action === "reuse" && preparedLaunch.admission === "prepared"))
      ) {
        return await inFlight
      }
      return preparedLaunch
    }

    const jobId = preparedLaunch.job.id
    const attemptId = preparedLaunch.attemptId
    const requestHash = preparedLaunch.requestHash
    const startPromise = (async () => {
      if (closed) {
        await board.disposeLaunch(jobId, attemptId, { requestHash })
        return {
          action: "interrupted",
          job: board.get(jobId),
          attemptId,
          replay: "never",
        }
      }
      const gate = await board.enterLaunchGate(jobId, attemptId, { requestHash })
      if (gate.action !== "start") {
        return {
          ...preparedLaunch,
          action: gate.action,
          job: board.get(jobId),
          replay: "never",
        }
      }

      const owner =
        artifacts === undefined
          ? undefined
          : { kind: "job", host: "pi", profileId, parentSessionId, jobId }
      let handle
      let terminalEvent
      let admission
      let admissionError
      let launchFinished
      const launchDone = new Promise((resolve) => {
        launchFinished = resolve
      })
      inflightLaunches.set(jobId, launchDone)

      try {
        try {
          handle =
            runner.start({
              jobId,
              hostAttemptId: attemptId,
              owner: artifacts === undefined ? undefined : owner,
              artifacts,
              description,
              prompt,
              cwd,
              model,
              thinking,
              onEvent,
              onReaping: (reaping) => recordReaping(jobId, reaping),
              onExit: (event) => {
                terminalEvent = event
                return trackResult(settle(jobId, event))
              },
            }) ?? {}
        } catch (error) {
          // A synchronous start exception is post-gate ambiguity: never claim
          // not_created, and record unknown before surfacing the failure.
          try {
            await board.recordLaunchAdmission({
              jobId,
              attemptId,
              state: "unknown",
              nativeProcess: "unknown",
              handoff: { state: "unknown" },
              requestHash,
            })
          } catch (admissionFailure) {
            admissionError = admissionFailure
          }
          throw error
        }

        const currentGate = board.getLaunchGate(jobId)
        const intent = currentGate?.disposeIntent
          ? { state: "pending", intent: "dispose" }
          : currentGate?.cancelIntent
            ? { state: "pending", intent: "cancel" }
            : { state: "sent" }
        const currentAdmission = board.get(jobId)?.launch?.admission
        if (currentAdmission === "failed-safe" || currentAdmission === "unknown") {
          // An asynchronous terminal event won the admission race; its evidence
          // is authoritative and admitted may not overwrite it.
          admission = { interruptRequired: false }
        } else if (
          terminalEvent?.failedSafe === true &&
          terminalEvent.direct === "not_created" &&
          typeof core.isTrustedFailedSafeEvidence === "function" &&
          core.isTrustedFailedSafeEvidence(terminalEvent.spawnEvidence)
        ) {
          admission = await board.recordLaunchAdmission({
            jobId,
            attemptId,
            state: "failed-safe",
            evidence: terminalEvent.spawnEvidence,
            requestHash,
          })
        } else if (
          terminalEvent !== undefined &&
          terminalEvent.state === "failed" &&
          terminalEvent.direct === "unknown"
        ) {
          admission = await board.recordLaunchAdmission({
            jobId,
            attemptId,
            state: "unknown",
            nativeProcess: "unknown",
            handoff: { state: "unknown" },
            requestHash,
          })
        } else {
          admission = await board.recordLaunchAdmission({
            jobId,
            attemptId,
            state: "admitted",
            hostTaskId: attemptId,
            handoff: intent,
            requestHash,
          })
        }
      } catch (error) {
        admissionError ??= error
      } finally {
        const currentGate = board.getLaunchGate(jobId)
        const intent = currentGate?.disposeIntent
          ? "dispose"
          : currentGate?.cancelIntent
            ? "cancel"
            : undefined
        if (intent !== undefined && !interruptedAttempts.has(attemptId)) {
          interruptedAttempts.add(attemptId)
          // The native handle is retained first, and the interrupt is sent even
          // when the admission write above failed.
          const cancelled = await boundedHandoff(() => handle?.cancel?.())
          const delivered = !cancelled.timedOut && cancelled.value?.status === "accepted"
          const handoffState = delivered ? "sent" : "unknown"
          try {
            await boundedHandoff(
              board.markLaunchHandoff({
                jobId,
                attemptId,
                state: handoffState,
                requestHash,
              })
            )
          } catch {
            // A degraded Board keeps the last durable handoff state.
          }
          if (intent === "dispose" && !admissionError) {
            // Disposal after the gate settles only after a real late handle was
            // interrupted; the bound covers the handoff when no handle arrives.
            const current = board.get(jobId)
            if (
              current &&
              (current.executionState === "running" || current.executionState === "cancelling")
            ) {
              const handoff = current.launch?.handoff
              const deliveryProven =
                delivered || (handoff?.state === "sent" && handoff.intent !== undefined)
              if (!deliveryProven) {
                // `nativeProcess: unknown` is durable launch evidence, so it is
                // recorded through the Board instead of a local mirror edit.
                await boundedHandoff(
                  board.recordLaunchAdmission({
                    jobId,
                    attemptId,
                    state: "unknown",
                    nativeProcess: "unknown",
                    handoff: { state: "unknown", intent },
                    requestHash,
                  })
                )
                const reaping = await boundedHandoff(() =>
                  board.updateReaping(jobId, {
                    schemaVersion: 1,
                    direct: "unknown",
                    descendants: "unknown",
                    failedSafe: false,
                  })
                )
                if (reaping.error) {
                  report(
                    "ERR_PI_DISPOSAL_REAPING",
                    `Job Board disposal reaping evidence failed: ${reaping.error.message}`
                  )
                }
              }
              await board.markTerminal(jobId, {
                state: "interrupted",
                error: deliveryProven
                  ? {
                      code: "LAUNCH_DISPOSED",
                      message: "The host disposed while the native attempt was being admitted",
                    }
                  : {
                      code: "LAUNCH_DISPOSAL_UNKNOWN",
                      message:
                        "The host disposed before the native attempt handoff could be proven; reaping remains unknown",
                    },
              })
              const settlement = await boundedHandoff(
                Promise.resolve()
                  .then(() => board.flush())
                  .then(() => board.readbackLaunch({ jobId, attemptId, requestHash }))
              )
              if (settlement.error) {
                report(
                  "ERR_PI_DISPOSAL_SETTLEMENT",
                  `Job Board disposal settlement failed: ${settlement.error.message}`
                )
              }
            }
          }
        }
        launchFinished()
        if (inflightLaunches.get(jobId) === launchDone) inflightLaunches.delete(jobId)
      }
      if (admissionError) throw admissionError

      const current = board.get(jobId)
      if (
        current &&
        (current.executionState === "running" || current.executionState === "cancelling")
      ) {
        handles.set(jobId, handle)
      } else {
        handles.delete(jobId)
        handle?.dispose?.()
      }
      return {
        action: "start",
        job: current,
        attemptId,
        replay: "never",
        interruptRequired: admission?.interruptRequired === true,
      }
    })()

    keyedStarts.set(attemptId, startPromise)
    try {
      return await startPromise
    } finally {
      if (keyedStarts.get(attemptId) === startPromise) keyedStarts.delete(attemptId)
    }
  }

  async function cancel(idOrAlias) {
    const before = board.get(idOrAlias)
    if (!before) return before
    const handle = handles.get(before.id)
    // A host that cannot prove a safe process capability never signals and never
    // enters `cancelling`; the job stays running.
    if (before.executionState === "running" && handle?.cancellationSupported === false) {
      return before
    }
    const gate = board.getLaunchGate?.(before.id)
    if (gate && before.launch?.launchKey !== undefined) {
      // The Core call registers safety intent synchronously before any await;
      // the native interrupt must not wait for its durable settlement.
      return (async () => {
        const durability = board.requestLaunchCancellation(before.id, gate.attemptId, {
          requestHash: before.launch.requestHash,
        })
        durability.catch(() => {})
        const currentHandle = handles.get(before.id)
        if (currentHandle && !interruptedAttempts.has(gate.attemptId)) {
          interruptedAttempts.add(gate.attemptId)
          const cancelled = await boundedHandoff(() => currentHandle.cancel?.())
          const delivered = !cancelled.timedOut && cancelled.value?.status === "accepted"
          try {
            await boundedHandoff(
              board.markLaunchHandoff({
                jobId: before.id,
                attemptId: gate.attemptId,
                state: delivered ? "sent" : "unknown",
                requestHash: before.launch.requestHash,
              })
            )
          } catch {
            // The durable handoff keeps its previous bounded state.
          }
        }
        const settled = await boundedHandoff(durability)
        if (settled.error) throw settled.error
        if (settled.timedOut) {
          const error = new Error("keyed cancellation durability timed out")
          error.code = "LAUNCH_SETTLEMENT_TIMEOUT"
          throw error
        }
        return board.get(before.id)
      })()
    }
    const wasRunning = before.executionState === "running"
    const job = await board.requestCancellation(idOrAlias)
    if (!job) return job
    if (wasRunning && job.executionState === "cancelling") {
      handle?.cancel?.()
    }
    return board.get(job.id)
  }

  async function markInjected(ids) {
    await board.markInjected(ids)
  }

  function invocationForParent(parentSessionId) {
    if (!parentSessionId || !board.profileId) return undefined
    return core.createInvocationContext({
      principal: {
        host: "pi",
        profileId: board.profileId,
        sessionId: parentSessionId,
        kind: "local",
      },
      scope: { host: "pi", profileId: board.profileId, parentSessionId },
    })
  }

  function publicJob(parentSessionId, job) {
    const invocation = invocationForParent(parentSessionId)
    if (!invocation) return undefined
    const project = typeof core?.view === "function" ? core.view : core?.toPublicJobDto
    if (typeof project !== "function") return undefined
    try {
      return project(job, invocation, { now: board.now() })
    } catch {
      return undefined
    }
  }

  /**
   * One complete provider-visible block for active work and newly terminal
   * outcomes. Only `pending` outcomes are delivered; the caller marks their IDs
   * injected right after the returned block is placed in the request. Pi has no
   * acknowledgement boundary, so injected outcomes are never re-delivered or
   * promoted to `acknowledged`.
   */
  async function contextBlock(parentSessionId) {
    // The mirror is refreshed before every provider read so a job settled by
    // another Pi process (or a notification still in flight) is never presented
    // one request late.
    await board.refresh?.()
    const jobs = board
      .list({ parentSessionId })
      .map((job) => publicJob(parentSessionId, job))
      .filter(Boolean)
    const active = jobs.filter(
      (job) => job.executionState === "running" || job.executionState === "cancelling"
    )
    const pending = jobs.filter(
      (job) => TERMINAL.has(job.executionState) && job.notificationState === "pending"
    )
    if (active.length === 0 && pending.length === 0) return { text: "", pendingIds: [] }

    const lines = [
      core.JOB_BOARD_HEADING,
      core.JOB_BOARD_SENTINEL,
      "For a join, call `wait_for_jobs`. In TUI you may end the turn and let wake-on-idle deliver completion; otherwise call `wait_for_jobs` before ending the turn. Never poll running jobs with `sleep`. Result bodies arrive in this Board note.",
      "",
    ]

    if (active.length > 0) {
      lines.push("#### Running")
      for (const job of active) {
        lines.push(`- ${job.alias} / ${job.id} / ${job.agent} / ${job.executionState}`)
        lines.push(`  Objective: ${job.description}`)
      }
      lines.push("")
    }

    if (pending.length > 0) {
      lines.push(core.JOB_BOARD_PENDING_HEADING)
      for (const job of pending) {
        lines.push(`- ${job.alias} / ${job.id} / ${job.agent} / ${job.executionState}`)
        lines.push(`  Objective: ${job.description}`)
        if (job.resultPreview.length > 0) {
          lines.push(`  Result: ${job.resultPreview.slice(0, 2000)}`)
        }
        if (job.error !== undefined) lines.push(`  Error: ${job.error.message ?? ""}`)
      }
      lines.push(
        "",
        "These outcomes were delivered once. Pi has no acknowledgement boundary: use `parallel_status` before relying on a result."
      )
    }

    return { text: lines.join("\n"), pendingIds: pending.map((job) => job.id) }
  }

  /**
   * Complete human-readable read for `/ps` and the model. `buildPsText` is the
   * canonical tabular view; pending and injected outcomes add their result or
   * error so a reader never has to guess why a job ended.
   */
  async function snapshotText(parentSessionId) {
    await board.refresh?.()
    const invocation = invocationForParent(parentSessionId)
    if (!invocation) return "No background tasks."
    const lines = [core.buildPsText(board, invocation, { now: board.now() })]
    const details = board
      .list({ parentSessionId })
      .map((job) => publicJob(parentSessionId, job))
      .filter(Boolean)
      .filter(
        (job) =>
          TERMINAL.has(job.executionState) &&
          (job.notificationState === "pending" || job.notificationState === "injected")
      )

    if (details.length > 0) {
      lines.push("", "Outcomes")
      for (const job of details) {
        lines.push(`- ${job.alias} / ${job.id} / ${job.executionState} / ${job.notificationState}`)
        if (job.resultPreview.length > 0) {
          lines.push(`  Result: ${job.resultPreview.slice(0, 500)}`)
        }
        if (job.error !== undefined) lines.push(`  Error: ${job.error.message ?? ""}`)
      }
    }

    return lines.join("\n")
  }

  /**
   * A job belongs to this adapter only when this process holds its native
   * handle, is inside its keyed start, or owns its launch gate. The Board is
   * shared with every other Pi process on this profile, so disposal must never
   * settle another host's child.
   */
  function ownedJob(job) {
    if (handles.has(job.id) || inflightLaunches.has(job.id)) return true
    const gate = board.getLaunchGate?.(job.id)
    return gate !== undefined && keyedStarts.has(gate.attemptId)
  }

  function dispose() {
    disposed ??= (async () => {
      closed = true
      const settlements = []
      // Delivery proof from this disposal's native interrupt attempt. A bounded
      // handoff write can time out before the durable/mirrored handoff state
      // reflects the failed interrupt; without this local evidence the second
      // loop would still read the earlier "sent" state and fabricate a proven
      // delivery (`LAUNCH_DISPOSED`) for a cancel that threw or timed out.
      const handoffDelivered = new Map()
      for (const job of board.list()) {
        if (job.executionState !== "running" && job.executionState !== "cancelling") continue
        if (!ownedJob(job)) continue
        const gate = board.getLaunchGate?.(job.id)
        const keyed = job.launch?.launchKey !== undefined
        const handle = handles.get(job.id)
        if (gate) {
          settlements.push(
            board
              .disposeLaunch(job.id, gate.attemptId, {
                ...(keyed ? { requestHash: job.launch.requestHash } : {}),
              })
              .catch((error) => {
                report(
                  "ERR_PI_DISPOSAL_INTENT",
                  `Job Board disposal intent failed: ${error.message}`
                )
              })
          )
          if (gate.state !== "prepared" && handle && !interruptedAttempts.has(gate.attemptId)) {
            interruptedAttempts.add(gate.attemptId)
            const cancelled = await boundedHandoff(() => handle.cancel?.())
            const delivered = !cancelled.timedOut && cancelled.value?.status === "accepted"
            if (keyed) {
              handoffDelivered.set(job.id, delivered)
              try {
                await boundedHandoff(
                  board.markLaunchHandoff({
                    jobId: job.id,
                    attemptId: gate.attemptId,
                    state: delivered ? "sent" : "unknown",
                    requestHash: job.launch.requestHash,
                  })
                )
              } catch {
                // Keep the last durable bounded handoff state.
              }
            }
          } else if (gate.state !== "prepared") {
            // The native handle may still be inside launchKeyed(); its finally
            // observes the shared disposal intent and interrupts it once.
          }
        } else {
          handle?.cancel?.()
          settlements.push(
            Promise.resolve(
              board.markTerminal(job.id, { state: "interrupted", error: restartError() })
            )
          )
        }
      }

      // Bound the handoff wait: a late handle gets the disposal intent and the
      // launcher settles once it observes it.
      const inflight = [...inflightLaunches.values()]
      if (inflight.length > 0) {
        await boundedHandoff(Promise.allSettled(inflight))
      }

      for (const job of board.list()) {
        if (job.executionState !== "running" && job.executionState !== "cancelling") continue
        if (!ownedJob(job)) continue
        let deliveryProven = true
        if (job.launch?.launchKey !== undefined) {
          const disposalDelivery = handoffDelivered.get(job.id)
          deliveryProven =
            disposalDelivery === undefined
              ? job.launch.handoff?.state === "sent"
              : disposalDelivery === true
          if (!deliveryProven) {
            const gate = board.getLaunchGate?.(job.id)
            if (gate) {
              // Handoff evidence is durable state, so the unknown state is
              // written through the Board rather than mutated on this mirror.
              await boundedHandoff(
                board.markLaunchHandoff({
                  jobId: job.id,
                  attemptId: gate.attemptId,
                  state: "unknown",
                  requestHash: job.launch.requestHash,
                })
              )
            }
          }
        }
        settlements.push(
          Promise.resolve(
            board.markTerminal(job.id, {
              state: "interrupted",
              error:
                job.launch?.launchKey === undefined
                  ? restartError()
                  : deliveryProven
                    ? {
                        code: "LAUNCH_DISPOSED",
                        message:
                          "The host disposed while the native attempt was active; its interrupt delivery was proven",
                      }
                    : {
                        code: "LAUNCH_DISPOSAL_UNKNOWN",
                        message:
                          "The host disposed before the native attempt handoff could be proven; reaping remains unknown",
                      },
            })
          )
        )
      }
      await boundedHandoff(Promise.allSettled(settlements))
      handles.clear()
      await Promise.allSettled([...pendingResults])

      let failure
      const flushed = await boundedHandoff(board.flush())
      if (flushed.error) failure = flushed.error
      if (flushed.timedOut) failure = new Error("Job Board flush timed out during disposal")
      const closedBoard = await boundedHandoff(board.close())
      if (closedBoard.error) failure ??= closedBoard.error
      if (closedBoard.timedOut) {
        failure ??= new Error("Job Board close timed out during disposal")
      }
      try {
        await artifacts?.close()
      } catch (error) {
        failure ??= error
      }
      try {
        await client?.dispose?.()
      } catch (error) {
        failure ??= error
      }
      if (failure) throw failure
    })()
    return disposed
  }

  return {
    board,
    client,
    get capabilities() {
      return readCapabilities()
    },
    launch,
    launchKeyed,
    cancel,
    markInjected,
    snapshotText,
    contextBlock,
    dispose,
    /** Acquire the single durable research writer lease for this profile. */
    async acquireResearchWriter() {
      if (client === undefined || durable !== true) return undefined
      return client.acquireResearchWriter()
    },
    persistence: durable ? "durable" : "isolated",
    owner: client === undefined ? null : { pid: client.servicePid, kind: "board-service" },
    lockError,
    lockPath,
    profileId,
    artifacts,
    durable,
  }
}
