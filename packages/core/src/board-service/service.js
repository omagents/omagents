import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import fs from "node:fs/promises"
import net from "node:net"

import { cleanupBoardServiceResidue, readJsonFile, writeJsonFileAtomic } from "./files.js"
import { acquireBoardServiceKernelLock } from "./kernel-lock.js"
import {
  BOARD_SERVICE_PROTOCOL,
  BOARD_SERVICE_SCHEMA_VERSION,
  resolveBoardServicePaths,
} from "./paths.js"
import { classifyBoardServiceRecovery } from "./recovery.js"

const MAX_HANDSHAKE_BYTES = 16 * 1024

function tokenDigest(token) {
  return createHash("sha256").update(token).digest()
}

function tokensEqual(left, right) {
  return typeof left === "string" && timingSafeEqual(tokenDigest(left), tokenDigest(right))
}

function errorResponse(code, message) {
  return {
    protocol: BOARD_SERVICE_PROTOCOL,
    error: { code, message },
  }
}

/**
 * Run the sole service candidate that acquired the profile's kernel lock.
 * Board mutations are intentionally not opened in Task 1; this process is the
 * exclusive lifecycle/queue owner to which the later Board RPC is attached.
 */
export async function runBoardService({
  profileRoot,
  startRequestId = "",
  platform = process.platform,
} = {}) {
  const paths = resolveBoardServicePaths(profileRoot, { platform })
  const lock = await acquireBoardServiceKernelLock({ lockPath: paths.lockPath, platform })
  if (!lock.owned) return { status: "not_owner" }

  let previous
  try {
    previous = await readJsonFile(paths.lifecyclePath)
  } catch (error) {
    previous = error?.code === "ENOENT" ? null : { unreadable: true }
  }
  const recovery = classifyBoardServiceRecovery(previous)
  const serviceId = randomUUID()
  const token = randomBytes(32).toString("hex")
  const startedAt = new Date().toISOString()
  const status = {
    protocol: BOARD_SERVICE_PROTOCOL,
    schemaVersion: BOARD_SERVICE_SCHEMA_VERSION,
    profileId: paths.profileId,
    serviceId,
    pid: process.pid,
    startRequestId,
    processModel: "user-child",
    lockMechanism: lock.mechanism,
    mutationAdmission: recovery.requiresReconciliation ? "recovery_required" : "exclusive",
    recovery,
  }

  let server
  try {
    await cleanupBoardServiceResidue(paths, { platform })
    await writeJsonFileAtomic(paths.lifecyclePath, {
      schemaVersion: BOARD_SERVICE_SCHEMA_VERSION,
      protocol: BOARD_SERVICE_PROTOCOL,
      profileId: paths.profileId,
      serviceId,
      pid: process.pid,
      startRequestId,
      state: "running",
      startedAt,
      recovery,
    })

    let requestShutdown = () => {}
    server = net.createServer((socket) => {
      socket.setEncoding("utf8")
      socket.setTimeout(5000, () => socket.destroy())
      let buffer = ""
      let handled = false

      socket.on("data", (chunk) => {
        if (handled) return
        buffer += chunk
        if (buffer.length > MAX_HANDSHAKE_BYTES) {
          handled = true
          socket.destroy()
          return
        }
        const newline = buffer.indexOf("\n")
        if (newline < 0) return
        handled = true

        let message
        try {
          message = JSON.parse(buffer.slice(0, newline))
        } catch {
          socket.end(
            `${JSON.stringify(errorResponse("ERR_BOARD_SERVICE_REQUEST", "Invalid JSON"))}\n`
          )
          return
        }

        if (
          message?.protocol !== BOARD_SERVICE_PROTOCOL ||
          message?.profileId !== paths.profileId ||
          !tokensEqual(message?.token, token)
        ) {
          socket.end(
            `${JSON.stringify(errorResponse("ERR_BOARD_SERVICE_AUTH", "Board Service authorization failed"))}\n`
          )
          return
        }

        if (message?.method === "shutdown") {
          socket.end(`${JSON.stringify({ ...status, stopping: true })}\n`)
          requestShutdown()
          return
        }
        if (message?.method !== "status") {
          socket.end(
            `${JSON.stringify(errorResponse("ERR_BOARD_SERVICE_REQUEST", "Unsupported method"))}\n`
          )
          return
        }
        socket.end(`${JSON.stringify(status)}\n`)
      })
    })

    const completion = new Promise((resolve, reject) => {
      server.once("close", () => {
        ;(async () => {
          let failure
          try {
            await writeJsonFileAtomic(paths.lifecyclePath, {
              schemaVersion: BOARD_SERVICE_SCHEMA_VERSION,
              protocol: BOARD_SERVICE_PROTOCOL,
              profileId: paths.profileId,
              serviceId,
              pid: process.pid,
              startRequestId,
              state: "stopped",
              startedAt,
              stoppedAt: new Date().toISOString(),
              recovery,
            })
          } catch (error) {
            failure = error
          }
          await fs.rm(paths.endpointPath, { force: true }).catch(() => {})
          if (platform !== "win32") await fs.rm(paths.socketPath, { force: true }).catch(() => {})
          try {
            await lock.release()
          } catch (error) {
            failure ??= error
          }
          if (failure) reject(failure)
          else resolve({ status: "stopped", serviceId })
        })().catch(reject)
      })
      requestShutdown = () => {
        if (server.listening) server.close()
      }
    })

    await new Promise((resolve, reject) => {
      const onError = (error) => reject(error)
      server.once("error", onError)
      server.listen(paths.socketPath, () => {
        server.off("error", onError)
        resolve()
      })
    })
    if (platform !== "win32") await fs.chmod(paths.socketPath, 0o600)

    await writeJsonFileAtomic(paths.endpointPath, {
      ...status,
      socketPath: paths.socketPath,
      token,
    })

    const onSignal = () => requestShutdown()
    process.once("SIGTERM", onSignal)
    process.once("SIGINT", onSignal)
    try {
      return await completion
    } finally {
      process.off("SIGTERM", onSignal)
      process.off("SIGINT", onSignal)
    }
  } catch (error) {
    // A failed start after the running record is durable remains crash-unknown
    // on the next attempt. No Board effect is reclassified or retried here.
    await fs.rm(paths.endpointPath, { force: true }).catch(() => {})
    if (platform !== "win32") await fs.rm(paths.socketPath, { force: true }).catch(() => {})
    await lock.release().catch(() => {})
    throw error
  }
}
