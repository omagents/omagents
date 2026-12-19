import type { DshHealth } from "./health.js";
/** The only session selection accepted by the Remote Job Board API. */
export interface JobScope {
    parentSessionId?: string;
}
/** The complete public artifact projection; no physical path or owner leaves Core. */
export interface ArtifactRefDto {
    schemaVersion: 1;
    id: string;
    mediaType: string;
    sha256: string;
    sourceBytes: number | null;
    storedBytes: number;
    complete: boolean;
}
export interface JobErrorDto {
    code?: string;
    message?: string;
}
/**
 * The strict public wire projection. Internal Board revision, host task IDs,
 * child names, legacy summaries, owner metadata, launch/reaping history, and raw
 * diagnostics are intentionally absent.
 */
export interface JobDto {
    schemaVersion: 1;
    id: string;
    alias: string;
    host: string;
    parentSessionId: string;
    agent: string;
    description: string;
    executionState: "running" | "cancelling" | "completed" | "failed" | "cancelled" | "interrupted";
    notificationState?: "pending" | "injected" | "acknowledged";
    launchedAt: number;
    updatedAt: number;
    terminalAt?: number;
    cancelRequestedAt?: number;
    elapsedSeconds: number;
    resultPreview: string;
    resultPreviewTruncated: boolean;
    projectionConflict: boolean;
    artifacts: ArtifactRefDto[];
    error?: JobErrorDto;
}
/** A point-in-time snapshot; later records do not mutate this health frame. */
export type HealthDto = DshHealth;
/** One complete authorized Job Board set at a stable watch projection. */
export interface JobWatchFrame {
    schemaVersion: 1;
    connectionEpoch: number;
    sequence: number;
    jobs: JobDto[];
}
