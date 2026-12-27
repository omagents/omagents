import { randomUUID } from "node:crypto"
import defaultFs from "node:fs/promises"

import { platformPath, sanitizePublicError, sanitizePublicText } from "@omagents/core"

export const SESSION_BOARD_SCHEMA_VERSION = 1
export const SESSION_TRANSCRIPT_READ_MAX_BYTES = 64 * 1024

const ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/
const FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl$/
const TERMINAL_STATES = new Set(["completed", "failed", "cancelled", "interrupted"])
const ACTIVE_STATES = new Set(["prepared", "running", "cancelling"])
const SINGLE_SEGMENT_ABSOLUTE_PATH = /(^|[\s=(["'])(\/[^\s/]+)/g

function fail(code, message) {
  const error = new Error(`${code}: ${message}`)
  error.code = code
  return error
}

function normalizeClock(clock) {
  if (clock === undefined) return Date.now
  if (typeof clock === "function") return clock
  if (typeof clock?.now === "function") return () => clock.now()
  throw new TypeError("clock must be a function or an object with now()")
}

function timestamp(value) {
  const result = value instanceof Date ? value.getTime() : value
  if (!Number.isFinite(result)) throw new TypeError("clock must return a finite timestamp")
  return result
}

function assertId(value, label = "id") {
  if (typeof value !== "string" || value.length > 128 || !ID_PATTERN.test(value)) {
    throw fail("ERR_PI_SESSION_ID", `Invalid ${label}: ${String(value)}`)
  }
  return value
}

function optionalName(value, fallback = null) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== "string" || value.length === 0 || value.length > 128) {
    throw fail("ERR_PI_SESSION_ID", "alias and childName must be non-empty bounded strings")
  }
  return cleanText(value)
}

function cleanText(value) {
  return sanitizePublicText(value ?? "").replace(
    SINGLE_SEGMENT_ABSOLUTE_PATH,
    (_match, prefix) => `${prefix}[path]`
  )
}

function sanitizeValue(value, depth = 0) {
  if (value === undefined || value === null) return value
  if (typeof value === "string") return cleanText(value)
  if (depth >= 8) return undefined
  if (Array.isArray(value)) return value.map((entry) => sanitizeValue(entry, depth + 1))
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, sanitizeValue(entry, depth + 1)])
    )
  }
  return value
}

function isTerminal(job) {
  return TERMINAL_STATES.has(job?.executionState)
}

function setState(job, state) {
  job.executionState = state
  job.state = state
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // Only ESRCH proves absence. Permission and platform ambiguity must never
    // authorize a second writer to the same child session.
    return error?.code !== "ESRCH"
  }
}

function toBuffer(content) {
  if (Buffer.isBuffer(content)) return content
  if (content instanceof Uint8Array) return Buffer.from(content)
  if (typeof content === "string") return Buffer.from(content, "utf8")
  throw new TypeError("transcript content must be a string, Buffer, or Uint8Array")
}

/**
 * Open one parent session's append-only subagent event log.
 *
 * Reads are synchronous snapshots of the replayed in-memory state. Mutations
 * update that state immediately and resolve after their ordered append lands.
 */
export async function openSessionBoard({
  configDir,
  parentSessionId,
  clock,
  platform = process.platform,
  fs = defaultFs,
  ephemeral = false,
  observer = false,
} = {}) {
  if (typeof configDir !== "string" || configDir.length === 0) {
    throw new TypeError("openSessionBoard requires a config directory")
  }
  assertId(parentSessionId, "parentSessionId")
  const now = normalizeClock(clock)
  const path = platformPath(platform)
  const configRoot = path.resolve(configDir)
  const sessionDir = path.resolve(configRoot, "omagents", "sessions", parentSessionId)
  const subagentsDir = path.join(sessionDir, "subagents")
  const transcriptsDir = path.join(sessionDir, "transcripts")
  const boardFile = path.join(sessionDir, "board.jsonl")
  const lockFile = path.join(sessionDir, "session.lock")
  const jobs = new Map()
  const memoryArtifacts = new Map()
  const listeners = new Set()
  const diagnostics = []
  let readOnly = observer === true
  let ownedLockToken
  let revision = 0
  let queue = Promise.resolve()
  let queueError
  let closing = false
  let closed = false
  let closePromise

  function assertContained(root, candidate) {
    const relative = path.relative(path.resolve(root), path.resolve(candidate))
    if (
      relative.length === 0 ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw fail("ERR_PI_SESSION_PATH", "A session path escapes its private directory")
    }
    return candidate
  }

  function safeFile(root, name) {
    if (typeof name !== "string" || name.length > 240 || !FILE_PATTERN.test(name)) {
      throw fail("ERR_PI_SESSION_PATH", `Unsafe session file name: ${String(name)}`)
    }
    const candidate = assertContained(root, path.resolve(root, name))
    if (path.dirname(candidate) !== path.resolve(root)) {
      throw fail("ERR_PI_SESSION_PATH", "A session file must be a direct child of its directory")
    }
    return candidate
  }

  async function ensureDirectory(directory, containmentRoot) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    if (typeof fs.chmod === "function") await fs.chmod(directory, 0o700)
    const [realDirectory, realRoot] = await Promise.all([
      fs.realpath(directory),
      fs.realpath(containmentRoot),
    ])
    assertContained(realRoot, realDirectory)
  }

  function diagnostic(level, code, message, details = {}) {
    diagnostics.push({ level, code, message, ...details })
  }

  async function acquireLock() {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const token = randomUUID()
      const record = {
        v: SESSION_BOARD_SCHEMA_VERSION,
        pid: process.pid,
        startedAt: new Date(timestamp(now())).toISOString(),
        token,
      }
      try {
        await fs.writeFile(lockFile, `${JSON.stringify(record)}\n`, {
          flag: "wx",
          mode: 0o600,
        })
        ownedLockToken = token
        return false
      } catch (error) {
        if (error?.code !== "EEXIST") throw error
      }

      let existing
      try {
        existing = JSON.parse(await fs.readFile(lockFile, "utf8"))
      } catch {
        existing = undefined
      }
      if (Number.isInteger(existing?.pid) && existing.pid > 0 && processAlive(existing.pid)) {
        diagnostic(
          "warning",
          "PI_SESSION_READ_ONLY",
          "Session board is read-only because another live process owns session.lock"
        )
        return true
      }
      // Dead, malformed, and unreadable locks are advisory residue, not a
      // recovery state. Remove only the lock carrier and retry atomic creation.
      await fs.rm(lockFile, { force: true })
    }
    throw fail("ERR_PI_SESSION_LOCK", "Could not acquire the session lock")
  }

  async function releaseLock() {
    if (ownedLockToken === undefined) return
    const token = ownedLockToken
    ownedLockToken = undefined
    let existing
    try {
      existing = JSON.parse(await fs.readFile(lockFile, "utf8"))
    } catch (error) {
      if (error?.code !== "ENOENT") return
    }
    if (existing?.token === token) await fs.rm(lockFile, { force: true })
  }

  function find(idOrAlias) {
    if (typeof idOrAlias !== "string") return undefined
    const direct = jobs.get(idOrAlias)
    if (direct) return direct
    return [...jobs.values()].find((job) => job.alias === idOrAlias)
  }

  function snapshot(job) {
    return clone(job)
  }

  function applyEvent(event) {
    if (event?.v !== SESSION_BOARD_SCHEMA_VERSION || typeof event.type !== "string") {
      throw fail("ERR_PI_SESSION_REPLAY", "Unsupported session board event")
    }
    if (event.type === "launch") {
      if (jobs.has(event.jobId)) {
        throw fail("ERR_PI_SESSION_REPLAY", `Duplicate launch for ${event.jobId}`)
      }
      const job = {
        id: event.jobId,
        jobId: event.jobId,
        host: "pi",
        parentSessionId: event.parentSessionId ?? parentSessionId,
        rootJobId: event.rootJobId,
        previousJobId: event.previousJobId ?? null,
        alias: event.alias ?? null,
        childName: event.childName ?? null,
        agent: event.agent,
        description: event.description,
        resumable: event.resumable,
        ephemeral: event.ephemeral,
        mode: event.mode,
        launchKey: event.launchKey ?? undefined,
        resultBinding: event.resultBinding ?? undefined,
        requestHash: event.requestHash ?? undefined,
        leaseAttempts: event.leaseAttempts ?? undefined,
        hostAttemptId: event.hostAttemptId ?? event.jobId,
        executionState: "prepared",
        state: "prepared",
        launchedAt: event.ts,
        updatedAt: event.ts,
      }
      jobs.set(job.id, job)
      revision += 1
      return job
    }

    const job = jobs.get(event.jobId)
    if (!job) throw fail("ERR_PI_SESSION_REPLAY", `Unknown job event: ${event.jobId}`)
    if (event.type === "started") {
      if (isTerminal(job)) return job
      job.pid = event.pid
      job.sessionFileName = event.sessionFileName
      job.startedAt = event.ts
      job.updatedAt = event.ts
      if (job.executionState === "prepared") setState(job, "running")
    } else if (event.type === "cancelling") {
      if (isTerminal(job)) return job
      setState(job, "cancelling")
      job.cancelRequestedAt = event.ts
      job.updatedAt = event.ts
    } else if (event.type === "terminal") {
      if (isTerminal(job)) return job
      if (!TERMINAL_STATES.has(event.state)) {
        throw fail("ERR_PI_SESSION_REPLAY", `Invalid terminal state: ${event.state}`)
      }
      setState(job, event.state)
      job.summary = event.summary
      job.resultSummary = event.summary
      job.transcriptFileName = event.transcriptFileName
      job.error = event.error ?? null
      job.exitCode = event.exitCode ?? null
      job.writerSafe = event.writerSafe === true
      if (event.admission !== undefined) job.admission = event.admission
      job.reaping = {
        ...(job.reaping ?? {}),
        writerSafe: job.writerSafe,
        ...(job.writerSafe && job.reaping?.direct === undefined
          ? { direct: job.pid === undefined ? "not_created" : "exited" }
          : {}),
      }
      job.notificationState = "pending"
      job.terminalAt = event.ts
      job.updatedAt = event.ts
    } else if (event.type === "reaped") {
      if (event.result !== undefined) job.result = event.result
      job.writerSafe = job.writerSafe === true || event.writerSafe === true
      if (event.direct !== undefined) job.direct = event.direct
      job.reaping = {
        ...(job.reaping ?? {}),
        ...(event.evidence ?? {}),
        ...(event.direct === undefined ? {} : { direct: event.direct }),
        writerSafe: job.writerSafe,
      }
      job.reapedAt = event.ts
    } else if (event.type === "injected") {
      if (isTerminal(job) && job.notificationState === "pending") {
        job.notificationState = "injected"
        job.injectedAt = event.ts
        job.updatedAt = event.ts
      } else {
        return job
      }
    } else {
      throw fail("ERR_PI_SESSION_REPLAY", `Unknown session event type: ${event.type}`)
    }
    revision += 1
    return job
  }

  function enqueue(operation) {
    const result = queue.then(() => {
      if (queueError) throw queueError
      return operation()
    })
    queue = result.catch((error) => {
      queueError ??= error
    })
    return result
  }

  function appendEvent(event) {
    if (ephemeral) return Promise.resolve()
    const line = `${JSON.stringify(event)}\n`
    return enqueue(async () => {
      await fs.appendFile(boardFile, line, { encoding: "utf8", mode: 0o600 })
    })
  }

  function notify(event, job) {
    for (const listener of [...listeners]) {
      try {
        listener({ type: event.type, jobId: event.jobId, revision, job: snapshot(job) })
      } catch (error) {
        diagnostic("warning", "PI_SESSION_LISTENER_FAILED", "A session board listener failed", {
          jobId: event.jobId,
          cause: error,
        })
      }
    }
  }

  function commit(event, { notifyListeners = true } = {}) {
    const job = applyEvent(event)
    const result = snapshot(job)
    const persisted = appendEvent(event)
    if (notifyListeners) notify(event, job)
    return { job: result, persisted }
  }

  async function replay() {
    let text
    try {
      text = await fs.readFile(boardFile, "utf8")
    } catch (error) {
      if (error?.code === "ENOENT") return
      throw error
    }
    if (text.length === 0) return
    const lines = text.split("\n")
    const complete = text.endsWith("\n")
    let torn = false
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]
      if (line.length === 0) continue
      let event
      try {
        event = JSON.parse(line)
      } catch (error) {
        if (index === lines.length - 1 && !complete) {
          diagnostic(
            "warning",
            "PI_SESSION_TRAILING_LINE_IGNORED",
            "Ignored a truncated final board.jsonl line"
          )
          torn = true
          continue
        }
        throw fail("ERR_PI_SESSION_REPLAY", "board.jsonl contains an invalid complete line")
      }
      applyEvent(event)
    }
    if (readOnly) return
    if (torn) {
      const lastNewline = text.lastIndexOf("\n")
      const validBytes =
        lastNewline < 0 ? 0 : Buffer.byteLength(text.slice(0, lastNewline + 1), "utf8")
      await fs.truncate(boardFile, validBytes)
    } else if (!complete) {
      // A complete JSON record without its delimiter is valid; preserve it and
      // repair only the delimiter before the next append.
      await fs.appendFile(boardFile, "\n", { encoding: "utf8", mode: 0o600 })
    }
  }

  function assertWritable() {
    if (readOnly) {
      throw fail(
        "ERR_PI_SESSION_READ_ONLY",
        "Session board is read-only; another live process owns session.lock"
      )
    }
    if (closing || closed) throw fail("ERR_PI_SESSION_CLOSED", "Session board is closed")
  }

  async function recordLaunch(input = {}) {
    assertWritable()
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new TypeError("recordLaunch requires a launch object")
    }
    if (input.parentSessionId !== undefined && input.parentSessionId !== parentSessionId) {
      throw fail(
        "ERR_PI_SESSION_SCOPE",
        `Launch parent ${input.parentSessionId} does not match ${parentSessionId}`
      )
    }
    const jobId = assertId(input.jobId, "jobId")
    const rootJobId = assertId(input.rootJobId ?? jobId, "rootJobId")
    const previousJobId =
      input.previousJobId === undefined || input.previousJobId === null
        ? null
        : assertId(input.previousJobId, "previousJobId")
    const alias = optionalName(input.alias)
    const childName = optionalName(input.childName)
    if (find(jobId) || (alias !== null && find(alias))) {
      throw fail("ERR_PI_SESSION_DUPLICATE", `Duplicate job id or alias: ${jobId}`)
    }
    const event = {
      v: SESSION_BOARD_SCHEMA_VERSION,
      type: "launch",
      ts: timestamp(now()),
      jobId,
      rootJobId,
      previousJobId,
      parentSessionId,
      alias,
      childName,
      agent: cleanText(input.agent ?? "subagent"),
      description: cleanText(input.description),
      resumable: input.resumable !== false,
      ephemeral: input.ephemeral === true,
      mode: cleanText(input.mode ?? "fresh"),
      launchKey: input.launchKey == null ? null : cleanText(input.launchKey),
      resultBinding: input.resultBinding == null ? null : sanitizeValue(input.resultBinding),
      requestHash: input.requestHash == null ? null : cleanText(input.requestHash),
      leaseAttempts: input.leaseAttempts == null ? null : sanitizeValue(input.leaseAttempts),
      hostAttemptId: input.hostAttemptId ?? jobId,
    }
    const { job, persisted } = commit(event)
    await persisted
    return job
  }

  async function recordStarted(jobId, { pid, sessionFileName } = {}) {
    assertWritable()
    assertId(jobId, "jobId")
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      throw fail("ERR_PI_SESSION_PID", "recordStarted requires a positive PID")
    }
    safeFile(subagentsDir, sessionFileName)
    const existing = jobs.get(jobId)
    if (!existing || isTerminal(existing)) return snapshot(existing)
    const event = {
      v: SESSION_BOARD_SCHEMA_VERSION,
      type: "started",
      ts: timestamp(now()),
      jobId,
      pid,
      sessionFileName,
    }
    const { job, persisted } = commit(event)
    await persisted
    return job
  }

  async function requestCancellation(idOrAlias) {
    assertWritable()
    const existing = find(idOrAlias)
    if (!existing || isTerminal(existing) || existing.executionState === "cancelling") {
      return snapshot(existing)
    }
    const event = {
      v: SESSION_BOARD_SCHEMA_VERSION,
      type: "cancelling",
      ts: timestamp(now()),
      jobId: existing.id,
    }
    const { job, persisted } = commit(event)
    await persisted
    return job
  }

  async function recordTerminal(jobId, update = {}) {
    assertWritable()
    assertId(jobId, "jobId")
    const existing = jobs.get(jobId)
    if (!existing || isTerminal(existing)) return snapshot(existing)
    if (!TERMINAL_STATES.has(update.state)) {
      throw fail("ERR_PI_SESSION_STATE", `Invalid terminal state: ${update.state}`)
    }
    const transcriptFileName = `${jobId}.jsonl`
    safeFile(transcriptsDir, transcriptFileName)
    if (
      update.transcriptFileName !== undefined &&
      update.transcriptFileName !== transcriptFileName
    ) {
      throw fail("ERR_PI_SESSION_PATH", "A transcript must use its attempt jobId filename")
    }
    const event = {
      v: SESSION_BOARD_SCHEMA_VERSION,
      type: "terminal",
      ts: timestamp(now()),
      jobId,
      state: update.state,
      summary: cleanText(update.summary ?? update.resultSummary),
      transcriptFileName,
      error: update.error == null ? null : sanitizePublicError(update.error),
      exitCode: update.exitCode ?? null,
      writerSafe: update.writerSafe === true,
      ...(update.admission === undefined ? {} : { admission: cleanText(update.admission) }),
    }
    const { job, persisted } = commit(event)
    await persisted
    return job
  }

  async function recordResult(jobId, result, { attemptId } = {}) {
    assertWritable()
    assertId(jobId, "jobId")
    const existing = jobs.get(jobId)
    if (!existing || !isTerminal(existing)) {
      throw fail("ERR_PI_SESSION_STATE", "A typed result requires a terminal attempt")
    }
    if (attemptId !== undefined && existing.hostAttemptId !== attemptId) {
      throw fail("ERR_PI_SESSION_ATTEMPT", "Result attempt does not match the launch")
    }
    const event = {
      v: SESSION_BOARD_SCHEMA_VERSION,
      type: "reaped",
      ts: timestamp(now()),
      jobId,
      result: sanitizeValue(result),
      writerSafe: existing.writerSafe === true,
    }
    const { job, persisted } = commit(event)
    await persisted
    return job
  }

  async function recordReaped(jobId, evidence = {}) {
    assertWritable()
    assertId(jobId, "jobId")
    const existing = jobs.get(jobId)
    if (!existing) return undefined
    const { direct, writerSafe, ...rest } = evidence
    const event = {
      v: SESSION_BOARD_SCHEMA_VERSION,
      type: "reaped",
      ts: timestamp(now()),
      jobId,
      writerSafe: writerSafe === true,
      ...(direct === undefined ? {} : { direct: cleanText(direct) }),
      evidence: {
        ...sanitizeValue(rest),
        failedSafe: rest.failedSafe === true,
      },
    }
    const { job, persisted } = commit(event)
    await persisted
    return job
  }

  async function markInjected(ids) {
    assertWritable()
    if (!Array.isArray(ids)) throw new TypeError("markInjected requires an array")
    const selected = ids.map((id) => find(id)).filter((job) => isTerminal(job))
    const pending = []
    for (const job of selected) {
      if (job?.notificationState === "pending") {
        pending.push(
          commit({
            v: SESSION_BOARD_SCHEMA_VERSION,
            type: "injected",
            ts: timestamp(now()),
            jobId: job.id,
          }).persisted
        )
      }
    }
    await Promise.all(pending)
  }

  function artifactFile(jobId, artifactKind = "transcript") {
    assertId(jobId, "jobId")
    if (!jobs.has(jobId)) {
      throw fail("ERR_PI_SESSION_JOB_NOT_FOUND", `Unknown attempt: ${jobId}`)
    }
    if (artifactKind === "transcript") return safeFile(transcriptsDir, `${jobId}.jsonl`)
    if (
      artifactKind !== "stdout" &&
      artifactKind !== "stderr" &&
      !/^research-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(artifactKind)
    ) {
      throw fail("ERR_PI_SESSION_ARTIFACT", `Unsupported artifact kind: ${artifactKind}`)
    }
    return safeFile(transcriptsDir, `${jobId}.${artifactKind}.jsonl`)
  }

  function transcriptPath(jobId) {
    return artifactFile(jobId, "transcript")
  }

  function memoryKey(jobId, artifactKind) {
    return artifactKind === "transcript" ? `${jobId}.jsonl` : `${jobId}.${artifactKind}.jsonl`
  }

  async function startArtifact(jobId, artifactKind = "transcript") {
    assertWritable()
    if (ephemeral) {
      memoryArtifacts.set(memoryKey(jobId, artifactKind), Buffer.alloc(0))
      return
    }
    const file = artifactFile(jobId, artifactKind)
    await enqueue(async () => {
      await fs.writeFile(file, "", { flag: "wx", mode: 0o600 })
    })
  }

  async function appendArtifact(jobId, artifactKind, content) {
    assertWritable()
    const bytes = toBuffer(content)
    if (ephemeral) {
      const key = memoryKey(jobId, artifactKind)
      const previous = memoryArtifacts.get(key) ?? Buffer.alloc(0)
      memoryArtifacts.set(key, Buffer.concat([previous, bytes]))
      return bytes.length
    }
    const file = artifactFile(jobId, artifactKind)
    await enqueue(async () => {
      await fs.appendFile(file, bytes, { mode: 0o600 })
    })
    return bytes.length
  }

  async function discardArtifact(jobId, artifactKind = "transcript") {
    assertWritable()
    if (ephemeral) {
      memoryArtifacts.delete(memoryKey(jobId, artifactKind))
      return
    }
    const file = artifactFile(jobId, artifactKind)
    await enqueue(async () => {
      await fs.rm(file, { force: true })
    })
  }

  async function writeTranscript(jobId, content) {
    assertWritable()
    const bytes = toBuffer(content)
    if (ephemeral) {
      memoryArtifacts.set(memoryKey(jobId, "transcript"), bytes)
      return { jobId, fileName: `${jobId}.jsonl`, byteLength: bytes.length }
    }
    const file = transcriptPath(jobId)
    await enqueue(async () => {
      try {
        const stat = await fs.lstat(file)
        if (!stat.isFile() || stat.isSymbolicLink()) {
          throw fail("ERR_PI_SESSION_PATH", "Transcript is not a regular file")
        }
      } catch (error) {
        if (error?.code !== "ENOENT") throw error
      }
      await fs.writeFile(file, bytes, { mode: 0o600 })
      if (typeof fs.chmod === "function") await fs.chmod(file, 0o600)
    })
    return { jobId, fileName: `${jobId}.jsonl`, byteLength: bytes.length }
  }

  async function readArtifact(
    fileName,
    { offset = 0, limit = SESSION_TRANSCRIPT_READ_MAX_BYTES } = {}
  ) {
    const file = safeFile(transcriptsDir, fileName)
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw fail("ERR_PI_SESSION_OFFSET", "transcript offset must be a non-negative integer")
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > SESSION_TRANSCRIPT_READ_MAX_BYTES) {
      throw fail(
        "ERR_PI_SESSION_LIMIT",
        `transcript limit must be between 1 and ${SESSION_TRANSCRIPT_READ_MAX_BYTES}`
      )
    }
    if (ephemeral) {
      const bytes = memoryArtifacts.get(fileName)
      if (!bytes) throw fail("ERR_PI_SESSION_TRANSCRIPT_NOT_FOUND", `No transcript for ${fileName}`)
      return {
        fileName,
        offset,
        limit,
        bytes: bytes.subarray(offset, offset + limit),
        byteLength: Math.max(0, Math.min(limit, bytes.length - offset)),
        nextOffset: Math.min(bytes.length, offset + limit),
        eof: offset + limit >= bytes.length,
      }
    }
    let stat
    try {
      stat = await fs.lstat(file)
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw fail("ERR_PI_SESSION_TRANSCRIPT_NOT_FOUND", `No transcript for ${fileName}`)
      }
      throw error
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw fail("ERR_PI_SESSION_PATH", "Transcript is not a regular file")
    }
    const length = Math.min(limit, Math.max(0, stat.size - offset))
    const bytes = Buffer.alloc(length)
    const handle = await fs.open(file, "r")
    try {
      if (length > 0) await handle.read(bytes, 0, length, offset)
    } finally {
      await handle.close()
    }
    const nextOffset = offset + bytes.length
    return {
      fileName,
      offset,
      limit,
      bytes,
      byteLength: bytes.length,
      nextOffset,
      eof: nextOffset >= stat.size,
    }
  }

  async function readTranscript(jobId, options = {}) {
    assertId(jobId, "jobId")
    const result = await readArtifact(`${jobId}.jsonl`, options)
    return { ...result, jobId }
  }

  async function refresh() {
    if (!readOnly) return
    const latest = await openSessionBoard({
      configDir,
      parentSessionId,
      clock,
      platform,
      fs,
      observer: true,
    })
    jobs.clear()
    for (const job of latest.list()) jobs.set(job.id, job)
    revision = latest.revision
    await latest.close()
    notify({ type: "refresh", jobId: undefined }, undefined)
  }

  async function flush() {
    await queue
    if (queueError) throw queueError
  }

  async function close() {
    if (closePromise) return closePromise
    closing = true
    closePromise = (async () => {
      let failure = queueError
      try {
        await queue
      } catch (error) {
        failure ??= error
      }
      try {
        await releaseLock()
      } catch (error) {
        failure ??= error
      }
      closed = true
      listeners.clear()
      if (failure) throw failure
    })()
    return closePromise
  }

  if (!ephemeral && !observer) {
    await ensureDirectory(sessionDir, configRoot)
    await ensureDirectory(subagentsDir, sessionDir)
    await ensureDirectory(transcriptsDir, sessionDir)
    readOnly = await acquireLock()
  }
  try {
    if (!ephemeral && !readOnly) {
      await fs.appendFile(boardFile, "", { encoding: "utf8", mode: 0o600 })
      if (typeof fs.chmod === "function") await fs.chmod(boardFile, 0o600)
    }
    if (!ephemeral) await replay()
    if (!ephemeral && !readOnly) {
      for (const job of jobs.values()) {
        if (!ACTIVE_STATES.has(job.executionState)) continue
        const alive = job.pid !== undefined && processAlive(job.pid)
        commit(
          {
            v: SESSION_BOARD_SCHEMA_VERSION,
            type: "terminal",
            ts: timestamp(now()),
            jobId: job.id,
            state: "interrupted",
            summary: "Interrupted by Pi host restart",
            transcriptFileName: `${job.id}.jsonl`,
            error: {
              code: "HOST_RESTARTED",
              message: "HOST_RESTARTED: Pi host restarted before the child outcome was recorded",
            },
            exitCode: null,
            writerSafe: !alive,
          },
          { notifyListeners: false }
        )
      }
      await flush()
    }
  } catch (error) {
    await releaseLock()
    throw error
  }

  return {
    get readOnly() {
      return readOnly
    },
    get ephemeral() {
      return ephemeral
    },
    get diagnostics() {
      return clone(diagnostics)
    },
    get revision() {
      return revision
    },
    now: () => timestamp(now()),
    list() {
      return [...jobs.values()].map(snapshot)
    },
    get(idOrAlias) {
      return snapshot(find(idOrAlias))
    },
    listPendingOutcomes() {
      return [...jobs.values()]
        .filter((job) => isTerminal(job) && job.notificationState === "pending")
        .map(snapshot)
    },
    subscribe(listener) {
      if (typeof listener !== "function") throw new TypeError("listener must be a function")
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    recordLaunch,
    recordStarted,
    requestCancellation,
    recordTerminal,
    recordResult,
    recordReaped,
    markInjected,
    writeTranscript,
    startArtifact,
    appendArtifact,
    discardArtifact,
    readArtifact,
    readTranscript,
    refresh,
    flush,
    close,
  }
}
