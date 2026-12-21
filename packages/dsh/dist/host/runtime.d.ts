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
export interface DshJobBoard {
    readonly diagnostics: readonly HealthDiagnostic[];
    readonly revision: number;
    readonly profileId?: string | undefined;
    readonly mutationQueue?: unknown;
    /**
     * `false` means the shared Board Service is unavailable for this profile.
     * Every read and mutation then fails closed instead of reporting an empty
     * Board: there is no host-local in-memory Board behind an unavailable
     * service.
     */
    readonly available?: boolean;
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
    registerLaunch(launch: DshJobLaunch): DshBoardResult<DshJobRecord>;
    bindHostTask?(binding: DshHostTaskBinding): DshBoardResult<DshJobRecord>;
    requestCancellation(idOrAlias: string): DshBoardResult<DshJobRecord | undefined>;
    markTerminal(idOrAlias: string, update: DshTerminalUpdate): DshBoardResult<DshJobRecord | undefined>;
    markInjected(ids: readonly string[]): DshBoardResult<void>;
    acknowledgeInjected(parentSessionId: string): DshBoardResult<void>;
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
/**
 * A Board produced by the shared service answers over RPC, so its mutations are
 * asynchronous, while an in-process Core Board answers synchronously. Adapters
 * accept both instead of guessing from the host.
 */
export type DshBoardResult<T> = T | PromiseLike<T>;
/** True when a Board mutation answered asynchronously and must be awaited. */
export declare function isAsyncBoardResult<T>(value: DshBoardResult<T>): value is PromiseLike<T>;
export type DshBoardCustody = "durable" | "unavailable" | "unsupported";
export interface DshBoardServiceClient {
    readonly durable: boolean;
    readonly diagnostics: readonly HealthDiagnostic[];
    readonly servicePid?: number;
    readonly recovery?: {
        requiresReconciliation?: boolean;
    } | undefined;
    dispose(): Promise<void>;
}
export interface DshRuntime {
    board: DshJobBoard;
    health: DshHealth;
    profileId: string;
    durable: boolean;
    /**
     * `durable` is the service-backed Board; `unavailable` means the service could
     * not start or own the profile, so Board and Remote operations fail closed;
     * `unsupported` means a newer Core owns the file and it is never written.
     */
    boardCustody: DshBoardCustody;
    capabilities: ReturnType<typeof resolveHostCapabilities>;
    artifacts?: {
        readArtifact: (input: Record<string, unknown>, invocation: unknown) => Promise<unknown>;
        close?: () => Promise<void>;
        [field: string]: unknown;
    };
    /** Live service connection, exposed for host diagnostics and tests. */
    client?: DshBoardServiceClient;
    dispose(): Promise<void>;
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
export declare function registerDshAdmissionGuard(ctx: Context, runtime: DshRuntime): () => void;
export declare function createDshRuntime(ctx: Context): Promise<DshRuntime>;
