import type { Context } from "@deepseek-ai/cordis";
import { createArtifactStore, resolveHostCapabilities } from "@omagents/core";
import { type DshHealth, type HealthDiagnostic } from "./health.js";
export interface DshJobLaunch {
    host: string;
    hostTaskId: string;
    parentSessionId: string;
    childName?: string;
    agent: string;
    description: string;
}
export interface DshHostTaskBinding extends DshJobLaunch {
    attemptId?: string;
}
export interface DshJobRecord {
    id: string;
    host: string;
    hostTaskId: string;
    parentSessionId: string;
    childName?: string;
    alias: string;
    agent: string;
    description: string;
    executionState: "running" | "cancelling" | "completed" | "failed" | "cancelled" | "interrupted";
    notificationState?: "pending" | "injected" | "acknowledged";
    launchedAt: number;
    updatedAt: number;
    terminalAt?: number;
    cancelRequestedAt?: number;
    revision: number;
    profileId?: string;
    resultSummary?: unknown;
    result?: unknown;
    launch?: unknown;
    reaping?: unknown;
    error?: unknown;
    [field: string]: unknown;
}
export interface DshTerminalUpdate {
    state: "completed" | "failed" | "cancelled" | "interrupted";
    resultSummary?: unknown;
    error?: unknown;
}
export type DshRecoveryUpdate = {
    kind: "active";
} | ({
    kind: "terminal";
} & DshTerminalUpdate) | {
    kind: "missing" | "unreadable";
    reason: string;
};
export interface DshJobBoard {
    readonly diagnostics: readonly HealthDiagnostic[];
    readonly revision: number;
    readonly profileId?: string;
    readonly mutationQueue?: unknown;
    now(): number;
    get(idOrAlias: string): DshJobRecord | undefined;
    list(options?: {
        parentSessionId?: string;
    }): DshJobRecord[];
    listPendingOutcomes(parentSessionId?: string): DshJobRecord[];
    subscribe(listener: (event: {
        revision: number;
        jobId?: string;
    }) => void): () => void;
    registerLaunch(launch: DshJobLaunch): DshJobRecord;
    bindHostTask?(binding: DshHostTaskBinding): DshJobRecord;
    requestCancellation(idOrAlias: string): DshJobRecord | undefined;
    markTerminal(idOrAlias: string, update: DshTerminalUpdate): DshJobRecord | undefined;
    markInjected(ids: readonly string[]): void;
    acknowledgeInjected(parentSessionId: string): void;
    recordResult?(idOrAlias: string, result: unknown, options: {
        writer: unknown;
    }): Promise<DshJobRecord | undefined>;
    adoptLegacyJobs?(options: {
        profileId: string;
        host?: string;
    }): Promise<string[]>;
    reconcile(options: {
        query: (job: DshJobRecord) => Promise<DshRecoveryUpdate>;
    }): Promise<void>;
    flush(): Promise<void>;
    close(): Promise<void>;
}
export type DshBoardCustody = "durable" | "inline" | "unsupported";
export interface DshRuntime {
    board: DshJobBoard;
    health: DshHealth;
    profileId: string;
    durable: boolean;
    /** `unsupported` means a newer Core owns the file: reporting only, never writes. */
    boardCustody: DshBoardCustody;
    capabilities: ReturnType<typeof resolveHostCapabilities>;
    artifacts?: ReturnType<typeof createArtifactStore>;
    dispose(): Promise<void>;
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
export declare function registerDshAdmissionGuard(ctx: Context, runtime: DshRuntime): () => void;
export declare function createDshRuntime(ctx: Context): Promise<DshRuntime>;
