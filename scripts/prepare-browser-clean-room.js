import { ensureCleanRoom, verifyOfflineCacheSeal } from "./packed-harness.js"

// Verification-only preparation: a missing or stale offline seal fails fast
// with the explicit `npm run cache:seed` remediation instead of fetching from
// a registry during a release check.
verifyOfflineCacheSeal()
const summary = await ensureCleanRoom()
console.log(
  JSON.stringify({
    event: "browser-clean-room-ready",
    reused: summary.reused === true,
    cleanRoot: summary.cleanRoot,
    packSha256: summary.packSha256,
  })
)
