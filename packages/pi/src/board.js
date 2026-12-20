import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const HOST_RESTARTED = "HOST_RESTARTED"
export const JOB_BOARD_LOCK = "job-board.lock"

/**
 * Bounded ownership retry, in milliseconds. A second Pi is usually started
 * while the first one is still writing its final snapshot or shutting down, so
 * waiting briefly converts a whole-session degradation into a short delay.
 * Nothing is printed either way; a session that stays without ownership keeps
 * its jobs in memory and reports that on demand, never on stderr.
 */
export const CLAIM_RETRY_DELAYS = Object.freeze([150, 300, 600])

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Retry ownership only while another live writer holds it. `recovery_required`
 * needs an operator decision, so retrying it would only add latency.
 */
export async function claimWithRetry({ claim, delays = CLAIM_RETRY_DELAYS, sleep = defaultSleep }) {
  let ownership = await claim()
  for (const delay of delays) {
    if (ownership?.status !== "not_owner") return ownership
    await sleep(delay)
    ownership = await claim()
  }
  return ownership
}

/**
 * Additional adapter-owned diagnostics that withdraw durable launch admission
 * and artifact writes. Core's own store/Board codes are recognized through
 * `isJobBoardPersistenceDegraded`, which also covers the fenced-store rejection
 * recorded as `ERR_JOB_BOARD_PERSIST`.
 */
const DEGRADED_ADAPTER_CODES = new Set([
  "ERR_PI_JOB_BOARD_FENCE",
  "ERR_JOB_STORE_UNSUPPORTED_VERSION",
])

const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"])

// Bounded wait for a late native handle during disposal.
const DISPOSAL_HANDOFF_TIMEOUT_MS = 5000

// A zero-length or partial lock file is usually a publish in progress, so it is
// treated as held until this window has passed.
const LOCK_GRACE_MS = 2000

// Hard links are unavailable on some filesystems (FAT, some network mounts).
const LINK_UNSUPPORTED = new Set(["EPERM", "ENOSYS", "EXDEV", "EOPNOTSUPP", "ENOTSUP"])

// Two board instances in one process share a config directory, so the first
// claim owns the lock. Without this registry a second instance would treat the
// same-pid lock as its own and later delete it while the first still writes.
const heldLocks = new Set()

function restartError() {
  return {
    code: HOST_RESTARTED,
    message: "HOST_RESTARTED: the Pi process ended before this job settled",
  }
}

function formatError(error) {
  if (error === undefined) return undefined
  return typeof error === "string" ? error : JSON.stringify(error)
}

function defaultProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

function readLockOwner(lockPath) {
  try {
    const owner = JSON.parse(fs.readFileSync(lockPath, "utf8"))
    return Number.isInteger(owner?.pid) ? owner : undefined
  } catch {
    return undefined
  }
}

function sameLockOwner(left, right) {
  if (!left || !right) return !left && !right
  if (left.pid !== right.pid) return false
  if ((left.hostname ?? "") !== (right.hostname ?? "")) return false
  return (left.acquiredAt ?? "") === (right.acquiredAt ?? "")
}

function lockAgeMs(lockPath, nowMs) {
  try {
    return nowMs - fs.statSync(lockPath).mtimeMs
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/**
 * Publish a complete lock file without ever overwriting an existing one.
 *
 * `writeFileSync(..., { flag: "wx" })` creates the file before writing it, so a
 * competing starter can read an empty/partial lock and take it over. Linking a
 * fully-written temporary file makes publication atomic: `EEXIST` means a
 * complete lock already exists.
 */
function publishLockFile(lockPath, content) {
  const tempPath = `${lockPath}.${process.pid}.${randomUUID()}.tmp`
  fs.writeFileSync(tempPath, content, { mode: 0o600 })
  try {
    try {
      fs.linkSync(tempPath, lockPath)
      return true
    } catch (error) {
      if (error?.code === "EEXIST") return false
      if (!LINK_UNSUPPORTED.has(error?.code)) throw error
    }

    // Filesystems without hard links still get an exclusive create, and the
    // grace window covers the brief moment when the copy is incomplete.
    try {
      fs.copyFileSync(tempPath, lockPath, fs.constants.COPYFILE_EXCL)
      try {
        fs.chmodSync(lockPath, 0o600)
      } catch {
        // Mode is best-effort on Windows and exotic filesystems.
      }
      return true
    } catch (error) {
      if (error?.code === "EEXIST") return false
      throw error
    }
  } finally {
    try {
      fs.unlinkSync(tempPath)
    } catch {
      // The temporary file is disposable.
    }
  }
}

function isForeignOwner({ owner, pid, hostname, processAlive, lockPath }) {
  if (heldLocks.has(lockPath)) return true
  if (!owner) return false
  // Host identity is checked first: a shared profile can see the same PID on
  // two machines, and that PID is not this process.
  if (owner.hostname !== undefined && owner.hostname !== hostname) return true
  if (owner.pid === pid) return false
  return processAlive(owner.pid)
}

function moveLockForTakeover(lockPath) {
  const claimPath = `${lockPath}.${process.pid}.${randomUUID()}.claim`
  try {
    fs.renameSync(lockPath, claimPath)
  } catch (error) {
    if (error?.code === "ENOENT") return { moved: false }
    throw error
  }
  return { moved: true, claimPath, owner: readLockOwner(claimPath) }
}

function restoreLock(lockPath, claimPath) {
  // The moved lock belongs to a live writer that replaced the stale one between
  // our read and our rename. Put it back unconditionally: a newer claimant that
  // slipped into the gap keeps running, but its fenced store refuses to write
  // while the lock names the restored owner.
  try {
    fs.renameSync(claimPath, lockPath)
  } catch (error) {
    if (error?.code !== "ENOENT") throw error
  }
}

/**
 * Refuse to persist when the lock no longer names this process.
 *
 * A file lock cannot make removal and publication a single atomic step, so a
 * pathological three-way takeover can leave a Board that believes it owns the
 * profile while the lock names another writer. Checking ownership on every save
 * turns that case into a degraded, in-memory Board instead of a clobbered file.
 */
function createFencedStore(store, { lockPath, pid, hostname }) {
  function ownsLock() {
    const owner = readLockOwner(lockPath)
    return Boolean(
      owner && owner.pid === pid && (owner.hostname === undefined || owner.hostname === hostname)
    )
  }

  return {
    load: () => store.load(),
    save(snapshot) {
      if (!ownsLock()) {
        return Promise.reject(new Error("Pi Job Board lock is no longer held by this process"))
      }
      return store.save(snapshot)
    },
    flush: () => store.flush(),
    close: () => store.close(),
    get diagnostics() {
      return store.diagnostics
    },
  }
}

/**
 * Claim single-writer ownership of the profile Job Board.
 *
 * Two Pi processes sharing one config directory would otherwise reconcile each
 * other's live jobs to `interrupted` and overwrite each other's snapshots. The
 * lock makes one process the durable writer; every other process keeps an
 * in-memory board for the rest of its session. A lock whose owner is gone is
 * taken over atomically, so a crashed process never blocks the next one.
 */
export function claimJobBoardLock({
  lockPath,
  pid = process.pid,
  hostname = os.hostname(),
  processAlive = defaultProcessAlive,
  now = () => new Date().toISOString(),
  nowMs = () => Date.now(),
} = {}) {
  if (!lockPath) throw new TypeError("claimJobBoardLock requires lockPath")
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  const content = `${JSON.stringify({ pid, hostname, acquiredAt: now() })}\n`

  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (publishLockFile(lockPath, content)) {
      heldLocks.add(lockPath)
      return { owned: true, owner: { pid, hostname } }
    }

    const observed = readLockOwner(lockPath)
    if (!observed) {
      if (lockAgeMs(lockPath, nowMs()) < LOCK_GRACE_MS) {
        return { owned: false, owner: undefined, reason: "held" }
      }
    } else if (isForeignOwner({ owner: observed, pid, hostname, processAlive, lockPath })) {
      return { owned: false, owner: observed, reason: "held" }
    }

    // Move the stale lock out of the way atomically, then confirm that what we
    // moved is still the lock we judged stale. If another process replaced it in
    // between, restore it and stay a reader instead of clobbering a live writer.
    const moved = moveLockForTakeover(lockPath)
    if (!moved.moved) continue
    if (!sameLockOwner(moved.owner, observed)) {
      restoreLock(lockPath, moved.claimPath)
      return { owned: false, owner: moved.owner, reason: "held" }
    }
    try {
      fs.unlinkSync(moved.claimPath)
    } catch {
      // Already discarded.
    }
  }

  return { owned: false, owner: readLockOwner(lockPath), reason: "held" }
}

/** Release the lock only when it still names this process. */
export function releaseJobBoardLock(
  lockPath,
  { pid = process.pid, hostname = os.hostname() } = {}
) {
  heldLocks.delete(lockPath)
  const owner = readLockOwner(lockPath)
  if (
    owner &&
    (owner.pid !== pid || (owner.hostname !== undefined && owner.hostname !== hostname))
  ) {
    return false
  }
  try {
    fs.unlinkSync(lockPath)
    return true
  } catch (error) {
    if (error?.code === "ENOENT") return false
    throw error
  }
}

/**
 * Open the durable Pi Job Board and adapt a child runner to Core's lifecycle.
 *
 * `runner.start` is asynchronous in the real adapter: this call only records the
 * job, so the model receives the Board ID immediately. Completion, failure, and
 * cancellation always come from the child outcome, never from inactivity.
 * Pi has no acknowledgement boundary, so this adapter only ever marks an
 * outcome `injected` and never `acknowledged`.
 *
 * A secondary process (someone else owns the profile lock) still gets a working
 * Board for its own children through Core's store-less `JobBoard`; it just never
 * touches the profile file, so no second storage format is introduced. The same
 * fallback covers an unusable config directory, which is reported once.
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
  pid = process.pid,
  hostname = os.hostname(),
  processAlive = defaultProcessAlive,
  claimRetryDelays = CLAIM_RETRY_DELAYS,
  sleep = defaultSleep,
  report = () => {},
  now,
} = {}) {
  if (!configDir) throw new TypeError("createPiBoard requires configDir")
  if (!runner?.start) throw new TypeError("createPiBoard requires a runner")
  if (!core?.JobBoard || !core?.JsonJobStore) throw new TypeError("createPiBoard requires core")

  const lockPath = path.join(configDir, "omagents", JOB_BOARD_LOCK)
  const profileId = createHash("sha256").update(path.resolve(configDir)).digest("hex")
  let ownership
  let durable = false
  let lockError = null
  try {
    // Pi acquires its legacy lock file first, then the shared tenure directory.
    // A failed tenure releases the legacy lock immediately; only both locks make
    // this process the durable writer.
    ownership = await claimWithRetry({
      delays: claimRetryDelays,
      sleep,
      claim: () =>
        core.acquireProfileOwnership({
          lockDirectory: path.join(configDir, "omagents", "profile-tenure"),
          legacyLock: {
            claim: () => claimJobBoardLock({ lockPath, pid, hostname, processAlive, now }),
            release: () => releaseJobBoardLock(lockPath, { pid, hostname }),
          },
        }),
    })
    durable = ownership.status === "owned"
  } catch (error) {
    // A read-only or otherwise unusable config directory must not remove the
    // Board: fall back to the in-memory Board and report the reason once.
    ownership = undefined
    lockError = error
  }

  let board
  let store
  let artifacts
  const mutationQueue = core.createProfileMutationQueue?.()
  try {
    store = durable
      ? createFencedStore(
          new core.JsonJobStore({
            filePath: path.join(configDir, "omagents", "job-board.json"),
            clock,
          }),
          {
            lockPath,
            pid,
            hostname,
          }
        )
      : undefined
    board = await core.JobBoard.open({
      ...(store === undefined ? {} : { store }),
      // An inline-only runtime still gets a process-local scope so its own jobs
      // can be authorized; it never writes the durable profile file.
      profileId,
      clock,
      idGenerator,
      keyedLaunch: true,
      ...(ownership?.status === "owned" ? { ownership } : {}),
      ...(mutationQueue === undefined ? {} : { mutationQueue }),
    })

    if (durable) {
      if (typeof board.adoptLegacyJobs === "function") {
        await board.adoptLegacyJobs({ profileId, host: "pi" })
      }
      artifacts = core.createArtifactStore?.({
        root: path.join(configDir, "omagents", "artifacts"),
        ownership,
        mutationQueue,
        authorize: { job: (owner) => board.get(owner.jobId) },
      })
    }

    // Only the durable owner may reconcile: another live Pi process is still
    // executing its children, so its `running` jobs are not orphans. A tenure
    // whose owner is gone is claimed above, and its unfinished jobs become
    // `interrupted`; never infer success or reattach.
    if (durable) {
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
      for (const job of board.list()) {
        if (job.executionState !== "running" && job.executionState !== "cancelling") continue
        board.markTerminal(job.id, { state: "interrupted", error: restartError() })
      }
    }
  } catch (error) {
    if (ownership?.status === "owned") {
      try {
        await ownership.close()
      } catch {
        // Preserve the original failure; a leftover tenure is reported next time.
      }
    }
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
    const coreDegraded =
      typeof core.isJobBoardPersistenceDegraded === "function"
        ? core.isJobBoardPersistenceDegraded(board.diagnostics)
        : false
    if (coreDegraded) return true
    return (store?.diagnostics ?? []).some((diagnostic) =>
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
        ownership: ownership === undefined ? undefined : ownership.status,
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
    if (closed || reaping === undefined) return
    if (typeof board.updateReaping !== "function") return
    // Reaping writes are tracked so disposal cannot outrun the final evidence.
    trackResult(
      Promise.resolve()
        .then(() => board.updateReaping(jobId, reaping))
        .catch((error) => {
          report("ERR_PI_REAPING_EVIDENCE", `Job Board reaping evidence failed: ${error.message}`)
        })
    )
  }

  function settle(jobId, event) {
    if (closed) {
      recordReaping(jobId, event?.reaping)
      return
    }
    const job = board.get(jobId)
    if (!job) return
    const boundAttempt = job.launch?.hostAttemptId
    const eventAttempt = event?.hostAttemptId
    if (eventAttempt !== undefined && boundAttempt !== undefined && eventAttempt !== boundAttempt) {
      // A late event addressed to another attempt/generation is evidence only;
      // it can never backfill execution, admission, or typed results.
      recordReaping(jobId, event.reaping)
      return
    }
    const attemptId = eventAttempt ?? boundAttempt
    const keyed = job.launch?.launchKey !== undefined
    const alreadyTerminal = TERMINAL.has(job.executionState)
    // The runner's terminal state is authoritative. A job merely sitting in
    // `cancelling` is not proof of cancellation: timeout, IPC, output and
    // artifact failures must stay failed.
    recordReaping(jobId, event.reaping)
    if (!alreadyTerminal) {
      board.markTerminal(jobId, {
        state: event.state,
        ...(event.resultSummary === undefined ? {} : { resultSummary: event.resultSummary }),
        ...(event.error === undefined ? {} : { error: event.error }),
      })
      handles.delete(jobId)
    }

    if (
      attemptId !== undefined &&
      typeof board.recordLaunchAdmission === "function" &&
      job.launch !== undefined &&
      (keyed || job.launch.admission !== undefined)
    ) {
      const requestHash = job.launch.requestHash
      const hash = requestHash === undefined ? {} : { requestHash }
      if (
        event.state === "failed" &&
        event.failedSafe === true &&
        typeof core.isTrustedFailedSafeEvidence === "function" &&
        core.isTrustedFailedSafeEvidence(event.spawnEvidence)
      ) {
        trackResult(
          board
            .recordLaunchAdmission({
              jobId,
              attemptId,
              state: "failed-safe",
              evidence: event.spawnEvidence,
              ...hash,
            })
            .catch((error) => {
              report(
                "ERR_PI_ADMISSION_FAILED_SAFE",
                `Job Board failed-safe admission failed: ${error.message}`
              )
            })
        )
      } else if (
        event.state === "failed" &&
        event.direct === "unknown" &&
        job.launch.admission !== "unknown"
      ) {
        trackResult(
          board
            .recordLaunchAdmission({
              jobId,
              attemptId,
              state: "unknown",
              nativeProcess: "unknown",
              handoff: { state: "unknown" },
              ...hash,
            })
            .catch((error) => {
              report(
                "ERR_PI_ADMISSION_UNKNOWN",
                `Job Board unknown admission failed: ${error.message}`
              )
            })
        )
      }
    }

    if (
      event.result !== undefined &&
      typeof board.recordResult === "function" &&
      resultWriter &&
      !storeDegraded()
    ) {
      const typed = event.result
      // A keyed result must carry the runner's own attempt identity; a legacy
      // unkeyed launch may fall back to its single bound attempt.
      const resultAttempt = eventAttempt ?? (keyed ? undefined : boundAttempt)
      if (resultAttempt !== undefined || !keyed) {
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
    }
    try {
      onTerminal?.(board.get(jobId))
    } catch (error) {
      report(
        "ERR_PI_TERMINAL_NOTIFICATION",
        `Job Board terminal notification failed: ${error.message}`
      )
    }
  }

  function launch({ parentSessionId, description, prompt, cwd, model, thinking, onEvent }) {
    // A degraded store keeps this launch inline-only: no shared artifact owner
    // and no durable typed result can be admitted.
    const durableNow = durable && !storeDegraded()
    // The first launch allocates the durable host attempt identity; the output
    // artifact import key is derived from it, so a finalization retry reuses the
    // same deterministic ArtifactRef.
    const hostAttemptId = idGenerator()
    const job = board.registerLaunch({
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
        onExit: (event) => settle(job.id, event),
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
      const gate = board.enterLaunchGate(jobId, attemptId, { requestHash })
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
                settle(jobId, event)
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
                current.launch.nativeProcess = "unknown"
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
              board.markTerminal(jobId, {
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

  function cancel(idOrAlias) {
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
    const job = board.requestCancellation(idOrAlias)
    if (!job) return job
    if (wasRunning && job.executionState === "cancelling") {
      handle?.cancel?.()
    }
    return board.get(job.id)
  }

  function markInjected(ids) {
    board.markInjected(ids)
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
  function contextBlock(parentSessionId) {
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
  function snapshotText(parentSessionId) {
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

  function dispose() {
    disposed ??= (async () => {
      closed = true
      const settlements = []
      for (const job of board.list()) {
        if (job.executionState !== "running" && job.executionState !== "cancelling") continue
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
          board.markTerminal(job.id, { state: "interrupted", error: restartError() })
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
        let deliveryProven = true
        if (job.launch?.launchKey !== undefined) {
          deliveryProven = job.launch.handoff?.state === "sent"
          job.launch.nativeProcess ??= "unknown"
          if (!deliveryProven) {
            job.launch.handoff = { ...(job.launch.handoff ?? {}), state: "unknown" }
          }
        }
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
      if (ownership?.status === "owned") {
        try {
          await ownership.close()
        } catch (error) {
          failure ??= error
        }
      }
      if (failure) throw failure
    })()
    return disposed
  }

  return {
    board,
    store,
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
    persistence: durable ? "durable" : "isolated",
    owner: ownership?.owner ?? null,
    lockError,
    lockPath,
    profileId,
    ownership,
    artifacts,
    durable,
  }
}
