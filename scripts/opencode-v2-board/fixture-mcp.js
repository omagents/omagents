import readline from "node:readline"

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function response(id, result) {
  if (id !== undefined && id !== null) send({ jsonrpc: "2.0", id, result })
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on("line", (line) => {
  if (!line.trim()) return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    send({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    })
    return
  }

  const { id, method, params } = message
  if (method === "initialize") {
    response(id, {
      protocolVersion: params?.protocolVersion || "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "omagents-offline-fixture", version: "1.0.0" },
    })
    return
  }
  if (method === "notifications/initialized") return
  if (method === "ping") {
    response(id, {})
    return
  }
  if (method === "tools/list") {
    response(id, {
      tools: [
        {
          name: "fixture_echo",
          description: "Return local synthetic input without any network access",
          inputSchema: {
            type: "object",
            properties: { text: { type: "string" } },
            additionalProperties: false,
          },
        },
      ],
    })
    return
  }
  if (method === "tools/call" && params?.name === "fixture_echo") {
    response(id, {
      content: [{ type: "text", text: String(params?.arguments?.text || "") }],
      isError: false,
    })
    return
  }
  if (id !== undefined && id !== null) {
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    })
  }
})
