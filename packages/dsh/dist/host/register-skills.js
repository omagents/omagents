import { AGENT_VENV, listSkillDefinitions, renderSkillForHost } from "@omagents/core";
import { appendDshCapabilityDiagnostic, setDshCapabilityDiagnostics, } from "./health.js";
const SKILL_NAMES = ["omagents", "superpowers"];
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// Match the rank DSH assigns to runtime skills so existing duplicate-name
// precedence is unchanged now that OmAgents contributes providers.
const DSH_SKILL_RANK = 250;
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function throwIfAborted(signal) {
    if (signal?.aborted !== true)
        return;
    if (signal.reason instanceof Error)
        throw signal.reason;
    throw new Error(signal.reason === undefined ? "The skill lookup was aborted" : String(signal.reason));
}
function isCoreSkillDefinition(value, source) {
    if (value === null || typeof value !== "object")
        return false;
    const definition = value;
    return (typeof definition.id === "string" &&
        typeof definition.name === "string" &&
        typeof definition.source === "string" &&
        definition.source === source &&
        typeof definition.directory === "string" &&
        typeof definition.path === "string");
}
function hasCandidateMetadata(definition) {
    return (SKILL_NAME.test(definition.name) &&
        typeof definition.description === "string" &&
        definition.description.length > 0);
}
/** Register Core's complete DSH catalog lazily when the native registry is available. */
export function registerDshSkills(ctx, health, settings = {}) {
    setDshCapabilityDiagnostics(health, "skills", []);
    const disposers = [];
    let capabilityFiber;
    let active = false;
    let disposed = false;
    const cleanup = () => {
        if (!active && disposers.length === 0)
            return;
        active = false;
        for (const dispose of disposers.splice(0).reverse()) {
            try {
                dispose();
            }
            catch (error) {
                appendDshCapabilityDiagnostic(health, "skills", {
                    code: "ERR_DSH_SKILL_DISPOSAL",
                    message: `Unable to unregister a DSH skill provider: ${errorMessage(error)}`,
                });
            }
        }
    };
    const activate = (inner) => {
        if (disposed || active)
            return cleanup;
        active = true;
        setDshCapabilityDiagnostics(health, "skills", []);
        const reported = new Set();
        const report = (code, message) => {
            const key = `${code}\u0000${message}`;
            if (reported.has(key))
                return;
            reported.add(key);
            appendDshCapabilityDiagnostic(health, "skills", { code, message });
        };
        const createProvider = (name, control) => ({
            name,
            async list(options) {
                if (control.signal.aborted)
                    return { candidates: [], complete: false };
                throwIfAborted(options.signal);
                let complete = true;
                let definitions;
                try {
                    definitions = listSkillDefinitions({
                        host: "dsh",
                        onError(error, entryName) {
                            complete = false;
                            report("ERR_DSH_SKILL_DISCOVERY", `Unable to discover skill "${entryName}": ${errorMessage(error)}`);
                        },
                    });
                }
                catch (error) {
                    report("ERR_DSH_SKILLS_UNAVAILABLE", `Unable to discover DSH skills: ${errorMessage(error)}`);
                    return { candidates: [], complete: false };
                }
                throwIfAborted(options.signal);
                if (control.signal.aborted)
                    return { candidates: [], complete: false };
                const candidates = [];
                for (const definition of definitions) {
                    if (definition.source !== name)
                        continue;
                    if (!hasCandidateMetadata(definition)) {
                        complete = false;
                        report("ERR_DSH_SKILL_REGISTRATION", `Unable to register skill "${definition.name}": missing valid name or description`);
                        continue;
                    }
                    candidates.push({
                        name: definition.name,
                        description: definition.description ?? "",
                        path: definition.path,
                        source: name,
                        provider: name,
                        rank: DSH_SKILL_RANK,
                        invocation: { modelInvocable: true, userInvocable: true },
                        resourceBase: { kind: "directory", path: definition.directory },
                        locator: definition,
                    });
                }
                return { candidates, complete };
            },
            async get(candidate, options) {
                if (control.signal.aborted)
                    return undefined;
                throwIfAborted(options.signal);
                if (!isCoreSkillDefinition(candidate.locator, name))
                    return undefined;
                const definition = candidate.locator;
                let rendered;
                try {
                    rendered = renderSkillForHost(definition, "dsh");
                }
                catch (error) {
                    if (control.signal.aborted)
                        return undefined;
                    if (options.signal?.aborted === true)
                        throwIfAborted(options.signal);
                    report("ERR_DSH_SKILL_RENDER", `Unable to render skill "${definition.name}": ${errorMessage(error)}`);
                    return undefined;
                }
                if (control.signal.aborted)
                    return undefined;
                throwIfAborted(options.signal);
                if (settings.ensurePython && rendered.body.includes(AGENT_VENV)) {
                    try {
                        await settings.ensurePython();
                    }
                    catch {
                        // Provisioning diagnostics belong to the independent Python health record.
                    }
                    if (control.signal.aborted)
                        return undefined;
                    throwIfAborted(options.signal);
                }
                return {
                    name: rendered.name,
                    description: rendered.description ?? "",
                    path: rendered.path,
                    source: name,
                    provider: name,
                    content: rendered.body,
                    invocation: { modelInvocable: true, userInvocable: true },
                    resourceBase: { kind: "directory", path: definition.directory },
                };
            },
        });
        try {
            const registry = typeof inner.get === "function" ? inner.get("skills") : inner.skills;
            if (!registry)
                throw new Error("The DSH skill registry is unavailable");
            for (const name of SKILL_NAMES) {
                try {
                    disposers.push(registry.registerProvider((control) => createProvider(name, control)));
                }
                catch (error) {
                    report("ERR_DSH_SKILL_REGISTRATION", `Unable to register the "${name}" DSH skill provider: ${errorMessage(error)}`);
                }
            }
        }
        catch (error) {
            report("ERR_DSH_SKILLS_UNAVAILABLE", `Unable to discover DSH skills: ${errorMessage(error)}`);
        }
        return cleanup;
    };
    try {
        if (typeof ctx.inject === "function" && typeof ctx.get === "function" && !ctx.get("skills")) {
            capabilityFiber = ctx.inject(["skills"], activate);
        }
        else {
            activate(ctx);
        }
    }
    catch (error) {
        appendDshCapabilityDiagnostic(health, "skills", {
            code: "ERR_DSH_SKILLS_UNAVAILABLE",
            message: `Unable to subscribe to DSH skill availability: ${errorMessage(error)}`,
        });
    }
    return () => {
        if (disposed)
            return;
        disposed = true;
        const capabilityDisposal = capabilityFiber?.dispose();
        if (capabilityDisposal) {
            void capabilityDisposal.catch((error) => {
                appendDshCapabilityDiagnostic(health, "skills", {
                    code: "ERR_DSH_SKILL_DISPOSAL",
                    message: `Unable to dispose DSH skill availability: ${errorMessage(error)}`,
                });
            });
        }
        cleanup();
    };
}
