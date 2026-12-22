import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import { ensureBoardService, stopBoardService } from "../src/board-service/index.js"

const fixturePath = fileURLToPath(
  new URL("./fixtures/board-service-pi-process.js", import.meta.url)
)

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

/**
 * One independent OS process running the real Pi adapter. Nothing is shared with
 * the test process except the profile directory, the filesystem, and the Board
 * Service socket: this is the actual multi-terminal case.
 */
function startHost(profileRoot, description, launchKey) {
  const child = spawn(process.execPath, [fixturePath, profileRoot, description, launchKey], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: { ...process.env, OMAGENTS_BOARD_SERVICE_IDLE_MS: "60000" },
  })
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  const messages = []
  const waiters = []
  let stderr = ""
  const exit = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }))
  })
  const rl = readline.createInterface({ input: child.stdout })
  rl.on("line", (line) => {
    if (line.trim().length === 0) return
    messages.push(JSON.parse(line))
    for (const waiter of [...waiters]) waiter()
  })
  child.stderr.on("data", (chunk) => {
    stderr += chunk
  })

  async function waitForPhase(phase, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const found = messages.find((message) => message.phase === phase)
      if (found) return found
      const remaining = deadline - Date.now()
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, Math.min(50, remaining))
        waiters.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    throw new Error(`host ${description} never reported ${phase}: ${stderr}`)
  }

  let stopPromise
  return {
    child,
    waitForPhase,
    send(command) {
      child.stdin.write(`${command}\n`)
    },
    get stderr() {
      return stderr
    },
    stop() {
      // Idempotent: the test body and the fixture cleanup both stop the host.
      stopPromise ??= (async () => {
        this.send("done")
        let timer
        const outcome = await Promise.race([
          exit,
          new Promise((resolve) => {
            timer = setTimeout(() => resolve({ code: null, signal: "timeout" }), 20000)
            timer.unref?.()
          }),
        ]).finally(() => clearTimeout(timer))
        if (outcome.code !== 0 && processAlive(child.pid)) child.kill("SIGKILL")
        rl.close()
        return outcome
      })()
      return stopPromise
    },
  }
}

test(
  "two independent Pi processes share one durable Board and see each other's jobs",
  { timeout: 90000 },
  async (t) => {
    const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-board-shared-"))
    t.after(async () => {
      await stopBoardService({ profileRoot }).catch(() => {})
      fs.rmSync(profileRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
    })

    const alpha = startHost(profileRoot, "alpha lane", "alpha:1")
    const beta = startHost(profileRoot, "beta lane", "beta:1")
    t.after(async () => {
      await alpha.stop().catch(() => {})
      await beta.stop().catch(() => {})
    })

    const alphaReady = await alpha.waitForPhase("ready")
    const betaReady = await beta.waitForPhase("ready")

    // Both processes are durable clients of the same service generation. This is
    // the defect the Board Service exists to remove: the second host must never
    // degrade to an in-memory Board.
    assert.equal(alphaReady.durable, true, JSON.stringify(alphaReady))
    assert.equal(betaReady.durable, true, JSON.stringify(betaReady))
    assert.equal(alphaReady.persistence, "durable")
    assert.equal(betaReady.persistence, "durable")
    assert.equal(typeof alphaReady.serviceId, "string")
    assert.equal(betaReady.serviceId, alphaReady.serviceId)
    assert.equal(alphaReady.action, "start")
    assert.equal(betaReady.action, "start")
    assert.notEqual(alphaReady.jobId, betaReady.jobId)

    alpha.send("observe")
    beta.send("observe")
    const alphaView = await alpha.waitForPhase("observed")
    const betaView = await beta.waitForPhase("observed")

    const alphaKeys = alphaView.jobs.map((job) => job.launchKey).sort()
    const betaKeys = betaView.jobs.map((job) => job.launchKey).sort()
    assert.deepEqual(alphaKeys, ["alpha:1", "beta:1"], "alpha sees both jobs")
    assert.deepEqual(betaKeys, ["alpha:1", "beta:1"], "beta sees both jobs")
    assert.deepEqual(
      betaView.jobs.map((job) => job.id).sort(),
      alphaView.jobs.map((job) => job.id).sort(),
      "both processes read the same durable identities"
    )
    assert.deepEqual(alphaView.jobs.map((job) => job.executionState).sort(), ["running", "running"])

    // A live second process never reconciles the first one's running job away.
    assert.equal(
      alphaView.jobs.some((job) => job.executionState === "interrupted"),
      false
    )

    const alphaExit = await alpha.stop()
    assert.equal(alphaExit.code, 0, alpha.stderr)
    const betaExit = await beta.stop()
    assert.equal(betaExit.code, 0, beta.stderr)

    const stored = JSON.parse(
      fs.readFileSync(path.join(profileRoot, "omagents", "job-board.json"), "utf8")
    )
    assert.deepEqual(stored.jobs.map((job) => job.launch.launchKey).sort(), ["alpha:1", "beta:1"])
    // The service is still the single durable owner after both hosts leave.
    const service = await ensureBoardService({ profileRoot })
    assert.equal(service.board, "durable")
  }
)
