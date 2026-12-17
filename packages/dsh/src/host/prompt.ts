import path from "node:path"

import {
  AGENT_VENV,
  buildJobBoardContext,
  getCorePaths,
  getVenvPython,
  JOB_BOARD_ACK,
  JOB_BOARD_PENDING_HEADING,
  JOB_BOARD_SENTINEL,
} from "@omagents/core"

import type { DshJobBoard } from "./runtime.js"

export const DSH_PARALLEL_SECTION_NAME = "omagents:parallel-execution"
export const DSH_JOB_BOARD_CONTEXT_NAME = "omagents:job-board-state"

export const DSH_PARALLEL_INSTRUCTIONS = `<Parallel_Execution>
You can coordinate independent work with native DSH subagents and the shared Job Board.

## When to parallelize
- Research multiple independent questions.
- Explore separate parts of a codebase.
- Implement independent changes whose write scopes do not conflict.

## How to parallelize
1. Decompose the request into self-contained subtasks.
2. Start native DSH \`subagent\` delegations concurrently and continue useful work while they run.
3. Do not poll running jobs. Native lifecycle delivery reports completion; use \`parallel_status\` only when you need a read-only status snapshot.
4. Acknowledge pending outcomes shown by the Job Board before your final response, then synthesize the results.
5. For dependent work, use the first job's outcome as input to the next delegation.

For trivial work or tiny mechanical edits, act directly instead of delegating.
</Parallel_Execution>`

export const DSH_SUPERPOWERS_TOOL_MAPPING = `**Tool Mapping for DeepSeek Harness (DSH 0.3):**
When Superpowers skills request actions, use these native DSH equivalents:
- Ask a structured question → \`ask_user_question\` when available; otherwise ask one focused question in chat.
- Create or update todos (including older TodoWrite references) → \`todo_write\`.
- \`Subagent (general-purpose):\` or any implementer/reviewer/research delegation → native \`subagent\` with \`description\` and a self-contained \`prompt\`. DSH 0.3 has no \`cwd\` argument: a child starts in the caller's workspace directory, so name absolute paths inside the prompt. DSH starts it asynchronously and returns its activation; do not add another host's launch arguments.
- Invoke a skill, including \`superpowers:<name>\` notation → native \`skill\` with the exact unqualified catalog \`name\`. DSH publishes the session catalog automatically; do not load \`using-superpowers\` again.
- Read files → \`read\`.
- Create or overwrite files → \`write\`; targeted literal changes → \`edit\`; multi-file or separated changes → \`apply_patch\`.
- Run shell commands → \`bash\`.
- Search file contents or paths → \`grep\` and \`glob\`.
- Fetch a URL → \`web_fetch\`; search the web → \`web_search\`.
- MCP calls → the advertised \`mcp__<server>__<raw_tool>\` name, such as \`mcp__codegraph__codegraph_explore\`.

Keep dependent delegations sequential. Start only independent delegations together, and use each child's authoritative result before synthesis.`

/**
 * Small always-on contract for the DSH controller. The full `using-superpowers`
 * body stays in the native catalog so it is paid for only when a model asks for it.
 */
export const DSH_SUPERPOWERS_ROUTING_CONTRACT = `<EXTREMELY_IMPORTANT>
You have superpowers.

The using-superpowers controller contract is resident here. Do NOT load "using-superpowers" through the skill tool; load the specific skill that applies instead.

## The Rule
Invoke relevant or requested skills BEFORE any response or action, including clarifying questions, exploring the codebase, or checking files. If a skill turns out not to apply, continue normally. If a skill might apply, invoke it; do not rationalize skipping it.

- "Let's build X" → invoke brainstorming first.
- "Fix this bug" → invoke systematic-debugging first.
- Process skills choose the approach; implementation skills carry it out.
- Announce "Using [skill] to [purpose]" and follow the selected skill exactly. If it has a checklist, create a todo per item.
- Skills evolve; invoke the current version instead of relying on memory.

User instructions (CLAUDE.md, AGENTS.md, direct requests) take precedence over skills, which override default behavior.
</EXTREMELY_IMPORTANT>`

/** Build the DSH-native resident contract and tool mapping. */
export function buildDshSuperpowersBootstrap(): string {
  return `${DSH_SUPERPOWERS_ROUTING_CONTRACT}\n\n${DSH_SUPERPOWERS_TOOL_MAPPING}`
}

/** Keep controller workflows out of delegated children while retaining their native skills. */
export function buildDshTopLevelInstructions(isSubagent = false): string {
  const bootstrap = isSubagent ? "" : buildDshSuperpowersBootstrap()
  return bootstrap ? `${bootstrap}\n\n${DSH_PARALLEL_INSTRUCTIONS}` : DSH_PARALLEL_INSTRUCTIONS
}

const DSH_LOOP_ENGINE = path.join(getCorePaths().skillsDir, "_shared", "scripts", "loop_engine.py")
const DSH_BASE_PYTHON = getVenvPython(AGENT_VENV)

export const DSH_STATE_PRESERVATION_NOTE = `## OmAgents State Preservation
This operational context is regenerated from durable state for model requests, including after compaction; compacted conversation history is not its only copy.
If you were processing a loop_engine task queue, run:
  ${DSH_BASE_PYTHON} ${DSH_LOOP_ENGINE} status <skill>
  ${DSH_BASE_PYTHON} ${DSH_LOOP_ENGINE} next <skill>
to resume where you left off.
If you had delegated jobs running, use parallel_status to inspect their durable state without changing their notification state.`

/** Build a fresh required runtime snapshot; no compactable message history is consulted. */
export function buildDshStatePreservationContext(
  board: DshJobBoard,
  parentSessionId?: string
): string {
  const boardContext =
    parentSessionId === undefined ? "" : buildJobBoardContext(board, parentSessionId)
  return boardContext
    ? `${DSH_STATE_PRESERVATION_NOTE}\n\n${boardContext}`
    : DSH_STATE_PRESERVATION_NOTE
}

/**
 * Match currently-pending recovered outcomes whose complete blocks are present in a
 * committed runtime snapshot section. A block is its exact Core `job.id` row plus its
 * `Objective` and applicable `Result`/`Error` detail lines; a row-only match never counts.
 * Matching is parent-scoped and requires the OmAgents Board sentinel so arbitrary user text
 * or another producer's section cannot advance notification state.
 */
export function matchCommittedOutcomeIds(
  board: DshJobBoard,
  parentSessionId: string,
  sectionText: string
): string[] {
  if (!sectionText.includes(JOB_BOARD_SENTINEL)) return []
  const pending = board.listPendingOutcomes(parentSessionId)
  if (pending.length === 0) return []

  const expected = buildJobBoardContext(board, parentSessionId)
  const sectionStart = expected.indexOf(JOB_BOARD_PENDING_HEADING)
  if (sectionStart < 0) return []
  const pendingSection = expected.slice(sectionStart)
  const rows = pending.map(
    (job) => `- ${job.alias} / ${job.id} / ${job.agent} / ${job.executionState}`
  )
  const matched: string[] = []

  for (const job of pending) {
    const row = `- ${job.alias} / ${job.id} / ${job.agent} / ${job.executionState}`
    const start = pendingSection.indexOf(row)
    if (start < 0) continue
    const laterRows = rows
      .map((candidate) => pendingSection.indexOf(candidate))
      .filter((index) => index > start)
    const trailer = pendingSection.indexOf(JOB_BOARD_ACK, start)
    const endCandidates = [...laterRows, ...(trailer < 0 ? [] : [trailer]), pendingSection.length]
    const end = Math.min(...endCandidates)
    const block = pendingSection.slice(start, end).trimEnd()
    if (block.length > 0 && sectionText.includes(block)) matched.push(job.id)
  }
  return matched
}
