/**
 * One real OS process that races another racer for a fresh Board Service kernel
 * lock. The parent synchronizes both processes through stdin so they call
 * `BEGIN EXCLUSIVE` at the same instant; the winner holds the lock until the
 * parent sends `release`, and the loser exits as soon as it concludes it lost.
 */
import readline from "node:readline"

import { acquireBoardServiceKernelLock } from "../../src/board-service/kernel-lock.js"

const [, , lockPath] = process.argv
if (!lockPath) {
  console.error("usage: board-service-lock-racer.js <lockPath>")
  process.exit(2)
}

const lines = readline.createInterface({ input: process.stdin })
const waiters = []
const pending = []
lines.on("line", (line) => {
  const value = line.trim()
  const waiter = waiters.shift()
  if (waiter) waiter(value)
  else pending.push(value)
})
const nextCommand = () =>
  pending.length > 0
    ? Promise.resolve(pending.shift())
    : new Promise((resolve) => waiters.push(resolve))

process.stdout.write("ready\n")
await nextCommand()
const lease = await acquireBoardServiceKernelLock({ lockPath })
process.stdout.write(`${lease.owned ? "owned" : "lost"}\n`)
if (lease.owned) {
  await nextCommand()
  await lease.release()
}
lines.close()
process.exit(0)
