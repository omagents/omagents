import type { DshJobBoard } from "./runtime.js";
export declare const DSH_PARALLEL_SECTION_NAME = "omagents:parallel-execution";
export declare const DSH_JOB_BOARD_CONTEXT_NAME = "omagents:job-board-state";
/** Rendered by Core so DSH cannot drift from OpenCode, Codex, or Pi. */
export declare const DSH_PARALLEL_INSTRUCTIONS: string;
export declare const DSH_SUPERPOWERS_TOOL_MAPPING = "**Tool Mapping for DeepSeek Harness (DSH 0.3):**\nWhen Superpowers skills request actions, use these native DSH equivalents:\n- Ask a structured question \u2192 `ask_user_question` when available; otherwise ask one focused question in chat.\n- Create or update todos (including older TodoWrite references) \u2192 `todo_write`.\n- `Subagent (general-purpose):` or any implementer/reviewer/research delegation \u2192 native `subagent` with `description` and a self-contained `prompt`. DSH 0.3 has no `cwd` argument: a child starts in the caller's workspace directory, so name absolute paths inside the prompt. DSH starts it asynchronously and returns its activation; do not add another host's launch arguments.\n- Invoke a skill, including `superpowers:<name>` notation \u2192 native `skill` with the exact unqualified catalog `name`. DSH publishes the session catalog automatically; do not load `using-superpowers` again.\n- Read files \u2192 `read`.\n- Create or overwrite files \u2192 `write`; targeted literal changes \u2192 `edit`; multi-file or separated changes \u2192 `apply_patch`.\n- Run shell commands \u2192 `bash`.\n- Search file contents or paths \u2192 `grep` and `glob`.\n- Fetch a URL \u2192 `web_fetch`; search the web \u2192 `web_search`.\n- MCP calls \u2192 the advertised `mcp__<server>__<raw_tool>` name, such as `mcp__codegraph__codegraph_explore`.\n\nKeep dependent delegations sequential. Start only independent delegations together, and use each child's authoritative result before synthesis.";
/** Small always-on guided routing contract for the DSH controller. */
export declare const DSH_SUPERPOWERS_ROUTING_CONTRACT = "Use only the host's native skill-loading mechanism and its live catalog. Explicit user instructions and explicit native skill invocations take precedence over this guidance, including an explicit user request to skip skills or workflows.\n\nAct directly on clear, bounded tasks when no skill clearly applies. When the live catalog has clear matches, load the minimal set rather than loading skills speculatively. Load capability skills immediately before the action they support. Use process skills only for the current phase, with one primary process workflow per phase; sequential handoffs are allowed when phases change.\n\nRe-evaluate the live catalog after new evidence or scope changes and before claiming completion. After compaction, resume the same workflow or run at its current phase rather than restarting or replacing it.\n\nWhen a capability skill names a tool for the requested file type or operation, prefer that tool over an ad-hoc library script. Explicit user tool choices and documented project pipelines remain valid; otherwise, before falling back, verify that the installed capability cannot perform the operation and state the concrete reason.";
/** Build the DSH-native resident contract and tool mapping. */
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
