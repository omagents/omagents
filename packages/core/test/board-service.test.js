import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  acquireBoardServiceKernelLock,
  BOARD_SERVICE_LOOPBACK,
  boardServiceServiceLogTailForTest,
  callBoardService,
  BOARD_SERVICE_PROTOCOL,
  classifyBoardServiceRecovery,
  connectBoardService,
  ensureBoardService,
  isBoardServiceLoopbackAddress,
  pendingBoardServiceStarts,
  recoverBoardServiceProfile,
  resolveBoardServicePaths,
  resolveBoardServiceRuntime,
  stopBoardService,
} from "../src/board-service/index.js"
import { platformPath } from "../src/platform-path.js"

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
    // Sixteen simultaneous cold starts are slow on shared runners; the bound
    // stays finite but does not mistake a loaded host for a dead service.
    env: { ...process.env, OMAGENTS_TEST_BOARD_SERVICE_TIMEOUT_MS: "30000" },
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
  "operator recovery clears crash evidence and stale tenure only while no service owns the profile",
  { timeout: 30000 },
  async (t) => {
    const profile = makeProfile(t)
    const paths = resolveBoardServicePaths(profile.profileRoot)
    const first = profile.track(await ensureBoardService({ profileRoot: profile.profileRoot }))
    assert.equal(process.kill(first.pid, "SIGKILL"), true)
    await waitFor(() => !processAlive(first.pid), "killed service exit")

    const tenureDirectory = path.join(profile.profileRoot, "omagents", "profile-tenure")
    assert.equal(fs.existsSync(paths.lifecyclePath), true, "crash evidence exists after SIGKILL")
    assert.equal(
      fs.existsSync(path.join(tenureDirectory, "owner.json")),
      true,
      "tenure is stale-held"
    )

    await assert.rejects(
      () => recoverBoardServiceProfile({ profileRoot: profile.profileRoot }),
      (error) => error.code === "ERR_PROFILE_MAINTENANCE_WINDOW_REQUIRED"
    )
    await assert.rejects(
      () =>
        recoverBoardServiceProfile({ profileRoot: profile.profileRoot, confirmQuiescent: true }),
      (error) => error.code === "ERR_PROFILE_MAINTENANCE_WINDOW_REQUIRED"
    )

    const stuck = profile.track(await ensureBoardService({ profileRoot: profile.profileRoot }))
    assert.equal(stuck.mutationAdmission, "recovery_required")
    await assert.rejects(
      () =>
        recoverBoardServiceProfile({
          profileRoot: profile.profileRoot,
          confirmQuiescent: true,
          operator: "fixture-operator",
        }),
      (error) => error.code === "ERR_BOARD_SERVICE_RECOVERY_BUSY"
    )
    await stopBoardService({ profileRoot: profile.profileRoot })
    await waitFor(() => !processAlive(stuck.pid), "recovery-required service exit")

    const recovered = await recoverBoardServiceProfile({
      profileRoot: profile.profileRoot,
      confirmQuiescent: true,
      operator: "fixture-operator",
    })
    assert.equal(recovered.recovered, true)
    assert.equal(fs.existsSync(paths.lifecyclePath), false, "evidence leaves the active location")
    assert.equal(path.dirname(recovered.archivedLifecyclePath), paths.directory)
    const archived = JSON.parse(fs.readFileSync(recovered.archivedLifecyclePath, "utf8"))
    assert.equal(archived.serviceId, stuck.serviceId)
    assert.equal(archived.state, "stopped")
    assert.equal(archived.recovery.requiresReconciliation, true)
    assert.equal(archived.recovery.previousServiceId, first.serviceId)
    assert.equal(recovered.tenure.recovered, true)
    assert.equal(fs.existsSync(tenureDirectory), false)

    const fresh = profile.track(await ensureBoardService({ profileRoot: profile.profileRoot }))
    assert.equal(fresh.mutationAdmission, "exclusive")
    assert.equal(fresh.recovery.status, "clean")
    assert.equal(fresh.recovery.requiresReconciliation, false)

    const clean = makeProfile(t)
    const noop = await recoverBoardServiceProfile({
      profileRoot: clean.profileRoot,
      confirmQuiescent: true,
      operator: "fixture-operator",
    })
    assert.equal(noop.recovered, false)
    assert.equal(noop.reason, "clean")
    assert.equal(noop.archivedLifecyclePath, null)
    assert.equal(
      fs.existsSync(resolveBoardServicePaths(clean.profileRoot).directory),
      false,
      "a clean profile gains no service directory from a no-op recovery"
    )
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

test(
  "a candidate that exits cleanly without a service is replaced",
  { timeout: 20000 },
  async (t) => {
    const profile = makeProfile(t)
    let spawns = 0
    const result = profile.track(
      await ensureBoardService({
        profileRoot: profile.profileRoot,
        timeoutMs: 8000,
        spawnImpl: (command, args, options) => {
          spawns += 1
          if (spawns === 1) {
            // A candidate that loses the lock exits cleanly; if no winner ever
            // publishes an endpoint, the client must spawn a bounded replacement
            // instead of waiting for a phantom winner until the deadline.
            const handlers = {}
            return {
              pid: 424244,
              once(event, handler) {
                handlers[event] = handler
                if (event === "exit") setTimeout(() => handler(0, null), 10)
              },
              unref() {},
            }
          }
          return spawn(command, args, options)
        },
      })
    )
    assert.equal(spawns, 2)
    assert.equal(result.started, true)
    assert.equal(result.board, "durable")
  }
)

test("Board Service runtime resolution follows win32 and POSIX path semantics on every host", () => {
  const win32 = platformPath("win32")
  const posix = platformPath("linux")
  const windowsPi = "C:\\Program Files\\Pi\\pi.exe"
  const windowsNode = "C:\\Program Files\\Node\\node.exe"
  const windowsBun = "C:\\Tools\\bun\\bun.exe"
  const posixPi = "/usr/lib/pi-coding-agent/pi"
  const posixNode = "/usr/bin/node"
  const posixBun = "/opt/bun/bin/bun"

  // Windows: a packaged Bun host uses its embedded runtime before any external
  // PATH Node installation and receives the explicit BUN_BE_BUN marker.
  assert.deepEqual(
    resolveBoardServiceRuntime({
      execPath: windowsPi,
      platform: "win32",
      env: { PATH: [win32.dirname(windowsNode), win32.dirname(windowsPi)].join(win32.delimiter) },
      versions: { bun: "1.4.4" },
      exists: (candidate) => [windowsPi, windowsNode].includes(candidate),
    }),
    { command: windowsPi, env: { BUN_BE_BUN: "1" } }
  )

  // Windows: PATH fallback splits with `;`, looks for `.exe` names, and joins
  // with the Windows separator. This passed on Linux even when the resolver
  // still used the host path module, which is how the regression reached CI.
  assert.deepEqual(
    resolveBoardServiceRuntime({
      execPath: "C:\\host\\launcher.exe",
      platform: "win32",
      env: { PATH: ["D:\\missing", win32.dirname(windowsNode)].join(win32.delimiter) },
      versions: {},
      exists: (candidate) => candidate === windowsNode,
    }),
    { command: windowsNode, env: {} }
  )
  assert.deepEqual(
    resolveBoardServiceRuntime({
      execPath: windowsPi,
      platform: "win32",
      env: { PATH: "", OMAGENTS_NODE: "C:\\custom\\node.exe" },
      versions: {},
      exists: (candidate) => candidate === "C:\\custom\\node.exe",
    }),
    { command: "C:\\custom\\node.exe", env: {} }
  )
  assert.deepEqual(
    resolveBoardServiceRuntime({
      execPath: windowsBun,
      platform: "win32",
      env: { PATH: "" },
      versions: { bun: "1.4.4" },
      exists: (candidate) => candidate === windowsBun,
    }),
    { command: windowsBun, env: {} }
  )

  // POSIX: override resolution, embedded Bun precedence, direct executables,
  // PATH fallback, and the missing-runtime failure all behave the same on a
  // Windows host because the resolver asks for POSIX path semantics.
  assert.deepEqual(
    resolveBoardServiceRuntime({
      execPath: posixPi,
      platform: "linux",
      env: { PATH: posix.dirname(posixNode), OMAGENTS_NODE: "/custom/node" },
      versions: { bun: "1.4.4" },
      exists: (candidate) => [posixPi, posixNode, "/custom/node"].includes(candidate),
    }),
    { command: "/custom/node", env: {} }
  )
  assert.deepEqual(
    resolveBoardServiceRuntime({
      execPath: posixPi,
      platform: "linux",
      env: { PATH: posix.dirname(posixNode) },
      versions: { bun: "1.4.4" },
      exists: (candidate) => [posixPi, posixNode].includes(candidate),
    }),
    { command: posixPi, env: { BUN_BE_BUN: "1" } }
  )
  assert.deepEqual(
    resolveBoardServiceRuntime({
      execPath: posixNode,
      platform: "linux",
      env: { PATH: "" },
      versions: {},
      exists: (candidate) => candidate === posixNode,
    }),
    { command: posixNode, env: {} }
  )
  assert.deepEqual(
    resolveBoardServiceRuntime({
      execPath: posixBun,
      platform: "linux",
      env: { PATH: "" },
      versions: { bun: "1.4.4" },
      exists: (candidate) => candidate === posixBun,
    }),
    { command: posixBun, env: {} }
  )
  assert.deepEqual(
    resolveBoardServiceRuntime({
      execPath: "/usr/lib/host/launcher",
      platform: "linux",
      env: {
        PATH: ["/missing", posix.dirname(posixNode), posix.dirname(posixBun)].join(posix.delimiter),
      },
      versions: {},
      exists: (candidate) => [posixNode, posixBun].includes(candidate),
    }),
    { command: posixNode, env: {} }
  )
  assert.deepEqual(
    resolveBoardServiceRuntime({
      execPath: "/usr/lib/host/launcher",
      platform: "linux",
      env: { PATH: posix.dirname(posixBun) },
      versions: {},
      exists: (candidate) => candidate === posixBun,
    }),
    { command: posixBun, env: {} }
  )
  assert.equal(
    resolveBoardServiceRuntime({
      execPath: "/usr/lib/host/launcher",
      platform: "linux",
      env: { PATH: "" },
      versions: {},
      exists: () => false,
    }),
    undefined
  )
})

test(
  "a host without any JavaScript runtime fails the start with a typed code",
  { timeout: 20000 },
  async (t) => {
    const profile = makeProfile(t)
    await assert.rejects(
      ensureBoardService({
        profileRoot: profile.profileRoot,
        execPath: "/usr/lib/host/launcher",
        env: { PATH: "" },
        versions: {},
        exists: () => false,
        spawnImpl: () => {
          throw new Error("must not spawn")
        },
      }),
      (error) => error.code === "ERR_BOARD_SERVICE_RUNTIME_UNAVAILABLE"
    )
    assert.equal(pendingBoardServiceStarts(), 0)
  }
)

test(
  "the embedded Bun runtime is passed to the service child through BUN_BE_BUN",
  { timeout: 20000 },
  async (t) => {
    const profile = makeProfile(t)
    const piBinary = path.join("/usr/lib/pi-coding-agent", "pi")
    let captured
    await assert.rejects(
      ensureBoardService({
        profileRoot: profile.profileRoot,
        execPath: piBinary,
        env: { PATH: "", BUN_BE_BUN: "0" },
        versions: { bun: "1.4.4" },
        exists: (candidate) => candidate === piBinary,
        spawnImpl: (command, args, options) => {
          captured = { command, args, env: options.env }
          throw new Error("stop after capture")
        },
      }),
      (error) => error.code === "ERR_BOARD_SERVICE_SPAWN_FAILED"
    )
    assert.equal(captured.command, piBinary)
    assert.equal(captured.env.BUN_BE_BUN, "1")
    assert.deepEqual(captured.args.slice(1, 3), ["--profile-root", profile.profileRoot])
  }
)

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
  { timeout: 90000 },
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

test("a failed candidate's stderr is quoted in the typed start failure", async (t) => {
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-service-log-"))
  t.after(() => fs.rmSync(profileRoot, { recursive: true, force: true }))
  // The candidate is a real child process writing to the inherited descriptor.
  // It stands in for the real service entry, which only prints its own startup
  // error on a platform-specific failure we cannot provoke on every host.
  // The candidate prints its own profile path, so the redaction is exercised.
  const spawnImpl = (command, args, options) =>
    spawn(
      process.execPath,
      [
        "-e",
        "process.stderr.write(`service exploded: probe ${process.argv[1]}\\n`);process.exit(1)",
        profileRoot,
      ],
      options
    )
  await assert.rejects(
    ensureBoardService({ profileRoot, spawnImpl, timeoutMs: 5000, backoffMs: [5, 10] }),
    (error) => {
      assert.equal(error.code, "ERR_BOARD_SERVICE_START_FAILED")
      assert.match(error.message, /service exploded: probe/)
      // The diagnostic must not disclose the profile path.
      assert.equal(error.message.includes(profileRoot), false)
      assert.equal(error.message.includes("<profile>"), true)
      return true
    }
  )
  const log = fs.readFileSync(
    path.join(profileRoot, "omagents", "board-service", "service.log"),
    "utf8"
  )
  assert.match(log, /service exploded: probe/)
})

test("the service log tail is bounded and redacted", () => {
  const paths = resolveBoardServicePaths("/tmp/omagents-log-tail-probe")
  const huge = `${"x".repeat(20000)} ${paths.profileRoot}`
  const tail = boardServiceServiceLogTailForTest(huge, paths.profileRoot)
  assert.ok(Buffer.byteLength(tail) <= 8192)
  assert.equal(tail.includes(paths.profileRoot), false)
  assert.equal(tail.endsWith("<profile>"), true)
})

test("the service publishes a loopback endpoint and rejects a non-loopback peer", async (t) => {
  const profile = makeProfile(t)
  const service = profile.track(await ensureBoardService({ profileRoot: profile.profileRoot }))
  const paths = resolveBoardServicePaths(profile.profileRoot)
  const endpoint = JSON.parse(fs.readFileSync(paths.endpointPath, "utf8"))
  // A port, not a filesystem path: the transport is identical on every host.
  assert.equal("socketPath" in paths, false)
  assert.equal(endpoint.host, BOARD_SERVICE_LOOPBACK)
  assert.ok(Number.isInteger(endpoint.port) && endpoint.port > 0)
  assert.equal(service.pid, endpoint.pid)
})

test("only a loopback peer address may reach the service", () => {
  for (const address of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
    assert.equal(isBoardServiceLoopbackAddress(address), true, address)
  }
  for (const address of ["10.0.0.5", "192.168.1.2", "::ffff:10.0.0.5", "", undefined]) {
    assert.equal(isBoardServiceLoopbackAddress(address), false, String(address))
  }
})

test("a stalled status probe is a retryable unavailable result, not a failed start", async (t) => {
  const profile = makeProfile(t)
  const paths = resolveBoardServicePaths(profile.profileRoot)
  fs.mkdirSync(paths.directory, { recursive: true })
  // A loopback listener that accepts and never answers stands in for a service
  // whose first reply is slower than one probe budget.
  const stalled = net.createServer(() => {})
  await new Promise((resolve) => stalled.listen(0, BOARD_SERVICE_LOOPBACK, resolve))
  t.after(() => stalled.close())
  const { port } = stalled.address()
  fs.writeFileSync(
    paths.endpointPath,
    JSON.stringify({
      protocol: BOARD_SERVICE_PROTOCOL,
      profileId: paths.profileId,
      host: BOARD_SERVICE_LOOPBACK,
      port,
      serviceId: "stalled-service",
      pid: process.pid,
      token: "a".repeat(64),
    })
  )
  // The probe resolves to "not ready" instead of throwing a fatal timeout.
  assert.equal(await connectBoardService({ profileRoot: profile.profileRoot, timeoutMs: 50 }), null)
  // A real call still reports the timeout to its caller.
  await assert.rejects(
    callBoardService({ profileRoot: profile.profileRoot, method: "status", timeoutMs: 50 }),
    (error) => error.code === "ERR_BOARD_SERVICE_TIMEOUT"
  )
})
