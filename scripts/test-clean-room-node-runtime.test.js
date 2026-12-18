import assert from "node:assert/strict"
import fs from "node:fs"
import { test } from "node:test"

import { CLEAN_ROOM_SUMMARY, ensureCleanRoom, readCleanRoom } from "./packed-harness.js"

test("a changed Node executable invalidates the packed browser clean room", async (t) => {
  const previous = fs.existsSync(CLEAN_ROOM_SUMMARY)
    ? fs.readFileSync(CLEAN_ROOM_SUMMARY, "utf8")
    : undefined
  t.after(() => {
    if (previous === undefined) fs.rmSync(CLEAN_ROOM_SUMMARY, { force: true })
    else fs.writeFileSync(CLEAN_ROOM_SUMMARY, previous)
  })

  const current = await ensureCleanRoom({ pack: true })
  assert.equal(current.nodeExecPath, process.execPath)

  const stale = JSON.parse(fs.readFileSync(CLEAN_ROOM_SUMMARY, "utf8"))
  stale.nodeExecPath = "/stale/node"
  fs.writeFileSync(CLEAN_ROOM_SUMMARY, `${JSON.stringify(stale, null, 2)}\n`)
  assert.throws(() => readCleanRoom(), /Node\.js runtime changed/)

  const rebuilt = await ensureCleanRoom()
  assert.equal(rebuilt.reused, false)
  assert.notEqual(rebuilt.cleanRoot, current.cleanRoot)
  assert.equal(rebuilt.nodeExecPath, process.execPath)
  assert.equal((await ensureCleanRoom()).reused, true)
})
