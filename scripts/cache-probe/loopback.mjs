// Local Anthropic-Messages-compatible loopback for cache probes.
//
// This is the disposable, test-only capture server used by Gate 1 (and reused
// by Task 3). It records every inbound request to `captureDir/request-<n>.json`
// BEFORE responding, redacts credential and cookie headers, and answers every
// POST with the minimal Anthropic streaming response the installed `@opencode/ai`
// Messages protocol requires to complete (see `dist/protocols/anthropic-messages.js`
// and `dist/route/framing.js` in the packed `@opencode/ai@2.4.5`).
//
// Auth is always the caller's dummy key: this loopback never holds or echoes a
// real credential.

import { createServer } from "node:http"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// Headers that must never be written to disk or printed. Case-insensitive.
const REDACT_IF_NAME_MATCHES = /authorization|x-api-key|api-key|apikey|cookie|token|secret/i

// Bytes for the minimal valid Anthropic Messages streaming response. Event order
// and termination are what the installed adapter's stream state machine requires:
// message_start -> content_block_start -> content_block_delta -> content_block_stop
// -> message_delta (stop_reason) -> message_stop, each a named SSE event.
function streamBody(model) {
  const id = "msg_probe_" + model
  const events = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id,
          type: "message",
          role: "assistant",
          content: [],
          model,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
    ],
    [
      "content_block_start",
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
    ],
    [
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "probe complete" },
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
  ]
  // One named SSE event per block; a blank line terminates each event so the
  // host's SSE parser sees six distinct frames rather than one concatenation.
  return events
    .map(([name, payload]) => `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`)
    .join("")
}

function sanitizeHeaders(headers) {
  const out = {}
  for (const [name, value] of Object.entries(headers ?? {})) {
    out[name] = REDACT_IF_NAME_MATCHES.test(name) ? "[redacted]" : value
  }
  return out
}

function sanitizeBody(body) {
  // The request body is synthetic model input and carries no credentials, but
  // scrub any accidental credential-shaped strings defensively so nothing real
  // can ever reach a capture. Patterns are conservative name-value pairs.
  let out = body
  for (const key of [
    "authorization",
    "x-api-key",
    "api-key",
    "apiKey",
    "apikey",
    "cookie",
    "token",
  ]) {
    const re = new RegExp(`("${key}"\\s*:\\s*)"[^"]*"`, "gi")
    out = out.replace(re, '$1"[redacted]"')
  }
  return out
}

/**
 * Start a loopback Anthropic capture server.
 *
 * @param {{ captureDir: string, host?: string, port?: number }} options
 * @returns {Promise<{ url: string, requests: Array<{method:string,path:string,headers:object,body:string}>, close: () => Promise<void> }>}
 */
export async function startLoopback({ captureDir, host = "127.0.0.1", port = 0 }) {
  mkdirSync(captureDir, { recursive: true })

  const requests = []
  const sockets = new Set()
  let closed = false
  let closePromise

  const server = createServer((req, res) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      const record = {
        method: req.method,
        path: req.url ?? "/",
        headers: sanitizeHeaders(req.headers),
        body: sanitizeBody(raw),
      }
      const index = requests.length
      requests.push(record)
      try {
        writeFileSync(
          join(captureDir, `request-${index}.json`),
          JSON.stringify(record, null, 2) + "\n"
        )
      } catch (err) {
        // Recording must not prevent a response, but a failed write is fatal for
        // the probe: surface it on stderr and keep serving this request.
        console.error("[loopback] failed to write capture:", err.message)
      }

      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end("{}")
        return
      }

      const model = "probe-model"
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      })
      res.write(streamBody(model))
      res.end()
    })
  })

  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, host, () => resolve())
  })

  const actualPort = server.address().port
  const url = `http://${host}:${actualPort}`

  const close = async () => {
    if (closed) return closePromise
    closed = true
    closePromise = new Promise((resolve) => {
      for (const socket of sockets) socket.destroy()
      server.close(() => resolve())
      // If there are no active connections the close callback already fired;
      // guard against a slow OS close with a bounded force-destroy.
      setTimeout(() => {
        for (const socket of sockets) socket.destroy()
        resolve()
      }, 1000).unref()
    })
    return closePromise
  }

  return { url, requests, close }
}
