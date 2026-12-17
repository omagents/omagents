export const CONTRACT_MARKER = "omagents:pi-routing-contract"

// Upstream Superpowers ships a Pi extension that injects the full
// `using-superpowers` body on every provider request. Its marker is stable, so
// OmAgents can skip its own compact contract instead of double-injecting.
export const SUPERPOWERS_BOOTSTRAP_MARKER = "superpowers:using-superpowers bootstrap for pi"

const CONTRACT = `${CONTRACT_MARKER}

You have superpowers: reusable process skills are installed and available through the Pi skill catalog.

Before acting on any task, including a question, check whether a skill applies. If there is even a small chance one does, load it:
- Pi lists each skill's name, description, and path. Read its \`SKILL.md\` only when you use it; bodies are not resident.
- Creative or new work (a feature, component, document, plan, or design) starts with \`brainstorming\`.
- A bug, failing test, or unexpected behavior starts with \`systematic-debugging\`.
- Multi-step planning uses \`writing-plans\`; before claiming completion, use \`verification-before-completion\`.

Announce the skill you are using ("Using <skill> to <purpose>"), then follow it exactly. Explicit user instructions win over skills; skills win over default behavior. If a skill turns out to be wrong for the situation, say so and continue without it.

Tool mapping for this host:
- Native tools are lowercase: \`read\`, \`write\`, \`edit\`, \`bash\`, \`grep\`, \`find\`, \`ls\`. There is no \`Task\` tool and no \`TodoWrite\`; track a plan in a file when one is needed.
- MCP server tools are \`mcp__<server>__<tool>\`. A \`deferred\` server stays out of the tool list until \`tool_search\` loads a match; a \`codemode\` server is reached from \`codemode\` scripts.
- Background work uses the OmAgents \`subagent\` tool, which returns a Job Board ID immediately. Use \`parallel_status\` for the complete read, \`cancel_task\` to cancel, and \`/ps\` for a human view.
- Terminal outcomes are injected once and marked \`injected\`. Pi has no acknowledgement boundary, so an outcome is not acknowledged and may not have been read; check \`parallel_status\` before relying on a result.

The full \`using-superpowers\` body stays loadable from the catalog; this contract is a compact summary, not a replacement.`

export function buildPiContract() {
  return CONTRACT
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
 * compaction summaries, or `undefined` when it is already present or another
 * Superpowers Pi bootstrap owns the injection.
 */
export function injectContract(messages) {
  if (!Array.isArray(messages)) return undefined
  if (
    containsMarker(messages, CONTRACT_MARKER) ||
    containsMarker(messages, SUPERPOWERS_BOOTSTRAP_MARKER)
  ) {
    return undefined
  }

  let insertAt = 0
  while (insertAt < messages.length && isCompactionSummary(messages[insertAt])) insertAt += 1

  const contractMessage = {
    role: "user",
    content: [{ type: "text", text: buildPiContract() }],
    timestamp: Date.now(),
  }

  return {
    messages: [...messages.slice(0, insertAt), contractMessage, ...messages.slice(insertAt)],
  }
}
