import path from "node:path"

import {
  AGENT_VENV,
  buildJobBoardContext,
  createInvocationContext,
  getCorePaths,
  getVenvPython,
  JOB_BOARD_ACK,
  JOB_BOARD_PENDING_HEADING,
  JOB_BOARD_SENTINEL,
  renderHostToolPolicy,
  resolveHostToolPolicy,
  SKILL_ROUTING_POLICY,
} from "@omagents/core"

import type { DshJobBoard } from "./runtime.js"

export const DSH_PARALLEL_SECTION_NAME = "omagents:parallel-execution"
export const DSH_JOB_BOARD_CONTEXT_NAME = "omagents:job-board-state"

/** Rendered by Core so DSH cannot drift from OpenCode, Codex, or Pi. */
export const DSH_PARALLEL_INSTRUCTIONS = renderHostToolPolicy(
  resolveHostToolPolicy({ host: "dsh" })
)

export const DSH_SUPERPOWERS_TOOL_MAPPING = `**Tool Mapping for DeepSeek Harness (DSH 0.4):**
When Superpowers skills request actions, use these native DSH equivalents:
- Ask a structured question → \`ask_user_question\` when available; otherwise ask one focused question in chat.
- Create or update todos (including older TodoWrite references) → \`todo_write\`.
- \`Subagent (general-purpose):\` or any implementer/reviewer/research delegation → native \`subagent\` with \`description\` and a self-contained \`prompt\`. Use \`subagent_fork\` when the parent's history through the last completed step is useful. Continue a lane with \`send_message\`; it wakes an idle child or delivers at the running child's next step. DSH 0.4 has no \`cwd\` argument: a child starts in the caller's workspace directory, so name absolute paths inside the prompt. DSH starts it asynchronously and returns its activation; do not add another host's launch arguments.
- Invoke a skill, including \`superpowers:<name>\` notation → native \`skill\` with the exact unqualified catalog \`name\`. DSH publishes the session catalog automatically; do not load \`using-superpowers\` again.
- Read files → \`read\`.
- Create or overwrite files → \`write\`; targeted literal changes → \`edit\`; multi-file or separated changes → \`apply_patch\`.
- Run shell commands → \`bash\`.
- Search file contents or paths → \`grep\` and \`glob\`.
- Fetch a URL → \`web_fetch\`; search the web → \`web_search\`.
- MCP calls → the advertised \`mcp__<server>__<raw_tool>\` name, such as \`mcp__codegraph__codegraph_explore\`.

Keep dependent delegations sequential. Start only independent delegations together, and use each child's authoritative result before synthesis.`

/** Small always-on guided routing contract for the DSH controller. */
export const DSH_SUPERPOWERS_ROUTING_CONTRACT = SKILL_ROUTING_POLICY

/** Build the DSH-native resident contract and tool mapping. */
export function buildDshSuperpowersBootstrap(): string {
  return `${DSH_SUPERPOWERS_ROUTING_CONTRACT}\n\n${DSH_SUPERPOWERS_TOOL_MAPPING}`
}

/** Keep controller workflows out of delegated children while retaining their native skills. */
export function buildDshTopLevelInstructions(isSubagent = false): string {
  const bootstrap = isSubagent ? "" : buildDshSuperpowersBootstrap()
  return bootstrap ? `${bootstrap}\n\n${DSH_PARALLEL_INSTRUCTIONS}` : DSH_PARALLEL_INSTRUCTIONS
}

const makeInvocation = createInvocationContext as unknown as (
  options: Record<string, unknown>
) => any

function dshInvocation(board: DshJobBoard, parentSessionId: string) {
  const profileId = board.profileId
  if (!profileId) return undefined
  return makeInvocation({
    principal: { host: "dsh", profileId, sessionId: parentSessionId, kind: "local" },
    scope: { host: "dsh", profileId, parentSessionId },
  })
}

const DSH_LOOP_ENGINE = path.join(getCorePaths().skillsDir, "_shared", "scripts", "loop_engine.py")
const DSH_BASE_PYTHON = getVenvPython(AGENT_VENV)

export const DSH_STATE_PRESERVATION_NOTE = `## OmAgents State Preservation
This operational context is regenerated from current runtime state for model requests, including after compaction; compacted conversation history is not its only copy.
If you were processing a loop_engine task queue, run:
  ${DSH_BASE_PYTHON} ${DSH_LOOP_ENGINE} status <skill>
  ${DSH_BASE_PYTHON} ${DSH_LOOP_ENGINE} next <skill>
to resume where you left off.
If you had delegated jobs running, use parallel_status to inspect their current state without changing their notification state.`

/** Build a fresh required runtime snapshot; no compactable message history is consulted. */
export function buildDshStatePreservationContext(
  board: DshJobBoard,
  parentSessionId?: string
): string {
  const invocation =
    parentSessionId === undefined ? undefined : dshInvocation(board, parentSessionId)
  const boardContext = invocation ? buildJobBoardContext(board, invocation) : ""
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

  const invocation = dshInvocation(board, parentSessionId)
  if (!invocation) return []
  const expected = buildJobBoardContext(board, invocation)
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
