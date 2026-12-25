import fs from "node:fs"
import os from "node:os"

import { platformPath } from "../platform-path.js"
import {
  BOARD_SERVICE_RECOVERY_CODES,
  recoverBoardServiceProfile,
} from "../board-service/operator-recovery.js"
import { classifyBoardServiceRecovery } from "../board-service/recovery.js"
import { validateJobSnapshot } from "../storage/schema.js"

const path = platformPath(process.platform)

export function expectedSkillList(expectedSkills) {
  const skills = Array.isArray(expectedSkills) ? expectedSkills : expectedSkills?.skills
  if (!Array.isArray(skills)) {
    throw new TypeError("Doctor adapter expectedSkills must be an array or { skills } manifest")
  }
  return skills
    .map((skill) =>
      typeof skill === "string"
        ? { id: skill, name: skill }
        : { ...skill, id: skill.id ?? skill.name, name: skill.name ?? skill.id }
    )
    .filter((skill) => typeof skill.id === "string" && skill.id.length > 0)
    .sort((left, right) => left.id.localeCompare(right.id))
}

export function installedSkillIds(installed) {
  const skills = Array.isArray(installed) ? installed : installed?.skills
  if (Array.isArray(skills)) {
    return [
      ...new Set(
        skills
          .map((skill) => (typeof skill === "string" ? skill : (skill?.id ?? skill?.name)))
          .filter((id) => typeof id === "string" && id.length)
      ),
    ].sort()
  }
  if (skills && typeof skills === "object") return Object.keys(skills).sort()
  return []
}

export async function inspectConfigLocations(locations) {
  if (locations.length === 0) {
    return {
      status: "not_checked",
      evidence: { reason: "no_config_locations", locations: [] },
      remediation: "The host adapter must explicitly supply configuration locations.",
    }
  }
  const inspected = []
  for (const location of locations) {
    let exists = false
    let readable = false
    let errorCode = null
    try {
      const stat = await fs.promises.stat(location.path)
      exists = stat.isFile() || stat.isDirectory()
      if (exists) {
        await fs.promises.access(location.path, fs.constants.R_OK)
        readable = true
      }
    } catch (error) {
      exists = error.code !== "ENOENT"
      errorCode = error.code ?? "CONFIG_INSPECTION_FAILED"
    }
    inspected.push({
      id: location.id ?? path.basename(location.path),
      path: location.path,
      kind: location.kind ?? "unknown",
      exists,
      readable,
      ...(errorCode && !readable && exists ? { errorCode } : {}),
    })
  }
  const existing = inspected.filter((location) => location.exists)
  const readable = inspected.filter((location) => location.readable)
  return {
    status: readable.length ? "pass" : existing.length ? "fail" : "unavailable",
    evidence: { locations: inspected },
    remediation: readable.length
      ? null
      : existing.length
        ? "Make the existing configuration readable; no configuration was modified."
        : "Install or configure the host before expecting registration checks to pass.",
  }
}

export function createSkillFileProbe({ expectedSkills, pathForSkill } = {}) {
  const expected = expectedSkillList(expectedSkills)
  if (typeof pathForSkill !== "function") {
    throw new TypeError("createSkillFileProbe requires pathForSkill")
  }
  return () => ({
    status: "pass",
    skills: expected
      .filter((skill) => {
        try {
          const selected = pathForSkill(skill)
          return selected && fs.statSync(selected).isFile() && fs.existsSync(selected)
        } catch {
          return false
        }
      })
      .map((skill) => skill.id),
  })
}

function readJsonIfPresent(filePath, fileSystem) {
  try {
    fileSystem.statSync(filePath)
  } catch (error) {
    return {
      exists: error.code !== "ENOENT",
      readable: false,
      validJson: false,
      schemaValid: false,
      ...(error.code === "ENOENT"
        ? {}
        : { errorStage: "stat", errorCode: error.code ?? "STAT_FAILED" }),
    }
  }

  let raw
  try {
    raw = fileSystem.readFileSync(filePath, "utf8")
  } catch (error) {
    return {
      exists: true,
      readable: false,
      validJson: false,
      schemaValid: false,
      errorStage: "read",
      errorCode: error.code ?? "READ_FAILED",
    }
  }

  try {
    return {
      exists: true,
      readable: true,
      validJson: true,
      schemaValid: false,
      value: JSON.parse(raw),
    }
  } catch (error) {
    return {
      exists: true,
      readable: true,
      validJson: false,
      schemaValid: false,
      errorStage: "parse",
      errorCode: error.code ?? "INVALID_JSON",
    }
  }
}

function validateBoard(board) {
  if (!board.validJson) return
  try {
    validateJobSnapshot(board.value)
    board.schemaValid = true
  } catch (error) {
    board.errorStage = "schema"
    board.errorCode = "INVALID_JOB_SNAPSHOT"
    board.message = "Board snapshot failed Core schema validation"
  }
}

function validateLock(lock) {
  if (!lock?.validJson) return
  const owner = lock.value
  if (
    !owner ||
    typeof owner !== "object" ||
    Array.isArray(owner) ||
    !Number.isInteger(owner.pid) ||
    owner.pid <= 0 ||
    typeof owner.hostname !== "string" ||
    !owner.hostname ||
    typeof owner.acquiredAt !== "string" ||
    !owner.acquiredAt
  ) {
    lock.errorStage = "schema"
    lock.errorCode = "INVALID_BOARD_LOCK"
    return
  }
  lock.schemaValid = true
}

function defaultProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

function pidIsLiveOnHost(value, { hostname, processAlive }) {
  if (!value || typeof value !== "object" || !Number.isInteger(value.pid) || value.pid <= 0) {
    return false
  }
  if (
    typeof value.hostname === "string" &&
    value.hostname.length > 0 &&
    value.hostname !== hostname
  ) {
    // Another host's PID cannot be probed; a live owner is never inferred away.
    return true
  }
  try {
    return Boolean(processAlive(value.pid))
  } catch {
    return true
  }
}

/**
 * Inspect the Board Service lifecycle evidence beside a Board snapshot. A clean
 * `stopped` record and a live `running` generation are healthy; an unresolved
 * crash or an unreadable record is the sticky `recovery_required` state that
 * only an explicit operator maintenance action clears.
 */
function inspectBoardServiceLifecycle(directory, { hostname, processAlive, fileSystem }) {
  const lifecycle = readJsonIfPresent(
    path.join(directory, "board-service", "lifecycle.json"),
    fileSystem
  )
  const evidence = {
    exists: lifecycle.exists,
    readable: lifecycle.readable,
    validJson: lifecycle.validJson,
    ...(lifecycle.errorStage ? { errorStage: lifecycle.errorStage } : {}),
    ...(lifecycle.errorCode ? { errorCode: lifecycle.errorCode } : {}),
  }
  if (!lifecycle.exists) {
    return { evidence, recovery: classifyBoardServiceRecovery(null) }
  }
  const value = lifecycle.validJson ? lifecycle.value : undefined
  if (value && typeof value === "object" && !Array.isArray(value)) {
    if (typeof value.state === "string") evidence.state = value.state
    if (typeof value.serviceId === "string") evidence.serviceId = value.serviceId
    if (Number.isInteger(value.pid)) evidence.pid = value.pid
  }
  let recovery = classifyBoardServiceRecovery(
    lifecycle.validJson ? lifecycle.value : { unreadable: true }
  )
  if (
    recovery.requiresReconciliation === true &&
    value?.recovery?.requiresReconciliation !== true &&
    value?.state === "running" &&
    pidIsLiveOnHost(value, { hostname, processAlive })
  ) {
    recovery = { status: "clean", effects: "none", requiresReconciliation: false }
  }
  return { evidence, recovery }
}

/**
 * Inspect the profile tenure beside a Board snapshot. A live owner is the
 * normal durable writer; a dead owner, a missing/unreadable owner record, or an
 * unreadable directory is the stale state that never self-heals.
 */
function inspectProfileTenure(directory, { hostname, processAlive, fileSystem }) {
  const tenureDirectory = path.join(directory, "profile-tenure")
  let stats
  try {
    stats = fileSystem.statSync(tenureDirectory)
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "free" }
    return { status: "unreadable", errorStage: "stat", errorCode: error.code ?? "STAT_FAILED" }
  }
  if (typeof stats?.isDirectory === "function" && !stats.isDirectory()) {
    return {
      status: "unreadable",
      errorStage: "stat",
      errorCode: "ERR_PROFILE_OWNERSHIP_NOT_DIRECTORY",
    }
  }
  const owner = readJsonIfPresent(path.join(tenureDirectory, "owner.json"), fileSystem)
  if (!owner.exists) return { status: "unreadable", reason: "owner_missing" }
  if (!owner.validJson) {
    return {
      status: "unreadable",
      errorStage: owner.errorStage ?? "parse",
      ...(owner.errorCode ? { errorCode: owner.errorCode } : {}),
    }
  }
  const value = owner.value
  const validOwner =
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Number.isInteger(value.pid) &&
    value.pid > 0 &&
    typeof value.hostname === "string" &&
    value.hostname.length > 0 &&
    typeof value.acquiredAt === "string" &&
    value.acquiredAt.length > 0 &&
    typeof value.token === "string" &&
    value.token.length > 0
  if (!validOwner) return { status: "unreadable", reason: "owner_invalid" }
  const foreignHost = value.hostname !== hostname
  let alive
  if (!foreignHost) {
    try {
      alive = Boolean(processAlive(value.pid))
    } catch {
      alive = undefined
    }
  }
  return {
    status: alive === false ? "stale" : "held",
    pid: value.pid,
    hostname: value.hostname,
    acquiredAt: value.acquiredAt,
    probeable: !foreignHost,
    ...(alive === undefined ? {} : { alive }),
  }
}

export function createFileBoardProbe({
  filePath,
  lockPath,
  hostname = os.hostname(),
  processAlive = defaultProcessAlive,
  fileSystem = fs,
} = {}) {
  if (!filePath) throw new TypeError("createFileBoardProbe requires filePath")
  return () => {
    const board = readJsonIfPresent(filePath, fileSystem)
    const lock = lockPath ? readJsonIfPresent(lockPath, fileSystem) : null
    validateBoard(board)
    validateLock(lock)

    let ownership = { status: lockPath ? "unavailable" : "not_exposed" }
    let ownershipProbeFailed = false
    if (lock?.schemaValid) {
      const owner = lock.value
      const foreignHost = owner.hostname !== hostname
      let held
      if (foreignHost) held = true
      else {
        try {
          held = Boolean(processAlive(owner.pid))
        } catch (error) {
          ownershipProbeFailed = true
          ownership = {
            status: "unavailable",
            errorStage: "probe",
            errorCode: error.code ?? "PROCESS_PROBE_FAILED",
            pid: owner.pid,
            hostname: owner.hostname,
            acquiredAt: owner.acquiredAt,
            probeable: true,
          }
        }
      }
      if (!ownershipProbeFailed) {
        ownership = {
          status: held ? "held" : "not_held",
          pid: owner.pid,
          hostname: owner.hostname,
          acquiredAt: owner.acquiredAt,
          probeable: !foreignHost,
        }
      }
    } else if (lock?.exists) {
      ownership = {
        status: lock.errorStage === "schema" ? "invalid" : "unreadable",
        ...(lock.errorStage ? { errorStage: lock.errorStage } : {}),
        ...(lock.errorCode ? { errorCode: lock.errorCode } : {}),
      }
    } else if (lock) {
      ownership = { status: "unavailable", reason: "lock_absent" }
    }

    const directory = path.dirname(filePath)
    const lifecycle = inspectBoardServiceLifecycle(directory, {
      hostname,
      processAlive,
      fileSystem,
    })
    const tenure = inspectProfileTenure(directory, { hostname, processAlive, fileSystem })
    const requiresReconciliation = lifecycle.recovery.requiresReconciliation === true
    const staleTenure = tenure.status === "stale" || tenure.status === "unreadable"
    const serviceBlocked = requiresReconciliation || staleTenure
    const anythingExists =
      board.exists || Boolean(lock?.exists) || lifecycle.evidence.exists || tenure.status !== "free"
    const valid =
      board.schemaValid && (!lockPath || !lock?.exists || lock.schemaValid) && !serviceBlocked
    const status = !anythingExists
      ? "unavailable"
      : ownershipProbeFailed
        ? "unavailable"
        : valid
          ? "pass"
          : "fail"
    return {
      status,
      evidence: {
        filePath,
        lockPath: lockPath ?? null,
        persistence: {
          exists: board.exists,
          readable: board.readable,
          validJson: board.validJson,
          schemaValid: board.schemaValid,
          ...(board.errorStage ? { errorStage: board.errorStage } : {}),
          ...(board.errorCode ? { errorCode: board.errorCode } : {}),
          ...(board.message ? { message: board.message } : {}),
        },
        ownership,
        service: {
          lifecycle: lifecycle.evidence,
          recovery: lifecycle.recovery,
          tenure,
        },
      },
      remediation: serviceBlocked
        ? "This profile's durable Board is fail-closed: stop every host that can use it, then run this host's doctor with --repair --yes to archive the Board Service recovery evidence and clear stale profile tenure. Diagnosis never rewrites either state."
        : valid
          ? null
          : "Inspect the reported Board or lock manually. Diagnosis never removes, claims, or rewrites either file.",
    }
  }
}

/**
 * Native doctor repair for the durable Board profile: the explicit,
 * operator-confirmed maintenance action that clears the sticky Board Service
 * `recovery_required` evidence and a stale profile tenure. A live service still
 * holding the profile kernel lock is reported `fail` with
 * `ERR_BOARD_SERVICE_RECOVERY_BUSY` instead of being recovered underneath.
 */
export function createBoardServiceRecoveryRepair({
  boardPath,
  executable = "omagents-doctor",
} = {}) {
  if (!boardPath) throw new TypeError("createBoardServiceRecoveryRepair requires boardPath")
  const profileRoot = path.dirname(path.dirname(boardPath))
  return async () => {
    try {
      const result = await recoverBoardServiceProfile({
        profileRoot,
        confirmQuiescent: true,
        operator: `${executable} --repair`,
      })
      return {
        status: "pass",
        evidence: {
          profileRoot,
          recovered: result.recovered === true,
          ...(result.reason ? { reason: result.reason } : {}),
          archivedLifecyclePath: result.archivedLifecyclePath,
          tenure: {
            recovered: result.tenure?.recovered === true,
            ...(result.tenure?.reason ? { reason: result.tenure.reason } : {}),
          },
          ...(result.unreadableLifecycle
            ? { unreadableLifecycle: result.unreadableLifecycle }
            : {}),
        },
        remediation:
          result.recovered === true
            ? "Restart the affected host sessions so a fresh Board Service opens the durable Board."
            : null,
      }
    } catch (error) {
      const busy = error?.code === BOARD_SERVICE_RECOVERY_CODES.BUSY
      return {
        status: "fail",
        evidence: {
          profileRoot,
          code: error?.code ?? "ERR_BOARD_SERVICE_RECOVERY_FAILED",
        },
        remediation: busy
          ? "Stop every host that can use this profile, wait for its Board Service to exit, and rerun this doctor with --repair --yes."
          : "Board Service profile recovery did not complete; keep every host stopped and inspect the reported state before retrying.",
      }
    }
  }
}
