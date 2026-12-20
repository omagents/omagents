import assert from "node:assert/strict"
import { test } from "node:test"

import { cleanRoomProblem } from "./packed-harness.js"

// A clean-room installation is only valid for the Node.js that installed it:
// native addons and prebuilt binaries are resolved for one executable path.
// The rule is evaluated against recorded fingerprints so it costs no pack and
// no install.
const RECORDED = {
  packSha256: "pack-a",
  sourceSha256: "source-a",
  lockfileSha256: "lock-a",
  nodeExecPath: "/usr/bin/node",
}

function expectation(overrides = {}) {
  return {
    packSha256: "pack-a",
    packedSourceSha256: "source-a",
    sourceSha256: "source-a",
    packedLockfileSha256: "lock-a",
    lockfileSha256: "lock-a",
    nodeExecPath: process.execPath,
    ...overrides,
  }
}

test("the same Node runtime keeps the clean room reusable", () => {
  assert.equal(
    cleanRoomProblem({ ...RECORDED, nodeExecPath: process.execPath }, expectation()),
    undefined
  )
})

test("a changed Node executable invalidates the packed browser clean room", () => {
  const problem = cleanRoomProblem(
    { ...RECORDED, nodeExecPath: "/stale/node" },
    expectation({ nodeExecPath: process.execPath })
  )
  assert.equal(problem.code, "node-changed")
  assert.match(problem.message, /Node\.js runtime changed/)
})

test("a runtime change is reported after the cheaper fingerprint checks pass", () => {
  // Order matters: a stale pack must not be reported as a runtime change, or the
  // operator would chase the wrong cause.
  const problem = cleanRoomProblem(
    { ...RECORDED, packSha256: "pack-old", nodeExecPath: "/stale/node" },
    expectation({ nodeExecPath: process.execPath })
  )
  assert.equal(problem.code, "pack-stale")
})
