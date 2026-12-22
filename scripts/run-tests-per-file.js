import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import process from "node:process"

const patterns = process.argv.slice(2)
if (patterns.length === 0) {
  console.error("Usage: node scripts/run-tests-per-file.js <glob or file> [...]")
  process.exit(2)
}

const files = []
for (const pattern of patterns) {
  if (pattern.includes("*")) {
    const directory = path.dirname(pattern)
    const matcher = new RegExp(
      `^${path
        .basename(pattern)
        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
        .replaceAll("*", ".*")}$`
    )
    for (const entry of fs.readdirSync(directory)) {
      if (matcher.test(entry)) files.push(path.join(directory, entry))
    }
  } else {
    files.push(pattern)
  }
}

files.sort()
for (const file of files) {
  console.log(`\n=== ${file}`)
  const result = spawnSync(process.execPath, ["--test", "--test-timeout=300000", file], {
    stdio: "inherit",
    // Each file is its own bounded process. A lingering child handle can never
    // hold the whole suite hostage or hide which file is responsible.
    timeout: 600000,
    killSignal: "SIGKILL",
  })
  if (result.error || result.status !== 0) {
    process.exit(result.status || 1)
  }
}
