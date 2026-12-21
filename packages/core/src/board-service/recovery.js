import { BOARD_SERVICE_PROTOCOL, BOARD_SERVICE_SCHEMA_VERSION } from "./paths.js"

function cleanRecovery() {
  return {
    status: "clean",
    effects: "none",
    requiresReconciliation: false,
  }
}

function unknownRecovery(previousServiceId) {
  return {
    status: "unknown",
    effects: "unknown",
    code: "BOARD_SERVICE_CRASH_UNKNOWN",
    requiresReconciliation: true,
    ...(previousServiceId === undefined ? {} : { previousServiceId }),
  }
}

/**
 * Classify durable lifecycle evidence without inferring child/job settlement.
 * An interrupted lifecycle, an unreadable record, or an unresolved earlier
 * recovery closes mutation admission until explicit reconciliation exists.
 */
export function classifyBoardServiceRecovery(previous) {
  if (previous === null || previous === undefined) return cleanRecovery()

  if (previous?.recovery?.requiresReconciliation === true) {
    return unknownRecovery(previous.recovery.previousServiceId)
  }

  const validStoppedRecord =
    previous?.schemaVersion === BOARD_SERVICE_SCHEMA_VERSION &&
    previous?.protocol === BOARD_SERVICE_PROTOCOL &&
    previous?.state === "stopped" &&
    typeof previous?.serviceId === "string" &&
    typeof previous?.profileId === "string"
  if (validStoppedRecord) return cleanRecovery()

  return unknownRecovery(typeof previous?.serviceId === "string" ? previous.serviceId : undefined)
}
