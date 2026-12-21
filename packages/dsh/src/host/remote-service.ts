import type { Context } from "@deepseek-ai/cordis"
import { Remote, TypertRemoteService, principalOf } from "@deepseek-ai/dsh-typert-protocol"
import {
  authorizeHealth,
  createInvocationContext,
  stableWatchProjectionHash,
  view,
} from "@omagents/core"

const projectJobView = view as unknown as (
  job: unknown,
  invocation: unknown,
  options?: Record<string, unknown>
) => unknown
const makeInvocation = createInvocationContext as unknown as (
  options: Record<string, unknown>
) => any

import { sanitizeHealthDto, type DshHealth } from "./health.js"
import {
  badJobRequest,
  boardUnavailable,
  cancellationFailed,
  jobNotFound,
  scopeDenied,
  type AuthorizeScope,
} from "./remote-access.js"
import type { HealthDto, JobDto, JobScope, JobWatchFrame } from "./remote-types.js"
import type { DshJobBoard, DshJobRecord } from "./runtime.js"
import type { DshSubagentTracker } from "./subagent-tracker.js"

export interface OmAgentsRemoteOptions {
  board: DshJobBoard
  tracker: DshSubagentTracker
  health: DshHealth
  authorizeScope: AuthorizeScope
  profileId?: string
  /** Host-approved health access. Remote principals are denied by default. */
  authorizeHealthAccess?: (ctx: Context) => boolean
  /** Bounded fallback that re-evaluates authorization without reading the Board. */
  authorizationRecheckMs?: number
}

/** A single pending wake coalesces bursts without withholding the newest state. */
class WakeSignal {
  private pending = false
  private failure: { error: unknown } | undefined
  private closed = false
  private wake: (() => void) | undefined

  notify(): void {
    if (this.closed) return
    this.pending = true
    this.resolve()
  }

  fail(error: unknown): void {
    if (this.closed) return
    this.failure = { error }
    this.resolve()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.resolve()
  }

  async wait(): Promise<"pending" | "closed"> {
    while (!this.closed && !this.pending && !this.failure) {
      let wake!: () => void
      const waiting = new Promise<void>((resolve) => {
        wake = resolve
      })
      this.wake = wake
      await waiting
      if (this.wake === wake) this.wake = undefined
    }
    if (this.failure) {
      const failure = this.failure
      this.failure = undefined
      throw failure.error
    }
    if (this.closed) return "closed"
    this.pending = false
    return "pending"
  }

  private resolve(): void {
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }
}

function normalizeScope(scope: JobScope): JobScope {
  if (typeof scope !== "object" || scope === null || Array.isArray(scope)) {
    throw badJobRequest("scope", "scope must be an object")
  }
  if (Object.keys(scope).some((key) => key !== "parentSessionId")) {
    throw badJobRequest("scope", "scope accepts only parentSessionId")
  }
  const { parentSessionId } = scope
  if (
    parentSessionId !== undefined &&
    (typeof parentSessionId !== "string" || parentSessionId.length === 0)
  ) {
    throw badJobRequest("scope.parentSessionId", "parentSessionId must be a non-empty string")
  }
  return parentSessionId === undefined ? {} : { parentSessionId }
}

function normalizeJobId(jobId: string): string {
  if (typeof jobId !== "string" || jobId.length === 0) {
    throw badJobRequest("jobId", "jobId must be a non-empty string")
  }
  return jobId
}

/** Authorized Remote face of the active profile's Core Board. */
export class OmAgentsRemote extends TypertRemoteService {
  private readonly board: DshJobBoard
  private readonly tracker: DshSubagentTracker
  private readonly health: DshHealth
  private readonly authorizeScope: AuthorizeScope
  private readonly profileId: string
  private readonly authorizeHealthAccess: (ctx: Context) => boolean
  private readonly authorizationRecheckMs: number
  private readonly lifetime = new AbortController()
  private connectionEpoch = 0

  constructor(ctx: Context, options: OmAgentsRemoteOptions) {
    // Keep the wire namespace distinct from the runtime's ctx.omagents service key.
    super(ctx, "omagentsRemote", { namespace: "omagents" })
    this.board = options.board
    this.tracker = options.tracker
    this.health = options.health
    this.authorizeScope = options.authorizeScope
    this.profileId = options.profileId ?? options.board.profileId ?? "default"
    this.authorizeHealthAccess = options.authorizeHealthAccess ?? (() => false)
    this.authorizationRecheckMs = options.authorizationRecheckMs ?? 5_000
    ctx.effect(() => () => this.lifetime.abort(), "omagents Remote watch streams")
  }

  /**
   * A Board that cannot serve this profile has no honest projection: an empty
   * list would claim "no jobs". The Remote surface therefore fails closed while
   * `getHealth` keeps reporting the persistence diagnostic.
   */
  private assertBoardAvailable(): void {
    if (this.board.available === false) {
      throw boardUnavailable(this.health.persistence.diagnostics[0]?.reason ?? "")
    }
  }

  @Remote
  async listJobs(scope: JobScope): Promise<JobDto[]> {
    this.assertBoardAvailable()
    const normalized = normalizeScope(scope)
    this.assertAuthorized(normalized, "omagents/listJobs", "session-scope-unauthorized")
    await this.reconcile(normalized)
    // Reconciliation awaits native queries. The authorization decision that
    // admitted this call must still hold afterwards: a revoked explicit scope
    // fails closed instead of returning a successful filtered list.
    if (!this.isScopeStillAuthorized(normalized)) {
      throw scopeDenied("omagents/listJobs", "session-scope-unauthorized")
    }
    return this.readJobs(normalized)
  }

  @Remote
  async cancelJob(jobId: string): Promise<JobDto> {
    this.assertBoardAvailable()
    const normalized = normalizeJobId(jobId)
    const job = this.board.get(normalized)
    if (!job) throw jobNotFound(normalized)
    if (!this.authorizeScope(this.ctx, { parentSessionId: job.parentSessionId })) {
      // An unauthorized job is indistinguishable from an unknown one.
      throw jobNotFound(normalized)
    }

    // Authorize through the Core DTO before any native side effect. The native
    // scope check above and this job-bound check must both hold.
    this.projectJob(job)

    if (job.executionState === "running") {
      try {
        await this.tracker.cancel(job)
      } catch (error) {
        throw cancellationFailed(job.id, error)
      }
    }
    const current = this.board.get(job.id)
    if (!current) throw jobNotFound(normalized)
    // Reauthorize after awaited cancellation before returning a body.
    return this.projectJob(current)
  }

  @Remote
  getHealth(): HealthDto {
    const trustedLocal = principalOf(this.ctx.invocation) === undefined
    const invocation = this.invocationFor("health")
    if (
      !authorizeHealth(invocation, {
        hostApproved: trustedLocal || this.authorizeHealthAccess(this.ctx),
      })
    ) {
      throw scopeDenied("omagents/getHealth", "session-scope-unauthorized")
    }
    return sanitizeHealthDto(this.health)
  }

  @Remote({ mode: "stream" })
  watchJobs(scope: JobScope, signal: AbortSignal): AsyncIterable<JobWatchFrame> {
    return {
      [Symbol.asyncIterator]: () => {
        let close = () => {}
        const iterator = this.streamJobs(scope, signal, (closeStream) => {
          close = closeStream
        })[Symbol.asyncIterator]()
        return {
          next: () => iterator.next(),
          return: async () => {
            // AsyncGenerator return() is queued behind a pending next(). Close
            // first so that next can finish and the queued return can settle.
            close()
            return iterator.return(undefined)
          },
          throw: async (error?: unknown) => {
            close()
            return iterator.throw(error)
          },
        }
      },
    }
  }

  private async *streamJobs(
    scope: JobScope,
    signal: AbortSignal,
    registerClose: (close: () => void) => void
  ): AsyncGenerator<JobWatchFrame, void, unknown> {
    this.assertBoardAvailable()
    const normalized = normalizeScope(scope)
    this.assertAuthorized(normalized, "omagents/watchJobs", "session-scope-unauthorized")
    const lifetime = AbortSignal.any([signal, this.lifetime.signal])
    if (lifetime.aborted) return

    const epoch = ++this.connectionEpoch
    const wake = new WakeSignal()
    let admittedParents = new Set<string>()
    let closed = false
    const unsubscribe = this.board.subscribe(() => wake.notify())
    const recheck = setInterval(() => {
      try {
        // An unscoped watch must reauthorize every parent identity admitted into
        // its current projection, not just the (always-admitted) empty scope.
        const scopes = new Set(admittedParents)
        if (normalized.parentSessionId !== undefined) {
          scopes.add(normalized.parentSessionId)
        }
        let allowed = this.authorizeScope(this.ctx, normalized)
        for (const parentSessionId of scopes) {
          if (!this.authorizeScope(this.ctx, { parentSessionId })) allowed = false
        }
        if (!allowed) {
          wake.fail(scopeDenied("omagents/watchJobs", "session-scope-unauthorized"))
        }
      } catch (error) {
        wake.fail(error)
      }
    }, this.authorizationRecheckMs)
    recheck.unref?.()

    const close = () => {
      if (closed) return
      closed = true
      clearInterval(recheck)
      wake.close()
      // An AsyncGenerator suspended at yield has no pending finally transition;
      // closure itself must still release the Core listener immediately.
      unsubscribe()
    }
    registerClose(close)
    lifetime.addEventListener("abort", close, { once: true })

    try {
      try {
        await this.reconcile(normalized)
      } catch (error) {
        if (lifetime.aborted || closed) return
        throw error
      }
      if (lifetime.aborted || closed) return
      if (!this.isScopeStillAuthorized(normalized)) {
        throw scopeDenied("omagents/watchJobs", "session-scope-unauthorized")
      }

      let sequence = 1
      let lastHash: string | undefined
      const baseline = this.buildFrame(normalized, epoch, sequence)
      for (const job of baseline.jobs) admittedParents.add(job.parentSessionId)
      lastHash = stableWatchProjectionHash(baseline.jobs)
      yield baseline

      while (!lifetime.aborted && !closed) {
        const signalled = await wake.wait()
        if (signalled === "closed" || lifetime.aborted) return
        // Delivery-time reauthorization: the frame is rebuilt from the latest
        // Board, so a revoked scope can never receive a stale captured payload.
        if (!this.isScopeStillAuthorized(normalized)) {
          throw scopeDenied("omagents/watchJobs", "session-scope-unauthorized")
        }
        // Every parent identity admitted into the current projection is
        // reauthorized before this delivery. A revoked parent closes the stream
        // with the structured denial instead of yielding a filtered or removal
        // frame, and the admitted set is never cleared first.
        for (const parentSessionId of admittedParents) {
          if (!this.authorizeScope(this.ctx, { parentSessionId })) {
            throw scopeDenied("omagents/watchJobs", "session-scope-unauthorized")
          }
        }
        const jobs = this.readJobs(normalized)
        admittedParents.clear()
        for (const job of jobs) admittedParents.add(job.parentSessionId)
        const hash = stableWatchProjectionHash(jobs)
        // Only a stable public projection change yields a frame. Internal Board
        // revisions, invisible jobs, and clock movement produce nothing.
        if (hash === lastHash) continue
        lastHash = hash
        sequence += 1
        yield { schemaVersion: 1, connectionEpoch: epoch, sequence, jobs }
      }
    } finally {
      lifetime.removeEventListener("abort", close)
      close()
    }
  }

  private buildFrame(scope: JobScope, connectionEpoch: number, sequence: number): JobWatchFrame {
    return {
      schemaVersion: 1,
      connectionEpoch,
      sequence,
      jobs: this.readJobs(scope),
    }
  }

  private async reconcile(scope: JobScope): Promise<void> {
    await this.board.reconcile({
      query: async (job) => {
        if (scope.parentSessionId !== undefined && job.parentSessionId !== scope.parentSessionId) {
          return { kind: "active" as const }
        }
        if (!this.authorizeScope(this.ctx, { parentSessionId: job.parentSessionId })) {
          return { kind: "active" as const }
        }
        return this.tracker.query(job)
      },
    })
  }

  private invocationFor(parentSessionId: string) {
    const kind = principalOf(this.ctx.invocation) === undefined ? "local" : "remote"
    return makeInvocation({
      principal: {
        host: "dsh",
        profileId: this.profileId,
        sessionId: parentSessionId,
        kind,
      },
      scope: { host: "dsh", profileId: this.profileId, parentSessionId },
    })
  }

  private projectJob(job: DshJobRecord): JobDto {
    if (!this.authorizeScope(this.ctx, { parentSessionId: job.parentSessionId })) {
      throw jobNotFound(job.id)
    }
    const invocation = this.invocationFor(job.parentSessionId)
    if (!this.isJobInScope(job, invocation)) throw jobNotFound(job.id)
    return projectJobView(job, invocation, { now: this.board.now() }) as JobDto
  }

  private isJobInScope(
    job: DshJobRecord,
    invocation: ReturnType<typeof createInvocationContext>
  ): boolean {
    try {
      return projectJobView(job, invocation, { now: this.board.now() }) !== undefined
    } catch {
      return false
    }
  }

  private assertAuthorized(
    scope: JobScope,
    action: string,
    reason: "session-scope-unauthorized" | "job-unauthorized"
  ): void {
    if (!this.authorizeScope(this.ctx, scope)) throw scopeDenied(action, reason)
  }

  private isScopeStillAuthorized(scope: JobScope): boolean {
    if (!this.authorizeScope(this.ctx, scope)) return false
    // A watch must not outlive the authorization decision that admitted it.
    return true
  }

  private readJobs(scope: JobScope): JobDto[] {
    const jobs: JobDto[] = []
    for (const job of this.board.list(scope)) {
      if (!this.authorizeScope(this.ctx, { parentSessionId: job.parentSessionId })) continue
      const invocation = this.invocationFor(job.parentSessionId)
      try {
        jobs.push(projectJobView(job, invocation, { now: this.board.now() }) as JobDto)
      } catch {
        // A job outside the invocation scope is not visible; it is never counted.
      }
    }
    return jobs
  }
}
