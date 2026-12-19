/**
 * The only Core module allowed to import a vscode protocol library.
 *
 * It provides an explicit bounded JSON-RPC framing adapter (the header and body
 * are validated before the body is allocated), a minimal environment-safe stdio
 * client, standard LSP 3.18 requests/notifications, cancellation, bounded
 * stderr, and a standard shutdown sequence. Everything it exposes upwards is a
 * plain JSON DTO or a Core error; no vendor type crosses this boundary.
 */

import { spawn } from "node:child_process"

/**
 * The pinned vscode protocol library is loaded only when a server is actually
 * started. Declaring it as a production dependency is mandatory, but loading it
 * lazily keeps the Core package importable from a half-installed worktree (the
 * OpenCode no-dependency fallback contract); an unavailable library then fails
 * that one LSP operation closed instead of breaking the host adapter.
 */
let vscodeModule
async function loadVscode() {
  if (!vscodeModule) vscodeModule = await import("vscode-jsonrpc/node")
  return vscodeModule
}

export const PROTOCOL_ERROR_CODES = Object.freeze({
  FRAME_TOO_LARGE: "ERR_LSP_FRAME_TOO_LARGE",
  HEADER_INVALID: "ERR_LSP_HEADER_INVALID",
  SPAWN_FAILED: "ERR_LSP_SPAWN_FAILED",
  CONNECTION_CLOSED: "ERR_LSP_CONNECTION_CLOSED",
})

export class LspProtocolError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = "LspProtocolError"
    this.code = code
    Object.assign(this, details)
  }
}

export class BoundedMessageReader {
  /**
   * Incremental framing reader. Header bytes are scanned one byte at a time
   * into a fixed bounded buffer, a declared body is allocated only after its
   * Content-Length is validated, and body/remainder bytes are copied directly
   * from the received chunk queue. Nothing concatenates an unbounded chunk, so
   * an oversized or fragmented frame cannot cause a large copy before rejection.
   */
  constructor(stream, { headerBytes, frameBytes }) {
    this.headerLimit = headerBytes
    this.frameBytes = frameBytes
    this.queue = []
    this.queueOffset = 0
    this.available = 0
    this.state = "header"
    this.header = Buffer.alloc(headerBytes + 4)
    this.headerLength = 0
    this.body = null
    this.bodyOffset = 0
    this.failed = false
    this.disposed = false
    this.bodyAllocations = 0
    this.largestBodyAllocation = 0
    this.dataListeners = new Set()
    this.errorListeners = new Set()
    this.closeListeners = new Set()
    this.partialListeners = new Set()
    stream.on("data", (chunk) => this.onChunk(chunk))
    stream.on("error", (error) => this.fireError(error))
    stream.on("close", () => this.fireClose())
  }

  listen(callback) {
    this.dataListeners.add(callback)
  }

  onData(callback) {
    this.dataListeners.add(callback)
    return { dispose: () => this.dataListeners.delete(callback) }
  }

  onError(callback) {
    this.errorListeners.add(callback)
    return { dispose: () => this.errorListeners.delete(callback) }
  }

  onClose(callback) {
    this.closeListeners.add(callback)
    return { dispose: () => this.closeListeners.delete(callback) }
  }

  onPartialMessage(callback) {
    this.partialListeners.add(callback)
    return { dispose: () => this.partialListeners.delete(callback) }
  }

  /** Observable bounds evidence used by the regression tests. */
  statistics() {
    return {
      bodyAllocations: this.bodyAllocations,
      largestBodyAllocation: this.largestBodyAllocation,
      queuedBytes: this.available,
    }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.queue.length = 0
    this.available = 0
    this.dataListeners.clear()
    this.errorListeners.clear()
    this.closeListeners.clear()
    this.partialListeners.clear()
  }

  fireError(error) {
    if (this.disposed) return
    for (const listener of this.errorListeners) listener(error)
  }

  fireClose() {
    if (this.disposed) return
    for (const listener of this.closeListeners) listener()
  }

  fail(code, message) {
    if (this.failed) return
    this.failed = true
    // Release retained chunk references immediately; a rejected oversized
    // frame must not keep a large remainder alive.
    this.queue.length = 0
    this.available = 0
    this.fireError(new LspProtocolError(code, message))
  }

  onChunk(chunk) {
    if (this.disposed || this.failed) return
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk
    if (buffer.length === 0) return
    this.queue.push(buffer)
    this.available += buffer.length
    this.process()
  }

  nextByte() {
    if (this.queue.length === 0) return -1
    const head = this.queue[0]
    const byte = head[this.queueOffset]
    this.queueOffset += 1
    this.available -= 1
    if (this.queueOffset >= head.length) {
      this.queue.shift()
      this.queueOffset = 0
    }
    return byte
  }

  copyInto(target, offset, maxBytes) {
    let written = 0
    while (written < maxBytes && this.queue.length > 0) {
      const head = this.queue[0]
      const take = Math.min(head.length - this.queueOffset, maxBytes - written)
      head.copy(target, offset + written, this.queueOffset, this.queueOffset + take)
      this.queueOffset += take
      this.available -= take
      written += take
      if (this.queueOffset >= head.length) {
        this.queue.shift()
        this.queueOffset = 0
      }
    }
    return written
  }

  headerEndsWithSeparator() {
    return (
      this.headerLength >= 4 &&
      this.header[this.headerLength - 4] === 13 &&
      this.header[this.headerLength - 3] === 10 &&
      this.header[this.headerLength - 2] === 13 &&
      this.header[this.headerLength - 1] === 10
    )
  }

  parseHeader() {
    const header = this.header.subarray(0, this.headerLength - 4).toString("ascii")
    let contentLength
    for (const line of header.split("\r\n")) {
      const colon = line.indexOf(":")
      if (colon <= 0) continue
      const name = line.slice(0, colon).trim().toLowerCase()
      const value = line.slice(colon + 1).trim()
      if (name === "content-length") {
        if (!/^\d+$/.test(value)) {
          this.fail(PROTOCOL_ERROR_CODES.HEADER_INVALID, "Content-Length is not a decimal number")
          return undefined
        }
        contentLength = Number(value)
      }
    }
    if (contentLength === undefined) {
      this.fail(PROTOCOL_ERROR_CODES.HEADER_INVALID, "Content-Length is missing")
      return undefined
    }
    // Validate the declared size before allocating the body buffer.
    if (contentLength > this.frameBytes) {
      this.fail(
        PROTOCOL_ERROR_CODES.FRAME_TOO_LARGE,
        "the JSON-RPC frame exceeds the configured bound"
      )
      return undefined
    }
    return contentLength
  }

  process() {
    while (!this.failed && !this.disposed) {
      if (this.state === "header") {
        const byte = this.nextByte()
        if (byte < 0) return
        if (this.headerLength >= this.header.length) {
          this.fail(
            PROTOCOL_ERROR_CODES.HEADER_INVALID,
            "the JSON-RPC header exceeds the configured bound"
          )
          return
        }
        this.header[this.headerLength] = byte
        this.headerLength += 1
        if (!this.headerEndsWithSeparator()) {
          if (this.headerLength >= this.header.length) {
            this.fail(
              PROTOCOL_ERROR_CODES.HEADER_INVALID,
              "the JSON-RPC header exceeds the configured bound"
            )
            return
          }
          continue
        }
        const contentLength = this.parseHeader()
        if (contentLength === undefined) return
        this.contentLength = contentLength
        this.body = Buffer.alloc(contentLength)
        this.bodyOffset = 0
        this.bodyAllocations += 1
        this.largestBodyAllocation = Math.max(this.largestBodyAllocation, contentLength)
        this.state = "body"
        this.headerLength = 0
        continue
      }

      const remaining = this.contentLength - this.bodyOffset
      if (remaining > 0) {
        const written = this.copyInto(this.body, this.bodyOffset, remaining)
        this.bodyOffset += written
        if (this.bodyOffset < this.contentLength) return
      }
      const body = this.body
      this.body = null
      this.state = "header"
      this.contentLength = 0
      let message
      try {
        message = JSON.parse(body.toString("utf8"))
      } catch {
        this.fail(PROTOCOL_ERROR_CODES.HEADER_INVALID, "the JSON-RPC body is not valid JSON")
        return
      }
      for (const listener of this.dataListeners) listener(message)
    }
  }
}

class BoundedMessageWriter {
  constructor(stream, { frameBytes }) {
    this.stream = stream
    this.frameBytes = frameBytes
    this.errorListeners = new Set()
    this.closeListeners = new Set()
    this.disposed = false
    stream.on("error", (error) => {
      for (const listener of this.errorListeners) listener(error)
    })
    stream.on("close", () => {
      for (const listener of this.closeListeners) listener()
    })
  }

  onError(callback) {
    this.errorListeners.add(callback)
    return { dispose: () => this.errorListeners.delete(callback) }
  }

  onClose(callback) {
    this.closeListeners.add(callback)
    return { dispose: () => this.closeListeners.delete(callback) }
  }

  write(message) {
    if (this.disposed) return Promise.reject(new Error("the LSP writer is disposed"))
    let body
    try {
      body = Buffer.from(JSON.stringify(message), "utf8")
    } catch {
      return Promise.reject(new Error("the LSP message is not JSON serializable"))
    }
    if (body.length > this.frameBytes) {
      const error = new LspProtocolError(
        PROTOCOL_ERROR_CODES.FRAME_TOO_LARGE,
        "the outgoing JSON-RPC frame exceeds the configured bound"
      )
      for (const listener of this.errorListeners) listener(error)
      return Promise.reject(error)
    }
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii")
    return new Promise((resolve, reject) => {
      this.stream.write(Buffer.concat([header, body]), (error) => {
        if (error) reject(error)
        else resolve()
      })
    })
  }

  end() {
    try {
      this.stream.end()
    } catch {
      // The stream is already closed.
    }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.errorListeners.clear()
    this.closeListeners.clear()
  }
}

const NULL_LOGGER = Object.freeze({
  error: () => {},
  warn: () => {},
  info: () => {},
  log: () => {},
})

function clientCapabilities() {
  return {
    general: { positionEncodings: ["utf-16"] },
    workspace: {
      applyEdit: false,
      workspaceEdit: { documentChanges: false, resourceOperations: [] },
      workspaceFolders: true,
      configuration: true,
      symbol: {
        symbolKind: { valueSet: Array.from({ length: 26 }, (_, index) => index + 1) },
      },
    },
    textDocument: {
      synchronization: { dynamicRegistration: false, willSave: false, didSave: false },
      publishDiagnostics: {
        relatedInformation: true,
        versionSupport: true,
        tagSupport: { valueSet: [1, 2] },
        codeDescriptionSupport: false,
        dataSupport: false,
      },
      diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
      hover: { contentFormat: ["markdown", "plaintext"] },
      definition: { linkSupport: true },
      typeDefinition: { linkSupport: true },
      implementation: { linkSupport: true },
      references: {},
      documentSymbol: {
        hierarchicalDocumentSymbolSupport: true,
        symbolKind: { valueSet: Array.from({ length: 26 }, (_, index) => index + 1) },
      },
    },
    window: { workDoneProgress: true, showMessage: {}, showDocument: { support: false } },
  }
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    let timer
    const finish = (exited) => {
      clearTimeout(timer)
      child.removeListener("exit", onExit)
      resolve(exited)
    }
    const onExit = () => finish(true)
    child.once("exit", onExit)
    timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref?.()
  })
}

/**
 * Spawn one language server and expose a bounded, cancellable client. The
 * caller owns the restricted environment; argv is used exactly as provided.
 */
export async function createProtocolClient({
  command,
  args,
  cwd,
  env,
  limits,
  rootUri,
  workspaceName = "workspace",
  initializationOptions = {},
  onNotification,
}) {
  const { CancellationTokenSource, ResponseError, createMessageConnection } = await loadVscode()
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
  })
  const reader = new BoundedMessageReader(child.stdout, {
    headerBytes: limits.headerBytes,
    frameBytes: limits.frameBytes,
  })
  const writer = new BoundedMessageWriter(child.stdin, { frameBytes: limits.frameBytes })
  const connection = createMessageConnection(reader, writer, NULL_LOGGER)

  let failure
  let stderr = Buffer.alloc(0)
  let spawnError
  let disposed = false
  const failureWaiters = new Set()

  function fail(code, message) {
    if (failure) return
    failure = { code, message }
    const error = new LspProtocolError(code, message)
    for (const reject of [...failureWaiters]) reject(error)
    failureWaiters.clear()
  }

  const stderrLimit = limits.stderrBytes
  child.stderr.on("data", (chunk) => {
    stderr = Buffer.concat([stderr, Buffer.from(chunk)])
    if (stderr.length > stderrLimit) stderr = stderr.subarray(stderr.length - stderrLimit)
  })
  child.on("error", (error) => {
    spawnError = error
    fail(PROTOCOL_ERROR_CODES.SPAWN_FAILED, "the language server process could not be started")
  })
  child.on("close", () => {
    if (!disposed) fail("server_error", "the language server connection closed")
  })
  reader.onError((error) => {
    if (error?.code === PROTOCOL_ERROR_CODES.FRAME_TOO_LARGE) {
      fail("frame_too_large", "the language server sent a frame larger than the configured bound")
    } else {
      fail("server_error", "the language server connection failed")
    }
  })

  let initialized = false

  connection.onNotification((method, params) => {
    if (method === "window/logMessage" || method === "window/showMessage") return
    if (typeof onNotification === "function") onNotification(method, params)
  })

  connection.onRequest((method, params) => {
    switch (method) {
      case "workspace/configuration":
        return Array.isArray(params?.items) ? params.items.map(() => ({})) : []
      case "workspace/workspaceFolders":
        return rootUri ? [{ uri: rootUri, name: workspaceName }] : []
      case "client/registerCapability":
      case "client/unregisterCapability":
      case "window/workDoneProgress/create":
      case "window/showMessageRequest":
        return null
      case "workspace/applyEdit":
        // Read-only Task 9 surface: never apply a server-originated edit.
        return { applied: false, failureReason: "unsupported" }
      default: {
        const error = new Error("Method not found")
        error.code = -32601
        throw error
      }
    }
  })
  connection.listen()

  function protocolFailure() {
    if (!failure) return undefined
    return new LspProtocolError(failure.code, failure.message)
  }

  async function sendRequest(method, params, { signal, timeoutMs } = {}) {
    const pendingFailure = protocolFailure()
    if (pendingFailure) throw pendingFailure
    if (spawnError) {
      throw new LspProtocolError(
        PROTOCOL_ERROR_CODES.SPAWN_FAILED,
        "the language server process could not be started"
      )
    }
    if (signal?.aborted) {
      const error = new Error("Request cancelled")
      error.code = "cancelled"
      throw error
    }
    const source = new CancellationTokenSource()
    let timedOut = false
    let aborted = false
    let rejectAbort
    const abortPromise = new Promise((_, reject) => {
      rejectAbort = reject
    })
    const onAbort = () => {
      aborted = true
      source.cancel()
      const cancelled = new Error("Request cancelled")
      cancelled.code = "cancelled"
      rejectAbort(cancelled)
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true })
    let timer
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        source.cancel()
        reject(new LspProtocolError("timeout", "the language server did not answer in time"))
      }, timeoutMs)
      timer.unref?.()
    })
    let rejectFailure
    const failurePromise = new Promise((_, reject) => {
      rejectFailure = reject
      failureWaiters.add(reject)
    })
    try {
      return await Promise.race([
        connection.sendRequest(method, params, source.token),
        timeoutPromise,
        abortPromise,
        failurePromise,
      ])
    } catch (error) {
      if (timedOut)
        throw new LspProtocolError("timeout", "the language server did not answer in time")
      if (aborted || error?.code === -32800 || error?.name === "CancellationError") {
        const cancelled = new Error("Request cancelled")
        cancelled.code = "cancelled"
        throw cancelled
      }
      if (error instanceof ResponseError) {
        if (error.code === -32801) {
          const stale = new Error("the document changed while the request was in flight")
          stale.code = "stale_document"
          throw stale
        }
        if (error.code === -32601) {
          const unsupported = new Error("the language server does not support this request")
          unsupported.code = "unsupported"
          throw unsupported
        }
        const failureError = new Error(
          typeof error.message === "string" && error.message.length > 0
            ? error.message
            : "the language server rejected the request"
        )
        failureError.code = "server_error"
        throw failureError
      }
      if (error instanceof LspProtocolError) throw error
      const closed = new Error("the language server connection closed")
      closed.code = "server_error"
      throw closed
    } finally {
      clearTimeout(timer)
      failureWaiters.delete(rejectFailure)
      if (signal) signal.removeEventListener("abort", onAbort)
      source.dispose()
    }
  }

  async function initialize({ timeoutMs, signal }) {
    const result = await sendRequest(
      "initialize",
      {
        processId: process.pid,
        clientInfo: { name: "omagents", version: "1" },
        ...(rootUri ? { rootUri } : {}),
        ...(rootUri ? { workspaceFolders: [{ uri: rootUri, name: workspaceName }] } : {}),
        capabilities: clientCapabilities(),
        initializationOptions,
      },
      { timeoutMs, signal }
    )
    initialized = true
    try {
      connection.sendNotification("initialized", {})
    } catch {
      // The connection may have closed immediately after initialize.
    }
    return result ?? {}
  }

  async function shutdown() {
    if (disposed) return
    disposed = true
    try {
      if (initialized && child.exitCode === null) {
        try {
          await Promise.race([
            connection.sendRequest("shutdown", null),
            new Promise((_, reject) =>
              setTimeout(
                () => reject(new Error("shutdown timeout")),
                limits.shutdownGraceMs
              ).unref?.()
            ),
          ])
        } catch {
          // A failed shutdown still falls through to exit and signals.
        }
        try {
          connection.sendNotification("exit")
        } catch {
          // The connection may already be closed.
        }
      }
    } finally {
      if (!(await waitForExit(child, limits.shutdownExitMs))) {
        try {
          child.kill("SIGTERM")
        } catch {
          // The process already exited.
        }
        if (!(await waitForExit(child, 5000))) {
          try {
            child.kill("SIGKILL")
          } catch {
            // The process already exited.
          }
          await waitForExit(child, 1000)
        }
      }
      // Release the parent's handles unconditionally: a child that refuses to
      // die (or an orphaned grandchild holding the pipes) must never keep the
      // parent's event loop alive, and the parent must never keep waiting on a
      // process it already signalled.
      for (const stream of [child.stdout, child.stderr]) {
        try {
          stream?.destroy()
        } catch {
          // The stream is already closed.
        }
      }
      child.unref?.()
      try {
        connection.dispose()
      } catch {
        // The connection is already closed.
      }
      reader.dispose()
      writer.dispose()
      writer.end()
      try {
        child.stdin?.destroy()
      } catch {
        // The stdin side is already closed.
      }
    }
  }

  return Object.freeze({
    child,
    initialize,
    request: sendRequest,
    notify(method, params) {
      if (disposed) return
      try {
        connection.sendNotification(method, params)
      } catch {
        // A notification to a closed connection is not a request failure.
      }
    },
    shutdown,
    failure: () => protocolFailure(),
    stderrBytes: () => stderr.length,
    initialized: () => initialized,
  })
}
