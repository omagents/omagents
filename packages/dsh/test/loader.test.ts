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

import type { DshRuntime } from "../dist/host/runtime.js"
import { OmAgentsRemote } from "../dist/host/remote-service.js"

const launch = {
  host: "dsh",
  hostTaskId: "loader-smoke-task",
  parentSessionId: "loader-smoke-parent",
  childName: "loader-smoke-child",
  agent: "explore",
  description: "Verify the real DSH Loader and process-local disposal",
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

/** Minimal monotonic guard registry used to detect any Host admission hook. */
function createFakeToolsService() {
  const guards: Array<(exec: any) => any> = []
  return {
    guards,
    guard(fn: (exec: any) => any) {
      guards.push(fn)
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
  assert.equal(runtime.durable, false)
  assert.equal(runtime.boardCustody, "process-local")

  const job = runtime.board.registerLaunch(launch)
  await runtime.board.flush()
  assert.equal(runtime.board.get(job.id)?.hostTaskId, launch.hostTaskId)
  await assert.rejects(fs.access(join(root.profileDir, "omagents", "job-board.json")), {
    code: "ENOENT",
  })
  await assert.rejects(fs.access(join(root.profileDir, "omagents", "board-service")), {
    code: "ENOENT",
  })

  root.loader.remove(id)
  await entry.fiber.dispose()
  // Loader removal runs the Host effect disposer without awaiting it.
  await runtime.dispose()
  assert.strictEqual(runtime.dispose(), runtime.dispose())
  assert.throws(() => runtime.board.registerLaunch(launch), /JobBoard is closed/)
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

test("a corrupt legacy Board is ignored by an isolated process-local runtime", async (t) => {
  const isolated = await createIsolatedProfile(t)
  const dataDirectory = join(isolated.profileDir, "omagents")
  const boardPath = join(dataDirectory, "job-board.json")
  await fs.mkdir(join(dataDirectory, "profile-tenure"), { recursive: true })
  await fs.writeFile(boardPath, "not json", "utf8")
  await fs.writeFile(
    join(dataDirectory, "profile-writer.json"),
    JSON.stringify({ protocol: "omagents-profile-tenure-v0" }),
    "utf8"
  )

  const { createDshRuntime } = await import("../dist/host/runtime.js")
  const context = new Context()
  context.baseUrl = isolated.baseUrl
  t.after(() => context.fiber.dispose())
  const runtime = await createDshRuntime(context)

  assert.equal(runtime.health.host.status, "ready")
  assert.equal(runtime.health.persistence.status, "ready")
  assert.equal(runtime.durable, false)
  assert.equal(runtime.boardCustody, "process-local")
  assert.equal(runtime.capabilities.board.status, "inline")
  assert.equal(runtime.capabilities.capabilities["artifact-write"].status, "unsupported")
  assert.deepEqual(runtime.board.list(), [])
  const job = runtime.board.registerLaunch(launch)
  assert.equal(runtime.board.get(job.id)?.executionState, "running")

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
  const jobs = await remote.listJobs({ parentSessionId: launch.parentSessionId })
  assert.deepEqual(
    jobs.map((entry) => entry.id),
    [job.id]
  )
  const stream = remote
    .watchJobs({ parentSessionId: launch.parentSessionId }, new AbortController().signal)
    [Symbol.asyncIterator]()
  const baseline = await stream.next()
  assert.equal(baseline.done, false)
  assert.deepEqual(
    baseline.value.jobs.map((entry) => entry.id),
    [job.id]
  )
  await stream.return()

  assert.equal(await fs.readFile(boardPath, "utf8"), "not json")
  assert.equal(
    JSON.parse(await fs.readFile(join(dataDirectory, "profile-writer.json"), "utf8")).protocol,
    "omagents-profile-tenure-v0"
  )
  await assert.rejects(fs.access(join(dataDirectory, "board-service")), { code: "ENOENT" })
  await runtime.dispose()
})

test("same-process runtimes own isolated in-memory Boards", async (t) => {
  const isolated = await createIsolatedProfile(t)
  const { createDshRuntime } = await import("../dist/host/runtime.js")
  const context = new Context()
  context.baseUrl = isolated.baseUrl
  t.after(() => context.fiber.dispose())
  const [first, second] = await Promise.all([createDshRuntime(context), createDshRuntime(context)])

  assert.notStrictEqual(first.board, second.board)
  assert.equal(first.boardCustody, "process-local")
  assert.equal(second.boardCustody, "process-local")
  const job = first.board.registerLaunch(launch)
  assert.equal(second.board.get(job.id), undefined)
  await first.dispose()
  assert.equal(second.board.get(job.id), undefined)
  const secondJob = second.board.registerLaunch({
    ...launch,
    hostTaskId: "second-runtime-job",
    description: "second runtime job",
  })
  second.board.markTerminal(secondJob.id, { state: "completed", resultSummary: "done" })
  assert.equal(second.board.get(secondJob.id)?.executionState, "completed")
  await second.dispose()
  await assert.rejects(fs.access(join(isolated.profileDir, "omagents", "job-board.json")), {
    code: "ENOENT",
  })
})

test("the composed Host never registers Board admission guards for native launchers", async (t) => {
  const profile = await createIsolatedProfile(t)
  const dataDirectory = join(profile.profileDir, "omagents")
  await fs.mkdir(dataDirectory, { recursive: true })
  const futureBytes = JSON.stringify({ version: 99, revision: 2, jobs: [] })
  await fs.writeFile(join(dataDirectory, "job-board.json"), futureBytes, "utf8")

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
  assert.equal(runtime?.boardCustody, "process-local")

  const tools = createFakeToolsService()
  root.provide("tools", tools)
  await new Promise((resolveTurn) => setImmediate(resolveTurn))
  assert.equal(tools.guards.length, 0)
  for (const name of ["subagent", "subagent_fork", "task", "workflow", "ralph"]) {
    assert.equal(tools.checkGuards({ name, arguments: {} }), undefined, name)
  }

  const ralph = await loadPinnedRalphTool()
  const definition = ralph.definition
  const exec = {
    name: definition.name,
    definition,
    arguments: { objective: "improve the module", maxRounds: 1 },
    signal: new AbortController().signal,
  }
  assert.equal(tools.checkGuards(exec), undefined)
  await assert.rejects(
    definition.execute(exec.arguments, {
      agent: { id: "agent-1" },
      signal: exec.signal,
    }),
    /Ralph started a workflow/
  )
  assert.equal(ralph.workflowStarts.length, 1)
  assert.equal(ralph.activations.length, 0)
  assert.equal(await fs.readFile(join(dataDirectory, "job-board.json"), "utf8"), futureBytes)

  root.loader.remove(id)
  await entry.fiber.dispose()
  assert.equal(tools.guards.length, 0)
})
