import { createHash, randomUUID } from "node:crypto"

import { parseEventSegment, renderEventSegment } from "@omagents/core"

import { createCheckpointAdapter } from "./checkpoint-adapter.js"
import { assertCandidateHostPort } from "./host-port.js"
import {
  classifyCandidateFailure,
  readCandidateRequestMessage,
  readSuccessfulPrimaryProof,
} from "./request-proof.js"

const RECOVERY_TRIGGERS = new Set([
  "setup",
  "semantic-commit",
  "human-message",
  "compaction",
  "revert",
  "segment-ack",
  "capacity-context-change",
])
const MAX_DIAGNOSTICS = 100

function segmentKey(eventId, segmentIndex) {
  return JSON.stringify([eventId, segmentIndex])
}

function consistentValue(values) {
  const present = values.filter((value) => value !== undefined)
  if (present.length === 0 || present.some((value) => typeof value !== "string")) return null
  return present.every((value) => value === present[0]) ? present[0] : null
}

function messageText(event) {
  const message = event?.message
  let partText
  if (message?.parts !== undefined) {
    if (!Array.isArray(message.parts) || message.parts.length !== 1) return null
    const part = message.parts[0]
    if (part?.type !== "text" || typeof part.text !== "string") return null
    partText = part.text
  }
  return consistentValue([event?.text, message?.text, partText])
}

function messageId(event) {
  return consistentValue([event?.message?.id, event?.messageId, event?.messageID])
}

function eventParent(event) {
  return consistentValue([event?.sessionID, event?.parentSessionId])
}

function payloadHash(text) {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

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

function sameIdentity(left, right) {
  return IDENTITY_FIELDS.every((field) => left?.[field] === right?.[field])
}

function ownData(value, key) {
  try {
    if (value === null || typeof value !== "object") return undefined
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return descriptor && "value" in descriptor ? descriptor.value : undefined
  } catch {
    return undefined
  }
}

function snapshotFulfilledMessageId(result) {
  try {
    if (result === null || typeof result !== "object") return null
    const value = result.messageId
    return typeof value === "string" && value.length > 0 ? value : null
  } catch {
    return null
  }
}

export function createDurableV2Controller({
  board,
  host,
  storageDurable,
  idGenerator = randomUUID,
  onDiagnostic,
}) {
  if (typeof idGenerator !== "function") throw new TypeError("idGenerator must be a function")
  if (onDiagnostic !== undefined && typeof onDiagnostic !== "function") {
    throw new TypeError("onDiagnostic must be a function when present")
  }

  const parents = new Map()
  const diagnostics = new Map()
  const coreOperations = new Set()
  const checkpoints = createCheckpointAdapter({
    board,
    host,
    trackOperation: trackCoreOperation,
  })
  let disposed = false
  let nextPassId = 0

  function report(code, parentSessionId, message) {
    const key = JSON.stringify([code, parentSessionId])
    let diagnostic = diagnostics.get(key)
    if (diagnostic) {
      diagnostic.occurrences += 1
    } else {
      diagnostic = { code, parentSessionId, message, occurrences: 1 }
      diagnostics.set(key, diagnostic)
      if (diagnostics.size > MAX_DIAGNOSTICS) {
        diagnostics.delete(diagnostics.keys().next().value)
      }
    }
    try {
      onDiagnostic?.({ ...diagnostic })
    } catch {
      // Diagnostics cannot alter delivery or recovery behavior.
    }
  }

  function trackCoreOperation(operation) {
    coreOperations.add(operation)
    const settled = () => coreOperations.delete(operation)
    operation.then(settled, settled)
    return operation
  }

  function stateFor(parentSessionId) {
    let state = parents.get(parentSessionId)
    if (!state) {
      state = {
        activePass: null,
        pendingReasons: new Set(),
        pendingPreparations: [],
        lastCompactionEpoch: null,
        unresolved: new Map(),
        candidates: new Map(),
        invalidatedAttempts: new Map(),
        passId: 0,
      }
      parents.set(parentSessionId, state)
    }
    return state
  }

  function pruneUnresolved(state, parentSessionId) {
    const events = board.listSemanticEvents(parentSessionId)
    for (const [attemptId, record] of state.invalidatedAttempts) {
      const event = events.find((entry) => entry.eventId === record.eventId)
      const segment = event?.segments[record.segmentIndex]
      if (
        !event ||
        event.state === "acknowledged" ||
        event.supersededByEventId !== undefined ||
        !segment ||
        segment.state === "acknowledged" ||
        segment.currentAttemptId !== attemptId
      ) {
        state.invalidatedAttempts.delete(attemptId)
      }
    }
    for (const [key, record] of state.unresolved) {
      const event = events.find((entry) => entry.eventId === record.eventId)
      const segment = event?.segments[record.segmentIndex]
      if (
        state.invalidatedAttempts.has(record.attemptId) ||
        !event ||
        event.state === "acknowledged" ||
        event.supersededByEventId !== undefined ||
        !segment ||
        segment.state === "acknowledged" ||
        segment.retryBarrier !== undefined ||
        segment.currentAttemptId !== record.attemptId
      ) {
        state.unresolved.delete(key)
      }
    }
  }

  function identityFor(event, segmentIndex, attemptId, prepared, messageId = null) {
    return {
      parentSessionId: event.parentSessionId,
      eventId: event.eventId,
      semanticRevision: event.semanticRevision,
      semanticHash: event.semanticHash,
      segmentIndex,
      segmentCount: event.segments[segmentIndex].count,
      generation: prepared.generation,
      attemptId,
      messageId,
      payloadHash: prepared.payloadHash,
    }
  }

  function currentForRecord(parentSessionId, record) {
    const event = board
      .listSemanticEvents(parentSessionId)
      .find((entry) => entry.eventId === record.eventId)
    const segment = event?.segments[record.segmentIndex]
    if (
      !event ||
      event.state === "acknowledged" ||
      event.supersededByEventId !== undefined ||
      !segment ||
      segment.state === "acknowledged" ||
      segment.retryBarrier !== undefined ||
      segment.currentAttemptId !== record.attemptId
    ) {
      return null
    }
    const attempt = segment.attempts.find((entry) => entry.attemptId === record.attemptId)
    if (
      !attempt ||
      attempt.replacedByAttemptId !== undefined ||
      attempt.invalidatedAt !== undefined
    ) {
      return null
    }
    return {
      event,
      segment,
      attempt,
      identity: identityFor(
        event,
        record.segmentIndex,
        record.attemptId,
        { generation: event.generation, payloadHash: attempt.payloadHash },
        attempt.messageId ?? null
      ),
    }
  }

  function exactCandidateText(current, record) {
    if (typeof record.text !== "string") return null
    const envelope = parseEventSegment(record.text)
    if (!envelope) return null
    const envelopeIdentity = {
      parentSessionId: envelope.parentSessionId,
      eventId: envelope.eventId,
      semanticRevision: envelope.semanticRevision,
      semanticHash: envelope.semanticHash,
      segmentIndex: envelope.segmentIndex,
      segmentCount: envelope.segmentCount,
      generation: envelope.generation,
      attemptId: envelope.attemptId,
      messageId: current.identity.messageId,
      payloadHash: current.attempt.payloadHash,
    }
    if (!sameIdentity(envelopeIdentity, current.identity)) return null
    const rendered = renderEventSegment({
      delivery: current.event,
      segmentIndex: record.segmentIndex,
      attemptId: record.attemptId,
      redeliveryOf: envelope.redeliveryOf,
    })
    if (
      rendered.text !== record.text ||
      rendered.payloadHash !== current.attempt.payloadHash ||
      payloadHash(record.text) !== current.attempt.payloadHash
    ) {
      return null
    }
    return record.text
  }

  function reconcileUnresolved(
    state,
    parentSessionId,
    key,
    record,
    { keepUndelivered = false } = {}
  ) {
    const event = board
      .listSemanticEvents(parentSessionId)
      .find((entry) => entry.eventId === record.eventId)
    const segment = event?.segments[record.segmentIndex]
    const attempt = segment?.attempts.find((entry) => entry.attemptId === record.attemptId)
    if (
      !event ||
      event.state === "acknowledged" ||
      event.supersededByEventId !== undefined ||
      !segment ||
      segment.state === "acknowledged" ||
      segment.retryBarrier !== undefined ||
      state.invalidatedAttempts.has(record.attemptId) ||
      segment.currentAttemptId !== record.attemptId ||
      !attempt ||
      attempt.replacedByAttemptId !== undefined ||
      attempt.invalidatedAt !== undefined
    ) {
      state.unresolved.delete(key)
      return null
    }

    const delivered = attempt.deliveredAt !== undefined
    if (!keepUndelivered && !delivered) {
      state.unresolved.delete(key)
    } else {
      state.unresolved.set(key, { ...record, messageId: attempt.messageId ?? null })
    }
    return { event, segment, attempt, delivered }
  }

  async function finishInvalidatedAdmission(state, parentSessionId, key, record) {
    const invalidated = state.invalidatedAttempts.get(record.attemptId)
    if (!invalidated) return false

    const event = board
      .listSemanticEvents(parentSessionId)
      .find((entry) => entry.eventId === record.eventId)
    const segment = event?.segments[record.segmentIndex]
    const attempt = segment?.attempts.find((entry) => entry.attemptId === record.attemptId)
    if (
      event &&
      event.state !== "acknowledged" &&
      event.supersededByEventId === undefined &&
      segment &&
      segment.state !== "acknowledged" &&
      segment.currentAttemptId === record.attemptId &&
      attempt &&
      attempt.admission !== "prepared" &&
      attempt.replacedByAttemptId === undefined &&
      attempt.invalidatedAt === undefined
    ) {
      await trackCoreOperation(
        board.blockCurrentAttempt(
          identityFor(
            event,
            record.segmentIndex,
            record.attemptId,
            { generation: event.generation, payloadHash: attempt.payloadHash },
            attempt.messageId ?? null
          ),
          invalidated.barrier
        )
      )
    }
    if (!disposed) {
      if (state.unresolved.get(key)?.attemptId === record.attemptId) {
        state.unresolved.delete(key)
      }
      if (state.candidates.get(key)?.attemptId === record.attemptId) {
        state.candidates.delete(key)
      }
    }
    return true
  }

  async function admitWork(state, parentSessionId, work, context) {
    for (const selected of work) {
      if (disposed) return
      const event = board
        .listSemanticEvents(parentSessionId)
        .find((entry) => entry.eventId === selected.eventId)
      const segment = event?.segments[selected.segmentIndex]
      if (!event || !segment || event.generation !== selected.generation) continue

      const key = segmentKey(selected.eventId, selected.segmentIndex)
      state.candidates.clear()
      state.unresolved.delete(key)
      const attemptId = idGenerator()
      const prepared = await trackCoreOperation(
        board.prepareAttempt({
          parentSessionId,
          eventId: selected.eventId,
          segmentIndex: selected.segmentIndex,
          attemptId,
          redeliveryOf: segment.currentAttemptId ?? null,
        })
      )
      if (disposed) return
      if (!prepared) continue

      const record = {
        eventId: selected.eventId,
        segmentIndex: selected.segmentIndex,
        attemptId,
        messageId: null,
        text: prepared.text,
      }
      state.unresolved.set(key, record)

      let result
      try {
        result = await host.synthetic({ parentSessionId, text: prepared.text })
      } catch (error) {
        if (disposed) return
        await trackCoreOperation(
          board.recordAdmission({
            parentSessionId,
            eventId: selected.eventId,
            segmentIndex: selected.segmentIndex,
            attemptId,
            outcome: { status: "failed" },
          })
        )
        if (disposed) return
        if (await finishInvalidatedAdmission(state, parentSessionId, key, record)) return
        const current = reconcileUnresolved(state, parentSessionId, key, record)
        if (disposed || current?.delivered) return

        const failureKind = classifyCandidateFailure(error, {
          parentSessionId,
          expectedModelRef: context.modelRef,
          expectedCompactionEpoch: context.compactionEpoch,
          requestKind: "synthetic-admission",
        })
        if (failureKind === "capacity") {
          await trackCoreOperation(
            board.blockCurrentAttempt(
              identityFor(event, selected.segmentIndex, attemptId, prepared),
              {
                kind: "capacity",
                modelRef: context.modelRef,
                hostVersion: context.hostVersion,
                compactionEpoch: context.compactionEpoch,
              }
            )
          )
        } else {
          report(
            "ERR_CANDIDATE_ADMISSION",
            parentSessionId,
            "Synthetic event segment admission failed; recovery requires a later valid trigger"
          )
        }
        return
      }

      if (disposed) return
      const admittedMessageId = snapshotFulfilledMessageId(result)
      if (admittedMessageId !== null) {
        await trackCoreOperation(
          board.recordAdmission({
            parentSessionId,
            eventId: selected.eventId,
            segmentIndex: selected.segmentIndex,
            attemptId,
            outcome: { status: "admitted", messageId: admittedMessageId },
          })
        )
        if (disposed) return
        if (await finishInvalidatedAdmission(state, parentSessionId, key, record)) return
        reconcileUnresolved(state, parentSessionId, key, record, { keepUndelivered: true })
        continue
      }

      await trackCoreOperation(
        board.recordAdmission({
          parentSessionId,
          eventId: selected.eventId,
          segmentIndex: selected.segmentIndex,
          attemptId,
          outcome: { status: "unknown" },
        })
      )
      if (disposed) return
      if (await finishInvalidatedAdmission(state, parentSessionId, key, record)) return
      reconcileUnresolved(state, parentSessionId, key, record)
      return
    }
  }

  async function runPass(state, parentSessionId, reasons) {
    if (disposed) return
    if (reasons.some((reason) => reason === "revert" || reason === "compaction")) {
      state.candidates.clear()
      state.unresolved.clear()
      state.invalidatedAttempts.clear()
    }
    pruneUnresolved(state, parentSessionId)

    let context
    try {
      assertCandidateHostPort(host)
      const [modelRef, compactionEpoch] = await Promise.all([
        host.getModelRef(parentSessionId),
        host.getCompactionEpoch(parentSessionId),
      ])
      context = { modelRef, hostVersion: host.hostVersion, compactionEpoch }
      state.lastCompactionEpoch = compactionEpoch
    } catch {
      report(
        "ERR_CANDIDATE_HOST_UNSUPPORTED",
        parentSessionId,
        "Candidate recovery is paused because the supported host port is unavailable"
      )
      return
    }
    if (disposed) return

    state.passId = ++nextPassId
    const workBySegment = new Map()
    for (const trigger of reasons) {
      const work = await trackCoreOperation(
        board.beginRecoveryPass(parentSessionId, {
          trigger,
          ...context,
          unresolvedAttemptIds: [...state.unresolved.values()].map((record) => record.attemptId),
        })
      )
      if (disposed) return
      for (const selected of work) {
        workBySegment.set(segmentKey(selected.eventId, selected.segmentIndex), selected)
      }
    }
    if (workBySegment.size === 0) return
    const semanticRevisions = new Map(
      board
        .listSemanticEvents(parentSessionId)
        .map((event) => [event.eventId, event.semanticRevision])
    )
    const work = [...workBySegment.values()].sort(
      (left, right) =>
        semanticRevisions.get(left.eventId) - semanticRevisions.get(right.eventId) ||
        left.segmentIndex - right.segmentIndex
    )
    await admitWork(state, parentSessionId, work, context)
  }

  async function drain(state, parentSessionId) {
    while (!disposed && (state.pendingReasons.size > 0 || state.pendingPreparations.length > 0)) {
      const reasons = [...state.pendingReasons]
      const preparations = state.pendingPreparations
      state.pendingReasons.clear()
      state.pendingPreparations = []
      const preparedReasons = new Set()
      for (const prepare of preparations) {
        if (disposed) return
        const outcome = await prepare()
        for (const reason of outcome?.reasons || []) {
          if (RECOVERY_TRIGGERS.has(reason)) preparedReasons.add(reason)
        }
      }
      const effectiveReasons = [...new Set([...reasons, ...preparedReasons])]
      if (effectiveReasons.length > 0) {
        await runPass(state, parentSessionId, effectiveReasons)
      }
    }
  }

  function requestParentWork(parentSessionId, trigger, prepare) {
    if (disposed) return Promise.resolve()
    const state = parents.get(parentSessionId)
    if (!state) return Promise.resolve()
    if (trigger !== undefined && !RECOVERY_TRIGGERS.has(trigger)) return Promise.resolve()

    if (trigger !== undefined) state.pendingReasons.add(trigger)
    if (prepare) state.pendingPreparations.push(prepare)
    if (trigger === undefined && !prepare) return Promise.resolve()
    if (state.activePass) return state.activePass

    const activePass = drain(state, parentSessionId)
    state.activePass = activePass
    return activePass.finally(() => {
      if (state.activePass === activePass) state.activePass = null
    })
  }

  function requestPass(parentSessionId, trigger) {
    return requestParentWork(parentSessionId, trigger)
  }

  async function activate(parentSessionId) {
    if (disposed) throw new Error("Durable V2 controller is disposed")
    if (storageDurable !== true) {
      throw new Error("Candidate activation requires durable storage")
    }
    assertCandidateHostPort(host)
    const existingCandidate = board.getParentProtocol(parentSessionId)?.mode === "candidate"
    const state = stateFor(parentSessionId)
    await trackCoreOperation(board.activateCandidateParent(parentSessionId))
    if (disposed) return

    let prepare
    if (checkpoints.available()) {
      const previousEpoch = state.lastCompactionEpoch
      const epochChanged =
        previousEpoch !== null && (await host.getCompactionEpoch(parentSessionId)) !== previousEpoch
      const missingReopenBaseline =
        existingCandidate &&
        previousEpoch === null &&
        !board.snapshot().checkpoints?.some((entry) => entry.parentSessionId === parentSessionId)
      if (
        epochChanged ||
        missingReopenBaseline ||
        (await checkpoints.needsReconciliation(parentSessionId))
      ) {
        prepare = async () => {
          await checkpoints.reconcileCheckpoint(parentSessionId)
          if (!existingCandidate || disposed) return
          const [modelRef, compactionEpoch] = await Promise.all([
            host.getModelRef(parentSessionId),
            host.getCompactionEpoch(parentSessionId),
          ])
          const context = { modelRef, hostVersion: host.hostVersion, compactionEpoch }
          const changed = board.listSemanticEvents(parentSessionId).some((event) =>
            event.segments.some((segment) => {
              const barrier = segment.retryBarrier
              return (
                barrier?.kind === "capacity" &&
                ["modelRef", "hostVersion", "compactionEpoch"].some(
                  (field) => barrier[field] !== context[field]
                )
              )
            })
          )
          return { reasons: changed ? ["capacity-context-change"] : [] }
        }
      }
    }
    if (disposed) return
    await requestParentWork(parentSessionId, "setup", prepare)
  }

  async function trigger(parentSessionId, reason) {
    await requestPass(parentSessionId, reason)
  }

  async function handleCompactionCompleted(parentSessionId, epoch) {
    if (
      typeof parentSessionId !== "string" ||
      parentSessionId.length === 0 ||
      typeof epoch !== "string" ||
      epoch.length === 0
    ) {
      throw new TypeError("completed compaction requires parent and epoch strings")
    }
    if (disposed || !parents.has(parentSessionId)) return
    await requestParentWork(parentSessionId, undefined, async () => {
      if (!checkpoints.available()) {
        throw new TypeError("checkpoint instruction-entry port is unavailable")
      }
      const currentEpoch = await host.getCompactionEpoch(parentSessionId)
      if (currentEpoch !== epoch || disposed) return
      const published = await checkpoints.publishCheckpoint(parentSessionId)
      if (disposed || published?.status !== "published") return
      return { reasons: ["compaction"] }
    })
  }

  async function handleFork({ parentSessionId, forkSessionId } = {}) {
    if (typeof forkSessionId !== "string" || forkSessionId.length === 0) {
      throw new TypeError("forkSessionId must be a non-empty string")
    }
    if (
      parentSessionId !== undefined &&
      (typeof parentSessionId !== "string" || parentSessionId.length === 0)
    ) {
      throw new TypeError("parentSessionId must be a non-empty string when present")
    }
    if (disposed || storageDurable !== true || parentSessionId === forkSessionId) return
    if (
      parentSessionId !== undefined &&
      board.getParentProtocol(parentSessionId)?.mode !== "candidate"
    ) {
      return
    }
    stateFor(forkSessionId)
    await requestParentWork(forkSessionId, undefined, async () => {
      if (checkpoints.available()) {
        await checkpoints.cleanupFork(forkSessionId, parentSessionId)
      }
    })
  }

  async function handleRevert({
    parentSessionId,
    affectedEventIds,
    affectedAttemptIds,
    affectedMessageIds,
    ambiguous,
  } = {}) {
    if (typeof parentSessionId !== "string" || parentSessionId.length === 0) {
      throw new TypeError("parentSessionId must be a non-empty string")
    }
    const identities = [
      ["affectedEventIds", affectedEventIds],
      ["affectedAttemptIds", affectedAttemptIds],
      ["affectedMessageIds", affectedMessageIds],
    ]
    for (const [name, value] of identities) {
      if (
        value !== undefined &&
        (!Array.isArray(value) ||
          value.some((entry) => typeof entry !== "string" || entry.length === 0))
      ) {
        throw new TypeError(`${name} must be an array of non-empty strings`)
      }
    }
    if (ambiguous !== undefined && typeof ambiguous !== "boolean") {
      throw new TypeError("ambiguous must be a boolean when present")
    }
    if (disposed || !parents.has(parentSessionId)) return

    await requestParentWork(parentSessionId, undefined, async () => {
      const requestedEvents = new Set(affectedEventIds)
      const requestedAttempts = new Set(affectedAttemptIds)
      const requestedMessages = new Set(affectedMessageIds)
      const eventIds = new Set()
      if (ambiguous !== true) {
        for (const event of board.listSemanticEvents(parentSessionId)) {
          if (requestedEvents.has(event.eventId)) eventIds.add(event.eventId)
          for (const segment of event.segments) {
            for (const attempt of segment.attempts) {
              if (
                requestedAttempts.has(attempt.attemptId) ||
                (attempt.messageId !== undefined && requestedMessages.has(attempt.messageId))
              ) {
                eventIds.add(event.eventId)
              }
            }
          }
        }
      }

      const reopened = await trackCoreOperation(
        board.reopenForRevert({
          parentSessionId,
          eventIds: [...eventIds],
          ambiguous: ambiguous === true,
        })
      )
      if (
        !disposed &&
        checkpoints.available() &&
        (await checkpoints.needsReconciliation(parentSessionId))
      ) {
        await checkpoints.reconcileCheckpoint(parentSessionId)
      }
      return reopened.length > 0 ? { reasons: ["revert"] } : undefined
    })
  }

  async function handleInboxDelivered(event) {
    if (disposed) return false
    let diagnosticParent = null
    try {
      if (event?.type !== "session.inbox.delivered") return false
      const parentSessionId = eventParent(event)
      diagnosticParent = parentSessionId
      const deliveredMessageId = messageId(event)
      const text = messageText(event)
      if (
        typeof parentSessionId !== "string" ||
        typeof deliveredMessageId !== "string" ||
        deliveredMessageId.length === 0 ||
        text === null
      ) {
        return false
      }

      const envelope = parseEventSegment(text)
      if (!envelope || envelope.parentSessionId !== parentSessionId) return false
      const identity = {
        parentSessionId: envelope.parentSessionId,
        eventId: envelope.eventId,
        semanticRevision: envelope.semanticRevision,
        semanticHash: envelope.semanticHash,
        segmentIndex: envelope.segmentIndex,
        segmentCount: envelope.segmentCount,
        generation: envelope.generation,
        attemptId: envelope.attemptId,
        messageId: deliveredMessageId,
        payloadHash: payloadHash(text),
      }
      const delivered = await trackCoreOperation(board.markSegmentDelivered(identity))
      if (delivered && !disposed) {
        const state = parents.get(parentSessionId)
        const key = segmentKey(envelope.eventId, envelope.segmentIndex)
        const record = state?.unresolved.get(key) ?? {
          eventId: envelope.eventId,
          segmentIndex: envelope.segmentIndex,
          attemptId: envelope.attemptId,
          messageId: null,
          text,
        }
        if (state) {
          reconcileUnresolved(state, parentSessionId, key, record, { keepUndelivered: true })
        }
      }
      return delivered
    } catch {
      report(
        "ERR_CANDIDATE_DELIVERY",
        diagnosticParent,
        "A delivered candidate segment could not be durably recorded"
      )
      return false
    }
  }

  function observeContext({ parentSessionId, requestKind, messages }) {
    if (disposed || requestKind !== "primary") return
    const state = parents.get(parentSessionId)
    if (!state) return
    state.candidates.clear()
    if (!Array.isArray(messages)) return

    for (const [key, record] of state.unresolved) {
      if (state.invalidatedAttempts.has(record.attemptId)) {
        state.unresolved.delete(key)
        state.candidates.delete(key)
        continue
      }
      try {
        const current = currentForRecord(parentSessionId, record)
        if (!current || typeof current.attempt.messageId !== "string") continue
        const text = exactCandidateText(current, record)
        if (text === null) continue

        let observed = null
        let ambiguous = false
        for (const message of messages) {
          const candidate = readCandidateRequestMessage(message, current.attempt.messageId, text)
          if (!candidate) continue
          if (observed) {
            ambiguous = true
            break
          }
          observed = candidate
        }
        if (!observed || ambiguous) continue
        state.candidates.set(key, {
          ...current.identity,
          text,
          candidateRequestHash: observed.requestHash,
        })
      } catch {
        // Malformed request data is not delivery or acknowledgement evidence.
      }
    }
  }

  async function handleExperimentalIdle(event) {
    if (disposed) return []
    const parentSessionId = ownData(event, "sessionID")
    if (typeof parentSessionId !== "string") return []
    const state = parents.get(parentSessionId)
    if (!state) return []
    const proof = readSuccessfulPrimaryProof(event, parentSessionId)
    if (!proof) return []

    const acknowledged = []
    let continuation = false
    for (const [key, candidate] of [...state.candidates]) {
      if (
        !proof.messageIDs.includes(candidate.messageId) ||
        !Object.prototype.hasOwnProperty.call(proof.messageHashes, candidate.messageId) ||
        proof.messageHashes[candidate.messageId] !== candidate.candidateRequestHash
      ) {
        continue
      }
      const record = state.unresolved.get(key)
      if (record && state.invalidatedAttempts.has(record.attemptId)) {
        state.candidates.delete(key)
        state.unresolved.delete(key)
        continue
      }
      if (!record || record.attemptId !== candidate.attemptId || record.text !== candidate.text) {
        state.candidates.delete(key)
        continue
      }
      const current = currentForRecord(parentSessionId, record)
      if (!current || !sameIdentity(current.identity, candidate)) {
        state.candidates.delete(key)
        continue
      }

      const accepted = await trackCoreOperation(
        board.acknowledgeSegmentAttempt({
          ...current.identity,
          proof: {
            hashAlgorithm: proof.hashAlgorithm,
            requestHash: candidate.candidateRequestHash,
          },
        })
      )
      if (!accepted) {
        if (!disposed) state.candidates.delete(key)
        continue
      }
      acknowledged.push(`${candidate.eventId}/${candidate.segmentIndex}`)
      if (disposed) continue
      state.candidates.delete(key)
      state.unresolved.delete(key)
      const event = board
        .listSemanticEvents(parentSessionId)
        .find((entry) => entry.eventId === candidate.eventId)
      if (
        event &&
        event.state !== "acknowledged" &&
        event.segments
          .slice(candidate.segmentIndex + 1)
          .some((segment) => segment.state !== "acknowledged")
      ) {
        continuation = true
      }
    }

    if (continuation && !disposed) await requestPass(parentSessionId, "segment-ack")
    return acknowledged
  }

  async function blockAffectedAttempts(parentSessionId, error, context) {
    const state = parents.get(parentSessionId)
    if (!state) return
    for (const [key, record] of [...state.unresolved]) {
      const current = currentForRecord(parentSessionId, record)
      if (!current) {
        state.unresolved.delete(key)
        state.candidates.delete(key)
        continue
      }
      const candidate = state.candidates.get(key)
      let kind = "ordinary-failure"
      if (context && candidate && sameIdentity(candidate, current.identity)) {
        kind = classifyCandidateFailure(error, {
          parentSessionId,
          requestKind: "primary",
          attemptMessageId: candidate.messageId,
          expectedModelRef: context.modelRef,
          expectedCompactionEpoch: context.compactionEpoch,
        })
      }
      const barrier =
        kind === "capacity"
          ? {
              kind,
              modelRef: context.modelRef,
              hostVersion: context.hostVersion,
              compactionEpoch: context.compactionEpoch,
            }
          : { kind: "ordinary-failure" }
      state.invalidatedAttempts.set(record.attemptId, {
        eventId: record.eventId,
        segmentIndex: record.segmentIndex,
        barrier,
      })
      await trackCoreOperation(board.blockCurrentAttempt(current.identity, barrier))
      if (disposed) continue
      if (state.unresolved.get(key)?.attemptId === record.attemptId) {
        state.unresolved.delete(key)
      }
      if (state.candidates.get(key)?.attemptId === record.attemptId) {
        state.candidates.delete(key)
      }
    }
    if (!disposed) state.candidates.clear()
  }

  async function handlePrimaryFailure(error, parentSessionId) {
    if (disposed) return
    const state = parents.get(parentSessionId)
    if (!state) return
    let context = null
    try {
      assertCandidateHostPort(host)
      const [modelRef, compactionEpoch] = await Promise.all([
        host.getModelRef(parentSessionId),
        host.getCompactionEpoch(parentSessionId),
      ])
      context = { modelRef, hostVersion: host.hostVersion, compactionEpoch }
    } catch {
      // Missing or malformed typed context leaves every failure ordinary.
    }
    if (disposed) return
    await blockAffectedAttempts(parentSessionId, error, context)
  }

  async function handleUnprovedSuccessfulIdle(parentSessionId) {
    if (disposed) return
    await blockAffectedAttempts(parentSessionId, null, null)
  }

  async function dispose() {
    disposed = true
    const checkpointDisposal = checkpoints.dispose()
    for (const state of parents.values()) {
      state.pendingReasons.clear()
      state.pendingPreparations = []
      state.candidates.clear()
      state.unresolved.clear()
      state.invalidatedAttempts.clear()
    }
    parents.clear()
    await checkpointDisposal
    while (coreOperations.size > 0) {
      await Promise.allSettled([...coreOperations])
    }
  }

  return {
    activate,
    trigger,
    handleCompactionCompleted,
    handleFork,
    handleRevert,
    handleInboxDelivered,
    observeContext,
    handleExperimentalIdle,
    handlePrimaryFailure,
    handleUnprovedSuccessfulIdle,
    dispose,
  }
}
