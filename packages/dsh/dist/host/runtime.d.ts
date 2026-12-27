import type { Context } from "@deepseek-ai/cordis";
import { resolveHostCapabilities } from "@omagents/core";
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
/** The synchronous, process-local Board surface used by native DSH adapters. */
export interface DshJobBoard {
    readonly diagnostics: readonly HealthDiagnostic[];
    readonly revision: number;
    readonly profileId?: string | undefined;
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
    reconcile(options: {
        query: (job: DshJobRecord) => Promise<DshRecoveryUpdate>;
    }): Promise<void>;
    flush(): Promise<void>;
    close(): Promise<void>;
}
export type DshBoardCustody = "process-local";
export interface DshRuntime {
    board: DshJobBoard;
    health: DshHealth;
    profileId: string;
    /** In-memory records do not survive Host or process disposal. */
    durable: false;
    /** The Board is always available inside this Host process; storage is not consulted. */
    boardCustody: DshBoardCustody;
    capabilities: ReturnType<typeof resolveHostCapabilities>;
    dispose(): Promise<void>;
}
/** Create one isolated in-memory Board for this DSH Host runtime. */
export declare function createDshRuntime(ctx: Context): Promise<DshRuntime>;
