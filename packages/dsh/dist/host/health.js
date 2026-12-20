import { sanitizePublicText } from "@omagents/core";
const capabilityUpdaters = new WeakMap();
const HEALTH_RECORD_KEYS = [
    "host",
    "persistence",
    "skills",
    "mcp",
    "python",
    "tracking",
    "tools",
    "commands",
    "context",
];
const MAX_HEALTH_DIAGNOSTICS = 20;
const MAX_HEALTH_MESSAGE_BYTES = 512;
const MAX_HEALTH_CODE_BYTES = 128;
function boundedText(value, maxBytes) {
    // One shared public-text boundary: bounded and free of URLs, credentials,
    // query strings, stacks, and physical paths.
    const redacted = sanitizePublicText(value, { maxBytes });
    const bytes = Buffer.from(redacted, "utf8");
    if (bytes.length <= maxBytes)
        return redacted;
    return bytes
        .subarray(0, maxBytes)
        .toString("utf8")
        .replace(/\uFFFD$/, "");
}
/**
 * Public health is an allowlisted, bounded projection: only ready/degraded and
 * code/message diagnostics survive. Raw messages, paths, stacks, and any extra
 * diagnostic fields are dropped.
 */
export function sanitizeHealthDto(health) {
    const output = {};
    for (const key of HEALTH_RECORD_KEYS) {
        const record = health?.[key];
        const diagnostics = Array.isArray(record?.diagnostics)
            ? record.diagnostics.slice(0, MAX_HEALTH_DIAGNOSTICS).map((diagnostic) => ({
                code: boundedText(diagnostic?.code, MAX_HEALTH_CODE_BYTES),
                message: boundedText(diagnostic?.message, MAX_HEALTH_MESSAGE_BYTES),
            }))
            : [];
        output[key] = {
            status: record?.status === "degraded" || diagnostics.length > 0 ? "degraded" : "ready",
            diagnostics,
        };
    }
    return output;
}
function healthRecord(diagnostics) {
    return {
        status: diagnostics.length === 0 ? "ready" : "degraded",
        diagnostics,
    };
}
export function setDshCapabilityDiagnostics(health, capability, diagnostics) {
    const update = capabilityUpdaters.get(health);
    if (!update)
        throw new TypeError("OmAgents health records must come from createHealthRecords()");
    update(capability, diagnostics);
}
export function appendDshCapabilityDiagnostic(health, capability, diagnostic) {
    setDshCapabilityDiagnostics(health, capability, [...health[capability].diagnostics, diagnostic]);
}
export function createHealthRecords(readPersistenceDiagnostics) {
    const host = { status: "ready", diagnostics: [] };
    const diagnostics = {
        skills: [],
        mcp: [],
        python: [],
        tracking: [],
        tools: [],
        commands: [],
        context: [],
    };
    const health = {
        host,
        get persistence() {
            return healthRecord(readPersistenceDiagnostics());
        },
        get skills() {
            return healthRecord(diagnostics.skills);
        },
        get mcp() {
            return healthRecord(diagnostics.mcp);
        },
        get python() {
            return healthRecord(diagnostics.python);
        },
        get tracking() {
            return healthRecord(diagnostics.tracking);
        },
        get tools() {
            return healthRecord(diagnostics.tools);
        },
        get commands() {
            return healthRecord(diagnostics.commands);
        },
        get context() {
            return healthRecord(diagnostics.context);
        },
    };
    capabilityUpdaters.set(health, (capability, nextDiagnostics) => {
        diagnostics[capability] = Object.freeze([...nextDiagnostics]);
    });
    return health;
}
