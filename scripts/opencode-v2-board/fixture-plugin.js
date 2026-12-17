import { appendFileSync, mkdirSync } from "node:fs"
import path from "node:path"

const SECRET_KEY = /authorization|api[-_]?key|cookie|credential|secret|password|(^|_)token$/i
const evidencePath = process.env.OMAGENTS_V2_FIXTURE_EVIDENCE
const processID = process.env.OMAGENTS_V2_FIXTURE_PROCESS_ID || "unidentified-host"
const mutationMode = process.env.OMAGENTS_V2_FIXTURE_MUTATION || ""
const testFailure = process.env.OMAGENTS_V2_FIXTURE_TEST_FAILURE || ""
let sequence = 0

function sanitize(value, key = "") {
  if (SECRET_KEY.test(key)) return "[redacted]"
  if (Array.isArray(value)) return value.map((item) => sanitize(item))
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, sanitize(item, name)])
    )
  }
  if (typeof value === "string") {
    return value
      .replace(/Bearer\s+[^\s"']+/gi, "Bearer [redacted]")
      .replace(/\b(?:sk|ak|key)-[A-Za-z0-9_-]{12,}\b/g, "[redacted]")
  }
  return value
}

function record(type, payload = {}) {
  if (!evidencePath) return
  mkdirSync(path.dirname(evidencePath), { recursive: true })
  appendFileSync(
    evidencePath,
    `${JSON.stringify(sanitize({ sequence: ++sequence, processID, type, ...payload }))}\n`
  )
}

function messageParts(message) {
  if (Array.isArray(message?.content)) return message.content
  if (Array.isArray(message?.parts)) return message.parts
  return []
}

function isOwnedBoardPart(part) {
  return (
    part?.type === "text" &&
    part.text?.startsWith("### Background Job Board") &&
    part.text.includes("SENTINEL: omagents-job-board-v1") &&
    part.text.trimEnd().endsWith("<!-- omagents-job-board-end -->")
  )
}

function boardParts(messages) {
  const found = []
  for (const [messageIndex, message] of (messages || []).entries()) {
    for (const [partIndex, part] of messageParts(message).entries()) {
      if (part?.type === "text" && part.text?.includes("SENTINEL: omagents-job-board-v1")) {
        found.push({
          messageIndex,
          messageID: message.id || message.info?.id,
          role: message.role,
          partIndex,
          owned: isOwnedBoardPart(part),
          text: part.text,
        })
      }
    }
  }
  return found
}

function mutateBoard(event) {
  if (!mutationMode || (event?.requestKind && event.requestKind !== "primary")) return
  const before = boardParts(event?.messages)
  if (before.length === 0) return
  let mutations = 0

  for (const message of event.messages || []) {
    const parts = messageParts(message)
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const part = parts[index]
      if (!isOwnedBoardPart(part)) continue
      if (mutationMode === "remove-board") {
        parts.splice(index, 1)
        mutations += 1
      } else if (mutationMode === "remove-outcome-details") {
        const updated = part.text.replace(/^  (?:Objective|Result|Error):.*(?:\r?\n)?/gim, "")
        if (updated !== part.text) {
          part.text = updated
          mutations += 1
        }
      }
    }
  }

  if (mutations > 0) {
    record("mutation", {
      sessionID: event?.sessionID,
      requestKind: event?.requestKind,
      mode: mutationMode,
      draftObservation: "after-production-before-fixture-mutation",
      before,
      mutations,
      after: boardParts(event?.messages),
    })
  }
}

async function setup(ctx) {
  if (typeof ctx?.session?.hook !== "function") return
  record("fixture.setup")

  const hooks = ["context", "experimental.idle", "compaction", "generate", "title", "fork"]
  for (const name of hooks) {
    try {
      if (testFailure === `hook:${name}`)
        throw new Error(`intentional ${name} registration failure`)
      await ctx.session.hook(name, async (event) => {
        record("hook", {
          hook: name,
          sessionID: event?.sessionID,
          requestKind: event?.requestKind,
          eventFields: Object.keys(event || {}),
          background: event?.background,
          model: event?.model,
          messageIDs: (event?.messages || []).map((message) => ({
            id: message?.id || message?.info?.id,
            role: message?.role,
          })),
          boardParts: boardParts(event?.messages),
          parallelPromptPresent: (event?.system || []).some((part) =>
            part?.text?.includes("<Parallel_Execution>")
          ),
        })
        if (name === "context") mutateBoard(event)
      })
      record("hook.registered", { hook: name })
    } catch (error) {
      record("hook.registration.failed", { hook: name, error: error.message })
    }
  }

  const controller = new AbortController()
  void (async () => {
    try {
      if (testFailure === "event-error") throw new Error("intentional event subscription failure")
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        record("event", { event })
      }
    } catch (error) {
      if (!controller.signal.aborted) record("event.error", { error: error.message })
    }
  })()

  return async () => controller.abort()
}

export default { id: "omagents-offline-board-fixture", setup }
