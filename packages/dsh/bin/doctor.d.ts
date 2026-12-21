export type DshDoctorStatus = "pass" | "warn" | "fail" | "unavailable" | "not_checked"

export interface DshHealthDiagnostic {
  code: string
  reason: string
  remediation: string
  /** Legacy input alias; canonical doctor and health output uses reason. */
  message?: string
}

export interface DshHealthRecord {
  status: "ready" | "degraded" | "unknown"
  diagnostics: readonly DshHealthDiagnostic[]
}

export interface DshRuntimeHealth {
  readonly host: DshHealthRecord
  readonly persistence: DshHealthRecord
  readonly skills: DshHealthRecord
  readonly mcp: DshHealthRecord
  readonly python: DshHealthRecord
  readonly tracking: DshHealthRecord
  readonly tools: DshHealthRecord
  readonly commands: DshHealthRecord
  readonly context: DshHealthRecord
}

export interface DshDoctorDiagnostic {
  checkId: string | null
  code: string
  message: string
}

export interface DshDoctorCheck {
  id: string
  status: DshDoctorStatus
  evidence: Record<string, unknown>
  remediation: string | null
}

export interface DshDoctorReport {
  schemaVersion: number
  host: "dsh"
  hostVersion: string | null
  coreVersion: string
  checks: DshDoctorCheck[]
  diagnostics: DshDoctorDiagnostic[]
  health: Record<string, DshHealthRecord>
}

export interface DshDoctorProbeContext {
  signal: AbortSignal
  timeoutMs: number
}

export type DshDoctorProbe = (context: DshDoctorProbeContext) => unknown | Promise<unknown>

export interface DshDoctorAdapter {
  host: "dsh"
  hostVersion: string | null
  coreVersion: string
  configLocations: Array<{ id?: string; path: string; kind?: string }>
  expectedSkills:
    | Array<string | { id: string; name?: string; path?: string; source?: string }>
    | { skills: Array<string | { id: string; name?: string; path?: string; source?: string }> }
  credentials: unknown
  secrets: string[]
  mcpServers: Record<string, unknown>
  probes: Record<string, DshDoctorProbe | undefined>
  diagnostics: DshDoctorDiagnostic[]
}

export interface DshDoctorOptions {
  env?: NodeJS.ProcessEnv
  home?: string
  cwd?: string
  dshHome?: string
  profile?: string
  profileDirectory?: string
  runtimeHealth?: DshRuntimeHealth
  runtimeHealthPath?: string
  hostVersion?: string
  coreVersion?: string
  hostCommand?: string
  configLocations?: DshDoctorAdapter["configLocations"]
  expectedSkills?: DshDoctorAdapter["expectedSkills"]
  mcpServers?: Record<string, unknown>
  credentials?: DshDoctorAdapter["credentials"]
  secrets?: string[]
  probes?: Record<string, DshDoctorProbe | undefined>
  diagnostics?: DshDoctorDiagnostic[]
  interpreter?: string
  baseVenvPath?: string
  platform?: string
  deep?: boolean
  online?: boolean
  subagents?: boolean
  timeoutMs?: number
  signal?: AbortSignal
}

export function parseDshRuntimeHealth(value: unknown): DshRuntimeHealth
export function loadDshRuntimeHealth(filePath: string): Promise<DshRuntimeHealth>
export function createDshDoctorAdapter(options?: DshDoctorOptions): DshDoctorAdapter
export function runDshDoctor(options?: DshDoctorOptions): Promise<DshDoctorReport>
export function runDshDoctorCli(options?: {
  argv?: string[]
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  handleSignals?: boolean
}): Promise<number>
