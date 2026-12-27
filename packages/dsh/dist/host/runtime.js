import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { JobBoard, platformPath, resolveHostCapabilities } from "@omagents/core";
import { createHealthRecords } from "./health.js";
const path = platformPath(process.platform);
/**
 * Read the installed DSH version from its package manifest only. A missing
 * manifest leaves the version unproven, and an unproven version keeps every
 * version-gated capability `unknown` instead of asserting a static claim.
 */
function resolveDshHostVersion() {
    const explicit = process.env.OMAGENTS_DSH_HOST_VERSION;
    if (typeof explicit === "string" && explicit.trim().length > 0)
        return explicit.trim();
    try {
        const manifestPath = createRequire(import.meta.url).resolve("@deepseek-ai/dsh/package.json");
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        return typeof manifest.version === "string" && manifest.version.length > 0
            ? manifest.version
            : undefined;
    }
    catch {
        return undefined;
    }
}
function resolveActiveProfileDirectory(ctx) {
    if (!ctx.baseUrl) {
        throw new Error("OmAgents requires the DSH Loader baseUrl to resolve the active profile");
    }
    const baseUrl = new URL(ctx.baseUrl);
    if (baseUrl.protocol !== "file:") {
        throw new Error(`OmAgents requires a file: DSH Loader baseUrl, received ${ctx.baseUrl}`);
    }
    const basePath = fileURLToPath(baseUrl);
    const configDirectory = path.resolve(baseUrl.pathname.endsWith("/") ? basePath : path.dirname(basePath));
    const profilesDirectory = path.resolve(resolveDshHome(), "profiles");
    const profileName = path.relative(profilesDirectory, configDirectory);
    if (!profileName ||
        profileName === "." ||
        profileName === ".." ||
        profileName === "node_modules" ||
        profileName.includes(path.sep) ||
        path.isAbsolute(profileName)) {
        throw new Error(`OmAgents cannot resolve an active DSH profile from Loader baseUrl ${ctx.baseUrl}`);
    }
    return path.join(profilesDirectory, profileName);
}
/** Create one isolated in-memory Board for this DSH Host runtime. */
export async function createDshRuntime(ctx) {
    const profileDirectory = resolveActiveProfileDirectory(ctx);
    // Keep the established opaque profile identity without opening any Board
    // Service path, snapshot, lock, or artifact directory.
    const profileId = createHash("sha256").update(profileDirectory).digest("hex");
    const board = new JobBoard({ profileId });
    const health = createHealthRecords(() => board.diagnostics);
    function readCapabilities() {
        const subagents = ctx.get?.("subagents");
        return resolveHostCapabilities({
            host: "dsh",
            hostVersion: resolveDshHostVersion(),
            evidence: {
                ownership: "owned",
                board: { status: "inline", writable: false, artifacts: false },
                hooks: {
                    "subagents.interrupt": typeof subagents?.interrupt === "function",
                    "subagents.send-message": typeof subagents?.sendMessage === "function",
                },
            },
        });
    }
    let disposal;
    return {
        board,
        health,
        profileId,
        durable: false,
        boardCustody: "process-local",
        get capabilities() {
            return readCapabilities();
        },
        dispose() {
            disposal ??= board.close();
            return disposal;
        },
    };
}
