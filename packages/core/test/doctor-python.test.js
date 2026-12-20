import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { createPythonProbe } from "../src/doctor/process.js"

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-doctor-python-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function seedVenv(
  root,
  { version = "3.13.12", executable = "/opt/python3.13/bin/python3.13" } = {}
) {
  const venvPath = path.join(root, "venv")
  const interpreter = path.join(venvPath, "bin", "python")
  fs.mkdirSync(path.dirname(interpreter), { recursive: true })
  fs.writeFileSync(
    path.join(venvPath, "pyvenv.cfg"),
    [
      "home = /opt/python3.13/bin",
      "include-system-site-packages = false",
      `version = ${version}`,
      `executable = ${executable}`,
      `command = /opt/python3.13/bin/python3.13 -m venv ${venvPath}`,
      "",
    ].join("\n")
  )
  return { venvPath, interpreter }
}

function inspected({ version, imports = { jinja2: true } }) {
  return {
    code: 0,
    stdout: `${JSON.stringify({
      version,
      executable: "/venv/bin/python",
      prefix: "/venv",
      basePrefix: "/opt/python",
      purelib: "/venv/lib/site-packages",
      platlib: "/venv/lib/site-packages",
      sysPath: ["/venv/lib/site-packages"],
      imports,
    })}\n`,
    stderr: "",
  }
}

test("a matched interpreter passes and carries no drift evidence", async (t) => {
  const root = tempDir(t)
  const { interpreter } = seedVenv(root)
  const probe = createPythonProbe({
    interpreter,
    runProcess: async () => inspected({ version: "3.13.12" }),
  })

  const outcome = await probe({ timeoutMs: 1000 })

  assert.equal(outcome.status, "pass")
  assert.equal(outcome.evidence.drift, undefined)
  assert.equal(outcome.remediation, null)
})

test("an interpreter that moved on is reported as drift with a remediation", async (t) => {
  const root = tempDir(t)
  const { venvPath, interpreter } = seedVenv(root)
  const probe = createPythonProbe({
    // The environment still holds the old site-packages, so jinja2 is invisible.
    runProcess: async () => inspected({ version: "3.14.10", imports: { jinja2: false } }),
    interpreter,
  })

  const outcome = await probe({ timeoutMs: 1000 })

  assert.equal(outcome.status, "fail")
  assert.equal(outcome.evidence.drift.code, "ERR_PYTHON_VENV_INTERPRETER_DRIFT")
  assert.equal(outcome.evidence.drift.declaredVersion, "3.13.12")
  assert.equal(outcome.evidence.drift.actualVersion, "3.14.10")
  assert.match(outcome.remediation, /repoints it/)
  // Path comparison, not a regular expression: a Windows temp path contains
  // backslashes that a RegExp would read as escapes.
  assert.ok(outcome.remediation.includes(`python3.13 -m venv ${venvPath}`), outcome.remediation)
})

test("a venv without a config file never invents drift", async (t) => {
  const root = tempDir(t)
  const interpreter = path.join(root, "venv", "bin", "python")
  fs.mkdirSync(path.dirname(interpreter), { recursive: true })
  const probe = createPythonProbe({
    interpreter,
    runProcess: async () => inspected({ version: "3.14.10" }),
  })

  const outcome = await probe({ timeoutMs: 1000 })

  assert.equal(outcome.status, "pass")
  assert.equal(outcome.evidence.drift, undefined)
})
