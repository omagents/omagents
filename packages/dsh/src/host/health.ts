import { normalizeHealthRecord, normalizeHealthRecords } from "@omagents/core"

export type HealthStatus = "ready" | "degraded" | "unknown"

/** Accepted native evidence; `message` is the legacy input spelling for `reason`. */
export interface HealthDiagnostic {
  code: string
  reason?: string
  remediation?: string
  message?: string
  cause?: unknown
}

export interface PublicHealthDiagnostic {
  code: string
  reason: string
  remediation: string
  /** Non-enumerable compatibility alias on native records; never part of the DTO. */
  message?: string
}

export interface HealthRecord {
  status: HealthStatus
  diagnostics: readonly PublicHealthDiagnostic[]
}

export type DshCapability =
  "skills" | "mcp" | "python" | "tracking" | "tools" | "commands" | "context"

export interface DshHealth {
  readonly host: HealthRecord
  readonly persistence: HealthRecord
  readonly skills: HealthRecord
  readonly mcp: HealthRecord
  readonly python: HealthRecord
  readonly tracking: HealthRecord
  readonly tools: HealthRecord
  readonly commands: HealthRecord
  readonly context: HealthRecord
}

type CapabilityDiagnostics = Record<DshCapability, readonly HealthDiagnostic[]>
type HealthCapability = keyof DshHealth

const coreHealthRecord = normalizeHealthRecord as unknown as (
  record: unknown,
  options: { capability: HealthCapability; remediation: string }
) => HealthRecord
const coreHealthRecords = normalizeHealthRecords as unknown as (
  records: unknown,
  options: { secrets?: string[] | undefined; remediation: (capability: string) => string }
) => DshHealth

const capabilityUpdaters = new WeakMap<
  DshHealth,
  (capability: DshCapability, diagnostics: readonly HealthDiagnostic[]) => void
>()

const HEALTH_RECORD_KEYS = [
  "host",
  "persistence",
  "skills",
  "mcp",
  "python",
  "tracking",
  "tools",
  "commands",
  "context",
] as const

const REMEDIATION: Record<HealthCapability, string> = {
  host: "Reload the OmAgents Host through DSH's explicit Loader flow, then inspect native health again.",
  persistence:
    "Stop the other writer or repair profile storage during an approved maintenance window, then restart DSH; confirm with /ps or omagents-dsh-doctor.",
  skills:
    "Reinstall OmAgents through the explicit DSH installer, reload the skill providers, and retry native skill discovery.",
  mcp: "Correct the DSH MCP configuration, reload MCP registration, and confirm with omagents-dsh-doctor.",
  python:
    "Install Python 3.11+ and retry the Python-dependent skill; confirm the base with omagents-dsh-doctor.",
  tracking:
    "Reload native subagent tracking and inspect parallel_status before relying on child outcomes.",
  tools:
    "Reload DSH's native tool registry and verify parallel_status and cancellation registration.",
  commands: "Reload DSH's native command registry and verify /ps directly.",
  context:
    "Reload native systemPrompt registration and start a fresh DSH session before relying on Board context.",
}

function remediationFor(capability: HealthCapability): string {
  return REMEDIATION[capability]
}

/** Public health is an allowlisted, bounded projection of the shared Core model. */
export function sanitizeHealthDto(
  health: DshHealth,
  { secrets }: { secrets?: readonly string[] } = {}
): DshHealth {
  const records = Object.fromEntries(HEALTH_RECORD_KEYS.map((key) => [key, health?.[key]]))
  return coreHealthRecords(records, {
    secrets: secrets === undefined ? undefined : [...secrets],
    remediation: (capability: string) =>
      REMEDIATION[capability as HealthCapability] ?? REMEDIATION.host,
  }) as DshHealth
}

function healthRecord(
  capability: HealthCapability,
  diagnostics: readonly HealthDiagnostic[]
): HealthRecord {
  const projected = coreHealthRecord(
    {
      status: diagnostics.length === 0 ? "ready" : "degraded",
      diagnostics,
    },
    { capability, remediation: remediationFor(capability) }
  )
  for (const diagnostic of projected.diagnostics) {
    Object.defineProperty(diagnostic, "message", {
      value: diagnostic.reason,
      enumerable: false,
    })
  }
  return projected
}

export function setDshCapabilityDiagnostics(
  health: DshHealth,
  capability: DshCapability,
  diagnostics: readonly HealthDiagnostic[]
): void {
  const update = capabilityUpdaters.get(health)
  if (!update) throw new TypeError("OmAgents health records must come from createHealthRecords()")
  update(capability, diagnostics)
}

export function appendDshCapabilityDiagnostic(
  health: DshHealth,
  capability: DshCapability,
  diagnostic: HealthDiagnostic
): void {
  setDshCapabilityDiagnostics(health, capability, [...health[capability].diagnostics, diagnostic])
}

export function createHealthRecords(
  readPersistenceDiagnostics: () => readonly HealthDiagnostic[]
): DshHealth {
  const host = healthRecord("host", [])
  const diagnostics: CapabilityDiagnostics = {
    skills: [],
    mcp: [],
    python: [],
    tracking: [],
    tools: [],
    commands: [],
    context: [],
  }
  const health: DshHealth = {
    host,
    get persistence(): HealthRecord {
      return healthRecord("persistence", readPersistenceDiagnostics())
    },
    get skills(): HealthRecord {
      return healthRecord("skills", diagnostics.skills)
    },
    get mcp(): HealthRecord {
      return healthRecord("mcp", diagnostics.mcp)
    },
    get python(): HealthRecord {
      return healthRecord("python", diagnostics.python)
    },
    get tracking(): HealthRecord {
      return healthRecord("tracking", diagnostics.tracking)
    },
    get tools(): HealthRecord {
      return healthRecord("tools", diagnostics.tools)
    },
    get commands(): HealthRecord {
      return healthRecord("commands", diagnostics.commands)
    },
    get context(): HealthRecord {
      return healthRecord("context", diagnostics.context)
    },
  }

  capabilityUpdaters.set(health, (capability, nextDiagnostics) => {
    diagnostics[capability] = Object.freeze([...nextDiagnostics])
  })
  return health
}
