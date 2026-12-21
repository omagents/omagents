export type HealthStatus = "ready" | "degraded" | "unknown";
/** Accepted native evidence; `message` is the legacy input spelling for `reason`. */
export interface HealthDiagnostic {
    code: string;
    reason?: string;
    remediation?: string;
    message?: string;
    cause?: unknown;
}
export interface PublicHealthDiagnostic {
    code: string;
    reason: string;
    remediation: string;
    /** Non-enumerable compatibility alias on native records; never part of the DTO. */
    message?: string;
}
export interface HealthRecord {
    status: HealthStatus;
    diagnostics: readonly PublicHealthDiagnostic[];
}
export type DshCapability = "skills" | "mcp" | "python" | "tracking" | "tools" | "commands" | "context";
export interface DshHealth {
    readonly host: HealthRecord;
    readonly persistence: HealthRecord;
    readonly skills: HealthRecord;
    readonly mcp: HealthRecord;
    readonly python: HealthRecord;
    readonly tracking: HealthRecord;
    readonly tools: HealthRecord;
    readonly commands: HealthRecord;
    readonly context: HealthRecord;
}
/** Public health is an allowlisted, bounded projection of the shared Core model. */
export declare function sanitizeHealthDto(health: DshHealth, { secrets }?: {
    secrets?: readonly string[];
}): DshHealth;
export declare function setDshCapabilityDiagnostics(health: DshHealth, capability: DshCapability, diagnostics: readonly HealthDiagnostic[]): void;
export declare function appendDshCapabilityDiagnostic(health: DshHealth, capability: DshCapability, diagnostic: HealthDiagnostic): void;
export declare function createHealthRecords(readPersistenceDiagnostics: () => readonly HealthDiagnostic[]): DshHealth;
