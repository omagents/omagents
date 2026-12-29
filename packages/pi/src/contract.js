import {
  renderHostToolPolicy,
  resolveHostToolPolicy,
  SKILL_DELEGATION_POLICY,
  SKILL_ROUTING_POLICY,
} from "@omagents/core"

export const CONTRACT_MARKER = "omagents:pi-routing-contract"

/**
 * Marker for the policy block Pi appends to the system prompt through
 * `before_agent_start`. Pi offers a real system channel, so the base-tool policy
 * belongs there and not in the injected contract.
 */
export const PI_POLICY_MARKER = "omagents:pi-base-tool-policy"

/** Version of the resident contract text, carried in request-manifest evidence. */
export const PI_CONTRACT_VERSION = 7

/**
 * The real Pi child lifecycle. A lane is a persisted child session. Each
 * follow-up is a separate terminal attempt; active follow-ups queue rather than
 * steer an in-flight process.
 */
export const PI_CHILD_LIFECYCLE = Object.freeze({
  continuation: "native",
  steer: "unsupported",
  resume: "native",
  input: "queued",
})

// Upstream Superpowers ships a Pi extension that injects the full
// `using-superpowers` body on every provider request. Carrying its stable marker
// makes upstream yield after OmAgents; the reverse order removes its legacy
// bootstrap before inserting the compact contract.
export const SUPERPOWERS_BOOTSTRAP_MARKER = "superpowers:using-superpowers bootstrap for pi"

// The base-tool policy is authored once in Core and rendered for Pi here. Pi
// exposes `before_agent_start`, so the block goes into the system prompt and the
// contract below keeps only routing and tool mapping.
const POLICY_BLOCK = renderHostToolPolicy(resolveHostToolPolicy({ host: "pi" }))

const CHILD_NO_NEST_POLICY =
  "Child sessions have no Board tools or nested subagent surface. Do all work inline and never call subagent, subagent_fork, send_message, wait_for_jobs, parallel_status, cancel_task, or /goal. Inherited delegation and unattended-goal instructions do not apply."

/** The exact system-prompt block for this Pi build, marker included. */
export function buildPiPolicyBlock({ child = false } = {}) {
  return child
    ? `${PI_POLICY_MARKER}\n${CHILD_NO_NEST_POLICY}`
    : `${PI_POLICY_MARKER}\n${POLICY_BLOCK}`
}

/**
 * Extend one system prompt with the policy block. Idempotent: a prompt that
 * already carries the marker (another extension, a resumed session) is returned
 * unchanged so the cached prompt prefix never shifts.
 */
export function appendPolicyToSystemPrompt(systemPrompt, { child = false } = {}) {
  const current = typeof systemPrompt === "string" ? systemPrompt : ""
  if (current.includes(PI_POLICY_MARKER)) return current
  const block = buildPiPolicyBlock({ child })
  return current.trim().length === 0 ? block : `${current}\n\n${block}`
}

const CONTRACT = `${CONTRACT_MARKER}
${SUPERPOWERS_BOOTSTRAP_MARKER}

${SKILL_ROUTING_POLICY}

Tool mapping for this host:
- Pi lists each skill's name, description, and path. Read its \`SKILL.md\` only when you select it; bodies are not resident.
- Native tools are lowercase: \`read\`, \`write\`, \`edit\`, \`bash\`, \`grep\`, \`find\`, \`ls\`. There is no \`Task\` tool and no \`TodoWrite\`; track a plan in a file when one is needed.
- MCP server tools are \`mcp__<server>__<tool>\`. A \`deferred\` server stays out of the tool list until \`tool_search\` loads a match; a \`codemode\` server is reached from \`codemode\` scripts.
- For web search and URL reads, prefer \`mcp__websearch__search\` and \`mcp__websearch__fetch\`: they route across Exa, Keenable, and You.com, so a single provider failure never loses the request, and fetch returns Markdown body text.

Terminal outcomes are injected once and marked \`injected\`. Pi has no acknowledgement boundary, so an outcome is not acknowledged and may not have been read; check \`parallel_status\` before relying on a result.`

export function buildPiContract({ child = false } = {}) {
  if (!child) return CONTRACT
  return CONTRACT.replace(SKILL_DELEGATION_POLICY, CHILD_NO_NEST_POLICY)
}

function messageText(message) {
  const content = message?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((block) => (typeof block === "string" ? block : (block?.text ?? "")))
      .join("\n")
  }
  if (content && typeof content === "object" && typeof content.text === "string") {
    return content.text
  }
  return ""
}

function containsMarker(messages, marker) {
  return messages.some((message) => messageText(message).includes(marker))
}

const LEGACY_SUPERPOWERS_BOOTSTRAP =
  /<EXTREMELY_IMPORTANT>\s*superpowers:using-superpowers bootstrap for pi\s*You have superpowers\.\s*The using-superpowers skill content is included below and is already loaded for this Pi session\. Follow it now\. Do not try to load using-superpowers again\.(?:(?!<\/EXTREMELY_IMPORTANT>)[\s\S])*## Pi tool mapping(?:(?!<\/EXTREMELY_IMPORTANT>)[\s\S])*Treat older `TodoWrite` references as this task-tracking action\.\s*<\/EXTREMELY_IMPORTANT>/g
const LEGACY_UNWRAPPED_WHOLE_PART =
  /^\s*You have superpowers\.\s+superpowers:using-superpowers bootstrap for pi\s*\nThe using-superpowers skill content is included below and is already loaded for this Pi session\. Follow it now\. Do not try to load using-superpowers again\.(?:(?!<\/EXTREMELY_IMPORTANT>)[\s\S])*## Pi tool mapping(?:(?!<\/EXTREMELY_IMPORTANT>)[\s\S])*Treat older `TodoWrite` references as this task-tracking action\.\s*$/

function stripLegacyText(text) {
  const stripped = text.replace(LEGACY_SUPERPOWERS_BOOTSTRAP, "")
  return LEGACY_UNWRAPPED_WHOLE_PART.test(stripped) ? "" : stripped
}

function stripLegacyContent(content) {
  if (typeof content === "string") {
    const stripped = stripLegacyText(content)
    return { content: stripped, changed: stripped !== content }
  }

  if (Array.isArray(content)) {
    let changed = false
    const stripped = content.flatMap((part) => {
      const isText = typeof part === "string" || part?.type === "text"
      const text = typeof part === "string" ? part : part?.text
      if (!isText || typeof text !== "string") return [part]

      const next = stripLegacyText(text)
      if (next === text) return [part]
      changed = true
      if (!next.trim()) return []
      return [typeof part === "string" ? next : { ...part, text: next }]
    })
    return { content: changed ? stripped : content, changed }
  }

  if (content && typeof content === "object" && typeof content.text === "string") {
    const stripped = stripLegacyText(content.text)
    return {
      content: stripped === content.text ? content : { ...content, text: stripped },
      changed: stripped !== content.text,
    }
  }

  return { content, changed: false }
}

function stripLegacyBootstrap(message) {
  if (message?.role !== "user") return { message, changed: false }

  const stripped = stripLegacyContent(message.content)
  if (!stripped.changed) return { message, changed: false }

  const empty = Array.isArray(stripped.content)
    ? stripped.content.length === 0
    : typeof stripped.content === "string"
      ? !stripped.content.trim()
      : !stripped.content.text.trim()
  return {
    message: empty ? undefined : { ...message, content: stripped.content },
    changed: true,
  }
}

function isCompactionSummary(message) {
  return message?.role === "compactionSummary" || message?.type === "compactionSummary"
}

function noteMessage(text) {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() }
}

/**
 * Insert a transient provider-only note at the tail of the request. Pi never
 * persists messages returned from `context`, so notes are re-injected per
 * request rather than accumulated in history.
 *
 * The note is attached as the first content part of the final user turn, which
 * keeps the user's request last while leaving every earlier message byte
 * identical. When the last turn is not a user message (for example a tool
 * result mid-loop), the note is appended as its own final user message. Either
 * way a note that changes invalidates only the request tail instead of shifting
 * the whole conversation, so the provider's cached history prefix survives a
 * Board update. A routing-contract-only history is left alone so the contract
 * stays first.
 */
export function insertNote(messages, text) {
  if (!Array.isArray(messages)) return undefined
  const last = messages[messages.length - 1]
  if (!last) return [noteMessage(text)]

  if (last.role === "user" && !messageText(last).includes(CONTRACT_MARKER)) {
    return [...messages.slice(0, -1), withNotePart(last, text)]
  }

  return [...messages, noteMessage(text)]
}

function withNotePart(message, text) {
  const content = message.content
  const parts =
    typeof content === "string"
      ? [{ type: "text", text: content }]
      : Array.isArray(content)
        ? content
        : []

  return { ...message, content: [{ type: "text", text }, ...parts] }
}

/**
 * Return a message list with the compact contract inserted after any leading
 * compaction summaries. A legacy upstream bootstrap is stripped first, while
 * unrelated content and marker-only history are retained. Idempotence belongs
 * to CONTRACT_MARKER; the shared upstream marker only suppresses upstream.
 */
export function injectContract(messages, { child = false } = {}) {
  if (!Array.isArray(messages)) return undefined

  let changed = false
  const retained = []
  for (const message of messages) {
    const stripped = stripLegacyBootstrap(message)
    changed ||= stripped.changed
    if (!stripped.changed || stripped.message !== undefined) retained.push(stripped.message)
  }

  if (containsMarker(retained, CONTRACT_MARKER)) {
    return changed ? { messages: retained } : undefined
  }

  let insertAt = 0
  while (insertAt < retained.length && isCompactionSummary(retained[insertAt])) insertAt += 1

  const contractMessage = {
    role: "user",
    content: [{ type: "text", text: buildPiContract({ child }) }],
    timestamp: Date.now(),
  }

  return {
    messages: [...retained.slice(0, insertAt), contractMessage, ...retained.slice(insertAt)],
  }
}
