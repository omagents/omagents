import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { validateJobSnapshot } from "../storage/schema.js"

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

    const anythingExists = board.exists || Boolean(lock?.exists)
    const valid = board.schemaValid && (!lockPath || !lock?.exists || lock.schemaValid)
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
      },
      remediation: valid
        ? null
        : "Inspect the reported Board or lock manually. Diagnosis never removes, claims, or rewrites either file.",
    }
  }
}
