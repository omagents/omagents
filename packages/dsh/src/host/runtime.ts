import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

import type { Context } from "@deepseek-ai/cordis"
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths"
import {
  acquireProcessProfileRuntime,
  acquireProfileOwnership,
  assertProfileWriterWindow,
  createArtifactStore,
  createProfileMutationQueue,
  describeUnsupportedJobSnapshot,
  inspectJobSnapshotVersion,
  isJobBoardPersistenceDegraded,
  isUnsupportedJobSnapshotVersionError,
  JobBoard,
  JsonJobStore,
  resolveHostCapabilities,
  writeProfileWriterMarker,
} from "@omagents/core"

type ProfileOwnershipHandle = Awaited<ReturnType<typeof acquireProfileOwnership>>
type CoreCallable = (options: Record<string, unknown>) => any

const acquireOwnership = acquireProfileOwnership as unknown as CoreCallable
const createArtifacts = createArtifactStore as unknown as CoreCallable
const createQueue = createProfileMutationQueue as unknown as () => any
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
  readonly profileId?: string
  readonly mutationQueue?: unknown
  now(): number
  get(idOrAlias: string): DshJobRecord | undefined
  list(options?: { parentSessionId?: string }): DshJobRecord[]
  listPendingOutcomes(parentSessionId?: string): DshJobRecord[]
  subscribe(listener: (event: { revision: number; jobId?: string }) => void): () => void
  registerLaunch(launch: DshJobLaunch): DshJobRecord
  bindHostTask?(binding: DshHostTaskBinding): DshJobRecord
  requestCancellation(idOrAlias: string): DshJobRecord | undefined
  markTerminal(idOrAlias: string, update: DshTerminalUpdate): DshJobRecord | undefined
  markInjected(ids: readonly string[]): void
  acknowledgeInjected(parentSessionId: string): void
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

export type DshBoardCustody = "durable" | "inline" | "unsupported"

export interface DshRuntime {
  board: DshJobBoard
  health: DshHealth
  profileId: string
  durable: boolean
  /** `unsupported` means a newer Core owns the file: reporting only, never writes. */
  boardCustody: DshBoardCustody
  capabilities: ReturnType<typeof resolveHostCapabilities>
  artifacts?: ReturnType<typeof createArtifactStore>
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
 * DSH keeps its current in-memory Board usable after storage failures. Core's
 * stricter sticky-write contract remains unchanged for hosts that need it.
 */
interface SharedJobPersistence {
  tail: Promise<void>
  latestRevision: number
}

const PROFILE_JOB_PERSISTENCE = new Map<string, SharedJobPersistence>()

/**
 * Adapter diagnostics that withdraw durable launch admission and artifact
 * writes. Core Board/store persistence evidence is recognized separately through
 * `isJobBoardPersistenceDegraded`, which covers `ERR_JOB_BOARD_PERSIST`.
 */
const DEGRADED_STORE_CODES = new Set([
  "ERR_JOB_STORE_WRITE",
  "ERR_JOB_STORE_CORRUPT",
  "ERR_JOB_STORE_UNSUPPORTED_VERSION",
  "ERR_DSH_JOB_STORE_LOAD",
  "ERR_DSH_JOB_STORE_SAVE",
  "ERR_DSH_JOB_STORE_FLUSH",
  "ERR_DSH_JOB_STORE_CLOSE",
])

function createDegradingJobStore(store: JsonJobStore, ownership?: ProfileOwnershipHandle) {
  const failures: HealthDiagnostic[] = []
  let degraded = false
  const shared = PROFILE_JOB_PERSISTENCE.get(store.filePath) ?? {
    tail: Promise.resolve(),
    latestRevision: 0,
  }
  PROFILE_JOB_PERSISTENCE.set(store.filePath, shared)
  const record = (code: string, operation: string, error: unknown) => {
    const message = `DSH Job Board persistence ${operation} failed; continuing in memory: ${errorMessage(error)}`
    if (failures.some((diagnostic) => diagnostic.code === code && diagnostic.message === message)) {
      return
    }
    failures.push({ code, message })
  }
  const settleSaves = async () => {
    // A flush/close must include saves admitted at its boundary, including
    // adapter-queued saves that have not entered Core's own write queue yet.
    while (true) {
      const pending = shared.tail
      await pending
      if (pending === shared.tail) return
    }
  }

  return {
    get degraded(): boolean {
      return degraded
    },
    get diagnostics(): HealthDiagnostic[] {
      return [
        // Corrupt-load diagnostics originate in Core. Write failures are
        // represented once by the host-local diagnostics below.
        ...store.diagnostics.filter((diagnostic) => diagnostic.code !== "ERR_JOB_STORE_WRITE"),
        ...failures,
      ]
    },
    async load() {
      const loading = shared.tail.then(async () => {
        try {
          const snapshot = await store.load()
          shared.latestRevision = snapshot.revision
          return snapshot
        } catch (error: any) {
          degraded = true
          if (isUnsupportedJobSnapshotVersionError(error)) {
            // A newer Core owns this file. It is not corrupt and not an empty
            // Board, so it is never substituted with one: the runtime opens in
            // unsupported custody and stops all durable writes.
            throw error
          }
          record("ERR_DSH_JOB_STORE_LOAD", "read", error)
          return { version: 1, revision: 0, jobs: [] }
        }
      })
      shared.tail = loading.then(
        () => {},
        () => {}
      )
      return loading
    },
    save(snapshot: unknown) {
      if (degraded) return shared.tail
      const admitted = shared.tail.then(async () => {
        // Earlier failure settles every adapter-queued save before this check.
        // Once degraded, no later admission reaches Core's disk-write queue.
        if (degraded) return
        const revision =
          typeof snapshot === "object" &&
          snapshot !== null &&
          "revision" in snapshot &&
          typeof snapshot.revision === "number"
            ? snapshot.revision
            : 0
        // A disposed or older overlapping runtime must not replace a newer Board.
        if (revision < shared.latestRevision) return
        try {
          // Every durable save re-verifies the tenure; a lost lock degrades the
          // adapter instead of overwriting the owner's file.
          if (ownership) await (ownership as any).verify()
          await store.save(snapshot)
          shared.latestRevision = revision
        } catch (error) {
          degraded = true
          record("ERR_DSH_JOB_STORE_SAVE", "write", error)
        }
      })
      shared.tail = admitted
      return admitted
    },
    async flush() {
      await settleSaves()
      if (degraded) return
      try {
        await store.flush()
      } catch (error) {
        degraded = true
        record("ERR_DSH_JOB_STORE_FLUSH", "flush", error)
      }
    },
    async close() {
      await settleSaves()
      try {
        await store.close()
      } catch (error) {
        record("ERR_DSH_JOB_STORE_CLOSE", "close", error)
      }
    },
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

async function createProfileRuntime(
  profileDirectory: string,
  ctx?: Context
): Promise<Omit<DshRuntime, "dispose"> & { dispose(): Promise<void> }> {
  const profileId = profileDirectory.split(sep).at(-1) ?? "default"
  const mutationQueue = createQueue()
  const lockDirectory = join(profileDirectory, "omagents", "profile-tenure")
  const boardPath = join(profileDirectory, "omagents", "job-board.json")

  const startupDiagnostics: HealthDiagnostic[] = []
  let ownership: any = await acquireOwnership({ lockDirectory })
  let durable = ownership.status === "owned"
  let boardCustody: DshBoardCustody = "inline"
  if (durable) {
    // Identify a newer snapshot read-only before any writer-window check, so the
    // specialized unsupported diagnosis is never hidden behind a missing or
    // different writer marker. This path writes nothing.
    const inspected = await inspectJobSnapshotVersion(boardPath)
    if (inspected.status === "unsupported") {
      const described = describeUnsupportedJobSnapshot(inspected)
      await ownership.close?.()
      ownership = undefined
      durable = false
      boardCustody = "unsupported"
      startupDiagnostics.push({
        code: "ERR_DSH_JOB_STORE_UNSUPPORTED_VERSION",
        message: described.message,
      })
      console.warn(`[omagents] ${described.message}`)
    }
  }
  if (durable) {
    try {
      // A legacy Board (no writer marker) or a different protocol requires an
      // externally confirmed maintenance window before DSH becomes the writer.
      await (assertProfileWriterWindow as any)({
        boardPath,
        host: "dsh",
        confirmMaintenanceWindow: process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW === "1",
      })
    } catch (error: any) {
      if (error?.code !== "ERR_PROFILE_WRITER_UNSUPPORTED") throw error
      const message = `DSH profile writer upgrade requires a maintenance window: ${error.message}`
      console.warn(`[omagents] ${message}`)
      startupDiagnostics.push({
        code: "ERR_DSH_PROFILE_WRITER_WINDOW",
        message,
      })
      await ownership.close?.()
      ownership = undefined
      durable = false
    }
  }

  let board: any
  let artifacts: any
  let store: ReturnType<typeof createDegradingJobStore> | undefined
  try {
    store = durable
      ? createDegradingJobStore(new JsonJobStore({ filePath: boardPath }), ownership)
      : undefined
    board = await JobBoard.open({
      ...(store === undefined ? {} : { store }),
      // Inline-only runtimes still have a local scope for their own jobs.
      profileId,
      mutationQueue,
    })
    if (durable) {
      // Pi/DSH stores are physically profile-scoped, so a trusted open adopts the
      // pre-existing v2 jobs into the one profile this board can represent.
      await board.adoptLegacyJobs({ profileId, host: "dsh" } as any)
      await (writeProfileWriterMarker as any)({ boardPath, host: "dsh" })
      artifacts = createArtifacts({
        root: join(profileDirectory, "omagents", "artifacts"),
        ownership,
        mutationQueue,
        authorize: {
          job: (owner: { jobId: string }) => board.get(owner.jobId),
        },
      })
      boardCustody = "durable"
    }
  } catch (error) {
    // A failed initialization must not strand the tenure: close everything this
    // attempt created in reverse order, then preserve the original failure.
    try {
      await artifacts?.close?.()
    } catch {
      // The original initialization error wins.
    }
    try {
      await board?.close?.()
    } catch {
      // The original initialization error wins.
    }
    try {
      await ownership?.close?.()
    } catch {
      // The original initialization error wins.
    }
    ownership = undefined
    if (!isUnsupportedJobSnapshotVersionError(error)) throw error

    // A newer Core owns this file. Keep the host usable as reporting-only
    // custody: bytes stay untouched, no writer marker or artifact store is
    // created, and durable launch admission, replay, and artifact writes stay
    // closed. This is explicitly not an empty durable Board.
    const described = describeUnsupportedJobSnapshot(error)
    durable = false
    boardCustody = "unsupported"
    startupDiagnostics.push({
      code: "ERR_DSH_JOB_STORE_UNSUPPORTED_VERSION",
      message: described.message,
    })
    console.warn(`[omagents] ${described.message}`)
    board = await JobBoard.open({ profileId, mutationQueue })
  }

  const health = createHealthRecords(
    () => [...board.diagnostics, ...startupDiagnostics] as readonly HealthDiagnostic[]
  )
  // Runtime evidence, not a static version claim. Read it live: a storage
  // failure after startup must withdraw durable launch admission, replay, and
  // artifact writes instead of leaving a stale "supported" claim behind.
  function readCapabilities(): ReturnType<typeof resolveHostCapabilities> {
    let status: DshBoardCustody = boardCustody
    if (status === "durable") {
      const degraded =
        store?.degraded === true ||
        isJobBoardPersistenceDegraded(board.diagnostics as readonly HealthDiagnostic[]) ||
        (board.diagnostics as readonly HealthDiagnostic[]).some((diagnostic) =>
          DEGRADED_STORE_CODES.has(diagnostic.code)
        )
      if (degraded) status = "inline"
    }
    return resolveHostCapabilities({
      host: "dsh",
      hostVersion: resolveDshHostVersion(),
      evidence: {
        ownership: ownership === undefined ? undefined : (ownership as any).status,
        board: {
          status,
          writable: status === "durable",
          artifacts: status === "durable" && artifacts !== undefined,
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
    board: board as DshJobBoard,
    health,
    profileId,
    durable,
    boardCustody,
    get capabilities() {
      return readCapabilities()
    },
    ...(artifacts === undefined ? {} : { artifacts }),
    dispose() {
      if (disposal) return disposal
      // Begin closing immediately: a host effect disposer is not always awaited
      // before the next host call, and admission must already be closed.
      const closingBoard = board.close()
      disposal = (async () => {
        try {
          await closingBoard
        } finally {
          try {
            await artifacts?.close?.()
          } finally {
            await ownership?.close?.()
          }
        }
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
 * back into permission. While custody is unsupported (a newer Core owns the
 * file), any call that would start a native child is denied before dispatch, so
 * the file is never used to admit, record, or replay a launch.
 */
export function registerDshAdmissionGuard(ctx: Context, runtime: DshRuntime): () => void {
  const guard = (exec: any) =>
    runtime.boardCustody === "unsupported" && startsNativeChild(exec) ? ADMISSION_DENIAL : undefined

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
    durable: runtime.durable,
    boardCustody: runtime.boardCustody,
    get capabilities() {
      return runtime.capabilities
    },
    ...(runtime.artifacts === undefined ? {} : { artifacts: runtime.artifacts }),
    dispose() {
      released ??= release()
      return released
    },
  }
}
