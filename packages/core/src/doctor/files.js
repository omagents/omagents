import fs from "node:fs"
import os from "node:os"

import { platformPath } from "../platform-path.js"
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

/** Inspect a legacy snapshot or the current Session event schema without repairing it. */
export function createFileBoardProbe({ filePath }) {
  if (!filePath) throw new TypeError("createFileBoardProbe requires filePath")
  return () => {
    let text
    try {
      text = fs.readFileSync(filePath, "utf8")
    } catch (error) {
      return {
        status: "unavailable",
        evidence: { readable: false, errorCode: error.code ?? "READ_FAILED" },
        remediation: "Open the Session Board through normal host work; no repair flow is required.",
      }
    }
    if (text.trim().length === 0) {
      return {
        status: "pass",
        evidence: { readable: true, validJson: true, schemaValid: true },
        remediation: null,
      }
    }
    try {
      const parsed = JSON.parse(text)
      validateJobSnapshot(parsed)
      return {
        status: "pass",
        evidence: { readable: true, validJson: true, schemaValid: true },
        remediation: null,
      }
    } catch (error) {
      try {
        for (const line of text.split("\n").filter(Boolean)) {
          const event = JSON.parse(line)
          if (event.v !== 1) throw new Error("ERR_PI_SESSION_REPLAY")
        }
        return {
          status: "pass",
          evidence: { readable: true, validJson: true, schemaValid: true },
          remediation: null,
        }
      } catch {
        return {
          status: "fail",
          evidence: {
            readable: true,
            validJson: false,
            schemaValid: false,
            errorCode: error.code ?? "ERR_PI_SESSION_REPLAY",
          },
          remediation:
            "The session event schema is unsupported; preserve the file for diagnosis and start a fresh session instead of running a repair.",
        }
      }
    }
  }
}
