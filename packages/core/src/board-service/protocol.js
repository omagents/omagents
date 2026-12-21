import { randomUUID } from "node:crypto"

export const BOARD_SERVICE_JSONRPC_VERSION = "2.0"
export const BOARD_SERVICE_MAX_FRAME_BYTES = 8 * 1024 * 1024

function protocolError(code, message, data) {
  const error = new Error(message)
  error.code = code
  if (data !== undefined) error.data = data
  return error
}

function publicFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "ERR_BOARD_SERVICE_REQUEST"
  const message =
    typeof error?.message === "string" ? error.message : "Board Service request failed"
  return {
    code: -32000,
    message,
    data: {
      code,
      ...(error?.details !== undefined ? { details: error.details } : {}),
    },
  }
}

/**
 * One newline-delimited JSON-RPC 2.0 peer. Both ends may issue requests: the
 * service uses this for host-native reconciliation and research start barriers.
 * Frames are bounded and every response is correlated with an opaque id.
 */
export function createBoardServicePeer(
  socket,
  {
    protocol,
    profileId,
    token,
    service,
    timeoutMs = 15000,
    onRequest,
    onNotification,
    onClose,
  } = {}
) {
  const pending = new Map()
  let buffer = ""
  let closed = false

  const closeWithError = (error) => {
    if (closed) return
    closed = true
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer)
      pending.delete(id)
      entry.reject(error)
    }
    onClose?.(error)
  }

  const send = (message) => {
    if (closed || socket.destroyed) return false
    const encoded = JSON.stringify(message)
    if (Buffer.byteLength(encoded, "utf8") > BOARD_SERVICE_MAX_FRAME_BYTES) {
      throw protocolError("ERR_BOARD_SERVICE_FRAME", "Board Service frame is too large")
    }
    socket.write(`${encoded}\n`)
    return true
  }

  const responseIdentity = () => ({
    jsonrpc: BOARD_SERVICE_JSONRPC_VERSION,
    protocol,
    ...(service === undefined ? {} : { service }),
  })

  const settleResponse = (message) => {
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    clearTimeout(entry.timer)
    if (
      message.jsonrpc !== BOARD_SERVICE_JSONRPC_VERSION ||
      message.protocol !== protocol ||
      (entry.service !== undefined &&
        (message.service?.serviceId !== entry.service.serviceId ||
          message.service?.pid !== entry.service.pid))
    ) {
      entry.reject(
        protocolError("ERR_BOARD_SERVICE_RESPONSE", "Board Service response identity mismatch")
      )
      return
    }
    if (message.error !== undefined) {
      const error = protocolError(
        message.error?.data?.code ?? "ERR_BOARD_SERVICE_RESPONSE",
        message.error?.message ?? "Board Service request failed",
        message.error?.data
      )
      if (message.error?.data?.details !== undefined) {
        error.details = message.error.data.details
      }
      entry.reject(error)
      return
    }
    entry.resolve(message.result)
  }

  const accept = async (message) => {
    if (message?.jsonrpc !== BOARD_SERVICE_JSONRPC_VERSION || message.protocol !== protocol) {
      throw protocolError(
        "ERR_BOARD_SERVICE_PROTOCOL",
        "Unsupported Board Service JSON-RPC version"
      )
    }
    if (message.id !== undefined && typeof message.method === "string") {
      if (message.profileId !== profileId || message.token !== token) {
        throw protocolError("ERR_BOARD_SERVICE_AUTH", "Board Service authorization failed")
      }
      let result
      let failure
      try {
        if (typeof onRequest !== "function") {
          throw protocolError("ERR_BOARD_SERVICE_METHOD", `Unknown method: ${message.method}`)
        }
        result = await onRequest(message.method, message.params, message)
      } catch (error) {
        failure = error
      }
      if (failure) {
        send({ ...responseIdentity(), id: message.id, error: publicFailure(failure) })
      } else {
        send({ ...responseIdentity(), id: message.id, result: result ?? null })
      }
      return
    }
    if (typeof message.method === "string") {
      await onNotification?.(message.method, message.params, message)
      return
    }
    if (message.id !== undefined) settleResponse(message)
  }

  socket.setEncoding("utf8")
  socket.on("data", (chunk) => {
    buffer += chunk
    if (
      Buffer.byteLength(buffer, "utf8") > BOARD_SERVICE_MAX_FRAME_BYTES &&
      !buffer.includes("\n")
    ) {
      socket.destroy()
      closeWithError(protocolError("ERR_BOARD_SERVICE_FRAME", "Board Service frame is too large"))
      return
    }
    while (true) {
      const newline = buffer.indexOf("\n")
      if (newline < 0) break
      const frame = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (frame.length === 0) continue
      let message
      try {
        message = JSON.parse(frame)
      } catch {
        closeWithError(protocolError("ERR_BOARD_SERVICE_RESPONSE", "Invalid Board Service JSON"))
        socket.destroy()
        return
      }
      Promise.resolve(accept(message)).catch((error) => {
        closeWithError(error)
        socket.destroy()
      })
    }
  })
  socket.on("error", (error) => closeWithError(error))
  socket.on("close", () =>
    closeWithError(protocolError("ERR_BOARD_SERVICE_CLOSED", "Board Service connection closed"))
  )

  return {
    request(method, params, { timeout = timeoutMs } = {}) {
      if (closed || socket.destroyed) {
        return Promise.reject(
          protocolError("ERR_BOARD_SERVICE_CLOSED", "Board Service connection is closed")
        )
      }
      const id = randomUUID()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(protocolError("ERR_BOARD_SERVICE_TIMEOUT", `Board Service ${method} timed out`))
        }, timeout)
        timer.unref?.()
        pending.set(id, { resolve, reject, timer, service })
        try {
          send({
            ...responseIdentity(),
            id,
            profileId,
            token,
            method,
            ...(params === undefined ? {} : { params }),
          })
        } catch (error) {
          clearTimeout(timer)
          pending.delete(id)
          reject(error)
        }
      })
    },
    notify(method, params) {
      return send({ ...responseIdentity(), method, ...(params === undefined ? {} : { params }) })
    },
    close() {
      closeWithError(protocolError("ERR_BOARD_SERVICE_CLOSED", "Board Service connection closed"))
      socket.destroy()
    },
    get closed() {
      return closed
    },
  }
}
