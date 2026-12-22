/**
 * One independent host process for the shared-Board proof.
 *
 * The fixture is a real Pi adapter (not a JSON-RPC client stub): it connects to
 * the profile Board Service, admits a keyed launch, and then reports which jobs
 * it can see after another process launched concurrently. The child never exits
 * on its own, so the parent test controls observation and disposal.
 */
import { randomUUID } from "node:crypto"
import readline from "node:readline"

import * as core from "../../src/index.js"
import { createPiBoard } from "../../../pi/src/board.js"

const [, , profileRoot, description, launchKey] = process.argv
if (!profileRoot || !description || !launchKey) {
  console.error("usage: board-service-pi-process.js <profileRoot> <description> <launchKey>")
  process.exit(2)
}

function send(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

const started = []
const runner = {
  start(options) {
    started.push(options)
    // A held "native child": it never settles, so the job stays running while
    // the other process observes it.
    return { cancellationSupported: true, cancel: () => ({ status: "accepted" }) }
  },
}

let board
try {
  board = await createPiBoard({
    core,
    configDir: profileRoot,
    runner,
    idGenerator: randomUUID,
    report: () => {},
  })
} catch (error) {
  send({ phase: "error", code: error?.code ?? "ERR_UNKNOWN", message: error?.message })
  process.exit(1)
}

const launched = await board.launchKeyed({
  parentSessionId: "shared-parent",
  description,
  prompt: description,
  launchKey,
})

send({
  phase: "ready",
  pid: process.pid,
  durable: board.durable,
  // A degraded Board carries the service failure (including the candidate's
  // captured stderr tail), which is the only evidence on a platform whose
  // service cannot start.
  reason: board.lockError?.message ?? null,
  reasonCode: board.lockError?.code ?? null,
  persistence: board.persistence,
  serviceId: board.client?.serviceId ?? null,
  jobId: launched.job?.id ?? null,
  action: launched.action,
})

const lines = readline.createInterface({ input: process.stdin })
for await (const line of lines) {
  const command = line.trim()
  if (command === "observe") {
    await board.board.refresh?.()
    send({
      phase: "observed",
      jobs: board.board.list().map((job) => ({
        id: job.id,
        description: job.description,
        executionState: job.executionState,
        launchKey: job.launch?.launchKey ?? null,
      })),
    })
    continue
  }
  if (command === "done") break
}
lines.close()

await board.dispose().catch(() => {})
process.exit(0)
