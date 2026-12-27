import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

import type { Context } from "@deepseek-ai/cordis"
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths"
import { JobBoard, platformPath, resolveHostCapabilities } from "@omagents/core"

import { createHealthRecords, type DshHealth, type HealthDiagnostic } from "./health.js"

const path = platformPath(process.platform)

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

/** The synchronous, process-local Board surface used by native DSH adapters. */
export interface DshJobBoard {
  readonly diagnostics: readonly HealthDiagnostic[]
  readonly revision: number
  readonly profileId?: string | undefined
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
  reconcile(options: { query: (job: DshJobRecord) => Promise<DshRecoveryUpdate> }): Promise<void>
  flush(): Promise<void>
  close(): Promise<void>
}

export type DshBoardCustody = "process-local"

export interface DshRuntime {
  board: DshJobBoard
  health: DshHealth
  profileId: string
  /** In-memory records do not survive Host or process disposal. */
  durable: false
  /** The Board is always available inside this Host process; storage is not consulted. */
  boardCustody: DshBoardCustody
  capabilities: ReturnType<typeof resolveHostCapabilities>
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

function resolveActiveProfileDirectory(ctx: Context): string {
  if (!ctx.baseUrl) {
    throw new Error("OmAgents requires the DSH Loader baseUrl to resolve the active profile")
  }

  const baseUrl = new URL(ctx.baseUrl)
  if (baseUrl.protocol !== "file:") {
    throw new Error(`OmAgents requires a file: DSH Loader baseUrl, received ${ctx.baseUrl}`)
  }

  const basePath = fileURLToPath(baseUrl)
  const configDirectory = path.resolve(
    baseUrl.pathname.endsWith("/") ? basePath : path.dirname(basePath)
  )
  const profilesDirectory = path.resolve(resolveDshHome(), "profiles")
  const profileName = path.relative(profilesDirectory, configDirectory)
  if (
    !profileName ||
    profileName === "." ||
    profileName === ".." ||
    profileName === "node_modules" ||
    profileName.includes(path.sep) ||
    path.isAbsolute(profileName)
  ) {
    throw new Error(
      `OmAgents cannot resolve an active DSH profile from Loader baseUrl ${ctx.baseUrl}`
    )
  }

  return path.join(profilesDirectory, profileName)
}

/** Create one isolated in-memory Board for this DSH Host runtime. */
export async function createDshRuntime(ctx: Context): Promise<DshRuntime> {
  const profileDirectory = resolveActiveProfileDirectory(ctx)
  // Keep the established opaque profile identity without opening any Board
  // Service path, snapshot, lock, or artifact directory.
  const profileId = createHash("sha256").update(profileDirectory).digest("hex")
  const board = new JobBoard({ profileId }) as unknown as DshJobBoard
  const health = createHealthRecords(() => board.diagnostics as readonly HealthDiagnostic[])

  function readCapabilities(): ReturnType<typeof resolveHostCapabilities> {
    const subagents = ctx.get?.("subagents") as
      { interrupt?: unknown; sendMessage?: unknown } | undefined
    return resolveHostCapabilities({
      host: "dsh",
      hostVersion: resolveDshHostVersion(),
      evidence: {
        ownership: "owned",
        board: { status: "inline", writable: false, artifacts: false },
        hooks: {
          "subagents.interrupt": typeof subagents?.interrupt === "function",
          "subagents.send-message": typeof subagents?.sendMessage === "function",
        },
      },
    })
  }

  let disposal: Promise<void> | undefined
  return {
    board,
    health,
    profileId,
    durable: false,
    boardCustody: "process-local",
    get capabilities() {
      return readCapabilities()
    },
    dispose() {
      disposal ??= board.close()
      return disposal
    },
  }
}
