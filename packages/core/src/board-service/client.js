import { randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import net from "node:net"
import { fileURLToPath } from "node:url"

import { buildRestrictedEnv } from "../env.js"
import { readJsonFile } from "./files.js"
import { BOARD_SERVICE_PROTOCOL, resolveBoardServicePaths } from "./paths.js"

const serviceEntry = fileURLToPath(new URL("./process.js", import.meta.url))
const pendingStarts = new Map()
const UNAVAILABLE_CODES = new Set(["ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT"])

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function serviceError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

async function readEndpoint(paths) {
  let endpoint
  try {
    endpoint = await readJsonFile(paths.endpointPath)
  } catch {
    return null
  }
  const valid =
    endpoint?.protocol === BOARD_SERVICE_PROTOCOL &&
    endpoint?.profileId === paths.profileId &&
    endpoint?.socketPath === paths.socketPath &&
    typeof endpoint?.serviceId === "string" &&
    Number.isInteger(endpoint?.pid) &&
    endpoint.pid > 0 &&
    typeof endpoint?.token === "string"
  return valid ? endpoint : null
}

function request(endpoint, method, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false
    let buffer = ""
    const socket = net.createConnection(endpoint.socketPath)
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => finish(null, null), timeoutMs)

    socket.setEncoding("utf8")
    socket.on("connect", () => {
      socket.write(
        `${JSON.stringify({
          protocol: BOARD_SERVICE_PROTOCOL,
          profileId: endpoint.profileId,
          token: endpoint.token,
          method,
        })}\n`
      )
    })
    socket.on("data", (chunk) => {
      buffer += chunk
      if (buffer.length > 64 * 1024) {
        finish(serviceError("ERR_BOARD_SERVICE_RESPONSE", "Board Service response is too large"))
        return
      }
      const newline = buffer.indexOf("\n")
      if (newline < 0) return
      let response
      try {
        response = JSON.parse(buffer.slice(0, newline))
      } catch {
        finish(serviceError("ERR_BOARD_SERVICE_RESPONSE", "Invalid Board Service response"))
        return
      }
      if (response?.error) {
        const error = serviceError(
          response.error.code ?? "ERR_BOARD_SERVICE_RESPONSE",
          response.error.message ?? "Board Service request failed"
        )
        finish(error)
        return
      }
      if (
        response?.protocol !== BOARD_SERVICE_PROTOCOL ||
        response?.profileId !== endpoint.profileId ||
        response?.serviceId !== endpoint.serviceId ||
        response?.pid !== endpoint.pid
      ) {
        finish(serviceError("ERR_BOARD_SERVICE_RESPONSE", "Board Service identity mismatch"))
        return
      }
      finish(null, response)
    })
    socket.on("error", (error) => {
      if (UNAVAILABLE_CODES.has(error?.code)) finish(null, null)
      else finish(error)
    })
    socket.on("close", () => finish(null, null))
  })
}

/** Connect first. Missing, stale, and refused endpoints are not liveness. */
export async function connectBoardService({ profileRoot, timeoutMs = 500 } = {}) {
  const paths = resolveBoardServicePaths(profileRoot)
  const endpoint = await readEndpoint(paths)
  if (!endpoint) return null
  return request(endpoint, "status", timeoutMs)
}

export async function stopBoardService({ profileRoot, timeoutMs = 5000 } = {}) {
  const paths = resolveBoardServicePaths(profileRoot)
  const endpoint = await readEndpoint(paths)
  if (!endpoint) return null
  const response = await request(endpoint, "shutdown", Math.min(timeoutMs, 1000))
  if (!response) return null

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(endpoint.pid, 0)
    } catch (error) {
      if (error?.code === "ESRCH") return response
      if (error?.code !== "EPERM") throw error
    }
    await delay(20)
  }
  throw serviceError("ERR_BOARD_SERVICE_STOP", "Board Service did not stop before the deadline")
}

async function ensureFresh({ profileRoot, timeoutMs, spawnImpl, execPath, env }) {
  const paths = resolveBoardServicePaths(profileRoot)
  const startRequestId = randomUUID()
  const childEnvironment = buildRestrictedEnv({ base: env }).env
  let spawnFailure
  let candidateExit
  const child = spawnImpl(
    execPath,
    [serviceEntry, "--profile-root", paths.profileRoot, "--start-request-id", startRequestId],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      shell: false,
      env: childEnvironment,
    }
  )
  child.once("error", (error) => {
    spawnFailure = error
  })
  child.once("exit", (code, signal) => {
    candidateExit = { code, signal }
  })
  child.unref()

  const deadline = Date.now() + timeoutMs
  let reusableStatus
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now()
    const status = await connectBoardService({
      profileRoot: paths.profileRoot,
      timeoutMs: Math.max(1, Math.min(250, remaining)),
    })
    if (status?.startRequestId === startRequestId) {
      return { ...status, started: true, reused: false }
    }
    if (status) reusableStatus = status

    // Reusing another winner is not enough: this call's candidate must also
    // have lost and exited. Otherwise it can run after the winner stops,
    // acquire the released lock, and become an untracked replacement service.
    if (reusableStatus && (spawnFailure || candidateExit)) {
      return { ...reusableStatus, started: false, reused: true }
    }
    if (spawnFailure) throw spawnFailure
    if (candidateExit && candidateExit.code !== 0) {
      throw serviceError(
        "ERR_BOARD_SERVICE_START_FAILED",
        `Board Service candidate exited with code ${candidateExit.code}`
      )
    }
    await delay(Math.min(25, Math.max(1, deadline - Date.now())))
  }
  throw serviceError("ERR_BOARD_SERVICE_START_TIMEOUT", "Board Service startup timed out")
}

/**
 * Reuse a live per-profile service or race one ordinary detached child. Every
 * loser observes SQLITE_BUSY and exits without touching residue. A reusing
 * client waits for both the winner's endpoint and its own candidate's exit.
 */
export function ensureBoardService({
  profileRoot,
  timeoutMs = 15000,
  spawnImpl = spawn,
  execPath = process.execPath,
  env = process.env,
} = {}) {
  const paths = resolveBoardServicePaths(profileRoot)
  const existing = pendingStarts.get(paths.profileRoot)
  if (existing) return existing

  const pending = (async () => {
    const connected = await connectBoardService({ profileRoot: paths.profileRoot })
    if (connected) return { ...connected, started: false, reused: true }
    return ensureFresh({ profileRoot: paths.profileRoot, timeoutMs, spawnImpl, execPath, env })
  })()
  pendingStarts.set(paths.profileRoot, pending)
  return pending.finally(() => {
    if (pendingStarts.get(paths.profileRoot) === pending) pendingStarts.delete(paths.profileRoot)
  })
}
