import { randomUUID } from "node:crypto"

import { upgradeJobSnapshot, validateJobSnapshot, validateReaping } from "../storage/schema.js"
import { registerJobBoard } from "../job-board-brand.js"
import { createProfileMutationQueue } from "../serial-queue.js"
import { assertTrustedResultWriter } from "../authorization.js"
import { isJobBoardPersistenceDegraded } from "../capabilities.js"
import { buildCheckpoint } from "./checkpoint.js"
import { fingerprintCurrentOutcome } from "./current-outcome.js"
import {
  buildSemanticPayload,
  canonicalJson,
  normalizeEventError,
  renderEventSegment,
} from "./event-payload.js"
import {
  buildJobResult,
  isFutureJobResult,
  projectLegacyResult,
  resultArtifacts,
} from "./result.js"
import {
  assertAuthoritativeTerminalRetryGrant,
  canonicalLaunchRequest,
  classifyLaunchRetry,
  isLaunchAdmission,
  isLaunchHash,
  isTrustedFailedSafeEvidence,
  LAUNCH_ERROR_CODES,
  LAUNCH_KEY_TTL_MS,
  LaunchError,
  launchKeyNamespace,
  parseLaunchGeneration,
} from "./launch.js"
import {
  assertTerminalState,
  createJobRecord,
  createParentProtocolRecord,
  isTerminalState,
} from "./records.js"

function normalizeClock(clock) {
  if (clock === undefined) return Date.now
  if (typeof clock === "function") return clock
  if (typeof clock?.now === "function") return () => clock.now()
  throw new TypeError("clock must be a function or an object with now()")
}

function hostTaskKey(host, hostTaskId) {
  return JSON.stringify([host, hostTaskId])
}

const REAPING_DIRECT_RANK = { unknown: 1, not_created: 2, exited: 3 }
const REAPING_STREAM_RANK = { unknown: 1, timeout: 2, clean: 3 }
const REAPING_SUPERVISOR_RANK = { unknown: 1, clean: 2, failed: 3 }

function strongerValue(existingValue, incomingValue, rank) {
  if (incomingValue === undefined) return existingValue
  if (existingValue === undefined) return incomingValue
  return (rank[incomingValue] ?? 0) >= (rank[existingValue] ?? 0) ? incomingValue : existingValue
}

function mergeReapingTransport(merged, existing, incoming) {
  merged.direct = strongerValue(existing.direct, incoming.direct, REAPING_DIRECT_RANK)
  for (const stream of ["stdout", "stderr"]) {
    merged[stream] = strongerValue(existing[stream], incoming[stream], REAPING_STREAM_RANK)
  }
}

function mergeReapingSafety(merged, existing, incoming) {
  if (existing.parserEnded === true || incoming.parserEnded === true) merged.parserEnded = true
  else if (existing.parserEnded !== undefined || incoming.parserEnded !== undefined) {
    merged.parserEnded = false
  }

  // Safety is conservative: any explicit false (e.g. an artifact failure) wins,
  // and once false a later snapshot cannot re-assert safety.
  if (existing.failedSafe === false || incoming.failedSafe === false) merged.failedSafe = false
  else if (existing.failedSafe === true || incoming.failedSafe === true) merged.failedSafe = true
}

function mergeReapingArtifacts(existing, incoming) {
  const artifacts = { ...(existing.artifacts ?? {}) }
  for (const stream of ["stdout", "stderr"]) {
    if (artifacts[stream] === undefined && incoming.artifacts?.[stream] !== undefined) {
      artifacts[stream] = incoming.artifacts[stream]
    }
  }
  return Object.keys(artifacts).length > 0 ? artifacts : undefined
}

function mergeReapingSupervisor(existing, incoming) {
  const supervisor = { ...(existing.supervisor ?? {}), ...(incoming.supervisor ?? {}) }
  // `ipc` is optional evidence. Writing an unproven `undefined` would make the
  // merged record non-JSON-safe and abort the whole commit, so an absent value
  // simply stays absent.
  const supervisorIpc = strongerValue(
    existing.supervisor?.ipc,
    incoming.supervisor?.ipc,
    REAPING_SUPERVISOR_RANK
  )
  if (supervisorIpc !== undefined) supervisor.ipc = supervisorIpc
  if (existing.supervisor?.exit !== undefined) supervisor.exit = existing.supervisor.exit
  if (existing.supervisor?.deadman !== undefined) supervisor.deadman = existing.supervisor.deadman
  if (existing.supervisor?.error !== undefined) supervisor.error = existing.supervisor.error
  return Object.keys(supervisor).length > 0 ? supervisor : undefined
}

function mergeReapingLists(merged, existing, incoming) {
  const problems = [...new Set([...(existing.problems ?? []), ...(incoming.problems ?? [])])]
  if (problems.length > 0) merged.problems = problems
  const evidence = [...new Set([...(existing.evidence ?? []), ...(incoming.evidence ?? [])])]
  if (evidence.length > 0) merged.evidence = evidence
  if (existing.lateBytes !== undefined || incoming.lateBytes !== undefined) {
    merged.lateBytes = Math.max(existing.lateBytes ?? 0, incoming.lateBytes ?? 0)
  }
}

const REAPING_UNPROVEN_KEYS = [
  "direct",
  "stdout",
  "stderr",
  "parserEnded",
  "descendants",
  "failedSafe",
  "artifacts",
  "supervisor",
  "problems",
  "evidence",
  "lateBytes",
]

/**
 * Merge reaping evidence monotonically. Clean/EOF evidence can never be replaced
 * by unknown or timeout, parser completion is one-way, artifact IDs, problems,
 * counters and supervisor observations accumulate, and adverse `failedSafe` or
 * supervisor-IPC evidence is never forgotten. Execution/notification are not
 * part of this object.
 */
function mergeReaping(existing, incoming) {
  validateReaping(incoming, "reaping")
  if (existing === undefined) return structuredClone(incoming)
  validateReaping(existing, "reaping")

  const merged = { ...structuredClone(existing), ...structuredClone(incoming), schemaVersion: 1 }
  mergeReapingTransport(merged, existing, incoming)
  mergeReapingSafety(merged, existing, incoming)

  const artifacts = mergeReapingArtifacts(existing, incoming)
  if (artifacts !== undefined) merged.artifacts = artifacts
  const supervisor = mergeReapingSupervisor(existing, incoming)
  if (supervisor !== undefined) merged.supervisor = supervisor
  mergeReapingLists(merged, existing, incoming)

  // An unproven field is deleted rather than stored as an explicit `undefined`.
  for (const key of REAPING_UNPROVEN_KEYS) {
    if (merged[key] === undefined) delete merged[key]
  }
  return merged
}

// A retry scope is the exact host/profile/parent triple the launch key was
// allocated in; a first generation is searched inside that same scope.
function retryScopeMatches(record, launch, profileId) {
  return (
    record.host === launch.host &&
    (record.profileId ?? null) === (profileId ?? null) &&
    record.parentSessionId === launch.parentSessionId
  )
}

function retryDetails(launch) {
  return { launchKey: launch.launchKey, previousJobId: launch.previousJobId }
}

// Generations are ordered per dispatch prefix. A higher generation without an
// explicit predecessor is only valid when no earlier generation exists.
function assertNoEarlierLaunchGeneration({ launch, current, profileId, jobs, tombstones }) {
  const earlier = jobs.find((job) => {
    if (!retryScopeMatches(job, launch, profileId) || job.launch?.launchKey === undefined) {
      return false
    }
    const info = parseLaunchGeneration(job.launch.launchKey)
    return info?.prefix === current.prefix && info.generation < current.generation
  })
  const earlierTombstone = tombstones.find((entry) => {
    if (
      entry.launch === undefined ||
      entry.host !== launch.host ||
      (entry.profileId ?? null) !== (profileId ?? null) ||
      entry.parentSessionId !== launch.parentSessionId
    ) {
      return false
    }
    const info = parseLaunchGeneration(entry.launch.key)
    return info?.prefix === current.prefix && info.generation < current.generation
  })
  if (earlier || earlierTombstone) {
    throw new LaunchError(
      LAUNCH_ERROR_CODES.RETRY_LINKAGE,
      "A higher launch generation requires previousJobId retry linkage",
      {
        launchKey: launch.launchKey,
        previousJobId: earlier?.id ?? earlierTombstone.jobId,
      }
    )
  }
}

function assertRetryGeneration({ launch, current, previousKey, previousAttempt, hostAttemptId }) {
  const previousGeneration = parseLaunchGeneration(previousKey)
  if (!current || !previousGeneration || previousGeneration.prefix !== current.prefix) {
    throw new LaunchError(
      LAUNCH_ERROR_CODES.RETRY_LINKAGE,
      "A retry must advance a generation of the same dispatch launch key",
      retryDetails(launch)
    )
  }
  if (current.generation <= previousGeneration.generation) {
    throw new LaunchError(
      LAUNCH_ERROR_CODES.RETRY_LINKAGE,
      "A retry must use a greater launch generation than its predecessor",
      retryDetails(launch)
    )
  }
  if (previousAttempt === hostAttemptId) {
    throw new LaunchError(
      LAUNCH_ERROR_CODES.RETRY_LINKAGE,
      "A retry must use a fresh host attempt identity",
      retryDetails(launch)
    )
  }
}

function assertRetryPredecessorScope(launch, profileId, predecessor, tombstone) {
  const predecessorScope = predecessor
    ? {
        host: predecessor.host,
        profileId: predecessor.profileId,
        parentSessionId: predecessor.parentSessionId,
      }
    : tombstone
      ? {
          host: tombstone.host,
          profileId: tombstone.profileId,
          parentSessionId: tombstone.parentSessionId,
        }
      : undefined
  if (
    !predecessorScope ||
    predecessorScope.host !== launch.host ||
    (predecessorScope.profileId ?? null) !== (profileId ?? null) ||
    predecessorScope.parentSessionId !== launch.parentSessionId
  ) {
    throw new LaunchError(
      LAUNCH_ERROR_CODES.RETRY_LINKAGE,
      "A retry must keep its predecessor's host, profile, and parent session",
      retryDetails(launch)
    )
  }
}

function assertAuthoritativeTerminalPredecessor(launch, predecessor) {
  assertAuthoritativeTerminalRetryGrant(launch.retryGrant, {
    launchKey: launch.launchKey,
    previousJobId: launch.previousJobId,
  })
  if (predecessor === undefined || !isTerminalState(predecessor.executionState)) {
    throw new LaunchError(
      LAUNCH_ERROR_CODES.RETRY_LINKAGE,
      "An authoritative terminal retry requires a terminal predecessor",
      retryDetails(launch)
    )
  }
}

function assertFailedSafePredecessor({ launch, predecessor, admission, nativeProcess }) {
  if (admission !== "failed-safe" || nativeProcess !== "not_created") {
    throw new LaunchError(
      LAUNCH_ERROR_CODES.RETRY_LINKAGE,
      "A retry requires a proven failed-safe not_created predecessor",
      { ...retryDetails(launch), admission: admission ?? null }
    )
  }
  if (predecessor && !isTerminalState(predecessor.executionState)) {
    throw new LaunchError(
      LAUNCH_ERROR_CODES.RETRY_LINKAGE,
      "A retry predecessor must be terminal",
      retryDetails(launch)
    )
  }
}

function recoveryError(kind, reason) {
  return {
    code: kind === "missing" ? "HOST_MISSING" : "HOST_UNREADABLE",
    message: typeof reason === "string" ? reason : JSON.stringify(reason),
  }
}

function candidateProtocolError(message) {
  const error = new Error(message)
  error.code = "ERR_CANDIDATE_PROTOCOL_REQUIRED"
  return error
}

function durableStoreError() {
  const error = new Error("Candidate operations require a store with save() and flush()")
  error.code = "ERR_DURABLE_STORE_REQUIRED"
  return error
}

function prunedIdentityError(identity) {
  const error = new Error(`Pruned job identity cannot be reused: ${identity}`)
  error.code = "ERR_PRUNED_JOB_IDENTITY"
  return error
}

function assertNotPruned(tombstones, { jobId, alias, host, hostTaskId }) {
  if (
    host !== undefined &&
    tombstones.some((tombstone) => tombstone.host === host && tombstone.hostTaskId === hostTaskId)
  ) {
    throw prunedIdentityError(hostTaskId)
  }
  for (const identity of [jobId, alias]) {
    if (
      identity !== undefined &&
      tombstones.some((tombstone) => tombstone.jobId === identity || tombstone.alias === identity)
    ) {
      throw prunedIdentityError(identity)
    }
  }
}

function createRetentionTombstone(job, prunedAt) {
  const artifactIds = resultArtifacts(job).map((artifact) => artifact.id)
  return {
    jobId: job.id,
    alias: job.alias,
    host: job.host,
    hostTaskId: job.hostTaskId,
    parentSessionId: job.parentSessionId,
    ...(job.profileId === undefined ? {} : { profileId: job.profileId }),
    terminalSemanticRevision: job.semanticRevision,
    ...(job.outcomeRevision === undefined
      ? {}
      : { outcomeEventId: `${job.id}:${job.outcomeRevision}` }),
    ...(artifactIds.length === 0 ? {} : { artifactIds }),
    ...(job.launch?.launchKey === undefined || job.launch.requestHash === undefined
      ? {}
      : {
          launch: {
            key: job.launch.launchKey,
            requestHash: job.launch.requestHash,
            attemptId: job.launch.hostAttemptId,
            expiresAt: job.launch.expiresAt ?? prunedAt,
            ...(job.launch.admission !== "failed-safe"
              ? {}
              : {
                  admission: "failed-safe",
                  ...(job.launch.nativeProcess === undefined
                    ? {}
                    : { nativeProcess: job.launch.nativeProcess }),
                }),
          },
        }),
    prunedAt,
  }
}

function launchAttemptKey(host, attemptId) {
  return JSON.stringify([host, attemptId])
}

function canonicalizeLaunchAttempt(launch, { hostAttemptId, profileId }) {
  const canonical = canonicalLaunchRequest({ ...launch, hostAttemptId, profileId })
  if (
    launch.requestHash !== undefined &&
    (!isLaunchHash(launch.requestHash) || launch.requestHash !== canonical.requestHash)
  ) {
    throw new LaunchError(
      LAUNCH_ERROR_CODES.KEY_CONFLICT,
      "The supplied requestHash does not match the canonical launch request",
      { launchKey: launch.launchKey }
    )
  }
  return canonical
}

const LAUNCH_ADMISSION_TRANSITIONS = Object.freeze({
  prepared: new Set(["prepared", "starting", "admitted", "unknown", "failed-safe"]),
  starting: new Set(["starting", "admitted", "unknown", "failed-safe"]),
  admitted: new Set(["admitted", "unknown", "failed-safe"]),
  unknown: new Set(["unknown", "admitted", "failed-safe"]),
  "failed-safe": new Set(["failed-safe"]),
})

function assertAdmissionTransition(current, next, jobId) {
  const allowed = LAUNCH_ADMISSION_TRANSITIONS[current]
  if (!allowed || !allowed.has(next)) {
    throw new LaunchError(
      LAUNCH_ERROR_CODES.ILLEGAL_TRANSITION,
      `Launch admission cannot move from ${current} to ${next}`,
      { jobId, from: current, to: next }
    )
  }
}

function launchTombstoneKey(job) {
  return launchKeyNamespace({
    host: job.host,
    profileId: job.profileId,
    parentSessionId: job.parentSessionId,
    launchKey: job.launch?.launchKey,
  })
}

function mergeLaunchHandoff(existing, incoming) {
  if (incoming === undefined) return existing
  if (existing?.state === "sent" && existing.intent === undefined && incoming.state === "unknown") {
    return { ...incoming }
  }
  if (existing?.state === "sent") {
    // The same attempt is interrupted at most once. A repeated identical intent
    // (and a later disposal after that interrupt) must never erase proven
    // delivery. Only the first real intent after a no-op `sent` marker starts a
    // new pending delivery generation.
    if (
      incoming.state === "pending" &&
      incoming.intent !== undefined &&
      existing.intent === undefined
    ) {
      return { ...incoming }
    }
    return { ...existing }
  }
  if (incoming.intent !== undefined && incoming.state === "pending") {
    return { ...incoming }
  }
  return { ...incoming }
}

function terminalGateAction(job) {
  if (job.executionState === "cancelled") return "cancelled"
  if (job.executionState === "cancelling") return "cancelled"
  if (job.executionState === "interrupted") return "interrupted"
  return "reuse"
}

function resultConflictError(message) {
  const error = new Error(message)
  error.code = "ERR_RESULT_CONFLICT"
  return error
}

/**
 * A trusted writer retry may only fill fields the Board is missing. Any two
 * present values that disagree are a conflict rather than an overwrite.
 */
function mergeJobResults(existing, incoming) {
  const merged = { ...existing }
  let changed = false
  for (const field of ["summary", "tasks", "artifacts", "diagnostics"]) {
    if (incoming[field] === undefined) continue
    if (existing[field] === undefined) {
      merged[field] = incoming[field]
      changed = true
      continue
    }
    if (canonicalJson(existing[field]) !== canonicalJson(incoming[field])) {
      throw resultConflictError(`Typed result field ${field} conflicts with an existing result`)
    }
  }
  if (incoming.legacyProjection !== undefined) merged.legacyProjection = incoming.legacyProjection
  if (!changed) return existing
  delete merged.contentHash
  return buildJobResult(merged)
}

function hasValidSupersession(delivery, deliveries) {
  if (delivery.supersededByEventId === undefined) return false
  const target = deliveries.find((candidate) => candidate.eventId === delivery.supersededByEventId)
  if (
    !target ||
    target.jobId !== delivery.jobId ||
    target.parentSessionId !== delivery.parentSessionId ||
    target.semanticRevision <= delivery.semanticRevision ||
    target.state !== "acknowledged"
  ) {
    return false
  }
  return !deliveries.some(
    (candidate) =>
      candidate.jobId === delivery.jobId &&
      candidate.semanticRevision > target.semanticRevision &&
      candidate.state === "acknowledged"
  )
}

const RECOVERY_TRIGGERS = new Set([
  "setup",
  "semantic-commit",
  "human-message",
  "compaction",
  "revert",
  "segment-ack",
  "capacity-context-change",
])
const OUTCOME_KINDS = new Set(["terminal", "result-backfill"])
const IDENTITY_FIELDS = [
  "parentSessionId",
  "eventId",
  "semanticRevision",
  "semanticHash",
  "segmentIndex",
  "segmentCount",
  "generation",
  "attemptId",
  "messageId",
  "payloadHash",
]
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key)

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0
}

function findDeliverySegment(deliveries, parentSessionId, eventId, segmentIndex) {
  const delivery = deliveries.find(
    (entry) => entry.parentSessionId === parentSessionId && entry.eventId === eventId
  )
  if (!delivery || !Number.isSafeInteger(segmentIndex) || segmentIndex < 0) return undefined
  const segment = delivery.segments[segmentIndex]
  return segment ? { delivery, segment } : undefined
}

function updateDeliveryProjection(snapshot, delivery) {
  delivery.state = delivery.segments.every((segment) => segment.state === "acknowledged")
    ? "acknowledged"
    : delivery.segments.every((segment) => segment.state !== "pending")
      ? "injected"
      : "pending"
  if (!OUTCOME_KINDS.has(delivery.kind)) return
  const job = snapshot.jobs.find((entry) => entry.id === delivery.jobId)
  if (job?.outcomeRevision === delivery.semanticRevision) {
    job.notificationState = delivery.state
  }
}

function revalidateSupersession(snapshot, jobId) {
  const deliveries = snapshot.deliveries
    .filter((delivery) => delivery.jobId === jobId)
    .sort((left, right) => left.semanticRevision - right.semanticRevision)
  for (const [index, delivery] of deliveries.entries()) {
    if (delivery.state === "acknowledged") continue
    const anchor = deliveries
      .slice(index + 1)
      .findLast((candidate) => candidate.state === "acknowledged")
    if (anchor) delivery.supersededByEventId = anchor.eventId
    else delete delivery.supersededByEventId
  }
}

function capacityContextChanged(trigger, barrier, context) {
  if (trigger === "compaction") return barrier.compactionEpoch !== context.compactionEpoch
  if (trigger !== "capacity-context-change") return false
  return ["modelRef", "hostVersion", "compactionEpoch"].some(
    (field) => barrier[field] !== context[field]
  )
}

function appendDelivery(snapshot, parent, job, kind, occurredAt) {
  const semanticRevision = parent.nextSemanticRevision
  parent.nextSemanticRevision += 1
  if (job.error !== undefined) job.error = normalizeEventError(job.error)

  const { payloadText, semanticHash, segments } = buildSemanticPayload({
    job,
    parentSessionId: parent.parentSessionId,
    kind,
    semanticRevision,
    occurredAt,
  })
  const delivery = {
    eventId: `${job.id}:${semanticRevision}`,
    parentSessionId: parent.parentSessionId,
    jobId: job.id,
    semanticRevision,
    kind,
    payloadText,
    semanticHash,
    state: "pending",
    generation: 0,
    segments: segments.map(({ index, count, start, end }) => ({
      index,
      count,
      start,
      end,
      state: "pending",
      attempts: [],
    })),
  }
  snapshot.deliveries.push(delivery)
  job.semanticRevision = semanticRevision
  if (kind === "terminal" || kind === "result-backfill") {
    job.outcomeRevision = semanticRevision
    job.notificationState = "pending"
  }
  return delivery
}

export class JobBoard {
  #clock
  #idGenerator
  #store
  #profileId
  #mutationQueue
  #jobs = new Map()
  #parents = new Map()
  #deliveries = []
  #checkpoints = []
  #tombstones = []
  #hostTaskIndex = new Map()
  #aliases = new Map()
  #listeners = new Set()
  #revision = 0
  #aliasCounter = 0
  #closed = false
  #maintenance = false
  #closePromise
  #observedWrites = Promise.resolve()
  #persistenceFailure
  #persistenceDiagnostics = []
  #capacityDiagnostics = []
  #candidateTail = Promise.resolve()
  #candidateFailure
  #activatingParents = new Set()
  #keyedLaunch
  #ownership
  #launchKeyTtlMs
  #launchIndex = new Map()
  #launchAttemptIndex = new Map()
  #launchGates = new Map()
  #interruptedAttempts = new Set()
  #launchFailure

  constructor({
    clock,
    idGenerator,
    store,
    profileId,
    mutationQueue,
    keyedLaunch,
    ownership,
    launchKeyTtlMs,
  } = {}) {
    this.#clock = normalizeClock(clock)
    this.#idGenerator = idGenerator || randomUUID
    this.#store = store
    if (profileId !== undefined && (typeof profileId !== "string" || profileId.length === 0)) {
      throw new TypeError("profileId must be a non-empty string")
    }
    this.#profileId = profileId
    this.#mutationQueue = mutationQueue ?? createProfileMutationQueue()
    this.#keyedLaunch = keyedLaunch === true
    this.#ownership = ownership
    this.#launchKeyTtlMs =
      Number.isSafeInteger(launchKeyTtlMs) && launchKeyTtlMs > 0
        ? launchKeyTtlMs
        : LAUNCH_KEY_TTL_MS
    registerJobBoard(this)
  }

  static async open({
    store,
    clock,
    idGenerator,
    profileId,
    mutationQueue,
    keyedLaunch,
    ownership,
    launchKeyTtlMs,
  } = {}) {
    if (store === undefined) {
      // A non-owner runtime keeps a working in-memory Board for its own
      // unkeyed children; it never opens the durable profile file.
      return new JobBoard({
        clock,
        idGenerator,
        profileId,
        mutationQueue,
        keyedLaunch,
        ownership,
        launchKeyTtlMs,
      })
    }
    if (typeof store.load !== "function") {
      throw new TypeError("store must provide load()")
    }
    const snapshot = upgradeJobSnapshot(await store.load())
    const board = new JobBoard({
      clock,
      idGenerator,
      store,
      profileId,
      mutationQueue,
      keyedLaunch,
      ownership,
      launchKeyTtlMs,
    })
    board.#restore(snapshot)
    return board
  }

  get profileId() {
    return this.#profileId
  }

  get mutationQueue() {
    return this.#mutationQueue
  }

  /** Board and artifact mutations share one serial profile queue. */
  runInMutationQueue(operation) {
    return this.#mutationQueue.run(operation)
  }

  /**
   * Freeze every Board mutation for a quiescent maintenance window. Reads and
   * flush remain available; a second nested freeze reuses the outer release.
   */
  beginMaintenance() {
    const wasFrozen = this.#maintenance
    this.#maintenance = true
    let released = false
    return () => {
      if (released) return
      released = true
      if (!wasFrozen) this.#maintenance = false
    }
  }

  get maintenanceFrozen() {
    return this.#maintenance
  }

  get revision() {
    return this.#revision
  }

  get diagnostics() {
    const storeDiagnostics = this.#store?.diagnostics ?? []
    const storeCauses = new Set(storeDiagnostics.map((diagnostic) => diagnostic.cause))
    return [...storeDiagnostics, ...this.#persistenceDiagnostics, ...this.#capacityDiagnostics]
      .filter(
        (diagnostic, index) => index < storeDiagnostics.length || !storeCauses.has(diagnostic.cause)
      )
      .map((diagnostic) => ({ ...diagnostic }))
  }

  now() {
    return this.#clock()
  }

  activateCandidateParent(parentSessionId) {
    if (!this.#hasDurableStore()) return Promise.reject(durableStoreError())
    const reserve = typeof parentSessionId === "string" && parentSessionId.length > 0
    if (reserve) this.#activatingParents.add(parentSessionId)

    return this.#enqueueCandidate(async () => {
      try {
        this.#assertOpen()
        this.#assertCandidateWritable()
        if (!reserve) throw new TypeError("parentSessionId must be a non-empty string")

        const existing = this.#parents.get(parentSessionId)
        if (existing?.mode === "candidate") return this.listSemanticEvents(parentSessionId)

        const snapshot = this.#candidateSnapshot(parentSessionId)
        const timestamp = this.now()
        let parent = snapshot.parents.find((entry) => entry.parentSessionId === parentSessionId)
        if (!parent) {
          parent = createParentProtocolRecord(parentSessionId)
          snapshot.parents.push(parent)
        }
        parent.mode = "candidate"
        parent.activatedAt = timestamp

        const projectedJobs = snapshot.jobs
          .filter(
            (job) =>
              job.parentSessionId === parentSessionId &&
              !(isTerminalState(job.executionState) && job.notificationState === "acknowledged")
          )
          .sort(
            (left, right) => left.launchedAt - right.launchedAt || left.id.localeCompare(right.id)
          )
        const events = []
        for (const job of projectedJobs) {
          const kind = isTerminalState(job.executionState)
            ? "terminal"
            : job.executionState === "cancelling"
              ? "cancelling"
              : "launched"
          events.push(appendDelivery(snapshot, parent, job, kind, timestamp))
        }

        snapshot.revision = this.#revision + 1
        for (const job of projectedJobs) {
          job.revision = snapshot.revision
          job.updatedAt = timestamp
        }
        await this.#commitCandidate(snapshot, {
          jobIds: projectedJobs.map((job) => job.id),
        })
        return structuredClone(events)
      } finally {
        if (reserve) this.#activatingParents.delete(parentSessionId)
      }
    })
  }

  appendSemanticEvent(input) {
    return this.#enqueueCandidate(async () => {
      this.#assertOpen()
      this.#assertCandidateWritable()
      if (input?.type === "launch") return this.#appendLaunch(input.launch)
      if (input?.type === "cancellation") return this.#appendCancellation(input.idOrAlias)
      if (input?.type === "terminal") return this.#appendTerminal(input)
      throw new TypeError("Unknown semantic event type")
    })
  }

  registerLaunch(launch) {
    this.#assertOpen()
    this.#assertLegacyParent(launch.parentSessionId)
    assertNotPruned(this.#tombstones, launch)
    const key = hostTaskKey(launch.host, launch.hostTaskId)
    const existingId = this.#hostTaskIndex.get(key)
    if (existingId !== undefined) {
      const existing = this.#jobs.get(existingId)
      this.#assertLegacyJob(existing)
      return existing
    }

    const timestamp = this.now()
    const id = this.#idGenerator()
    if (this.#jobs.has(id) || this.#aliases.has(id)) {
      throw new Error(`Duplicate job ID: ${id}`)
    }
    assertNotPruned(this.#tombstones, { jobId: id })

    const alias = this.#nextAlias(launch.agent)
    assertNotPruned(this.#tombstones, { ...launch, jobId: id, alias })
    const job = createJobRecord(
      { ...launch, ...(this.#profileId === undefined ? {} : { profileId: this.#profileId }) },
      { id, alias, timestamp }
    )
    if (!this.#parents.has(launch.parentSessionId)) {
      this.#parents.set(launch.parentSessionId, createParentProtocolRecord(launch.parentSessionId))
    }
    this.#jobs.set(id, job)
    this.#hostTaskIndex.set(key, id)
    this.#aliases.set(alias, id)
    this.#indexLaunchRecord(job)
    this.#commit(job, timestamp)
    return job
  }

  /**
   * Prepare one launch attempt. A keyed Pi launch is a durable transaction:
   * the job plus its admission history are written, flushed, and read back from
   * the store before any native start is allowed. Unkeyed prepares keep the
   * historical `replay:"never"` contract.
   */
  async prepareLaunch(launch) {
    this.#assertOpen()
    return this.#mutationQueue.run(() => this.#prepareLaunch(launch))
  }

  async #prepareLaunch(launch) {
    if (launch === null || typeof launch !== "object" || Array.isArray(launch)) {
      throw new TypeError("prepareLaunch requires a launch object")
    }
    const keyed = launch.launchKey !== undefined
    if (keyed && (typeof launch.launchKey !== "string" || launch.launchKey.length === 0)) {
      throw new TypeError("launchKey must be a non-empty string when present")
    }
    if (this.#usesCandidateProtocol(launch.parentSessionId)) {
      throw new LaunchError(
        LAUNCH_ERROR_CODES.UNSUPPORTED,
        "Generic keyed launch is unsupported for candidate-protocol hosts"
      )
    }
    if (keyed) this.#assertLaunchWritable()

    const profileId = launch.profileId ?? this.#profileId
    const namespace = keyed
      ? launchKeyNamespace({
          host: launch.host,
          profileId,
          parentSessionId: launch.parentSessionId,
          launchKey: launch.launchKey,
        })
      : undefined

    if (keyed) {
      const existing = this.#classifyExistingKeyedLaunch({ launch, profileId, namespace })
      if (existing) return existing
      this.#assertLaunchNotPruned({
        host: launch.host,
        profileId,
        parentSessionId: launch.parentSessionId,
        launchKey: launch.launchKey,
      })
    }

    return this.#prepareFreshLaunch({ launch, keyed, profileId })
  }

  #prepareFreshLaunch({ launch, keyed, profileId }) {
    const { hostTaskId, hostAttemptId } = this.#allocateLaunchIdentity({ launch, keyed })
    if (!keyed && launch.previousJobId !== undefined) {
      this.#assertUnkeyedContinuationTail(launch, profileId)
    }
    const canonical = canonicalizeLaunchAttempt(launch, { hostAttemptId, profileId })
    if (!keyed) {
      const existing = this.#classifyExistingUnkeyedLaunch({
        launch,
        hostTaskId,
        hostAttemptId,
        canonical,
      })
      if (existing) return existing
    } else {
      this.#validateRetryLinkage({ launch, profileId, hostAttemptId })
    }
    return this.#constructFreshLaunch({
      launch,
      keyed,
      profileId,
      hostTaskId,
      hostAttemptId,
      canonical,
    })
  }

  #classifyExistingKeyedLaunch({ launch, profileId, namespace }) {
    const existingId = this.#launchIndex.get(namespace)
    if (existingId === undefined) return undefined
    const existing = this.#jobs.get(existingId)
    // A same-key retry reuses the durable attempt identity; only a caller
    // that explicitly pins a different attempt creates a different request.
    const resolvedAttempt =
      launch.hostAttemptId ?? launch.hostTaskId ?? existing.launch.hostAttemptId
    if (typeof resolvedAttempt !== "string" || resolvedAttempt.length === 0) {
      throw new TypeError("prepareLaunch requires a non-empty hostAttemptId")
    }
    if (launch.hostTaskId !== undefined && launch.hostTaskId !== existing.hostTaskId) {
      throw new LaunchError(
        LAUNCH_ERROR_CODES.ATTEMPT_CONFLICT,
        "The launch key is already bound to a different host task identity",
        { jobId: existing.id, launchKey: launch.launchKey }
      )
    }
    const canonical = canonicalizeLaunchAttempt(launch, {
      hostAttemptId: resolvedAttempt,
      profileId,
    })
    if (existing.launch?.requestHash !== canonical.requestHash) {
      throw new LaunchError(
        LAUNCH_ERROR_CODES.KEY_CONFLICT,
        "The launch key is already reserved for a different request",
        { launchKey: launch.launchKey }
      )
    }
    const classification = classifyLaunchRetry({
      job: existing,
      gate: this.#launchGates.get(existing.id),
      now: this.now(),
    })
    if (classification.action === "expired") {
      throw new LaunchError(
        LAUNCH_ERROR_CODES.KEY_EXPIRED,
        "The launch key retention period has expired; provide a new launchKey",
        { launchKey: launch.launchKey }
      )
    }
    return {
      action: classification.action,
      job: existing,
      attemptId: existing.launch.hostAttemptId,
      replay: classification.replay,
      admission: classification.admission,
      requestHash: canonical.requestHash,
      ...(classification.effects === undefined ? {} : { effects: classification.effects }),
    }
  }

  #assertUnkeyedContinuationTail(launch, profileId) {
    const predecessorId = launch.previousJobId
    const predecessor =
      this.#jobs.get(predecessorId) ??
      this.#tombstones.find((entry) => entry.jobId === predecessorId)?.job
    if (!predecessor) {
      throw new LaunchError(
        LAUNCH_ERROR_CODES.RETRY_LINKAGE,
        "Unkeyed continuation predecessor is missing or pruned",
        { previousJobId: predecessorId }
      )
    }
    if (
      predecessor.host !== launch.host ||
      predecessor.profileId !== profileId ||
      predecessor.parentSessionId !== launch.parentSessionId
    ) {
      throw new LaunchError(
        LAUNCH_ERROR_CODES.RETRY_LINKAGE,
        "Unkeyed continuation predecessor is outside the launch scope",
        { previousJobId: predecessorId }
      )
    }
    const successor = this.snapshot().jobs.find(
      (job) => job.launch?.previousJobId === predecessorId
    )
    if (successor) {
      const error = new LaunchError(
        "ERR_LANE_SUCCESSOR_EXISTS",
        `Lane predecessor already has a direct successor: ${successor.id}`,
        { previousJobId: predecessorId, successorId: successor.id }
      )
      throw error
    }
  }

  #classifyExistingUnkeyedLaunch({ launch, hostTaskId, hostAttemptId, canonical }) {
    const existingId = this.#hostTaskIndex.get(hostTaskKey(launch.host, hostTaskId))
    if (existingId === undefined) return undefined
    const existing = this.#jobs.get(existingId)
    return {
      action: "reuse",
      job: existing,
      attemptId: existing.launch?.hostAttemptId ?? hostAttemptId,
      replay: "never",
      requestHash: canonical.requestHash,
    }
  }

  #allocateLaunchIdentity({ launch, keyed }) {
    let hostTaskId = launch.hostTaskId
    let hostAttemptId = launch.hostAttemptId
    if (keyed) {
      hostAttemptId ??= hostTaskId ?? this.#idGenerator()
      hostTaskId ??= hostAttemptId
    } else {
      hostTaskId ??= hostAttemptId ?? this.#idGenerator()
      hostAttemptId ??= hostTaskId
    }
    if (typeof hostTaskId !== "string" || hostTaskId.length === 0) {
      throw new TypeError("prepareLaunch requires a preallocated non-empty hostTaskId")
    }
    if (typeof hostAttemptId !== "string" || hostAttemptId.length === 0) {
      throw new TypeError("prepareLaunch requires a non-empty hostAttemptId")
    }
    return { hostTaskId, hostAttemptId }
  }

  async #constructFreshLaunch({ launch, keyed, profileId, hostTaskId, hostAttemptId, canonical }) {
    const snapshot = this.snapshot()
    const timestamp = this.now()
    const id = this.#idGenerator()
    const names = new Set(snapshot.jobs.flatMap((job) => [job.id, job.alias]))
    if (names.has(id)) throw new Error(`Duplicate job ID: ${id}`)
    assertNotPruned(this.#tombstones, { jobId: id })
    const { alias, counter } = this.#nextCandidateAlias(launch.agent, snapshot.jobs)
    try {
      assertNotPruned(snapshot.tombstones, { alias })
    } catch (error) {
      this.#aliasCounter = counter
      throw error
    }

    if (!snapshot.parents.some((parent) => parent.parentSessionId === launch.parentSessionId)) {
      snapshot.parents.push(createParentProtocolRecord(launch.parentSessionId))
    }
    const launchRecord = {
      schemaVersion: 1,
      hostAttemptId,
      requestHash: canonical.requestHash,
      admission: "prepared",
      binding: launch.binding === "host-assigned" ? "host-assigned" : "preallocated",
      issuedAt: timestamp,
      expiresAt: timestamp + this.#launchKeyTtlMs,
      ...(keyed ? { launchKey: launch.launchKey } : {}),
      ...(launch.previousJobId === undefined ? {} : { previousJobId: launch.previousJobId }),
      ...(launch.resultBinding === undefined ? {} : { resultBinding: launch.resultBinding }),
      ...(launch.leaseAttempts === undefined ? {} : { leaseAttempts: launch.leaseAttempts }),
    }
    const job = createJobRecord(
      {
        ...launch,
        ...(profileId === undefined ? {} : { profileId }),
        hostTaskId,
        launch: launchRecord,
      },
      { id, alias, timestamp }
    )
    snapshot.jobs.push(job)
    snapshot.revision = this.#revision + 1
    job.revision = snapshot.revision
    job.updatedAt = timestamp

    // The gate must exist before the prepared job can become visible through a
    // commit; otherwise a cancellation between installation and readback has
    // no intent to record and no child will ever settle the job.
    const gate = {
      jobId: id,
      attemptId: hostAttemptId,
      requestHash: canonical.requestHash,
      keyed,
      state: "prepared",
      cancelIntent: false,
      disposeIntent: false,
    }
    this.#launchGates.set(id, gate)
    try {
      await this.#commitCandidate(snapshot, { jobIds: [id], aliasCounter: counter })
      if (this.#hasDurableStore()) {
        await this.readbackLaunch({
          jobId: id,
          attemptId: hostAttemptId,
          requestHash: canonical.requestHash,
        })
      }
    } catch (error) {
      // The candidate is already installed/visible. Keep the gate as the only
      // safety-settlement path so a no-spawn record can still become
      // cancelled/not_created; never leave it permanently cancelling.
      if (this.#jobs.get(id) === undefined) this.#launchGates.delete(id)
      if (error?.code === LAUNCH_ERROR_CODES.READBACK_FAILED) this.#launchFailure ??= error
      throw error
    }

    if (
      gate.cancelIntent ||
      gate.disposeIntent ||
      this.#jobs.get(id).executionState !== "running"
    ) {
      return await this.#finishSuppressedPrepare({
        jobId: id,
        attemptId: hostAttemptId,
        requestHash: canonical.requestHash,
        keyed,
      })
    }
    return {
      action: "start",
      job: this.#jobs.get(id),
      attemptId: hostAttemptId,
      replay: keyed ? "safe" : "never",
      admission: "prepared",
      requestHash: canonical.requestHash,
    }
  }

  async #finishSuppressedPrepare({ jobId, attemptId, requestHash, keyed }) {
    const job = this.#find(jobId)
    if (!job) return { action: "reconcile", job, attemptId, replay: "never" }
    const gate = this.#launchGates.get(job.id)
    if (job.executionState === "running") {
      if (gate?.cancelIntent) {
        if (job.launch !== undefined) job.launch.nativeProcess ??= "not_created"
        this.markTerminal(job.id, { state: "cancelled" })
      } else if (gate?.disposeIntent) {
        if (job.launch !== undefined) job.launch.nativeProcess ??= "not_created"
        this.markTerminal(job.id, { state: "interrupted" })
      }
      if (gate) gate.state = "settled"
    }
    if (keyed) {
      await this.#awaitLaunchDurability({ jobId: job.id, attemptId, requestHash })
    }
    const settled = this.#jobs.get(job.id)
    return {
      action: terminalGateAction(settled),
      job: settled,
      attemptId,
      replay: "never",
      ...(settled.launch?.nativeProcess === undefined
        ? {}
        : { nativeProcess: settled.launch.nativeProcess }),
    }
  }

  /**
   * Atomic in-memory `prepared -> starting` gate shared with cancellation and
   * disposal. It never spawns on a terminal, cancelled, disposed, or degraded
   * attempt; a second caller joins the first start instead of duplicating it.
   */
  enterLaunchGate(jobId, attemptId, { requestHash } = {}) {
    this.#assertOpen()
    const job = this.#find(jobId)
    if (!job) {
      return { action: "reconcile", job: undefined, attemptId, replay: "never" }
    }
    const gate = this.#launchGates.get(job.id)
    if (!gate) {
      return {
        action: "reconcile",
        job,
        attemptId: job.launch?.hostAttemptId ?? attemptId,
        replay: "never",
      }
    }
    if (attemptId !== undefined && attemptId !== gate.attemptId) {
      throw new LaunchError(
        LAUNCH_ERROR_CODES.ATTEMPT_CONFLICT,
        "The start gate belongs to a different launch attempt",
        { jobId: job.id, attemptId }
      )
    }
    if (gate.keyed) {
      this.#assertKeyedLaunchIdentity(job, { attemptId: gate.attemptId, requestHash })
    }
    if (gate.state === "starting" || gate.state === "started") {
      return {
        action: "reuse",
        job,
        attemptId: gate.attemptId,
        effects: "pending",
        replay: "never",
      }
    }
    if (gate.state === "settled") {
      return {
        action: terminalGateAction(job),
        job,
        attemptId: gate.attemptId,
        replay: "never",
        ...(job.launch?.nativeProcess === undefined
          ? {}
          : { nativeProcess: job.launch.nativeProcess }),
      }
    }
    if (gate.cancelIntent) {
      if (job.launch !== undefined) job.launch.nativeProcess ??= "not_created"
      this.markTerminal(job.id, { state: "cancelled" })
      gate.state = "settled"
      return {
        action: "cancelled",
        job: this.#jobs.get(job.id),
        attemptId: gate.attemptId,
        replay: "never",
        nativeProcess: "not_created",
      }
    }
    if (gate.disposeIntent) {
      if (job.launch !== undefined) job.launch.nativeProcess ??= "not_created"
      this.markTerminal(job.id, { state: "interrupted" })
      gate.state = "settled"
      return {
        action: "interrupted",
        job: this.#jobs.get(job.id),
        attemptId: gate.attemptId,
        replay: "never",
        nativeProcess: "not_created",
      }
    }
    if (job.executionState === "cancelling") {
      // A cancellation that reached the Board before this gate saw the intent
      // must still settle as a no-spawn cancellation rather than stay
      // perpetually cancelling with no child to exit.
      if (job.launch !== undefined) job.launch.nativeProcess ??= "not_created"
      this.markTerminal(job.id, { state: "cancelled" })
      gate.state = "settled"
      return {
        action: "cancelled",
        job: this.#jobs.get(job.id),
        attemptId: gate.attemptId,
        replay: "never",
        nativeProcess: "not_created",
      }
    }
    if (job.executionState !== "running") {
      gate.state = "settled"
      return { action: terminalGateAction(job), job, attemptId: gate.attemptId, replay: "never" }
    }
    if (gate.keyed) {
      try {
        this.#assertLaunchWritable()
      } catch (error) {
        return {
          action: "unsupported",
          job,
          attemptId: gate.attemptId,
          replay: "never",
          reason: error.message,
        }
      }
    }
    if (job.launch?.admission !== "prepared") {
      return {
        action: job.launch?.admission === "unknown" ? "reconcile" : "reuse",
        job,
        attemptId: gate.attemptId,
        replay: "never",
      }
    }
    gate.state = "starting"
    return { action: "start", job, attemptId: gate.attemptId, replay: "never" }
  }

  /** Persist one admission transition for a launch attempt. */
  async recordLaunchAdmission(input) {
    this.#assertOpen()
    if (!input || !isLaunchAdmission(input.state) || input.state === "prepared") {
      throw new TypeError(
        "recordLaunchAdmission requires starting, admitted, unknown, or failed-safe"
      )
    }
    return this.#mutationQueue.run(() => this.#recordLaunchAdmission(input))
  }

  #validateLaunchAdmissionInput(input) {
    const job = input.jobId !== undefined ? this.#find(input.jobId) : undefined
    if (!job) throw new TypeError(`Unknown launch job: ${input.jobId}`)
    if (typeof input.attemptId !== "string" || job.launch?.hostAttemptId !== input.attemptId) {
      throw new LaunchError(
        LAUNCH_ERROR_CODES.ATTEMPT_CONFLICT,
        "Launch admission does not match the current attempt",
        { jobId: job.id, attemptId: input.attemptId }
      )
    }
    if (job.launch?.launchKey !== undefined) {
      this.#assertKeyedMutation(job, {
        attemptId: input.attemptId,
        requestHash: input.requestHash,
        requireWritable: true,
      })
    }
    const currentAdmission = job.launch?.admission ?? "admitted"
    assertAdmissionTransition(currentAdmission, input.state, job.id)
    return job
  }

  #applyStartingLaunchAdmission(launch) {
    if (launch.admission === "prepared" || launch.admission === "starting") {
      launch.admission = "starting"
    }
  }

  #applyAdmittedLaunchAdmission({ input, target, launch, timestamp }) {
    const hostTaskId = input.hostTaskId ?? target.hostTaskId
    if (typeof hostTaskId !== "string" || hostTaskId.length === 0) {
      throw new TypeError("admitted launch requires a non-empty hostTaskId")
    }
    if (hostTaskId !== target.hostTaskId) {
      if (launch.binding !== "host-assigned" || target.hostTaskId !== input.attemptId) {
        throw new LaunchError(
          LAUNCH_ERROR_CODES.ATTEMPT_CONFLICT,
          "A host-native ID cannot replace another launch identity",
          { jobId: target.id, attemptId: input.attemptId }
        )
      }
      target.hostTaskId = hostTaskId
    }
    launch.admission = "admitted"
    launch.admittedAt = timestamp
    if (input.handoff !== undefined) {
      launch.handoff = mergeLaunchHandoff(launch.handoff, input.handoff)
    }
    if (launch.handoff?.intent === "cancel" && target.executionState === "running") {
      target.executionState = "cancelling"
      target.cancelRequestedAt = timestamp
    }
    if (launch.handoff?.intent === "dispose" && !isTerminalState(target.executionState)) {
      target.executionState = "interrupted"
      target.terminalAt = timestamp
      target.notificationState = "pending"
    }
    return launch.handoff?.intent !== undefined && !this.#interruptedAttempts.has(input.attemptId)
  }

  #applyUnknownLaunchAdmission({ input, launch }) {
    launch.admission = "unknown"
    launch.nativeProcess = input.nativeProcess ?? "unknown"
    if (input.handoff !== undefined) {
      launch.handoff = mergeLaunchHandoff(launch.handoff, input.handoff)
    } else if (launch.handoff === undefined) {
      launch.handoff = { state: "unknown" }
    }
  }

  #validateFailedSafeLaunchAdmission({ input, target }) {
    if (!isTrustedFailedSafeEvidence(input.evidence)) {
      throw new LaunchError(
        LAUNCH_ERROR_CODES.NOT_FAILED_SAFE,
        "failed-safe requires structured ENOENT, no-spawn, no-creation, and no-artifact evidence",
        { jobId: target.id, attemptId: input.attemptId }
      )
    }
    if (target.reaping !== undefined) {
      const noArtifacts = Object.keys(target.reaping.artifacts ?? {}).length === 0
      if (
        target.reaping.direct !== "not_created" ||
        target.reaping.failedSafe !== true ||
        !noArtifacts
      ) {
        throw new LaunchError(
          LAUNCH_ERROR_CODES.NOT_FAILED_SAFE,
          "persisted reaping evidence contradicts the failed-safe claim",
          { jobId: target.id, attemptId: input.attemptId }
        )
      }
    }
  }

  #applyFailedSafeLaunchAdmission({ target, launch, timestamp }) {
    launch.admission = "failed-safe"
    launch.nativeProcess = "not_created"
    if (!isTerminalState(target.executionState)) {
      target.executionState = "failed"
      target.terminalAt = timestamp
      target.notificationState = "pending"
      target.error = {
        code: "LAUNCH_NOT_CREATED",
        message:
          "The host proved no native process was created, so this attempt is failed-safe and is never restarted automatically",
      }
    }
  }

  async #commitLaunchAdmission({ snapshot, target, job, input, timestamp, interruptRequired }) {
    target.updatedAt = timestamp
    snapshot.revision = this.#revision + 1
    target.revision = snapshot.revision
    await this.#commitCandidate(snapshot, { jobIds: [job.id] })
    if (this.#hasDurableStore()) {
      try {
        await this.readbackLaunch({
          jobId: job.id,
          attemptId: input.attemptId,
          ...(input.requestHash === undefined ? {} : { requestHash: input.requestHash }),
        })
      } catch (error) {
        this.#launchFailure ??= error
        throw error
      }
    }
    if (interruptRequired) this.#interruptedAttempts.add(input.attemptId)
    return { job: this.#jobs.get(job.id), interruptRequired }
  }

  async #recordLaunchAdmission(input) {
    const job = this.#validateLaunchAdmissionInput(input)
    const snapshot = this.snapshot()
    const target = snapshot.jobs.find((entry) => entry.id === job.id)
    const launch = target.launch
    const timestamp = this.now()
    let interruptRequired = false

    if (input.state === "failed-safe") {
      this.#validateFailedSafeLaunchAdmission({ input, target })
    }

    if (input.state === "starting") {
      this.#applyStartingLaunchAdmission(launch)
    } else if (input.state === "admitted") {
      interruptRequired = this.#applyAdmittedLaunchAdmission({ input, target, launch, timestamp })
    } else if (input.state === "unknown") {
      this.#applyUnknownLaunchAdmission({ input, launch })
    } else if (input.state === "failed-safe") {
      this.#applyFailedSafeLaunchAdmission({ target, launch, timestamp })
    }

    return this.#commitLaunchAdmission({
      snapshot,
      target,
      job,
      input,
      timestamp,
      interruptRequired,
    })
  }

  /** Record at-most-once delivery state for a native cancellation handoff. */
  async markLaunchHandoff({ jobId, attemptId, state, requestHash } = {}) {
    this.#assertOpen()
    if (!["pending", "sent", "unknown"].includes(state)) {
      throw new TypeError("handoff state must be pending, sent, or unknown")
    }
    return this.#mutationQueue.run(async () => {
      const job = this.#find(jobId)
      if (!job) throw new TypeError(`Unknown launch job: ${jobId}`)
      if (job.launch?.hostAttemptId !== attemptId) {
        throw new LaunchError(
          LAUNCH_ERROR_CODES.ATTEMPT_CONFLICT,
          "Handoff does not match the current attempt",
          { jobId, attemptId }
        )
      }
      if (job.launch?.launchKey !== undefined) {
        this.#assertKeyedMutation(job, { attemptId, requestHash, requireWritable: true })
      }
      if (
        job.launch.handoff?.state === "sent" &&
        state !== "sent" &&
        !(job.launch.handoff?.intent === undefined && state === "unknown")
      ) {
        return job
      }
      const snapshot = this.snapshot()
      const target = snapshot.jobs.find((entry) => entry.id === job.id)
      const timestamp = this.now()
      target.launch.handoff = { ...(target.launch.handoff ?? {}), state }
      target.updatedAt = timestamp
      snapshot.revision = this.#revision + 1
      target.revision = snapshot.revision
      await this.#commitCandidate(snapshot, { jobIds: [job.id] })
      if (this.#hasDurableStore()) {
        try {
          await this.readbackLaunch({
            jobId: job.id,
            attemptId,
            ...(requestHash === undefined ? {} : { requestHash }),
          })
        } catch (error) {
          this.#launchFailure ??= error
          throw error
        }
      }
      return this.#jobs.get(job.id)
    })
  }

  /**
   * Restart reconciliation for admitted/cancelling attempts whose handoff is
   * still pending or unknown. Without an explicitly idempotent host interrupt
   * this only records effects-unknown; it never claims exactly-once delivery.
   */
  async reconcileLaunchHandoffs({ interrupt, idempotentInterrupt } = {}) {
    this.#assertOpen()
    return this.#mutationQueue.run(async () => {
      const snapshot = this.snapshot()
      const entries = []
      const changed = new Set()
      const timestamp = this.now()

      for (const target of snapshot.jobs) {
        const launch = target.launch
        if (!launch || launch.admission !== "admitted") continue
        if (target.executionState !== "running" && target.executionState !== "cancelling") {
          continue
        }
        if (launch.launchKey !== undefined) {
          this.#assertKeyedLaunchIdentity(target, {
            attemptId: launch.hostAttemptId,
            requestHash: launch.requestHash,
          })
        }
        const state = launch.handoff?.state
        if (state === "sent") {
          entries.push({
            jobId: target.id,
            attemptId: launch.hostAttemptId,
            action: "sent",
            supported: true,
            handoff: "sent",
          })
          continue
        }
        if (state !== "pending" && state !== "unknown") continue

        const attemptId = launch.hostAttemptId
        if (typeof interrupt === "function" && idempotentInterrupt === true) {
          if (this.#interruptedAttempts.has(attemptId)) {
            entries.push({
              jobId: target.id,
              attemptId,
              action: "sent",
              supported: true,
              handoff: "sent",
            })
            continue
          }
          try {
            await interrupt(structuredClone(target))
          } catch (error) {
            launch.handoff = { ...(launch.handoff ?? {}), state: "unknown" }
            target.updatedAt = timestamp
            changed.add(target.id)
            entries.push({
              jobId: target.id,
              attemptId,
              action: "effects-unknown",
              supported: false,
              handoff: "unknown",
              error: { code: "LAUNCH_INTERRUPT_FAILED", message: error.message },
            })
            continue
          }
          this.#interruptedAttempts.add(attemptId)
          launch.handoff = { ...(launch.handoff ?? {}), state: "sent" }
          target.updatedAt = timestamp
          changed.add(target.id)
          entries.push({
            jobId: target.id,
            attemptId,
            action: "resent",
            supported: true,
            handoff: "sent",
          })
          continue
        }

        launch.handoff = { ...(launch.handoff ?? {}), state: "unknown" }
        target.updatedAt = timestamp
        changed.add(target.id)
        entries.push({
          jobId: target.id,
          attemptId,
          action: "effects-unknown",
          supported: false,
          handoff: "unknown",
        })
      }

      if (entries.length === 0) return entries
      if (changed.size > 0) {
        snapshot.revision = this.#revision + 1
        for (const job of snapshot.jobs) {
          if (changed.has(job.id)) job.revision = snapshot.revision
        }
        await this.#commitCandidate(snapshot)
        for (const job of snapshot.jobs) {
          if (!changed.has(job.id) || job.launch?.launchKey === undefined) continue
          try {
            await this.readbackLaunch({
              jobId: job.id,
              attemptId: job.launch.hostAttemptId,
              requestHash: job.launch.requestHash,
            })
          } catch (error) {
            this.#launchFailure ??= error
            throw error
          }
        }
      }
      return entries
    })
  }

  /** Read the process-local launch gate for host adapters. */
  getLaunchGate(jobId) {
    const gate = this.#launchGates.get(this.#find(jobId)?.id ?? jobId)
    return gate === undefined ? undefined : { ...gate }
  }

  /**
   * Host-assigned admission record. OpenCode and DSH only have this post-native
   * form; they never claim a durable Board pre-start reservation.
   */
  /**
   * Host-assigned admission record. An unkeyed bind is the OpenCode/DSH
   * post-admission form and remains synchronous. A keyed bind may only complete
   * an existing prepared/starting key reservation through the queued durable
   * admission transaction; it can never mint a new keyed admitted record.
   */
  bindHostTask(input) {
    this.#assertOpen()
    if (!input || typeof input !== "object") {
      throw new TypeError("bindHostTask requires a record")
    }
    const { host } = input
    const hostTaskId = input.hostTaskId
    const parentSessionId = input.parentSessionId
    if (typeof host !== "string" || host.length === 0) {
      throw new TypeError("bindHostTask requires a host")
    }
    if (typeof hostTaskId !== "string" || hostTaskId.length === 0) {
      throw new TypeError("bindHostTask requires a hostTaskId")
    }
    if (typeof parentSessionId !== "string" || parentSessionId.length === 0) {
      throw new TypeError("bindHostTask requires a parentSessionId")
    }
    const attemptId = input.attemptId ?? input.launch?.hostAttemptId ?? hostTaskId
    if (typeof attemptId !== "string" || attemptId.length === 0) {
      throw new TypeError("bindHostTask requires a non-empty attemptId")
    }
    const hostKey = hostTaskKey(host, hostTaskId)
    const hostExistingId = this.#hostTaskIndex.get(hostKey)
    const attemptKey = launchAttemptKey(host, attemptId)
    const attemptJobId = this.#launchAttemptIndex.get(attemptKey)
    // Any existing keyed record must follow the keyed transaction, even when the
    // caller omits launchKey. The reservation itself supplies the key.
    const keyedExisting = [hostExistingId, attemptJobId]
      .filter((id) => id !== undefined)
      .map((id) => this.#jobs.get(id))
      .find((job) => job?.launch?.launchKey !== undefined)
    const effectiveLaunchKey = input.launchKey ?? keyedExisting?.launch.launchKey
    if (effectiveLaunchKey !== undefined) {
      const effectiveProfileId = input.profileId ?? keyedExisting?.profileId ?? this.#profileId
      if (
        keyedExisting !== undefined &&
        (keyedExisting.profileId ?? null) !== (effectiveProfileId ?? null)
      ) {
        throw new LaunchError(
          LAUNCH_ERROR_CODES.KEY_CONFLICT,
          "A keyed host binding cannot change its profile scope",
          { jobId: keyedExisting.id }
        )
      }
      return this.#bindKeyedHostTask(
        { ...input, launchKey: effectiveLaunchKey, profileId: effectiveProfileId },
        { host, hostTaskId, parentSessionId, attemptId }
      )
    }

    if (hostExistingId !== undefined) {
      const existing = this.#jobs.get(hostExistingId)
      if (existing.launch?.hostAttemptId !== attemptId) {
        throw new LaunchError(
          LAUNCH_ERROR_CODES.ATTEMPT_CONFLICT,
          "The host task is already bound to a different attempt",
          { jobId: existing.id, attemptId }
        )
      }
      return existing
    }

    if (attemptJobId !== undefined) {
      const existing = this.#jobs.get(attemptJobId)
      if (existing.launch?.launchKey !== undefined) {
        throw new LaunchError(
          LAUNCH_ERROR_CODES.UNSUPPORTED,
          "A keyed launch requires the keyed admission transaction",
          { jobId: existing.id, attemptId }
        )
      }
      if (existing.hostTaskId === hostTaskId) return existing
      if (existing.launch.binding !== "host-assigned" || existing.hostTaskId !== attemptId) {
        throw new LaunchError(
          LAUNCH_ERROR_CODES.ATTEMPT_CONFLICT,
          "The attempt already owns a different host task",
          { jobId: existing.id, attemptId }
        )
      }
      // Unkeyed provisional host-assigned completion: replace the preallocated
      // attempt ID with the real native ID and admit the record.
      const timestamp = this.now()
      this.#hostTaskIndex.delete(hostTaskKey(existing.host, existing.hostTaskId))
      existing.hostTaskId = hostTaskId
      this.#hostTaskIndex.set(hostKey, existing.id)
      existing.launch.admission = "admitted"
      existing.launch.admittedAt = timestamp
      if (input.handoff !== undefined) {
        existing.launch.handoff = mergeLaunchHandoff(existing.launch.handoff, input.handoff)
      }
      this.#commit(existing, timestamp)
      return this.#jobs.get(existing.id)
    }

    const timestamp = this.now()
    const launchRecord = {
      schemaVersion: 1,
      hostAttemptId: attemptId,
      admission: "admitted",
      binding: "host-assigned",
      admittedAt: timestamp,
      ...(input.handoff === undefined ? {} : { handoff: { ...input.handoff } }),
    }
    const job = this.registerLaunch({
      host,
      hostTaskId,
      parentSessionId,
      agent: input.agent,
      description: input.description,
      ...(input.childName === undefined ? {} : { childName: input.childName }),
      launch: launchRecord,
    })
    this.#indexLaunchRecord(job)
    return job
  }

  #bindKeyedHostTask(input, { host, hostTaskId, parentSessionId, attemptId }) {
    if (!isLaunchHash(input.requestHash)) {
      throw new LaunchError(
        LAUNCH_ERROR_CODES.KEY_CONFLICT,
        "A keyed host binding requires the prepared canonical requestHash"
      )
    }
    this.#assertLaunchWritable()
    this.#assertLaunchNotPruned({
      host,
      profileId: input.profileId ?? this.#profileId,
      parentSessionId,
      launchKey: input.launchKey,
    })
    return this.#mutationQueue.run(async () => {
      this.#assertLaunchWritable()
      const namespace = launchKeyNamespace({
        host,
        profileId: input.profileId ?? this.#profileId,
        parentSessionId,
        launchKey: input.launchKey,
      })
      const namespaceId = this.#launchIndex.get(namespace)
      if (namespaceId === undefined) {
        throw new LaunchError(
          LAUNCH_ERROR_CODES.UNSUPPORTED,
          "A keyed host binding requires an existing prepared launch reservation"
        )
      }
      const existing = this.#jobs.get(namespaceId)
      if (existing.launch.requestHash !== input.requestHash) {
        throw new LaunchError(
          LAUNCH_ERROR_CODES.KEY_CONFLICT,
          "The launch key is reserved for a different request",
          { launchKey: input.launchKey }
        )
      }
      if (existing.launch.hostAttemptId !== attemptId) {
        throw new LaunchError(
          LAUNCH_ERROR_CODES.ATTEMPT_CONFLICT,
          "The launch key already owns a different attempt",
          { jobId: existing.id, attemptId }
        )
      }
      const current = existing.launch.admission ?? "admitted"
      if (current === "admitted") {
        if (existing.hostTaskId !== hostTaskId) {
          throw new LaunchError(
            LAUNCH_ERROR_CODES.ATTEMPT_CONFLICT,
            "An admitted launch attempt cannot be rebound to another host task",
            { jobId: existing.id, attemptId }
          )
        }
        return existing
      }
      if (current !== "prepared" && current !== "starting") {
        throw new LaunchError(
          LAUNCH_ERROR_CODES.UNSUPPORTED,
          "A keyed host binding requires a prepared or starting reservation"
        )
      }
      const hostExistingId = this.#hostTaskIndex.get(hostTaskKey(host, hostTaskId))
      if (hostExistingId !== undefined && hostExistingId !== existing.id) {
        throw new LaunchError(
          LAUNCH_ERROR_CODES.ATTEMPT_CONFLICT,
          "The host task is already bound to a different launch attempt",
          { jobId: hostExistingId, attemptId }
        )
      }

      const snapshot = this.snapshot()
      const target = snapshot.jobs.find((entry) => entry.id === existing.id)
      const timestamp = this.now()
      if (target.hostTaskId !== hostTaskId) {
        if (target.launch.binding !== "host-assigned" || target.hostTaskId !== attemptId) {
          throw new LaunchError(
            LAUNCH_ERROR_CODES.ATTEMPT_CONFLICT,
            "A host-native ID cannot replace another launch identity",
            { jobId: existing.id, attemptId }
          )
        }
        target.hostTaskId = hostTaskId
      }
      target.launch.admission = "admitted"
      target.launch.admittedAt = timestamp
      if (input.handoff !== undefined) {
        target.launch.handoff = mergeLaunchHandoff(target.launch.handoff, input.handoff)
      }
      if (target.launch.handoff?.intent === "cancel" && target.executionState === "running") {
        target.executionState = "cancelling"
        target.cancelRequestedAt = timestamp
      }
      if (target.launch.handoff?.intent === "dispose" && !isTerminalState(target.executionState)) {
        target.executionState = "interrupted"
        target.terminalAt = timestamp
        target.notificationState = "pending"
      }
      target.updatedAt = timestamp
      snapshot.revision = this.#revision + 1
      target.revision = snapshot.revision
      await this.#commitCandidate(snapshot, { jobIds: [existing.id] })
      try {
        await this.readbackLaunch({
          jobId: existing.id,
          attemptId,
          requestHash: input.requestHash,
        })
      } catch (error) {
        this.#launchFailure ??= error
        throw error
      }
      return this.#jobs.get(existing.id)
    })
  }

  /** Authorized readback of the durable snapshot after a launch transaction. */
  async readbackLaunch({ jobId, attemptId, requestHash } = {}) {
    if (!this.#hasDurableStore() || typeof this.#store.load !== "function") {
      throw new LaunchError(
        LAUNCH_ERROR_CODES.UNSUPPORTED,
        "Launch readback requires a durable Board store"
      )
    }
    this.#assertLaunchOwnership()
    const current = this.#find(jobId)
    if (current?.launch?.launchKey !== undefined) {
      if (!isLaunchHash(requestHash) || requestHash !== current.launch.requestHash) {
        throw new LaunchError(
          LAUNCH_ERROR_CODES.REQUEST_HASH_MISMATCH,
          "Launch readback requires the current canonical requestHash",
          { jobId }
        )
      }
    }
    let loaded
    try {
      loaded = await this.#store.load()
    } catch (error) {
      throw new LaunchError(
        LAUNCH_ERROR_CODES.READBACK_FAILED,
        `Launch readback failed: ${error.message}`
      )
    }
    const job = loaded?.jobs?.find((entry) => entry.id === jobId)
    if (
      !job ||
      (attemptId !== undefined && job.launch?.hostAttemptId !== attemptId) ||
      (requestHash !== undefined && job.launch?.requestHash !== requestHash) ||
      !Number.isInteger(loaded.revision) ||
      loaded.revision < this.#revision
    ) {
      throw new LaunchError(
        LAUNCH_ERROR_CODES.READBACK_FAILED,
        "The durable snapshot does not prove the prepared launch attempt"
      )
    }
    return {
      job: structuredClone(job),
      revision: loaded.revision,
      admission: job.launch?.admission,
    }
  }

  /**
   * Register cancellation intent synchronously (spawn suppression), then prove
   * the keyed settlement durably with flush and readback before returning.
   */
  async requestLaunchCancellation(jobId, attemptId, { requestHash } = {}) {
    this.#assertOpen()
    const job = this.#find(jobId)
    if (!job) return undefined
    const gate = this.#launchGates.get(job.id)
    if (!gate) {
      if (job.launch?.launchKey !== undefined) {
        this.#assertKeyedIntentIdentity(job, { attemptId, requestHash })
      }
      const jobAfter = this.requestCancellation(job.id)
      if (job.launch?.launchKey !== undefined) {
        await this.#awaitLaunchDurability({ jobId: job.id, attemptId, requestHash })
      }
      return jobAfter
    }
    if (gate.keyed) {
      this.#assertKeyedIntentIdentity(job, { attemptId: gate.attemptId, requestHash })
    } else if (attemptId !== undefined && attemptId !== gate.attemptId) {
      throw new LaunchError(
        LAUNCH_ERROR_CODES.ATTEMPT_CONFLICT,
        "Cancellation does not match the current launch attempt",
        { jobId: job.id, attemptId }
      )
    }
    gate.cancelIntent = true
    if (gate.state === "prepared") {
      if (job.launch !== undefined) job.launch.nativeProcess ??= "not_created"
      if (job.executionState === "running") this.markTerminal(job.id, { state: "cancelled" })
      gate.state = "settled"
    } else if (gate.state === "starting" || gate.state === "started") {
      if (job.launch !== undefined) {
        job.launch.handoff = mergeLaunchHandoff(job.launch.handoff, {
          state: "pending",
          intent: "cancel",
        })
      }
      if (job.executionState === "running") this.requestCancellation(job.id)
      else this.#commit(job, this.now())
    }
    if (gate.keyed) {
      await this.#awaitLaunchDurability({
        jobId: job.id,
        attemptId: gate.attemptId,
        requestHash,
      })
    }
    return this.#jobs.get(job.id)
  }

  /**
   * Disposal before the prepared gate settles interrupted/not_created. After
   * the gate has passed, disposal only records intent and a durable pending
   * handoff; the native attempt owner interrupts the late handle and settles.
   */
  async disposeLaunch(jobId, attemptId, { requestHash } = {}) {
    this.#assertOpen()
    const job = this.#find(jobId)
    if (!job) return undefined
    const gate = this.#launchGates.get(job.id)
    if (gate) {
      if (gate.keyed) {
        this.#assertKeyedIntentIdentity(job, { attemptId: gate.attemptId, requestHash })
      } else if (attemptId !== undefined && attemptId !== gate.attemptId) {
        throw new LaunchError(
          LAUNCH_ERROR_CODES.ATTEMPT_CONFLICT,
          "Disposal does not match the current launch attempt",
          { jobId: job.id, attemptId }
        )
      }
      gate.disposeIntent = true
      if (gate.state === "prepared") {
        if (job.launch !== undefined) job.launch.nativeProcess ??= "not_created"
        if (job.executionState === "running") {
          this.markTerminal(job.id, { state: "interrupted" })
        }
        gate.state = "settled"
      } else if (gate.state === "starting" || gate.state === "started") {
        if (job.launch !== undefined) {
          job.launch.handoff = mergeLaunchHandoff(job.launch.handoff, {
            state: "pending",
            intent: "dispose",
          })
        }
        this.#commit(job, this.now())
      }
      if (gate.keyed) {
        await this.#awaitLaunchDurability({
          jobId: job.id,
          attemptId: gate.attemptId,
          requestHash,
        })
      }
      return this.#jobs.get(job.id)
    }
    if (job.executionState === "running" || job.executionState === "cancelling") {
      if (job.launch?.launchKey !== undefined) {
        this.#assertKeyedLaunchIdentity(job, { attemptId, requestHash })
        const interrupted = this.markTerminal(job.id, { state: "interrupted" })
        await this.#awaitLaunchDurability({ jobId: job.id, attemptId, requestHash })
        return interrupted
      }
      return this.markTerminal(job.id, { state: "interrupted" })
    }
    return job
  }

  async #awaitLaunchDurability({ jobId, attemptId, requestHash }) {
    if (!this.#hasDurableStore()) return
    this.#assertLaunchOwnership()
    try {
      await this.flush()
      await this.readbackLaunch({ jobId, attemptId, requestHash })
    } catch (error) {
      this.#launchFailure ??= error
      throw error
    }
  }

  #assertLaunchOwnership() {
    const unsupported = (reason) =>
      new LaunchError(LAUNCH_ERROR_CODES.UNSUPPORTED, reason, { reason })
    if (
      !this.#ownership ||
      this.#ownership.status !== "owned" ||
      this.#ownership.admissionOpen !== true
    ) {
      throw unsupported("keyed launch requires current profile ownership")
    }
    try {
      this.#ownership.assertOwned()
    } catch {
      throw unsupported("profile ownership is no longer open for admission")
    }
  }

  #assertKeyedIntentIdentity(job, { attemptId, requestHash } = {}) {
    if (attemptId !== undefined && job.launch?.hostAttemptId !== attemptId) {
      throw new LaunchError(
        LAUNCH_ERROR_CODES.ATTEMPT_CONFLICT,
        "The mutation does not match the current launch attempt",
        { jobId: job.id, attemptId }
      )
    }
    if (job.launch?.launchKey !== undefined) {
      if (!isLaunchHash(requestHash) || requestHash !== job.launch.requestHash) {
        throw new LaunchError(
          LAUNCH_ERROR_CODES.REQUEST_HASH_MISMATCH,
          "The mutation requires the current canonical requestHash",
          { jobId: job.id }
        )
      }
    }
  }

  #assertKeyedLaunchIdentity(job, identity) {
    this.#assertLaunchOwnership()
    this.#assertKeyedIntentIdentity(job, identity)
  }

  #assertKeyedMutation(job, { attemptId, requestHash, requireWritable } = {}) {
    this.#assertKeyedLaunchIdentity(job, { attemptId, requestHash })
    if (requireWritable) this.#assertLaunchWritable()
  }

  #assertLaunchWritable() {
    const unsupported = (reason) =>
      new LaunchError(LAUNCH_ERROR_CODES.UNSUPPORTED, reason, { reason })
    if (!this.#keyedLaunch) {
      throw unsupported("this host does not support generic keyed Board launches")
    }
    if (!this.#hasDurableStore() || typeof this.#store.load !== "function") {
      throw unsupported("keyed launch requires a durable Board store")
    }
    if (this.#launchFailure) {
      throw unsupported(`launch readback is degraded: ${this.#launchFailure.message}`)
    }
    if (this.#candidateFailure || this.#persistenceFailure) {
      throw unsupported("the Job Board is degraded and cannot admit a keyed launch")
    }
    if (isJobBoardPersistenceDegraded(this.diagnostics ?? [])) {
      throw unsupported("the Job Board reported a persistence failure")
    }
    this.#assertLaunchOwnership()
  }

  #assertLaunchNotPruned({ host, profileId, parentSessionId, launchKey }) {
    const namespace = launchKeyNamespace({ host, profileId, parentSessionId, launchKey })
    const tombstone = this.#tombstones.find(
      (entry) =>
        entry.launch !== undefined &&
        launchKeyNamespace({
          host: entry.host,
          profileId: entry.profileId,
          parentSessionId: entry.parentSessionId,
          launchKey: entry.launch.key,
        }) === namespace
    )
    if (!tombstone) return
    if (tombstone.launch.expiresAt <= this.now()) {
      throw new LaunchError(
        LAUNCH_ERROR_CODES.KEY_EXPIRED,
        "The launch key retention period has expired; provide a new launchKey",
        { launchKey }
      )
    }
    throw new LaunchError(
      LAUNCH_ERROR_CODES.KEY_CONFLICT,
      "The launch key belongs to a pruned job and cannot be reused",
      { launchKey }
    )
  }

  /**
   * An explicit retry must link a fresh generation to a terminal predecessor
   * (normally failed-safe) with the same dispatch prefix, a greater generation,
   * and a new attempt. A second generation without that link is rejected.
   */
  #validateRetryLinkage({ launch, profileId, hostAttemptId }) {
    const current = parseLaunchGeneration(launch.launchKey)
    if (launch.previousJobId === undefined) {
      if (current) {
        assertNoEarlierLaunchGeneration({
          launch,
          current,
          profileId,
          jobs: this.list(),
          tombstones: this.#tombstones,
        })
      }
      return
    }

    const predecessor = this.#jobs.get(launch.previousJobId)
    const tombstone = predecessor
      ? undefined
      : this.#tombstones.find((entry) => entry.jobId === launch.previousJobId)
    if (!predecessor && !tombstone) {
      throw new LaunchError(
        LAUNCH_ERROR_CODES.RETRY_LINKAGE,
        "previousJobId does not reference a retained or pruned job",
        retryDetails(launch)
      )
    }
    assertRetryGeneration({
      launch,
      current,
      previousKey: predecessor?.launch?.launchKey ?? tombstone?.launch?.key,
      previousAttempt: predecessor?.launch?.hostAttemptId ?? tombstone?.launch?.attemptId,
      hostAttemptId,
    })
    assertRetryPredecessorScope(launch, profileId, predecessor, tombstone)

    if (launch.retryGrant !== undefined) {
      assertAuthoritativeTerminalPredecessor(launch, predecessor)
      return
    }
    assertFailedSafePredecessor({
      launch,
      predecessor,
      admission: predecessor?.launch?.admission ?? tombstone?.launch?.admission,
      nativeProcess: predecessor?.launch?.nativeProcess ?? tombstone?.launch?.nativeProcess,
    })
  }

  #indexLaunchRecord(job) {
    if (job.launch?.launchKey !== undefined) {
      this.#launchIndex.set(launchTombstoneKey(job), job.id)
    }
    if (job.launch?.hostAttemptId !== undefined) {
      this.#launchAttemptIndex.set(launchAttemptKey(job.host, job.launch.hostAttemptId), job.id)
    }
  }

  #rebuildLaunchIndexes() {
    this.#launchIndex.clear()
    this.#launchAttemptIndex.clear()
    for (const job of this.#jobs.values()) this.#indexLaunchRecord(job)
  }

  requestCancellation(idOrAlias) {
    this.#assertOpen()
    const job = this.#find(idOrAlias)
    this.#assertLegacyJob(job)
    if (!job) return job

    const gate = this.#launchGates.get(job.id)
    if (gate) {
      gate.cancelIntent = true
      if (gate.state === "prepared") {
        if (job.launch !== undefined) job.launch.nativeProcess ??= "not_created"
        if (job.executionState === "running") this.markTerminal(job.id, { state: "cancelled" })
        gate.state = "settled"
        return this.#jobs.get(job.id)
      }
      if (gate.state === "settled") return this.#jobs.get(job.id)
    }
    if (job.executionState !== "running") return job

    const timestamp = this.now()
    job.executionState = "cancelling"
    job.cancelRequestedAt = timestamp
    this.#commit(job, timestamp)
    return job
  }

  markTerminal(idOrAlias, { state, resultSummary, error }) {
    this.#assertOpen()
    assertTerminalState(state)
    const job = this.#find(idOrAlias)
    this.#assertLegacyJob(job)
    if (!job) return job

    const gate = this.#launchGates.get(job.id)
    if (gate) {
      if (
        gate.state === "prepared" &&
        job.launch !== undefined &&
        job.launch.nativeProcess === undefined
      ) {
        job.launch.nativeProcess = "not_created"
      }
      gate.state = "settled"
    }

    if (isTerminalState(job.executionState)) {
      if (job.executionState !== state) return job

      // Only a genuine permitted change reopens delivery. An identical terminal
      // replay (same state, same summary, same typed content hash) is a no-op:
      // it must not increment the revision, emit a frame, or reopen notification.
      let backfilled = false
      if (resultSummary !== undefined && job.result !== undefined) {
        // Typed content is authoritative; an old reader's summary only moves the
        // separate projection, so readers can derive a conflict instead of
        // pretending the two agree. An unchanged projection is not a backfill.
        const projected = projectLegacyResult(job.result, {
          resultSummary,
          executionState: job.executionState,
        })
        if (
          canonicalJson(projected.legacyProjection ?? null) !==
          canonicalJson(job.result.legacyProjection ?? null)
        ) {
          job.result = projected
          backfilled = true
        }
      }
      if (job.resultSummary === undefined && resultSummary !== undefined) {
        job.resultSummary = resultSummary
        backfilled = true
      }
      if (job.error === undefined && error !== undefined) {
        job.error = error
        backfilled = true
      }
      if (backfilled) {
        job.notificationState = "pending"
        this.#commit(job)
      }
      return job
    }

    const timestamp = this.now()
    job.executionState = state
    job.notificationState = "pending"
    if (resultSummary !== undefined) job.resultSummary = resultSummary
    if (job.result !== undefined) {
      job.result = projectLegacyResult(job.result, {
        ...(resultSummary === undefined ? {} : { resultSummary }),
        executionState: job.executionState,
      })
    }
    if (error !== undefined) job.error = error
    job.terminalAt = timestamp
    this.#commit(job, timestamp)
    return job
  }

  /**
   * Reaping evidence is independent of the job outcome. It is written by the
   * host runner as direct exit, stdio closure, parser, and descendant evidence
   * arrive, including after a terminal state, and it never changes execution or
   * notification. A future reaping sub-version is preserved opaquely.
   */
  updateReaping(idOrAlias, reaping) {
    return this.#mutationQueue.run(async () => {
      this.#assertOpen()
      const job = this.#find(idOrAlias)
      if (!job) return undefined
      this.#assertLegacyJob(job)
      const existing = job.reaping
      const futureVersion = [existing, reaping].some(
        (value) => Number.isInteger(value?.schemaVersion) && value.schemaVersion > 1
      )
      if (futureVersion) {
        const error = new Error(
          "A future reaping sub-version is preserved as opaque JSON and cannot be modified"
        )
        error.code = "ERR_REAPING_UNSUPPORTED_VERSION"
        throw error
      }
      job.reaping = mergeReaping(existing, reaping)
      // Reaping is internal runner evidence. It is durable and revisioned, but it
      // is not a lifecycle change: the public `updatedAt` stays where it was and
      // no listener fires, so no watch frame, scoped status hash, TUI refresh, or
      // waiter moves for evidence the public contract does not expose.
      this.#commit(job, Number.isFinite(job.updatedAt) ? job.updatedAt : this.now(), {
        notify: false,
      })
      return this.#jobs.get(job.id)
    })
  }

  /**
   * Only a trusted host result writer may create or extend typed result fields.
   * Retries are idempotent by content hash; a conflicting retry may fill missing
   * fields but never overwrite present ones. Legacy summaries remain a separate
   * projection and never merge into typed content.
   */
  recordResult(idOrAlias, input, { writer, attemptId } = {}) {
    return this.#mutationQueue.run(async () => {
      this.#assertOpen()
      const job = this.#find(idOrAlias)
      if (!job) return undefined
      if (job.launch !== undefined) {
        if (typeof attemptId !== "string" || job.launch.hostAttemptId !== attemptId) {
          throw new LaunchError(
            LAUNCH_ERROR_CODES.ATTEMPT_CONFLICT,
            "A launch-bound result requires the bound event attempt identity",
            { jobId: job.id, attemptId }
          )
        }
      } else if (attemptId !== undefined) {
        throw new LaunchError(
          LAUNCH_ERROR_CODES.ATTEMPT_CONFLICT,
          "A result attempt cannot be supplied for a job without a launch attempt",
          { jobId: job.id, attemptId }
        )
      }
      assertTrustedResultWriter(writer, job)
      if (job.result !== undefined && isFutureJobResult(job.result)) {
        const error = new Error(
          "A future job result sub-version is preserved as opaque JSON and cannot be modified"
        )
        error.code = "ERR_RESULT_UNSUPPORTED_VERSION"
        throw error
      }

      const projection = {
        executionState: job.executionState,
        ...(job.resultSummary === undefined ? {} : { resultSummary: job.resultSummary }),
      }
      const incoming = buildJobResult(input, {
        legacyProjection: job.result?.legacyProjection ?? projection,
      })
      let next
      if (job.result !== undefined) {
        if (job.result.contentHash === incoming.contentHash) return job
        next = mergeJobResults(job.result, incoming)
        if (next === job.result) return job
      } else {
        next = incoming
      }

      const wasTerminal = isTerminalState(job.executionState)
      if (this.#usesCandidateProtocol(job.parentSessionId)) {
        const snapshot = this.#candidateSnapshot(job.parentSessionId)
        const target = snapshot.jobs.find((entry) => entry.id === job.id)
        const timestamp = this.now()
        target.result = next
        if (wasTerminal) {
          const parent = snapshot.parents.find(
            (entry) => entry.parentSessionId === job.parentSessionId
          )
          appendDelivery(snapshot, parent, target, "result-backfill", timestamp)
        }
        snapshot.revision = this.#revision + 1
        target.revision = snapshot.revision
        target.updatedAt = timestamp
        await this.#commitCandidate(snapshot, { jobIds: [job.id] })
        return this.#jobs.get(job.id)
      }

      job.result = next
      const timestamp = this.now()
      // A later typed result must reach the model even when the legacy summary was
      // already delivered; execution state never revives.
      if (wasTerminal) job.notificationState = "pending"
      this.#commit(job, timestamp)
      return this.#jobs.get(job.id)
    })
  }

  /**
   * Trusted legacy adoption assigns this physical profile's pre-existing v2 jobs
   * to its single profile id. Adoption never creates an artifact owner; it only
   * makes the job visible to an invocation bound to this profile.
   */
  adoptLegacyJobs({ profileId = this.#profileId, host } = {}) {
    return this.#mutationQueue.run(async () => {
      this.#assertOpen()
      if (typeof profileId !== "string" || profileId.length === 0) {
        throw new TypeError("adoptLegacyJobs requires a profileId")
      }
      if (!this.#hasDurableStore()) return []
      const eligible = this.list().filter(
        (job) => job.profileId === undefined && (host === undefined || job.host === host)
      )
      if (eligible.length === 0) return []
      const snapshot = this.snapshot()
      const adopted = new Set(eligible.map((job) => job.id))
      const timestamp = this.now()
      for (const job of snapshot.jobs) {
        if (!adopted.has(job.id)) continue
        job.profileId = profileId
        job.updatedAt = timestamp
      }
      snapshot.revision = this.#revision + 1
      for (const job of snapshot.jobs) {
        if (adopted.has(job.id)) job.revision = snapshot.revision
      }
      await this.#commitCandidate(snapshot, { jobIds: [...adopted] })
      this.#profileId ??= profileId
      return [...adopted]
    })
  }

  markInjected(ids) {
    this.#assertOpen()
    const jobs = []
    for (const id of ids) {
      const job = this.#find(id)
      this.#assertLegacyJob(job)
      jobs.push(job)
    }
    for (const job of jobs) {
      if (job?.notificationState !== "pending") continue

      job.notificationState = "injected"
      this.#commit(job)
    }
  }

  observePresentedOutcomes(parentSessionId, entries) {
    this.#assertOpen()
    this.#assertLegacyParent(parentSessionId)
    const presented = []

    for (const entry of entries) {
      const job = this.#matchPresentedOutcome(parentSessionId, entry)
      if (!job || (job.notificationState !== "pending" && job.notificationState !== "injected")) {
        continue
      }
      if (job.notificationState === "pending") {
        job.notificationState = "injected"
        this.#commit(job)
      }
      presented.push({ jobId: job.id, fingerprint: entry.fingerprint })
    }

    return presented
  }

  acknowledgePresentedOutcomes(parentSessionId, entries) {
    this.#assertOpen()
    this.#assertLegacyParent(parentSessionId)
    const acknowledged = []

    for (const entry of entries) {
      const job = this.#matchPresentedOutcome(parentSessionId, entry)
      if (!job || job.notificationState !== "injected") continue

      job.notificationState = "acknowledged"
      this.#commit(job)
      acknowledged.push({ jobId: job.id, fingerprint: entry.fingerprint })
    }

    return acknowledged
  }

  /**
   * Roll back a heuristic acknowledgement whose durable confirmation failed.
   *
   * Only the exact transition this runtime just made is reversible: a
   * fingerprint-matched record in one parent that is currently `acknowledged`
   * goes back to `injected`. Pending records, other parents, and terminal
   * execution are untouched. The caller remains responsible for clearing its own
   * presented evidence, and a repeated rollback is a no-op.
   */
  restorePresentedOutcomes(parentSessionId, entries) {
    this.#assertOpen()
    this.#assertLegacyParent(parentSessionId)
    const restored = []
    for (const entry of entries ?? []) {
      const job = this.#matchPresentedOutcome(parentSessionId, entry)
      if (!job || job.notificationState !== "acknowledged") continue
      job.notificationState = "injected"
      this.#commit(job)
      restored.push({ jobId: job.id, fingerprint: entry.fingerprint })
    }
    return restored
  }

  acknowledgeInjected(parentSessionId) {
    this.#assertOpen()
    this.#assertLegacyParent(parentSessionId)
    for (const job of this.list({ parentSessionId })) {
      if (job.notificationState !== "injected") continue

      job.notificationState = "acknowledged"
      this.#commit(job)
    }
  }

  async reconcile({ query } = {}) {
    this.#assertOpen()
    if (typeof query !== "function") throw new TypeError("query must be a function")
    const activeJobs = this.list().filter(
      (job) => job.executionState === "running" || job.executionState === "cancelling"
    )

    for (const job of activeJobs) {
      const outcome = await query(job)
      if (outcome?.kind === "active") continue

      if (outcome?.kind === "terminal") {
        if (this.#usesCandidateProtocol(job.parentSessionId)) {
          await this.appendSemanticEvent({ type: "terminal", idOrAlias: job.id, ...outcome })
        } else {
          this.markTerminal(job.id, outcome)
        }
        continue
      }

      if (outcome?.kind === "missing" || outcome?.kind === "unreadable") {
        const observation = {
          state: "interrupted",
          error: recoveryError(outcome.kind, outcome.reason),
        }
        if (this.#usesCandidateProtocol(job.parentSessionId)) {
          await this.appendSemanticEvent({
            type: "terminal",
            idOrAlias: job.id,
            ...observation,
          })
        } else {
          this.markTerminal(job.id, observation)
        }
        continue
      }

      throw new TypeError(`Invalid reconciliation outcome for job ${job.id}`)
    }

    await this.flush()
  }

  prune({ maxAcknowledged = 100 } = {}) {
    this.#assertOpen()
    if (!Number.isInteger(maxAcknowledged) || maxAcknowledged < 0) {
      throw new RangeError("maxAcknowledged must be a non-negative integer")
    }

    const pruneCandidate = () =>
      this.#enqueueCandidate(async () => {
        this.#assertOpen()
        this.#assertCandidateWritable()
        const { snapshot, removed, changed } = this.#createRetentionPlan(maxAcknowledged)
        if (!changed) return removed
        await this.#commitCandidate(snapshot)
        return removed
      })

    // Legacy parents retain their synchronous return when the shared profile
    // queue is idle. If an artifact/Board mutation is already admitted, the
    // same call returns a Promise and runs only after that mutation settles.
    if (!this.#requiresCandidateQueue()) {
      return this.#mutationQueue.runSyncWhenIdle(() => {
        this.#assertOpen()
        if (this.#requiresCandidateQueue()) return pruneCandidate()
        const { snapshot, removed, changed } = this.#createRetentionPlan(maxAcknowledged)
        if (!changed) return removed
        this.#installCandidateSnapshot(snapshot)
        this.#persist(snapshot)
        for (const listener of [...this.#listeners]) listener({ revision: this.#revision })
        return removed
      })
    }

    return this.#mutationQueue.run(async () => {
      this.#assertOpen()
      this.#assertCandidateWritable()
      return pruneCandidate()
    })
  }

  #createRetentionPlan(maxAcknowledged) {
    const eligible = this.list()
      .filter(
        (job) =>
          isTerminalState(job.executionState) &&
          job.notificationState === "acknowledged" &&
          this.#jobCanBePruned(job)
      )
      .sort(
        (left, right) =>
          right.updatedAt - left.updatedAt ||
          right.revision - left.revision ||
          left.id.localeCompare(right.id)
      )
    const removed = eligible.slice(maxAcknowledged).reverse()
    const removedJobIds = new Set(removed.map((job) => job.id))
    const snapshot = this.snapshot()
    snapshot.jobs = snapshot.jobs.filter((job) => !removedJobIds.has(job.id))

    const removedEventIds = new Set()
    for (const job of snapshot.jobs) {
      const deliveries = snapshot.deliveries.filter((delivery) => delivery.jobId === job.id)
      for (const delivery of deliveries) {
        if (
          delivery.semanticRevision === job.semanticRevision ||
          delivery.semanticRevision === job.outcomeRevision
        ) {
          continue
        }
        if (
          delivery.state === "acknowledged" ||
          hasValidSupersession(delivery, snapshot.deliveries)
        ) {
          removedEventIds.add(delivery.eventId)
        }
      }
    }
    for (const delivery of snapshot.deliveries) {
      if (
        !removedEventIds.has(delivery.eventId) &&
        removedEventIds.has(delivery.supersededByEventId)
      ) {
        removedEventIds.delete(delivery.supersededByEventId)
      }
    }

    snapshot.deliveries = snapshot.deliveries.filter(
      (delivery) => !removedJobIds.has(delivery.jobId) && !removedEventIds.has(delivery.eventId)
    )
    if (removed.length > 0) {
      const prunedAt = this.now()
      snapshot.tombstones.push(...removed.map((job) => createRetentionTombstone(job, prunedAt)))
    }
    const changed = removed.length > 0 || removedEventIds.size > 0
    if (changed) snapshot.revision = this.#revision + 1
    return { snapshot, removed, changed }
  }

  #jobCanBePruned(job) {
    if (job.launch?.launchKey !== undefined) {
      const expiresAt = job.launch.expiresAt
      if (!Number.isFinite(expiresAt) || expiresAt > this.now()) return false
    }
    const deliveries = this.#deliveries.filter((delivery) => delivery.jobId === job.id)
    if (deliveries.length === 0) return true
    const latestOutcome = deliveries.find(
      (delivery) => delivery.semanticRevision === job.outcomeRevision
    )
    if (latestOutcome?.state !== "acknowledged") return false
    return deliveries.every(
      (delivery) =>
        delivery.state === "acknowledged" || hasValidSupersession(delivery, this.#deliveries)
    )
  }

  get(idOrAlias) {
    return this.#find(idOrAlias)
  }

  list({ parentSessionId } = {}) {
    const jobs = [...this.#jobs.values()]
    if (parentSessionId === undefined) return jobs
    return jobs.filter((job) => job.parentSessionId === parentSessionId)
  }

  listPendingOutcomes(parentSessionId) {
    return this.list({ parentSessionId }).filter((job) => job.notificationState === "pending")
  }

  captureCurrentDelivery(parentSessionId) {
    this.#assertOpen()
    this.#assertLegacyParent(parentSessionId)
    const active = []
    const outcomes = []

    for (const job of this.list({ parentSessionId })) {
      if (job.executionState === "running" || job.executionState === "cancelling") {
        active.push(structuredClone(job))
        continue
      }
      if (
        !isTerminalState(job.executionState) ||
        (job.notificationState !== "pending" && job.notificationState !== "injected")
      ) {
        continue
      }
      const capturedJob = structuredClone(job)
      outcomes.push({
        job: capturedJob,
        fingerprint: fingerprintCurrentOutcome(capturedJob),
      })
    }

    return { active, outcomes }
  }

  snapshot() {
    return structuredClone({
      version: 2,
      revision: this.#revision,
      jobs: this.list(),
      parents: [...this.#parents.values()],
      deliveries: this.#deliveries,
      checkpoints: this.#checkpoints,
      tombstones: this.#tombstones,
    })
  }

  exportLegacySnapshot() {
    const jobs = this.list().map((job) => {
      if (job.error === undefined) return job
      return { ...job, error: normalizeEventError(job.error) }
    })
    const snapshot = structuredClone({
      revision: this.#revision,
      jobs,
      deliveries: this.#deliveries,
    })
    const exported = {
      version: 1,
      revision: snapshot.revision,
      jobs: snapshot.jobs.map((job) => {
        const { semanticRevision, outcomeRevision, ...legacyJob } = job
        if (outcomeRevision !== undefined) {
          const outcome = snapshot.deliveries.find(
            (delivery) => delivery.jobId === job.id && delivery.semanticRevision === outcomeRevision
          )
          legacyJob.notificationState =
            outcome?.state === "acknowledged" ? "acknowledged" : "pending"
        }
        return legacyJob
      }),
    }
    canonicalJson(exported)
    return exported
  }

  #candidateSnapshot(parentSessionId) {
    const jobs = this.list().map((job) => {
      if (job.parentSessionId !== parentSessionId || job.error === undefined) return job
      return { ...job, error: normalizeEventError(job.error) }
    })
    return structuredClone({
      version: 2,
      revision: this.#revision,
      jobs,
      parents: [...this.#parents.values()],
      deliveries: this.#deliveries,
      checkpoints: this.#checkpoints,
      tombstones: this.#tombstones,
    })
  }

  getParentProtocol(parentSessionId) {
    const parent = this.#parents.get(parentSessionId)
    return parent === undefined ? undefined : structuredClone(parent)
  }

  listSemanticEvents(parentSessionId) {
    return this.#deliveries
      .filter((delivery) => delivery.parentSessionId === parentSessionId)
      .map((delivery) => structuredClone(delivery))
      .sort((left, right) => left.semanticRevision - right.semanticRevision)
  }

  prepareCheckpoint(parentSessionId) {
    return this.#enqueueCandidate(async () => {
      this.#assertOpen()
      this.#assertCandidateWritable()
      this.#assertCandidateParent(parentSessionId)

      const snapshot = this.snapshot()
      const parent = snapshot.parents.find((entry) => entry.parentSessionId === parentSessionId)
      if (parent.checkpointSequence >= Number.MAX_SAFE_INTEGER) {
        throw new RangeError(`Cannot advance checkpoint sequence for ${parentSessionId}`)
      }
      parent.checkpointSequence += 1
      snapshot.revision = this.#revision + 1
      const prepared = buildCheckpoint({
        snapshot,
        parentSessionId,
        checkpointSequence: parent.checkpointSequence,
        createdAt: this.now(),
      })
      snapshot.checkpoints.push(prepared.record)
      await this.#commitCandidate(snapshot)
      return prepared
    })
  }

  reopenForRevert({ parentSessionId, eventIds, ambiguous } = {}) {
    return this.#enqueueCandidate(async () => {
      this.#assertOpen()
      this.#assertCandidateWritable()
      this.#assertCandidateParent(parentSessionId)
      if (ambiguous !== undefined && typeof ambiguous !== "boolean") {
        throw new TypeError("ambiguous must be a boolean when present")
      }
      if (
        eventIds !== undefined &&
        (!Array.isArray(eventIds) || eventIds.some((eventId) => !isNonEmptyString(eventId)))
      ) {
        throw new TypeError("eventIds must be an array of non-empty strings")
      }

      const requested = new Set(eventIds)
      const affected = this.#deliveries.filter(
        (delivery) =>
          delivery.parentSessionId === parentSessionId &&
          (ambiguous === true || requested.has(delivery.eventId))
      )
      if (affected.length === 0) return []
      const affectedIds = new Set(affected.map((delivery) => delivery.eventId))
      const affectedJobIds = new Set(affected.map((delivery) => delivery.jobId))
      const snapshot = this.#candidateSnapshot(parentSessionId)
      const timestamp = this.now()

      for (const delivery of snapshot.deliveries) {
        if (!affectedIds.has(delivery.eventId)) continue
        if (delivery.generation >= Number.MAX_SAFE_INTEGER) {
          throw new RangeError(`Cannot advance generation for ${delivery.eventId}`)
        }
        delivery.generation += 1
        delete delivery.supersededByEventId
        for (const segment of delivery.segments) {
          const current = segment.attempts.find(
            (attempt) => attempt.attemptId === segment.currentAttemptId
          )
          segment.attempts = current ? [{ ...current, invalidatedAt: timestamp }] : []
          delete segment.currentAttemptId
          delete segment.retryBarrier
          segment.state = "pending"
        }
        updateDeliveryProjection(snapshot, delivery)
      }
      for (const jobId of affectedJobIds) revalidateSupersession(snapshot, jobId)

      snapshot.revision = this.#revision + 1
      await this.#commitCandidate(snapshot)
      return this.#deliveries
        .filter((delivery) => affectedIds.has(delivery.eventId))
        .sort((left, right) => left.semanticRevision - right.semanticRevision)
        .map((delivery) => structuredClone(delivery))
    })
  }

  prepareAttempt(input) {
    return this.#enqueueCandidate(async () => {
      this.#assertOpen()
      this.#assertCandidateWritable()
      this.#assertCandidateParent(input?.parentSessionId)

      const selected = findDeliverySegment(
        this.#deliveries,
        input?.parentSessionId,
        input?.eventId,
        input?.segmentIndex
      )
      if (!selected || !this.#segmentCanPrepare(selected)) return null
      const { delivery, segment } = selected
      const redeliveryOf = input.redeliveryOf ?? null
      if (redeliveryOf !== null && redeliveryOf !== segment.currentAttemptId) return null
      const duplicate = this.#deliveries.some((event) =>
        event.segments.some((entry) =>
          entry.attempts.some((attempt) => attempt.attemptId === input.attemptId)
        )
      )
      if (duplicate) return null

      const rendered = renderEventSegment({
        delivery,
        segmentIndex: input.segmentIndex,
        attemptId: input.attemptId,
        redeliveryOf,
      })
      const snapshot = this.#candidateSnapshot(input.parentSessionId)
      const target = findDeliverySegment(
        snapshot.deliveries,
        input.parentSessionId,
        input.eventId,
        input.segmentIndex
      )
      const retainedAttempts = target.segment.attempts.filter(
        (attempt) => attempt.acknowledgedAt !== undefined
      )
      for (const attempt of target.segment.attempts) {
        if (attempt.acknowledgedAt === undefined) {
          attempt.replacedByAttemptId = input.attemptId
        }
      }
      target.segment.attempts = [
        ...retainedAttempts,
        {
          attemptId: input.attemptId,
          segmentIndex: input.segmentIndex,
          payloadHash: rendered.payloadHash,
          admission: "prepared",
        },
      ]
      target.segment.currentAttemptId = input.attemptId
      target.segment.state = "pending"
      delete target.segment.retryBarrier
      updateDeliveryProjection(snapshot, target.delivery)
      snapshot.revision = this.#revision + 1
      await this.#commitCandidate(snapshot)
      return {
        text: rendered.text,
        payloadHash: rendered.payloadHash,
        generation: target.delivery.generation,
      }
    })
  }

  recordAdmission(input) {
    return this.#enqueueCandidate(async () => {
      this.#assertOpen()
      this.#assertCandidateWritable()
      this.#assertCandidateParent(input?.parentSessionId)
      const outcome = input?.outcome
      if (!outcome || !["admitted", "unknown", "failed"].includes(outcome.status)) {
        throw new TypeError("outcome must be admitted, unknown, or failed")
      }
      if (outcome.status === "admitted" && !isNonEmptyString(outcome.messageId)) {
        throw new TypeError("admitted outcome requires a non-empty messageId")
      }

      const selected = findDeliverySegment(
        this.#deliveries,
        input.parentSessionId,
        input.eventId,
        input.segmentIndex
      )
      if (!selected) return
      const { delivery, segment } = selected
      if (
        delivery.state === "acknowledged" ||
        delivery.supersededByEventId !== undefined ||
        segment.state === "acknowledged" ||
        segment.currentAttemptId !== input.attemptId
      ) {
        return
      }
      const attempt = segment.attempts.find((entry) => entry.attemptId === segment.currentAttemptId)
      if (
        !attempt ||
        attempt.replacedByAttemptId !== undefined ||
        attempt.invalidatedAt !== undefined
      ) {
        return
      }
      if (outcome.status === "failed" && segment.retryBarrier?.kind === "capacity") return

      let nextAdmission = attempt.admission
      let nextMessageId = attempt.messageId
      let ordinaryBarrier
      if (outcome.status === "unknown") {
        if (attempt.admission === "prepared") nextAdmission = "unknown"
      } else if (outcome.status === "admitted") {
        if (
          (attempt.admission === "prepared" ||
            attempt.admission === "unknown" ||
            attempt.admission === "admitted") &&
          (attempt.messageId === undefined || attempt.messageId === outcome.messageId)
        ) {
          nextAdmission = "admitted"
          nextMessageId = outcome.messageId
        }
      } else if (
        (attempt.admission === "prepared" || attempt.admission === "unknown") &&
        attempt.deliveredAt === undefined
      ) {
        nextAdmission = "failed"
        nextMessageId = undefined
        ordinaryBarrier = {
          kind: "ordinary-failure",
          failedAttemptId: attempt.attemptId,
          payloadHash: attempt.payloadHash,
        }
      }
      if (
        nextAdmission === attempt.admission &&
        nextMessageId === attempt.messageId &&
        ordinaryBarrier === undefined
      ) {
        return
      }

      const snapshot = this.#candidateSnapshot(input.parentSessionId)
      const target = findDeliverySegment(
        snapshot.deliveries,
        input.parentSessionId,
        input.eventId,
        input.segmentIndex
      )
      const targetAttempt = target.segment.attempts.find(
        (entry) => entry.attemptId === input.attemptId
      )
      targetAttempt.admission = nextAdmission
      if (nextMessageId === undefined) delete targetAttempt.messageId
      else targetAttempt.messageId = nextMessageId
      if (ordinaryBarrier) target.segment.retryBarrier = ordinaryBarrier
      updateDeliveryProjection(snapshot, target.delivery)
      snapshot.revision = this.#revision + 1
      await this.#commitCandidate(snapshot)
    })
  }

  markSegmentDelivered(identity) {
    return this.#enqueueCandidate(async () => {
      this.#assertOpen()
      this.#assertCandidateWritable()
      const matched = this.#matchCurrentIdentity(identity)
      if (!matched) return false
      const { delivery, segment, attempt } = matched
      if (attempt.admission === "failed") return false
      if (segment.state === "injected" && attempt.deliveredAt !== undefined) return true

      const snapshot = this.#candidateSnapshot(identity.parentSessionId)
      const target = findDeliverySegment(
        snapshot.deliveries,
        identity.parentSessionId,
        identity.eventId,
        identity.segmentIndex
      )
      const targetAttempt = target.segment.attempts.find(
        (entry) => entry.attemptId === identity.attemptId
      )
      if (targetAttempt.messageId === undefined) {
        targetAttempt.messageId = identity.messageId
        if (targetAttempt.admission === "prepared") targetAttempt.admission = "admitted"
      }
      targetAttempt.deliveredAt = this.now()
      target.segment.state = "injected"
      updateDeliveryProjection(snapshot, target.delivery)
      snapshot.revision = this.#revision + 1
      await this.#commitCandidate(snapshot)
      return true
    })
  }

  acknowledgeSegmentAttempt(identity) {
    return this.#enqueueCandidate(async () => {
      this.#assertOpen()
      this.#assertCandidateWritable()
      if (
        !identity?.proof ||
        !isNonEmptyString(identity.proof.hashAlgorithm) ||
        !isNonEmptyString(identity.proof.requestHash)
      ) {
        return false
      }
      const matched = this.#matchCurrentIdentity(identity)
      if (!matched) return false
      const { segment, attempt } = matched
      if (segment.state !== "injected" || attempt.deliveredAt === undefined) return false

      const snapshot = this.#candidateSnapshot(identity.parentSessionId)
      const target = findDeliverySegment(
        snapshot.deliveries,
        identity.parentSessionId,
        identity.eventId,
        identity.segmentIndex
      )
      const targetAttempt = target.segment.attempts.find(
        (entry) => entry.attemptId === identity.attemptId
      )
      targetAttempt.acknowledgedAt = this.now()
      target.segment.attempts = [targetAttempt]
      target.segment.state = "acknowledged"
      delete target.segment.retryBarrier
      updateDeliveryProjection(snapshot, target.delivery)
      if (target.delivery.state === "acknowledged") {
        revalidateSupersession(snapshot, target.delivery.jobId)
      }
      snapshot.revision = this.#revision + 1
      await this.#commitCandidate(snapshot)
      return true
    })
  }

  beginRecoveryPass(parentSessionId, options) {
    return this.#enqueueCandidate(async () => {
      this.#assertOpen()
      this.#assertCandidateWritable()
      if (!RECOVERY_TRIGGERS.has(options?.trigger)) return []
      this.#assertCandidateParent(parentSessionId)
      const context = {
        modelRef: options.modelRef,
        hostVersion: options.hostVersion,
        compactionEpoch: options.compactionEpoch,
      }
      for (const [field, value] of Object.entries(context)) {
        if (!isNonEmptyString(value)) throw new TypeError(`${field} must be a non-empty string`)
      }
      const unresolvedAttemptIds = options.unresolvedAttemptIds ?? []
      if (
        !Array.isArray(unresolvedAttemptIds) ||
        unresolvedAttemptIds.some((attemptId) => !isNonEmptyString(attemptId))
      ) {
        throw new TypeError("unresolvedAttemptIds must be an array of non-empty strings")
      }
      const unresolved = new Set(unresolvedAttemptIds)

      const snapshot = this.#candidateSnapshot(parentSessionId)
      let cleared = false
      for (const delivery of snapshot.deliveries) {
        if (
          delivery.parentSessionId !== parentSessionId ||
          delivery.state === "acknowledged" ||
          delivery.supersededByEventId !== undefined
        ) {
          continue
        }
        for (const segment of delivery.segments) {
          const barrier = segment.retryBarrier
          if (!barrier) continue
          if (
            barrier.kind === "ordinary-failure" ||
            (barrier.kind === "capacity" &&
              capacityContextChanged(options.trigger, barrier, context))
          ) {
            delete segment.retryBarrier
            cleared = true
          }
        }
      }
      if (cleared) {
        snapshot.revision = this.#revision + 1
        await this.#commitCandidate(snapshot)
      }

      const work = []
      const events = this.#deliveries
        .filter((delivery) => delivery.parentSessionId === parentSessionId)
        .sort((left, right) => left.semanticRevision - right.semanticRevision)
      for (const delivery of events) {
        if (delivery.state === "acknowledged" || delivery.supersededByEventId !== undefined) {
          continue
        }
        const segment = delivery.segments.find((entry) => entry.state !== "acknowledged")
        if (!segment || segment.retryBarrier) continue
        if (segment.currentAttemptId && unresolved.has(segment.currentAttemptId)) continue
        work.push({
          eventId: delivery.eventId,
          segmentIndex: segment.index,
          generation: delivery.generation,
        })
      }
      return work
    })
  }

  blockCurrentAttempt(identity, barrier) {
    return this.#enqueueCandidate(async () => {
      this.#assertOpen()
      this.#assertCandidateWritable()
      if (!barrier || (barrier.kind !== "ordinary-failure" && barrier.kind !== "capacity")) {
        throw new TypeError("barrier kind must be ordinary-failure or capacity")
      }
      for (const field of ["modelRef", "hostVersion", "compactionEpoch"]) {
        if (barrier.kind === "capacity" && !isNonEmptyString(barrier[field])) {
          throw new TypeError(`capacity barrier requires ${field}`)
        }
        if (barrier[field] !== undefined && !isNonEmptyString(barrier[field])) {
          throw new TypeError(`${field} must be a non-empty string when present`)
        }
      }
      const matched = this.#matchCurrentIdentity(identity, { allowMissingMessage: true })
      if (!matched || matched.attempt.admission === "prepared") return
      if (
        barrier.kind === "ordinary-failure" &&
        matched.segment.retryBarrier?.kind === "capacity"
      ) {
        return
      }
      const nextBarrier = {
        kind: barrier.kind,
        failedAttemptId: identity.attemptId,
        payloadHash: identity.payloadHash,
      }
      for (const field of ["modelRef", "hostVersion", "compactionEpoch"]) {
        if (barrier[field] !== undefined) nextBarrier[field] = barrier[field]
      }
      if (
        matched.segment.retryBarrier &&
        canonicalJson(matched.segment.retryBarrier) === canonicalJson(nextBarrier)
      ) {
        return
      }

      const snapshot = this.#candidateSnapshot(identity.parentSessionId)
      const target = findDeliverySegment(
        snapshot.deliveries,
        identity.parentSessionId,
        identity.eventId,
        identity.segmentIndex
      )
      target.segment.retryBarrier = nextBarrier
      snapshot.revision = this.#revision + 1
      await this.#commitCandidate(snapshot)
      if (barrier.kind === "capacity") this.#recordCapacityDiagnostic(identity)
    })
  }

  subscribe(listener) {
    if (typeof listener !== "function") throw new TypeError("listener must be a function")
    this.#listeners.add(listener)
    let subscribed = true

    return () => {
      if (!subscribed) return
      subscribed = false
      this.#listeners.delete(listener)
    }
  }

  async flush() {
    await this.#observedWrites
    try {
      await this.#store?.flush()
    } catch (error) {
      this.#recordPersistenceFailure(error, "flush")
    }
    if (this.#persistenceFailure) throw this.#persistenceFailure
  }

  close() {
    if (this.#closePromise) return this.#closePromise
    this.#closed = true
    this.#closePromise = (async () => {
      try {
        await this.#store?.close()
      } catch (error) {
        this.#recordPersistenceFailure(error, "close")
      }
      await this.#observedWrites
      if (this.#persistenceFailure) throw this.#persistenceFailure
    })()
    return this.#closePromise
  }

  #enqueueCandidate(operation) {
    const result = this.#candidateTail.then(operation)
    this.#candidateTail = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  async #appendLaunch(launch) {
    this.#assertCandidateParent(launch.parentSessionId)
    assertNotPruned(this.#tombstones, launch)
    const key = hostTaskKey(launch.host, launch.hostTaskId)
    const existingId = this.#hostTaskIndex.get(key)
    if (existingId !== undefined) return { job: this.#jobs.get(existingId) }

    const snapshot = this.#candidateSnapshot(launch.parentSessionId)
    const timestamp = this.now()
    const id = this.#idGenerator()
    const names = new Set(snapshot.jobs.flatMap((job) => [job.id, job.alias]))
    if (names.has(id)) throw new Error(`Duplicate job ID: ${id}`)
    assertNotPruned(snapshot.tombstones, { jobId: id })
    const { alias, counter } = this.#nextCandidateAlias(launch.agent, snapshot.jobs)
    try {
      assertNotPruned(snapshot.tombstones, { alias })
    } catch (error) {
      this.#aliasCounter = counter
      throw error
    }
    const job = createJobRecord(
      {
        ...launch,
        ...(this.#profileId === undefined ? {} : { profileId: this.#profileId }),
        ...(launch.launch === undefined
          ? {
              launch: {
                schemaVersion: 1,
                hostAttemptId: launch.hostTaskId,
                admission: "admitted",
                binding: "host-assigned",
                admittedAt: timestamp,
              },
            }
          : {}),
      },
      { id, alias, timestamp }
    )
    snapshot.jobs.push(job)
    const parent = snapshot.parents.find(
      (entry) => entry.parentSessionId === launch.parentSessionId
    )
    const event = appendDelivery(snapshot, parent, job, "launched", timestamp)
    snapshot.revision = this.#revision + 1
    job.revision = snapshot.revision
    job.updatedAt = timestamp

    await this.#commitCandidate(snapshot, { jobIds: [id], aliasCounter: counter })
    return { job: this.#jobs.get(id), event: structuredClone(event) }
  }

  async #appendCancellation(idOrAlias) {
    const existing = this.#find(idOrAlias)
    if (!existing) return { job: existing }
    this.#assertCandidateParent(existing.parentSessionId)
    if (existing.executionState !== "running") return { job: existing }

    const snapshot = this.#candidateSnapshot(existing.parentSessionId)
    const job = snapshot.jobs.find((entry) => entry.id === existing.id)
    const parent = snapshot.parents.find(
      (entry) => entry.parentSessionId === existing.parentSessionId
    )
    const timestamp = this.now()
    job.executionState = "cancelling"
    job.cancelRequestedAt = timestamp
    const event = appendDelivery(snapshot, parent, job, "cancelling", timestamp)
    snapshot.revision = this.#revision + 1
    job.revision = snapshot.revision
    job.updatedAt = timestamp

    await this.#commitCandidate(snapshot, { jobIds: [job.id] })
    return { job: this.#jobs.get(job.id), event: structuredClone(event) }
  }

  async #appendTerminal(input) {
    assertTerminalState(input.state)
    const existing = this.#find(input.idOrAlias)
    if (!existing) return { job: existing }
    this.#assertCandidateParent(existing.parentSessionId)

    const alreadyTerminal = isTerminalState(existing.executionState)
    if (alreadyTerminal && existing.executionState !== input.state) return { job: existing }
    const backfillResult =
      alreadyTerminal && existing.resultSummary === undefined && input.resultSummary !== undefined
    const backfillError =
      alreadyTerminal && existing.error === undefined && input.error !== undefined
    if (alreadyTerminal && !backfillResult && !backfillError) return { job: existing }

    const snapshot = this.#candidateSnapshot(existing.parentSessionId)
    const job = snapshot.jobs.find((entry) => entry.id === existing.id)
    const parent = snapshot.parents.find(
      (entry) => entry.parentSessionId === existing.parentSessionId
    )
    const timestamp = this.now()
    if (alreadyTerminal) {
      if (backfillResult) {
        job.resultSummary = input.resultSummary
        if (job.result !== undefined) {
          job.result = projectLegacyResult(job.result, {
            resultSummary: input.resultSummary,
            executionState: job.executionState,
          })
        }
      }
      if (backfillError) job.error = input.error
    } else {
      job.executionState = input.state
      job.terminalAt = timestamp
      if (input.resultSummary !== undefined) {
        job.resultSummary = input.resultSummary
        if (job.result !== undefined) {
          job.result = projectLegacyResult(job.result, {
            resultSummary: input.resultSummary,
            executionState: job.executionState,
          })
        }
      }
      if (input.error !== undefined) job.error = input.error
    }
    const kind = alreadyTerminal ? "result-backfill" : "terminal"
    const event = appendDelivery(snapshot, parent, job, kind, timestamp)
    snapshot.revision = this.#revision + 1
    job.revision = snapshot.revision
    job.updatedAt = timestamp

    await this.#commitCandidate(snapshot, { jobIds: [job.id] })
    return { job: this.#jobs.get(job.id), event: structuredClone(event) }
  }

  #nextCandidateAlias(agent, jobs) {
    const names = new Set(jobs.flatMap((job) => [job.id, job.alias]))
    const prefix = (agent || "task").slice(0, 3)
    let counter = this.#aliasCounter
    let alias
    do {
      counter += 1
      alias = `${prefix}-${counter}`
    } while (names.has(alias))
    return { alias, counter }
  }

  async #commitCandidate(snapshot, { jobIds = [], aliasCounter } = {}) {
    validateJobSnapshot(snapshot)
    canonicalJson(snapshot)
    this.#installCandidateSnapshot(snapshot, aliasCounter)
    try {
      this.#persist(snapshot)
      await this.flush()
    } catch (error) {
      this.#candidateFailure ??= error
      throw error
    }

    const notifiedJobIds = jobIds.length > 0 ? jobIds : [undefined]
    for (const jobId of notifiedJobIds) {
      for (const listener of [...this.#listeners]) {
        listener({ revision: snapshot.revision, ...(jobId === undefined ? {} : { jobId }) })
      }
    }
  }

  #installCandidateSnapshot(snapshot, aliasCounter) {
    const jobs = new Map()
    for (const restored of snapshot.jobs) {
      const clone = structuredClone(restored)
      const existing = this.#jobs.get(restored.id)
      if (!existing) {
        jobs.set(clone.id, clone)
        continue
      }
      for (const key of Object.keys(existing)) {
        if (!Object.prototype.hasOwnProperty.call(clone, key)) delete existing[key]
      }
      Object.assign(existing, clone)
      jobs.set(existing.id, existing)
    }
    this.#jobs = jobs
    this.#hostTaskIndex.clear()
    this.#aliases.clear()
    for (const job of this.#jobs.values()) {
      this.#hostTaskIndex.set(hostTaskKey(job.host, job.hostTaskId), job.id)
      this.#aliases.set(job.alias, job.id)
    }
    this.#rebuildLaunchIndexes()
    this.#parents = new Map(
      snapshot.parents.map((parent) => [parent.parentSessionId, structuredClone(parent)])
    )
    this.#deliveries = structuredClone(snapshot.deliveries)
    this.#checkpoints = structuredClone(snapshot.checkpoints)
    this.#tombstones = structuredClone(snapshot.tombstones)
    this.#revision = snapshot.revision
    if (aliasCounter !== undefined) this.#aliasCounter = aliasCounter
  }

  #segmentCanPrepare({ delivery, segment }) {
    if (
      delivery.state === "acknowledged" ||
      delivery.supersededByEventId !== undefined ||
      segment.state === "acknowledged" ||
      segment.retryBarrier !== undefined
    ) {
      return false
    }
    return delivery.segments
      .slice(0, segment.index)
      .every((entry) => entry.state === "acknowledged")
  }

  #matchCurrentIdentity(identity, { allowMissingMessage = false } = {}) {
    if (
      !identity ||
      typeof identity !== "object" ||
      !IDENTITY_FIELDS.every((field) => hasOwn(identity, field))
    ) {
      return undefined
    }
    const selected = findDeliverySegment(
      this.#deliveries,
      identity.parentSessionId,
      identity.eventId,
      identity.segmentIndex
    )
    if (!selected) return undefined
    const { delivery, segment } = selected
    if (
      delivery.state === "acknowledged" ||
      delivery.supersededByEventId !== undefined ||
      delivery.semanticRevision !== identity.semanticRevision ||
      delivery.semanticHash !== identity.semanticHash ||
      delivery.generation !== identity.generation ||
      segment.state === "acknowledged" ||
      segment.count !== identity.segmentCount ||
      segment.currentAttemptId !== identity.attemptId
    ) {
      return undefined
    }
    const attempt = segment.attempts.find((entry) => entry.attemptId === segment.currentAttemptId)
    if (
      !attempt ||
      attempt.payloadHash !== identity.payloadHash ||
      attempt.replacedByAttemptId !== undefined ||
      attempt.invalidatedAt !== undefined
    ) {
      return undefined
    }
    if (attempt.messageId === undefined) {
      if (!allowMissingMessage && !isNonEmptyString(identity.messageId)) return undefined
      if (identity.messageId !== null && !isNonEmptyString(identity.messageId)) return undefined
    } else if (identity.messageId !== attempt.messageId) {
      return undefined
    }
    return { delivery, segment, attempt }
  }

  #recordCapacityDiagnostic(identity) {
    const message = "Synthetic event segment exceeded the host input capacity"
    const existing = this.#capacityDiagnostics.find(
      (diagnostic) =>
        diagnostic.parentSessionId === identity.parentSessionId &&
        diagnostic.eventId === identity.eventId &&
        diagnostic.segmentIndex === identity.segmentIndex
    )
    if (existing) {
      existing.occurrences += 1
      existing.lastAt = this.now()
      return
    }
    this.#capacityDiagnostics.push({
      code: "ERR_EVENT_CAPACITY",
      parentSessionId: identity.parentSessionId,
      eventId: identity.eventId,
      segmentIndex: identity.segmentIndex,
      message,
      occurrences: 1,
      lastAt: this.now(),
    })
    if (this.#capacityDiagnostics.length > 100) this.#capacityDiagnostics.shift()
  }

  #hasDurableStore() {
    return typeof this.#store?.save === "function" && typeof this.#store?.flush === "function"
  }

  #assertCandidateWritable() {
    if (!this.#hasDurableStore()) throw durableStoreError()
    if (this.#candidateFailure) throw this.#candidateFailure
  }

  #assertCandidateParent(parentSessionId) {
    if (this.#parents.get(parentSessionId)?.mode !== "candidate") {
      throw candidateProtocolError(`Parent ${parentSessionId} requires candidate activation`)
    }
  }

  #usesCandidateProtocol(parentSessionId) {
    return (
      this.#activatingParents.has(parentSessionId) ||
      this.#parents.get(parentSessionId)?.mode === "candidate"
    )
  }

  #requiresCandidateQueue() {
    return (
      this.#candidateFailure !== undefined ||
      this.#activatingParents.size > 0 ||
      [...this.#parents.values()].some((parent) => parent.mode === "candidate")
    )
  }

  #assertLegacyParent(parentSessionId) {
    if (this.#usesCandidateProtocol(parentSessionId)) {
      throw candidateProtocolError(
        `Parent ${parentSessionId} requires candidate semantic operations`
      )
    }
  }

  #assertLegacyJob(job) {
    if (job) this.#assertLegacyParent(job.parentSessionId)
  }

  #assertOpen() {
    if (this.#closed) throw new Error("JobBoard is closed")
    if (this.#maintenance) throw new Error("JobBoard is frozen for maintenance")
  }

  #restore(snapshot) {
    this.#revision = snapshot.revision
    for (const restored of snapshot.jobs) {
      const job = structuredClone(restored)
      this.#jobs.set(job.id, job)
      this.#hostTaskIndex.set(hostTaskKey(job.host, job.hostTaskId), job.id)
      this.#aliases.set(job.alias, job.id)
    }
    this.#rebuildLaunchIndexes()
    for (const restored of snapshot.parents) {
      const parent = structuredClone(restored)
      this.#parents.set(parent.parentSessionId, parent)
    }
    this.#deliveries = structuredClone(snapshot.deliveries)
    this.#checkpoints = structuredClone(snapshot.checkpoints)
    this.#tombstones = structuredClone(snapshot.tombstones)
  }

  #find(idOrAlias) {
    const id = this.#aliases.get(idOrAlias) ?? idOrAlias
    return this.#jobs.get(id)
  }

  #matchPresentedOutcome(parentSessionId, entry) {
    const job = this.#jobs.get(entry?.jobId)
    if (
      !job ||
      job.parentSessionId !== parentSessionId ||
      !isTerminalState(job.executionState) ||
      fingerprintCurrentOutcome(job) !== entry.fingerprint
    ) {
      return undefined
    }
    return job
  }

  #nextAlias(agent) {
    const prefix = (agent || "task").slice(0, 3)
    let alias
    do {
      this.#aliasCounter += 1
      alias = `${prefix}-${this.#aliasCounter}`
    } while (this.#aliases.has(alias) || this.#jobs.has(alias))
    return alias
  }

  #commit(job, timestamp = this.now(), { notify = true } = {}) {
    this.#revision += 1
    job.revision = this.#revision
    job.updatedAt = timestamp

    this.#persist()
    // Internal evidence (reaping) is durable but is not a public mutation: it
    // must not wake watch streams, TUI projections, or waiters at all.
    if (!notify) return
    for (const listener of [...this.#listeners]) {
      listener({ revision: this.#revision, jobId: job.id })
    }
  }

  #persist(snapshot = this.snapshot()) {
    if (!this.#store) return

    try {
      const observed = Promise.resolve(this.#store.save(snapshot)).catch((error) => {
        this.#recordPersistenceFailure(error, "save")
      })
      this.#observedWrites = Promise.all([this.#observedWrites, observed]).then(() => {})
    } catch (error) {
      this.#recordPersistenceFailure(error, "save")
    }
  }

  #recordPersistenceFailure(error, operation) {
    this.#persistenceFailure ??= error
    if (
      operation !== "save" &&
      this.#persistenceDiagnostics.some((diagnostic) => diagnostic.cause === error)
    ) {
      return
    }
    const message = `Job board persistence ${operation} failure: ${error.message}`
    const existing = this.#persistenceDiagnostics.find(
      (diagnostic) =>
        diagnostic.code === "ERR_JOB_BOARD_PERSIST" &&
        diagnostic.operation === operation &&
        diagnostic.message === message
    )
    if (existing) {
      existing.occurrences += 1
      existing.lastAt = this.now()
      return
    }
    this.#persistenceDiagnostics.push({
      code: "ERR_JOB_BOARD_PERSIST",
      operation,
      message,
      cause: error,
      occurrences: 1,
      lastAt: this.now(),
    })
    if (this.#persistenceDiagnostics.length > 100) this.#persistenceDiagnostics.shift()
  }
}
