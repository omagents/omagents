import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const fixturePath = fileURLToPath(
  new URL("./fixtures/board-service-lock-racer.js", import.meta.url)
)

function startRacer(lockPath) {
  const child = spawn(process.execPath, [fixturePath, lockPath], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  })
  const lines = []
  const waiters = new Set()
  let stderr = ""
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk) => {
    stderr += chunk
  })
  const rl = readline.createInterface({ input: child.stdout })
  rl.on("line", (line) => {
    lines.push(line.trim())
    for (const waiter of [...waiters]) waiter()
  })
  const exit = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }))
  })
  child.stdin.on("error", () => {})
  const racer = {
    child,
    exit,
    get stderr() {
      return stderr
    },
    send(command) {
      child.stdin.write(`${command}\n`)
    },
    waitForOutcome(timeoutMs = 10000) {
      return new Promise((resolve, reject) => {
        const check = () => {
          for (const outcome of ["owned", "lost"]) {
            const index = lines.indexOf(outcome)
            if (index < 0) continue
            lines.splice(index, 1)
            cleanup()
            resolve(outcome)
            return true
          }
          return false
        }
        const onLine = () => {
          check()
        }
        const timer = setTimeout(() => {
          cleanup()
          reject(new Error(`racer never reported an outcome: ${stderr}`))
        }, timeoutMs)
        const cleanup = () => {
          clearTimeout(timer)
          waiters.delete(onLine)
          rl.off("line", onLine)
        }
        waiters.add(onLine)
        rl.on("line", onLine)
        check()
      })
    },
    waitForReady(timeoutMs = 10000) {
      return new Promise((resolve, reject) => {
        const check = () => {
          const index = lines.indexOf("ready")
          if (index < 0) return false
          lines.splice(index, 1)
          cleanup()
          resolve()
          return true
        }
        const onLine = () => {
          check()
        }
        const timer = setTimeout(() => {
          cleanup()
          reject(new Error(`racer never became ready: ${stderr}`))
        }, timeoutMs)
        const cleanup = () => {
          clearTimeout(timer)
          waiters.delete(onLine)
          rl.off("line", onLine)
        }
        waiters.add(onLine)
        rl.on("line", onLine)
        check()
      })
    },
  }
  return racer
}

test(
  "concurrent cold-start candidates always yield exactly one kernel-lock owner",
  { timeout: 60000 },
  async (t) => {
    const children = new Set()
    t.after(() => {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      }
    })

    // Two processes opening a fresh lock database at the same instant used to
    // both observe SQLITE_BUSY during lock upgrade and both report not_owner.
    // Every round must produce exactly one owner.
    for (let round = 1; round <= 12; round += 1) {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-lock-race-"))
      t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
      const lockPath = path.join(directory, "service.lock")
      const first = startRacer(lockPath)
      const second = startRacer(lockPath)
      children.add(first.child)
      children.add(second.child)

      await Promise.all([first.waitForReady(), second.waitForReady()])
      first.send("go")
      second.send("go")
      const outcomes = await Promise.all([first.waitForOutcome(), second.waitForOutcome()])
      const owned = outcomes.filter((outcome) => outcome === "owned").length
      assert.equal(
        owned,
        1,
        `round ${round}: expected exactly one kernel-lock owner, got ${JSON.stringify(outcomes)}`
      )
      first.send("release")
      second.send("release")
      const exits = await Promise.all([first.exit, second.exit])
      assert.deepEqual(exits[0], { code: 0, signal: null }, first.stderr)
      assert.deepEqual(exits[1], { code: 0, signal: null }, second.stderr)
      children.delete(first.child)
      children.delete(second.child)
    }
  }
)
