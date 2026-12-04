import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import {
  CLEAN_ROOM_OWNER_FILE,
  CLEAN_ROOM_PREFIX,
  createCleanRoomRoot,
  pruneStaleCleanRooms,
} from "../scripts/packed-harness.js"

function tempBase(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-prune-test-"))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  return base
}

function makeDirectory(base, name, mtimeMs) {
  const directory = path.join(base, name)
  fs.mkdirSync(directory)
  fs.utimesSync(directory, mtimeMs / 1000, mtimeMs / 1000)
  return directory
}

test("clean-room pruning keeps live owners, kept roots, recent roots, and unrelated entries", (t) => {
  const base = tempBase(t)
  const now = 10_000_000
  const old = now - 10_000
  const stale = makeDirectory(base, `${CLEAN_ROOM_PREFIX}stale`, old)
  const live = makeDirectory(base, `${CLEAN_ROOM_PREFIX}live`, old)
  const kept = makeDirectory(base, `${CLEAN_ROOM_PREFIX}kept`, old)
  const recent = makeDirectory(base, `${CLEAN_ROOM_PREFIX}recent`, now)
  const unrelated = makeDirectory(base, "unrelated", old)
  const target = makeDirectory(base, "symlink-target", old)
  fs.writeFileSync(
    path.join(live, CLEAN_ROOM_OWNER_FILE),
    JSON.stringify({ pid: 4242, startedAt: old })
  )
  const link = path.join(base, `${CLEAN_ROOM_PREFIX}link`)
  let linked = true
  try {
    fs.symlinkSync(target, link, "dir")
  } catch (error) {
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error
    linked = false
  }

  const removed = pruneStaleCleanRooms({
    base,
    keep: [kept],
    now: () => now,
    maxAgeMs: 5_000,
    isProcessAlive: (pid) => pid === 4242,
    warn: () => {},
  })

  assert.deepEqual(removed, [stale])
  assert.equal(fs.existsSync(stale), false)
  for (const preserved of [live, kept, recent, unrelated, target]) {
    assert.equal(fs.existsSync(preserved), true, `${preserved} must be preserved`)
  }
  if (linked)
    assert.equal(fs.existsSync(link), true, "symlink entries must not be followed or removed")
})

test("clean-room roots record their owner", (t) => {
  const base = tempBase(t)
  const cleanRoot = createCleanRoomRoot({
    base,
    pid: 1234,
    now: () => 5_000,
  })
  assert.equal(fs.existsSync(cleanRoot), true)
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(cleanRoot, CLEAN_ROOM_OWNER_FILE), "utf8")),
    { pid: 1234, startedAt: 5_000 }
  )
})

test("clean-room pruning matches kept roots through a symlinked base", (t) => {
  const realBase = tempBase(t)
  const linkBase = `${realBase}-link`
  try {
    fs.symlinkSync(realBase, linkBase, "dir")
  } catch (error) {
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error
    t.skip("directory symlinks are unavailable")
    return
  }
  t.after(() => fs.rmSync(linkBase, { force: true }))

  const now = 20_000_000
  const old = now - 10_000
  const kept = makeDirectory(realBase, `${CLEAN_ROOM_PREFIX}kept`, old)
  makeDirectory(realBase, `${CLEAN_ROOM_PREFIX}stale`, old)

  const removed = pruneStaleCleanRooms({
    base: linkBase,
    keep: [kept],
    now: () => now,
    maxAgeMs: 5_000,
    isProcessAlive: () => false,
    warn: () => {},
  })

  assert.deepEqual(removed, [path.join(linkBase, `${CLEAN_ROOM_PREFIX}stale`)])
  assert.equal(fs.existsSync(kept), true)
})

test("clean-room pruning uses owner start time and removes dead owners", (t) => {
  const base = tempBase(t)
  const now = 30_000_000
  const old = now - 10_000
  const recent = now - 1_000
  const deadOldStart = makeDirectory(base, `${CLEAN_ROOM_PREFIX}dead-old-start`, now)
  fs.writeFileSync(
    path.join(deadOldStart, CLEAN_ROOM_OWNER_FILE),
    JSON.stringify({ pid: 9001, startedAt: old })
  )
  fs.utimesSync(deadOldStart, now / 1000, now / 1000)
  const deadRecentStart = makeDirectory(base, `${CLEAN_ROOM_PREFIX}dead-recent-start`, now)
  fs.writeFileSync(
    path.join(deadRecentStart, CLEAN_ROOM_OWNER_FILE),
    JSON.stringify({ pid: 9002, startedAt: recent })
  )
  fs.utimesSync(deadRecentStart, old / 1000, old / 1000)
  const deadStale = makeDirectory(base, `${CLEAN_ROOM_PREFIX}dead-stale`, old)
  fs.writeFileSync(
    path.join(deadStale, CLEAN_ROOM_OWNER_FILE),
    JSON.stringify({ pid: 9003, startedAt: old })
  )

  const removed = pruneStaleCleanRooms({
    base,
    now: () => now,
    maxAgeMs: 5_000,
    isProcessAlive: () => false,
    warn: () => {},
  })

  assert.deepEqual(removed.sort(), [deadOldStart, deadStale].sort())
  assert.equal(fs.existsSync(deadRecentStart), true)
})

test("clean-room pruning does not resolve symlink candidates", (t) => {
  const base = tempBase(t)
  const now = 40_000_000
  const old = now - 10_000
  const target = makeDirectory(base, "target", old)
  const link = path.join(base, `${CLEAN_ROOM_PREFIX}link`)
  try {
    fs.symlinkSync(target, link, "dir")
  } catch (error) {
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error
    t.skip("directory symlinks are unavailable")
    return
  }

  const realpathSync = fs.realpathSync
  const resolved = []
  t.mock.method(fs, "realpathSync", (value) => {
    resolved.push(value)
    return realpathSync(value)
  })

  pruneStaleCleanRooms({
    base,
    now: () => now,
    maxAgeMs: 5_000,
    isProcessAlive: () => false,
    warn: () => {},
  })

  assert.ok(!resolved.includes(link), "symlink entries must not be canonicalized")
  assert.equal(fs.existsSync(link), true)
  assert.equal(fs.existsSync(target), true)
})
