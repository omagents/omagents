/** One short, useful hint per idle frame; the full set rotates without repeats. */
export const PI_TIPS = Object.freeze([
  "Use /ps to snapshot background jobs and their state.",
  "Use /agents to inspect lanes and open live transcripts.",
  "Use /ps <job-id> to jump directly to a lane's details.",
  "Use /ps history <job-id> to review a lane's transcript.",
  "Use /send <job-id> <message> to follow up with a lane.",
  "Use wait_for_jobs to join lanes without sleep polling.",
  "Aborting wait_for_jobs stops only the wait, not the lanes.",
  "Use cancel_task to stop one lane without touching the rest.",
  "Use subagent_fork to inherit completed parent turns only.",
  "Use subagent_log to read bounded, authorized live transcripts.",
  "Use parallel_status to read the complete authoritative job list.",
  "Use read_artifact to read up to 64 KiB of a job artifact.",
  "Use /ps to see why a degraded Session Board is limited.",
  "Session Boards persist per session; restarts mark orphans interrupted.",
  "A second live Pi process sees the Session Board as read-only.",
  "Board notes stay at the request tail to keep cached history intact.",
  "The live strip shows running tools and lanes above the editor.",
  "Completed lanes stay briefly, while /agents and /ps keep history.",
  "Use omagents-pi-doctor to check Pi setup without a model call.",
  "Use /goal <task> for unattended execution with bounded audits.",
  "Enable file history with OMAGENTS_PI_FILE_HISTORY=1.",
  "Managed /tree, /fork, /clone, and /resume restore worktree state.",
  "Deep Research supports quick, standard, and deep budgeted runs.",
  "Use plan --brief to fix Deep Research scope in one JSON file.",
  "Use deep_research.py evidence to validate and complete a task.",
  "Trusted research needs a registered run and sealed plan.",
  "Use research_status to inspect a run without restarting work.",
  "31 skills load lazily: 16 OmAgents and 15 Superpowers.",
  "Use the lsp tool for definitions, references, diagnostics, and hover.",
  "LSP edits are preview-first; secure apply needs a host grant.",
  "Only Jinja2 is auto-installed; project tools use .omagents/venv.",
  "Local search fetch reads URLs as Markdown without search quota.",
  "Search fallback may disclose one query to Exa, Keenable, and You.com.",
  "Use officecli for surgical Word, Excel, and PowerPoint edits.",
  "Use markitdown-converter to extract local documents to Markdown.",
  "Use playwright-web-scraping for JS-rendered pages and screenshots.",
  "Use refactor or remove-deadcode with typed findings and verification.",
  "Large campaigns can use the durable loop queue and evidence checks.",
  "agentmemory and github MCP tools load on demand in Pi.",
  "Pi MCP tools use mcp__<server>__<tool> names.",
])

function shuffledOrder(count, random, previousFirst) {
  const order = Array.from({ length: count }, (_, index) => index)
  for (let index = order.length - 1; index > 0; index -= 1) {
    const sample = Number(random())
    const normalized = Number.isFinite(sample) ? Math.max(0, Math.min(0.999999, sample)) : 0
    const selected = Math.floor(normalized * (index + 1))
    ;[order[index], order[selected]] = [order[selected], order[index]]
  }
  if (order.length > 1 && order[0] === previousFirst) {
    ;[order[0], order[1]] = [order[1], order[0]]
  }
  return order
}

/** Fisher-Yates rotation with no immediate repeat, including across refills. */
export function createTipRotation({ random = Math.random } = {}) {
  let order = []
  let position = 0
  let previous
  const refill = () => {
    order = shuffledOrder(PI_TIPS.length, random, previous)
    position = 0
  }
  refill()
  return {
    current() {
      return PI_TIPS[order[position]]
    },
    advance() {
      previous = order[position]
      position += 1
      if (position >= order.length) refill()
      return PI_TIPS[order[position]]
    },
    reset() {
      previous = undefined
      refill()
      return PI_TIPS[order[position]]
    },
  }
}
