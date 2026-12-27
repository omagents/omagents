import { defineTool } from "@deepseek-ai/dsh-tools";
import { buildScopedJobStatus, createInvocationContext, sanitizePublicText, unsupportedResearchNativeEntry, view, } from "@omagents/core";
// Core is plain JavaScript; keep the call boundary structurally typed here.
const makeInvocation = createInvocationContext;
const buildStatus = buildScopedJobStatus;
const projectJob = view;
const sanitizeText = sanitizePublicText;
const unsupportedResearchEntry = unsupportedResearchNativeEntry;
import { appendDshCapabilityDiagnostic, sanitizeHealthDto, setDshCapabilityDiagnostics, } from "./health.js";
/** Project one record through the shared Core view, or report it invisible. */
function projectOrUndefined(project, job, invocation, board) {
    try {
        return project(job, invocation, { now: board.now() });
    }
    catch {
        return undefined;
    }
}
/** Sanitized host-exception text; raw URIs, paths, and credentials never leave. */
function errorMessage(error) {
    const raw = error instanceof Error ? error.message : String(error);
    return sanitizeText(raw);
}
function cancellationResult(job, message) {
    return {
        found: job !== undefined,
        ...(job === undefined ? {} : { job: job }),
        message,
    };
}
/**
 * Derive an invocation from the real tool call. A model-supplied session_id is
 * never authority: a model-driven call uses its own Agent session, while only a
 * host-local dispatch without an Agent gets the explicit management capability.
 */
function invocationFor(board, exec, sessionId) {
    const agent = exec?.agent;
    const profileId = board.profileId ?? "default";
    if (!agent?.id) {
        return makeInvocation({
            principal: {
                host: "dsh",
                profileId,
                sessionId: sessionId ?? "host",
                kind: "local",
            },
            scope: {
                host: "dsh",
                profileId,
                parentSessionId: sessionId ?? "host",
            },
            manageAll: true,
        });
    }
    const header = agent.session?.header;
    const isSubagent = header?.origin === "subagent";
    const parentSessionId = isSubagent && typeof header?.parentSession === "string" && header.parentSession
        ? header.parentSession
        : agent.id;
    return makeInvocation({
        principal: {
            host: "dsh",
            profileId,
            sessionId: agent.id,
            kind: isSubagent ? "subagent" : "local",
        },
        scope: { host: "dsh", profileId, parentSessionId },
    });
}
/** Register canonical status and idempotent native-subagent cancellation tools. */
export function registerDshTools(ctx, board, tracker, health, artifacts) {
    if (health)
        setDshCapabilityDiagnostics(health, "tools", []);
    const disposers = [];
    let capabilityFiber;
    let activeCleanup;
    let disposed = false;
    const report = (code, message) => {
        if (health)
            appendDshCapabilityDiagnostic(health, "tools", { code, message });
    };
    const cleanup = () => {
        if (activeCleanup === cleanup)
            activeCleanup = undefined;
        for (const dispose of disposers.splice(0).reverse()) {
            try {
                dispose();
            }
            catch (error) {
                report("ERR_DSH_TOOL_DISPOSAL", `Unable to unregister a DSH tool: ${errorMessage(error)}`);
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
            setDshCapabilityDiagnostics(health, "tools", []);
        try {
            const registry = typeof inner.get === "function" ? inner.get("tools") : inner.tools;
            if (typeof registry?.register !== "function") {
                throw new Error("The DSH tool registry is unavailable");
            }
            const definition = defineTool({
                name: "parallel_status",
                description: "Read the shared Job Board without changing jobs or notification state. A model-driven call always returns only the calling session's jobs; session_id selects one parent session only for a host-local dispatch. Returns canonical JSON counts, states, elapsed time, and outcome summaries.",
                parameters: {
                    session_id: {
                        type: "string",
                        description: "Optional parent session ID, honored only by a host-local dispatch. A model-driven call stays scoped to its own session.",
                    },
                },
                output: {
                    schema: {
                        type: "object",
                        additionalProperties: false,
                        properties: {
                            schemaVersion: { type: "integer", required: true },
                            scopeProjectionHash: { type: "string", required: true },
                            total: { type: "integer", required: true },
                            running: { type: "integer", required: true },
                            cancelling: { type: "integer", required: true },
                            completed: { type: "integer", required: true },
                            failed: { type: "integer", required: true },
                            cancelled: { type: "integer", required: true },
                            interrupted: { type: "integer", required: true },
                            pendingOutcomes: { type: "integer", required: true },
                            message: { type: "string" },
                            health: { type: "json", required: true },
                            tasks: {
                                type: "array",
                                required: true,
                                items: {
                                    type: "object",
                                    additionalProperties: false,
                                    properties: {
                                        schemaVersion: { type: "integer", required: true },
                                        id: { type: "string", required: true },
                                        alias: { type: "string", required: true },
                                        host: { type: "string", required: true },
                                        parentSessionId: { type: "string", required: true },
                                        agent: { type: "string", required: true },
                                        description: { type: "string", required: true },
                                        executionState: {
                                            type: "string",
                                            required: true,
                                            enum: [
                                                "running",
                                                "cancelling",
                                                "completed",
                                                "failed",
                                                "cancelled",
                                                "interrupted",
                                            ],
                                        },
                                        notificationState: {
                                            type: "string",
                                            enum: ["pending", "injected", "acknowledged"],
                                        },
                                        launchedAt: { type: "integer", required: true },
                                        updatedAt: { type: "integer", required: true },
                                        terminalAt: { type: "integer" },
                                        cancelRequestedAt: { type: "integer" },
                                        elapsedSeconds: { type: "integer", required: true },
                                        resultPreview: { type: "string", required: true },
                                        resultPreviewTruncated: { type: "boolean", required: true },
                                        projectionConflict: { type: "boolean", required: true },
                                        artifacts: {
                                            type: "array",
                                            required: true,
                                            items: {
                                                type: "object",
                                                additionalProperties: false,
                                                properties: {
                                                    schemaVersion: { type: "integer", required: true },
                                                    id: { type: "string", required: true },
                                                    mediaType: { type: "string", required: true },
                                                    sha256: { type: "string", required: true },
                                                    sourceBytes: { oneOf: [{ type: "integer" }, { type: "null" }] },
                                                    storedBytes: { type: "integer", required: true },
                                                    complete: { type: "boolean", required: true },
                                                },
                                            },
                                        },
                                        error: {
                                            type: "object",
                                            additionalProperties: false,
                                            properties: {
                                                code: { type: "string" },
                                                message: { type: "string" },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                    render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
                },
                isConcurrencySafe: () => true,
                async execute(args, exec) {
                    const modelDriven = Boolean(exec?.agent);
                    // A host-local dispatch may select a session; a model-driven call is
                    // already scoped by its own Agent invocation.
                    return {
                        ...buildStatus(board, invocationFor(board, exec, args.session_id), modelDriven ? {} : { parentSessionId: args.session_id }),
                        health: health ? sanitizeHealthDto(health) : {},
                    };
                },
            });
            disposers.push(registry.register(definition));
            const readDefinition = defineTool({
                name: "read_artifact",
                description: "Read one authorized result artifact by opaque ID. Every call re-checks the job scope, offsets are byte-based, and a single read returns at most 65536 bytes. Unknown and invisible artifacts share one not-found error.",
                parameters: {
                    artifactId: { type: "string", required: true, description: "Opaque ArtifactRef id." },
                    offsetBytes: {
                        type: "integer",
                        description: "Non-negative byte offset. Defaults to 0.",
                    },
                    maxBytes: {
                        type: "integer",
                        description: "Maximum bytes to read (1-65536). Defaults to 65536.",
                    },
                },
                output: {
                    schema: {
                        type: "object",
                        additionalProperties: false,
                        properties: {
                            offsetBytes: { type: "integer", required: true },
                            nextOffsetBytes: { type: "integer", required: true },
                            eof: { type: "boolean", required: true },
                            complete: { type: "boolean", required: true },
                            mediaType: { type: "string", required: true },
                            text: { type: "string", required: true },
                        },
                    },
                    render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
                },
                async execute(args, exec) {
                    const invocation = invocationFor(board, exec);
                    if (!artifacts) {
                        throw new Error("No authorized artifact exists for the supplied identity");
                    }
                    try {
                        const read = await artifacts.readArtifact({
                            artifactId: args.artifactId,
                            offsetBytes: args.offsetBytes ?? 0,
                            maxBytes: args.maxBytes ?? 65536,
                        }, invocation);
                        return {
                            offsetBytes: read.offsetBytes,
                            nextOffsetBytes: read.nextOffsetBytes,
                            eof: read.eof,
                            complete: read.complete,
                            mediaType: read.artifact.mediaType,
                            text: read.bytes.toString("utf8"),
                        };
                    }
                    catch (error) {
                        // Unknown, unauthorized, and unavailable reads share one bounded
                        // not-found message.
                        throw new Error("No authorized artifact exists for the supplied identity");
                    }
                },
            });
            disposers.push(registry.register(readDefinition));
            const cancellation = defineTool({
                name: "cancel_task",
                description: "Request cancellation of a running native DSH subagent by Job Board ID or alias. Acceptance changes the job to cancelling; only the native subagent settlement marks it cancelled. Local interruption stops the current turn while descendants continue; external one-shot runs terminate without resume. Repeated, unknown, and terminal requests are idempotent.",
                parameters: {
                    task_id: {
                        type: "string",
                        required: true,
                        description: "The Job Board task ID or alias to cancel.",
                    },
                },
                output: {
                    schema: {
                        type: "object",
                        additionalProperties: false,
                        properties: {
                            found: { type: "boolean", required: true },
                            job: { type: "json" },
                            message: { type: "string", required: true },
                        },
                    },
                    render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
                },
                async execute(args, exec) {
                    const invocation = invocationFor(board, exec);
                    const candidate = board.get(args.task_id);
                    if (!candidate) {
                        return cancellationResult(undefined, `No background task found with ID or alias '${args.task_id}'.`);
                    }
                    let job;
                    try {
                        job = projectJob(candidate, invocation, { now: board.now() });
                    }
                    catch {
                        // An invisible job is reported exactly like an unknown one.
                        return cancellationResult(undefined, `No background task found with ID or alias '${args.task_id}'.`);
                    }
                    if (candidate.executionState !== "running") {
                        return cancellationResult(job, `Task '${job.alias}' is already in state: ${job.executionState}.`);
                    }
                    if (!tracker) {
                        return cancellationResult(job, `Error cancelling task '${job.alias}': DSH subagent tracking is unavailable.`);
                    }
                    try {
                        await tracker.cancel(candidate);
                        // Re-authorize after the awaited native side effect. A missing or
                        // no-longer-authorized record shares the one not-found outcome; the
                        // pre-side-effect DTO is never returned as a fallback.
                        const current = board.get(candidate.id);
                        const projected = current
                            ? projectOrUndefined(projectJob, current, invocation, board)
                            : undefined;
                        if (projected === undefined) {
                            return cancellationResult(undefined, `No background task found with ID or alias '${args.task_id}'.`);
                        }
                        return cancellationResult(projected, projected.executionState === "cancelling"
                            ? `Cancellation requested for task '${projected.alias}'.`
                            : `Task '${projected.alias}' is now in state: ${projected.executionState}.`);
                    }
                    catch (error) {
                        return cancellationResult(job, `Error cancelling task '${job.alias}': ${errorMessage(error)}`);
                    }
                },
            });
            disposers.push(registry.register(cancellation));
            const researchDispatch = defineTool({
                name: "research_dispatch",
                description: "Trusted Deep Research dispatch. DSH starts native subagents only through the model-invoked tools surface, so this host cannot provide the durable pre-start lease barrier and reports an explicit unsupported capability instead of starting work.",
                parameters: {
                    run_id: { type: "string", required: true, description: "Research run identity." },
                    dispatch_id: {
                        type: "string",
                        required: true,
                        description: "Research dispatch identity.",
                    },
                },
                output: {
                    schema: {
                        type: "object",
                        additionalProperties: false,
                        properties: {
                            status: { type: "string", required: true },
                            host: { type: "string", required: true },
                            code: { type: "string", required: true },
                            reason: { type: "string", required: true },
                        },
                    },
                    render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
                },
                async execute() {
                    const entry = unsupportedResearchEntry({
                        host: "dsh",
                        reason: "DSH native subagents are started by the model tools surface; a durable pre-start research lease barrier is unavailable",
                    });
                    return {
                        status: entry.status,
                        host: entry.host,
                        code: entry.code,
                        reason: entry.reason,
                    };
                },
            });
            disposers.push(registry.register(researchDispatch));
        }
        catch (error) {
            report("ERR_DSH_TOOL_REGISTRATION", `Unable to register DSH status/cancellation tools: ${errorMessage(error)}`);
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
        report("ERR_DSH_TOOLS_UNAVAILABLE", `Unable to subscribe to DSH tool availability: ${errorMessage(error)}`);
    }
    return () => {
        if (disposed)
            return;
        disposed = true;
        activeCleanup?.();
        try {
            const capabilityDisposal = capabilityFiber?.dispose();
            if (capabilityDisposal) {
                void capabilityDisposal.catch((error) => {
                    report("ERR_DSH_TOOL_DISPOSAL", `Unable to dispose DSH tool availability: ${errorMessage(error)}`);
                });
            }
        }
        catch (error) {
            report("ERR_DSH_TOOL_DISPOSAL", `Unable to dispose DSH tool availability: ${errorMessage(error)}`);
        }
    };
}
