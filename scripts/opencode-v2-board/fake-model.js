import { createServer } from "node:http"
import { appendFileSync, mkdirSync } from "node:fs"
import path from "node:path"

const SECRET_KEY = /authorization|api[-_]?key|cookie|credential|secret|password|(^|_)token$/i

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

function parseBody(raw) {
  try {
    return JSON.parse(raw)
  } catch {
    return { raw }
  }
}

function textOf(value) {
  if (typeof value === "string") return value
  if (Array.isArray(value)) return value.map(textOf).join("\n")
  if (value && typeof value === "object") return Object.values(value).map(textOf).join("\n")
  return ""
}

function lastUser(body) {
  return [...(body.messages || [])].reverse().find((item) => item?.role === "user")
}

function lastUserText(body) {
  return textOf(lastUser(body)?.content || "")
}

function hasToolResult(body, toolName) {
  const message = lastUser(body)
  for (const part of Array.isArray(message?.content) ? message.content : []) {
    if (part?.type !== "tool_result") continue
    if (!toolName || textOf(part).includes(toolName)) return true
  }
  return false
}

function sse(events) {
  return events
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join("")
}

function messageStart(model, sequence) {
  return [
    "message_start",
    {
      type: "message_start",
      message: {
        id: `msg_fixture_${sequence}`,
        type: "message",
        role: "assistant",
        content: [],
        model,
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
  ]
}

function finalText(model, sequence, text) {
  return sse([
    messageStart(model, sequence),
    [
      "content_block_start",
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ],
    [
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text },
      },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 2 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ])
}

function toolUse(model, sequence, { id, name, input }) {
  return sse([
    messageStart(model, sequence),
    [
      "content_block_start",
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id, name, input: {} },
      },
    ],
    [
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
      },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 8 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ])
}

function actionQueue(plan, group, token) {
  const queue = plan[group]?.[token]
  if (!Array.isArray(queue) || queue.length === 0) return null
  return queue.length === 1 ? queue[0] : queue.shift()
}

function selectAction(plan, body, text) {
  const system = textOf(body.system)
  const conversationText = textOf(body.messages)
  if (system.includes("You name conversations")) {
    return { type: "final", text: "Offline fixture title" }
  }

  if (text.includes("You MUST summarize the conversation above into a structured summary")) {
    return (
      actionQueue(plan, "compactionActions", "default") || {
        type: "final",
        text: [
          "## Objective",
          "- Offline compaction contract probe",
          "",
          "## Requirements",
          "- Keep all transport local",
          "",
          "## Decisions",
          "- Use the released host",
          "",
          "## Work State",
          "### Completed",
          "- Primary response",
          "### Active",
          "- Compaction verification",
          "### Blocked",
          "- (none)",
          "",
          "## Next Move",
          "1. Continue offline verification",
          "",
          "## Relevant Files",
          "- (none)",
          "",
          "## Important Context",
          "- (none)",
        ].join("\n"),
      }
    )
  }

  const child = /CHILD:([A-Za-z0-9_-]+)/.exec(conversationText)
  if (child && conversationText.includes("You are a subagent spawned by another session")) {
    return (
      actionQueue(plan, "childActions", child[1]) || {
        type: "final",
        text: `child result ${child[1]}`,
      }
    )
  }

  for (const [marker, queue] of Object.entries(plan.promptActions || {})) {
    if (text.includes(marker)) {
      if (!Array.isArray(queue) || queue.length === 0) break
      return queue.length === 1 ? queue[0] : queue.shift()
    }
  }

  const continuation = /LAUNCH:([A-Za-z0-9_-]+)/.exec(conversationText)
  if (continuation && hasToolResult(body)) {
    const action = actionQueue(plan, "continuationActions", continuation[1])
    if (action) return action
  }

  const boardStart = conversationText.lastIndexOf("SENTINEL: omagents-job-board-v1")
  const currentBoard = boardStart >= 0 ? conversationText.slice(boardStart) : ""
  const outcome = /objective:([A-Za-z0-9_-]+)/i.exec(currentBoard)
  if (outcome && currentBoard.includes("#### Pending outcomes")) {
    return (
      actionQueue(plan, "boardActions", outcome[1]) || {
        type: "final",
        text: `outcome received ${outcome[1]}`,
      }
    )
  }

  const launch = /LAUNCH:([A-Za-z0-9_-]+)/.exec(text)
  if (launch && !hasToolResult(body)) {
    return {
      type: "tool",
      name: "subagent",
      input: {
        agent: "general",
        description: `objective:${launch[1]}`,
        prompt: `CHILD:${launch[1]}`,
      },
    }
  }

  return { type: "final", text: "fixture final text" }
}

export async function startFakeModel({ evidenceDirectory, plan = {} }) {
  for (const group of [
    "boardActions",
    "childActions",
    "compactionActions",
    "continuationActions",
    "promptActions",
  ]) {
    plan[group] ||= {}
  }
  mkdirSync(evidenceDirectory, { recursive: true })
  const evidencePath = path.join(evidenceDirectory, "model-requests.jsonl")
  const actionPath = path.join(evidenceDirectory, "model-actions.jsonl")
  const requests = []
  const sockets = new Set()
  const gates = new Map()
  let sequence = 0
  let closePromise
  let failNextRequest = false

  function gate(name) {
    let current = gates.get(name)
    if (!current) {
      let resolve
      const promise = new Promise((done) => {
        resolve = done
      })
      current = { promise, resolve, released: false }
      gates.set(name, current)
    }
    return current
  }

  const server = createServer((request, response) => {
    const chunks = []
    request.on("data", (chunk) => chunks.push(chunk))
    request.on("end", async () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      const body = parseBody(raw)
      const currentSequence = ++sequence
      const record = {
        sequence: currentSequence,
        method: request.method,
        url: request.url,
        headers: sanitize(request.headers),
        body: sanitize(body),
      }
      requests.push(record)
      appendFileSync(evidencePath, `${JSON.stringify(record)}\n`)

      if (request.method !== "POST") {
        response.writeHead(200, { "content-type": "application/json" })
        response.end("{}")
        return
      }

      let action = selectAction(plan, body, lastUserText(body))
      appendFileSync(
        actionPath,
        `${JSON.stringify({ sequence: currentSequence, action: sanitize(action) })}\n`
      )
      if (failNextRequest) {
        failNextRequest = false
        action = { type: "fail", status: 400 }
      }
      if (action.type === "hold") await gate(action.gate).promise
      if (response.destroyed || request.aborted) return

      const model = body.model || "fixture-model"
      if (action.type === "fail") {
        response.writeHead(action.status || 500, { "content-type": "application/json" })
        response.end(
          JSON.stringify({ type: "error", error: { message: "offline injected failure" } })
        )
        return
      }

      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      })
      if (action.type === "tool") {
        response.end(
          toolUse(model, currentSequence, {
            id: `toolu_fixture_${currentSequence}`,
            name: action.name,
            input: action.input || {},
          })
        )
        return
      }
      response.end(finalText(model, currentSequence, action.text || "fixture final text"))
    })
  })

  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requestPlan: plan,
    requests,
    release(name) {
      const current = gate(name)
      current.released = true
      current.resolve()
    },
    failNext() {
      failNextRequest = true
    },
    close() {
      if (closePromise) return closePromise
      for (const current of gates.values()) {
        current.released = true
        current.resolve()
      }
      closePromise = new Promise((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(resolve)
        setTimeout(resolve, 1_000).unref()
      })
      return closePromise
    },
  }
}
