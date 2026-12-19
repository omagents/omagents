import { sanitizePublicText } from "@omagents/core"

export type HealthStatus = "ready" | "degraded"

export interface HealthDiagnostic {
  code: string
  message: string
}

export interface HealthRecord {
  status: HealthStatus
  diagnostics: readonly HealthDiagnostic[]
}

export type DshCapability =
  | "skills"
  | "mcp"
  | "python"
  | "tracking"
  | "tools"
  | "commands"
  | "context"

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
const MAX_HEALTH_DIAGNOSTICS = 20
const MAX_HEALTH_MESSAGE_BYTES = 512
const MAX_HEALTH_CODE_BYTES = 128
function boundedText(value: unknown, maxBytes: number): string {
  // One shared public-text boundary: bounded and free of URLs, credentials,
  // query strings, stacks, and physical paths.
  const redacted = sanitizePublicText(value, { maxBytes })
  const bytes = Buffer.from(redacted, "utf8")
  if (bytes.length <= maxBytes) return redacted
  return bytes.subarray(0, maxBytes).toString("utf8").replace(/\uFFFD$/, "")
}

/**
 * Public health is an allowlisted, bounded projection: only ready/degraded and
 * code/message diagnostics survive. Raw messages, paths, stacks, and any extra
 * diagnostic fields are dropped.
 */
export function sanitizeHealthDto(health: DshHealth): DshHealth {
  const output = {} as Record<string, HealthRecord>
  for (const key of HEALTH_RECORD_KEYS) {
    const record = health?.[key]
    const diagnostics = Array.isArray(record?.diagnostics)
      ? record.diagnostics.slice(0, MAX_HEALTH_DIAGNOSTICS).map((diagnostic) => ({
          code: boundedText(diagnostic?.code, MAX_HEALTH_CODE_BYTES),
          message: boundedText(diagnostic?.message, MAX_HEALTH_MESSAGE_BYTES),
        }))
      : []
    output[key] = {
      status: record?.status === "degraded" || diagnostics.length > 0 ? "degraded" : "ready",
      diagnostics,
    }
  }
  return output as unknown as DshHealth
}

function healthRecord(diagnostics: readonly HealthDiagnostic[]): HealthRecord {
  return {
    status: diagnostics.length === 0 ? "ready" : "degraded",
    diagnostics,
  }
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
  setDshCapabilityDiagnostics(health, capability, [
    ...health[capability].diagnostics,
    diagnostic,
  ])
}

export function createHealthRecords(
  readPersistenceDiagnostics: () => readonly HealthDiagnostic[]
): DshHealth {
  const host: HealthRecord = { status: "ready", diagnostics: [] }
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
      return healthRecord(readPersistenceDiagnostics())
    },
    get skills(): HealthRecord {
      return healthRecord(diagnostics.skills)
    },
    get mcp(): HealthRecord {
      return healthRecord(diagnostics.mcp)
    },
    get python(): HealthRecord {
      return healthRecord(diagnostics.python)
    },
    get tracking(): HealthRecord {
      return healthRecord(diagnostics.tracking)
    },
    get tools(): HealthRecord {
      return healthRecord(diagnostics.tools)
    },
    get commands(): HealthRecord {
      return healthRecord(diagnostics.commands)
    },
    get context(): HealthRecord {
      return healthRecord(diagnostics.context)
    },
  }

  capabilityUpdaters.set(health, (capability, nextDiagnostics) => {
    diagnostics[capability] = Object.freeze([...nextDiagnostics])
  })
  return health
}
