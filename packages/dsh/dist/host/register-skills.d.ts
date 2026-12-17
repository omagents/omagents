import type { Context } from "@deepseek-ai/cordis";
import { type DshHealth } from "./health.js";
export interface DshSkillOptions {
    /** Provision the Python base before returning a skill whose body references it. */
    ensurePython?: () => Promise<void>;
}
/** Register Core's complete DSH catalog lazily when the native registry is available. */
export declare function registerDshSkills(ctx: Context, health: DshHealth, settings?: DshSkillOptions): () => void;
