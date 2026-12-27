import { createHash, randomUUID } from "node:crypto"

import {
  createTranscriptHandle,
  encodeTranscriptDocument,
  formatActivity,
  formatFailureDigest,
  formatTranscriptEntryHuman,
  MAX_TRANSCRIPT_DOCUMENT_BYTES,
  parseTranscriptDocument,
  sanitizeTranscriptText,
  sliceTranscript,
  TRANSCRIPT_MEDIA_TYPE,
  truncateUtf8Bytes,
} from "./transcript.js"
import {
  assertChildNameAvailable,
  isContinuableJob,
  isNativeWriterSafe,
  laneReadiness,
  projectPiLanes,
  resolveLaneReference,
} from "./lanes.js"
import { formatAgentDetails, formatPlainRosterLines } from "./agents-view.js"
import { createPiSessionStore } from "./session-store.js"
import { openSessionBoard } from "./session-board.js"

export const HOST_RESTARTED = "HOST_RESTARTED"
// Kept only as a legacy documentation/diagnostic identifier. It is not a lock.
export const JOB_BOARD_LOCK = "job-board.lock"

const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"])
const FAILURE_STATES = new Set(["failed", "cancelled", "interrupted"])
const FAILURE_NOTE_MAX_BYTES = 2400
const FAILURE_NOTE_MAX_LINES = 18
const SNAPSHOT_DIGEST_MAX_BYTES = 4800
const TRANSCRIPT_TERMINAL_LIMIT = 32
const TRANSCRIPT_MEMORY_BUDGET_BYTES = 4 * 1024 * 1024

function restartError() {
  return {
    code: HOST_RESTARTED,
    message: "HOST_RESTARTED: the Pi process ended before this job settled",
  }
}

function artifactFileName(jobId, kind) {
  return kind === "transcript" ? `${jobId}.jsonl` : `${jobId}.${kind}.jsonl`
}

const artifactIndex = new Map()
const ARTIFACT_INDEX_LIMIT = 4096

function artifactIdFor(jobId, kind) {
  return createHash("sha256").update(`session:${jobId}:${kind}`).digest("hex")
}

function artifactReference(jobId, kind, mediaType, bytes, sha256, complete = true) {
  const id = artifactIdFor(jobId, kind)
  artifactIndex.set(id, { jobId, kind })
  if (artifactIndex.size > ARTIFACT_INDEX_LIMIT) {
    artifactIndex.delete(artifactIndex.keys().next().value)
  }
  return {
    schemaVersion: 1,
    id,
    mediaType,
    sha256,
    sourceBytes: bytes,
    storedBytes: bytes,
    complete,
  }
}

/** Create one Session-scoped Pi Board. No daemon or profile-wide writer exists. */
export async function createPiBoard({
  core,
  configDir,
  parentSessionId = "p1",
  runner,
  onTerminal,
  hostVersion,
  supervisorCapabilities,
  clock,
  idGenerator = randomUUID,
  report = () => {},
} = {}) {
  if (!configDir) throw new TypeError("createPiBoard requires configDir")
  if (!runner?.start) throw new TypeError("createPiBoard requires a runner")
  if (!core?.platformPath) throw new TypeError("createPiBoard requires Core platformPath")
  const path = core.platformPath(process.platform)
  const profileId = createHash("sha256").update(path.resolve(configDir)).digest("hex")
  let session
  let sessionOpenError
  try {
    session = await openSessionBoard({ configDir, parentSessionId, clock })
  } catch (error) {
    sessionOpenError = error
    session = await openSessionBoard({ configDir, parentSessionId, clock, ephemeral: true })
  }
  const sessionStore = createPiSessionStore({ configDir, parentSessionId })
  const durable = session.readOnly !== true && session.ephemeral !== true
  const resultWriter = durable
    ? core.createTrustedResultWriter?.({ host: "pi", profileId, kind: "runner" })
    : undefined
  const handles = new Map()
  const transcripts = new Map()
  const queuedAttempts = new Map()
  const laneLocks = new Map()
  const pendingChildNames = new Map()
  const pendingLocalReaping = new Set()
  const pendingReaping = new Map()
  const pendingResults = new Set()
  const settlementPromises = new Map()
  const ownedIds = new Set()
  const activityListeners = new Set()
  const keyedAttempts = new Map()
  let activityScheduled = false
  let closed = false
  let disposed

  function track(work) {
    pendingResults.add(work)
    work.finally(() => pendingResults.delete(work)).catch(() => {})
    return work
  }

  function decorate(job) {
    if (!job) return undefined
    const result = {
      ...job,
      profileId,
      hostTaskId: job.hostAttemptId ?? job.id,
      executionState: job.executionState === "prepared" ? "running" : job.executionState,
    }
    result.launch = {
      schemaVersion: 1,
      hostAttemptId: job.hostAttemptId ?? job.id,
      ...(job.previousJobId ? { previousJobId: job.previousJobId } : {}),
      admission: job.admission ?? (job.executionState === "prepared" ? "prepared" : "admitted"),
      nativeProcess:
        job.writerSafe === true
          ? job.pid === undefined
            ? "not_created"
            : "exited"
          : job.executionState === "prepared"
            ? undefined
            : "unknown",
      ...(job.launchKey ? { launchKey: job.launchKey } : {}),
      ...(job.resultBinding ? { resultBinding: job.resultBinding } : {}),
      ...(job.requestHash ? { requestHash: job.requestHash } : {}),
      ...(job.leaseAttempts ? { leaseAttempts: job.leaseAttempts } : {}),
    }
    return result
  }

  const board = {
    profileId,
    now: () => session.now(),
    list({ parentSessionId: scope } = {}) {
      return session
        .list()
        .filter((job) => scope === undefined || job.parentSessionId === scope)
        .map(decorate)
    },
    get(idOrAlias) {
      return decorate(session.get(idOrAlias))
    },
    listPendingOutcomes(parentSessionId) {
      return session
        .listPendingOutcomes()
        .filter((job) => parentSessionId === undefined || job.parentSessionId === parentSessionId)
        .map(decorate)
    },
    subscribe(listener) {
      return session.subscribe((event) => listener({ ...event, job: decorate(event.job) }))
    },
    snapshot() {
      return {
        revision: session.revision,
        liveOwnedJobIds: [...ownedIds].filter(
          (id) => !TERMINAL.has(session.get(id)?.executionState)
        ),
      }
    },
    getLaunchGate(jobId) {
      const job = session.get(jobId)
      if (!job) return undefined
      return {
        attemptId: job.hostAttemptId ?? job.id,
        state: job.executionState === "prepared" ? "prepared" : "settled",
      }
    },
    refresh: () => session.refresh?.() ?? Promise.resolve(),
    flush: () => session.flush(),
    close: () => session.close(),
    mutationQueue: core.createProfileMutationQueue?.(),
    recordTerminal: (jobId, update) => session.recordTerminal(jobId, update),
    recordReaped: (jobId, evidence) => session.recordReaped(jobId, evidence),
    recordResult: (jobId, result, options) => {
      const typed = core.buildJobResult(result, {
        legacyProjection: result.legacyProjection,
      })
      return session.recordResult(jobId, typed, options)
    },
  }

  function reportError(code, error) {
    report(code, error?.message ?? String(error))
  }

  function invocationForParent(parentSessionId) {
    if (!parentSessionId || !board.profileId) return undefined
    return core.createInvocationContext({
      principal: { host: "pi", profileId, sessionId: parentSessionId, kind: "local" },
      scope: { host: "pi", profileId, parentSessionId },
    })
  }

  function publicJob(parentSessionId, job) {
    const invocation = invocationForParent(parentSessionId)
    if (!invocation) return undefined
    const project = typeof core.view === "function" ? core.view : core.toPublicJobDto
    if (typeof project !== "function") return undefined
    try {
      return project(job, invocation, { now: board.now() })
    } catch {
      return undefined
    }
  }

  function assertWritable() {
    if (session.readOnly) {
      const error = new Error(
        "ERR_PI_SESSION_READ_ONLY: This session is read-only because another live Pi process owns its session lock"
      )
      error.code = "ERR_PI_SESSION_READ_ONLY"
      throw error
    }
  }

  function assertDurable() {
    if (session.readOnly) assertWritable()
    if (!durable) {
      const error = new Error("This operation requires a writable persistent session")
      error.code = "ERR_PI_PERSISTENCE_DEGRADED"
      throw error
    }
  }

  function laneRootFor(jobId) {
    const job = session.get(jobId)
    if (!job) return jobId
    const jobsById = new Map(session.list().map((entry) => [entry.id, entry]))
    const visited = new Set()
    let current = job
    while (current?.previousJobId) {
      const predecessorId = current.previousJobId
      if (visited.has(predecessorId)) return predecessorId
      visited.add(predecessorId)
      const predecessor = jobsById.get(predecessorId)
      if (!predecessor) return predecessorId
      current = predecessor
    }
    return current.id
  }

  function withLaneLock(rootJobId, operation) {
    const previous = laneLocks.get(rootJobId) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(operation)
    laneLocks.set(rootJobId, next)
    return next.finally(() => {
      if (laneLocks.get(rootJobId) === next) laneLocks.delete(rootJobId)
    })
  }

  function nextAlias() {
    let highest = 0
    for (const job of session.list()) {
      const match = /^pi-(\d+)$/.exec(job.alias ?? "")
      if (match) highest = Math.max(highest, Number(match[1]))
    }
    return `pi-${highest + 1}`
  }

  function reserveChildName(parentSessionId, childName, previousJobId) {
    if (childName === undefined) return
    if (previousJobId !== undefined) {
      const resolved = resolveLaneReference(board.list({ parentSessionId }), previousJobId)
      if (resolved.root?.childName === childName) return
    }
    assertChildNameAvailable(childName, board.list({ parentSessionId }))
    const pending = pendingChildNames.get(parentSessionId) ?? new Set()
    if (pending.has(childName)) {
      const error = new Error(`Child name is already being launched: ${childName}`)
      error.code = "ERR_PI_CHILD_NAME"
      throw error
    }
    pending.add(childName)
    pendingChildNames.set(parentSessionId, pending)
  }

  function releaseChildName(parentSessionId, childName) {
    pendingChildNames.get(parentSessionId)?.delete(childName)
  }

  function createEntryForJob({ jobId, description, prompt, cwd, model, thinking }) {
    const owner = durable
      ? { kind: "job", host: "pi", profileId, parentSessionId, jobId }
      : undefined
    const handle = createTranscriptHandle({ jobId, description, prompt, cwd, model, thinking })
    const entry = {
      jobId,
      handle,
      owner,
      digest: undefined,
      terminal: false,
      terminalAt: undefined,
    }
    handle.subscribe(() => scheduleActivity())
    transcripts.set(jobId, entry)
    return entry
  }

  function scheduleActivity() {
    if (activityScheduled) return
    activityScheduled = true
    queueMicrotask(() => {
      activityScheduled = false
      for (const listener of [...activityListeners]) {
        try {
          listener()
        } catch {
          // A UI listener never changes native settlement.
        }
      }
    })
  }

  function subscribeActivity(listener) {
    if (typeof listener !== "function") return () => {}
    activityListeners.add(listener)
    return () => activityListeners.delete(listener)
  }

  function activityFor(jobId, maxChars) {
    const entry = transcripts.get(jobId)
    return entry ? formatActivity(entry.handle.activity(), maxChars) : undefined
  }

  function failureDigestFor(jobId) {
    return transcripts.get(jobId)?.digest
  }

  function completionSummaryFor(jobId) {
    const entry = transcripts.get(jobId)
    if (!entry) return undefined
    const entries = entry.handle.snapshot().entries
    let toolName
    let finalMessage
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const record = entries[index]
      if (!toolName && record.kind === "tool_call") toolName = record.toolName ?? "tool"
      if (!finalMessage && record.kind === "message" && record.role === "assistant") {
        const text = record.text ?? record.errorMessage
        if (typeof text === "string" && text.trim().length > 0) {
          finalMessage = sanitizeTranscriptText(text).replace(/\s+/g, " ").trim()
        }
      }
      if (toolName && finalMessage) break
    }
    return { toolName, finalMessage }
  }

  function transcriptArtifactFor(job) {
    return job?.result?.artifacts?.find((artifact) => artifact?.mediaType === TRANSCRIPT_MEDIA_TYPE)
  }

  function transcriptStatusFor(job) {
    const entry = transcripts.get(job.id)
    if (entry) {
      const activity = formatActivity(entry.handle.activity(), 120)
      return {
        available: true,
        source: entry.handle.frozen ? "memory" : "live",
        ...(activity ? { activity } : {}),
      }
    }
    if (transcriptArtifactFor(job)) return { available: true, source: "artifact" }
    return { available: false, source: "none", reason: "no transcript is available for this job" }
  }

  function prepareTranscriptTerminal(entry, event) {
    entry.handle.setTerminal({ state: event.state, error: event.error })
    entry.handle.freeze()
    entry.terminal = true
    entry.terminalAt = Date.now()
    if (FAILURE_STATES.has(event.state)) {
      entry.digest = formatFailureDigest(entry.handle.snapshot(), event.error)
    }
  }

  function pruneTranscripts() {
    const terminal = [...transcripts.values()]
      .filter((entry) => entry.terminal)
      .sort((left, right) => (left.terminalAt ?? 0) - (right.terminalAt ?? 0))
    let bytes = terminal.reduce(
      (total, entry) => total + Buffer.byteLength(JSON.stringify(entry.handle.snapshot().entries)),
      0
    )
    while (terminal.length > TRANSCRIPT_TERMINAL_LIMIT || bytes > TRANSCRIPT_MEMORY_BUDGET_BYTES) {
      const oldest = terminal.shift()
      if (!oldest) break
      bytes -= Buffer.byteLength(JSON.stringify(oldest.handle.snapshot().entries))
      transcripts.delete(oldest.jobId)
    }
  }

  function makeWriter(owner, { jobId, artifactKind }, { mediaType }) {
    let sourceBytes = 0
    let hash = createHash("sha256")
    let finished = false
    return {
      async start() {
        await session.startArtifact(jobId, artifactKind)
      },
      async write(chunk) {
        if (finished) throw new Error("artifact writer is already finalized")
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        sourceBytes += bytes.length
        hash.update(bytes)
        await session.appendArtifact(jobId, artifactKind, bytes)
      },
      async finalize({ complete = true } = {}) {
        if (finished) throw new Error("artifact writer is already finalized")
        finished = true
        return artifactReference(
          jobId,
          artifactKind,
          mediaType,
          sourceBytes,
          hash.digest("hex"),
          complete
        )
      },
      async abort() {
        finished = true
        await session.discardArtifact(jobId, artifactKind)
      },
    }
  }

  const artifacts = {
    createArtifactWriter: makeWriter,
    async writeArtifact(owner, importKey, { mediaType, bytes }) {
      const jobId = importKey.jobId
      const content = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
      await session.writeTranscript(jobId, content)
      return artifactReference(
        jobId,
        "transcript",
        mediaType,
        content.length,
        createHash("sha256").update(content).digest("hex")
      )
    },
    async importArtifact(owner, importKey, input = {}) {
      const jobId = owner?.jobId ?? importKey?.jobId
      if (!jobId) throw new Error("research artifact import requires a job")
      const bytes = Buffer.isBuffer(input.bytes)
        ? input.bytes
        : input.stagingPath
          ? await import("node:fs/promises").then((fs) => fs.readFile(input.stagingPath))
          : Buffer.from(String(input.bytes ?? ""))
      const sha256 = createHash("sha256").update(bytes).digest("hex")
      if (input.expectedSha256 && input.expectedSha256 !== sha256) {
        throw new Error("research artifact digest mismatch")
      }
      const taskId = importKey.taskId ?? "evidence"
      const kind = `research-${taskId}`
      await session.startArtifact(jobId, kind)
      await session.appendArtifact(jobId, kind, bytes)
      return artifactReference(
        jobId,
        kind,
        input.mediaType ?? "application/json",
        bytes.length,
        sha256
      )
    },
    async markReferenced() {},
    async abandonArtifact(owner, importKey) {
      if (importKey?.jobId && importKey?.artifactKind) {
        await session.discardArtifact(importKey.jobId, importKey.artifactKind)
      }
    },
    async readArtifact({ artifactId, offsetBytes = 0, maxBytes = 64 * 1024 }, invocation) {
      let identity = artifactIndex.get(artifactId)
      if (!identity && /^[0-9a-f]{64}$/.test(String(artifactId ?? ""))) {
        for (const candidate of session.list()) {
          for (const kind of ["transcript", "stdout", "stderr"]) {
            if (artifactIdFor(candidate.id, kind) === artifactId) {
              identity = { jobId: candidate.id, kind }
              break
            }
          }
          if (identity) break
          for (const task of candidate.result?.tasks ?? []) {
            for (const artifact of task.artifacts ?? []) {
              if (artifact.id === artifactId) {
                identity = { jobId: candidate.id, kind: `research-${task.taskId}`, research: true }
                break
              }
            }
            if (identity) break
          }
          if (identity) break
        }
      }
      if ((identity?.research || !identity) && !board.researchArtifacts) {
        await board.ensureResearchArtifacts?.()
      }
      if (identity?.research && board.researchArtifacts) {
        return board.researchArtifacts.readArtifact(
          { artifactId, offsetBytes, maxBytes },
          invocation
        )
      }
      if (!identity && board.researchArtifacts) {
        return board.researchArtifacts.readArtifact(
          { artifactId, offsetBytes, maxBytes },
          invocation
        )
      }
      if (!identity) {
        const error = new Error("Artifact not found")
        error.code = "ERR_ARTIFACT_NOT_FOUND"
        throw error
      }
      const { jobId, kind } = identity
      const job = session.get(jobId)
      if (
        !job ||
        (typeof core.isJobAuthorized === "function" && !core.isJobAuthorized(job, invocation))
      ) {
        const error = new Error("Artifact not found")
        error.code = "ERR_ARTIFACT_NOT_FOUND"
        throw error
      }
      const result = await session.readArtifact(artifactFileName(jobId, kind), {
        offset: offsetBytes,
        limit: maxBytes,
      })
      return {
        bytes: result.bytes,
        offsetBytes: result.offset,
        nextOffsetBytes: result.nextOffset,
        eof: result.eof,
      }
    },
    async close() {},
  }

  async function readTranscript(job, invocation, options = {}) {
    if (!job) return undefined
    if (typeof core.isJobAuthorized === "function" && !core.isJobAuthorized(job, invocation)) {
      return undefined
    }
    const entry = transcripts.get(job.id)
    if (entry) {
      const snapshot = entry.handle.snapshot()
      return {
        available: true,
        source: entry.handle.frozen ? "memory" : "live",
        ...sliceTranscript(snapshot, options),
      }
    }
    try {
      const chunks = []
      let offset = 0
      for (let index = 0; index < 8 && offset < MAX_TRANSCRIPT_DOCUMENT_BYTES; index += 1) {
        const read = await session.readTranscript(job.id, { offset, limit: 65536 })
        chunks.push(read.bytes)
        if (read.eof) break
        offset = read.nextOffset
      }
      const parsed = parseTranscriptDocument(Buffer.concat(chunks))
      if (!parsed)
        return { available: false, source: "none", reason: "transcript could not be parsed" }
      return { available: true, source: "artifact", ...sliceTranscript(parsed, options) }
    } catch {
      return { available: false, source: "none", reason: "no transcript is available for this job" }
    }
  }

  async function recordReaping(jobId, evidence) {
    if (closed || !evidence) return
    pendingReaping.set(jobId, { ...(pendingReaping.get(jobId) ?? {}), ...evidence })
    await flushReaping(jobId)
  }

  async function flushReaping(jobId) {
    const evidence = pendingReaping.get(jobId)
    if (!evidence) return
    const direct = evidence.direct
    const writerSafe =
      direct === "exited" || direct === "not_created" || evidence.failedSafe === true
    if (Object.keys(evidence).length > 0) {
      await session.recordReaped(jobId, { ...evidence, writerSafe, direct })
      if (pendingReaping.get(jobId) === evidence) pendingReaping.delete(jobId)
      if (pendingReaping.has(jobId)) return flushReaping(jobId)
    }
    if (writerSafe) {
      pendingLocalReaping.delete(jobId)
      await drainLaneQueue(laneRootFor(jobId))
    }
  }

  async function closeReaping(jobId) {
    await flushReaping(jobId)
    pendingLocalReaping.delete(jobId)
    await drainLaneQueue(laneRootFor(jobId))
  }

  async function startPreparedAttempt(entry) {
    const { job, description, prompt, cwd, model, thinking, onEvent, sessionFactory } = entry
    if (closed) return board.get(job.id)
    let childSession
    try {
      childSession = await sessionFactory(job)
    } catch (error) {
      await session.recordTerminal(job.id, {
        state: "failed",
        error: { code: "ERR_PI_SESSION_MATERIALIZE", message: error.message },
        writerSafe: true,
      })
      return board.get(job.id)
    }
    const attemptCwd = childSession?.cwd ?? cwd
    const transcriptEntry = createEntryForJob({
      jobId: job.id,
      description,
      prompt,
      cwd: attemptCwd,
      model,
      thinking,
    })
    pendingLocalReaping.add(job.id)
    let handle
    try {
      handle =
        runner.start({
          jobId: job.id,
          hostAttemptId: job.hostAttemptId ?? job.id,
          owner: transcriptEntry.owner,
          artifacts: durable ? artifacts : undefined,
          description,
          prompt,
          cwd: attemptCwd,
          model,
          thinking,
          onEvent,
          onSpawn: ({ pid }) => {
            void session
              .recordStarted(job.id, {
                pid,
                sessionFileName: childSession?.sessionFile
                  ? path.basename(childSession.sessionFile)
                  : `${job.id}.jsonl`,
              })
              .catch((error) => reportError("ERR_PI_SESSION_STARTED", error))
          },
          transcript: transcriptEntry.handle,
          onReaping: (reaping) => recordReaping(job.id, reaping),
          onReapingClosed: () => closeReaping(job.id),
          onExit: (event) => registerSettlement(job.id, event),
          session: childSession,
          previousJobId: job.previousJobId,
        }) ?? {}
    } catch (error) {
      transcripts.delete(job.id)
      pendingLocalReaping.delete(job.id)
      await session.recordTerminal(job.id, {
        state: "failed",
        error: { code: "ERR_PI_RUNNER_START", message: error.message },
        writerSafe: false,
        admission: "unknown",
      })
      throw error
    }
    if (Number.isSafeInteger(handle?.pid) && handle.pid > 0) {
      await session.recordStarted(job.id, {
        pid: handle.pid,
        sessionFileName: childSession?.sessionFile
          ? path.basename(childSession.sessionFile)
          : `${job.id}.jsonl`,
      })
    }
    if (!TERMINAL.has(session.get(job.id)?.executionState)) handles.set(job.id, handle)
    releaseChildName(job.parentSessionId, job.childName)
    return board.get(job.id)
  }

  async function startAttempt(input) {
    assertWritable()
    const { parentSessionId, childName, previousJobId, defer } = input
    reserveChildName(parentSessionId, childName, previousJobId)
    try {
      const jobId = input.hostAttemptId ?? idGenerator()
      const job = await session.recordLaunch({
        parentSessionId,
        jobId,
        rootJobId: previousJobId ? laneRootFor(previousJobId) : jobId,
        previousJobId: previousJobId ?? null,
        alias: nextAlias(),
        childName,
        agent: "pi",
        description: input.description,
        resumable:
          input.resumable !== false && input.resultBinding === undefined && !session.ephemeral,
        ephemeral:
          input.resumable === false || input.resultBinding !== undefined || session.ephemeral,
        mode:
          input.resumable === false || input.resultBinding !== undefined || session.ephemeral
            ? "ephemeral"
            : "fresh",
        launchKey: input.launchKey,
        resultBinding: input.resultBinding,
        requestHash: input.requestHash,
        leaseAttempts: input.leaseAttempts,
        hostAttemptId: input.hostAttemptId ?? jobId,
      })
      ownedIds.add(jobId)
      const entry = {
        ...input,
        job: board.get(jobId),
        sessionFactory:
          input.sessionFactory ??
          (input.resumable === false || input.resultBinding !== undefined || session.ephemeral
            ? async () => undefined
            : (current) => sessionStore.fresh({ rootJobId: current.id })),
      }
      if (defer) return queueAttempt(entry)
      return startPreparedAttempt(entry)
    } catch (error) {
      releaseChildName(parentSessionId, childName)
      throw error
    }
  }

  function queueAttempt(entry) {
    queuedAttempts.set(entry.job.id, entry)
    return { job: entry.job, rootJobId: laneRootFor(entry.job.id), delivery: "queued" }
  }

  async function launch(input) {
    return startAttempt(input)
  }

  async function launchFork(input) {
    assertDurable()
    const prepared = await sessionStore.prepareFork(input)
    return startAttempt({
      ...input,
      sessionFactory: (job) => sessionStore.materializeFork({ rootJobId: job.id, prepared }),
    })
  }

  async function launchKeyed(input = {}) {
    assertDurable()
    const { launchKey } = input
    if (typeof launchKey !== "string" || launchKey.length === 0) return startAttempt(input)
    const fingerprint =
      input.requestHash ??
      (typeof core.canonicalLaunchRequest === "function"
        ? core.canonicalLaunchRequest({
            host: "pi",
            profileId,
            parentSessionId: input.parentSessionId,
            agent: input.agent ?? "pi",
            prompt: input.prompt,
            cwd: input.cwd,
            model: input.model,
            thinking: input.thinking,
            resultBinding: input.resultBinding,
            leaseAttempts: input.leaseAttempts,
            retryGrant: input.retryGrant,
            hostAttemptId: input.hostAttemptId || input.attemptId || "attempt-1",
          }).requestHash
        : undefined)
    const previous = keyedAttempts.get(launchKey)
    if (previous) {
      if (previous.requestHash !== fingerprint) {
        const error = new Error("The launch key is already bound to a different request")
        error.code = "ERR_LAUNCH_REQUEST_CONFLICT"
        throw error
      }
      return previous.result
    }
    const result = await startAttempt({ ...input, requestHash: fingerprint, resumable: false })
    keyedAttempts.set(launchKey, { requestHash: fingerprint, result })
    return {
      action: "start",
      job: result,
      attemptId: result.hostAttemptId ?? result.id,
      requestHash: fingerprint,
      replay: "never",
    }
  }

  async function sendMessage({
    parentSessionId,
    reference,
    message,
    model,
    thinking,
    onEvent,
    cwd,
  }) {
    assertDurable()
    const initial = resolveLaneReference(board.list({ parentSessionId }), reference)
    const rootJobId = initial.root.id
    const result = await withLaneLock(rootJobId, async () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const resolved = resolveLaneReference(board.list({ parentSessionId }), reference)
        if (!isContinuableJob(resolved.root)) {
          const error = new Error("Trusted research lanes are not continuable")
          error.code = "ERR_PI_LANE_NOT_CONTINUABLE"
          throw error
        }
        const latest = resolved.latest
        const jobsById = new Map(board.list().map((job) => [job.id, job]))
        if (TERMINAL.has(latest.executionState) && !isNativeWriterSafe(latest)) {
          const error = new Error("The previous native writer has not been proven to exit")
          error.code = "ERR_PI_LANE_RECONCILE_REQUIRED"
          throw error
        }
        const readiness = laneReadiness(latest, jobsById)
        if (!readiness.ready && readiness.code === "ERR_PI_LANE_RECONCILE_REQUIRED") {
          const error = new Error("A preceding native writer has not been proven to exit")
          error.code = "ERR_PI_LANE_RECONCILE_REQUIRED"
          throw error
        }
        try {
          const next = await startAttempt({
            parentSessionId,
            description: latest.description,
            prompt: message,
            cwd,
            model,
            thinking,
            onEvent,
            previousJobId: latest.id,
            childName: latest.childName,
            sessionFactory: (job) => sessionStore.resume({ rootJobId }),
            defer: latest.executionState === "running" || latest.executionState === "cancelling",
          })
          return next?.delivery
            ? next
            : {
                job: next,
                rootJobId,
                delivery: next?.executionState === "failed" ? "failed" : "started",
              }
        } catch (error) {
          if (error?.code !== "ERR_LANE_SUCCESSOR_EXISTS" || attempt === 1) throw error
        }
      }
      throw new Error("unreachable")
    })
    if (result.delivery === "queued") {
      await drainLaneQueue(rootJobId)
      const current = board.get(result.job.id) ?? result.job
      return {
        ...result,
        job: current,
        delivery:
          current.executionState === "failed"
            ? "failed"
            : current.launch?.admission === "prepared"
              ? "queued"
              : "started",
      }
    }
    return result
  }

  async function drainLaneQueue(rootJobId) {
    return withLaneLock(rootJobId, async () => {
      if (closed) return { startedIds: [] }
      const startedIds = []
      const failedIds = []
      for (const entry of [...queuedAttempts.values()]) {
        if (laneRootFor(entry.job.id) !== rootJobId) continue
        const current = board.get(entry.job.id) ?? entry.job
        if (TERMINAL.has(current.executionState)) {
          queuedAttempts.delete(current.id)
          releaseChildName(current.parentSessionId, current.childName)
          continue
        }
        const readiness = laneReadiness(current, new Map(board.list().map((job) => [job.id, job])))
        if (!readiness.ready) {
          if (
            readiness.code === "ERR_PI_LANE_RECONCILE_REQUIRED" &&
            !pendingLocalReaping.has(readiness.ancestorId)
          ) {
            await session.recordTerminal(current.id, {
              state: "failed",
              error: {
                code: "ERR_PI_LANE_RECONCILE_REQUIRED",
                message:
                  "The preceding native writer could not be proven to have exited; start a fresh lane",
              },
              writerSafe: true,
            })
            queuedAttempts.delete(current.id)
            releaseChildName(current.parentSessionId, current.childName)
            failedIds.push(current.id)
          }
          continue
        }
        try {
          const started = await startPreparedAttempt(entry)
          if (started?.executionState === "failed") failedIds.push(current.id)
          else startedIds.push(current.id)
        } catch (error) {
          await session.recordTerminal(current.id, {
            state: "failed",
            error: { code: "ERR_PI_SESSION_START", message: error.message },
            writerSafe: false,
          })
          failedIds.push(current.id)
        } finally {
          queuedAttempts.delete(current.id)
          if (TERMINAL.has(board.get(current.id)?.executionState)) {
            releaseChildName(current.parentSessionId, current.childName)
          }
        }
      }
      if (failedIds.length > 0) await notifyLaneOutcomes(rootJobId)
      return { startedIds }
    })
  }

  async function notifyLaneOutcomes(rootJobId) {
    const hasQueued = [...queuedAttempts.values()].some(
      (entry) =>
        laneRootFor(entry.job.id) === rootJobId &&
        !TERMINAL.has(board.get(entry.job.id)?.executionState ?? entry.job.executionState)
    )
    const hasActive = board
      .list()
      .some(
        (job) =>
          laneRootFor(job.id) === rootJobId &&
          (job.executionState === "running" || job.executionState === "cancelling") &&
          job.launch?.admission !== "prepared"
      )
    if (hasQueued || hasActive) return
    for (const job of board.list()) {
      if (
        laneRootFor(job.id) === rootJobId &&
        TERMINAL.has(job.executionState) &&
        job.notificationState === "pending"
      ) {
        onTerminal?.(board.get(job.id))
      }
    }
  }

  function isForeignAttempt(job, event) {
    const boundAttempt = job.launch?.hostAttemptId
    const eventAttempt = event?.hostAttemptId
    return eventAttempt !== undefined && boundAttempt !== undefined && eventAttempt !== boundAttempt
  }

  function isPreCreationSettlement(event) {
    return (
      event.direct === "not_created" ||
      event.reaping?.direct === "not_created" ||
      event.spawnEvidence?.creation === "not_created"
    )
  }

  function settlementWriterSafe(event, preCreation) {
    return (
      preCreation ||
      event.direct === "exited" ||
      event.reaping?.direct === "exited" ||
      event.reaping?.failedSafe === true
    )
  }

  async function recordSettlementResult(jobId, job, event, entry, preCreation) {
    const resultBinding = job.launch?.resultBinding !== undefined
    if (resultBinding && event.state === "completed") return
    let typed = event.result
    if (!resultBinding && !preCreation && entry && durable) {
      const bytes = encodeTranscriptDocument(entry.handle.snapshot())
      if (closed) return
      let ref
      try {
        ref = await artifacts.writeArtifact(
          entry.owner,
          { jobId, artifactKind: "transcript" },
          { mediaType: TRANSCRIPT_MEDIA_TYPE, bytes }
        )
      } catch (error) {
        reportError("ERR_PI_TRANSCRIPT_ARTIFACT", error)
        await artifacts.abandonArtifact(
          entry.owner,
          { jobId, artifactKind: "transcript" },
          { reason: "transcript write failed" }
        )
      }
      if (ref) {
        typed = {
          ...(typed ?? {}),
          artifacts: [...(typed?.artifacts ?? []), ref],
        }
      }
    }
    if (!typed) return
    typed.legacyProjection ??= {
      executionState: event.state,
      resultSummary: event.resultSummary,
      error: event.error,
    }
    if (closed) return
    await board.recordResult(jobId, typed, { attemptId: job.launch.hostAttemptId })
  }

  async function settle(jobId, event) {
    if (closed) return recordReaping(jobId, event?.reaping)
    const job = board.get(jobId)
    if (!job) return
    if (isForeignAttempt(job, event)) {
      await recordReaping(jobId, event.reaping)
      return
    }
    if (event.reaping) await recordReaping(jobId, event.reaping)
    const entry = transcripts.get(jobId)
    if (entry) prepareTranscriptTerminal(entry, event)
    const preCreation = isPreCreationSettlement(event)
    if (preCreation) transcripts.delete(jobId)
    if (!TERMINAL.has(job.executionState)) {
      await session.recordTerminal(jobId, {
        state: event.state,
        summary: event.resultSummary,
        error: event.error,
        writerSafe: settlementWriterSafe(event, preCreation),
      })
      handles.delete(jobId)
      if (closed) return
      await recordSettlementResult(jobId, job, event, entry, preCreation)
    }
    await flushReaping(jobId)
    pruneTranscripts()
    await drainLaneQueue(laneRootFor(jobId))
    await notifyLaneOutcomes(laneRootFor(jobId))
  }

  function registerSettlement(jobId, event) {
    handles.delete(jobId)
    const promise = track(settle(jobId, event))
    settlementPromises.set(jobId, promise)
    promise
      .finally(() => {
        if (settlementPromises.get(jobId) === promise) settlementPromises.delete(jobId)
      })
      .catch(() => {})
    return promise
  }

  async function cancelActiveAttempt(before) {
    const settling = settlementPromises.get(before.id)
    if (settling) return board.get(before.id)
    const handle = handles.get(before.id)
    if (before.executionState === "running" && handle?.cancellationSupported === false)
      return before
    if (before.launch?.admission === "prepared") {
      await session.requestCancellation(before.id)
      await session.recordTerminal(before.id, { state: "cancelled", writerSafe: true })
      return board.get(before.id)
    }
    const job = await session.requestCancellation(before.id)
    if (before.executionState === "running" && job.executionState === "cancelling")
      handle?.cancel?.()
    return board.get(before.id)
  }

  async function cancel(idOrAlias) {
    assertWritable()
    const before = board.get(idOrAlias)
    if (!before) return before
    const settling = settlementPromises.get(before.id)
    if (settling) {
      await Promise.resolve(settling).catch(() => {})
      return board.get(before.id)
    }
    const rootJobId = laneRootFor(before.id)
    return withLaneLock(rootJobId, async () => {
      const current = board.get(before.id) ?? before
      if (queuedAttempts.has(before.id)) queuedAttempts.delete(before.id)
      releaseChildName(current.parentSessionId, current.childName)
      return cancelActiveAttempt(current)
    })
  }

  async function cancelExactAttempt(target) {
    assertWritable()
    if (!target) return { accepted: false, executionState: "stale" }
    return withLaneLock(target.laneId, async () => {
      const current = board.get(target.attemptId)
      if (!current || laneRootFor(current.id) !== target.laneId) {
        return { accepted: false, executionState: "stale" }
      }
      const queueState =
        current.launch?.admission === "prepared" && queuedAttempts.has(current.id)
          ? "queued"
          : "active"
      if (current.executionState !== target.executionState || queueState !== target.queueState) {
        return { accepted: false, executionState: "stale" }
      }
      if (settlementPromises.has(current.id)) {
        return { accepted: false, executionState: "stale" }
      }
      if (queueState === "queued") {
        queuedAttempts.delete(current.id)
        releaseChildName(current.parentSessionId, current.childName)
      }
      const job = await cancelActiveAttempt(current)
      return { accepted: true, executionState: job.executionState }
    })
  }

  async function laneStatuses(parentSessionId) {
    const jobs = board.list({ parentSessionId })
    const jobsById = new Map(jobs.map((job) => [job.id, job]))
    const queuedAttemptIds = new Set(
      [...queuedAttempts.keys()].filter((jobId) => !TERMINAL.has(board.get(jobId)?.executionState))
    )
    const liveOwned = new Set(board.snapshot().liveOwnedJobIds)
    for (const job of jobs) {
      if (job.launch?.admission === "prepared" && liveOwned.has(job.id))
        queuedAttemptIds.add(job.id)
    }
    const projected = projectPiLanes(jobs, { queuedAttemptIds })
    const resumableRoots = new Map()
    for (const lane of projected) {
      const root = jobsById.get(lane.id)
      let resumable = durable && !lane.linkError && isContinuableJob(root)
      if (resumable) {
        for (const attemptId of lane.attemptIds) {
          const attempt = jobsById.get(attemptId)
          if (TERMINAL.has(attempt?.executionState) && !isNativeWriterSafe(attempt)) {
            resumable = false
            break
          }
        }
      }
      if (resumable) {
        try {
          await sessionStore.resume({ rootJobId: lane.id })
        } catch {
          resumable = false
        }
      }
      resumableRoots.set(lane.id, resumable)
    }
    return projectPiLanes(jobs, { queuedAttemptIds, resumableRoots })
  }

  async function contextBlock(parentSessionId) {
    const rawJobs = board.list({ parentSessionId })
    const queuedIds = new Set(queuedAttempts.keys())
    const jobs = rawJobs.map((job) => publicJob(parentSessionId, job)).filter(Boolean)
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
    const queued = active.filter((job) => queuedIds.has(job.id))
    const running = active.filter((job) => !queuedIds.has(job.id))
    for (const [title, selected] of [
      ["Running", running],
      ["Queued", queued],
    ]) {
      if (selected.length === 0) continue
      lines.push(`#### ${title}`)
      for (const job of selected) {
        lines.push(
          `- ${job.alias} / ${job.id} / ${job.agent} / ${title === "Queued" ? "queued" : job.executionState}`
        )
        lines.push(`  Objective: ${job.description}`)
      }
      lines.push("")
    }
    if (pending.length > 0) {
      lines.push(core.JOB_BOARD_PENDING_HEADING)
      let digestBytes = 0
      let digestLines = 0
      for (const job of pending) {
        lines.push(`- ${job.alias} / ${job.id} / ${job.agent} / ${job.executionState}`)
        lines.push(`  Objective: ${job.description}`)
        const preview = job.resultPreview ?? ""
        if (preview.length > 0) lines.push(`  Result: ${preview.slice(0, 2000)}`)
        if (job.error !== undefined) lines.push(`  Error: ${job.error.message ?? ""}`)
        if (FAILURE_STATES.has(job.executionState)) {
          const digest = failureDigestFor(job.id)
          if (digest) {
            const rendered = []
            for (const line of digest.split("\n")) {
              if (digestLines >= FAILURE_NOTE_MAX_LINES) break
              const remaining = FAILURE_NOTE_MAX_BYTES - digestBytes
              if (remaining <= 16) break
              const bounded = truncateUtf8Bytes(`  ${line}`, Math.min(remaining, 400)).text
              rendered.push(bounded)
              digestBytes += Buffer.byteLength(bounded, "utf8") + 1
              digestLines += 1
            }
            if (rendered.length > 0) lines.push("  Failure trace:", ...rendered)
          }
        }
      }
      lines.push(
        "",
        "These outcomes were delivered once. Pi has no acknowledgement boundary: use `parallel_status` before relying on a result."
      )
    }
    return { text: lines.join("\n"), pendingIds: pending.map((job) => job.id) }
  }

  async function snapshotText(parentSessionId) {
    const invocation = invocationForParent(parentSessionId)
    if (!invocation) return "No background tasks."
    const lanes = await laneStatuses(parentSessionId)
    if (lanes.length === 0) return "No background tasks."
    const now = board.now()
    const displayLanes = lanes.map((lane) => {
      const attemptId = lane.activeAttemptId ?? lane.latestJobId
      const attempt = board.get(attemptId)
      const active = lane.activeAttemptId !== undefined
      const end = active ? now : Number(attempt?.terminalAt ?? now)
      return {
        ...lane,
        elapsedSeconds: Math.max(0, Math.round((end - Number(attempt?.launchedAt ?? now)) / 1000)),
        activity: active ? activityFor(attemptId, 80) : undefined,
      }
    })
    const lines = formatPlainRosterLines({ lanes: displayLanes })
    const details = board
      .list({ parentSessionId })
      .map((job) => publicJob(parentSessionId, job))
      .filter(Boolean)
      .filter((job) => job.notificationState === "pending" || job.notificationState === "injected")
    if (details.length > 0) {
      lines.push("", "Outcomes")
      let digestBytes = 0
      for (const job of details) {
        lines.push(`- ${job.alias} / ${job.executionState} / ${job.notificationState}`)
        const preview = job.resultPreview ?? ""
        if (preview.length > 0) lines.push(`  Result: ${preview.slice(0, 500)}`)
        if (job.error !== undefined) lines.push(`  Error: ${job.error.message ?? ""}`)
        if (FAILURE_STATES.has(job.executionState)) {
          const digest = failureDigestFor(job.id)
          if (digest) {
            const remaining = SNAPSHOT_DIGEST_MAX_BYTES - digestBytes
            if (remaining > 32) {
              const bounded = truncateUtf8Bytes(digest, remaining).text
              lines.push("  Failure trace:", ...bounded.split("\n").map((line) => `  ${line}`))
              digestBytes += Buffer.byteLength(bounded, "utf8") + 1
            }
          }
        }
      }
    }
    return lines.join("\n")
  }

  async function detailsText(resolved, parentSessionId) {
    const lane = resolved?.lane
    if (!lane) return "No background subagents."
    const attemptId =
      lane.selectedAttemptId ??
      lane.activeAttemptId ??
      lane.attemptIds?.filter((id) => !lane.queuedAttemptIds?.includes(id)).at(-1) ??
      lane.latestJobId
    const entries = []
    const handle = attemptId ? transcripts.get(attemptId)?.handle : undefined
    if (handle) entries.push(...handle.snapshot().entries)
    else if (attemptId) {
      const result = await readTranscript(
        board.get(attemptId),
        invocationForParent(parentSessionId ?? board.get(attemptId)?.parentSessionId),
        { all: true }
      )
      if (result?.available) entries.push(...result.entries)
    }
    return formatAgentDetails(
      {
        selectedLaneId: lane.id,
        lanes: [lane],
        transcript: {
          available: entries.length > 0,
          lines: entries.map(formatTranscriptEntryHuman),
        },
        lane,
      },
      80,
      undefined,
      { rows: 50 }
    ).join("\n")
  }

  function dispose({ interrupt = true } = {}) {
    disposed ??= (async () => {
      closed = true
      await Promise.allSettled([...laneLocks.values()])
      for (const entry of [...queuedAttempts.values()]) {
        await session.recordTerminal(entry.job.id, {
          state: "interrupted",
          error: restartError(),
          writerSafe: true,
        })
        releaseChildName(entry.parentSessionId, entry.job.childName)
      }
      queuedAttempts.clear()
      for (const [jobId, handle] of handles) {
        if (interrupt) {
          try {
            await handle?.cancel?.()
          } catch {
            // Native cancellation is best effort during host shutdown.
          }
        }
        if (interrupt && !TERMINAL.has(session.get(jobId)?.executionState)) {
          await session.recordTerminal(jobId, {
            state: "interrupted",
            error: restartError(),
            writerSafe: false,
          })
        }
      }
      handles.clear()
      await Promise.allSettled([...pendingResults])
      activityListeners.clear()
      settlementPromises.clear()
      pendingLocalReaping.clear()
      pendingReaping.clear()
      pendingChildNames.clear()
      laneLocks.clear()
      await board.flush()
      await board.close()
    })()
    return disposed
  }

  return {
    board,
    get capabilities() {
      if (typeof core.resolveHostCapabilities !== "function") return undefined
      return core.resolveHostCapabilities({
        host: "pi",
        hostVersion,
        evidence: {
          ownership: durable ? "owned" : "not-owner",
          board: { status: durable ? "durable" : "inline", writable: durable, artifacts: durable },
          os: {
            "process-group": supervisorCapabilities?.group === true,
            "process-direct": supervisorCapabilities?.direct === true,
          },
          activation: { tools: true },
        },
      })
    },
    launch,
    launchFork,
    launchKeyed,
    sendMessage,
    drainLaneQueue,
    laneStatuses,
    cancel,
    cancelExactAttempt,
    markInjected: (ids) => session.markInjected(ids),
    snapshotText,
    detailsText,
    contextBlock,
    readTranscript,
    transcriptStatusFor,
    subscribeActivity,
    activityFor,
    failureDigestFor,
    completionSummaryFor,
    liveTranscript: (jobId) => transcripts.get(jobId)?.handle,
    dispose,
    async acquireResearchWriter() {
      assertDurable()
      return {
        status: "owned",
        admissionOpen: true,
        assertOwned() {},
        async verify() {},
        async close() {},
      }
    },
    persistence: durable ? "durable" : "isolated",
    owner: durable ? { pid: process.pid, kind: "session" } : null,
    lockError: durable
      ? null
      : (sessionOpenError ??
        Object.assign(new Error("ERR_PI_SESSION_READ_ONLY: session is read-only"), {
          code: "ERR_PI_SESSION_READ_ONLY",
        })),
    profileId,
    artifacts: durable ? artifacts : undefined,
    durable,
  }
}
