#!/usr/bin/env node
/**
 * Deterministic fake LSP server for Core LSP engine tests.
 *
 * It speaks standard LSP over stdio, never touches the network, and is driven
 * entirely by a JSON control file so each test can declare capabilities,
 * responses, delays, gates, and push diagnostics without a second protocol.
 * Every inbound message is appended to the control file's recordPath when set.
 */

import fs from "node:fs"
import path from "node:path"
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node"

const args = process.argv.slice(2)
const controlIndex = args.indexOf("--control")
const controlPath = controlIndex >= 0 ? args[controlIndex + 1] : undefined

function readControl() {
  if (!controlPath) return {}
  try {
    return JSON.parse(fs.readFileSync(controlPath, "utf8"))
  } catch {
    return {}
  }
}

function record(entry) {
  const control = readControl()
  if (!control.recordPath) return
  try {
    fs.appendFileSync(control.recordPath, `${JSON.stringify(entry)}\n`)
  } catch {
    // A closed fixture record is not the server's failure.
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

async function waitForFile(file, timeoutMs) {
  const started = Date.now()
  while (!fs.existsSync(file)) {
    if (Date.now() - started > timeoutMs) throw new Error("fake LSP gate timed out")
    await delay(10)
  }
}

function uriFor(root, relative) {
  const absolute = path.resolve(root, relative)
  return `file://${absolute.split(path.sep).join("/")}`
}

function materialize(value, root) {
  if (typeof value === "string") return value.replaceAll("$ROOT", root)
  if (Array.isArray(value)) return value.map((entry) => materialize(entry, root))
  if (value && typeof value === "object") {
    const output = {}
    for (const [key, entry] of Object.entries(value)) output[key] = materialize(entry, root)
    return output
  }
  return value
}

// Frame overflow is a raw byte failure, not a protocol conversation.
if (controlPath) {
  const control = readControl()
  if (control.mode === "overflow") {
    record({
      method: "startup",
      argv: args,
      env: Object.keys(process.env).sort(),
      cwd: process.cwd(),
    })
    process.stdout.write("Content-Length: 2097152\r\n\r\n")
    setTimeout(() => process.exit(0), 5000)
  }
}

const connection = createMessageConnection(
  new StreamMessageReader(process.stdin),
  new StreamMessageWriter(process.stdout)
)

connection.onNotification((method, params) => {
  if (method === "exit") {
    process.exit(0)
    return
  }
  record({ method, params })
  if (method === "textDocument/didOpen" || method === "textDocument/didChange") {
    const control = readControl()
    if (control.mode === "push" && control.push) {
      const uri = params?.textDocument?.uri
      const version = params?.textDocument?.version
      setTimeout(() => {
        const message = {
          uri,
          diagnostics: materialize(control.push.diagnostics ?? [], control.root),
        }
        if (control.push.versioned !== false) {
          message.version = version + (control.push.versionOffset ?? 0)
        }
        connection.sendNotification("textDocument/publishDiagnostics", message)
        record({ method: "fixture/published", params: message })
      }, control.push.delayMs ?? 0)
    }
  }
})

connection.onRequest("initialize", async (params) => {
  const control = readControl()
  record({ method: "initialize", params })
  return {
    capabilities: materialize(control.capabilities ?? {}, control.root),
    ...(control.serverInfo ? { serverInfo: control.serverInfo } : {}),
  }
})

connection.onRequest("shutdown", () => {
  record({ method: "shutdown" })
  return null
})

async function gatedResponse(control) {
  if (control.responseGate) {
    const waiting = `${control.responseGate}.waiting`
    try {
      fs.writeFileSync(waiting, "1")
    } catch {
      // The test may already be waiting on the marker.
    }
    await waitForFile(`${control.responseGate}.go`, 15000)
  }
  await delay(control.responseDelayMs ?? 0)
}

function handlerFor(method, field) {
  connection.onRequest(method, async (params, token) => {
    record({ method, params })
    const control = readControl()
    await gatedResponse(control)
    if (control.honorCancellation === true && token?.isCancellationRequested) {
      record({ method: "fixture/cancelled", params })
      const error = new Error("Request cancelled")
      error.code = -32800
      throw error
    }
    return materialize(control[field] ?? null, control.root)
  })
}

connection.onRequest("textDocument/diagnostic", async (params, token) => {
  record({ method: "textDocument/diagnostic", params })
  const control = readControl()
  await gatedResponse(control)
  if (control.honorCancellation === true && token?.isCancellationRequested) {
    const error = new Error("Request cancelled")
    error.code = -32800
    throw error
  }
  const pull = control.pull ?? { kind: "full", items: [] }
  if (pull.kind === "unchanged") {
    if (params?.previousResultId === pull.resultId || pull.forceUnchanged === true) {
      return materialize(pull, control.root)
    }
    return { kind: "full", items: materialize(pull.items ?? [], control.root) }
  }
  return materialize(pull, control.root)
})

handlerFor("textDocument/definition", "definition")
handlerFor("textDocument/typeDefinition", "typeDefinition")
handlerFor("textDocument/implementation", "implementation")
handlerFor("textDocument/references", "references")
handlerFor("textDocument/hover", "hover")
handlerFor("textDocument/documentSymbol", "documentSymbol")
handlerFor("workspace/symbol", "workspaceSymbol")
handlerFor("textDocument/formatting", "formatting")
handlerFor("textDocument/rangeFormatting", "rangeFormatting")
handlerFor("textDocument/prepareRename", "prepareRename")
handlerFor("textDocument/rename", "rename")
handlerFor("textDocument/codeAction", "codeActions")
handlerFor("workspace/willRenameFiles", "willRenameFiles")

record({
  method: "startup",
  argv: args,
  env: Object.keys(process.env).sort(),
  envValues: Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name.startsWith("OMAGENTS_FAKE_"))
  ),
  cwd: process.cwd(),
})

connection.listen()
