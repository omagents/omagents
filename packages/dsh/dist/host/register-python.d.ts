import type { Context } from "@deepseek-ai/cordis";
import { ensureBaseEnvironment } from "@omagents/core";
import { type DshHealth } from "./health.js";
export interface DshPythonEnvironment {
    ensureBaseEnvironment: typeof ensureBaseEnvironment;
}
/** Idempotent, first-use provisioning handle shared by Python-dependent capabilities. */
export interface DshPythonProvisioner {
    ensure(): Promise<void>;
}
declare module "@deepseek-ai/cordis" {
    interface Context {
        /** Internal provisioning seam; production uses Core, tests inject an isolated implementation. */
        omagentsPython?: DshPythonEnvironment;
    }
}
/**
 * Defer Core base provisioning until a Python-dependent skill is first used.
 * Successful provisioning is memoized; failures leave Python health degraded
 * and allow a later request to retry without rejecting the skill lookup.
 */
export declare function provisionDshPython(ctx: Context, health: DshHealth): DshPythonProvisioner;
