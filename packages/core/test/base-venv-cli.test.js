import { test } from "node:test"
import assert from "node:assert/strict"

import { main } from "../hooks/base-venv.js"

function io() {
  const stdout = []
  const stderr = []
  return {
    stdout,
    stderr,
    dependencies: {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    },
  }
}

test("base CLI rejects missing or ambiguous arguments before provisioning", async () => {
  const output = io()
  let ensured = false
  const ensureBaseEnvironment = async () => {
    ensured = true
  }
  for (const argv of [[], ["unknown"], ["ensure", "extra"], ["pip"], ["run", "--"]]) {
    assert.equal(
      await main(argv, { ...output.dependencies, ensureBaseEnvironment }),
      1,
      argv.join(" ")
    )
  }
  assert.equal(ensured, false)
  assert.equal(output.stdout.length, 0)
  assert.equal(output.stderr.length, 5)
  assert.match(output.stderr.at(-1), /requires arguments after --/)
})

test("base python prints only the interpreter and clears inherited project-only mode", async () => {
  const output = io()
  const runner = async () => ({ code: 0, stdout: "", stderr: "" })
  let optionsSeen
  const code = await main(["python"], {
    ...output.dependencies,
    env: { KEEP: "yes", OMAGENTS_PROJECT_ONLY: "1" },
    cwd: "/chosen/cwd",
    runner,
    ensureBaseEnvironment: async (options) => {
      optionsSeen = options
      options.logger("reused")
      return { status: "reused", pythonPath: "/absolute/base/python" }
    },
  })

  assert.equal(code, 0)
  assert.deepEqual(output.stdout, ["/absolute/base/python"])
  assert.deepEqual(output.stderr, ["reused"])
  assert.equal(optionsSeen.cwd, "/chosen/cwd")
  assert.equal(optionsSeen.runner, runner)
  assert.equal(optionsSeen.env.KEEP, "yes")
  assert.equal("OMAGENTS_PROJECT_ONLY" in optionsSeen.env, false)
})

test("base ensure prints status and interpreter on stdout", async () => {
  const output = io()
  const code = await main(["ensure"], {
    ...output.dependencies,
    ensureBaseEnvironment: async () => ({ status: "created", pythonPath: "/base/python" }),
  })
  assert.equal(code, 0)
  assert.deepEqual(output.stdout, ["created /base/python"])
})

test("base pip uses argv, the absolute interpreter, and the child's exit code", async () => {
  const output = io()
  const calls = []
  const code = await main(["pip", "--", "install", "demo tool", "--flag=value"], {
    ...output.dependencies,
    env: { OMAGENTS_PROJECT_ONLY: "1" },
    ensureBaseEnvironment: async () => ({
      status: "reused",
      pythonPath: "/base with spaces/python",
    }),
    runner: async (command, args, options) => {
      calls.push({ command, args, options })
      return { code: 23, stdout: "", stderr: "" }
    },
  })

  assert.equal(code, 23)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, "/base with spaces/python")
  assert.deepEqual(calls[0].args, ["-I", "-m", "pip", "install", "demo tool", "--flag=value"])
  assert.equal(calls[0].options.stdio, "inherit")
  assert.equal("OMAGENTS_PROJECT_ONLY" in calls[0].options.env, false)
})

test("base run preserves Python arguments and clears project-only mode again", async () => {
  const output = io()
  let invocation
  const code = await main(["run", "--", "script.py", "--", "value"], {
    ...output.dependencies,
    env: { OMAGENTS_PROJECT_ONLY: "1" },
    ensureBaseEnvironment: async () => ({ status: "reused", pythonPath: "/base/python" }),
    runner: async (command, args, options) => {
      invocation = { command, args, options }
      return { code: 0 }
    },
  })
  assert.equal(code, 0)
  assert.deepEqual(invocation.args, ["script.py", "--", "value"])
  assert.equal("OMAGENTS_PROJECT_ONLY" in invocation.options.env, false)
})

test("base CLI reports provisioning failure without running a child", async () => {
  const output = io()
  let ran = false
  const code = await main(["run", "--", "-c", "pass"], {
    ...output.dependencies,
    ensureBaseEnvironment: async () => {
      throw new Error("base is broken")
    },
    runner: async () => {
      ran = true
    },
  })
  assert.equal(code, 1)
  assert.equal(ran, false)
  assert.deepEqual(output.stderr, ["base is broken"])
})
