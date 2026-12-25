import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"

import { BOARD_SERVICE_PROTOCOL } from "../src/board-service/index.js"
import * as doctor from "../hooks/doctor.js"

const {
  DOCTOR_SCHEMA_VERSION,
  DOCTOR_STATUSES,
  createCommandVersionProbe,
  createFileBoardProbe,
  normalizeMcpServerDefinition,
  redact,
  redactText,
  repairDoctor,
  runBoundedProcess,
  runDoctor,
  runDoctorCli,
  sanitizeMcpServers,
} = doctor

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-doctor-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function manifest(...ids) {
  return { skills: ids.map((id) => ({ id, name: id, path: `/packaged/${id}/SKILL.md` })) }
}

function adapterFixture(overrides = {}) {
  return {
    host: "fixture-host",
    hostVersion: "1.2.3",
    coreVersion: "4.5.6",
    configLocations: [],
    expectedSkills: manifest("alpha", "beta"),
    credentials: [],
    mcpServers: {},
    probes: {
      registration: () => ({ status: "pass", evidence: { registered: true } }),
      skills: () => ({ skills: ["alpha", "beta"] }),
    },
    ...overrides,
  }
}

function check(report, id) {
  const result = report.checks.find((candidate) => candidate.id === id)
  assert.ok(result, `missing check ${id}`)
  return result
}

test("doctor emits the versioned schema and leaves optional probes off by default", async (t) => {
  const configPath = path.join(temporaryDirectory(t), "host.json")
  fs.writeFileSync(configPath, "{}\n")
  const calls = []
  let repairs = 0
  const report = await runDoctor(
    adapterFixture({
      configLocations: [{ id: "user", path: configPath, kind: "json" }],
      mcpServers: {
        local: { type: "local", command: ["node", "server.js"] },
      },
      probes: {
        registration: () => {
          calls.push("registration")
          return { status: "pass", evidence: { registered: true } }
        },
        skills: () => {
          calls.push("skills")
          return { skills: ["alpha", "beta"] }
        },
        python: () => {
          calls.push("python")
          return { status: "pass", evidence: { imports: { jinja2: true } } }
        },
        board: () => {
          calls.push("board")
          return { status: "pass", evidence: { readable: true } }
        },
        mcpDeep: () => {
          calls.push("deep")
          return { status: "pass" }
        },
        online: () => {
          calls.push("online")
          return { status: "pass" }
        },
        subagents: () => {
          calls.push("subagents")
          return { status: "pass" }
        },
      },
      repair: () => {
        repairs += 1
      },
    })
  )

  assert.equal(report.schemaVersion, DOCTOR_SCHEMA_VERSION)
  assert.equal(report.host, "fixture-host")
  assert.equal(report.hostVersion, "1.2.3")
  assert.equal(report.coreVersion, "4.5.6")
  assert.ok(Array.isArray(report.diagnostics))
  assert.deepEqual(calls, ["registration", "skills", "python", "board"])
  assert.equal(repairs, 0)
  assert.equal(check(report, "mcp.deep").status, "not_checked")
  assert.equal(check(report, "online").status, "not_checked")
  assert.equal(check(report, "subagents").status, "not_checked")
  assert.equal(report.health.skills.status, "ready")
  assert.equal(report.health.online.status, "unknown")
  assert.equal(report.health.subagents.status, "unknown")

  for (const item of report.checks) {
    assert.deepEqual(Object.keys(item), ["id", "status", "evidence", "remediation"])
    assert.ok(DOCTOR_STATUSES.includes(item.status))
    assert.equal(typeof item.evidence, "object")
    assert.ok(item.remediation === null || typeof item.remediation === "string")
  }
})

test("doctor derives skill totals from each injected manifest", async () => {
  const small = await runDoctor(
    adapterFixture({
      expectedSkills: manifest("one", "two"),
      probes: { skills: () => ({ skills: ["one"] }) },
    })
  )
  const larger = await runDoctor(
    adapterFixture({
      expectedSkills: manifest("one", "two", "three"),
      probes: { skills: () => ({ skills: ["one", "three", "two"] }) },
    })
  )

  assert.equal(check(small, "skills").status, "fail")
  assert.equal(check(small, "skills").evidence.expectedCount, 2)
  assert.equal(check(small, "skills").evidence.installedCount, 1)
  assert.deepEqual(check(small, "skills").evidence.missing, ["two"])
  assert.equal(check(larger, "skills").status, "pass")
  assert.equal(check(larger, "skills").evidence.expectedCount, 3)
  assert.equal(check(larger, "skills").evidence.installedCount, 3)
})

test("doctor redacts credentials, URLs, process environments, and native evidence", async () => {
  const secret = "fixture-secret-value"
  const report = await runDoctor(
    adapterFixture({
      secrets: [secret],
      credentials: [{ id: "FIXTURE_TOKEN", present: true, fallbackAvailable: false }],
      mcpServers: {
        remote: {
          type: "remote",
          url: `https://user:${secret}@example.test/mcp?token=${secret}`,
          headers: { Authorization: `Bearer ${secret}` },
        },
        local: {
          type: "local",
          command: ["node", "server.js", secret],
          environment: { FIXTURE_TOKEN: secret },
        },
      },
      probes: {
        registration: () => ({
          status: "pass",
          evidence: { nested: { token: secret }, message: `received ${secret}` },
        }),
        skills: () => ({ skills: ["alpha", "beta"] }),
      },
    })
  )

  const serialized = JSON.stringify(report)
  assert.equal(serialized.includes(secret), false)
  assert.equal(serialized.includes("Bearer "), false)
  assert.deepEqual(check(report, "credentials").evidence.credentials, [
    { id: "FIXTURE_TOKEN", present: true, fallbackAvailable: false, required: false },
  ])
  const route = check(report, "mcp.route").evidence.servers
  assert.deepEqual(route.find((server) => server.name === "remote").headers, {
    Authorization: true,
  })
  assert.deepEqual(route.find((server) => server.name === "local").environment, {
    FIXTURE_TOKEN: true,
  })
  assert.equal(route.find((server) => server.name === "remote").url.includes("user:"), false)
  assert.equal(route.find((server) => server.name === "remote").url.includes("?"), false)
})

test("missing credentials with a fallback are unavailable instead of failures", async () => {
  const report = await runDoctor(
    adapterFixture({
      credentials: [
        { id: "PRIMARY_TOKEN", present: false, required: true, fallbackAvailable: true },
      ],
      probes: {
        registration: () => {
          const error = new Error("primary authentication is absent")
          error.code = "AUTH_MISSING"
          error.fallbackAvailable = true
          throw error
        },
        skills: () => ({ skills: ["alpha", "beta"] }),
      },
    })
  )

  assert.equal(check(report, "credentials").status, "unavailable")
  assert.equal(check(report, "registration").status, "unavailable")
  assert.equal(
    report.checks.some((item) => item.id === "credentials" && item.status === "fail"),
    false
  )
  assert.equal(
    report.checks.some((item) => item.id === "registration" && item.status === "fail"),
    false
  )
})

test("a missing host executable makes only the version check unavailable", async (t) => {
  const root = temporaryDirectory(t)
  const report = await runDoctor(
    adapterFixture({
      hostVersion: null,
      probes: {
        hostVersion: createCommandVersionProbe({ command: path.join(root, "missing-host") }),
        registration: () => ({ status: "pass" }),
        skills: () => ({ skills: ["alpha", "beta"] }),
      },
    })
  )
  assert.equal(check(report, "versions").status, "unavailable")
  assert.equal(check(report, "registration").status, "pass")
})

test("probe deadlines and cancellation have distinct non-success classifications", async (t) => {
  const timedOut = await runDoctor(
    adapterFixture({
      probes: {
        registration: ({ signal }) =>
          new Promise((resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true })
          }),
        skills: () => ({ skills: ["alpha", "beta"] }),
      },
    }),
    { timeoutMs: 10 }
  )
  assert.equal(check(timedOut, "registration").status, "unavailable")
  assert.equal(check(timedOut, "registration").evidence.reason, "timeout")
  assert.ok(timedOut.diagnostics.some((item) => item.code === "DOCTOR_CHECK_TIMEOUT"))

  const controller = new AbortController()
  let registrationCalled = false
  const pending = runDoctor(
    adapterFixture({
      probes: {
        registration: () => {
          registrationCalled = true
          return { status: "pass" }
        },
        skills: () => ({ skills: ["alpha", "beta"] }),
      },
    }),
    { signal: controller.signal }
  )
  controller.abort(new Error("stop diagnosis"))
  const cancelled = await pending
  assert.equal(registrationCalled, false)
  assert.equal(check(cancelled, "registration").status, "not_checked")
  assert.equal(check(cancelled, "registration").evidence.reason, "cancelled")
  assert.ok(cancelled.diagnostics.some((item) => item.code === "DOCTOR_CHECK_CANCELLED"))
})

test("deep, online, and subagent probes require their independent options", async () => {
  const calls = []
  const adapter = adapterFixture({
    mcpEffectiveKnown: true,
    mcpSource: "injected_config",
    probes: {
      registration: () => ({ status: "pass" }),
      skills: () => ({ skills: ["alpha", "beta"] }),
      mcpDeep: () => {
        calls.push("deep")
        return { status: "pass" }
      },
      online: () => {
        calls.push("online")
        return { status: "pass" }
      },
      subagents: () => {
        calls.push("subagents")
        return { status: "pass" }
      },
    },
  })

  const deepOnly = await runDoctor(adapter, { deep: true })
  assert.deepEqual(calls, ["deep"])
  assert.equal(check(deepOnly, "online").status, "not_checked")
  assert.equal(check(deepOnly, "subagents").status, "not_checked")

  calls.length = 0
  const onlineOnly = await runDoctor(adapter, { online: true })
  assert.deepEqual(calls, ["online"])
  assert.equal(check(onlineOnly, "mcp.deep").status, "not_checked")
  assert.equal(check(onlineOnly, "subagents").status, "not_checked")

  calls.length = 0
  await runDoctor(adapter, { subagents: true })
  assert.deepEqual(calls, ["subagents"])
})

test("doctor health and output never leak diagnostic paths, URIs, or secrets", async () => {
  const secret = "doctor-output-secret"
  const report = await runDoctor(
    adapterFixture({
      secrets: [secret],
      probes: {
        registration: () => ({
          status: "fail",
          evidence: {
            reason: "registration_failed",
            message: `Could not read /home/alice/.config/settings.json from https://example.test/mcp?token=${secret}`,
          },
          remediation: `Repair token=${secret} in C:\\private\\settings.json and retry registration.`,
          diagnostics: [
            {
              code: "ERR_REGISTRATION_READ",
              message: `Bearer ${secret} was rejected for /home/alice/.config/settings.json`,
            },
          ],
        }),
        skills: () => ({ skills: ["alpha", "beta"] }),
      },
    })
  )

  assert.equal(report.health.registration.status, "degraded")
  assert.equal(
    report.health.registration.diagnostics[0].remediation.includes("retry registration"),
    true
  )
  const serialized = JSON.stringify(report)
  for (const sensitive of [secret, "/home/alice", "https://", "example.test", "C:\\private"]) {
    assert.equal(serialized.includes(sensitive), false, serialized)
  }
})

test("repair is a separately confirmed native action", async () => {
  let calls = 0
  const adapter = adapterFixture({
    repair: () => {
      calls += 1
      return { status: "pass", evidence: { repaired: ["registration"] } }
    },
  })

  await assert.rejects(() => runDoctor(adapter, { repair: true }), /separate/)
  await assert.rejects(() => repairDoctor(adapter), /confirm/)
  assert.equal(calls, 0)
  const result = await repairDoctor(adapter, { confirm: true })
  assert.equal(calls, 1)
  assert.equal(result.action, "repair")
})

test("MCP route sanitization does not require a server connection", () => {
  const route = sanitizeMcpServers({
    remote: {
      type: "remote",
      url: "https://example.test/mcp?api_key=hidden",
      headers: { "X-API-Key": "hidden" },
    },
  })
  assert.deepEqual(route, [
    {
      name: "remote",
      type: "remote",
      url: "[url]",
      headers: { "X-API-Key": true },
    },
  ])
})

test("doctor CLI rejects unknown arguments before constructing an adapter", async () => {
  let constructed = false
  let stdout = ""
  let stderr = ""
  const exitCode = await runDoctorCli({
    argv: ["--unknown-doctor-option"],
    packageVersion: "1.0.0",
    createAdapter: () => {
      constructed = true
      return adapterFixture()
    },
    stdout: (text) => {
      stdout += text
    },
    stderr: (text) => {
      stderr += text
    },
  })

  assert.equal(exitCode, 1)
  assert.equal(constructed, false)
  assert.equal(stdout, "")
  assert.match(stderr, /Unknown or unexpected arguments/)
})

test(
  "bounded process timeout escalates after leader close and leaves no detached descendant writes",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const root = temporaryDirectory(t)
    const logPath = path.join(root, "descendant.log")
    const pidPath = path.join(root, "descendant.pid")
    const parentPath = path.join(root, "parent.cjs")
    fs.writeFileSync(
      parentPath,
      `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const child = spawn(process.execPath, ["-e", \`
  const fs = require("node:fs");
  process.on("SIGTERM", () => fs.appendFileSync(process.argv[1], "term-ignored\\n"));
  setInterval(() => fs.appendFileSync(process.argv[1], "alive\\n"), 25);
  setTimeout(() => fs.appendFileSync(process.argv[1], "late\\n"), 600);
\`, process.argv[2]], { stdio: "ignore" });
fs.writeFileSync(process.argv[3], String(child.pid));
child.unref();
process.stdout.write("ready\\n");
setInterval(() => {}, 1000);
`
    )
    let descendantPid
    t.after(() => {
      if (descendantPid) {
        try {
          process.kill(descendantPid, "SIGKILL")
        } catch {
          // The supervisor already reaped the descendant.
        }
      }
    })

    const started = Date.now()
    await assert.rejects(
      () => runBoundedProcess(process.execPath, [parentPath, logPath, pidPath], { timeoutMs: 150 }),
      (error) => error.code === "DOCTOR_TIMEOUT"
    )
    const elapsed = Date.now() - started
    descendantPid = Number(fs.readFileSync(pidPath, "utf8"))
    const atSettle = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : ""
    await delay(700)
    const afterWait = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : ""

    assert.ok(elapsed >= 180, `settled before forced tree cleanup (${elapsed} ms)`)
    assert.equal(afterWait, atSettle)
    assert.equal(afterWait.includes("late"), false)
  }
)

test("Windows process-tree cleanup awaits graceful and forced fixed-argv taskkill calls", async () => {
  const { EventEmitter } = await import("node:events")
  const child = new EventEmitter()
  child.pid = 4242
  child.exitCode = null
  child.signalCode = null
  child.kill = () => true
  const calls = []
  const spawnImpl = (command, args, options) => {
    const killer = new EventEmitter()
    calls.push({ command, args, options })
    setTimeout(() => killer.emit("close", 0), calls.length === 1 ? 20 : 60)
    return killer
  }

  const started = Date.now()
  await doctor.stopProcessTree(child, {
    platform: "win32",
    spawnImpl,
    graceMs: 5,
    cleanupDeadlineMs: 200,
  })

  assert.ok(Date.now() - started >= 55)
  assert.deepEqual(
    calls.map(({ command, args }) => ({ command, args })),
    [
      { command: "taskkill", args: ["/pid", "4242", "/t"] },
      { command: "taskkill", args: ["/pid", "4242", "/t", "/f"] },
    ]
  )
  assert.ok(calls.every(({ options }) => options.shell === false))
})

function emptySnapshot() {
  return {
    version: 2,
    revision: 0,
    jobs: [],
    parents: [],
    deliveries: [],
    checkpoints: [],
    tombstones: [],
  }
}

test("Board probing validates Core snapshots and rejects null or schema-invalid data", (t) => {
  const root = temporaryDirectory(t)
  const boardPath = path.join(root, "board.json")
  const probe = createFileBoardProbe({ filePath: boardPath })

  fs.writeFileSync(boardPath, "null\n")
  const nullBoard = probe()
  assert.equal(nullBoard.status, "fail")
  assert.equal(nullBoard.evidence.persistence.errorStage, "schema")

  fs.writeFileSync(boardPath, "{}\n")
  const invalidBoard = probe()
  assert.equal(invalidBoard.status, "fail")
  assert.equal(invalidBoard.evidence.persistence.errorStage, "schema")
  assert.equal(invalidBoard.evidence.persistence.validJson, true)
  assert.equal(invalidBoard.evidence.persistence.schemaValid, false)

  fs.writeFileSync(boardPath, JSON.stringify(emptySnapshot()))
  assert.equal(probe().status, "pass")
})

test("Board and lock inspection distinguish absent, stat, read, parse, and schema failures", (t) => {
  const root = temporaryDirectory(t)
  const boardPath = path.join(root, "board.json")
  const lockPath = path.join(root, "board.lock")
  const probe = createFileBoardProbe({ filePath: boardPath, lockPath, hostname: "fixture-host" })

  assert.equal(probe().status, "unavailable")
  assert.equal(probe().evidence.persistence.errorStage, undefined)

  fs.writeFileSync(boardPath, "not-json\n")
  assert.equal(probe().evidence.persistence.errorStage, "parse")

  fs.mkdirSync(lockPath)
  fs.writeFileSync(boardPath, JSON.stringify(emptySnapshot()))
  const readFailure = probe()
  assert.equal(readFailure.status, "fail")
  assert.equal(readFailure.evidence.ownership.errorStage, "read")

  fs.rmSync(lockPath, { recursive: true })
  fs.writeFileSync(lockPath, "{}\n")
  let livenessCalls = 0
  const invalidLock = createFileBoardProbe({
    filePath: boardPath,
    lockPath,
    hostname: "fixture-host",
    processAlive: () => {
      livenessCalls += 1
      return false
    },
  })()
  assert.equal(invalidLock.status, "fail")
  assert.equal(invalidLock.evidence.ownership.errorStage, "schema")
  assert.equal(livenessCalls, 0)

  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: 1234, hostname: "fixture-host", acquiredAt: "2026-01-01T00:00:00Z" })
  )
  const notHeld = createFileBoardProbe({
    filePath: boardPath,
    lockPath,
    hostname: "fixture-host",
    processAlive: () => false,
  })()
  assert.equal(notHeld.status, "pass")
  assert.equal(notHeld.evidence.ownership.status, "not_held")

  const denied = createFileBoardProbe({
    filePath: path.join(root, "denied.json"),
    fileSystem: {
      statSync() {
        const error = new Error("denied")
        error.code = "EACCES"
        throw error
      },
    },
  })()
  assert.equal(denied.status, "fail")
  assert.equal(denied.evidence.persistence.errorStage, "stat")
  assert.equal(denied.evidence.persistence.errorCode, "EACCES")
})

test("Board probe reports Board Service recovery evidence and stale tenure", (t) => {
  const root = temporaryDirectory(t)
  const boardDirectory = path.join(root, "omagents")
  const boardPath = path.join(boardDirectory, "job-board.json")
  const lifecyclePath = path.join(boardDirectory, "board-service", "lifecycle.json")
  const tenureDirectory = path.join(boardDirectory, "profile-tenure")
  fs.mkdirSync(boardDirectory, { recursive: true })
  fs.writeFileSync(boardPath, JSON.stringify(emptySnapshot()))
  const probe = (options = {}) =>
    createFileBoardProbe({ filePath: boardPath, hostname: "fixture-host", ...options })()
  const lifecycle = (overrides = {}) =>
    JSON.stringify({
      schemaVersion: 1,
      protocol: BOARD_SERVICE_PROTOCOL,
      profileId: "profile-fixture",
      serviceId: "service-fixture",
      pid: 4242,
      state: "running",
      ...overrides,
    })

  const bare = probe()
  assert.equal(bare.status, "pass")
  assert.equal(bare.evidence.service.recovery.requiresReconciliation, false)
  assert.equal(bare.evidence.service.tenure.status, "free")

  fs.mkdirSync(path.dirname(lifecyclePath), { recursive: true })
  fs.writeFileSync(lifecyclePath, lifecycle())
  const running = probe({ processAlive: () => true })
  assert.equal(running.status, "pass", "a live service generation is not crash evidence")
  assert.equal(running.evidence.service.lifecycle.state, "running")

  const crashed = probe({ processAlive: () => false })
  assert.equal(crashed.status, "fail")
  assert.equal(crashed.evidence.service.recovery.status, "unknown")
  assert.equal(crashed.evidence.service.recovery.requiresReconciliation, true)
  assert.match(crashed.remediation, /--repair --yes/)

  fs.writeFileSync(
    lifecyclePath,
    lifecycle({
      state: "running",
      recovery: {
        status: "unknown",
        effects: "unknown",
        code: "BOARD_SERVICE_CRASH_UNKNOWN",
        requiresReconciliation: true,
      },
    })
  )
  assert.equal(
    probe({ processAlive: () => true }).evidence.service.recovery.requiresReconciliation,
    true,
    "a recovery-required generation stays blocked while it runs"
  )

  fs.writeFileSync(lifecyclePath, lifecycle({ state: "stopped" }))
  assert.equal(probe({ processAlive: () => true }).status, "pass")
  fs.mkdirSync(tenureDirectory, { recursive: true })
  fs.writeFileSync(
    path.join(tenureDirectory, "owner.json"),
    JSON.stringify({
      schemaVersion: 1,
      protocol: "omagents-profile-tenure-v1",
      pid: 5151,
      hostname: "fixture-host",
      acquiredAt: "2026-01-01T00:00:00.000Z",
      token: "tenure-token",
    })
  )
  const staleTenure = probe({ processAlive: () => false })
  assert.equal(staleTenure.status, "fail")
  assert.equal(staleTenure.evidence.service.tenure.status, "stale")
  assert.match(staleTenure.remediation, /--repair --yes/)
  const liveTenure = probe({ processAlive: () => true })
  assert.equal(liveTenure.status, "pass", "a live tenure is the normal durable writer")
  assert.equal(liveTenure.evidence.service.tenure.status, "held")

  fs.rmSync(path.join(tenureDirectory, "owner.json"))
  const missingOwner = probe()
  assert.equal(missingOwner.status, "fail")
  assert.equal(missingOwner.evidence.service.tenure.status, "unreadable")
  assert.equal(missingOwner.evidence.service.tenure.reason, "owner_missing")
})

test("redaction covers normalized credentials, header maps, assignments, and URL queries", () => {
  const values = {
    sessionToken: "session-not-in-env",
    privateKey: "private-not-in-env",
    secretAccessKey: "access-not-in-env",
    PAT: "pat-not-in-env",
    githubPat: "github-pat-not-in-env",
    headers: {
      Authorization: "Bearer header-not-in-env",
      "X-Api-Key": "header-key-not-in-env",
    },
  }
  const sanitized = redact(values)
  assert.equal(JSON.stringify(sanitized).includes("not-in-env"), false)
  assert.deepEqual(sanitized.headers, { Authorization: true, "X-Api-Key": true })
  for (const key of ["sessionToken", "privateKey", "secretAccessKey", "PAT", "githubPat"]) {
    assert.equal(sanitized[key], "[REDACTED]")
  }

  const diagnostic = redactText(
    "sessionToken=diag-session privateKey: diag-private secret_access_key=diag-access " +
      "PAT=diag-pat X-Api-Key: diag-header authorization=diag-auth " +
      "https://example.test/mcp?sessionToken=url-session&secretAccessKey=url-access&pat=url-pat"
  )
  for (const secret of [
    "diag-session",
    "diag-private",
    "diag-access",
    "diag-pat",
    "diag-header",
    "diag-auth",
    "url-session",
    "url-access",
    "url-pat",
  ]) {
    assert.equal(diagnostic.includes(secret), false, diagnostic)
  }
})

test("primitive native results and malformed skills or MCP catalogs never pass", async () => {
  for (const value of [undefined, null, 42, "bad", []]) {
    const report = await runDoctor(
      adapterFixture({
        mcpServers: { local: { type: "local", command: ["node", "server.js"] } },
        probes: { registration: () => value, skills: () => ({ skills: ["alpha", "beta"] }) },
      })
    )
    assert.equal(check(report, "registration").status, "fail")
    assert.equal(check(report, "registration").evidence.reason, "malformed_native_result")
  }

  const malformedSkills = await runDoctor(adapterFixture({ probes: { skills: () => ({}) } }))
  assert.equal(check(malformedSkills, "skills").status, "fail")
  assert.equal(check(malformedSkills, "skills").evidence.reason, "malformed_skill_evidence")

  const emptyMcp = await runDoctor(adapterFixture({ mcpServers: {} }))
  assert.equal(check(emptyMcp, "mcp.route").status, "unavailable")
  assert.equal(check(emptyMcp, "mcp.route").evidence.reason, "empty_mcp_catalog")

  const unknownMcp = await runDoctor(adapterFixture({ mcpServers: undefined }))
  assert.equal(check(unknownMcp, "mcp.route").status, "not_checked")
  assert.equal(check(unknownMcp, "mcp.route").evidence.effectiveConfigKnown, false)
})

test("bounded process cancellation preserves its first reason when timeout follows", async () => {
  const controller = new AbortController()
  const pending = runBoundedProcess(
    process.execPath,
    ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
    { signal: controller.signal, timeoutMs: 20 }
  )
  const rejection = assert.rejects(
    () => pending,
    (error) => error.code === "DOCTOR_CANCELLED"
  )
  controller.abort(new Error("first cancellation"))
  await rejection
})

function invalidMcpDefinition(message) {
  return (error) => {
    assert.ok(error instanceof TypeError)
    assert.equal(error.code, "INVALID_MCP_SERVER")
    assert.equal(error.message, message)
    return true
  }
}

test("MCP normalization characterizes every validation diagnostic", () => {
  const cases = [
    {
      label: "null definition",
      definition: null,
      message: "MCP server definition must be a plain object",
    },
    {
      label: "array definition",
      definition: [],
      message: "MCP server definition must be a plain object",
    },
    {
      label: "custom prototype definition",
      definition: Object.create({}),
      message: "MCP server definition must be a plain object",
    },
    {
      label: "non-boolean enabled",
      definition: { command: ["node"], enabled: "false" },
      message: "MCP enabled must be a boolean",
    },
    {
      label: "unknown type",
      definition: { command: ["node"], type: "stdio" },
      message: "MCP type must be local or remote",
    },
    {
      label: "command and url",
      definition: { command: ["node"], url: "https://example.test/mcp" },
      message: "MCP server cannot declare both command and url",
    },
    {
      label: "missing route",
      definition: {},
      message: "MCP server requires a local command or remote url",
    },
    {
      label: "typed route-less override",
      definition: { type: "local" },
      options: { allowOverride: true },
      message: "MCP server requires a local command or remote url",
    },
    {
      label: "non-array args",
      definition: { command: ["node"], args: "--verbose" },
      message: "MCP args must be an array of strings",
    },
    {
      label: "non-string arg",
      definition: { command: ["node"], args: ["--verbose", 1] },
      message: "MCP args must be an array of strings",
    },
    {
      label: "args with array command",
      definition: { command: ["node"], args: ["--verbose"] },
      message: "MCP args are valid only with a string command",
    },
    {
      label: "env and environment",
      definition: { command: ["node"], env: {}, environment: {} },
      message: "MCP server cannot declare both env and environment",
    },
    {
      label: "non-object environment",
      definition: { command: ["node"], env: [] },
      message: "MCP environment must be an object",
    },
    {
      label: "non-object headers",
      definition: { url: "https://example.test/mcp", headers: [] },
      message: "MCP headers must be an object",
    },
    {
      label: "remote command",
      definition: { type: "remote", command: ["node"] },
      message: "A remote MCP server cannot have a command",
    },
    {
      label: "local headers",
      definition: { command: ["node"], headers: {} },
      message: "A local MCP server cannot declare headers",
    },
    {
      label: "empty command array",
      definition: { command: [] },
      message: "MCP local command must be a non-empty string array",
    },
    {
      label: "blank command executable",
      definition: { command: ["  "] },
      message: "MCP local command must be a non-empty string array",
    },
    {
      label: "non-string command part",
      definition: { command: ["node", 1] },
      message: "MCP local command must be a non-empty string array",
    },
    {
      label: "string command without opt-in",
      definition: { command: "node server.js" },
      message: "MCP local command must be a non-empty string array",
    },
    {
      label: "blank string command with opt-in",
      definition: { command: "  " },
      options: { allowStringCommand: true },
      message: "MCP local command must not be empty",
    },
    {
      label: "local url",
      definition: { type: "local", url: "https://example.test/mcp" },
      message: "A local MCP server cannot have a url",
    },
    {
      label: "blank remote url",
      definition: { url: "  " },
      message: "MCP remote url must be a non-empty string",
    },
    {
      label: "non-string remote url",
      definition: { url: null },
      message: "MCP remote url must be a non-empty string",
    },
    {
      label: "remote args",
      definition: { url: "https://example.test/mcp", args: [] },
      message: "A remote MCP server cannot declare args or environment",
    },
    {
      label: "remote env",
      definition: { url: "https://example.test/mcp", env: {} },
      message: "A remote MCP server cannot declare args or environment",
    },
    {
      label: "remote environment",
      definition: { url: "https://example.test/mcp", environment: {} },
      message: "A remote MCP server cannot declare args or environment",
    },
  ]

  for (const { label, definition, options, message } of cases) {
    assert.throws(
      () => normalizeMcpServerDefinition(definition, options),
      invalidMcpDefinition(message),
      label
    )
  }
})

test("MCP normalization characterizes local array commands and shared fields", () => {
  const command = ["node", "server.js"]
  const definition = {
    enabled: false,
    source: 17,
    type: "local",
    command,
    environment: { TOKEN: "secret" },
    oauth: { provider: "fixture" },
    ignored: "not part of the route",
  }

  const normalized = normalizeMcpServerDefinition(definition)

  assert.deepEqual(normalized, {
    enabled: false,
    source: "17",
    type: "local",
    command: ["node", "server.js"],
    environment: { TOKEN: "secret" },
    oauth: { provider: "fixture" },
  })
  assert.notEqual(normalized.command, command)
  assert.deepEqual(command, ["node", "server.js"])
})

test("MCP normalization characterizes string commands, args, env, and source precedence", () => {
  const normalized = normalizeMcpServerDefinition(
    {
      command: "node",
      args: ["server.js", "--verbose"],
      env: { TOKEN: "secret" },
      oauth: null,
      source: "definition-source",
    },
    { allowStringCommand: true, source: "explicit-source" }
  )

  assert.deepEqual(normalized, {
    source: "explicit-source",
    type: "local",
    command: ["node", "server.js", "--verbose"],
    environment: { TOKEN: "secret" },
    oauth: null,
  })
})

test("MCP normalization characterizes remote routes without trimming or extra fields", () => {
  const normalized = normalizeMcpServerDefinition({
    enabled: true,
    source: 0,
    url: "  https://example.test/mcp  ",
    headers: { Authorization: "Bearer token" },
    oauth: false,
    ignored: true,
  })

  assert.deepEqual(normalized, {
    enabled: true,
    type: "remote",
    url: "  https://example.test/mcp  ",
    headers: { Authorization: "Bearer token" },
    oauth: false,
  })
})

test("MCP normalization characterizes route-less override fields and empty overrides", () => {
  const args = ["--verbose"]
  const normalized = normalizeMcpServerDefinition(
    {
      enabled: false,
      source: 42,
      args,
      env: { TOKEN: "secret" },
      headers: { "X-Fixture": "yes" },
      oauth: { provider: "not-retained-without-a-route" },
    },
    { allowOverride: true }
  )

  assert.deepEqual(normalized, {
    enabled: false,
    source: "42",
    args: ["--verbose"],
    environment: { TOKEN: "secret" },
    headers: { "X-Fixture": "yes" },
  })
  assert.notEqual(normalized.args, args)
  assert.deepEqual(normalizeMcpServerDefinition({}, { allowOverride: true }), {})
  assert.deepEqual(normalizeMcpServerDefinition({ environment: null }, { allowOverride: true }), {})
  assert.deepEqual(normalizeMcpServerDefinition({}, { allowOverride: true, source: null }), {
    source: null,
  })
})

test("MCP normalization accepts null-prototype definitions and returns plain routes", () => {
  const definition = Object.assign(Object.create(null), { command: ["node"] })
  const normalized = normalizeMcpServerDefinition(definition)
  assert.deepEqual(normalized, { type: "local", command: ["node"] })
  assert.equal(Object.getPrototypeOf(normalized), Object.prototype)
})

test("malformed MCP server definitions cannot produce route health", async () => {
  const report = await runDoctor(
    adapterFixture({
      mcpServers: { broken: { type: "local", command: "node server.js" } },
      mcpSource: "host_effective_config",
      mcpEffectiveKnown: true,
    })
  )
  assert.equal(check(report, "mcp.route").status, "fail")
  assert.equal(check(report, "mcp.route").evidence.reason, "malformed_mcp_catalog")
})

test("redaction handles inline and separated custom CLI secrets plus quoted assignments", () => {
  const values = [
    "inline-cli-secret",
    "separated-cli-secret",
    "custom-cli-secret",
    "dotted-cli-secret",
    "quoted-json-secret",
    "quoted-toml-secret",
    "diagnostic-secret",
  ]
  const diagnostic = redactText(
    "--api-key=inline-cli-secret --secret separated-cli-secret " +
      "--service-custom-secret=custom-cli-secret --service.api-key=dotted-cli-secret " +
      '"serviceSessionToken": "quoted-json-secret" ' +
      "'custom-api-key' = 'quoted-toml-secret' customCredential=diagnostic-secret"
  )
  for (const secret of values) assert.equal(diagnostic.includes(secret), false, diagnostic)

  const servers = sanitizeMcpServers({
    local: {
      type: "local",
      command: [
        "node",
        "server.js",
        "--api-key=inline-cli-secret",
        "--secret",
        "separated-cli-secret",
        "--service-custom-secret=custom-cli-secret",
        "--service.api-key=dotted-cli-secret",
      ],
    },
  })
  assert.deepEqual(servers[0].command, [
    "node",
    "server.js",
    "--api-key=[REDACTED]",
    "--secret",
    "[REDACTED]",
    "--service-custom-secret=[REDACTED]",
    "--service.api-key=[REDACTED]",
  ])
  const serialized = JSON.stringify(servers)
  for (const secret of values.slice(0, 3)) assert.equal(serialized.includes(secret), false)
})

test(
  "normal process exit settles the descendant tree before preserving the command result",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const root = temporaryDirectory(t)
    const logPath = path.join(root, "normal-descendant.log")
    const pidPath = path.join(root, "normal-descendant.pid")
    const parentPath = path.join(root, "normal-parent.cjs")
    fs.writeFileSync(
      parentPath,
      `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const child = spawn(process.execPath, ["-e", \`
  const fs = require("node:fs");
  process.on("SIGTERM", () => fs.appendFileSync(process.argv[1], "term-ignored"));
  setTimeout(() => fs.appendFileSync(process.argv[1], "late-write"), 500);
  setInterval(() => {}, 1000);
\`, process.argv[2]], { stdio: "ignore" });
fs.writeFileSync(process.argv[3], String(child.pid));
child.unref();
process.stdout.write("leader-result\\n");
setTimeout(() => process.exit(0), 20);
`
    )
    let descendantPid
    t.after(() => {
      if (descendantPid) {
        try {
          process.kill(descendantPid, "SIGKILL")
        } catch {
          // Tree cleanup already reaped the descendant.
        }
      }
    })

    const result = await runBoundedProcess(process.execPath, [parentPath, logPath, pidPath], {
      timeoutMs: 2000,
    })
    descendantPid = Number(fs.readFileSync(pidPath, "utf8"))
    assert.equal(result.code, 0)
    assert.equal(result.stdout, "leader-result\n")
    const atSettle = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : ""
    await delay(600)
    const afterWait = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : ""
    assert.equal(afterWait, atSettle)
    assert.equal(afterWait.includes("late-write"), false)
  }
)

test("native checks require an explicit valid status instead of passing empty registrations", async () => {
  for (const native of [{}, { status: "yes" }, { status: 0 }, { status: null }]) {
    const report = await runDoctor(
      adapterFixture({
        probes: {
          registration: () => native,
          skills: () => ({ skills: ["alpha", "beta"] }),
        },
      })
    )
    assert.equal(check(report, "registration").status, "fail")
    assert.match(check(report, "registration").evidence.reason, /malformed_native/)
  }
})

test("deep probing never launches defaults or malformed enabled values", async () => {
  let launches = 0
  const unknown = await runDoctor(
    adapterFixture({
      mcpServers: { local: { type: "local", command: ["node", "default.js"] } },
      mcpEffectiveKnown: false,
      probes: {
        registration: () => ({ status: "pass" }),
        skills: () => ({ skills: ["alpha", "beta"] }),
        mcpDeep: () => {
          launches += 1
          return { status: "pass" }
        },
      },
    }),
    { deep: true }
  )
  assert.equal(launches, 0)
  assert.equal(check(unknown, "mcp.deep").status, "not_checked")
  assert.equal(check(unknown, "mcp.deep").evidence.reason, "effective_config_unknown")

  for (const enabled of [0, "false", 1, "true", null]) {
    const report = await runDoctor(
      adapterFixture({
        mcpServers: { local: { type: "local", command: ["node", "server.js"], enabled } },
        mcpEffectiveKnown: true,
        mcpSource: "injected_config",
        probes: {
          registration: () => ({ status: "pass" }),
          skills: () => ({ skills: ["alpha", "beta"] }),
          mcpDeep: () => {
            launches += 1
            return { status: "pass" }
          },
        },
      }),
      { deep: true }
    )
    assert.equal(check(report, "mcp.route").status, "fail", String(enabled))
    assert.equal(check(report, "mcp.deep").status, "not_checked", String(enabled))
  }
  assert.equal(launches, 0)
})

test("custom MCP routes must prove catalog validation before deep probing", async () => {
  let launches = 0
  const report = await runDoctor(
    adapterFixture({
      mcpServers: { local: { type: "local", command: ["node", "server.js"] } },
      mcpEffectiveKnown: true,
      probes: {
        registration: () => ({ status: "pass" }),
        skills: () => ({ skills: ["alpha", "beta"] }),
        mcpRoute: () => ({
          status: "pass",
          evidence: { source: "custom", effectiveConfigKnown: true },
        }),
        mcpDeep: () => {
          launches += 1
          return { status: "pass" }
        },
      },
    }),
    { deep: true }
  )
  assert.equal(check(report, "mcp.deep").status, "not_checked")
  assert.equal(check(report, "mcp.deep").evidence.reason, "mcp_catalog_not_validated")
  assert.equal(launches, 0)
})

test("strict MCP catalogs reject unsupported types and empty routes before deep probing", async () => {
  for (const definition of [
    { type: "websocket", url: "https://example.test/mcp" },
    { type: "remote", url: "" },
    { type: "local", command: [] },
    { type: "local", command: ["", "server.js"] },
  ]) {
    let deepCalls = 0
    const report = await runDoctor(
      adapterFixture({
        mcpServers: { broken: definition },
        mcpEffectiveKnown: true,
        probes: {
          registration: () => ({ status: "pass" }),
          skills: () => ({ skills: ["alpha", "beta"] }),
          mcpDeep: () => {
            deepCalls += 1
            return { status: "pass" }
          },
        },
      }),
      { deep: true }
    )
    assert.equal(check(report, "mcp.route").status, "fail")
    assert.equal(check(report, "mcp.deep").status, "not_checked")
    assert.equal(deepCalls, 0)
  }
})

test("doctor CLI diagnostics contribute to unsuccessful exit health", async () => {
  const exitCode = await runDoctorCli({
    argv: [],
    packageVersion: "1.0.0",
    createAdapter: () =>
      adapterFixture({
        diagnostics: [{ checkId: "registration", code: "NATIVE_DEGRADED", message: "degraded" }],
      }),
    stdout: () => {},
    stderr: () => {},
    handleSignals: false,
  })
  assert.equal(exitCode, 2)
})

test("Windows host commands resolve JavaScript shims and unresolved npx is unavailable", async (t) => {
  assert.deepEqual(
    doctor.resolveProcessCommand(process.execPath, ["--version"], {
      env: {},
      platform: "win32",
      execPath: process.execPath,
    }),
    [process.execPath, "--version"]
  )

  const root = temporaryDirectory(t)
  const cliPath = path.join(root, "fixture-host.cjs")
  fs.writeFileSync(cliPath, 'process.stdout.write("9.8.7\\n")\n')
  fs.writeFileSync(
    path.join(root, "fixture-host.cmd"),
    `@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\fixture-host.cjs" %*\r\n`
  )
  const probe = createCommandVersionProbe({
    command: "fixture-host",
    env: { PATH: root },
    platform: "win32",
    execPath: process.execPath,
  })
  assert.equal(await probe({ timeoutMs: 2000 }), "9.8.7")

  const alternatePath = path.join(root, "alternate-host.cjs")
  fs.writeFileSync(alternatePath, 'process.stdout.write("6.5.4\\n")\n')
  fs.writeFileSync(
    path.join(root, "alternate-host.cmd"),
    `@ECHO off\r\n"%~dp0\\node.exe" "%dp0%\\alternate-host.cjs" %*\r\n`
  )
  assert.deepEqual(
    doctor.resolveProcessCommand("alternate-host", ["--version"], {
      env: { PATH: root },
      platform: "win32",
      execPath: process.execPath,
    }),
    [process.execPath, alternatePath, "--version"]
  )
  const alternateProbe = createCommandVersionProbe({
    command: "alternate-host",
    env: { PATH: root },
    platform: "win32",
    execPath: process.execPath,
  })
  assert.equal(await alternateProbe({ timeoutMs: 2000 }), "6.5.4")

  assert.throws(
    () =>
      doctor.resolveMcpCommand("npx", ["-y", "fixture"], {
        env: {},
        platform: "win32",
        execPath: path.join(root, "missing", "node.exe"),
      }),
    (error) => error.status === "unavailable" && error.code === "DOCTOR_COMMAND_UNAVAILABLE"
  )
})

test("compound password and passphrase secrets are redacted without registration and idempotently", () => {
  const secrets = [
    "nested-database-password",
    "nested-service-passphrase",
    "diagnostic-database-password",
    "diagnostic-service-passphrase",
    "option-database-password",
    "option-service-passphrase",
    "inline-command-password",
    "separated-command-password",
    "command-passphrase",
  ]
  const sanitized = redact({
    nested: {
      databasePassword: secrets[0],
      servicePassphrase: secrets[1],
    },
  })
  assert.equal(sanitized.nested.databasePassword, "[REDACTED]")
  assert.equal(sanitized.nested.servicePassphrase, "[REDACTED]")

  const diagnostic = redactText(
    `databasePassword=${secrets[2]} servicePassphrase: ${secrets[3]} ` +
      `--database-password ${secrets[4]} --service-passphrase=${secrets[5]}`
  )
  assert.equal(redactText(diagnostic), diagnostic)

  const command = doctor.redactCommandArguments([
    "node",
    "server.js",
    `--database-password=${secrets[6]}`,
    "--database-password",
    secrets[7],
    `--service-passphrase=${secrets[8]}`,
  ])
  assert.deepEqual(doctor.redactCommandArguments(command), command)
  assert.deepEqual(command, [
    "node",
    "server.js",
    "--database-password=[REDACTED]",
    "--database-password",
    "[REDACTED]",
    "--service-passphrase=[REDACTED]",
  ])

  const serialized = JSON.stringify({ sanitized, diagnostic, command })
  for (const secret of secrets) assert.equal(serialized.includes(secret), false, serialized)
})

test("explicit native skill statuses are not upgraded by matching expected IDs", async () => {
  for (const status of ["fail", "unavailable", "not_checked", "warn"]) {
    const report = await runDoctor(
      adapterFixture({
        probes: {
          skills: () => ({
            status,
            skills: ["alpha", "beta"],
            evidence: { nativeEvidence: true },
            remediation: null,
          }),
        },
      })
    )
    const skills = check(report, "skills")
    assert.equal(skills.status, status)
    assert.equal(skills.evidence.nativeEvidence, true)
    assert.deepEqual(skills.evidence.missing, [])
    assert.deepEqual(skills.evidence.unexpected, [])
    assert.equal(skills.remediation, null)
  }
})

test("only undefined native remediation uses the check fallback", async () => {
  const explicitNull = await runDoctor(
    adapterFixture({
      probes: {
        registration: () => ({ status: "fail", remediation: null }),
        skills: () => ({ skills: ["alpha", "beta"] }),
      },
    })
  )
  assert.equal(check(explicitNull, "registration").remediation, null)

  const undefinedRemediation = await runDoctor(
    adapterFixture({
      probes: {
        registration: () => ({ status: "fail" }),
        skills: () => ({ skills: ["alpha", "beta"] }),
      },
    })
  )
  assert.equal(
    check(undefinedRemediation, "registration").remediation,
    "Register OmAgents through the host's explicit installation flow."
  )
})

test("doctor CLI exits unsuccessfully for native skill failure despite matching IDs", async () => {
  let output = ""
  const exitCode = await runDoctorCli({
    argv: [],
    packageVersion: "1.0.0",
    createAdapter: () =>
      adapterFixture({
        probes: {
          registration: () => ({ status: "pass" }),
          skills: () => ({ status: "fail", skills: ["alpha", "beta"] }),
        },
      }),
    stdout: (text) => {
      output += text
    },
    stderr: () => {},
    handleSignals: false,
  })

  assert.equal(exitCode, 2)
  assert.equal(check(JSON.parse(output), "skills").status, "fail")
})
