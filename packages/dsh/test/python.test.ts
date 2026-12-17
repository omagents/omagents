import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { Context } from "@deepseek-ai/cordis"
import SkillRegistry from "@deepseek-ai/dsh-skill"
import { CORE_PYTHON_PACKAGES, ensureBaseEnvironment, getVenvPython } from "@omagents/core"

import { createHealthRecords } from "../dist/host/health.js"
import { provisionDshPython } from "../dist/host/register-python.js"
import { registerDshSkills } from "../dist/host/register-skills.js"

async function isolatedHome(t) {
  const home = await fs.mkdtemp(join(tmpdir(), "omagents-dsh-python-home-"))
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
  }
  process.env.HOME = home
  process.env.USERPROFILE = home
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await fs.rm(home, { recursive: true, force: true })
  })
  return home
}

function healthyRecords() {
  return createHealthRecords(() => [])
}

function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve))
}

test("Python provisioning stays idle until a Python-dependent skill is used", async (t) => {
  const home = await isolatedHome(t)
  const root = new Context()
  await root.plugin(SkillRegistry)
  t.after(() => root.fiber.dispose())
  const health = healthyRecords()
  let calls = 0
  let receivedOptions
  root.provide("omagentsPython", {
    async ensureBaseEnvironment(options) {
      calls += 1
      receivedOptions = options
      return { status: "test-isolated" }
    },
  })

  const python = provisionDshPython(root, health)
  const disposeSkills = registerDshSkills(root, health, { ensurePython: python.ensure })
  t.after(disposeSkills)
  await nextTurn()
  assert.equal(calls, 0, "Host setup must not provision Python")
  assert.equal(health.python.status, "ready")

  const brainstorming = await root.skills.get("brainstorming")
  assert.ok(brainstorming)
  assert.equal(calls, 0, "a skill without base-Python references must stay immediate")

  const deepResearch = await root.skills.get("deep-research")
  assert.ok(deepResearch)
  assert.equal(calls, 1, "the first Python-dependent skill load provisions the base")
  assert.equal(receivedOptions.venvPath, join(home, ".venvs", "omagents"))
  assert.deepEqual(receivedOptions.corePackages, CORE_PYTHON_PACKAGES)

  const triage = await root.skills.get("github-triage")
  assert.ok(triage)
  assert.equal(calls, 1, "a successful base is memoized across skill loads")
  assert.equal(health.python.status, "ready")
  assert.deepEqual(health.python.diagnostics, [])
})

test("concurrent first-use requests share one provisioning operation", async (t) => {
  await isolatedHome(t)
  const root = new Context()
  t.after(() => root.fiber.dispose())
  const health = healthyRecords()
  let calls = 0
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  root.provide("omagentsPython", {
    async ensureBaseEnvironment() {
      calls += 1
      await gate
      return { status: "test-isolated" }
    },
  })

  const python = provisionDshPython(root, health)
  const first = python.ensure()
  const second = python.ensure()
  assert.equal(calls, 1)
  release()
  await Promise.all([first, second])
  assert.equal(calls, 1)
  await python.ensure()
  assert.equal(calls, 1)
  assert.equal(health.python.status, "ready")
})

test("a provisioning failure degrades only Python health and can retry", async (t) => {
  await isolatedHome(t)
  const root = new Context()
  t.after(() => root.fiber.dispose())
  const health = healthyRecords()
  let calls = 0
  root.provide("omagentsPython", {
    async ensureBaseEnvironment() {
      calls += 1
      if (calls === 1) throw new Error("Python is unavailable")
      return { status: "test-isolated" }
    },
  })

  const python = provisionDshPython(root, health)
  await python.ensure()
  assert.equal(calls, 1)
  assert.equal(health.python.status, "degraded")
  assert.match(health.python.diagnostics[0].message, /Python is unavailable/)
  assert.match(health.python.diagnostics[0].message, /Python 3\.11\+/)
  assert.equal(health.host.status, "ready")
  assert.equal(health.skills.status, "ready")
  assert.equal(health.mcp.status, "ready")

  await python.ensure()
  assert.equal(calls, 2, "a later use retries after a failed provisioning attempt")
  assert.equal(health.python.status, "ready")
  assert.deepEqual(health.python.diagnostics, [])
})

test("missing optional provisioner falls back without a Cordis property-access failure", async (t) => {
  const home = await isolatedHome(t)
  const pythonPath = getVenvPython(join(home, ".venvs", "omagents"))
  await fs.mkdir(dirname(pythonPath), { recursive: true })
  // Presence selects the Core fallback, while execution fails locally without
  // creating a venv or contacting pip.
  await fs.writeFile(pythonPath, "not an executable", "utf8")
  const root = new Context()
  root.provide("loader", {})
  t.after(() => root.fiber.dispose())
  const health = healthyRecords()

  const python = provisionDshPython(root, health)
  await python.ensure()
  assert.equal(health.python.status, "degraded")
  assert.equal(health.python.diagnostics[0]?.code, "ERR_DSH_PYTHON_PROVISIONING")
  assert.doesNotMatch(health.python.diagnostics[0]?.message ?? "", /without inject/)
})

test("late Python completion cannot mutate health after Loader teardown", async (t) => {
  await isolatedHome(t)
  const root = new Context()
  const health = healthyRecords()
  let rejectProvisioning
  const pending = new Promise((_, reject) => {
    rejectProvisioning = reject
  })
  root.provide("omagentsPython", {
    ensureBaseEnvironment() {
      return pending
    },
  })

  const python = provisionDshPython(root, health)
  const ensure = python.ensure()
  const disposal = root.fiber.dispose()
  rejectProvisioning(new Error("late failure"))
  await disposal
  await ensure
  await nextTurn()

  assert.equal(health.python.status, "ready")
  assert.deepEqual(health.python.diagnostics, [])
})

test("DSH delegates only jinja2 base installation and leaves project overlays on demand", async (t) => {
  const home = await isolatedHome(t)
  const root = new Context()
  t.after(() => root.fiber.dispose())
  const health = healthyRecords()
  const calls = []
  const sitePackages = join(home, "base-site-packages")
  const inspection = JSON.stringify({
    version: "3.12.1",
    majorMinor: "3.12",
    prefix: home,
    basePrefix: home,
    purelib: sitePackages,
    platlib: sitePackages,
    sysPath: [sitePackages],
  })

  async function runner(command, args) {
    calls.push({ command, args: [...args] })
    if (args.includes("venv")) {
      const venvPath = args.at(-1)
      const pythonPath = getVenvPython(venvPath)
      await fs.mkdir(dirname(pythonPath), { recursive: true })
      await fs.writeFile(pythonPath, "test interpreter placeholder", "utf8")
      return { code: 0, stdout: "", stderr: "" }
    }
    if (args[0] === "-I" && args[1] === "-c" && args[2]?.startsWith("import json")) {
      return { code: 0, stdout: inspection, stderr: "" }
    }
    if (args[0] === "-I" && args[1] === "-c" && args[2] === "import jinja2") {
      return { code: 1, stdout: "", stderr: "missing jinja2" }
    }
    if (args[0] === "-I" && args[1] === "-m" && args[2] === "pip") {
      return { code: 0, stdout: "", stderr: "" }
    }
    throw new Error(`Unexpected Python invocation: ${command} ${args.join(" ")}`)
  }

  root.provide("omagentsPython", {
    async ensureBaseEnvironment(options) {
      return ensureBaseEnvironment({ ...options, runner, cwd: home })
    },
  })

  const python = provisionDshPython(root, health)
  await python.ensure()

  const pipInstalls = calls.filter(
    ({ args }) => args[0] === "-I" && args[1] === "-m" && args[2] === "pip" && args[3] === "install"
  )
  assert.equal(pipInstalls.length, 1)
  assert.deepEqual(pipInstalls[0].args, ["-I", "-m", "pip", "install", "jinja2"])
  assert.equal(calls.filter(({ args }) => args.includes("venv")).length, 1)
  assert.equal(
    calls.some(({ args }) => args.includes("markitdown")),
    false
  )
  assert.equal(
    calls.some(({ args }) => args.includes("playwright")),
    false
  )
  assert.equal(
    calls.some(({ args }) => args.some((arg) => arg.includes(".omagents/venv"))),
    false
  )
  assert.equal(health.python.status, "ready")
  assert.deepEqual(health.python.diagnostics, [])

  const settledCallCount = calls.length
  await python.ensure()
  assert.equal(calls.length, settledCallCount, "a successful base must not be re-inspected")
})
