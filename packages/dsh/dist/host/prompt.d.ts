import type { DshJobBoard } from "./runtime.js";
export declare const DSH_PARALLEL_SECTION_NAME = "omagents:parallel-execution";
export declare const DSH_JOB_BOARD_CONTEXT_NAME = "omagents:job-board-state";
export declare const DSH_PARALLEL_INSTRUCTIONS = "<Parallel_Execution>\nYou can coordinate independent work with native DSH subagents and the shared Job Board.\n\n## When to parallelize\n- Research multiple independent questions.\n- Explore separate parts of a codebase.\n- Implement independent changes whose write scopes do not conflict.\n\n## How to parallelize\n1. Decompose the request into self-contained subtasks.\n2. Start native DSH `subagent` delegations concurrently and continue useful work while they run.\n3. Do not poll running jobs. Native lifecycle delivery reports completion; use `parallel_status` only when you need a read-only status snapshot.\n4. Acknowledge pending outcomes shown by the Job Board before your final response, then synthesize the results.\n5. For dependent work, use the first job's outcome as input to the next delegation.\n\nFor trivial work or tiny mechanical edits, act directly instead of delegating.\n</Parallel_Execution>";
export declare const DSH_SUPERPOWERS_TOOL_MAPPING = "**Tool Mapping for DeepSeek Harness (DSH 0.3):**\nWhen Superpowers skills request actions, use these native DSH equivalents:\n- Ask a structured question \u2192 `ask_user_question` when available; otherwise ask one focused question in chat.\n- Create or update todos (including older TodoWrite references) \u2192 `todo_write`.\n- `Subagent (general-purpose):` or any implementer/reviewer/research delegation \u2192 native `subagent` with `description` and a self-contained `prompt`. DSH 0.3 has no `cwd` argument: a child starts in the caller's workspace directory, so name absolute paths inside the prompt. DSH starts it asynchronously and returns its activation; do not add another host's launch arguments.\n- Invoke a skill, including `superpowers:<name>` notation \u2192 native `skill` with the exact unqualified catalog `name`. DSH publishes the session catalog automatically; do not load `using-superpowers` again.\n- Read files \u2192 `read`.\n- Create or overwrite files \u2192 `write`; targeted literal changes \u2192 `edit`; multi-file or separated changes \u2192 `apply_patch`.\n- Run shell commands \u2192 `bash`.\n- Search file contents or paths \u2192 `grep` and `glob`.\n- Fetch a URL \u2192 `web_fetch`; search the web \u2192 `web_search`.\n- MCP calls \u2192 the advertised `mcp__<server>__<raw_tool>` name, such as `mcp__codegraph__codegraph_explore`.\n\nKeep dependent delegations sequential. Start only independent delegations together, and use each child's authoritative result before synthesis.";
/** Build the DSH-native Superpowers controller bootstrap from Core's selected skill. */
export declare function buildDshSuperpowersBootstrap(): string;
/** Keep controller workflows out of delegated children while retaining their native skills. */
export declare function buildDshTopLevelInstructions(isSubagent?: boolean): string;
export declare const DSH_STATE_PRESERVATION_NOTE: string;
/** Build a fresh required runtime snapshot; no compactable message history is consulted. */
export declare function buildDshStatePreservationContext(board: DshJobBoard, parentSessionId?: string): string;
/**
 * Match currently-pending recovered outcomes whose complete blocks are present in a
 * committed runtime snapshot section. A block is its exact Core `job.id` row plus its
 * `Objective` and applicable `Result`/`Error` detail lines; a row-only match never counts.
 * Matching is parent-scoped and requires the OmAgents Board sentinel so arbitrary user text
 * or another producer's section cannot advance notification state.
 */
export declare function matchCommittedOutcomeIds(board: DshJobBoard, parentSessionId: string, sectionText: string): string[];
