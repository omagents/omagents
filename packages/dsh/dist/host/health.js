import { normalizeHealthRecord, normalizeHealthRecords } from "@omagents/core";
const coreHealthRecord = normalizeHealthRecord;
const coreHealthRecords = normalizeHealthRecords;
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
const REMEDIATION = {
    host: "Reload the OmAgents Host through DSH's explicit Loader flow, then inspect native health again.",
    persistence: "Stop the other writer or repair profile storage during an approved maintenance window, then restart DSH; confirm with /ps or omagents-dsh-doctor.",
    skills: "Reinstall OmAgents through the explicit DSH installer, reload the skill providers, and retry native skill discovery.",
    mcp: "Correct the DSH MCP configuration, reload MCP registration, and confirm with omagents-dsh-doctor.",
    python: "Install Python 3.11+ and retry the Python-dependent skill; confirm the base with omagents-dsh-doctor.",
    tracking: "Reload native subagent tracking and inspect parallel_status before relying on child outcomes.",
    tools: "Reload DSH's native tool registry and verify parallel_status and cancellation registration.",
    commands: "Reload DSH's native command registry and verify /ps directly.",
    context: "Reload native systemPrompt registration and start a fresh DSH session before relying on Board context.",
};
function remediationFor(capability) {
    return REMEDIATION[capability];
}
/** Public health is an allowlisted, bounded projection of the shared Core model. */
export function sanitizeHealthDto(health, { secrets } = {}) {
    const records = Object.fromEntries(HEALTH_RECORD_KEYS.map((key) => [key, health?.[key]]));
    return coreHealthRecords(records, {
        secrets: secrets === undefined ? undefined : [...secrets],
        remediation: (capability) => REMEDIATION[capability] ?? REMEDIATION.host,
    });
}
function healthRecord(capability, diagnostics) {
    const projected = coreHealthRecord({
        status: diagnostics.length === 0 ? "ready" : "degraded",
        diagnostics,
    }, { capability, remediation: remediationFor(capability) });
    for (const diagnostic of projected.diagnostics) {
        Object.defineProperty(diagnostic, "message", {
            value: diagnostic.reason,
            enumerable: false,
        });
    }
    return projected;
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
    const host = healthRecord("host", []);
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
            return healthRecord("persistence", readPersistenceDiagnostics());
        },
        get skills() {
            return healthRecord("skills", diagnostics.skills);
        },
        get mcp() {
            return healthRecord("mcp", diagnostics.mcp);
        },
        get python() {
            return healthRecord("python", diagnostics.python);
        },
        get tracking() {
            return healthRecord("tracking", diagnostics.tracking);
        },
        get tools() {
            return healthRecord("tools", diagnostics.tools);
        },
        get commands() {
            return healthRecord("commands", diagnostics.commands);
        },
        get context() {
            return healthRecord("context", diagnostics.context);
        },
    };
    capabilityUpdaters.set(health, (capability, nextDiagnostics) => {
        diagnostics[capability] = Object.freeze([...nextDiagnostics]);
    });
    return health;
}
