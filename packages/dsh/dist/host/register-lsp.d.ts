import type { Context } from "@deepseek-ai/cordis";
import { type DshHealth } from "./health.js";
export declare const DSH_LSP_TOOL_NAME = "lsp";
export interface DshLspOptions {
    /** Workspace used to decide whether any server exists before registering. */
    cwd?: string;
    home?: string;
    env?: Record<string, string | undefined>;
    /** Host-proven trust; DSH exposes no trust API, so this stays unproven by default. */
    trust?: "trusted" | "untrusted";
    commandAllowlist?: readonly string[];
    profileId?: string;
    /** Additional host evidence; forwarded verbatim, never synthesized. */
    evidence?: Record<string, unknown>;
    /** Out-of-band host grant provider; a model payload can never supply a grant. */
    grantProvider?: (input: {
        request: unknown;
        exec: unknown;
        invocation: unknown;
        engine: unknown;
    }) => unknown | Promise<unknown>;
    /** Test/embedded-host pool bounds; production defaults come from Core. */
    enginePoolLimits?: {
        maxEngines?: number;
        idleMs?: number;
    };
}
/**
 * A real, absolute, existing directory. Never a lexical alias: symlinks and `..`
 * segments are resolved first so one physical workspace owns one engine and one
 * language-server connection.
 */
export declare function canonicalWorkspaceRoot(value: unknown): string | undefined;
/**
 * Register the native `lsp` tool over the shared Core engine.
 *
 * Registration is conditional: a workspace that resolves no LSP server
 * registers nothing and starts no process. Every call derives its invocation
 * from the real tool-call Agent — never from the model arguments — and refuses
 * the call when the Agent's canonical workspace is unavailable instead of
 * borrowing another root.
 */
export declare function registerDshLsp(ctx: Context, health?: DshHealth, options?: DshLspOptions): () => void;
