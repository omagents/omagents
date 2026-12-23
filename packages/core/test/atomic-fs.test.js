import assert from "node:assert/strict"
import { test } from "node:test"

import {
  ATOMIC_REPLACE_ATTEMPTS,
  ATOMIC_REPLACE_INITIAL_DELAY_MS,
  ATOMIC_REPLACE_MAX_DELAY_MS,
  isTransientReplaceError,
  replaceWithRetry,
} from "../src/atomic-fs.js"

test("transient Windows sharing failures are retried with bounded backoff", async () => {
  const shared = Object.assign(new Error("operation not permitted, rename"), { code: "EPERM" })
  const delays = []
  let calls = 0
  const fsImpl = {
    async rename(source, target) {
      calls += 1
      if (calls <= 2) throw shared
      return { source, target }
    },
  }

  const result = await replaceWithRetry("source.tmp", "target.json", {
    fsImpl,
    delay: async (ms) => {
      delays.push(ms)
    },
  })
  assert.deepEqual(result, { source: "source.tmp", target: "target.json" })
  assert.equal(calls, 3)
  assert.deepEqual(delays, [
    ATOMIC_REPLACE_INITIAL_DELAY_MS,
    Math.min(ATOMIC_REPLACE_INITIAL_DELAY_MS * 2, ATOMIC_REPLACE_MAX_DELAY_MS),
  ])
})

test("transient sharing retries are bounded and a real permission error fails immediately", async () => {
  const busy = Object.assign(new Error("resource busy, rename"), { code: "EBUSY" })
  let attempts = 0
  await assert.rejects(
    replaceWithRetry("source.tmp", "target.json", {
      fsImpl: {
        async rename() {
          attempts += 1
          throw busy
        },
      },
      attempts: 4,
      delay: async () => {},
    }),
    (error) => error === busy
  )
  assert.equal(attempts, 4, "the retry budget is bounded")

  const denied = Object.assign(new Error("no such file"), { code: "ENOENT" })
  let deniedAttempts = 0
  await assert.rejects(
    replaceWithRetry("source.tmp", "target.json", {
      fsImpl: {
        async rename() {
          deniedAttempts += 1
          throw denied
        },
      },
      delay: async () => {},
    }),
    (error) => error === denied
  )
  assert.equal(deniedAttempts, 1, "non-sharing errors are never retried")

  let accessAttempts = 0
  await assert.rejects(
    replaceWithRetry("source.tmp", "target.json", {
      fsImpl: {
        async rename() {
          accessAttempts += 1
          throw Object.assign(new Error("access denied"), { code: "EACCES" })
        },
      },
      attempts: 3,
      delay: async () => {},
    }),
    /access denied/
  )
  assert.equal(accessAttempts, 3, "ERROR_ACCESS_DENIED is retried within the budget")
  assert.equal(isTransientReplaceError({ code: "EAGAIN" }), true)
  assert.equal(isTransientReplaceError(null), false)
  assert.ok(ATOMIC_REPLACE_ATTEMPTS > 1)
})
