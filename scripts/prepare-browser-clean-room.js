import fs from "node:fs"
import path from "node:path"

import { stopBoardService } from "../packages/core/src/board-service/index.js"
import { ensureCleanRoom, verifyOfflineCacheSeal } from "./packed-harness.js"

// Verification-only preparation: a missing or stale offline seal fails fast
// with the explicit `npm run cache:seed` remediation instead of fetching from
// a registry during a release check.
verifyOfflineCacheSeal()
const summary = await ensureCleanRoom()

// The browser composition asserts a deterministic empty Board. A reused clean
// room can still hold the previous run's profile state (job board, tenure,
// service lock), so reset it and stop any service still serving that profile.
const profileRoot = path.join(summary.cleanRoot, "dsh-home", "profiles", "web")
await stopBoardService({ profileRoot }).catch(() => {})
fs.rmSync(path.join(profileRoot, "omagents"), { recursive: true, force: true })
console.log(
  JSON.stringify({
    event: "browser-clean-room-ready",
    reused: summary.reused === true,
    cleanRoot: summary.cleanRoot,
    packSha256: summary.packSha256,
  })
)
