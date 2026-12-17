import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import * as core from "@omagents/core"

import {
  injectPath,
  piConfigDir,
  provisionBasePython,
  resetBaseProvisioningForTests,
  skillScriptDirectories,
} from "../src/runtime.js"

test("piConfigDir honours PI_CODING_AGENT_DIR and otherwise uses the home default", () => {
  assert.equal(piConfigDir({ PI_CODING_AGENT_DIR: "/custom/pi" }), "/custom/pi")
  assert.equal(piConfigDir({}), path.join(os.homedir(), ".pi", "agent"))
})

test("skillScriptDirectories resolves packaged script directories that exist", () => {
  const dirs = skillScriptDirectories()
  const skillsDir = core.getCorePaths().skillsDir
  assert.ok(dirs.includes(path.join(skillsDir, "deep-research", "scripts")))
  assert.ok(dirs.includes(path.join(skillsDir, "_shared", "scripts")))
  for (const dir of dirs) assert.ok(path.isAbsolute(dir), `${dir} must be absolute`)
})

test("PATH injection is deduplicated and preserves the existing PATH", () => {
  const env = { PATH: ["/existing", "/dup"].join(path.delimiter) }
  const first = injectPath(env, { dirs: ["/venv/bin", "/dup", "/skills/_shared/scripts"] })
  const second = injectPath(env, { dirs: ["/venv/bin", "/dup", "/skills/_shared/scripts"] })

  assert.equal(first, second)
  const entries = first.split(path.delimiter)
  assert.deepEqual(entries.slice(0, 3), ["/venv/bin", "/dup", "/skills/_shared/scripts"])
  assert.equal(entries.filter((entry) => entry === "/dup").length, 1)
  assert.ok(entries.includes("/existing"))
  assert.equal(env.PATH, first)
})

test("PATH injection never drops the base bin directory or duplicates it", () => {
  const env = { PATH: core.AGENT_VENV_BIN }
  const injected = injectPath(env)
  assert.equal(
    injected.split(path.delimiter).filter((entry) => entry === core.AGENT_VENV_BIN).length,
    1
  )
})

test("a Python provisioning failure resolves instead of rejecting, and a later call retries", async () => {
  resetBaseProvisioningForTests()
  const logged = []
  assert.equal(
    await provisionBasePython({
      ensure: async () => {
        throw new Error("boom")
      },
      logger: (message) => logged.push(message),
    }),
    "failed"
  )
  assert.deepEqual(logged, ["[omagents] Python base provisioning failed: boom"])

  assert.equal(await provisionBasePython({ ensure: async () => ({}) }), "ready")
})

test("concurrent provisioning shares one in-flight ensure", async () => {
  resetBaseProvisioningForTests()
  let calls = 0
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const ensure = async () => {
    calls += 1
    await gate
    return {}
  }

  const first = provisionBasePython({ ensure })
  const second = provisionBasePython({ ensure })
  release()

  assert.deepEqual(await Promise.all([first, second]), ["ready", "ready"])
  assert.equal(calls, 1)
})
