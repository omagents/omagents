import { randomBytes, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import net from "node:net"

import { cleanupBoardServiceResidue, readJsonFile, writeJsonFileAtomic } from "./files.js"
import { acquireBoardServiceKernelLock } from "./kernel-lock.js"
import {
  BOARD_SERVICE_LOOPBACK,
  BOARD_SERVICE_PROTOCOL,
  BOARD_SERVICE_SCHEMA_VERSION,
  isBoardServiceLoopbackAddress,
  resolveBoardServicePaths,
} from "./paths.js"
import { createBoardServicePeer } from "./protocol.js"
import { classifyBoardServiceRecovery } from "./recovery.js"
import { createBoardServiceRuntime } from "./runtime.js"

/**
 * Run the sole service candidate that acquired the profile kernel lock. The
 * Board, artifact store, research registration, and LSP pool are created only
 * in this process; clients never receive a durable-store handle.
 */
export async function runBoardService({
  profileRoot,
  startRequestId = "",
  platform = process.platform,
} = {}) {
  const paths = resolveBoardServicePaths(profileRoot)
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
  let runtime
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
    await cleanupBoardServiceResidue(paths)
    runtime = await createBoardServiceRuntime({ profileRoot: paths.profileRoot, recovery })
    if (!runtime.board) status.mutationAdmission = "recovery_required"
    status.board = runtime.board ? "durable" : "unavailable"
    // Board/persistence diagnostics travel with every status response so a
    // client reports the same degradation the service is acting on instead of
    // carrying a second, divergent health model.
    const readStatus = () => ({ ...status, diagnostics: runtime?.readDiagnostics?.() ?? [] })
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

    const connections = new Set()
    let requestShutdown = () => {}
    server = net.createServer((socket) => {
      // The endpoint is published in a 0700 directory, but a listener on
      // loopback is reachable by every local process regardless of that mode.
      // Reject anything that is not a loopback peer before reading a frame.
      if (!isBoardServiceLoopbackAddress(socket.remoteAddress)) {
        socket.destroy()
        return
      }
      const writers = new Map()
      let subscribed = false
      const peer = createBoardServicePeer(socket, {
        protocol: BOARD_SERVICE_PROTOCOL,
        profileId: paths.profileId,
        token,
        service: { serviceId, pid: process.pid },
        timeoutMs: 5000,
        onRequest: async (method, params) => {
          if (method === "status") return readStatus()
          if (method === "board.subscribe") {
            // Validate the management invocation before attaching a listener.
            await runtime.execute("board.snapshot", params, { peer, writers })
            subscribed = true
            return { subscribed: true }
          }
          if (method === "shutdown") {
            setImmediate(() => requestShutdown())
            return { ...readStatus(), stopping: true }
          }
          return runtime.execute(method, params, { peer, writers })
        },
        onClose: () => {
          connections.delete(connection)
          subscribed = false
          runtime?.releaseResearchWriter?.(connection.peer)
          for (const writer of writers.values()) {
            Promise.resolve(writer.abort?.()).catch(() => {})
          }
          writers.clear()
        },
      })
      const connection = {
        socket,
        peer,
        writers,
        get subscribed() {
          return subscribed
        },
      }
      connections.add(connection)
      socket.setTimeout(0)
    })

    const unsubscribe = runtime.board?.subscribe((event) => {
      // Every connected client keeps a revisioned mirror of the canonical Board,
      // so a mutation by one client must refresh all of them. Delivery
      // subscriptions (`subscribed`) only gate model-facing notices, not the
      // mirror: a stale mirror would be a read-correctness bug.
      for (const connection of connections) {
        if (connection.peer.closed) continue
        connection.peer.notify("board.changed", {
          revision: event?.revision,
          ...(event?.jobId === undefined ? {} : { jobId: event.jobId }),
        })
      }
    })

    const completion = new Promise((resolve, reject) => {
      server.once("close", () => {
        ;(async () => {
          let failure
          unsubscribe?.()
          try {
            await runtime.close()
          } catch (error) {
            failure = error
          }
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
            failure ??= error
          }
          await fs.rm(paths.endpointPath, { force: true }).catch(() => {})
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
        if (!server.listening) return
        server.close()
        for (const connection of connections) connection.socket.destroy()
      }
    })

    await new Promise((resolve, reject) => {
      const onError = (error) => reject(error)
      server.once("error", onError)
      // Port 0 lets the kernel pick a free loopback port, so two profiles never
      // collide and a stale endpoint cannot steal a live port.
      server.listen(0, BOARD_SERVICE_LOOPBACK, () => {
        server.off("error", onError)
        resolve()
      })
    })
    const address = server.address()
    const port = typeof address === "object" && address !== null ? address.port : 0
    if (!Number.isInteger(port) || port <= 0) {
      throw new Error("The Board Service did not obtain a loopback port")
    }

    await writeJsonFileAtomic(paths.endpointPath, {
      ...status,
      host: BOARD_SERVICE_LOOPBACK,
      port,
      token,
    })

    const onSignal = () => requestShutdown()
    process.once("SIGTERM", onSignal)
    process.once("SIGINT", onSignal)

    // On-demand services must not accumulate forever: exit after an idle
    // period with no clients, or as soon as the profile directory is gone
    // (for example a removed temporary test profile). A later client simply
    // starts a fresh service.
    const configuredIdle = Number(process.env.OMAGENTS_BOARD_SERVICE_IDLE_MS)
    const idleMs = Number.isFinite(configuredIdle) && configuredIdle > 0 ? configuredIdle : 30000
    let idleSince = Date.now()
    const idleTimer = setInterval(() => {
      if (connections.size > 0) {
        idleSince = Date.now()
        return
      }
      const profileMissing = !existsSync(paths.profileRoot)
      if (profileMissing || Date.now() - idleSince >= idleMs) requestShutdown()
    }, 1000)
    idleTimer.unref?.()
    try {
      return await completion
    } finally {
      clearInterval(idleTimer)
      process.off("SIGTERM", onSignal)
      process.off("SIGINT", onSignal)
    }
  } catch (error) {
    // A failed start after the running record is durable remains crash-unknown
    // on the next attempt. No Board effect is reclassified or retried here.
    await runtime?.close().catch(() => {})
    await fs.rm(paths.endpointPath, { force: true }).catch(() => {})
    await lock.release().catch(() => {})
    throw error
  }
}
