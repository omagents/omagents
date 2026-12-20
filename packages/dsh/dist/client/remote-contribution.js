import { z } from "zod";
import { createTypertRemoteInfo } from "@deepseek-ai/dsh-typert-protocol/remote-info";
const scopeSchema = z.object({ parentSessionId: z.string().optional() });
const strictScopeSchema = z.strictObject({ parentSessionId: z.string().optional() });
const artifactRefSchema = z.strictObject({
    schemaVersion: z.literal(1),
    id: z.string(),
    mediaType: z.string(),
    sha256: z.string(),
    sourceBytes: z.number().int().nonnegative().nullable(),
    storedBytes: z.number().int().nonnegative(),
    complete: z.boolean(),
});
const jobErrorSchema = z.strictObject({
    code: z.string().optional(),
    message: z.string().optional(),
});
const jobSchema = z.strictObject({
    schemaVersion: z.literal(1),
    id: z.string(),
    alias: z.string(),
    host: z.string(),
    parentSessionId: z.string(),
    agent: z.string(),
    description: z.string(),
    executionState: z.union([
        z.literal("running"),
        z.literal("cancelling"),
        z.literal("completed"),
        z.literal("failed"),
        z.literal("cancelled"),
        z.literal("interrupted"),
    ]),
    notificationState: z
        .union([z.literal("pending"), z.literal("injected"), z.literal("acknowledged")])
        .optional(),
    launchedAt: z.number(),
    updatedAt: z.number(),
    terminalAt: z.number().optional(),
    cancelRequestedAt: z.number().optional(),
    elapsedSeconds: z.number().int().nonnegative(),
    resultPreview: z.string(),
    resultPreviewTruncated: z.boolean(),
    projectionConflict: z.boolean(),
    artifacts: z.array(artifactRefSchema),
    error: jobErrorSchema.optional(),
});
const healthRecordSchema = z.strictObject({
    status: z.union([z.literal("ready"), z.literal("degraded")]),
    diagnostics: z.array(z.strictObject({ code: z.string(), message: z.string() })),
});
const healthSchema = z.strictObject({
    host: healthRecordSchema,
    persistence: healthRecordSchema,
    tracking: healthRecordSchema,
    skills: healthRecordSchema,
    mcp: healthRecordSchema,
    python: healthRecordSchema,
    tools: healthRecordSchema,
    commands: healthRecordSchema,
    context: healthRecordSchema,
});
const frameSchema = z.strictObject({
    schemaVersion: z.literal(1),
    connectionEpoch: z.number().int().nonnegative(),
    sequence: z.number().int().nonnegative(),
    jobs: z.array(jobSchema),
});
function codec(typeSymbol, schema, jsonSchema) {
    return { mode: "strict", typeSymbol, create: () => schema, jsonSchema };
}
function parameter(name, typeSymbol, schema, strictSchema, jsonSchema) {
    return {
        name,
        source: "json",
        codec: codec(typeSymbol, schema, jsonSchema),
        strictCodec: codec(typeSymbol, strictSchema, jsonSchema),
    };
}
const scopeJson = {
    type: "object",
    properties: { parentSessionId: { type: "string" } },
    additionalProperties: false,
};
const artifactRefJson = {
    type: "object",
    additionalProperties: false,
    required: [
        "schemaVersion",
        "id",
        "mediaType",
        "sha256",
        "sourceBytes",
        "storedBytes",
        "complete",
    ],
    properties: {
        schemaVersion: { const: 1 },
        id: { type: "string" },
        mediaType: { type: "string" },
        sha256: { type: "string" },
        sourceBytes: { type: ["integer", "null"] },
        storedBytes: { type: "integer" },
        complete: { type: "boolean" },
    },
};
const jobJson = {
    type: "object",
    additionalProperties: false,
    required: [
        "schemaVersion",
        "id",
        "alias",
        "host",
        "parentSessionId",
        "agent",
        "description",
        "executionState",
        "launchedAt",
        "updatedAt",
        "elapsedSeconds",
        "resultPreview",
        "resultPreviewTruncated",
        "projectionConflict",
        "artifacts",
    ],
    properties: {
        schemaVersion: { const: 1 },
        id: { type: "string" },
        alias: { type: "string" },
        host: { type: "string" },
        parentSessionId: { type: "string" },
        agent: { type: "string" },
        description: { type: "string" },
        executionState: { type: "string" },
        notificationState: { type: "string" },
        launchedAt: { type: "number" },
        updatedAt: { type: "number" },
        terminalAt: { type: "number" },
        cancelRequestedAt: { type: "number" },
        elapsedSeconds: { type: "integer" },
        resultPreview: { type: "string" },
        resultPreviewTruncated: { type: "boolean" },
        projectionConflict: { type: "boolean" },
        artifacts: { type: "array", items: artifactRefJson },
        error: {
            type: "object",
            additionalProperties: false,
            properties: { code: { type: "string" }, message: { type: "string" } },
        },
    },
};
const healthRecordJson = {
    type: "object",
    additionalProperties: false,
    required: ["status", "diagnostics"],
    properties: {
        status: { enum: ["ready", "degraded"] },
        diagnostics: {
            type: "array",
            items: {
                type: "object",
                additionalProperties: false,
                required: ["code", "message"],
                properties: { code: { type: "string" }, message: { type: "string" } },
            },
        },
    },
};
const healthJson = {
    type: "object",
    additionalProperties: false,
    required: [
        "host",
        "persistence",
        "skills",
        "mcp",
        "python",
        "tracking",
        "tools",
        "commands",
        "context",
    ],
    properties: Object.fromEntries([
        "host",
        "persistence",
        "skills",
        "mcp",
        "python",
        "tracking",
        "tools",
        "commands",
        "context",
    ].map((key) => [key, healthRecordJson])),
};
const frameJson = {
    type: "object",
    additionalProperties: false,
    required: ["schemaVersion", "connectionEpoch", "sequence", "jobs"],
    properties: {
        schemaVersion: { const: 1 },
        connectionEpoch: { type: "integer" },
        sequence: { type: "integer" },
        jobs: { type: "array", items: jobJson },
    },
};
const listJobs = {
    service: "omagentsRemote",
    invocation: { kind: "direct" },
    parameters: [parameter("scope", "JobScope", scopeSchema, strictScopeSchema, scopeJson)],
    result: codec("JobDto[]", z.array(jobSchema), { type: "array", items: jobJson }),
};
const cancelJob = {
    service: "omagentsRemote",
    invocation: { kind: "direct" },
    parameters: [parameter("jobId", "string", z.string(), z.string(), { type: "string" })],
    result: codec("JobDto", jobSchema, jobJson),
};
const getHealth = {
    service: "omagentsRemote",
    invocation: { kind: "direct" },
    parameters: [],
    result: codec("HealthDto", healthSchema, healthJson),
};
const watchJobs = {
    service: "omagentsRemote",
    invocation: { kind: "direct" },
    mode: "stream",
    parameters: [parameter("scope", "JobScope", scopeSchema, strictScopeSchema, scopeJson)],
    cancellation: { parameter: "signal" },
    result: codec("JobWatchFrame", frameSchema, frameJson),
};
/** Host-for-Client Remote metadata mounted by the browser Client. */
export const TYPERT_REMOTE = createTypertRemoteInfo({
    package: "@omagents/omagents-dsh",
    methods: {
        "omagents/listJobs": listJobs,
        "omagents/cancelJob": cancelJob,
        "omagents/getHealth": getHealth,
        "omagents/watchJobs": watchJobs,
    },
}, z);
