import { randomUUID } from "node:crypto"

import { upgradeJobSnapshot, validateJobSnapshot } from "../storage/schema.js"
import { buildCheckpoint } from "./checkpoint.js"
import { fingerprintCurrentOutcome } from "./current-outcome.js"
import {
  buildSemanticPayload,
  canonicalJson,
  normalizeEventError,
  renderEventSegment,
} from "./event-payload.js"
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
  return {
    jobId: job.id,
    alias: job.alias,
    host: job.host,
    hostTaskId: job.hostTaskId,
    parentSessionId: job.parentSessionId,
    terminalSemanticRevision: job.semanticRevision,
    ...(job.outcomeRevision === undefined
      ? {}
      : { outcomeEventId: `${job.id}:${job.outcomeRevision}` }),
    prunedAt,
  }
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
  #closePromise
  #observedWrites = Promise.resolve()
  #persistenceFailure
  #persistenceDiagnostics = []
  #capacityDiagnostics = []
  #candidateTail = Promise.resolve()
  #candidateFailure
  #activatingParents = new Set()

  constructor({ clock, idGenerator, store } = {}) {
    this.#clock = normalizeClock(clock)
    this.#idGenerator = idGenerator || randomUUID
    this.#store = store
  }

  static async open({ store, clock, idGenerator } = {}) {
    if (typeof store?.load !== "function") {
      throw new TypeError("store must provide load()")
    }
    const snapshot = upgradeJobSnapshot(await store.load())
    const board = new JobBoard({ clock, idGenerator, store })
    board.#restore(snapshot)
    return board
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
    const job = createJobRecord(launch, { id, alias, timestamp })
    if (!this.#parents.has(launch.parentSessionId)) {
      this.#parents.set(launch.parentSessionId, createParentProtocolRecord(launch.parentSessionId))
    }
    this.#jobs.set(id, job)
    this.#hostTaskIndex.set(key, id)
    this.#aliases.set(alias, id)
    this.#commit(job, timestamp)
    return job
  }

  requestCancellation(idOrAlias) {
    this.#assertOpen()
    const job = this.#find(idOrAlias)
    this.#assertLegacyJob(job)
    if (!job || job.executionState !== "running") return job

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

    if (isTerminalState(job.executionState)) {
      if (job.executionState !== state) return job

      let backfilled = false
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
    if (error !== undefined) job.error = error
    job.terminalAt = timestamp
    this.#commit(job, timestamp)
    return job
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
    if (this.#requiresCandidateQueue()) {
      return this.#enqueueCandidate(async () => {
        this.#assertOpen()
        this.#assertCandidateWritable()
        const { snapshot, removed, changed } = this.#createRetentionPlan(maxAcknowledged)
        if (!changed) return removed
        await this.#commitCandidate(snapshot)
        return removed
      })
    }

    const { snapshot, removed, changed } = this.#createRetentionPlan(maxAcknowledged)
    if (!changed) return removed
    this.#installCandidateSnapshot(snapshot)
    this.#persist(snapshot)
    for (const listener of [...this.#listeners]) listener({ revision: this.#revision })
    return removed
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
    const job = createJobRecord(launch, { id, alias, timestamp })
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
      if (backfillResult) job.resultSummary = input.resultSummary
      if (backfillError) job.error = input.error
    } else {
      job.executionState = input.state
      job.terminalAt = timestamp
      if (input.resultSummary !== undefined) job.resultSummary = input.resultSummary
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
  }

  #restore(snapshot) {
    this.#revision = snapshot.revision
    for (const restored of snapshot.jobs) {
      const job = structuredClone(restored)
      this.#jobs.set(job.id, job)
      this.#hostTaskIndex.set(hostTaskKey(job.host, job.hostTaskId), job.id)
      this.#aliases.set(job.alias, job.id)
    }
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

  #commit(job, timestamp = this.now()) {
    this.#revision += 1
    job.revision = this.#revision
    job.updatedAt = timestamp

    this.#persist()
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
