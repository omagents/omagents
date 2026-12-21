import { fingerprintRequestManifest } from "@omagents/core";
import { appendDshCapabilityDiagnostic, setDshCapabilityDiagnostics, } from "./health.js";
import { buildDshStatePreservationContext, buildDshTopLevelInstructions, DSH_JOB_BOARD_CONTEXT_NAME, DSH_PARALLEL_SECTION_NAME, DSH_STATE_PRESERVATION_NOTE, matchCommittedOutcomeIds, } from "./prompt.js";
import { isAsyncBoardResult } from "./runtime.js";
const CONTEXT_ASSEMBLY_ERROR = "ERR_DSH_CONTEXT_ASSEMBLY";
const CONTEXT_COMMIT_ERROR = "ERR_DSH_CONTEXT_COMMIT";
/** Version of the request shape this adapter proves; carried only as evidence. */
export const DSH_REQUEST_CONTRACT_VERSION = 1;
/**
 * Request evidence per registrar context and session. DSH uses one registrar
 * across sessions and has no acknowledgement boundary or message hook, so the
 * required runtime context is the only place where evidence exists. Keying by
 * session keeps interleaved parent/child assemblies independently readable.
 */
const requestManifests = new WeakMap();
export function readDshRequestManifest(ctx, sessionId) {
    if (typeof sessionId !== "string" || sessionId.length === 0)
        return undefined;
    return requestManifests.get(ctx)?.get(sessionId);
}
function clearRequestManifest(ctx, sessionId) {
    const sessions = requestManifests.get(ctx);
    if (!sessions)
        return;
    if (typeof sessionId === "string")
        sessions.delete(sessionId);
    else
        sessions.clear();
}
function recordRequestManifest(ctx, scoped, assembly, text) {
    const agent = assembly.agent;
    const sessionId = agent?.session.id;
    if (typeof sessionId !== "string" || sessionId.length === 0)
        return;
    try {
        const runtime = typeof scoped.get === "function"
            ? scoped.get("omagents")
            : undefined;
        const isSubagent = agent?.session.header?.origin === "subagent";
        const manifest = fingerprintRequestManifest({
            host: "dsh",
            hostVersion: runtime?.capabilities
                ?.hostVersion,
            capabilities: runtime?.capabilities,
            cwd: agent?.session.header?.cwd,
            contract: {
                marker: DSH_PARALLEL_SECTION_NAME,
                version: DSH_REQUEST_CONTRACT_VERSION,
                text: buildDshTopLevelInstructions(isSubagent),
            },
            board: { placement: "system-context", text },
        });
        let sessions = requestManifests.get(ctx);
        if (!sessions) {
            sessions = new Map();
            requestManifests.set(ctx, sessions);
        }
        sessions.set(sessionId, manifest);
    }
    catch {
        // Unprovable evidence supersedes any earlier manifest for this session.
        clearRequestManifest(ctx, sessionId);
    }
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
/** Register native instructions and required runtime state outside compactable message history. */
export function registerDshContext(ctx, board, health) {
    // A fresh registrar never exposes evidence from a previous life cycle.
    clearRequestManifest(ctx);
    if (health)
        setDshCapabilityDiagnostics(health, "context", []);
    const disposers = [];
    let capabilityFiber;
    let activeCleanup;
    let disposed = false;
    const report = (code, message) => {
        if (health)
            appendDshCapabilityDiagnostic(health, "context", { code, message });
    };
    const reportAssemblyFailure = (error) => {
        if (!health)
            return;
        setDshCapabilityDiagnostics(health, "context", [
            ...health.context.diagnostics.filter((diagnostic) => diagnostic.code !== CONTEXT_ASSEMBLY_ERROR),
            {
                code: CONTEXT_ASSEMBLY_ERROR,
                message: `Unable to project the DSH Job Board into model context: ${errorMessage(error)}`,
            },
        ]);
    };
    const clearAssemblyFailure = () => {
        if (!health)
            return;
        const remaining = health.context.diagnostics.filter((diagnostic) => diagnostic.code !== CONTEXT_ASSEMBLY_ERROR);
        if (remaining.length !== health.context.diagnostics.length) {
            setDshCapabilityDiagnostics(health, "context", remaining);
        }
    };
    const reportCommitFailure = (error) => {
        if (!health)
            return;
        setDshCapabilityDiagnostics(health, "context", [
            ...health.context.diagnostics.filter((diagnostic) => diagnostic.code !== CONTEXT_COMMIT_ERROR),
            {
                code: CONTEXT_COMMIT_ERROR,
                message: `Unable to confirm the committed DSH Job Board snapshot: ${errorMessage(error)}`,
            },
        ]);
    };
    const clearCommitFailure = () => {
        if (!health)
            return;
        const remaining = health.context.diagnostics.filter((diagnostic) => diagnostic.code !== CONTEXT_COMMIT_ERROR);
        if (remaining.length !== health.context.diagnostics.length) {
            setDshCapabilityDiagnostics(health, "context", remaining);
        }
    };
    const cleanup = () => {
        if (activeCleanup === cleanup)
            activeCleanup = undefined;
        for (const dispose of disposers.splice(0).reverse()) {
            try {
                dispose();
            }
            catch (error) {
                report("ERR_DSH_CONTEXT_DISPOSAL", `Unable to unregister DSH model context: ${errorMessage(error)}`);
            }
        }
    };
    const activate = (inner) => {
        if (disposed)
            return cleanup;
        if (activeCleanup)
            return activeCleanup;
        activeCleanup = cleanup;
        if (health)
            setDshCapabilityDiagnostics(health, "context", []);
        const systemPrompt = typeof inner.get === "function"
            ? inner.get("systemPrompt")
            : Reflect.get(inner, "systemPrompt");
        if (typeof systemPrompt?.section !== "function" || !systemPrompt.context) {
            report("ERR_DSH_CONTEXT_UNAVAILABLE", "Unable to initialize DSH model context: the systemPrompt registry is unavailable");
            return cleanup;
        }
        try {
            disposers.push(systemPrompt.section({
                name: DSH_PARALLEL_SECTION_NAME,
                order: systemPrompt.getSectionOrder("TOOL_SUBAGENT") + 1,
                text: (assembly) => {
                    const header = assembly.agent?.session.header;
                    return buildDshTopLevelInstructions(header?.origin === "subagent");
                },
                interpolate: false,
            }));
        }
        catch (error) {
            report("ERR_DSH_CONTEXT_REGISTRATION", `Unable to register DSH parallel instructions: ${errorMessage(error)}`);
        }
        try {
            disposers.push(systemPrompt.context({
                name: DSH_JOB_BOARD_CONTEXT_NAME,
                order: systemPrompt.getContextOrder("SUBAGENT_DELEGATION") + 1,
                required: true,
                interpolate: false,
                text: (assembly) => {
                    const agent = assembly.agent;
                    const sessionId = agent?.session.id;
                    try {
                        const text = buildDshStatePreservationContext(board, sessionId);
                        // Manifest evidence is never part of the request path.
                        recordRequestManifest(ctx, inner, assembly, text);
                        clearAssemblyFailure();
                        return text;
                    }
                    catch (error) {
                        clearRequestManifest(ctx, sessionId);
                        reportAssemblyFailure(error);
                        // A Board projection problem must never reject a model request.
                        return DSH_STATE_PRESERVATION_NOTE;
                    }
                },
            }));
        }
        catch (error) {
            report("ERR_DSH_CONTEXT_REGISTRATION", `Unable to register DSH Job Board context: ${errorMessage(error)}`);
        }
        try {
            disposers.push(inner.on("session/event", (session, event) => {
                if (event?.type !== "user/message")
                    return;
                const data = event.data;
                if (data?.source?.kind !== "runtime-context" || data.source.form !== "snapshot")
                    return;
                const section = data.source.sections?.find((entry) => entry?.name === DSH_JOB_BOARD_CONTEXT_NAME && typeof entry.text === "string");
                if (!section)
                    return;
                try {
                    const ids = matchCommittedOutcomeIds(board, session.id, section.text);
                    if (ids.length === 0) {
                        clearCommitFailure();
                        return;
                    }
                    // The shared Board answers over RPC; a service-backed mutation is
                    // asynchronous while an in-process Board is synchronous.
                    const marking = board.markInjected(ids);
                    if (isAsyncBoardResult(marking)) {
                        void Promise.resolve(marking).then(() => clearCommitFailure(), (error) => reportCommitFailure(error));
                        return;
                    }
                    clearCommitFailure();
                }
                catch (error) {
                    reportCommitFailure(error);
                }
            }));
        }
        catch (error) {
            report("ERR_DSH_CONTEXT_REGISTRATION", `Unable to observe committed DSH runtime snapshots: ${errorMessage(error)}`);
        }
        try {
            disposers.push(inner.on("agent/turn-stopping", ({ agent }) => {
                try {
                    const acknowledged = board.acknowledgeInjected(agent.session.id);
                    if (isAsyncBoardResult(acknowledged)) {
                        void Promise.resolve(acknowledged).catch((error) => {
                            report("ERR_DSH_CONTEXT_ACKNOWLEDGEMENT", `Unable to acknowledge DSH parent outcomes: ${errorMessage(error)}`);
                        });
                    }
                }
                catch (error) {
                    report("ERR_DSH_CONTEXT_ACKNOWLEDGEMENT", `Unable to acknowledge DSH parent outcomes: ${errorMessage(error)}`);
                }
            }));
        }
        catch (error) {
            report("ERR_DSH_CONTEXT_REGISTRATION", `Unable to observe DSH parent turn completion: ${errorMessage(error)}`);
        }
        return cleanup;
    };
    try {
        if (typeof ctx.inject === "function" &&
            typeof ctx.get === "function" &&
            !ctx.get("systemPrompt")) {
            capabilityFiber = ctx.inject(["systemPrompt"], activate);
        }
        else {
            activate(ctx);
        }
    }
    catch (error) {
        report("ERR_DSH_CONTEXT_UNAVAILABLE", `Unable to subscribe to DSH systemPrompt availability: ${errorMessage(error)}`);
    }
    return () => {
        if (disposed)
            return;
        disposed = true;
        clearRequestManifest(ctx);
        activeCleanup?.();
        try {
            const capabilityDisposal = capabilityFiber?.dispose();
            if (capabilityDisposal) {
                void capabilityDisposal.catch((error) => {
                    report("ERR_DSH_CONTEXT_DISPOSAL", `Unable to dispose DSH systemPrompt availability: ${errorMessage(error)}`);
                });
            }
        }
        catch (error) {
            report("ERR_DSH_CONTEXT_DISPOSAL", `Unable to dispose DSH systemPrompt availability: ${errorMessage(error)}`);
        }
    };
}
