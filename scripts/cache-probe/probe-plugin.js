// Disposable OpenCode V2 cache-probe plugin.
//
// Installed into the isolated Gate 1 configuration only. It registers the same
// session `context` hook the real OmAgents parallel engine uses (`ctx.session.hook`)
// and, on the **last user message** (the position Variant C relies on), appends
// exactly two text parts:
//
//   1. a stable part carrying the unique marker and — in hinted mode — the manual
//      `cache: { type: "ephemeral" }` hint;
//   2. a plain tail part (`"probe tail control"`) with no hint.
//
// Because the stable part is followed by the tail part, it is NOT the last text
// part of the message, so `@opencode/ai`'s automatic `auto` policy (which marks
// the conversation tail, i.e. the last text part) lands on the tail part rather
// than the stable part. That makes the stable part's cache hint attributable: if
// it carries `cache_control` on the wire it must be ours, and the negative-control
// run (same shape, no `cache` field) must show no `cache_control` on the stable
// block while still showing `auto`'s tail breakpoint on the tail block.
//
// Mode is selected through the isolated child environment, read here as
// `process.env.OMAGENTS_CACHE_PROBE_HINT`: a negative value ("0", "false", "off",
// "no") selects control mode; any other value, including an absent variable,
// selects hinted mode. This file is a plain ESM module with a default V2
// descriptor; it is NOT the shipped OmAgents plugin and must never replace or
// shadow it.

export const MARKER = "OMAGENTS_CACHE_PROBE_7f3c"
export const TAIL_TEXT = "probe tail control"

const MARKED_TEXT = `${MARKER} stable probe payload`

function hintedMode() {
  const value = process.env.OMAGENTS_CACHE_PROBE_HINT
  return !(value === "0" || value === "false" || value === "off" || value === "no")
}

const isMarked = (part) =>
  part && typeof part === "object" && typeof part.text === "string" && part.text.includes(MARKER)

const isTail = (part) => part && typeof part === "object" && part.text === TAIL_TEXT

// Rebuild the content array so exactly one marked part and one tail part exist, in
// that order, appended after any pre-existing content. Running this repeatedly is
// idempotent: the second pass removes the parts the first pass added, then re-adds
// one fresh pair. The manual hint is re-asserted on every pass, so a host that
// strips it on re-entry gets it restored.
function ensureProbeParts(content, hinted) {
  if (!Array.isArray(content)) return
  const rest = content.filter((part) => !isMarked(part) && !isTail(part))
  const stable = { type: "text", text: MARKED_TEXT }
  if (hinted) stable.cache = { type: "ephemeral" }
  const tail = { type: "text", text: TAIL_TEXT }
  content.length = 0
  content.push(...rest, stable, tail)
}

export default {
  id: "omagents-cache-probe",

  async setup(ctx) {
    if (!ctx || typeof ctx.session?.hook !== "function") return

    const hinted = hintedMode()

    await ctx.session.hook("context", (event) => {
      try {
        const messages = event.messages
        if (!Array.isArray(messages)) return
        let lastUser = null
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i] && messages[i].role === "user") {
            lastUser = messages[i]
            break
          }
        }
        if (!lastUser) return
        lastUser.content = lastUser.content || []
        ensureProbeParts(lastUser.content, hinted)
      } catch (err) {
        console.error("[omagents-cache-probe] context hook failed:", err?.message || err)
      }
    })

    return () => {
      // Nothing to dispose; the hook is bound to the host plugin lifetime.
    }
  },
}
