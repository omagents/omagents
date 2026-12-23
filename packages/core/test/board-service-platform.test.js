import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { cleanupBoardServiceResidue } from "../src/board-service/files.js"
import {
  acquireBoardServiceKernelLock,
  boardServiceKernelLockMechanism,
  BOARD_SERVICE_KERNEL_LOCK_MECHANISMS,
} from "../src/board-service/kernel-lock.js"
import { resolveBoardServicePaths } from "../src/board-service/paths.js"

function makeLockPath(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-kernel-lock-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return path.join(directory, "service.lock")
}

/** A DatabaseSync stand-in whose transaction behaves as the test dictates. */
function fakeDatabase({ beginError, journalMode = "delete" } = {}) {
  const state = { closed: false, rolledBack: false, inTransaction: false }
  class FakeDatabase {
    constructor() {
      this.isTransaction = false
    }
    exec(sql) {
      if (beginError) throw beginError
      if (/BEGIN EXCLUSIVE/i.test(sql)) {
        this.isTransaction = true
        state.inTransaction = true
      }
      if (/^ROLLBACK/i.test(sql)) {
        this.isTransaction = false
        state.rolledBack = true
      }
    }
    prepare() {
      return { get: () => ({ journal_mode: journalMode }) }
    }
    close() {
      state.closed = true
    }
  }
  return { Database: FakeDatabase, state }
}

test("every proven platform maps to its real kernel mechanism", () => {
  assert.deepEqual(BOARD_SERVICE_KERNEL_LOCK_MECHANISMS, {
    linux: "fcntl",
    darwin: "fcntl",
    win32: "LockFileEx",
  })
  assert.equal(boardServiceKernelLockMechanism("linux"), "fcntl")
  assert.equal(boardServiceKernelLockMechanism("darwin"), "fcntl")
  assert.equal(boardServiceKernelLockMechanism("win32"), "LockFileEx")
  assert.equal(boardServiceKernelLockMechanism("aix"), null)
})

test("an unproven platform fails closed instead of inventing a lock", async (t) => {
  const lockPath = makeLockPath(t)
  await assert.rejects(
    acquireBoardServiceKernelLock({ lockPath, platform: "aix" }),
    (error) => error.code === "ERR_BOARD_SERVICE_UNSUPPORTED_PLATFORM"
  )
})

test("contention is classified from SQLITE_BUSY only, and other failures propagate", async (t) => {
  const lockPath = makeLockPath(t)

  const busy = Object.assign(new Error("database is locked"), { errcode: 5 })
  const contended = fakeDatabase({ beginError: busy })
  const loser = await acquireBoardServiceKernelLock({
    lockPath,
    platform: "linux",
    Database: contended.Database,
    retryBudgetMs: 0,
  })
  assert.equal(loser.owned, false)
  // The fixture simulates a Linux host, so the assertion follows that input,
  // not the platform running the test.
  assert.equal(loser.mechanism, boardServiceKernelLockMechanism("linux"))

  const broken = Object.assign(new Error("disk I/O error"), { errcode: 10 })
  const failing = fakeDatabase({ beginError: broken })
  await assert.rejects(
    acquireBoardServiceKernelLock({ lockPath, platform: "linux", Database: failing.Database }),
    /disk I\/O error/
  )
})

test("transient lock-upgrade contention is retried until one candidate owns the lock", async (t) => {
  const lockPath = makeLockPath(t)
  const busy = Object.assign(new Error("database is locked"), { errcode: 5 })
  let created = 0
  const delays = []
  class FlakyDatabase {
    constructor() {
      this.index = created
      created += 1
      this.isTransaction = false
    }
    exec(sql) {
      if (this.index === 0 && /BEGIN EXCLUSIVE/i.test(sql)) throw busy
      if (/BEGIN EXCLUSIVE/i.test(sql)) this.isTransaction = true
    }
    prepare() {
      return { get: () => ({ journal_mode: "delete" }) }
    }
    close() {}
  }

  const lease = await acquireBoardServiceKernelLock({
    lockPath,
    platform: "linux",
    Database: FlakyDatabase,
    retryBudgetMs: 1000,
    delay: async (ms) => {
      delays.push(ms)
    },
    random: () => 0.5,
  })
  assert.equal(lease.owned, true)
  assert.equal(created, 2, "a BUSY candidate must retry instead of reporting a phantom owner")
  assert.equal(lease.attempts, 2)
  assert.equal(delays.length, 1)
  assert.ok(delays[0] >= 2 && delays[0] <= 20, "the retry backoff is bounded and jittered")
  await lease.release()
})

test("persistent contention is bounded by the retry budget and reports a losing candidate", async (t) => {
  const lockPath = makeLockPath(t)
  const busy = Object.assign(new Error("database is locked"), { errcode: 5 })
  let clock = 0
  let attempts = 0
  class AlwaysBusy {
    constructor() {
      this.isTransaction = false
    }
    exec() {
      attempts += 1
      throw busy
    }
    prepare() {
      return { get: () => ({ journal_mode: "delete" }) }
    }
    close() {}
  }

  const lease = await acquireBoardServiceKernelLock({
    lockPath,
    platform: "linux",
    Database: AlwaysBusy,
    retryBudgetMs: 30,
    now: () => clock,
    delay: async (ms) => {
      clock += ms
    },
    random: () => 1,
  })
  assert.equal(lease.owned, false)
  assert.ok(attempts > 1, "contention is retried before the budget expires")
  assert.ok(clock >= 30, "the retry budget bounds the wait")
  await lease.release()
})

test("a lock database without a rollback journal fails closed", async (t) => {
  const lockPath = makeLockPath(t)
  const wal = fakeDatabase({ journalMode: "wal" })
  await assert.rejects(
    acquireBoardServiceKernelLock({ lockPath, platform: "linux", Database: wal.Database }),
    (error) => error.code === "ERR_BOARD_SERVICE_LOCK_UNSUPPORTED_FILESYSTEM"
  )
})

test("the Windows mechanism is reported for a simulated win32 host", async (t) => {
  const lockPath = makeLockPath(t)
  const fake = fakeDatabase()
  const lease = await acquireBoardServiceKernelLock({
    lockPath,
    platform: "win32",
    Database: fake.Database,
  })
  assert.equal(lease.owned, true)
  assert.equal(lease.mechanism, "LockFileEx")
  await lease.release()
  assert.equal(fake.state.rolledBack, true)
  assert.equal(fake.state.closed, true)
})

test("a real lock file is held exclusively and released on demand", async (t) => {
  const lockPath = makeLockPath(t)
  const first = await acquireBoardServiceKernelLock({ lockPath })
  assert.equal(first.owned, true)
  assert.equal(first.mechanism, boardServiceKernelLockMechanism(process.platform))

  const second = await acquireBoardServiceKernelLock({ lockPath })
  assert.equal(second.owned, false, "a live kernel lock must not be re-acquired")

  await first.release()
  const third = await acquireBoardServiceKernelLock({ lockPath })
  assert.equal(third.owned, true, "releasing the kernel lock allows the next owner")
  await third.release()
})

test("residue cleanup never unlinks the lock journal or its WAL siblings", async () => {
  const paths = resolveBoardServicePaths("/tmp/omagents-residue-probe")
  const calls = []
  const spy = {
    mkdir: async () => {},
    rm: async (target) => {
      calls.push(target)
    },
    readdir: async () => [],
  }
  await cleanupBoardServiceResidue(paths, { fsImpl: spy })
  // The caller owns the EXCLUSIVE transaction, so SQLite holds the journal
  // open. Windows refuses the unlink (EBUSY) and on POSIX it detaches the inode
  // so a later starter can lock a second, distinct file.
  for (const target of calls) {
    assert.doesNotMatch(target, /-journal$|-wal$|-shm$/, target)
  }
  assert.ok(calls.includes(paths.endpointPath))
})
