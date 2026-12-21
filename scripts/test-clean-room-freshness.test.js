import assert from "node:assert/strict"
import { test } from "node:test"

import { cleanRoomProblem, seedRegistries } from "./packed-harness.js"

// The clean room is validated by comparing recorded fingerprints with computed
// ones. Packing and installing are the expensive parts, so these tests exercise
// the decision itself: they need no offline cache, no tarballs, and no rebuild.
function summary(overrides = {}) {
  return {
    packSha256: "pack-a",
    sourceSha256: "source-a",
    lockfileSha256: "lock-a",
    nodeExecPath: "/usr/bin/node",
    ...overrides,
  }
}

function expected(overrides = {}) {
  return {
    packSha256: "pack-a",
    packedSourceSha256: "source-a",
    sourceSha256: "source-a",
    packedLockfileSha256: "lock-a",
    lockfileSha256: "lock-a",
    nodeExecPath: "/usr/bin/node",
    ...overrides,
  }
}

test("an unchanged clean room has no invalidation problem", () => {
  assert.equal(cleanRoomProblem(summary(), expected()), undefined)
})

test("a source edit invalidates the clean room", () => {
  // Editing a packaged source file moves the computed source fingerprint.
  const problem = cleanRoomProblem(summary(), expected({ sourceSha256: "source-b" }))
  assert.equal(problem.code, "source-changed")
  assert.match(problem.message, /Package source or the pack manifest changed/)
})

test("a repack that only moves the manifest hash is still a pack invalidation", () => {
  const problem = cleanRoomProblem(summary(), expected({ packSha256: "pack-b" }))
  assert.equal(problem.code, "pack-stale")
  assert.match(problem.message, /clean-room installation is stale/)
})

test("a source change recorded in the pack manifest invalidates without a new fingerprint", () => {
  const problem = cleanRoomProblem(summary(), expected({ packedSourceSha256: "source-b" }))
  assert.equal(problem.code, "source-changed")
})

test("a lockfile edit invalidates the clean room", () => {
  const problem = cleanRoomProblem(summary(), expected({ lockfileSha256: "lock-b" }))
  assert.equal(problem.code, "lockfile-changed")
  assert.match(problem.message, /package-lock\.json changed/)
})

test("a pack manifest carrying a different lock invalidates the clean room", () => {
  const problem = cleanRoomProblem(summary(), expected({ packedLockfileSha256: "lock-b" }))
  assert.equal(problem.code, "pack-lockfile-stale")
  assert.match(problem.message, /dependency lock is stale/)
})

test("restoring the edited content makes the recorded summary reusable again", () => {
  // The rebuild writes a new summary; comparing it with restored fingerprints
  // must succeed, which is what prevents an endless repack loop.
  const rebuilt = summary({ packSha256: "pack-c", sourceSha256: "source-a" })
  assert.equal(cleanRoomProblem(rebuilt, expected({ packSha256: "pack-c" })), undefined)

  const unchanged = cleanRoomProblem(
    summary({ packSha256: "pack-c" }),
    expected({ packSha256: "pack-c" })
  )
  assert.equal(unchanged, undefined, "an unchanged current install is reused")
})

test("a mirror seed falls back to the public registry for one missing spec", () => {
  assert.deepEqual(seedRegistries("https://mirrors.cloud.tencent.com"), [
    "https://mirrors.cloud.tencent.com",
    "https://registry.npmjs.org",
  ])
  // A lockfile already resolved against the public registry never retries it.
  assert.deepEqual(seedRegistries("https://registry.npmjs.org"), ["https://registry.npmjs.org"])
})
