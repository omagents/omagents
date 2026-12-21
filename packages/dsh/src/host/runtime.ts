import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

import type { Context } from "@deepseek-ai/cordis"
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths"
import {
  acquireProcessProfileRuntime,
  createBoardServiceClient,
  describeUnsupportedJobSnapshot,
  isJobBoardPersistenceDegraded,
  isUnsupportedJobSnapshotVersionError,
  resolveBoardServicePaths,
  resolveHostCapabilities,
} from "@omagents/core"

type CoreCallable = (options: Record<string, unknown>) => any

const openBoardService = createBoardServiceClient as unknown as CoreCallable
const acquireProcessRuntime = acquireProcessProfileRuntime as unknown as (
  key: string,
  factory: () => Promise<any>
) => Promise<{ runtime: any; reused: boolean; release: () => Promise<void> }>

import { createHealthRecords, type DshHealth, type HealthDiagnostic } from "./health.js"

export interface DshJobLaunch {
  host: string
  hostTaskId: string
  parentSessionId: string
  childName?: string
  agent: string
  description: string
}

export interface DshHostTaskBinding extends DshJobLaunch {
  attemptId?: string
}

export interface DshJobRecord {
  id: string
  host: string
  hostTaskId: string
  parentSessionId: string
  childName?: string
  alias: string
  agent: string
  description: string
  executionState: "running" | "cancelling" | "completed" | "failed" | "cancelled" | "interrupted"
  notificationState?: "pending" | "injected" | "acknowledged"
  launchedAt: number
  updatedAt: number
  terminalAt?: number
  cancelRequestedAt?: number
  revision: number
  profileId?: string
  resultSummary?: unknown
  result?: unknown
  launch?: unknown
  reaping?: unknown
  error?: unknown
  [field: string]: unknown
}

export interface DshTerminalUpdate {
  state: "completed" | "failed" | "cancelled" | "interrupted"
  resultSummary?: unknown
  error?: unknown
}

export type DshRecoveryUpdate =
  | { kind: "active" }
  | ({ kind: "terminal" } & DshTerminalUpdate)
  | { kind: "missing" | "unreadable"; reason: string }

export interface DshJobBoard {
  readonly diagnostics: readonly HealthDiagnostic[]
  readonly revision: number
  readonly profileId?: string | undefined
  readonly mutationQueue?: unknown
  /**
   * `false` means the shared Board Service is unavailable for this profile.
   * Every read and mutation then fails closed instead of reporting an empty
   * Board: there is no host-local in-memory Board behind an unavailable
   * service.
   */
  readonly available?: boolean
  now(): number
  get(idOrAlias: string): DshJobRecord | undefined
  list(options?: { parentSessionId?: string }): DshJobRecord[]
  listPendingOutcomes(parentSessionId?: string): DshJobRecord[]
  subscribe(listener: (event: { revision: number; jobId?: string }) => void): () => void
  registerLaunch(launch: DshJobLaunch): DshBoardResult<DshJobRecord>
  bindHostTask?(binding: DshHostTaskBinding): DshBoardResult<DshJobRecord>
  requestCancellation(idOrAlias: string): DshBoardResult<DshJobRecord | undefined>
  markTerminal(
    idOrAlias: string,
    update: DshTerminalUpdate
  ): DshBoardResult<DshJobRecord | undefined>
  markInjected(ids: readonly string[]): DshBoardResult<void>
  acknowledgeInjected(parentSessionId: string): DshBoardResult<void>
  recordResult?(
    idOrAlias: string,
    result: unknown,
    options: { writer: unknown }
  ): Promise<DshJobRecord | undefined>
  adoptLegacyJobs?(options: { profileId: string; host?: string }): Promise<string[]>
  reconcile(options: { query: (job: DshJobRecord) => Promise<DshRecoveryUpdate> }): Promise<void>
  flush(): Promise<void>
  close(): Promise<void>
}

/**
 * A Board produced by the shared service answers over RPC, so its mutations are
 * asynchronous, while an in-process Core Board answers synchronously. Adapters
 * accept both instead of guessing from the host.
 */
export type DshBoardResult<T> = T | PromiseLike<T>

/** True when a Board mutation answered asynchronously and must be awaited. */
export function isAsyncBoardResult<T>(value: DshBoardResult<T>): value is PromiseLike<T> {
  return typeof (value as { then?: unknown } | undefined)?.then === "function"
}

export type DshBoardCustody = "durable" | "unavailable" | "unsupported"

export interface DshBoardServiceClient {
  readonly durable: boolean
  readonly diagnostics: readonly HealthDiagnostic[]
  readonly servicePid?: number
  readonly recovery?: { requiresReconciliation?: boolean } | undefined
  dispose(): Promise<void>
}

export interface DshRuntime {
  board: DshJobBoard
  health: DshHealth
  profileId: string
  durable: boolean
  /**
   * `durable` is the service-backed Board; `unavailable` means the service could
   * not start or own the profile, so Board and Remote operations fail closed;
   * `unsupported` means a newer Core owns the file and it is never written.
   */
  boardCustody: DshBoardCustody
  capabilities: ReturnType<typeof resolveHostCapabilities>
  artifacts?: {
    readArtifact: (input: Record<string, unknown>, invocation: unknown) => Promise<unknown>
    close?: () => Promise<void>
    [field: string]: unknown
  }
  /** Live service connection, exposed for host diagnostics and tests. */
  client?: DshBoardServiceClient
  dispose(): Promise<void>
}

/**
 * Read the installed DSH version from its package manifest only. A missing
 * manifest leaves the version unproven, and an unproven version keeps every
 * version-gated capability `unknown` instead of asserting a static claim.
 */
function resolveDshHostVersion(): string | undefined {
  const explicit = process.env.OMAGENTS_DSH_HOST_VERSION
  if (typeof explicit === "string" && explicit.trim().length > 0) return explicit.trim()
  try {
    const manifestPath = createRequire(import.meta.url).resolve("@deepseek-ai/dsh/package.json")
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { version?: unknown }
    return typeof manifest.version === "string" && manifest.version.length > 0
      ? manifest.version
      : undefined
  } catch {
    return undefined
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Bounded wait for one service start. The service is a local Node process that
 * acquires the kernel lock, opens the Board, and publishes its endpoint; the
 * caller never waits indefinitely.
 */
const BOARD_SERVICE_TIMEOUT_MS = 15_000

/**
 * Fail-closed Board stand-in for a profile whose Board Service could not start
 * or own the profile.
 *
 * The durable Board lives in the service, so there is no correct host-local
 * fallback: an in-memory Board here would look durable to the model while
 * silently losing every record and would collide with a later service. Every
 * read and mutation therefore rejects with the validated persistence
 * diagnostic, and the Host keeps its unrelated capabilities (skills, MCP,
 * Python, tools) working.
 */
function createUnavailableBoard(diagnostic: HealthDiagnostic): DshJobBoard {
  const unavailable = (): never => {
    const message = diagnostic.message ?? diagnostic.reason ?? "The Job Board is unavailable"
    const error = Object.assign(new Error(message), { code: diagnostic.code })
    throw error
  }
  return {
    available: false,
    diagnostics: [diagnostic],
    revision: 0,
    profileId: undefined,
    now: () => Date.now(),
    get: unavailable,
    list: unavailable,
    listPendingOutcomes: unavailable,
    subscribe: () => () => {},
    registerLaunch: unavailable,
    requestCancellation: unavailable,
    markTerminal: unavailable,
    markInjected: unavailable,
    acknowledgeInjected: unavailable,
    reconcile: async () => {
      throw unavailable()
    },
    flush: async () => {
      throw unavailable()
    },
    close: async () => {},
  }
}

function resolveActiveProfileDirectory(ctx: Context): string {
  if (!ctx.baseUrl) {
    throw new Error("OmAgents requires the DSH Loader baseUrl to resolve the active profile")
  }

  const baseUrl = new URL(ctx.baseUrl)
  if (baseUrl.protocol !== "file:") {
    throw new Error(`OmAgents requires a file: DSH Loader baseUrl, received ${ctx.baseUrl}`)
  }

  const basePath = fileURLToPath(baseUrl)
  const configDirectory = resolve(baseUrl.pathname.endsWith("/") ? basePath : dirname(basePath))
  const profilesDirectory = resolve(resolveDshHome(), "profiles")
  const profileName = relative(profilesDirectory, configDirectory)
  if (
    !profileName ||
    profileName === "." ||
    profileName === ".." ||
    profileName === "node_modules" ||
    profileName.includes(sep) ||
    isAbsolute(profileName)
  ) {
    throw new Error(
      `OmAgents cannot resolve an active DSH profile from Loader baseUrl ${ctx.baseUrl}`
    )
  }

  return join(profilesDirectory, profileName)
}

/**
 * Open the active profile's Board through the shared Board Service.
 *
 * The service is the profile's only durable writer and the only holder of the
 * mutation queue and artifact store, so a DSH process never opens the durable
 * Board file itself. When the service cannot start or cannot own the profile,
 * this runtime fails closed: the Board and the Remote surface become
 * unavailable with an explicit persistence diagnostic instead of a host-local
 * in-memory Board that only looks durable.
 */
async function createProfileRuntime(
  profileDirectory: string,
  ctx?: Context
): Promise<Omit<DshRuntime, "dispose"> & { dispose(): Promise<void> }> {
  const paths = resolveBoardServicePaths(profileDirectory)
  const profileId = paths.profileId
  const startupDiagnostics: HealthDiagnostic[] = []
  let recoveryRequired = false
  let client: (DshBoardServiceClient & Record<string, any>) | undefined
  let artifacts: DshRuntime["artifacts"]
  let durable = false
  let boardCustody: DshBoardCustody = "unavailable"

  try {
    const opened = (await openBoardService({
      profileRoot: paths.profileRoot,
      host: "dsh",
      profileId,
      timeoutMs: BOARD_SERVICE_TIMEOUT_MS,
    })) as DshBoardServiceClient & Record<string, any>

    if (opened?.durable === true) {
      // Every read and mutation stays on the service mirror; the service owns
      // the durable writer, the mutation queue, and the shared artifact root.
      client = opened
      durable = true
      boardCustody = "durable"
      artifacts = opened.artifacts as DshRuntime["artifacts"]
      // The service's own startup evidence (legacy adoption, ownership) travels
      // only with the startup status response: the Board mirror replaces its
      // diagnostic list on every refresh, so that evidence is captured here
      // instead of being lost.
      const startupEvidence = [
        ...(Array.isArray(opened.service?.diagnostics) ? opened.service.diagnostics : []),
        ...(Array.isArray(opened.diagnostics) ? opened.diagnostics : []),
      ]
      for (const diagnostic of startupEvidence) {
        if (!diagnostic || typeof diagnostic.code !== "string") continue
        if (startupDiagnostics.some((existing) => existing.code === diagnostic.code)) continue
        startupDiagnostics.push(diagnostic)
      }
    } else {
      recoveryRequired = opened?.recovery?.requiresReconciliation === true
      startupDiagnostics.push(
        recoveryRequired
          ? {
              code: "ERR_DSH_BOARD_RECOVERY_REQUIRED",
              message:
                "The profile Board Service requires explicit recovery before it admits Board mutations; Job Board and Remote operations are unavailable",
            }
          : {
              code: "ERR_DSH_BOARD_UNAVAILABLE",
              message:
                "The profile Board Service does not own the profile; Job Board and Remote operations are unavailable",
            }
      )
      // A read-only service connection must not stay attached: it would keep a
      // service alive that can never serve this Host.
      await opened?.dispose?.().catch(() => {})
    }
  } catch (error) {
    if (isUnsupportedJobSnapshotVersionError(error)) {
      // A newer Core owns this file. Keep the Host usable as reporting-only
      // custody: bytes stay untouched, and the admission guard refuses native
      // launches. This is explicitly not an empty durable Board.
      const described = describeUnsupportedJobSnapshot(error)
      boardCustody = "unsupported"
      startupDiagnostics.push({
        code: "ERR_DSH_JOB_STORE_UNSUPPORTED_VERSION",
        message: described.message,
      })
    } else {
      boardCustody = "unavailable"
      const unreadable =
        (error as { code?: string })?.code === "ERR_BOARD_SERVICE_SNAPSHOT_UNREADABLE"
      startupDiagnostics.push({
        code: "ERR_DSH_BOARD_UNAVAILABLE",
        // The cause is intentionally not attached: health projects a diagnostic
        // with a `cause` as generic "not safely exportable" evidence, which
        // would hide the actual state from the Host's own health surface.
        message: unreadable
          ? "The durable Job Board snapshot is unreadable or corrupt; it was preserved without starting a writer, so Job Board and Remote operations are unavailable"
          : `The profile Board Service is unavailable: ${errorMessage(error)}`,
      })
    }
    client = undefined
    artifacts = undefined
    durable = false
  }

  let board: DshJobBoard
  if (client === undefined) {
    board = createUnavailableBoard(
      startupDiagnostics[0] ?? {
        code: "ERR_DSH_BOARD_UNAVAILABLE",
        message: "The profile Board Service is unavailable; Job Board operations fail closed",
      }
    )
  } else {
    board = client.board as DshJobBoard
  }

  const readPersistenceDiagnostics = (): readonly HealthDiagnostic[] => {
    const diagnostics: HealthDiagnostic[] = [...startupDiagnostics]
    const seen = new Set(diagnostics.map((diagnostic) => diagnostic.code))
    for (const diagnostic of board.diagnostics ?? []) {
      if (seen.has(diagnostic.code)) continue
      seen.add(diagnostic.code)
      diagnostics.push(diagnostic)
    }
    if (durable && client?.durable !== true && !seen.has("ERR_DSH_BOARD_UNAVAILABLE")) {
      diagnostics.push({
        code: "ERR_DSH_BOARD_UNAVAILABLE",
        message:
          "The Board Service connection closed; Job Board and Remote operations are unavailable",
      })
    }
    return diagnostics
  }

  const health = createHealthRecords(readPersistenceDiagnostics)

  /** Custody is live evidence: a closed connection withdraws durability. */
  function currentCustody(): DshBoardCustody {
    if (boardCustody !== "durable") return boardCustody
    return client?.durable === true ? "durable" : "unavailable"
  }

  /**
   * Durable admission additionally requires that neither Core nor the service
   * reports persistence degradation. A degraded service keeps the durable Board
   * (the service still owns the file) but proves no launch, replay, or artifact
   * write, so capabilities stay claimed off.
   */
  function durableAdmissionProven(custody: DshBoardCustody): boolean {
    if (custody !== "durable") return false
    return !isJobBoardPersistenceDegraded(board.diagnostics as readonly HealthDiagnostic[])
  }

  // Runtime evidence, not a static version claim. Read it live: losing the
  // service connection withdraws durable launch admission and artifact writes
  // instead of leaving a stale "supported" claim behind.
  function readCapabilities(): ReturnType<typeof resolveHostCapabilities> {
    const custody = currentCustody()
    const durability = durableAdmissionProven(custody)
    return resolveHostCapabilities({
      host: "dsh",
      hostVersion: resolveDshHostVersion(),
      evidence: {
        ownership: durability ? "owned" : recoveryRequired ? "recovery-required" : "not-owner",
        board: {
          // A Board that cannot be reached is not durable and not writable; it
          // publishes no artifacts. Anything beyond that stays unproven.
          status: durability ? "durable" : "unsupported",
          writable: durability,
          artifacts: durability && artifacts !== undefined,
        },
        hooks: {
          // Read through get(): a Cordis service must never be read as a bare
          // property without an inject declaration.
          "subagents.interrupt":
            typeof (ctx?.get?.("subagents") as { interrupt?: unknown } | undefined)?.interrupt ===
            "function",
        },
      },
    })
  }

  let disposal: Promise<void> | undefined

  return {
    board,
    health,
    profileId,
    get durable() {
      return durable && client?.durable === true
    },
    get boardCustody() {
      return currentCustody()
    },
    get capabilities() {
      return readCapabilities()
    },
    ...(artifacts === undefined ? {} : { artifacts }),
    ...(client === undefined ? {} : { client }),
    dispose() {
      if (disposal) return disposal
      disposal = (async () => {
        let failure: unknown
        try {
          await board.close()
        } catch (error) {
          failure = error
        }
        try {
          await artifacts?.close?.()
        } catch (error) {
          failure ??= error
        }
        try {
          await client?.dispose?.()
        } catch (error) {
          failure ??= error
        }
        if (failure !== undefined) throw failure
      })()
      return disposal
    },
  }
}

/** Name-independent identity of the pinned delegation tool's prompt section. */
const DELEGATION_SECTION_PREFIX = "tool:subagent"
const DELEGATION_GUIDANCE_ORDER = "TOOL_SUBAGENT"

/**
 * Exact model-facing names of the pinned tools that start a native child.
 * `subagent`/`task` are the delegation defaults, `ralph` is the fixed name of
 * the pinned fresh-agent loop, and `workflow` is the pinned orchestration tool's
 * default name. None of these is inferred from prose.
 */
const NATIVE_CHILD_TOOL_NAMES = new Set(["subagent", "task", "ralph", "workflow"])

/**
 * Stable description signatures taken from the pinned child-starting tools' own
 * constants, so a renamed copy of the tool is still recognized without matching
 * an arbitrary word like "child" (which appears in unrelated tool descriptions).
 */
const NATIVE_CHILD_DESCRIPTION_SIGNATURES = Object.freeze([
  /\bforeground fresh-agent\b/i, // dsh-tool-ralph DESCRIPTION
  /\borchestrates? subagents?\b/i, // dsh-tool-workflow DESCRIPTION
])

/** Admission verbs that describe starting a child (not merely naming one). */
const NATIVE_CHILD_ADMISSION_VERB =
  /\b(start|starts|spawn|spawns|launch|launches|run|runs|fan|fans|orchestrates?|delegates?)\b/i

const ADMISSION_DENIAL = Object.freeze({
  reason:
    "This Job Board was written by a newer OmAgents Core and was preserved unchanged; subagent launches are refused until a compatible Core owns it.",
  info: Object.freeze({
    name: "OmAgentsBoardUnsupported",
    code: "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION",
  }),
})

const UNAVAILABLE_ADMISSION_DENIAL = Object.freeze({
  reason:
    "The shared OmAgents Job Board is unavailable for this profile, so a native subagent could not be recorded. Subagent launches are refused until the Board Service is reachable again.",
  info: Object.freeze({
    name: "OmAgentsBoardUnavailable",
    code: "ERR_DSH_BOARD_UNAVAILABLE",
  }),
})

/** Prefer exact native identity metadata over prose. */
function definitionStartsNativeChild(definition: any): boolean {
  if (!definition || typeof definition !== "object") return false
  const guidance = definition.guidance
  if (guidance?.order === DELEGATION_GUIDANCE_ORDER) return true
  if (
    typeof guidance?.section === "string" &&
    guidance.section.startsWith(DELEGATION_SECTION_PREFIX)
  ) {
    return true
  }
  if (typeof definition.name === "string" && NATIVE_CHILD_TOOL_NAMES.has(definition.name)) {
    return true
  }
  const description = typeof definition.description === "string" ? definition.description : ""
  if (description.length === 0) return false
  if (NATIVE_CHILD_DESCRIPTION_SIGNATURES.some((signature) => signature.test(description))) {
    return true
  }
  // Remaining orchestration tools describe delegating to children without a
  // pinned signature; require both the child noun and an admission verb so a
  // control tool ("send a message to an agent") is never blocked.
  return /subagents?\b/i.test(description) && NATIVE_CHILD_ADMISSION_VERB.test(description)
}

/**
 * Recognize a tool call that starts a native child.
 *
 * The executed definition's own identity is authoritative; a host-derived copy
 * that replaced only the body keeps the original in its `origin` chain, which is
 * walked so an execution-host wrapper cannot hide a delegation tool.
 */
function startsNativeChild(exec: any): boolean {
  const name = typeof exec?.name === "string" ? exec.name : exec?.definition?.name
  if (typeof name === "string" && NATIVE_CHILD_TOOL_NAMES.has(name)) return true
  let definition = exec?.definition
  for (let depth = 0; definition && depth < 8; depth += 1) {
    if (definitionStartsNativeChild(definition)) return true
    definition = definition.origin
  }
  return false
}

/**
 * Native admission gate.
 *
 * Registered as a monotonic `ctx.tools.guard()`: a guard has no allow result, so
 * no `tools/pre-execute` listener — whatever its order — can turn the refusal
 * back into permission. While custody is not durable (a newer Core owns the
 * file, or the Board Service cannot serve this profile), any call that would
 * start a native child is denied before dispatch, so a launch is never admitted
 * without a durable Board behind it.
 */
export function registerDshAdmissionGuard(ctx: Context, runtime: DshRuntime): () => void {
  const guard = (exec: any) => {
    if (!startsNativeChild(exec)) return undefined
    const custody = runtime.boardCustody
    if (custody === "durable") return undefined
    return custody === "unsupported" ? ADMISSION_DENIAL : UNAVAILABLE_ADMISSION_DENIAL
  }

  let disposed = false
  let disposeGuard: (() => void) | undefined
  let injection: any
  const scopeTools = (scope: any) =>
    typeof scope?.get === "function" ? scope.get("tools") : scope?.tools

  const activate = (scope: any = ctx): (() => void) => {
    if (disposed) return () => {}
    const tools = scopeTools(scope)
    if (typeof tools?.guard !== "function") return () => {}
    disposeGuard = tools.guard(guard)
    return () => {
      try {
        disposeGuard?.()
      } catch {
        // Disposal is repeat-safe; the guard is monotonic while it exists.
      }
      disposeGuard = undefined
    }
  }

  try {
    // The guard must exist before a model call is admitted: register now when the
    // tool registry is already mounted, otherwise wait for it (delayed capability).
    if (scopeTools(ctx) === undefined && typeof (ctx as any).inject === "function") {
      injection = (ctx as any).inject(["tools"], (inner: Context) => activate(inner))
    } else {
      activate()
    }
  } catch {
    // A guard that cannot be registered leaves the runtime in unsupported
    // custody, which is reported through health and capabilities.
  }

  return () => {
    disposed = true
    try {
      disposeGuard?.()
    } catch {
      // Already removed.
    }
    disposeGuard = undefined
    try {
      injection?.dispose?.()
    } catch {
      // Already removed.
    }
    injection = undefined
  }
}

export async function createDshRuntime(ctx: Context): Promise<DshRuntime> {
  const profileDirectory = resolveActiveProfileDirectory(ctx)
  // One refcounted runtime per profile path in this process: two loaders share
  // one durable Board writer and one artifact mutation queue.
  const { runtime, release } = await acquireProcessRuntime(profileDirectory, () =>
    createProfileRuntime(profileDirectory, ctx)
  )
  let released: Promise<void> | undefined
  return {
    board: runtime.board,
    health: runtime.health,
    profileId: runtime.profileId,
    get durable() {
      return runtime.durable
    },
    get boardCustody() {
      return runtime.boardCustody
    },
    get capabilities() {
      return runtime.capabilities
    },
    ...(runtime.artifacts === undefined ? {} : { artifacts: runtime.artifacts }),
    ...(runtime.client === undefined ? {} : { client: runtime.client }),
    dispose() {
      released ??= release()
      return released
    },
  }
}
