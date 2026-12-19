import { createHash } from "node:crypto"

import { canonicalJson } from "./event-payload.js"
import { resultFingerprint } from "./result.js"

const CURRENT_OUTCOME_DOMAIN = "omagents-current-outcome-v1"
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key)

function outcomeValue(job, field) {
  if (!hasOwn(job, field)) return { present: false }
  return { present: true, value: job[field] }
}

export function fingerprintCurrentOutcome(job) {
  const currentOutcome = {
    domain: CURRENT_OUTCOME_DOMAIN,
    jobId: job.id,
    parentSessionId: job.parentSessionId,
    host: job.host,
    hostTaskId: job.hostTaskId,
    executionState: job.executionState,
    terminalAt: job.terminalAt,
    resultSummary: outcomeValue(job, "resultSummary"),
    result: resultFingerprint(job),
    error: outcomeValue(job, "error"),
  }
  return createHash("sha256").update(canonicalJson(currentOutcome), "utf8").digest("hex")
}
