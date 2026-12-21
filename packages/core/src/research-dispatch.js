import { createHash, randomBytes } from "node:crypto"

import { isInvocationContext } from "./authorization.js"
import { canonicalJson } from "./job-board/event-payload.js"
import {
  canonicalLaunchRequest,
  createAuthoritativeTerminalRetryGrant,
} from "./job-board/launch.js"
import {
  authorizeRun,
  RESEARCH_ERROR_CODES,
  ResearchError,
  resolveRegisteredLayout,
  validateResearchRunId,
} from "./research-registration.js"

/**
 * Trusted Deep Research native dispatch.
 *
 * A dispatch keeps one immutable semantic template (the sealed-plan/task
 * content, renderer version, and search provider) and one record per native
 * attempt. The same attempt always reuses its record verbatim, so a transport
 * retry across midnight or a provider change cannot mutate the request. Only an
 * authoritative terminal outcome opens a fresh generation with a fresh
 * hostAttemptId, job identity, and generation-qualified launch key.
 */
export const RESEARCH_DISPATCH_SCHEMA_VERSION = 1
export const RESEARCH_ATTEMPT_ADMISSIONS = Object.freeze([
  "prepared",
  "starting",
  "admitted",
  "unknown",
  "terminal",
])
export const RESEARCH_REQUEUE_OUTCOMES = Object.freeze(["failed", "interrupted", "cancelled"])
export const RESEARCH_NATIVE_UNSUPPORTED_CODE = "ERR_RESEARCH_NATIVE_ENTRY_UNSUPPORTED"
const TERMINAL_FAILURE_STATES = new Set(["failed", "interrupted", "cancelled"])

/**
 * Explicit capability fallback for a host that cannot provide the durable
 * pre-start research barrier. The tool exists, is model-visible, and refuses
 * without reading a plan, mutating a lease, or starting a native job.
 */
export function unsupportedResearchNativeEntry({ host, reason } = {}) {
  if (!isNonEmptyString(host)) throw new TypeError("an unsupported research entry requires a host")
  return Object.freeze({
    schemaVersion: 1,
    status: "unsupported",
    host,
    code: RESEARCH_NATIVE_UNSUPPORTED_CODE,
    reason: reason ?? "This host cannot provide a durable pre-start research dispatch barrier",
  })
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0
}

function normalizeClock(clock) {
  if (clock === undefined) return Date.now
  if (typeof clock === "function") return clock
  if (typeof clock?.now === "function") return () => clock.now()
  throw new TypeError("clock must be a function or an object with now()")
}

export function dispatchLaunchKey(dispatchId, leaseGeneration) {
  assertDispatchId(dispatchId)
  if (!Number.isInteger(leaseGeneration) || leaseGeneration < 1) {
    throw new TypeError("leaseGeneration must be a positive integer")
  }
  return `${dispatchId}:${leaseGeneration}`
}

function assertDispatchId(dispatchId) {
  if (typeof dispatchId !== "string" || !ID_PATTERN.test(dispatchId)) {
    throw new TypeError("dispatchId must be a short path-safe identity")
  }
  return dispatchId
}

function assertAllowedFields(options, allowed, operation) {
  if (!isObject(options)) throw new TypeError(`${operation} requires an options object`)
  const unknown = Object.keys(options).filter((key) => !allowed.includes(key))
  if (unknown.length > 0) {
    throw new TypeError(`${operation} does not accept ${unknown.sort().join(", ")}`)
  }
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

function notFound() {
  return new ResearchError(
    RESEARCH_ERROR_CODES.NOT_FOUND,
    "No authorized research dispatch exists for this identity"
  )
}

function invalidState(message, details = {}) {
  return new ResearchError(RESEARCH_ERROR_CODES.INVALID_STATE, message, details)
}

function digestConflict(message, details = {}) {
  return new ResearchError(RESEARCH_ERROR_CODES.DIGEST_CONFLICT, message, details)
}

function normalizeLeaseAttempts(value) {
  if (!isObject(value) || Object.keys(value).length === 0) {
    throw new ResearchError(
      RESEARCH_ERROR_CODES.INVALID_INPUT,
      "A dispatch attempt requires non-empty per-task leaseAttempts"
    )
  }
  const normalized = {}
  for (const [taskId, attempt] of Object.entries(value)) {
    if (!isNonEmptyString(taskId) || !Number.isInteger(attempt) || attempt < 1) {
      throw new ResearchError(
        RESEARCH_ERROR_CODES.INVALID_INPUT,
        "leaseAttempts must map task ids to positive integers"
      )
    }
    normalized[taskId] = attempt
  }
  return normalized
}

function normalizeTemplate(value) {
  if (!isObject(value)) {
    throw new ResearchError(
      RESEARCH_ERROR_CODES.INVALID_INPUT,
      "A dispatch engine must return a semantic template"
    )
  }
  const taskIds = value.taskIds
  if (
    !Array.isArray(taskIds) ||
    taskIds.length === 0 ||
    taskIds.some((taskId) => !isNonEmptyString(taskId))
  ) {
    throw new ResearchError(
      RESEARCH_ERROR_CODES.INVALID_INPUT,
      "A dispatch template requires non-empty task identities"
    )
  }
  if (!isObject(value.prompts) || Object.values(value.prompts).some((p) => !isNonEmptyString(p))) {
    throw new ResearchError(
      RESEARCH_ERROR_CODES.INVALID_INPUT,
      "A dispatch template requires a self-contained prompt per host"
    )
  }
  return structuredClone(value)
}

function attemptRecordDigest(attempt) {
  return sha256(
    canonicalJson({
      schemaVersion: RESEARCH_DISPATCH_SCHEMA_VERSION,
      dispatchId: attempt.dispatchId,
      leaseGeneration: attempt.leaseGeneration,
      host: attempt.host,
      profileId: attempt.profileId,
      parentSessionId: attempt.parentSessionId,
      hostAttemptId: attempt.hostAttemptId,
      launchKey: attempt.launchKey,
      planSha256: attempt.planSha256,
      templateDigest: attempt.templateDigest,
      actionDigest: attempt.actionDigest,
      leaseDigest: attempt.leaseDigest,
      leaseAttempts: attempt.leaseAttempts,
      resultBinding: attempt.resultBinding,
      launchTemplate: attempt.launchTemplate,
      date: attempt.date,
      searchProvider: attempt.searchProvider,
      rendererVersion: attempt.rendererVersion,
      previousJobId: attempt.previousJobId ?? null,
      requestHash: attempt.requestHash ?? null,
      jobId: attempt.jobId ?? null,
    })
  )
}

/**
 * The one attempt integrity check shared by dispatch and ingestion. Any field
 * covered by `recordDigest` (identity, template, digests, binding, launch
 * template) must match exactly.
 */
export function verifyDispatchAttempt(attempt, { dispatchId, planSha256 }) {
  if (!isObject(attempt) || attempt.dispatchId !== dispatchId) {
    throw digestConflict("The stored dispatch attempt record is inconsistent")
  }
  if (attempt.planSha256 !== planSha256) {
    throw digestConflict("The stored dispatch attempt was prepared for different plan bytes")
  }
  if (
    !SHA256_PATTERN.test(attempt.templateDigest ?? "") ||
    !SHA256_PATTERN.test(attempt.actionDigest ?? "") ||
    !SHA256_PATTERN.test(attempt.leaseDigest ?? "") ||
    !SHA256_PATTERN.test(attempt.recordDigest ?? "")
  ) {
    throw digestConflict("The stored dispatch attempt digest is invalid")
  }
  const recomputedTemplate = sha256(canonicalJson(normalizeTemplate(attempt.template)))
  if (recomputedTemplate !== attempt.templateDigest) {
    throw digestConflict("The stored dispatch template does not match its digest")
  }
  if (attemptRecordDigest(attempt) !== attempt.recordDigest) {
    throw digestConflict("The stored dispatch attempt record was modified")
  }
  if (attempt.launchKey !== dispatchLaunchKey(dispatchId, attempt.leaseGeneration)) {
    throw digestConflict("The stored dispatch launch key does not match its generation")
  }
  if (
    !isObject(attempt.launchTemplate) ||
    !isNonEmptyString(attempt.launchTemplate.agent) ||
    !isNonEmptyString(attempt.launchTemplate.cwd) ||
    !isObject(attempt.launchTemplate.prompts)
  ) {
    throw digestConflict("The stored dispatch launch template is invalid")
  }
  return attempt
}

function launchPromptFor(attempt, host) {
  const prompts = attempt.launchTemplate.prompts
  if (isNonEmptyString(prompts[host])) return prompts[host]
  const fallback = Object.values(prompts).find((value) => isNonEmptyString(value))
  if (fallback === undefined) {
    throw digestConflict("The stored dispatch launch template has no prompt")
  }
  return fallback
}

/**
 * Recompute the complete Board binding from the trusted attempt before any
 * evidence export, artifact import, or Board write. A Board row that only keeps
 * hostAttemptId/launchKey/requestHash cannot pass this check.
 */
export function verifyBoardBinding({ attempt, registration, job }) {
  if (!isObject(job) || !isObject(job.launch)) {
    throw invalidState("The research job has no launch binding")
  }
  for (const field of ["host", "profileId", "parentSessionId"]) {
    if (job[field] !== registration[field]) {
      throw invalidState("The research job scope does not match its registration")
    }
  }
  if (job.launch.hostAttemptId !== attempt.hostAttemptId) {
    throw invalidState("The research job attempt identity does not match")
  }
  if (job.launch.launchKey !== attempt.launchKey) {
    throw invalidState("The research job launch key does not match")
  }
  if (canonicalJson(job.launch.resultBinding ?? null) !== canonicalJson(attempt.resultBinding)) {
    throw invalidState("The research job result binding does not match the attempt")
  }
  if (canonicalJson(job.launch.leaseAttempts ?? null) !== canonicalJson(attempt.leaseAttempts)) {
    throw invalidState("The research job lease attempts do not match the attempt")
  }
  const canonical = canonicalLaunchRequest({
    host: registration.host,
    profileId: registration.profileId,
    parentSessionId: registration.parentSessionId,
    agent: attempt.launchTemplate.agent,
    prompt: launchPromptFor(attempt, registration.host),
    cwd: attempt.launchTemplate.cwd,
    resultBinding: attempt.resultBinding,
    leaseAttempts: attempt.leaseAttempts,
    hostAttemptId: attempt.hostAttemptId,
    ...(attempt.leaseGeneration > 1 && isNonEmptyString(attempt.previousJobId)
      ? {
          retryGrant: createAuthoritativeTerminalRetryGrant({
            runId: registration.runId,
            dispatchId: attempt.dispatchId,
            leaseGeneration: attempt.leaseGeneration,
            previousJobId: attempt.previousJobId,
          }),
        }
      : {}),
  })
  if (canonical.requestHash !== job.launch.requestHash) {
    throw invalidState("The research job request hash does not match the canonical launch")
  }
  if (isNonEmptyString(attempt.requestHash) && attempt.requestHash !== job.launch.requestHash) {
    throw invalidState("The stored research attempt request hash does not match the Board")
  }
  return canonical.requestHash
}

function requireAdmitted(attempt) {
  if (attempt.admission !== "admitted") {
    throw invalidState("The research dispatch attempt has no admitted native job", {
      admission: attempt.admission,
    })
  }
  return attempt
}

/**
 * Host-neutral dispatcher. `engine` is the trusted research executor (the
 * Python bridge in production): it renders the semantic template, persists the
 * lease record, and rebuilds completion evidence. `startNative` is host code.
 */
export function createResearchDispatcher({
  registrations,
  engine,
  board,
  clock,
  idGenerator,
} = {}) {
  if (!registrations || typeof registrations.getRun !== "function") {
    throw new TypeError("createResearchDispatcher requires a registration store")
  }
  if (!isObject(engine) || typeof engine.describeDispatch !== "function") {
    throw new TypeError("createResearchDispatcher requires a dispatch engine")
  }
  const now = normalizeClock(clock)
  const newId =
    typeof idGenerator === "function" ? idGenerator : () => randomBytes(16).toString("hex")
  // In-process start gates only. A restart has no gate and must reconcile.
  const liveAttempts = new Set()
  const liveKey = (dispatchId, leaseGeneration) => `${dispatchId}:${leaseGeneration}`

  async function requireRun({ invocation, runId }) {
    if (!isInvocationContext(invocation)) {
      throw new TypeError("a research dispatch requires a host-created invocation")
    }
    validateResearchRunId(runId)
    const registration = await registrations.getRun({ invocation, runId })
    if (!isObject(registration.seal)) {
      throw invalidState("A research run must be sealed before dispatch")
    }
    return registration
  }

  async function mutateRun({ invocation, runId, mutate }) {
    return registrations.updateRun({ invocation, runId, mutate })
  }

  function currentAttempt(dispatch) {
    if (!isObject(dispatch) || !Number.isInteger(dispatch.currentGeneration)) return undefined
    return dispatch.generations?.[String(dispatch.currentGeneration)]
  }

  async function readState({ invocation, runId, dispatchId }) {
    assertDispatchId(dispatchId)
    const registration = await requireRun({ invocation, runId })
    const dispatch = registration.dispatches?.[dispatchId]
    if (!isObject(dispatch)) return { registration, dispatch: undefined }
    if (!isObject(dispatch.generations)) {
      throw digestConflict("The stored dispatch record is corrupt")
    }
    const attempt = currentAttempt(dispatch)
    if (attempt !== undefined) {
      verifyDispatchAttempt(attempt, {
        dispatchId,
        planSha256: registration.seal.planSha256,
      })
    }
    return { registration, dispatch, attempt }
  }

  function actionFor(attempt, extra = {}) {
    return {
      schemaVersion: RESEARCH_DISPATCH_SCHEMA_VERSION,
      dispatchId: attempt.dispatchId,
      leaseGeneration: attempt.leaseGeneration,
      hostAttemptId: attempt.hostAttemptId,
      launchKey: attempt.launchKey,
      leaseAttempts: attempt.leaseAttempts,
      resultBinding: attempt.resultBinding,
      prompt: attempt.template.prompts.pi ?? Object.values(attempt.template.prompts)[0],
      prompts: attempt.template.prompts,
      template: attempt.template,
      templateDigest: attempt.templateDigest,
      actionDigest: attempt.actionDigest,
      leaseDigest: attempt.leaseDigest,
      date: attempt.date,
      searchProvider: attempt.searchProvider,
      rendererVersion: attempt.rendererVersion,
      attempt,
      ...(attempt.previousJobId === undefined ? {} : { previousJobId: attempt.previousJobId }),
      ...extra,
    }
  }

  // A persisted attempt is authoritative: a live attempt is reused, a Board
  // terminal failure whose durable record is missing is reconciled first, and a
  // second native call is never started.
  async function existingAttemptResolution(attempt, { hasLive, reconcile }) {
    if (attempt === undefined || attempt.admission === "terminal") return undefined
    if (attempt.admission === "admitted") {
      const job =
        board !== undefined && typeof board.get === "function"
          ? board.get(attempt.jobId)
          : undefined
      if (job === undefined || !TERMINAL_FAILURE_STATES.has(job.executionState)) {
        return actionFor(attempt, { action: "reuse", replay: "never" })
      }
      // The Board already settled this attempt as an authoritative terminal
      // failure but the host's durable terminal record is missing (for example
      // a transient engine or registration-write failure in the terminal hook).
      // Reconcile here before ever returning reuse; a failure surfaces so the
      // next dispatch retries.
      await reconcile()
      return undefined
    }
    const startable = attempt.admission === "prepared" || attempt.admission === "starting"
    if (!hasLive() || !startable) {
      return actionFor(attempt, { action: "reconcile", effects: "unknown", replay: "never" })
    }
    return actionFor(attempt, { action: "reuse", effects: "pending", replay: "safe" })
  }

  function resolveLeaseInputs(dispatch, options) {
    const lastAttempt = dispatch?.generations?.[String(dispatch.currentGeneration)]
    const previousAttempts = isObject(options.previousAttempts)
      ? normalizeLeaseAttempts(options.previousAttempts)
      : isObject(lastAttempt?.leaseAttempts)
        ? normalizeLeaseAttempts(lastAttempt.leaseAttempts)
        : undefined
    return {
      leaseGeneration: Number.isInteger(dispatch?.nextGeneration) ? dispatch.nextGeneration : 1,
      previousJobId: dispatch?.previousJobId,
      previousAttempts,
    }
  }

  // The engine's rendered template must agree with its own digests and cover
  // exactly the leased task set before any durable record is written.
  function assertDispatchTemplateEvidence(rendered, template, leaseAttempts) {
    const templateDigest = sha256(canonicalJson(template))
    if (
      rendered.templateDigest !== undefined &&
      (!SHA256_PATTERN.test(rendered.templateDigest) || rendered.templateDigest !== templateDigest)
    ) {
      throw digestConflict("The dispatch engine returned a mismatched template digest")
    }
    for (const field of ["actionDigest", "leaseDigest"]) {
      if (!SHA256_PATTERN.test(rendered[field] ?? "")) {
        throw digestConflict(`The dispatch engine returned an invalid ${field}`)
      }
    }
    if (Object.keys(leaseAttempts).sort().join() !== template.taskIds.slice().sort().join()) {
      throw digestConflict("The dispatch lease attempts do not cover the template tasks")
    }
    return templateDigest
  }

  function buildResultBinding({
    runId,
    dispatchId,
    leaseGeneration,
    sealed,
    rendered,
    leaseAttempts,
    template,
  }) {
    return {
      schemaVersion: 1,
      kind: "research",
      runId,
      dispatchId,
      leaseGeneration,
      planSha256: sealed.planSha256,
      actionDigest: rendered.actionDigest,
      leaseDigest: rendered.leaseDigest,
      leaseAttempts,
      taskIds: template.taskIds.slice(),
    }
  }

  function buildAttemptRecord({
    dispatchId,
    leaseGeneration,
    registration,
    hostAttemptId,
    launchKey,
    sealed,
    template,
    templateDigest,
    rendered,
    leaseAttempts,
    resultBinding,
    date,
    previousJobId,
  }) {
    return {
      schemaVersion: RESEARCH_DISPATCH_SCHEMA_VERSION,
      dispatchId,
      leaseGeneration,
      host: registration.host,
      profileId: registration.profileId,
      parentSessionId: registration.parentSessionId,
      hostAttemptId,
      launchKey,
      planSha256: sealed.planSha256,
      template,
      launchTemplate: {
        agent: isNonEmptyString(template.agent) ? template.agent : "research",
        cwd: isNonEmptyString(template.cwd) ? template.cwd : registration.projectRoot,
        prompts: template.prompts,
      },
      templateDigest,
      actionDigest: rendered.actionDigest,
      leaseDigest: rendered.leaseDigest,
      leaseAttempts,
      resultBinding,
      date,
      searchProvider: isNonEmptyString(template.searchProvider)
        ? template.searchProvider
        : "unknown",
      rendererVersion: isNonEmptyString(template.rendererVersion)
        ? template.rendererVersion
        : "unknown",
      admission: "prepared",
      preparedAt: now(),
      ...(previousJobId === undefined ? {} : { previousJobId }),
    }
  }

  // A conflicting writer already owns a generation; return its record instead of
  // claiming a second native start.
  async function persistPreparedAttempt({
    invocation,
    runId,
    dispatchId,
    leaseGeneration,
    attemptRecord,
    template,
  }) {
    try {
      await mutateRun({
        invocation,
        runId,
        mutate: (draft) => {
          const existing = draft.dispatches?.[dispatchId]
          const next = isObject(existing)
            ? existing
            : {
                schemaVersion: RESEARCH_DISPATCH_SCHEMA_VERSION,
                dispatchId,
                createdAt: now(),
                generations: {},
              }
          if (isObject(next.generations[String(leaseGeneration)])) {
            throw invalidState("Another writer prepared this dispatch generation")
          }
          next.generations[String(leaseGeneration)] = attemptRecord
          next.currentGeneration = leaseGeneration
          next.nextGeneration = leaseGeneration + 1
          next.taskIds = template.taskIds.slice()
          draft.dispatches = { ...(draft.dispatches ?? {}), [dispatchId]: next }
          draft.dispatchPreparedAt = now()
          return attemptRecord
        },
      })
      return undefined
    } catch (error) {
      if (error instanceof ResearchError && error.code === RESEARCH_ERROR_CODES.INVALID_STATE) {
        const latest = await readState({ invocation, runId, dispatchId })
        if (latest.attempt !== undefined) {
          return actionFor(latest.attempt, {
            action: "reconcile",
            effects: "unknown",
            replay: "never",
          })
        }
      }
      throw error
    }
  }

  const api = {
    /**
     * Resolve or create the current attempt record. A persisted record is
     * returned verbatim without calling the engine again; a brand-new
     * generation prepares the run-scoped lease before any native call.
     */
    async prepareDispatch(options) {
      assertAllowedFields(
        options,
        ["invocation", "runId", "dispatchId", "taskIds", "previousAttempts"],
        "prepareDispatch"
      )
      const { invocation, runId, dispatchId } = options
      let state = await readState({ invocation, runId, dispatchId })
      const resolved = await existingAttemptResolution(state.attempt, {
        hasLive: () => liveAttempts.has(liveKey(dispatchId, state.attempt.leaseGeneration)),
        reconcile: async () => {
          await api.reconcileTerminal({ invocation, runId, dispatchId })
          state = await readState({ invocation, runId, dispatchId })
        },
      })
      if (resolved !== undefined) return resolved

      // Live durable eligibility is checked before the sealed-plan read and
      // every engine invocation; each durable mutation rechecks it inside the
      // registration store.
      await registrations.assertDispatchEligible({ invocation, runId })
      const sealed = await registrations.readSealedPlan({ invocation, runId })
      state = await readState({ invocation, runId, dispatchId })
      const { registration, dispatch } = state
      const { leaseGeneration, previousJobId, previousAttempts } = resolveLeaseInputs(
        dispatch,
        options
      )
      const rendered = await engine.describeDispatch({
        registration,
        layout: resolveRegisteredLayout(registration),
        dispatchId,
        leaseGeneration,
        planSha256: sealed.planSha256,
        sealedPlanBytes: sealed.bytes,
        ...(options.taskIds === undefined ? {} : { taskIds: options.taskIds }),
        ...(previousAttempts === undefined ? {} : { previousAttempts }),
      })
      const template = normalizeTemplate(rendered.template)
      const leaseAttempts = normalizeLeaseAttempts(rendered.leaseAttempts)
      const templateDigest = assertDispatchTemplateEvidence(rendered, template, leaseAttempts)
      const hostAttemptId = newId()
      if (!isNonEmptyString(hostAttemptId)) {
        throw digestConflict("The host could not allocate a native attempt identity")
      }
      const launchKey = dispatchLaunchKey(dispatchId, leaseGeneration)
      const date = new Date(now()).toISOString().slice(0, 10)
      const resultBinding = buildResultBinding({
        runId,
        dispatchId,
        leaseGeneration,
        sealed,
        rendered,
        leaseAttempts,
        template,
      })
      const attemptRecord = buildAttemptRecord({
        dispatchId,
        leaseGeneration,
        registration,
        hostAttemptId,
        launchKey,
        sealed,
        template,
        templateDigest,
        rendered,
        leaseAttempts,
        resultBinding,
        date,
        previousJobId,
      })
      attemptRecord.recordDigest = attemptRecordDigest(attemptRecord)
      verifyDispatchAttempt(attemptRecord, { dispatchId, planSha256: sealed.planSha256 })

      // The run-scoped lease becomes `prepared` before any native call. The
      // durable eligibility is rechecked immediately before this engine
      // mutation. A crash between the lease write and this registration write
      // yields a prepared lease without a start request, which reconciles
      // instead of restarting.
      await registrations.assertDispatchEligible({ invocation, runId })
      await engine.prepareAttempt({
        registration,
        dispatchId,
        leaseGeneration,
        hostAttemptId,
        leaseAttempts,
        planSha256: sealed.planSha256,
        actionDigest: rendered.actionDigest,
        leaseDigest: rendered.leaseDigest,
        resultBinding,
      })

      const conflict = await persistPreparedAttempt({
        invocation,
        runId,
        dispatchId,
        leaseGeneration,
        attemptRecord,
        template,
      })
      if (conflict !== undefined) return conflict
      liveAttempts.add(liveKey(dispatchId, leaseGeneration))
      return actionFor(attemptRecord, { action: "start", replay: "never" })
    },

    async markStarting(options) {
      assertAllowedFields(
        options,
        ["invocation", "runId", "dispatchId", "hostAttemptId", "leaseGeneration"],
        "markStarting"
      )
      const { invocation, runId, dispatchId } = options
      const { attempt } = await readState({ invocation, runId, dispatchId })
      if (attempt === undefined) throw notFound()
      if (
        (options.hostAttemptId !== undefined && options.hostAttemptId !== attempt.hostAttemptId) ||
        (options.leaseGeneration !== undefined &&
          options.leaseGeneration !== attempt.leaseGeneration)
      ) {
        throw invalidState("The starting boundary does not match the current attempt")
      }
      if (attempt.admission === "starting" || attempt.admission === "admitted") {
        liveAttempts.add(liveKey(dispatchId, attempt.leaseGeneration))
        return actionFor(attempt, { action: "reuse", effects: "pending", replay: "never" })
      }
      if (attempt.admission !== "prepared") {
        throw invalidState("Only a prepared attempt can enter the native start boundary")
      }
      await registrations.assertDispatchEligible({ invocation, runId })
      await engine.markStarting({
        registration: (await readState({ invocation, runId, dispatchId })).registration,
        dispatchId,
        leaseGeneration: attempt.leaseGeneration,
        hostAttemptId: attempt.hostAttemptId,
        planSha256: attempt.planSha256,
        actionDigest: attempt.actionDigest,
        leaseDigest: attempt.leaseDigest,
      })
      const updated = await mutateRun({
        invocation,
        runId,
        mutate: (draft) => {
          const target = draft.dispatches[dispatchId].generations[String(attempt.leaseGeneration)]
          if (target.recordDigest !== attempt.recordDigest) {
            throw invalidState("The dispatch attempt changed before the native start boundary")
          }
          if (target.admission === "starting" || target.admission === "admitted") return target
          if (target.admission !== "prepared") {
            throw invalidState("Only a prepared attempt can enter the native start boundary")
          }
          target.admission = "starting"
          target.startingAt = now()
          target.recordDigest = attemptRecordDigest(target)
          return target
        },
      })
      return actionFor(
        updated.registration.dispatches[dispatchId].generations[String(attempt.leaseGeneration)],
        {
          action: "start",
          replay: "never",
        }
      )
    },

    async recordAdmission(options) {
      assertAllowedFields(
        options,
        [
          "invocation",
          "runId",
          "dispatchId",
          "hostAttemptId",
          "jobId",
          "requestHash",
          "leaseGeneration",
        ],
        "recordAdmission"
      )
      const { invocation, runId, dispatchId } = options
      const { attempt, registration } = await readState({ invocation, runId, dispatchId })
      if (attempt === undefined) throw notFound()
      if (
        options.hostAttemptId !== attempt.hostAttemptId ||
        (options.leaseGeneration !== undefined &&
          options.leaseGeneration !== attempt.leaseGeneration)
      ) {
        throw invalidState("A stale native admission cannot bind the current generation")
      }
      if (!isNonEmptyString(options.jobId) || !SHA256_PATTERN.test(options.requestHash ?? "")) {
        throw invalidState("A native admission requires a job id and canonical request hash")
      }
      if (attempt.admission === "admitted") {
        if (attempt.jobId !== options.jobId || attempt.requestHash !== options.requestHash) {
          throw invalidState("This attempt is already admitted to a different native job")
        }
        return actionFor(attempt, { action: "reuse", replay: "never" })
      }
      if (attempt.admission !== "starting" && attempt.admission !== "prepared") {
        throw invalidState("This attempt cannot be admitted", { admission: attempt.admission })
      }
      await registrations.assertDispatchEligible({ invocation, runId })
      await engine.bindAttempt({
        registration,
        dispatchId,
        leaseGeneration: attempt.leaseGeneration,
        hostAttemptId: attempt.hostAttemptId,
        jobId: options.jobId,
        planSha256: attempt.planSha256,
        actionDigest: attempt.actionDigest,
        leaseDigest: attempt.leaseDigest,
        leaseAttempts: attempt.leaseAttempts,
      })
      const updated = await mutateRun({
        invocation,
        runId,
        mutate: (draft) => {
          const target = draft.dispatches[dispatchId].generations[String(attempt.leaseGeneration)]
          if (
            target.recordDigest !== attempt.recordDigest ||
            target.hostAttemptId !== attempt.hostAttemptId
          ) {
            throw invalidState("A stale native admission cannot bind the current generation")
          }
          target.admission = "admitted"
          target.jobId = options.jobId
          target.requestHash = options.requestHash
          target.admittedAt = now()
          target.recordDigest = attemptRecordDigest(target)
          draft.dispatches[dispatchId].previousJobId = options.jobId
          return target
        },
      })
      return actionFor(
        updated.registration.dispatches[dispatchId].generations[String(attempt.leaseGeneration)],
        { action: "admitted", replay: "never" }
      )
    },

    async dispatchToNative(options) {
      assertAllowedFields(
        options,
        ["invocation", "runId", "dispatchId", "startNative", "taskIds", "previousAttempts"],
        "dispatchToNative"
      )
      if (typeof options.startNative !== "function") {
        throw new TypeError("dispatchToNative requires a native start callback")
      }
      const prepared = await api.prepareDispatch({
        invocation: options.invocation,
        runId: options.runId,
        dispatchId: options.dispatchId,
        ...(options.taskIds === undefined ? {} : { taskIds: options.taskIds }),
        ...(options.previousAttempts === undefined
          ? {}
          : { previousAttempts: options.previousAttempts }),
      })
      if (prepared.action !== "start") return prepared

      const starting = await api.markStarting({
        invocation: options.invocation,
        runId: options.runId,
        dispatchId: options.dispatchId,
        hostAttemptId: prepared.attempt.hostAttemptId,
        leaseGeneration: prepared.attempt.leaseGeneration,
      })
      if (starting.action !== "start") return starting

      let native
      try {
        native = await options.startNative({
          attempt: prepared.attempt,
          template: prepared.template,
          resultBinding: prepared.resultBinding,
          launchKey: prepared.launchKey,
          leaseAttempts: prepared.leaseAttempts,
          prompts: prepared.prompts,
          ...(prepared.attempt.leaseGeneration > 1 && prepared.attempt.previousJobId !== undefined
            ? {
                retryGrant: createAuthoritativeTerminalRetryGrant({
                  runId: options.runId,
                  dispatchId: options.dispatchId,
                  leaseGeneration: prepared.attempt.leaseGeneration,
                  previousJobId: prepared.attempt.previousJobId,
                }),
              }
            : {}),
        })
      } catch (error) {
        await mutateRun({
          invocation: options.invocation,
          runId: options.runId,
          mutate: (draft) => {
            const target =
              draft.dispatches[options.dispatchId].generations[
                String(prepared.attempt.leaseGeneration)
              ]
            if (target.admission === "starting") {
              target.admission = "unknown"
              target.unknownAt = now()
              target.recordDigest = attemptRecordDigest(target)
            }
            return target
          },
        }).catch(() => {})
        throw error
      }

      if (
        !isObject(native) ||
        native.hostAttemptId !== prepared.attempt.hostAttemptId ||
        !isNonEmptyString(native.jobId) ||
        !SHA256_PATTERN.test(native.requestHash ?? "")
      ) {
        await mutateRun({
          invocation: options.invocation,
          runId: options.runId,
          mutate: (draft) => {
            const target =
              draft.dispatches[options.dispatchId].generations[
                String(prepared.attempt.leaseGeneration)
              ]
            if (target.admission === "starting") {
              target.admission = "unknown"
              target.unknownAt = now()
              target.recordDigest = attemptRecordDigest(target)
            }
            return target
          },
        }).catch(() => {})
        throw invalidState("The native start did not return the prepared attempt identity")
      }

      try {
        const admitted = await api.recordAdmission({
          invocation: options.invocation,
          runId: options.runId,
          dispatchId: options.dispatchId,
          hostAttemptId: native.hostAttemptId,
          jobId: native.jobId,
          requestHash: native.requestHash,
        })
        return { ...admitted, action: "start" }
      } catch (error) {
        // The native job exists but durable admission could not be recorded.
        // Mark the attempt effects-unknown so a retry reconciles instead of
        // starting a second native job.
        await mutateRun({
          invocation: options.invocation,
          runId: options.runId,
          mutate: (draft) => {
            const target =
              draft.dispatches[options.dispatchId].generations[
                String(prepared.attempt.leaseGeneration)
              ]
            if (target !== undefined && target.admission !== "admitted") {
              target.admission = "unknown"
              target.unknownAt = now()
              target.recordDigest = attemptRecordDigest(target)
            }
            return target
          },
        }).catch(() => {})
        throw error
      }
    },

    /**
     * Reconcile one authoritative native terminal failure observed on the real
     * Board. The job, binding, and terminal state are revalidated first, the
     * Python run-scoped leases are reconciled (preserving completed members and
     * independent attempts), and only then is the next generation opened. The
     * next native start is a fresh host/job identity.
     */
    async reconcileTerminal(options) {
      assertAllowedFields(options, ["invocation", "runId", "dispatchId"], "reconcileTerminal")
      const { invocation, runId, dispatchId } = options
      if (!board || typeof board.get !== "function") {
        throw unsupported("Terminal reconciliation requires the host Job Board")
      }
      const { registration, attempt } = await readState({ invocation, runId, dispatchId })
      if (attempt === undefined) throw notFound()
      requireAdmitted(attempt)
      const job = board.get(attempt.jobId)
      verifyBoardBinding({ attempt, registration, job })
      const outcomeByState = {
        failed: "failed",
        interrupted: "interrupted",
        cancelled: "cancelled",
      }
      const outcome = outcomeByState[job.executionState]
      if (!RESEARCH_REQUEUE_OUTCOMES.includes(outcome)) {
        throw invalidState("The native job is not in an authoritative terminal failure state", {
          executionState: job.executionState,
        })
      }
      await registrations.assertDispatchEligible({ invocation, runId })
      const requeued = await engine.requeueAttempt({
        registration,
        dispatchId,
        leaseGeneration: attempt.leaseGeneration,
        hostAttemptId: attempt.hostAttemptId,
        leaseAttempts: attempt.leaseAttempts,
        outcome,
        reason: job.error?.message ?? `native job ${job.id} settled ${job.executionState}`,
      })
      if (
        !isObject(requeued) ||
        !Number.isInteger(requeued.leaseGeneration) ||
        requeued.leaseGeneration !== attempt.leaseGeneration + 1
      ) {
        throw invalidState("The engine did not open the next dispatch generation")
      }
      const updated = await mutateRun({
        invocation,
        runId,
        mutate: (draft) => {
          const dispatch = draft.dispatches[dispatchId]
          const target = dispatch.generations[String(attempt.leaseGeneration)]
          if (target.recordDigest !== attempt.recordDigest) {
            throw invalidState("The dispatch attempt changed before its terminal reconciliation")
          }
          target.admission = "terminal"
          target.terminalOutcome = outcome
          target.terminalReason = job.error?.message ?? outcome
          target.terminalAt = now()
          target.recordDigest = attemptRecordDigest(target)
          dispatch.previousJobId = target.jobId
          dispatch.nextGeneration = requeued.leaseGeneration
          return {
            generation: target.leaseGeneration,
            nextGeneration: requeued.leaseGeneration,
          }
        },
      })
      return {
        leaseGeneration: attempt.leaseGeneration,
        nextGeneration: updated.result.nextGeneration,
        outcome,
        requeuedTaskIds: requeued.requeuedTaskIds ?? requeued.task_ids ?? [],
        leaseAttempts: requeued.leaseAttempts ?? requeued.lease_attempts ?? {},
      }
    },

    async readDispatch(options) {
      assertAllowedFields(options, ["invocation", "runId", "dispatchId"], "readDispatch")
      const { attempt } = await readState(options)
      if (attempt === undefined) throw notFound()
      return actionFor(attempt, { action: "read", replay: "never" })
    },

    async reconcileDispatch(options) {
      assertAllowedFields(options, ["invocation", "runId", "dispatchId"], "reconcileDispatch")
      const { attempt } = await readState(options)
      if (attempt === undefined) throw notFound()
      await engine.reconcileAttempt({
        dispatchId: options.dispatchId,
        leaseGeneration: attempt.leaseGeneration,
        hostAttemptId: attempt.hostAttemptId,
        state: attempt.admission,
      })
      return actionFor(attempt, { action: "reconcile", effects: "unknown", replay: "never" })
    },
  }

  return api
}
