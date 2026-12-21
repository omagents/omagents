import fs from "node:fs";
import path from "node:path";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { createInvocationContext, createLspEngine, evaluateEvidence, lspFailurePayload, resolveLspConfig, } from "@omagents/core";
import { setDshCapabilityDiagnostics } from "./health.js";
// Core is plain JavaScript; keep the call boundary structurally typed here.
const makeInvocation = createInvocationContext;
const makeEngine = createLspEngine;
const resolveConfig = resolveLspConfig;
const failure = lspFailurePayload;
export const DSH_LSP_TOOL_NAME = "lsp";
/** Diagnostics owned by this registrar inside the shared `tools` health slot. */
const LSP_DIAGNOSTIC_PREFIX = "ERR_DSH_LSP_";
const TRUST_REQUIREMENTS = Object.freeze({ allOf: Object.freeze(["trust:trusted"]) });
const DESCRIPTION = [
    "Semantic code intelligence from a real language server: diagnostics, definition,",
    "type definition, implementation, references, hover, and document or workspace symbols,",
    "plus previewed format/rename/code-action workspace edits.",
    "Paths must be absolute native paths inside the current workspace. Reads are authorized",
    "and re-hashed at settlement, so a stale answer is reported instead of invented, and",
    "every write action returns a preview unless the host granted and proved a secure",
    "mutation capability. Text search (grep), syntax search (ast-grep/codegraph), and",
    "project lint/typecheck/tests stay the right tools outside semantic navigation.",
].join(" ");
/**
 * One generic parameter surface for the shared closed request union. DSH's
 * implicit parameter root is open, so a forged principal/root/session field
 * reaches the shared validator and is rejected there instead of being silently
 * dropped; the adapter never filters authority out of the request itself.
 */
const PARAMETERS = {
    action: {
        type: "string",
        required: true,
        description: "diagnostics | definition | type_definition | implementation | references | hover | symbols | status | capabilities | reload | format | rename | rename_file | code_actions | recovery",
    },
    file: { type: "string", description: "Absolute native path." },
    source: { type: "string", description: "Absolute native path to rename." },
    destination: { type: "string", description: "Absolute native rename target." },
    position: {
        type: "object",
        additionalProperties: false,
        properties: {
            line: { type: "integer", required: true },
            character: { type: "integer", required: true },
        },
    },
    range: {
        type: "object",
        additionalProperties: false,
        properties: {
            start: {
                type: "object",
                required: true,
                additionalProperties: false,
                properties: {
                    line: { type: "integer", required: true },
                    character: { type: "integer", required: true },
                },
            },
            end: {
                type: "object",
                required: true,
                additionalProperties: false,
                properties: {
                    line: { type: "integer", required: true },
                    character: { type: "integer", required: true },
                },
            },
        },
    },
    cursor: { type: "string", description: "Opaque cursor from a previous page." },
    query: { type: "string", description: "Workspace symbol query." },
    server: { type: "string", description: "Restrict to one configured server." },
    includeDeclaration: { type: "boolean" },
    newName: { type: "string" },
    apply: { type: "boolean", description: "false previews; true requires an apply token." },
    applyToken: { type: "string", description: "Token from a preview response." },
    operation: { type: "string", description: "code_actions: list | select | apply." },
    options: {
        type: "object",
        additionalProperties: false,
        properties: {
            tabSize: { type: "integer", required: true },
            insertSpaces: { type: "boolean", required: true },
            trimTrailingWhitespace: { type: "boolean" },
            insertFinalNewline: { type: "boolean" },
            trimFinalNewlines: { type: "boolean" },
        },
    },
    diagnostics: { type: "array", items: { type: "json" } },
    codeActionId: { type: "string" },
    transactionId: { type: "string" },
    decision: { type: "string", description: "recovery: inspect | accept | rollback." },
};
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
/**
 * A real, absolute, existing directory. Never a lexical alias: symlinks and `..`
 * segments are resolved first so one physical workspace owns one engine and one
 * language-server connection.
 */
export function canonicalWorkspaceRoot(value) {
    if (typeof value !== "string" || value.length === 0 || !path.isAbsolute(value))
        return undefined;
    try {
        const canonical = fs.realpathSync(value);
        return fs.statSync(canonical).isDirectory() ? canonical : undefined;
    }
    catch {
        return undefined;
    }
}
function requestAction(args) {
    const action = args?.action;
    return typeof action === "string" ? action : "diagnostics";
}
/**
 * Register the native `lsp` tool over the shared Core engine.
 *
 * Registration is conditional: a workspace that resolves no LSP server
 * registers nothing and starts no process. Every call derives its invocation
 * from the real tool-call Agent — never from the model arguments — and refuses
 * the call when the Agent's canonical workspace is unavailable instead of
 * borrowing another root.
 */
export function registerDshLsp(ctx, health, options = {}) {
    const env = options.env ?? process.env;
    const home = options.home ?? (process.env.HOME || process.env.USERPROFILE || "");
    const trustEvaluation = evaluateEvidence(TRUST_REQUIREMENTS, { trust: options.trust });
    // Missing DSH trust stays unknown. Only explicit host evidence may enable the
    // project layer; an absent option is never converted into trusted proof.
    const trust = trustEvaluation.status === "supported"
        ? "trusted"
        : trustEvaluation.status === "unsupported"
            ? "untrusted"
            : undefined;
    const profileId = options.profileId ?? "dsh";
    const probeRoot = canonicalWorkspaceRoot(options.cwd) ?? canonicalWorkspaceRoot(process.cwd());
    const evidenceFor = () => ({
        ...(options.evidence ?? {}),
        trust,
        ...(options.commandAllowlist === undefined
            ? {}
            : { commandAllowlist: [...options.commandAllowlist] }),
    });
    // Diagnostics in the shared `tools` slot are owner-tagged: this registrar
    // only ever replaces or removes its own entries, so an independent Board/tool
    // failure recorded by another registrar survives an LSP success or disposal.
    const lspDiagnostics = [];
    const publishDiagnostics = () => {
        if (!health)
            return;
        const foreign = health.tools.diagnostics.filter((diagnostic) => !diagnostic.code.startsWith(LSP_DIAGNOSTIC_PREFIX));
        setDshCapabilityDiagnostics(health, "tools", [...foreign, ...lspDiagnostics]);
    };
    const report = (code, message) => {
        lspDiagnostics.push({ code, message });
        publishDiagnostics();
    };
    let probe;
    if (probeRoot) {
        try {
            probe = resolveConfig({ root: probeRoot, home, env, evidence: evidenceFor() });
        }
        catch {
            probe = undefined;
        }
    }
    // No resolvable server: no tool, no engine, no process.
    if (!probe || probe.servers.length === 0)
        return () => { };
    const engines = new Map();
    const replacements = new Map();
    const disposers = [];
    let capabilityFiber;
    let activeCleanup;
    let disposed = false;
    const cleanup = () => {
        if (activeCleanup === cleanup)
            activeCleanup = undefined;
        for (const dispose of disposers.splice(0).reverse()) {
            try {
                dispose();
            }
            catch (error) {
                report("ERR_DSH_LSP_DISPOSAL", `Unable to unregister the lsp tool: ${errorMessage(error)}`);
            }
        }
    };
    function disposeEngine(engine) {
        return Promise.resolve()
            .then(() => engine.dispose())
            .catch(() => { });
    }
    /**
     * Serialize engine replacement per canonical root. Every await is followed by
     * a disposal recheck, so a reload racing a reload (or a disposal) can neither
     * create a second engine for one root nor resurrect a disposed one.
     */
    function engineFor(root, action) {
        const previous = replacements.get(root) ?? Promise.resolve();
        const attempt = previous.then(() => resolveEngine(root, action), () => resolveEngine(root, action));
        const settled = attempt.then(() => { }, () => { });
        replacements.set(root, settled);
        return attempt.finally(() => {
            if (replacements.get(root) === settled)
                replacements.delete(root);
        });
    }
    async function resolveEngine(root, action) {
        if (disposed) {
            return { refusal: failure(action, "server_error", "the LSP engine is disposed") };
        }
        let resolved;
        try {
            resolved = resolveConfig({ root, home, env, evidence: evidenceFor() });
        }
        catch {
            return {
                refusal: failure(action, "configuration_invalid", "the LSP configuration is invalid"),
            };
        }
        if (resolved.servers.length === 0) {
            return {
                refusal: failure(action, "not_configured", "no LSP server is configured or reliably detected for this workspace"),
            };
        }
        const existing = engines.get(root);
        if (existing && existing.generation === resolved.generation)
            return { engine: existing.engine };
        if (existing) {
            engines.delete(root);
            await disposeEngine(existing.engine);
            if (disposed) {
                return { refusal: failure(action, "server_error", "the LSP engine is disposed") };
            }
        }
        const current = engines.get(root);
        if (current && current.generation === resolved.generation)
            return { engine: current.engine };
        let engine;
        try {
            engine = makeEngine({
                root,
                servers: resolved.servers,
                env: { base: env },
                evidence: evidenceFor(),
                config: resolved.config,
            });
        }
        catch {
            return { refusal: failure(action, "server_error", "the LSP engine is unavailable") };
        }
        if (disposed) {
            await disposeEngine(engine);
            return { refusal: failure(action, "server_error", "the LSP engine is disposed") };
        }
        // Startup reconciliation classifies durable journals without replaying a
        // mutation or notification; it never blocks the call.
        void Promise.resolve(engine.recoveryOnStartup()).catch(() => { });
        engines.set(root, { generation: resolved.generation, engine });
        return { engine };
    }
    const activate = (inner) => {
        if (disposed)
            return cleanup;
        if (activeCleanup)
            return activeCleanup;
        activeCleanup = cleanup;
        try {
            const registry = typeof inner.get === "function" ? inner.get("tools") : inner.tools;
            if (typeof registry?.register !== "function") {
                throw new Error("The DSH tool registry is unavailable");
            }
            const definition = defineTool({
                name: DSH_LSP_TOOL_NAME,
                description: DESCRIPTION,
                parameters: PARAMETERS,
                output: {
                    // The shared closed result union is the canonical value; the renderer
                    // is the only projection this adapter owns.
                    schema: { type: "json" },
                    render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
                },
                isConcurrencySafe: () => true,
                async execute(args, exec) {
                    const action = requestAction(args);
                    if (disposed) {
                        return failure(action, "server_error", "the LSP engine is disposed");
                    }
                    const agent = exec?.agent;
                    const sessionId = typeof agent?.id === "string" && agent.id.length > 0 ? agent.id : undefined;
                    if (!sessionId) {
                        return failure(action, "unauthorized", "the lsp tool requires a real DSH Agent session");
                    }
                    // The Agent header is the only authoritative workspace evidence. No
                    // fallback to `exec.cwd` or the process cwd: an unproven root refuses
                    // the call instead of authorizing a different workspace.
                    const root = canonicalWorkspaceRoot(agent?.session?.header?.cwd);
                    if (!root) {
                        return failure(action, "unauthorized", "the lsp tool requires the Agent's canonical workspace", { reason: "workspace-root-unproven" });
                    }
                    const { engine, refusal } = await engineFor(root, action);
                    if (!engine)
                        return refusal;
                    if (disposed) {
                        return failure(action, "server_error", "the LSP engine is disposed");
                    }
                    const isSubagent = agent?.session?.header?.origin === "subagent";
                    let invocation;
                    try {
                        invocation = makeInvocation({
                            principal: {
                                host: "dsh",
                                profileId,
                                sessionId,
                                kind: isSubagent ? "subagent" : "local",
                            },
                            scope: { host: "dsh", profileId, parentSessionId: sessionId },
                            trustedRoot: root,
                        });
                    }
                    catch {
                        return failure(action, "unauthorized", "the workspace cannot be authorized for this session");
                    }
                    let grant;
                    if (typeof options.grantProvider === "function") {
                        try {
                            grant = await options.grantProvider({ request: args, exec, invocation, engine });
                        }
                        catch {
                            grant = undefined;
                        }
                    }
                    const signal = exec?.signal instanceof AbortSignal ? exec.signal : undefined;
                    return engine.execute(args ?? {}, { invocation, signal, grant });
                },
            });
            disposers.push(registry.register(definition));
            lspDiagnostics.length = 0;
            publishDiagnostics();
        }
        catch (error) {
            report("ERR_DSH_LSP_REGISTRATION", `Unable to register the DSH lsp tool: ${errorMessage(error)}`);
        }
        return cleanup;
    };
    try {
        if (typeof ctx.inject === "function" && typeof ctx.get === "function" && !ctx.get("tools")) {
            capabilityFiber = ctx.inject(["tools"], activate);
        }
        else {
            activate(ctx);
        }
    }
    catch (error) {
        report("ERR_DSH_LSP_UNAVAILABLE", `Unable to subscribe to DSH tool availability: ${errorMessage(error)}`);
    }
    return () => {
        if (disposed)
            return;
        disposed = true;
        activeCleanup?.();
        lspDiagnostics.length = 0;
        publishDiagnostics();
        const pending = [...engines.values()];
        engines.clear();
        for (const entry of pending) {
            void disposeEngine(entry.engine);
        }
        try {
            const capabilityDisposal = capabilityFiber?.dispose();
            if (capabilityDisposal) {
                void Promise.resolve(capabilityDisposal).catch((error) => {
                    report("ERR_DSH_LSP_DISPOSAL", `Unable to dispose DSH tool availability: ${errorMessage(error)}`);
                });
            }
        }
        catch (error) {
            report("ERR_DSH_LSP_DISPOSAL", `Unable to dispose DSH tool availability: ${errorMessage(error)}`);
        }
    };
}
