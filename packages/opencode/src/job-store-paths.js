import os from "node:os"
import path from "node:path"

function getStorageDirectory() {
  const dataDir = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share")
  return path.join(dataDir, "opencode", "storage", "omagents")
}

export function getJobStorePath() {
  return path.join(getStorageDirectory(), "job-board.json")
}

export function getTuiStatePath() {
  return path.join(getStorageDirectory(), "tui-state.json")
}

export function getRenderedSkillsDirectory(coreVersion, storageDirectory = getStorageDirectory()) {
  if (
    typeof coreVersion !== "string" ||
    coreVersion.length === 0 ||
    coreVersion === "." ||
    coreVersion === ".." ||
    coreVersion.includes("/") ||
    coreVersion.includes("\\")
  ) {
    throw new TypeError("A single path-safe Core version is required")
  }
  return path.join(storageDirectory, "rendered-skills", coreVersion)
}
