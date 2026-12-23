import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  acquireProcessProfileRuntime,
  acquireProfileOwnership,
  assertProfileWriterWindow,
  writeProfileWriterMarker,
  assertWriterWindow,
  inspectProfileOwnership,
  PROFILE_OWNERSHIP_CODES,
  PROFILE_OWNERSHIP_PROTOCOL,
  PROFILE_RECOVERY_CLAIM_SUFFIX,
  ProfileOwnershipError,
  recoverProfileOwnership,
} from "../src/profile-ownership.js"

const modulePath = fileURLToPath(new URL("../src/profile-ownership.js", import.meta.url))

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-ownership-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }))
  return root
}

function makeLegacyLock({ owned = true, owner = { pid: 1 }, reason } = {}) {
  const events = []
  return {
    events,
    claimCalls: 0,
    releaseCalls: 0,
    async claim() {
      this.claimCalls += 1
      events.push("claim")
      return owned ? { owned: true, owner } : { owned: false, owner, reason }
    },
    async release() {
      this.releaseCalls += 1
      events.push("release")
    },
  }
}

function within(promise, label, timeout = 2000) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeout)
    }),
  ]).finally(() => clearTimeout(timer))
}

test("atomic mkdir tenure admits exactly one writer and releases only after drain", async (t) => {
  const root = makeRoot(t)
  const lockDirectory = path.join(root, "tenure")

  const owner = await acquireProfileOwnership({ lockDirectory })
  assert.equal(owner.status, "owned")
  assert.equal(owner.owned, true)
  assert.equal(owner.admissionOpen, true)

  const contender = await acquireProfileOwnership({ lockDirectory })
  assert.equal(contender.status, "not_owner")
  assert.equal(contender.owned, false)
  assert.equal(contender.admissionOpen, undefined)
  assert.equal(fs.existsSync(lockDirectory), true, "a losing acquirer never deletes the tenure")

  // A write admitted before close keeps the tenure across readback, fsync and
  // the atomic replace; a second acquirer must fail during that window.
  let releaseAdmission
  const admission = owner.admit(
    () =>
      new Promise((resolve) => {
        releaseAdmission = resolve
      })
  )
  const during = await acquireProfileOwnership({ lockDirectory })
  assert.equal(during.status, "not_owner")

  let closed = false
  const closing = owner.close({ drain: async () => {} }).then(() => {
    closed = true
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(closed, false, "close waits for the in-flight mutation")
  releaseAdmission()
  await admission
  await closing
  assert.equal(closed, true)
  assert.equal(fs.existsSync(lockDirectory), false, "release happens after the drain")

  const next = await acquireProfileOwnership({ lockDirectory })
  assert.equal(next.status, "owned")
  await next.close()
})

test("an existing or unreadable tenure is read-only recovery_required, never auto-taken over", async (t) => {
  const root = makeRoot(t)
  const lockDirectory = path.join(root, "tenure")

  const first = await acquireProfileOwnership({ lockDirectory })
  assert.equal(first.status, "owned")
  // Simulate a crash: the tenure is left behind with an unreadable owner file.
  await fsp.writeFile(path.join(lockDirectory, "owner.json"), "{not json", "utf8")

  const inspected = await inspectProfileOwnership(lockDirectory)
  assert.equal(inspected.status, "recovery_required")

  const blocked = await acquireProfileOwnership({ lockDirectory })
  assert.equal(blocked.status, "recovery_required")
  assert.equal(blocked.owned, false)
  assert.equal(blocked.readOnly, true)
  assert.equal(
    fs.existsSync(lockDirectory),
    true,
    "normal acquisition never removes a stale tenure"
  )

  await assert.rejects(
    recoverProfileOwnership({ lockDirectory, operator: "operator" }),
    (error) =>
      error instanceof ProfileOwnershipError &&
      error.code === PROFILE_OWNERSHIP_CODES.MAINTENANCE_WINDOW_REQUIRED
  )
  await assert.rejects(
    recoverProfileOwnership({ lockDirectory, confirmQuiescent: true }),
    (error) => error.code === PROFILE_OWNERSHIP_CODES.MAINTENANCE_WINDOW_REQUIRED
  )

  // Only an external operator with a confirmed quiescent window may recover.
  const recovered = await recoverProfileOwnership({
    lockDirectory,
    confirmQuiescent: true,
    operator: "on-call-engineer",
  })
  assert.equal(recovered.recovered, true)
  assert.equal((await inspectProfileOwnership(lockDirectory)).status, "free")

  const reacquired = await acquireProfileOwnership({ lockDirectory })
  assert.equal(reacquired.status, "owned")
  await reacquired.close()
})

test("concurrent maintenance recoverers do not both succeed", async (t) => {
  const root = makeRoot(t)
  const lockDirectory = path.join(root, "tenure")
  const owner = await acquireProfileOwnership({ lockDirectory })
  assert.equal(owner.status, "owned")

  const results = await Promise.allSettled([
    recoverProfileOwnership({ lockDirectory, confirmQuiescent: true, operator: "operator-a" }),
    recoverProfileOwnership({ lockDirectory, confirmQuiescent: true, operator: "operator-b" }),
  ])
  // Exactly one recovery may claim the tenure. The loser reports either the
  // raced rejection (its rename lost) or a "free" inspection after the winner
  // already moved the directory — which one depends on filesystem timing.
  const recovered = results.filter(
    (result) => result.status === "fulfilled" && result.value?.recovered === true
  )
  assert.equal(recovered.length, 1)
  const loser = results.find((result) => result !== recovered[0])
  assert.ok(
    (loser.status === "rejected" && loser.reason.code === PROFILE_OWNERSHIP_CODES.RECOVERY_RACED) ||
      (loser.status === "fulfilled" && loser.value?.recovered === false),
    `the concurrent loser must report a raced rejection or a free post-rename state, got ${JSON.stringify(
      loser.status === "rejected" ? loser.reason?.code : loser.value
    )}`
  )
})

test("recovery claims with an atomic mkdir that a live owner blocks", async (t) => {
  const root = makeRoot(t)
  const lockDirectory = path.join(root, "tenure")
  const owner = await acquireProfileOwnership({ lockDirectory })
  assert.equal(owner.status, "owned")

  // A claim directory carrying a live PID is another recoverer in flight. Only
  // `mkdir` can express this atomically on every platform; a directory rename
  // reports success for both racers on Windows.
  const claimDirectory = `${lockDirectory}${PROFILE_RECOVERY_CLAIM_SUFFIX}`
  fs.mkdirSync(claimDirectory, { recursive: true })
  fs.writeFileSync(
    path.join(claimDirectory, "owner.json"),
    `${JSON.stringify({
      schemaVersion: 1,
      protocol: PROFILE_OWNERSHIP_PROTOCOL,
      pid: process.pid,
      hostname: os.hostname(),
      acquiredAt: new Date().toISOString(),
      token: "held-claim",
    })}\n`
  )

  await assert.rejects(
    recoverProfileOwnership({ lockDirectory, confirmQuiescent: true, operator: "operator" }),
    (error) => {
      assert.equal(error.code, PROFILE_OWNERSHIP_CODES.RECOVERY_RACED)
      assert.equal(error.holder.pid, process.pid)
      return true
    }
  )

  // The tenure and the live claim are both untouched.
  assert.equal((await inspectProfileOwnership(lockDirectory)).status, "held")
  assert.equal(fs.existsSync(claimDirectory), true)
})

test("a claim left behind by a crashed recoverer is taken over", async (t) => {
  const root = makeRoot(t)
  const lockDirectory = path.join(root, "tenure")
  const owner = await acquireProfileOwnership({ lockDirectory })
  assert.equal(owner.status, "owned")

  const claimDirectory = `${lockDirectory}${PROFILE_RECOVERY_CLAIM_SUFFIX}`
  fs.mkdirSync(claimDirectory, { recursive: true })
  fs.writeFileSync(
    path.join(claimDirectory, "owner.json"),
    `${JSON.stringify({
      schemaVersion: 1,
      protocol: PROFILE_OWNERSHIP_PROTOCOL,
      // No such process: this is what a crash between mkdir and cleanup leaves.
      pid: 2147483646,
      hostname: os.hostname(),
      acquiredAt: new Date().toISOString(),
      token: "dead-claim",
    })}\n`
  )

  const recovered = await recoverProfileOwnership({
    lockDirectory,
    confirmQuiescent: true,
    operator: "operator",
    // The liveness probe is injected so this asserts our claim logic rather than
    // the host's PID semantics for a recycled identifier.
    processAlive: () => false,
  })

  assert.equal(recovered.recovered, true)
  assert.equal((await inspectProfileOwnership(lockDirectory)).status, "free")
  assert.equal(fs.existsSync(claimDirectory), false, "the claim is always cleaned up")
})

test("a claim that names another host is never stolen", async (t) => {
  const root = makeRoot(t)
  const lockDirectory = path.join(root, "tenure")
  await acquireProfileOwnership({ lockDirectory })

  const claimDirectory = `${lockDirectory}${PROFILE_RECOVERY_CLAIM_SUFFIX}`
  fs.mkdirSync(claimDirectory, { recursive: true })
  fs.writeFileSync(
    path.join(claimDirectory, "owner.json"),
    `${JSON.stringify({
      schemaVersion: 1,
      protocol: PROFILE_OWNERSHIP_PROTOCOL,
      pid: 2147483646,
      hostname: "another-host",
      acquiredAt: new Date().toISOString(),
      token: "foreign-claim",
    })}\n`
  )

  // A PID from another host cannot be probed, so liveness is unproven.
  await assert.rejects(
    recoverProfileOwnership({ lockDirectory, confirmQuiescent: true, operator: "operator" }),
    (error) => error.code === PROFILE_OWNERSHIP_CODES.RECOVERY_RACED
  )
})

test("recovery leaves no renamed tenure copy behind", async (t) => {
  const root = makeRoot(t)
  const lockDirectory = path.join(root, "tenure")
  await acquireProfileOwnership({ lockDirectory })

  const recovered = await recoverProfileOwnership({
    lockDirectory,
    confirmQuiescent: true,
    operator: "operator",
  })

  assert.equal(recovered.recovered, true)
  assert.equal(fs.existsSync(`${lockDirectory}${PROFILE_RECOVERY_CLAIM_SUFFIX}`), false)
  assert.deepEqual(
    fs.readdirSync(root).filter((entry) => entry.includes(".recovering-")),
    [],
    "no renamed tenure copy survives recovery"
  )
})

test("an unreadable claim is trusted as in-flight until its grace window ends", async (t) => {
  const root = makeRoot(t)
  const lockDirectory = path.join(root, "tenure")
  await acquireProfileOwnership({ lockDirectory })

  // `mkdir` and the owner-record write are separate syscalls, so a second
  // recoverer can observe a claim directory that has no record yet. It belongs
  // to a live recoverer and must not be stolen.
  const claimDirectory = `${lockDirectory}${PROFILE_RECOVERY_CLAIM_SUFFIX}`
  fs.mkdirSync(claimDirectory, { recursive: true })

  await assert.rejects(
    recoverProfileOwnership({ lockDirectory, confirmQuiescent: true, operator: "operator" }),
    (error) => error.code === PROFILE_OWNERSHIP_CODES.RECOVERY_RACED
  )
  assert.equal(fs.existsSync(claimDirectory), true)
  assert.equal((await inspectProfileOwnership(lockDirectory)).status, "held")
})

test("an abandoned claim without an owner record is cleared after the grace window", async (t) => {
  const root = makeRoot(t)
  const lockDirectory = path.join(root, "tenure")
  await acquireProfileOwnership({ lockDirectory })

  const claimDirectory = `${lockDirectory}${PROFILE_RECOVERY_CLAIM_SUFFIX}`
  fs.mkdirSync(claimDirectory, { recursive: true })
  // A crash between mkdir and the owner-record write leaves exactly this.
  const stale = new Date(Date.now() - 60_000)
  fs.utimesSync(claimDirectory, stale, stale)

  const recovered = await recoverProfileOwnership({
    lockDirectory,
    confirmQuiescent: true,
    operator: "operator",
  })

  assert.equal(recovered.recovered, true)
  assert.equal((await inspectProfileOwnership(lockDirectory)).status, "free")
  assert.equal(fs.existsSync(claimDirectory), false)
})

test("the tenure owner records the host name, not the HOSTNAME environment value", async (t) => {
  const root = makeRoot(t)
  const lockDirectory = path.join(root, "tenure")
  const previous = process.env.HOSTNAME
  t.after(() => {
    if (previous === undefined) delete process.env.HOSTNAME
    else process.env.HOSTNAME = previous
  })

  // A shell or launcher may set HOSTNAME, and a Bun/Pi host often runs with it
  // unset. The tenure must always name the real host so liveness checks never
  // mistake the local writer for another machine (or vice versa).
  process.env.HOSTNAME = "not-this-host"
  const withEnv = await acquireProfileOwnership({ lockDirectory })
  assert.equal(withEnv.status, "owned")
  const firstRecord = JSON.parse(fs.readFileSync(path.join(lockDirectory, "owner.json"), "utf8"))
  assert.equal(firstRecord.hostname, os.hostname())
  await withEnv.close()

  delete process.env.HOSTNAME
  const withoutEnv = await acquireProfileOwnership({ lockDirectory })
  assert.equal(withoutEnv.status, "owned")
  const secondRecord = JSON.parse(fs.readFileSync(path.join(lockDirectory, "owner.json"), "utf8"))
  assert.equal(secondRecord.hostname, os.hostname())
  await withoutEnv.close()
})

test("a cross-process contender cannot acquire a held tenure", async (t) => {
  const root = makeRoot(t)
  const lockDirectory = path.join(root, "tenure")
  const owner = await acquireProfileOwnership({ lockDirectory })
  assert.equal(owner.status, "owned")

  const script = `
    import { acquireProfileOwnership } from ${JSON.stringify(pathToFileURL(modulePath).href)}
    const result = await acquireProfileOwnership({ lockDirectory: ${JSON.stringify(lockDirectory)} })
    process.stdout.write(JSON.stringify({ status: result.status }))
  `
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk) => {
    stdout += chunk
  })
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject)
    child.on("exit", resolve)
  })
  assert.equal(code, 0)
  assert.deepEqual(JSON.parse(stdout), { status: "not_owner" })
  await owner.close()
})

test("Pi dual-lock claims legacy first, rolls back a failed tenure, and releases in reverse order", async (t) => {
  const root = makeRoot(t)
  const lockDirectory = path.join(root, "tenure")

  const failedLegacy = makeLegacyLock()
  // A pre-existing tenure makes the second acquisition fail after the legacy
  // lock was already claimed; that legacy lock must be released immediately.
  const held = await acquireProfileOwnership({ lockDirectory })
  const partial = await acquireProfileOwnership({
    lockDirectory,
    legacyLock: failedLegacy,
  })
  assert.equal(partial.status, "not_owner")
  assert.equal(failedLegacy.claimCalls, 1)
  assert.equal(failedLegacy.releaseCalls, 1)
  await held.close()

  const legacy = makeLegacyLock()
  const dual = await acquireProfileOwnership({ lockDirectory, legacyLock: legacy })
  assert.equal(dual.status, "owned")
  assert.deepEqual(legacy.events, ["claim"])
  assert.equal(fs.existsSync(lockDirectory), true)

  await dual.close()
  assert.deepEqual(legacy.events, ["claim", "release"])
  assert.equal(legacy.releaseCalls, 1)

  const notClaimed = makeLegacyLock({ owned: false, owner: { pid: 4242 }, reason: "held" })
  const blocked = await acquireProfileOwnership({
    lockDirectory,
    legacyLock: notClaimed,
  })
  assert.equal(blocked.status, "not_owner")
  assert.equal(blocked.reason, "held")
  assert.equal(notClaimed.releaseCalls, 0)
  assert.equal(fs.existsSync(lockDirectory), false, "tenure is never claimed without both locks")
})

test("mixed-version OpenCode/DSH writers require a confirmed maintenance window", () => {
  const free = assertWriterWindow({
    host: "dsh",
    existing: { protocol: undefined, hasBoard: false },
    target: { protocol: PROFILE_OWNERSHIP_PROTOCOL },
  })
  assert.equal(free.upgradeRequired, false)

  for (const [existing, target] of [
    [{ protocol: undefined, hasBoard: true }, { protocol: PROFILE_OWNERSHIP_PROTOCOL }],
    [{ protocol: PROFILE_OWNERSHIP_PROTOCOL, hasBoard: true }, { protocol: undefined }],
    [{ protocol: "legacy-lock-v1", hasBoard: true }, { protocol: PROFILE_OWNERSHIP_PROTOCOL }],
  ]) {
    assert.throws(
      () => assertWriterWindow({ host: "opencode-v2", existing, target }),
      (error) => error.code === PROFILE_OWNERSHIP_CODES.UNSUPPORTED_WRITER
    )
  }

  const confirmed = assertWriterWindow({
    host: "opencode-v2",
    existing: { protocol: undefined, hasBoard: true },
    target: { protocol: PROFILE_OWNERSHIP_PROTOCOL },
    confirmMaintenanceWindow: true,
  })
  assert.equal(confirmed.confirmed, true)
  assert.equal(confirmed.upgradeRequired, true)
})

test("same-process profile runtimes are refcounted singletons", async (t) => {
  const created = []
  const factory = async () => {
    const runtime = {
      disposed: 0,
      async dispose() {
        this.disposed += 1
      },
    }
    created.push(runtime)
    return runtime
  }

  const first = await acquireProcessProfileRuntime("profile:a", factory)
  const second = await acquireProcessProfileRuntime("profile:a", factory)
  assert.equal(first.runtime, second.runtime)
  assert.equal(second.reused, true)
  assert.equal(created.length, 1)

  await first.release()
  assert.equal(created[0].disposed, 0, "one live reference keeps the runtime")
  await second.release()
  assert.equal(created[0].disposed, 1)

  const third = await acquireProcessProfileRuntime("profile:a", factory)
  assert.equal(created.length, 2)
  await third.release()
})

test("a legacy Board or a different writer protocol requires a confirmed maintenance window", async (t) => {
  const root = makeRoot(t)
  const boardPath = path.join(root, "job-board.json")

  // No Board: the first tenure writer is admitted and stamps its marker.
  const first = await assertProfileWriterWindow({ boardPath, host: "dsh" })
  assert.equal(first.gate.upgradeRequired, false)
  await writeProfileWriterMarker({ boardPath, host: "dsh" })
  assert.equal(fs.existsSync(path.join(root, "profile-writer.json")), true)

  // A marker with the current protocol is compatible on restart.
  const restarted = await assertProfileWriterWindow({ boardPath, host: "dsh" })
  assert.equal(restarted.gate.confirmed, undefined)

  // A legacy Board without any marker needs an explicit maintenance window.
  const legacyPath = path.join(root, "legacy", "job-board.json")
  await fsp.mkdir(path.dirname(legacyPath), { recursive: true })
  await fsp.writeFile(legacyPath, JSON.stringify({ version: 2, revision: 0, jobs: [] }), "utf8")
  await assert.rejects(
    assertProfileWriterWindow({ boardPath: legacyPath, host: "opencode-v2" }),
    (error) => error.code === PROFILE_OWNERSHIP_CODES.UNSUPPORTED_WRITER
  )
  const confirmed = await assertProfileWriterWindow({
    boardPath: legacyPath,
    host: "opencode-v2",
    confirmMaintenanceWindow: true,
  })
  assert.equal(confirmed.gate.confirmed, true)
  assert.equal(confirmed.gate.upgradeRequired, true)

  // A marker written by a different protocol is also gated.
  const otherPath = path.join(root, "other", "job-board.json")
  await fsp.mkdir(path.dirname(otherPath), { recursive: true })
  await fsp.writeFile(otherPath, JSON.stringify({ version: 2, revision: 0, jobs: [] }), "utf8")
  await fsp.writeFile(
    path.join(path.dirname(otherPath), "profile-writer.json"),
    JSON.stringify({ protocol: "legacy-lock-v1" }),
    "utf8"
  )
  await assert.rejects(
    assertProfileWriterWindow({ boardPath: otherPath, host: "dsh" }),
    (error) => error.code === PROFILE_OWNERSHIP_CODES.UNSUPPORTED_WRITER
  )
})

test("a directory fsync failure still admits the durable writer", async (t) => {
  // Windows cannot fsync a directory handle opened read-only (FlushFileBuffers
  // requires write access), so the tenure's directory fsync is best-effort:
  // ownership must still be granted and stay releasable.
  const root = makeRoot(t)
  const lockDirectory = path.join(root, "profile", "tenure")
  const fsImpl = {
    ...fsp,
    async open(target, flags, mode) {
      const handle = await fsp.open(target, flags, mode)
      if (path.resolve(String(target)) !== path.resolve(lockDirectory)) return handle
      return {
        writeFile: (data, encoding) => handle.writeFile(data, encoding),
        sync: async () => {
          const error = new Error("operation not permitted, fsync")
          error.code = "EPERM"
          throw error
        },
        close: () => handle.close(),
      }
    },
  }
  const ownership = await acquireProfileOwnership({ lockDirectory, fsImpl })
  assert.equal(ownership.status, "owned")
  assert.equal(ownership.owned, true)
  assert.equal(ownership.durable, true)
  assert.equal(fs.existsSync(path.join(lockDirectory, "owner.json")), true)
  await ownership.close()
  assert.equal(fs.existsSync(path.join(lockDirectory, "owner.json")), false)
})
