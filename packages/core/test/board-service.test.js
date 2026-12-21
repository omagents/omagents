import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  acquireBoardServiceKernelLock,
  BOARD_SERVICE_PROTOCOL,
  classifyBoardServiceRecovery,
  connectBoardService,
  ensureBoardService,
  pendingBoardServiceStarts,
  resolveBoardServicePaths,
  stopBoardService,
} from "../src/board-service/index.js"

const fixturePath = fileURLToPath(new URL("./fixtures/board-service-ensure.js", import.meta.url))
const delayedFixturePath = fileURLToPath(
  new URL("./fixtures/board-service-delayed-start.js", import.meta.url)
)
const serviceSourceDirectory = fileURLToPath(new URL("../src/board-service/", import.meta.url))

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

async function waitFor(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await delay(20)
  }
  throw new Error(`${label} timed out`)
}

function makeProfile(t) {
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-board-service-test-"))
  const servicePids = new Set()
  t.after(async () => {
    await stopBoardService({ profileRoot }).catch(() => {})
    for (const pid of servicePids) {
      if (!processAlive(pid)) continue
      try {
        process.kill(pid, "SIGKILL")
      } catch {
        // The service exited between the liveness check and the signal.
      }
    }
    fs.rmSync(profileRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
  })
  return {
    profileRoot,
    track(result) {
      servicePids.add(result.pid)
      return result
    },
  }
}

async function ensureInChild(profileRoot) {
  const child = spawn(process.execPath, [fixturePath, profileRoot], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk) => {
    stdout += chunk
  })
  child.stderr.on("data", (chunk) => {
    stderr += chunk
  })
  const exit = await new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("exit", (code, signal) => resolve({ code, signal }))
  })
  assert.deepEqual(exit, { code: 0, signal: null }, stderr)
  return JSON.parse(stdout)
}

test("on-demand start reuses the existing per-profile service", { timeout: 20000 }, async (t) => {
  const profile = makeProfile(t)
  const first = profile.track(await ensureBoardService({ profileRoot: profile.profileRoot }))
  assert.equal(first.started, true)
  assert.equal(first.reused, false)
  assert.equal(first.profileId.length, 64)
  assert.equal(first.lockMechanism, process.platform === "win32" ? "LockFileEx" : "fcntl")
  assert.equal(first.mutationAdmission, "exclusive")
  assert.equal(first.recovery.status, "clean")

  const second = profile.track(await ensureBoardService({ profileRoot: profile.profileRoot }))
  assert.equal(second.started, false)
  assert.equal(second.reused, true)
  assert.equal(second.serviceId, first.serviceId)
  assert.equal(second.pid, first.pid)
  assert.equal(processAlive(first.pid), true)

  const otherProfile = makeProfile(t)
  const other = otherProfile.track(
    await ensureBoardService({ profileRoot: otherProfile.profileRoot })
  )
  assert.notEqual(other.profileId, first.profileId)
  assert.notEqual(other.serviceId, first.serviceId)
})

test(
  "kill -9 releases the kernel lock, cleans residue, and leaves effects unknown",
  { timeout: 20000 },
  async (t) => {
    const profile = makeProfile(t)
    const paths = resolveBoardServicePaths(profile.profileRoot)
    const first = profile.track(await ensureBoardService({ profileRoot: profile.profileRoot }))
    assert.equal(process.kill(first.pid, "SIGKILL"), true)
    await waitFor(() => !processAlive(first.pid), "killed service exit")

    if (process.platform !== "win32") {
      assert.equal(fs.existsSync(paths.socketPath), true, "a crashed socket leaves residue")
    }
    assert.equal(fs.existsSync(paths.endpointPath), true, "a crashed endpoint leaves residue")
    assert.equal(fs.existsSync(paths.lockPath), true, "lockfile existence is not liveness")
    const staleTemporary = `${paths.endpointPath}.stale.tmp`
    fs.writeFileSync(staleTemporary, "stale")

    const second = profile.track(await ensureBoardService({ profileRoot: profile.profileRoot }))
    assert.equal(second.started, true)
    assert.notEqual(second.serviceId, first.serviceId)
    assert.notEqual(second.pid, first.pid)
    assert.equal(second.recovery.status, "unknown")
    assert.equal(second.recovery.effects, "unknown")
    assert.equal(second.recovery.code, "BOARD_SERVICE_CRASH_UNKNOWN")
    assert.equal(second.recovery.requiresReconciliation, true)
    assert.equal(second.recovery.previousServiceId, first.serviceId)
    assert.equal(second.mutationAdmission, "recovery_required")
    assert.equal(fs.existsSync(staleTemporary), false)

    const contender = await acquireBoardServiceKernelLock({ lockPath: paths.lockPath })
    assert.equal(contender.owned, false)
    await contender.release()
  }
)

test(
  "concurrent independent starts connect to exactly one winning service",
  { timeout: 30000 },
  async (t) => {
    const profile = makeProfile(t)
    const results = await Promise.all(
      Array.from({ length: 6 }, () => ensureInChild(profile.profileRoot))
    )
    for (const result of results) profile.track(result)

    assert.equal(new Set(results.map((result) => result.serviceId)).size, 1)
    assert.equal(new Set(results.map((result) => result.pid)).size, 1)
    assert.equal(results.filter((result) => result.started).length, 1)
    assert.equal(results.filter((result) => result.reused).length, 5)

    const paths = resolveBoardServicePaths(profile.profileRoot)
    const lifecycle = JSON.parse(fs.readFileSync(paths.lifecyclePath, "utf8"))
    assert.equal(lifecycle.serviceId, results[0].serviceId)
    assert.equal(lifecycle.state, "running")
  }
)

test(
  "a reused start cannot leave a late candidate after the winner stops",
  { timeout: 20000 },
  async (t) => {
    const profile = makeProfile(t)
    let delayedChild
    const delayedSpawn = (command, args, options) => {
      delayedChild = spawn(command, [delayedFixturePath, "500", ...args], options)
      return delayedChild
    }

    const reusedPromise = ensureBoardService({
      profileRoot: profile.profileRoot,
      spawnImpl: delayedSpawn,
      timeoutMs: 5000,
    })
    await waitFor(() => delayedChild !== undefined, "delayed candidate spawn")
    const winner = profile.track(await ensureInChild(profile.profileRoot))
    const reused = profile.track(await reusedPromise)
    assert.equal(reused.reused, true)
    assert.equal(reused.serviceId, winner.serviceId)

    await stopBoardService({ profileRoot: profile.profileRoot })
    const outcome = await waitFor(async () => {
      const late = await connectBoardService({ profileRoot: profile.profileRoot })
      if (late) return { late }
      if (delayedChild.exitCode !== null || delayedChild.signalCode !== null) {
        return { late: null }
      }
      return null
    }, "delayed candidate settlement")
    if (outcome.late) profile.track(outcome.late)
    assert.equal(outcome.late, null, "the losing candidate must settle before reuse returns")
    assert.equal(delayedChild.exitCode, 0)
  }
)

test(
  "concurrent in-process starts coalesce into one in-flight start",
  { timeout: 20000 },
  async (t) => {
    const profile = makeProfile(t)
    const first = ensureBoardService({ profileRoot: profile.profileRoot })
    const second = ensureBoardService({ profileRoot: profile.profileRoot })
    // The same pending promise is returned, so a host that connects from several
    // capabilities never spawns competing candidates.
    assert.equal(first, second)
    assert.equal(pendingBoardServiceStarts(), 1)

    const result = profile.track(await first)
    assert.equal(result.started, true)
    assert.equal(pendingBoardServiceStarts(), 0)
    const third = profile.track(await ensureBoardService({ profileRoot: profile.profileRoot }))
    assert.equal(third.reused, true)
    assert.equal(third.serviceId, result.serviceId)
  }
)

test("a start failure is bounded and reports a typed code", { timeout: 20000 }, async (t) => {
  const profile = makeProfile(t)

  await assert.rejects(
    ensureBoardService({
      profileRoot: profile.profileRoot,
      spawnImpl: () => {
        throw new Error("spawn boom")
      },
    }),
    (error) => error.code === "ERR_BOARD_SERVICE_SPAWN_FAILED" && /spawn boom/.test(error.message)
  )
  // A failed start leaves no pending coalesced entry behind.
  assert.equal(pendingBoardServiceStarts(), 0)

  // A candidate that never answers is a bounded timeout, not an unbounded wait.
  const startedAt = Date.now()
  await assert.rejects(
    ensureBoardService({
      profileRoot: profile.profileRoot,
      timeoutMs: 400,
      spawnImpl: () => ({ pid: 424242, once() {}, unref() {} }),
    }),
    (error) => error.code === "ERR_BOARD_SERVICE_START_TIMEOUT"
  )
  assert.ok(Date.now() - startedAt < 5000, "the start is bounded")

  // A candidate that exits non-zero is a startup failure, never liveness.
  await assert.rejects(
    ensureBoardService({
      profileRoot: profile.profileRoot,
      timeoutMs: 5000,
      spawnImpl: () => {
        const handlers = {}
        return {
          pid: 424243,
          once(event, handler) {
            handlers[event] = handler
            if (event === "exit") setTimeout(() => handler(3, null), 20)
          },
          unref() {},
        }
      },
    }),
    (error) => error.code === "ERR_BOARD_SERVICE_START_FAILED" && error.details.exitCode === 3
  )

  // The profile is still usable afterwards.
  const recovered = profile.track(await ensureBoardService({ profileRoot: profile.profileRoot }))
  assert.equal(recovered.started, true)
  assert.equal(recovered.board, "durable")
})

test("the service is an ordinary user child without a system service manager", async () => {
  const sourceFiles = fs.readdirSync(serviceSourceDirectory).filter((name) => name.endsWith(".js"))
  assert.ok(sourceFiles.length > 0)
  for (const name of sourceFiles) {
    const source = fs.readFileSync(path.join(serviceSourceDirectory, name), "utf8")
    assert.doesNotMatch(source, /systemctl|systemd-run|org\.freedesktop\.systemd/)
  }

  const manifest = JSON.parse(
    fs.readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")
  )
  assert.equal(manifest.dependencies["proper-lockfile"], undefined)
  assert.equal(manifest.dependencies["fs-ext"], undefined)
})

test("crash recovery never fabricates settlement or reopens mutation admission", () => {
  const crashed = classifyBoardServiceRecovery({
    schemaVersion: 1,
    protocol: BOARD_SERVICE_PROTOCOL,
    profileId: "profile-a",
    serviceId: "service-a",
    state: "running",
  })
  assert.equal(crashed.status, "unknown")
  assert.equal(crashed.effects, "unknown")
  assert.equal(crashed.requiresReconciliation, true)
  assert.equal(crashed.previousServiceId, "service-a")

  const stopped = classifyBoardServiceRecovery({
    schemaVersion: 1,
    protocol: BOARD_SERVICE_PROTOCOL,
    profileId: "profile-a",
    serviceId: "service-a",
    state: "stopped",
  })
  assert.equal(stopped.status, "clean")
  assert.equal(stopped.requiresReconciliation, false)

  const corrupt = classifyBoardServiceRecovery({ state: "not-a-valid-state" })
  assert.equal(corrupt.status, "unknown")
  assert.equal(corrupt.effects, "unknown")
  assert.equal(corrupt.requiresReconciliation, true)
})

test(
  "a larger concurrent start storm still yields exactly one winning service",
  { timeout: 40000 },
  async (t) => {
    const profile = makeProfile(t)
    const results = await Promise.all(
      Array.from({ length: 16 }, () => ensureInChild(profile.profileRoot))
    )
    for (const result of results) profile.track(result)

    assert.equal(new Set(results.map((result) => result.serviceId)).size, 1)
    assert.equal(new Set(results.map((result) => result.pid)).size, 1)
    assert.equal(results.filter((result) => result.started).length, 1)
    assert.equal(results.filter((result) => result.reused).length, 15)
  }
)

test(
  "an idle service exits on its own and a later client starts a fresh one",
  { timeout: 30000 },
  async (t) => {
    const profile = makeProfile(t)
    const first = profile.track(
      await ensureBoardService({
        profileRoot: profile.profileRoot,
        env: { ...process.env, OMAGENTS_BOARD_SERVICE_IDLE_MS: "300" },
      })
    )
    const paths = resolveBoardServicePaths(profile.profileRoot)
    await waitFor(
      () => !processAlive(first.pid) && !fs.existsSync(paths.endpointPath),
      "idle service exit"
    )

    const second = profile.track(await ensureBoardService({ profileRoot: profile.profileRoot }))
    assert.notEqual(second.serviceId, first.serviceId, "an exited service is not reused")
    assert.equal(second.started, true)
  }
)
