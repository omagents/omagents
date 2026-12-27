import fs from "node:fs"
import path from "node:path"

import { ensureCleanRoom, verifyOfflineCacheSeal } from "./packed-harness.js"

// Verification-only preparation: a missing or stale offline seal fails fast
// with the explicit `npm run cache:seed` remediation instead of fetching from
// a registry during a release check.
verifyOfflineCacheSeal()
const summary = await ensureCleanRoom()

// The browser composition asserts a deterministic empty Board. A reused clean
// room can still hold the previous run's profile state, so reset it. There is
// no daemon or profile lock to stop.
const profileRoot = path.join(summary.cleanRoot, "dsh-home", "profiles", "web")
fs.rmSync(path.join(profileRoot, "omagents"), { recursive: true, force: true })
console.log(
  JSON.stringify({
    event: "browser-clean-room-ready",
    reused: summary.reused === true,
    cleanRoot: summary.cleanRoot,
    packSha256: summary.packSha256,
  })
)
