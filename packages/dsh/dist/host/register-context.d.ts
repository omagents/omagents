import type { Context } from "@deepseek-ai/cordis";
import { type DshHealth } from "./health.js";
import type { DshJobBoard } from "./runtime.js";
/** Version of the request shape this adapter proves; carried only as evidence. */
export declare const DSH_REQUEST_CONTRACT_VERSION = 1;
/** Host-neutral manifest projection published for request/cache evidence. */
export interface DshRequestManifest {
    readonly schemaVersion: number;
    readonly hash: string;
    readonly parts: {
        readonly host: string;
        readonly hostVersion: string;
        readonly contract: {
            readonly marker: string;
            readonly version: string | number;
            readonly hash: string;
        } | "unknown";
        readonly workspace: {
            readonly identity: string;
        } | "unknown";
        readonly board: {
            readonly placement: string;
            readonly injected: boolean;
            readonly hash: string;
        } | "unknown";
        readonly request: "unknown" | {
            readonly messageCount: number;
            readonly prefixHash: string;
            readonly tailHash: string;
        };
        readonly lifecycle: {
            readonly cancel: string;
            readonly continuation: string;
            readonly input: string;
        };
        readonly skills: "unknown" | {
            readonly version: string;
            readonly count: number | string;
        };
        readonly mcp: "unknown" | {
            readonly servers: readonly string[];
        };
    };
}
export declare function readDshRequestManifest(ctx: Context, sessionId: string): DshRequestManifest | undefined;
/** Register native instructions and required runtime state outside compactable message history. */
export declare function registerDshContext(ctx: Context, board: DshJobBoard, health?: DshHealth): () => void;
