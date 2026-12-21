import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

import { Context } from "@deepseek-ai/cordis"
import Loader from "@deepseek-ai/cordis-plugin-loader"
import SkillRegistry from "@deepseek-ai/dsh-skill"
import SystemPrompt from "@deepseek-ai/dsh-system-prompt"

import * as core from "@omagents/core"

import type { DshRuntime } from "../dist/host/runtime.js"
import { OmAgentsRemote } from "../dist/host/remote-service.js"

/**
 * Every temp profile owns exactly one Board Service process. Stopping it before
 * the directory is removed keeps suites deterministic: services never
 * accumulate across tests, and no later test can connect to a previous test's
 * service on a recycled path.
 */
async function stopProfileService(profileDirectory: string): Promise<void> {
  await (
    core as unknown as { stopBoardService?: (input: { profileRoot: string }) => Promise<unknown> }
  )
    .stopBoardService?.({ profileRoot: profileDirectory })
    .catch(() => {})
}

const launch = {
  host: "dsh",
  hostTaskId: "loader-smoke-task",
  parentSessionId: "loader-smoke-parent",
  childName: "loader-smoke-child",
  agent: "explore",
  description: "Verify the real DSH Loader and durable disposal",
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

async function within(promise, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), 2_000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function createIsolatedProfile(t: TestContext) {
  const home = await fs.mkdtemp(join(tmpdir(), "omagents-dsh-home-"))
  const userHome = join(home, "user-home")
  const profileDir = join(home, "profiles", "web")
  await fs.mkdir(profileDir, { recursive: true })
  await fs.mkdir(userHome, { recursive: true })
  const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..")
  const installedPackageDir = join(profileDir, "node_modules", "@omagents", "omagents-dsh")
  await fs.mkdir(dirname(installedPackageDir), { recursive: true })
  await fs.symlink(
    packageDir,
    installedPackageDir,
    process.platform === "win32" ? "junction" : "dir"
  )
  const previousHome = process.env.DSH_HOME
  const previousUserHome = process.env.HOME
  const previousUserProfile = process.env.USERPROFILE
  const previousModelKey = process.env.DEEPSEEK_API_KEY
  process.env.DSH_HOME = home
  process.env.HOME = userHome
  process.env.USERPROFILE = userHome
  delete process.env.DEEPSEEK_API_KEY

  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousUserHome === undefined) delete process.env.HOME
    else process.env.HOME = previousUserHome
    if (previousUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = previousUserProfile
    if (previousModelKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = previousModelKey
    await stopProfileService(profileDir)
    await fs.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
  })

  return {
    home,
    profileDir,
    baseUrl: pathToFileURL(`${profileDir}${sep}`).href,
  }
}

/**
 * Load the pinned Ralph plugin from the installed DSH line and return the actual
 * definition it registers, plus the context it closed over. Using the real
 * definition keeps this regression tied to the host's own identity metadata
 * instead of a hand-written mock.
 */
async function loadPinnedRalphTool() {
  const require = createRequire(import.meta.url)
  // `@deepseek-ai/dsh` exports no bare main; its manifest is exported and names
  // the package root the pinned tool packages are installed under.
  // The tool resolves through the normal Node lookup (hoisted or nested);
  // the nested path is only the legacy layout fallback.
  const candidates: string[] = []
  try {
    const toolDirectory = dirname(require.resolve("@deepseek-ai/dsh-tool-ralph/package.json"))
    candidates.push(join(toolDirectory, "lib", "index.js"))
  } catch {
    // Fall back to the layout used before the tool was hoisted.
  }
  const dshDirectory = dirname(require.resolve("@deepseek-ai/dsh/package.json"))
  candidates.push(
    join(dshDirectory, "node_modules", "@deepseek-ai", "dsh-tool-ralph", "lib", "index.js")
  )
  const entry = candidates.find((candidate) => existsSync(candidate))
  assert.ok(entry, "the pinned Ralph tool must resolve from the installed DSH line")
  const ralph = await import(pathToFileURL(entry).href)
  const registered: any[] = []
  const workflowStarts: any[] = []
  const activations: any[] = []
  const ralphContext = {
    systemPrompt: {
      section() {},
      getSectionOrder(name: string) {
        return name
      },
    },
    tools: {
      register(definition: any) {
        registered.push(definition)
      },
    },
    subagents: {
      getProvider(name: string) {
        return {
          name,
          capabilities: { outputSchema: true },
          inheritsParentContext: false,
        }
      },
      async startActivation(spec: any) {
        activations.push(spec)
        throw new Error("Ralph activated a child")
      },
    },
    workflowEngine: {
      start(input: any) {
        workflowStarts.push(input)
        throw new Error("Ralph started a workflow")
      },
    },
    get() {
      return undefined
    },
  }
  ralph.apply(ralphContext, {
    subagentProvider: "spawn",
    maxRounds: 4,
    maxHandoffChars: 4096,
    maxResultChars: 4096,
  })
  return {
    definition: registered[0],
    context: ralphContext,
    registered,
    workflowStarts,
    activations,
  }
}

/**
 * Minimal tools-service stand-in that behaves like the real monotonic guard
 * layer: `guard()` registers an owner policy and `checkGuards()` can only deny.
 */
function createFakeToolsService() {
  const guards: Array<(exec: any) => any> = []
  const registered = []
  return {
    guards,
    registered,
    guard(fn: (exec: any) => any) {
      guards.push(fn)
      registered.push(fn)
      return () => {
        const index = guards.indexOf(fn)
        if (index >= 0) guards.splice(index, 1)
      }
    },
    checkGuards(exec: any) {
      for (const guard of guards) {
        const denial = guard(exec)
        if (denial !== undefined) return denial
      }
      return undefined
    },
  }
}

const DELEGATE_DEFINITION = {
  name: "delegate",
  description: "Starts an independently managed subagent and returns its name.",
  guidance: { order: "TOOL_SUBAGENT", section: "tool:subagent", text: () => "delegate" },
}

async function createTestLoaderWithRequiredServices(t: TestContext) {
  const profile = await createIsolatedProfile(t)
  const root = new Context()
  root.provide("omagentsPython", {
    async ensureBaseEnvironment() {
      return { status: "test-isolated" }
    },
  })
  await root.plugin(Loader, { baseUrl: profile.baseUrl })
  t.after(() => root.fiber.dispose())

  // The real Loader is the Host's only required service at this milestone.
  // Later harness services must not be invented merely to make this smoke test pass.
  return { root, loader: root.loader, ...profile }
}

test("real Loader starts and disposes the package-root Host entry", async (t) => {
  const root = await createTestLoaderWithRequiredServices(t)
  assert.equal(process.env.DEEPSEEK_API_KEY, undefined)

  const id = await root.loader.create({ name: "@omagents/omagents-dsh" })
  await root.loader.await()
  const entry = root.loader.resolve(id)
  assert.equal(entry.disabled, false)
  assert.ok(entry.fiber, "the package-root Host fiber must start")
  await entry.fiber.await()

  const runtime = (entry.fiber.ctx as Context & { omagents?: DshRuntime }).omagents
  assert.ok(runtime, "the loaded Host exposes its runtime as a Cordis service")
  assert.equal(runtime.health.host.status, "ready")
  assert.equal(runtime.health.persistence.status, "ready")

  // The shared service is the profile's only durable writer, so the Host records
  // the job through RPC and never opens the Board file itself.
  const job = await runtime.board.registerLaunch(launch)
  await runtime.board.flush()

  const persisted = JSON.parse(
    await fs.readFile(join(root.profileDir, "omagents", "job-board.json"), "utf8")
  )
  assert.equal(typeof persisted.revision, "number")
  assert.equal(persisted.jobs.at(-1).id, job.id)
  assert.equal(persisted.jobs.at(-1).hostTaskId, launch.hostTaskId)

  root.loader.remove(id)
  await entry.fiber.dispose()
  // Loader removal runs the Host effect disposer without awaiting it.
  await runtime.dispose()

  // Disposal drops this Host's service connection, so a later Board mutation
  // fails closed instead of writing through a closed client.
  await assert.rejects(async () => runtime.board.registerLaunch(launch), {
    code: "ERR_BOARD_SERVICE_DEGRADED",
  })
})

test(
  "Loader registers capabilities when their services are already available",
  { timeout: 10_000 },
  async (t) => {
    const isolated = await createIsolatedProfile(t)
    const root = new Context()
    const tools = new Map()
    const commands = new Map()
    root.provide("omagentsPython", {
      async ensureBaseEnvironment() {
        return { status: "test-isolated" }
      },
    })
    root.provide("mcpManager", {
      has() {
        return true
      },
      register() {
        throw new Error("the test must not start an external MCP server")
      },
    })
    root.provide("tools", {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    })
    root.provide("commands", {
      register(definition) {
        commands.set(definition.name, definition)
        return () => commands.delete(definition.name)
      },
    })
    root.provide("subagents", { interrupt() {} })
    await root.plugin(SkillRegistry)
    await root.plugin(SystemPrompt, { includeHarnessIdentity: false })
    await root.plugin(Loader, { baseUrl: isolated.baseUrl })
    t.after(() => root.fiber.dispose())

    const id = await root.loader.create({ name: "@omagents/omagents-dsh" })
    await root.loader.await()
    const entry = root.loader.resolve(id)
    assert.ok(entry.fiber)
    await entry.fiber.await()
    const runtime = (entry.fiber.ctx as Context & { omagents?: DshRuntime }).omagents
    assert.ok(runtime)
    await within(
      root.skills.list().then((skills) => {
        assert.equal(skills.length, 31)
      }),
      "already-available skill registration"
    )
    assert.equal(tools.has("parallel_status"), true)
    assert.equal(tools.has("cancel_task"), true)
    assert.equal(commands.has("ps"), true)
    for (const capability of ["skills", "mcp", "tools", "commands", "context"] as const) {
      assert.equal(
        runtime.health[capability].status,
        "ready",
        runtime.health[capability].diagnostics[0]?.message
      )
    }
  }
)

test(
  "Loader activates delayed skill and tool services without blocking Host or starting Python",
  { timeout: 10_000 },
  async (t) => {
    const isolated = await createIsolatedProfile(t)
    const root = new Context()
    let pythonStarted = false

    function createSkillBatch() {
      const batch = { registrations: [], activated: deferred() }
      batch.registry = {
        registerProvider(create) {
          const provider = create({
            signal: new AbortController().signal,
            invalidate() {},
          })
          const registration = { name: provider.name, disposed: false }
          batch.registrations.push(registration)
          if (batch.registrations.length === 2) batch.activated.resolve()
          return () => {
            registration.disposed = true
          }
        },
      }
      return batch
    }

    const mcpBatches = []
    let currentMcpBatch
    function createMcpBatch() {
      const batch = { registrations: [], activated: deferred() }
      mcpBatches.push(batch)
      currentMcpBatch = batch
      return batch
    }
    createMcpBatch()

    root.provide("mcpManager", {
      has() {
        return false
      },
      register(name) {
        const registration = { name, disposed: false }
        currentMcpBatch.registrations.push(registration)
        currentMcpBatch.activated.resolve()
        return {
          ready: Promise.resolve(),
          async dispose() {
            registration.disposed = true
          },
        }
      },
    })
    root.provide("omagentsPython", {
      ensureBaseEnvironment() {
        pythonStarted = true
        return Promise.resolve({ status: "test-isolated" })
      },
    })
    await root.plugin(Loader, { baseUrl: isolated.baseUrl })
    t.after(() => root.fiber.dispose())

    const id = await root.loader.create({ name: "@omagents/omagents-dsh" })
    await root.loader.await()
    const entry = root.loader.resolve(id)
    assert.ok(entry.fiber)
    await entry.fiber.await()
    const runtime = (entry.fiber.ctx as Context & { omagents?: DshRuntime }).omagents
    assert.ok(runtime, "Host startup must not wait for skills or tools")
    assert.equal(
      pythonStarted,
      false,
      "Python provisioning waits for the first Python-dependent skill use"
    )
    assert.equal(mcpBatches[0].registrations.length, 0)

    const firstSkills = createSkillBatch()
    const firstMcp = currentMcpBatch
    const removeFirstSkills = root.provide("skills", firstSkills.registry)
    const removeFirstTools = root.provide("tools", {})
    await within(
      Promise.all([firstSkills.activated.promise, firstMcp.activated.promise]),
      "initial delayed capability activation"
    )
    assert.equal(firstSkills.registrations.length, 2)
    assert.deepEqual(firstSkills.registrations.map((skill) => skill.name).sort(), [
      "omagents",
      "superpowers",
    ])
    assert.ok(firstMcp.registrations.length > 0)
    assert.equal(runtime.health.skills.status, "ready")
    assert.equal(runtime.health.mcp.status, "ready")
    assert.equal(runtime.health.host.status, "ready")

    await removeFirstSkills()
    await removeFirstTools()
    const secondSkills = createSkillBatch()
    const secondMcp = createMcpBatch()
    const removeSecondSkills = root.provide("skills", secondSkills.registry)
    const removeSecondTools = root.provide("tools", {})
    await within(
      Promise.all([secondSkills.activated.promise, secondMcp.activated.promise]),
      "capability reactivation"
    )
    assert.equal(secondSkills.registrations.length, 2)
    assert.equal(secondMcp.registrations.length, firstMcp.registrations.length)
    assert.ok(firstSkills.registrations.every((skill) => skill.disposed))
    assert.ok(firstMcp.registrations.every((mcp) => mcp.disposed))

    await entry.fiber.dispose()
    assert.ok(secondSkills.registrations.every((skill) => skill.disposed))
    assert.ok(secondMcp.registrations.every((mcp) => mcp.disposed))

    await removeSecondSkills()
    await removeSecondTools()
    const lateSkills = createSkillBatch()
    const lateMcp = createMcpBatch()
    root.provide("skills", lateSkills.registry)
    root.provide("tools", {})
    await Promise.resolve()
    assert.equal(lateSkills.registrations.length, 0, "late skills must not register after disposal")
    assert.equal(lateMcp.registrations.length, 0, "late MCP must not register after disposal")
  }
)

test("Loader teardown composes capability disposers and blocks late Python health", async (t) => {
  const isolated = await createIsolatedProfile(t)
  const root = new Context()
  const mcps = []
  let rejectPython
  let pythonCalls = 0
  const pendingPython = new Promise((_, reject) => {
    rejectPython = reject
  })
  await root.plugin(SkillRegistry)
  root.provide("tools", {})
  root.provide("mcpManager", {
    has() {
      return false
    },
    register(name) {
      const registration = { name, disposed: false }
      mcps.push(registration)
      return {
        ready: Promise.resolve(),
        async dispose() {
          registration.disposed = true
        },
      }
    },
  })
  root.provide("omagentsPython", {
    ensureBaseEnvironment() {
      pythonCalls += 1
      return pendingPython
    },
  })
  await root.plugin(Loader, { baseUrl: isolated.baseUrl })
  t.after(() => root.fiber.dispose())

  const id = await root.loader.create({ name: "@omagents/omagents-dsh" })
  await root.loader.await()
  const entry = root.loader.resolve(id)
  assert.ok(entry.fiber)
  await entry.fiber.await()
  const runtime = (entry.fiber.ctx as Context & { omagents?: DshRuntime }).omagents
  assert.ok(runtime)
  assert.equal((await root.skills.list()).length, 31)
  assert.equal(pythonCalls, 0, "Host startup must keep Python idle")
  assert.ok(mcps.length > 0)

  const loading = root.skills.get("deep-research")
  await new Promise((resolveTurn) => setImmediate(resolveTurn))
  assert.equal(pythonCalls, 1, "a Python-dependent skill load starts provisioning")

  await entry.fiber.dispose()
  assert.equal((await root.skills.list()).length, 0)
  assert.ok(mcps.every((mcp) => mcp.disposed))
  rejectPython(new Error("late Loader failure"))
  await loading.catch(() => undefined)
  await new Promise((resolveTurn) => setImmediate(resolveTurn))
  assert.equal(runtime.health.python.status, "ready")
  assert.deepEqual(runtime.health.python.diagnostics, [])
})

test("a corrupt profile Board fails closed while another profile stays durable", async (t) => {
  const isolated = await createIsolatedProfile(t)
  const otherProfileDir = join(isolated.home, "profiles", "headless")
  const otherStorePath = join(otherProfileDir, "omagents", "job-board.json")
  await fs.mkdir(dirname(otherStorePath), { recursive: true })
  await fs.writeFile(otherStorePath, "not json", "utf8")
  t.after(() => stopProfileService(otherProfileDir))

  const { createDshRuntime } = await import("../dist/host/runtime.js")
  const webContext = new Context()
  webContext.baseUrl = isolated.baseUrl
  const headlessContext = new Context()
  headlessContext.baseUrl = pathToFileURL(`${otherProfileDir}${sep}`).href
  const web = await createDshRuntime(webContext)
  const headless = await createDshRuntime(headlessContext)

  assert.equal(web.health.host.status, "ready")
  assert.equal(web.health.persistence.status, "ready")
  assert.equal(web.durable, true)

  // The corrupt snapshot is preserved and never replaced by an empty Board: the
  // service is not started, the Host keeps its unrelated capabilities, and the
  // Board/Remote surface fails closed with persistence evidence.
  assert.equal(headless.health.host.status, "ready")
  assert.equal(headless.health.persistence.status, "degraded")
  assert.notStrictEqual(headless.health.host, headless.health.persistence)
  assert.equal(headless.durable, false)
  assert.equal(headless.boardCustody, "unavailable")
  assert.equal(headless.health.persistence.diagnostics[0]?.code, "ERR_DSH_BOARD_UNAVAILABLE")
  assert.match(headless.health.persistence.diagnostics[0]?.message ?? "", /unreadable or corrupt/i)
  assert.equal(await fs.readFile(otherStorePath, "utf8"), "not json")
  assert.throws(() => headless.board.list(), { code: "ERR_DSH_BOARD_UNAVAILABLE" })
  await assert.rejects(async () => headless.board.registerLaunch(launch), {
    code: "ERR_DSH_BOARD_UNAVAILABLE",
  })
  assert.equal(
    headless.capabilities.capabilities["artifact-write"].status,
    "unsupported",
    "an unavailable Board proves no durable artifact writes"
  )
  await assert.rejects(fs.access(join(otherProfileDir, "omagents", "profile-tenure")), {
    code: "ENOENT",
  })

  assert.deepEqual(web.board.list(), [])
  const job = await web.board.registerLaunch(launch)
  await web.board.flush()
  const firstDisposal = web.dispose()
  assert.strictEqual(web.dispose(), firstDisposal)
  await firstDisposal
  await headless.dispose()

  await assert.rejects(async () => web.board.registerLaunch(launch), {
    code: "ERR_BOARD_SERVICE_DEGRADED",
  })
  const persisted = JSON.parse(
    await fs.readFile(join(isolated.profileDir, "omagents", "job-board.json"), "utf8")
  )
  assert.equal(persisted.jobs.find((entry) => entry.id === job.id)?.id, job.id)
  assert.equal(await fs.readFile(otherStorePath, "utf8"), "not json")
})

test("a profile the service cannot own fails closed and recovers after ownership is released", async (t) => {
  const isolated = await createIsolatedProfile(t)
  // Another writer holds the profile tenure, so the service starts but cannot
  // own the profile.
  const tenure = await core.acquireProfileOwnership({
    lockDirectory: join(isolated.profileDir, "omagents", "profile-tenure"),
  })
  t.after(() => tenure.close().catch(() => {}))

  const { createDshRuntime } = await import("../dist/host/runtime.js")
  const context = new Context()
  context.baseUrl = isolated.baseUrl
  const blocked = await createDshRuntime(context)
  t.after(() => context.fiber.dispose())

  assert.equal(blocked.durable, false)
  assert.equal(blocked.boardCustody, "unavailable")
  assert.equal(blocked.health.host.status, "ready")
  assert.equal(blocked.health.persistence.status, "degraded")
  assert.ok(
    blocked.health.persistence.diagnostics.some(
      (diagnostic) => diagnostic.code === "ERR_DSH_BOARD_UNAVAILABLE"
    ),
    JSON.stringify(blocked.health.persistence.diagnostics)
  )
  // Fail closed: no in-memory Board stands in for the durable one, so reads and
  // mutations both report unavailability instead of an empty Board.
  assert.throws(() => blocked.board.list(), { code: "ERR_DSH_BOARD_UNAVAILABLE" })
  await assert.rejects(async () => blocked.board.registerLaunch(launch), {
    code: "ERR_DSH_BOARD_UNAVAILABLE",
  })
  await assert.rejects(
    fs.access(join(isolated.profileDir, "omagents", "job-board.json")),
    { code: "ENOENT" },
    "an unavailable Board never creates a host-local snapshot"
  )
  await blocked.dispose()
  await stopProfileService(isolated.profileDir)

  await tenure.close()
  const recoveredContext = new Context()
  recoveredContext.baseUrl = isolated.baseUrl
  t.after(() => recoveredContext.fiber.dispose())
  const recovered = await createDshRuntime(recoveredContext)
  assert.equal(recovered.durable, true)
  const job = await recovered.board.registerLaunch(launch)
  assert.equal(recovered.board.get(job.id)?.executionState, "running")
  await recovered.dispose()
})

test("losing the service connection fails Remote reads closed and never writes a snapshot", async (t) => {
  const isolated = await createIsolatedProfile(t)
  const { createDshRuntime } = await import("../dist/host/runtime.js")
  const context = new Context()
  context.baseUrl = isolated.baseUrl
  const runtime = await createDshRuntime(context)
  t.after(() => runtime.dispose())
  t.after(() => context.fiber.dispose())

  const job = await runtime.board.registerLaunch(launch)
  await runtime.board.flush()
  assert.equal(runtime.boardCustody, "durable")
  assert.equal(runtime.capabilities.capabilities["artifact-write"].status, "supported")

  // Drop the RPC connection: the durable writer is the service, so this Host
  // keeps its last read but can no longer prove durable admission.
  await runtime.client?.dispose()
  assert.equal(runtime.durable, false)
  assert.equal(runtime.boardCustody, "unavailable")
  assert.equal(runtime.capabilities.board.status, "unsupported")
  assert.equal(runtime.capabilities.capabilities["artifact-write"].status, "unsupported")
  const diagnostics = runtime.health.persistence.diagnostics
  assert.ok(
    diagnostics.some((diagnostic) => diagnostic.code === "ERR_DSH_BOARD_UNAVAILABLE"),
    JSON.stringify(diagnostics)
  )
  assert.equal(runtime.health.host.status, "ready")

  // A Remote read must not answer an empty list for a Board it cannot reach.
  const remote = new OmAgentsRemote(context, {
    board: runtime.board,
    tracker: {
      async query() {
        return { kind: "active" }
      },
      async cancel() {},
    },
    health: runtime.health,
    authorizeScope: () => true,
  })
  await assert.rejects(remote.listJobs({ parentSessionId: job.parentSessionId }), {
    code: "ERR_BOARD_SERVICE_CLOSED",
  })
  const stream = remote
    .watchJobs({ parentSessionId: job.parentSessionId }, new AbortController().signal)
    [Symbol.asyncIterator]()
  await assert.rejects(stream.next(), { code: "ERR_BOARD_SERVICE_CLOSED" })
  await stream.return()
  assert.equal((await remote.getHealth()).persistence.status, "degraded")

  await assert.rejects(runtime.board.markTerminal(job.id, { state: "completed" }))
  const persisted = JSON.parse(
    await fs.readFile(join(isolated.profileDir, "omagents", "job-board.json"), "utf8")
  )
  assert.equal(
    persisted.jobs.find((entry) => entry.id === job.id).executionState,
    "running",
    "the Host never writes the profile snapshot itself"
  )
})

test("a stopped service keeps its last durable revision and a fresh Host reads it back", async (t) => {
  const isolated = await createIsolatedProfile(t)
  const storePath = join(isolated.profileDir, "omagents", "job-board.json")
  const { createDshRuntime } = await import("../dist/host/runtime.js")
  const context = new Context()
  context.baseUrl = isolated.baseUrl
  const runtime = await createDshRuntime(context)
  t.after(() => runtime.dispose())
  t.after(() => context.fiber.dispose())

  const first = await runtime.board.registerLaunch(launch)
  const second = await runtime.board.registerLaunch({
    ...launch,
    hostTaskId: "loader-race-second",
    description: "Queued before the service stops",
  })
  await runtime.board.flush()
  const before = JSON.parse(await fs.readFile(storePath, "utf8"))
  assert.deepEqual([...new Set(before.jobs.map((job) => job.id))].includes(first.id), true)
  assert.equal(
    before.jobs.some((job) => job.id === second.id),
    true
  )

  await core.stopBoardService({ profileRoot: isolated.profileDir })
  await within(
    (async () => {
      while (runtime.boardCustody === "durable") {
        await new Promise((resolveTurn) => setImmediate(resolveTurn))
      }
    })(),
    "service disconnect evidence"
  )
  assert.equal(runtime.boardCustody, "unavailable")
  // The stopped service is the only writer: this Host never rewrites the file,
  // so the last durable revision and both launches survive unchanged.
  const afterStop = JSON.parse(await fs.readFile(storePath, "utf8"))
  assert.deepEqual(
    afterStop.jobs.map((job) => job.id),
    before.jobs.map((job) => job.id)
  )
  assert.equal(afterStop.revision, before.revision)
  await assert.rejects(async () =>
    runtime.board.registerLaunch({
      ...launch,
      hostTaskId: "loader-race-third",
      description: "Admitted after the service stopped",
    })
  )
  // Release the process-local profile runtime so the next Host opens a fresh
  // service connection instead of joining this disconnected one.
  await runtime.dispose()

  const freshContext = new Context()
  freshContext.baseUrl = isolated.baseUrl
  t.after(() => freshContext.fiber.dispose())
  const fresh = await createDshRuntime(freshContext)
  assert.equal(fresh.durable, true)
  assert.equal(fresh.board.get(first.id)?.executionState, "running")
  assert.equal(fresh.board.get(second.id)?.executionState, "running")
  await fresh.dispose()
})

test("same-process runtimes share one refcounted durable profile writer", async (t) => {
  const isolated = await createIsolatedProfile(t)
  const storePath = join(isolated.profileDir, "omagents", "job-board.json")
  const { createDshRuntime } = await import("../dist/host/runtime.js")
  const context = new Context()
  context.baseUrl = isolated.baseUrl
  // Concurrent opening coalesces onto one runtime, one client connection, and
  // one service for the profile.
  const [first, second] = await Promise.all([createDshRuntime(context), createDshRuntime(context)])
  t.after(() => Promise.all([first.dispose(), second.dispose()]))
  t.after(() => context.fiber.dispose())

  // A second loader never opens a second durable Board or a second writer.
  assert.equal(first.board, second.board)
  assert.equal(first.client, second.client)
  assert.equal(first.durable, true)
  assert.equal(second.durable, true)

  const job = await second.board.registerLaunch(launch)
  await second.board.markTerminal(job.id, {
    state: "completed",
    resultSummary: "terminal state",
  })
  await second.board.flush()

  // Releasing one reference keeps the shared Board open for the other runtime.
  await first.dispose()
  assert.equal(second.board.get(job.id).executionState, "completed")
  await second.board.registerLaunch({
    ...launch,
    hostTaskId: "second-runtime-job",
    description: "second runtime job",
  })
  await second.board.flush()
  await second.dispose()

  const persisted = JSON.parse(await fs.readFile(storePath, "utf8"))
  assert.deepEqual([...new Set(persisted.jobs.map((entry) => entry.hostTaskId))].sort(), [
    "loader-smoke-task",
    "second-runtime-job",
  ])
})

test("the service adopts a markerless legacy Board and reports the adoption", async (t) => {
  const isolated = await createIsolatedProfile(t)
  const dataDirectory = join(isolated.profileDir, "omagents")
  const boardPath = join(dataDirectory, "job-board.json")
  await fs.mkdir(dataDirectory, { recursive: true })
  // Seed a real legacy Board with no writer marker and one unscoped job.
  const seedStore = new core.JsonJobStore({ filePath: boardPath })
  const seed = await core.JobBoard.open({ store: seedStore })
  const legacy = seed.registerLaunch(launch)
  await seed.flush()
  await seed.close()
  const { createDshRuntime } = await import("../dist/host/runtime.js")

  const context = new Context()
  context.baseUrl = isolated.baseUrl
  const adopted = await createDshRuntime(context)
  t.after(() => context.fiber.dispose())
  // The service owns the profile now: a markerless legacy Board is adopted (not
  // refused) because the service is the only live writer for this profile.
  assert.equal(adopted.durable, true)
  assert.equal(adopted.boardCustody, "durable")
  assert.ok(
    adopted.health.persistence.diagnostics.some(
      (diagnostic) => diagnostic.code === "ERR_BOARD_SERVICE_LEGACY_ADOPTION"
    ),
    JSON.stringify(adopted.health.persistence.diagnostics)
  )
  const marker = JSON.parse(await fs.readFile(join(dataDirectory, "profile-writer.json"), "utf8"))
  assert.equal(marker.protocol, "omagents-profile-tenure-v1")
  assert.equal(marker.host, "board-service")
  // The unscoped legacy job belongs to this profile now, so the Host reads it
  // through the shared Board instead of a host-local copy.
  assert.equal(adopted.board.get(legacy.id)?.id, legacy.id)
  const job = await adopted.board.registerLaunch({
    ...launch,
    hostTaskId: "loader-adopted-second",
    description: "after adoption",
  })
  assert.equal(adopted.board.get(job.id)?.executionState, "running")
  await adopted.dispose()
})

test("a foreign writer protocol fails closed without a confirmed maintenance window", async (t) => {
  const isolated = await createIsolatedProfile(t)
  const dataDirectory = join(isolated.profileDir, "omagents")
  const boardPath = join(dataDirectory, "job-board.json")
  await fs.mkdir(dataDirectory, { recursive: true })
  const legacyBytes = JSON.stringify({ version: 2, revision: 3, jobs: [] })
  await fs.writeFile(boardPath, legacyBytes, "utf8")
  await fs.writeFile(
    join(dataDirectory, "profile-writer.json"),
    JSON.stringify({ protocol: "omagents-profile-tenure-v0" }),
    "utf8"
  )
  const previousWindow = process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW
  delete process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW
  t.after(() => {
    if (previousWindow === undefined) delete process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW
    else process.env.OMAGENTS_PROFILE_MAINTENANCE_WINDOW = previousWindow
  })
  const { createDshRuntime } = await import("../dist/host/runtime.js")

  const context = new Context()
  context.baseUrl = isolated.baseUrl
  const runtime = await createDshRuntime(context)
  t.after(() => context.fiber.dispose())

  // The candidate service refuses the mixed-version write, so the Host fails
  // closed and preserves both the Board bytes and the foreign marker.
  assert.equal(runtime.durable, false)
  assert.equal(runtime.boardCustody, "unavailable")
  assert.equal(runtime.health.persistence.status, "degraded")
  assert.ok(
    runtime.health.persistence.diagnostics.some(
      (diagnostic) => diagnostic.code === "ERR_DSH_BOARD_UNAVAILABLE"
    )
  )
  assert.throws(() => runtime.board.list(), { code: "ERR_DSH_BOARD_UNAVAILABLE" })
  assert.equal(await fs.readFile(boardPath, "utf8"), legacyBytes)
  assert.equal(
    JSON.parse(await fs.readFile(join(dataDirectory, "profile-writer.json"), "utf8")).protocol,
    "omagents-profile-tenure-v0"
  )
  // The failed candidate released the profile tenure instead of stranding it.
  await assert.rejects(fs.access(join(dataDirectory, "profile-tenure")), { code: "ENOENT" })
  await runtime.dispose()
})

test("an unsupported snapshot never degrades to an empty durable Board", async (t) => {
  const isolated = await createIsolatedProfile(t)
  const dataDirectory = join(isolated.profileDir, "omagents")
  const boardPath = join(dataDirectory, "job-board.json")
  await fs.mkdir(dataDirectory, { recursive: true })
  const futureBytes = JSON.stringify({ version: 99, revision: 4, jobs: [{ id: "future" }] })
  await fs.writeFile(boardPath, futureBytes, "utf8")
  await fs.writeFile(
    join(dataDirectory, "profile-writer.json"),
    JSON.stringify({ protocol: "omagents-profile-tenure-v1" }),
    "utf8"
  )
  const { createDshRuntime } = await import("../dist/host/runtime.js")
  t.mock.method(console, "warn", () => {})
  const context = new Context()
  context.baseUrl = isolated.baseUrl
  t.after(() => context.fiber.dispose())

  const runtime = await createDshRuntime(context)
  // The newer file is not this runtime's Board: never report durability, never
  // adopt it as an empty snapshot, and never write beside it.
  assert.equal(runtime.durable, false)
  assert.equal(runtime.boardCustody, "unsupported")
  // The unavailable Board fails closed instead of answering an empty list that
  // would claim the newer snapshot contains no jobs.
  assert.throws(() => runtime.board.list(), {
    code: "ERR_DSH_JOB_STORE_UNSUPPORTED_VERSION",
  })
  assert.equal(runtime.artifacts, undefined)
  assert.equal(runtime.health.persistence.status, "degraded")
  const diagnostics = runtime.health.persistence.diagnostics
  assert.ok(
    diagnostics.some((diagnostic) => diagnostic.code === "ERR_DSH_JOB_STORE_UNSUPPORTED_VERSION")
  )
  for (const diagnostic of diagnostics) {
    assert.doesNotMatch(diagnostic.message, new RegExp(isolated.profileDir))
    assert.doesNotMatch(diagnostic.message, /job-board\.json/)
  }
  // Durable launch admission, replay and artifact writes stay closed.
  const keyed = runtime.capabilities.capabilities["keyed-dispatch"]
  assert.notEqual(keyed.status, "supported")
  assert.equal(runtime.capabilities.board.status, "unsupported")
  assert.equal(await fs.readFile(boardPath, "utf8"), futureBytes)
  assert.equal(
    await fs.readdir(dataDirectory).then((entries) => entries.sort().join(",")),
    "job-board.json,profile-writer.json"
  )

  // Native subagent admission is refused before dispatch by a monotonic guard,
  // not merely untracked.
  const { registerDshAdmissionGuard } = await import("../dist/host/runtime.js")
  const tools = createFakeToolsService()
  context.provide("tools", tools)
  const disposeGuard = registerDshAdmissionGuard(context, runtime)
  const decision = tools.checkGuards({ name: "subagent", arguments: {} })
  assert.equal(decision.info.code, "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION")
  assert.doesNotMatch(decision.reason, new RegExp(isolated.profileDir))
  assert.equal(tools.checkGuards({ name: "read", arguments: {} }), undefined)
  disposeGuard()
  assert.equal(tools.checkGuards({ name: "subagent", arguments: {} }), undefined)
  assert.throws(
    () => runtime.board.list(),
    { code: "ERR_DSH_JOB_STORE_UNSUPPORTED_VERSION" },
    "no native launch was registered"
  )
  assert.equal(await fs.readFile(boardPath, "utf8"), futureBytes)

  await runtime.dispose()
  await assert.rejects(fs.access(join(dataDirectory, "profile-tenure")), { code: "ENOENT" })
  assert.equal(await fs.readFile(boardPath, "utf8"), futureBytes)
})

for (const version of [3, 99]) {
  test(`a future snapshot ${version} without a writer marker is detected read-only`, async (t) => {
    const isolated = await createIsolatedProfile(t)
    const dataDirectory = join(isolated.profileDir, "omagents")
    const boardPath = join(dataDirectory, "job-board.json")
    await fs.mkdir(dataDirectory, { recursive: true })
    const futureBytes = JSON.stringify({ version, revision: 1, jobs: [] })
    await fs.writeFile(boardPath, futureBytes, "utf8")
    // No writer marker: the snapshot version is checked before any writer
    // decision, so the generic unavailable path never masks the specialized
    // unsupported-snapshot diagnosis.
    const { createDshRuntime } = await import("../dist/host/runtime.js")
    t.mock.method(console, "warn", () => {})
    const context = new Context()
    context.baseUrl = isolated.baseUrl
    t.after(() => context.fiber.dispose())

    const runtime = await createDshRuntime(context)
    assert.equal(runtime.durable, false)
    assert.equal(runtime.boardCustody, "unsupported")
    const diagnostics = runtime.health.persistence.diagnostics
    assert.ok(
      diagnostics.some((diagnostic) => diagnostic.code === "ERR_DSH_JOB_STORE_UNSUPPORTED_VERSION")
    )
    assert.equal(
      diagnostics.some((diagnostic) => diagnostic.code === "ERR_DSH_BOARD_UNAVAILABLE"),
      false,
      "the generic unavailable path never masks a newer snapshot"
    )
    for (const diagnostic of diagnostics) {
      assert.doesNotMatch(diagnostic.message, new RegExp(isolated.profileDir))
      assert.doesNotMatch(diagnostic.message, /job-board\.json/)
    }
    // A future version is preserved, never quarantined or adopted.
    assert.deepEqual(await fs.readdir(dataDirectory), ["job-board.json"])
    assert.equal(await fs.readFile(boardPath, "utf8"), futureBytes)
    await runtime.dispose()
    await assert.rejects(fs.access(join(dataDirectory, "profile-tenure")), { code: "ENOENT" })
    assert.equal(await fs.readFile(boardPath, "utf8"), futureBytes)
  })
}

test("the composed Host denies native subagent admission after the tool registry appears", async (t) => {
  const profile = await createIsolatedProfile(t)
  const dataDirectory = join(profile.profileDir, "omagents")
  await fs.mkdir(dataDirectory, { recursive: true })
  const futureBytes = JSON.stringify({ version: 99, revision: 2, jobs: [] })
  await fs.writeFile(join(dataDirectory, "job-board.json"), futureBytes, "utf8")
  t.mock.method(console, "warn", () => {})

  const root = new Context()
  root.provide("omagentsPython", {
    async ensureBaseEnvironment() {
      return { status: "test-isolated" }
    },
  })
  await root.plugin(Loader, { baseUrl: profile.baseUrl })
  t.after(() => root.fiber.dispose())
  const id = await root.loader.create({ name: "@omagents/omagents-dsh" })
  await root.loader.await()
  const entry = root.loader.resolve(id)
  await entry.fiber.await()
  const runtime = (entry.fiber.ctx as Context & { omagents?: DshRuntime }).omagents
  assert.equal(runtime?.boardCustody, "unsupported")

  // The tool registry mounts after the Host row: the guard must register on that
  // delayed capability, not silently stay absent.
  const tools = createFakeToolsService()
  root.provide("tools", tools)
  await new Promise((resolveTurn) => setImmediate(resolveTurn))
  assert.ok(tools.guards.length > 0, "the guard registered once the registry appeared")

  for (const exec of [
    { name: "subagent", arguments: {} },
    { name: "delegate", arguments: {}, definition: DELEGATE_DEFINITION },
    {
      name: "orchestrate",
      arguments: {},
      definition: {
        name: "orchestrate",
        description:
          "Run a JavaScript workflow script that orchestrates subagents at scale. Use this for work that fans out across many independent pieces.",
      },
    },
  ]) {
    const denial = tools.checkGuards(exec)
    assert.ok(denial, `${exec.name} is refused`)
    assert.equal(denial.info.code, "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION")
    assert.doesNotMatch(denial.reason, new RegExp(profile.profileDir))
  }
  assert.equal(tools.checkGuards({ name: "read", arguments: {} }), undefined)

  // A competing pre-execute listener cannot re-allow the call: the waterfall
  // decision is independent of the monotonic guard.
  root.on("tools/pre-execute", async (_exec, _next) => ({ kind: "allow" }))
  const waterfall = await (root as any).waterfall(
    "tools/pre-execute",
    { name: "delegate", arguments: {}, definition: DELEGATE_DEFINITION },
    async () => ({ kind: "allow" })
  )
  assert.equal(waterfall.kind, "allow")
  assert.ok(tools.checkGuards({ name: "delegate", arguments: {}, definition: DELEGATE_DEFINITION }))
  assert.throws(
    () => runtime.board.list(),
    { code: "ERR_DSH_JOB_STORE_UNSUPPORTED_VERSION" },
    "no native launch was admitted"
  )
  assert.equal(await fs.readFile(join(dataDirectory, "job-board.json"), "utf8"), futureBytes)

  root.loader.remove(id)
  await entry.fiber.dispose()
  assert.equal(tools.checkGuards({ name: "subagent", arguments: {} }), undefined)
})

for (const version of [3, 99]) {
  test(`the admission guard refuses the pinned Ralph launcher before it starts a child (version ${version})`, async (t) => {
    const profile = await createIsolatedProfile(t)
    const dataDirectory = join(profile.profileDir, "omagents")
    await fs.mkdir(dataDirectory, { recursive: true })
    const futureBytes = JSON.stringify({ version, revision: 5, jobs: [] })
    await fs.writeFile(join(dataDirectory, "job-board.json"), futureBytes, "utf8")
    t.mock.method(console, "warn", () => {})

    const { createDshRuntime, registerDshAdmissionGuard } = await import("../dist/host/runtime.js")
    const context = new Context()
    context.baseUrl = profile.baseUrl
    t.after(() => context.fiber.dispose())
    const runtime = await createDshRuntime(context)
    assert.equal(runtime.boardCustody, "unsupported", `version ${version} keeps custody closed`)

    const tools = createFakeToolsService()
    context.provide("tools", tools)
    const disposeGuard = registerDshAdmissionGuard(context, runtime)
    assert.equal(tools.guards.length, 1)

    const ralph = await loadPinnedRalphTool()
    const definition = ralph.definition
    assert.equal(definition.name, "ralph")
    assert.equal(definition.guidance, undefined, "Ralph has no guidance identity")
    const exec = {
      name: definition.name,
      definition,
      arguments: { objective: "improve the module", maxRounds: 1 },
      signal: new AbortController().signal,
    }

    // Pipeline order: a competing pre-execute listener allows, monotonic guards
    // decide next, and only an allowed call reaches the tool body.
    context.on("tools/pre-execute", async (_exec, _next) => ({ kind: "allow" }))
    const decision = await (context as any).waterfall("tools/pre-execute", exec, async () => ({
      kind: "allow",
    }))
    assert.equal(decision.kind, "allow")
    const denial = decision.kind === "allow" ? tools.checkGuards(exec) : decision
    assert.ok(denial, "the guard denies the real Ralph definition")
    assert.equal(denial.info.code, "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION")
    assert.equal(denial.info.name, "OmAgentsBoardUnsupported")
    assert.doesNotMatch(denial.reason, new RegExp(profile.profileDir))

    // No body, workflow, or subagent activation happened.
    if (!denial) {
      await definition.execute(exec.arguments, { agent: { id: "agent-1" }, signal: exec.signal })
    }
    assert.equal(ralph.workflowStarts.length, 0, "ctx.workflowEngine.start was never called")
    assert.equal(ralph.activations.length, 0, "no subagent activation started")
    assert.throws(() => runtime.board.list(), {
      code: "ERR_DSH_JOB_STORE_UNSUPPORTED_VERSION",
    })
    assert.equal(await fs.readFile(join(dataDirectory, "job-board.json"), "utf8"), futureBytes)

    // Control a: the same real body does start a workflow when nothing denies it,
    // so the denial is what prevents the launch.
    await assert.rejects(
      definition.execute(
        { objective: "improve the module", maxRounds: 1 },
        { agent: { id: "agent-1" }, signal: new AbortController().signal }
      ),
      /Ralph started a workflow/
    )
    assert.equal(ralph.workflowStarts.length, 1)

    // Read and control tools stay available.
    for (const name of ["read", "bash", "send_message", "interrupt_agent"]) {
      assert.equal(tools.checkGuards({ name, arguments: {} }), undefined, name)
    }

    disposeGuard()
    assert.equal(tools.checkGuards(exec), undefined)
    await runtime.dispose()
  })
}

test("the admission guard recognizes pinned launchers by identity, not prose", async (t) => {
  const { registerDshAdmissionGuard } = await import("../dist/host/runtime.js")
  const context = new Context()
  const tools = createFakeToolsService()
  context.provide("tools", tools)
  t.after(() => context.fiber.dispose())
  const current: { boardCustody: string } = { boardCustody: "unsupported" }
  const dispose = registerDshAdmissionGuard(context, current as any)

  const ralph = await loadPinnedRalphTool()
  const ralphDefinition = ralph.definition
  const ralphDescription = ralphDefinition.description as string
  assert.doesNotMatch(ralphDescription, /subagents?\b/i, "Ralph never says 'subagent'")

  // Exact pinned name.
  assert.ok(tools.checkGuards({ name: "ralph", arguments: {} }))
  // A renamed copy is recognized by its own constant description signature.
  assert.ok(
    tools.checkGuards({
      name: "fresh-loop",
      arguments: {},
      definition: { name: "fresh-loop", description: ralphDescription },
    })
  )
  // The workflow orchestration tool is covered by name and by its constant text.
  assert.ok(tools.checkGuards({ name: "workflow", arguments: {} }))
  assert.ok(
    tools.checkGuards({
      name: "fanout",
      arguments: {},
      definition: {
        name: "fanout",
        description:
          "Run a JavaScript workflow script that orchestrates subagents at scale. Use this for work that fans out across many independent pieces.",
      },
    })
  )
  // A host-derived copy keeps the identity in its origin chain.
  assert.ok(
    tools.checkGuards({
      name: "ralph",
      arguments: {},
      definition: { name: "ralph", origin: ralphDefinition },
    })
  )
  // Control and read tools are untouched, including one that names a child.
  for (const name of [
    "read",
    "bash",
    "ask_user",
    "send_message",
    "list_agents",
    "interrupt_agent",
  ]) {
    assert.equal(tools.checkGuards({ name, arguments: {} }), undefined, name)
  }

  dispose()
  assert.equal(tools.guards.length, 0)
})

test("the admission guard is monotonic, name-independent, and follows live custody", async (t) => {
  const { registerDshAdmissionGuard } = await import("../dist/host/runtime.js")
  const context = new Context()
  const tools = createFakeToolsService()
  context.provide("tools", tools)
  t.after(() => context.fiber.dispose())

  const current: { boardCustody: string } = { boardCustody: "unsupported" }
  const dispose = registerDshAdmissionGuard(context, current as any)
  assert.equal(tools.guards.length, 1)

  // Configured model-facing names are covered by the definition's guidance identity.
  for (const exec of [
    { name: "subagent", arguments: {} },
    { name: "task", arguments: {} },
    { name: "delegate", arguments: {}, definition: DELEGATE_DEFINITION },
    {
      name: "another-name",
      arguments: {},
      definition: {
        name: "another-name",
        guidance: { order: "TOOL_SUBAGENT", section: "tool:subagent" },
      },
    },
  ]) {
    const denial = tools.checkGuards(exec)
    assert.ok(denial, `${exec.name} is refused`)
    assert.equal(denial.info.name, "OmAgentsBoardUnsupported")
    assert.equal(denial.info.code, "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION")
  }

  // Non-delegation tools are untouched, exactly like the host's own guards.
  assert.equal(tools.checkGuards({ name: "bash", arguments: {} }), undefined)
  assert.equal(tools.checkGuards({ name: "ask_user", arguments: {} }), undefined)
  // A control tool that names a child without an admission verb stays available.
  assert.equal(
    tools.checkGuards({
      name: "send_message",
      arguments: {},
      definition: {
        name: "send_message",
        description: "Send a message to a running subagent or continue its conversation.",
      },
    }),
    undefined
  )

  // Durable custody never denies, and a live downgrade takes effect immediately.
  current.boardCustody = "durable"
  assert.equal(
    tools.checkGuards({ name: "delegate", arguments: {}, definition: DELEGATE_DEFINITION }),
    undefined
  )
  current.boardCustody = "unsupported"
  assert.ok(tools.checkGuards({ name: "delegate", arguments: {}, definition: DELEGATE_DEFINITION }))

  // Disposal removes the guard; a disposed registration never re-appears.
  dispose()
  assert.equal(tools.guards.length, 0)
  assert.equal(
    tools.checkGuards({ name: "delegate", arguments: {}, definition: DELEGATE_DEFINITION }),
    undefined
  )
})

test("a failed service start releases the profile tenure and fails the Board closed", async (t) => {
  const isolated = await createIsolatedProfile(t)
  const dataDirectory = join(isolated.profileDir, "omagents")
  const boardPath = join(dataDirectory, "job-board.json")
  await fs.mkdir(dataDirectory, { recursive: true })
  await fs.writeFile(
    boardPath,
    JSON.stringify({
      version: 2,
      revision: 0,
      jobs: [],
      parents: [],
      deliveries: [],
      checkpoints: [],
      tombstones: [],
    }),
    "utf8"
  )
  // A directory at the marker path makes the service's writer-marker inspection
  // fail after it has already acquired the profile tenure.
  const blocker = join(dataDirectory, "profile-writer.json")
  await fs.mkdir(blocker)
  const { createDshRuntime } = await import("../dist/host/runtime.js")
  const context = new Context()
  context.baseUrl = isolated.baseUrl
  t.after(() => context.fiber.dispose())

  const runtime = await createDshRuntime(context)
  // The service failed to start, so the Host fails its Board closed instead of
  // exposing an in-memory Board that only looks durable.
  assert.equal(runtime.durable, false)
  assert.equal(runtime.boardCustody, "unavailable")
  assert.equal(runtime.health.host.status, "ready")
  assert.equal(runtime.health.persistence.status, "degraded")
  assert.ok(
    runtime.health.persistence.diagnostics.some(
      (diagnostic) => diagnostic.code === "ERR_DSH_BOARD_UNAVAILABLE"
    )
  )
  assert.throws(() => runtime.board.list(), { code: "ERR_DSH_BOARD_UNAVAILABLE" })
  // The failed candidate released the tenure instead of stranding the profile.
  await assert.rejects(fs.access(join(dataDirectory, "profile-tenure")), { code: "ENOENT" })
  await runtime.dispose()
  await stopProfileService(isolated.profileDir)

  // Remove the blocking directory; the repaired profile starts normally.
  await fs.rm(blocker, { recursive: true, force: true })
  const recoveryContext = new Context()
  recoveryContext.baseUrl = isolated.baseUrl
  t.after(() => recoveryContext.fiber.dispose())
  const recovered = await createDshRuntime(recoveryContext)
  assert.equal(recovered.durable, true)
  await recovered.dispose()
})
