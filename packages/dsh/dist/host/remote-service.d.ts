import type { Context } from "@deepseek-ai/cordis";
import { TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { type DshHealth } from "./health.js";
import { type AuthorizeScope } from "./remote-access.js";
import type { HealthDto, JobDto, JobScope, JobWatchFrame } from "./remote-types.js";
import type { DshJobBoard } from "./runtime.js";
import type { DshSubagentTracker } from "./subagent-tracker.js";
export interface OmAgentsRemoteOptions {
    board: DshJobBoard;
    tracker: DshSubagentTracker;
    health: DshHealth;
    authorizeScope: AuthorizeScope;
    profileId?: string;
    /** Host-approved health access. Remote principals are denied by default. */
    authorizeHealthAccess?: (ctx: Context) => boolean;
    /** Bounded fallback that re-evaluates authorization without reading the Board. */
    authorizationRecheckMs?: number;
}
/** Authorized Remote face of the active profile's Core Board. */
export declare class OmAgentsRemote extends TypertRemoteService {
    private readonly board;
    private readonly tracker;
    private readonly health;
    private readonly authorizeScope;
    private readonly profileId;
    private readonly authorizeHealthAccess;
    private readonly authorizationRecheckMs;
    private readonly lifetime;
    private connectionEpoch;
    constructor(ctx: Context, options: OmAgentsRemoteOptions);
    /**
     * A Board that cannot serve this profile has no honest projection: an empty
     * list would claim "no jobs". The Remote surface therefore fails closed while
     * `getHealth` keeps reporting the persistence diagnostic.
     */
    private assertBoardAvailable;
    listJobs(scope: JobScope): Promise<JobDto[]>;
    cancelJob(jobId: string): Promise<JobDto>;
    getHealth(): HealthDto;
    watchJobs(scope: JobScope, signal: AbortSignal): AsyncIterable<JobWatchFrame>;
    private streamJobs;
    private buildFrame;
    private reconcile;
    private invocationFor;
    private projectJob;
    private isJobInScope;
    private assertAuthorized;
    private isScopeStillAuthorized;
    private readJobs;
}
