import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import {
  discoverVerificationCommands,
  parseArgv,
  runVerification,
} from "../skills/_shared/scripts/verification-runner.js"

const runnerPath = fileURLToPath(
  new URL("../skills/_shared/scripts/verification-runner.js", import.meta.url)
)
const posixExecution = { skip: process.platform === "win32" }

function makeProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-verification-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, "artifact.txt"), "before\n")
  return root
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [runnerPath, ...args], {
    encoding: "utf8",
    shell: false,
    ...options,
  })
}

test(
  "exact argv survives the CLI without shell interpretation and failures keep their exit code and logs",
  posixExecution,
  (t) => {
    const root = makeProject(t)
    const fixture = path.join(root, "fixture.cjs")
    const argumentsPath = path.join(root, "arguments.json")
    fs.writeFileSync(
      fixture,
      `const fs = require("node:fs")
fs.writeFileSync(process.env.ARGUMENTS_OUTPUT, JSON.stringify(process.argv.slice(2)))
process.stdout.write("expected stdout\\n")
process.stderr.write("expected stderr\\n")
process.exit(7)
`
    )
    const expectedArguments = [
      "two words",
      "; exit 99",
      "$(exit 99)",
      "&&",
      '"quoted"',
      "",
      "--discover",
    ]
    const output = path.join(root, "evidence", "verification.json")
    const child = runCli(
      [
        "run",
        "--cwd",
        root,
        "--output",
        output,
        "--artifact",
        "artifact.txt",
        "--execute",
        "finding-1",
        JSON.stringify([
          process.execPath,
          "-e",
          "require('node:fs').appendFileSync('artifact.txt', 'after\\n')",
        ]),
        "--",
        process.execPath,
        fixture,
        ...expectedArguments,
      ],
      { env: { ...process.env, ARGUMENTS_OUTPUT: argumentsPath } }
    )

    assert.equal(child.status, 7, child.stderr)
    assert.deepEqual(JSON.parse(fs.readFileSync(argumentsPath, "utf8")), expectedArguments)
    const report = JSON.parse(fs.readFileSync(output, "utf8"))
    assert.equal(report.ok, false)
    assert.equal(report.status, "failed")
    assert.equal(report.exitCode, 7)
    assert.equal(report.commands[0].exitCode, 7)
    assert.deepEqual(report.commands[0].argv.slice(2), expectedArguments)
    assert.equal(
      fs.readFileSync(path.resolve(path.dirname(output), report.commands[0].logs.stdout), "utf8"),
      "expected stdout\n"
    )
    assert.equal(
      fs.readFileSync(path.resolve(path.dirname(output), report.commands[0].logs.stderr), "utf8"),
      "expected stderr\n"
    )
    assert.equal(report.changedArtifacts.length, 1)
    assert.equal(report.changedArtifacts[0].path, "artifact.txt")
    assert.notEqual(
      report.changedArtifacts[0].before.sha256,
      report.changedArtifacts[0].after.sha256
    )
  }
)

test("a failed check stops later commands instead of masking or falling back", async (t) => {
  const root = makeProject(t)
  const marker = path.join(root, "second-ran")
  const output = path.join(root, "verification.json")
  const { report, exitCode } = await runVerification({
    cwd: root,
    output,
    commands: [
      [process.execPath, "-e", "process.exit(9)"],
      [
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "yes")`,
      ],
    ],
    artifacts: ["artifact.txt"],
    echo: false,
  })

  assert.equal(exitCode, 9)
  assert.equal(report.commands[0].status, "failed")
  assert.equal(report.commands[1].status, "not-run")
  assert.equal(fs.existsSync(marker), false)
  assert.equal(JSON.parse(fs.readFileSync(output, "utf8")).exitCode, 9)
})

test("no discovered or explicit checks is a durable failure, never a pass", async (t) => {
  const root = makeProject(t)
  const output = path.join(root, "verification.json")
  const { report, exitCode } = await runVerification({
    cwd: root,
    output,
    discover: true,
    artifacts: ["artifact.txt"],
    echo: false,
  })

  assert.equal(exitCode, 2)
  assert.equal(report.ok, false)
  assert.equal(report.commands.length, 0)
  assert.equal(JSON.parse(fs.readFileSync(output, "utf8")).status, "failed")
})

test("an unreadable plan fails before executing checks and still leaves a report", async (t) => {
  const root = makeProject(t)
  const marker = path.join(root, "should-not-run")
  const output = path.join(root, "verification.json")
  const { report, exitCode } = await runVerification({
    cwd: root,
    output,
    planPath: path.join(root, "missing-plan.json"),
    commands: [
      [
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "unexpected")`,
      ],
    ],
    artifacts: ["artifact.txt"],
    echo: false,
  })

  assert.equal(exitCode, 2)
  assert.equal(report.status, "failed")
  assert.ok(report.discoveryError)
  assert.equal(fs.existsSync(marker), false)
  assert.equal(JSON.parse(fs.readFileSync(output, "utf8")).ok, false)
})

test(
  "POSIX execution invokes the discovered npm CLI directly with Node",
  posixExecution,
  async (t) => {
    const root = makeProject(t)
    const npmCli = path.join(root, "npm-cli.cjs")
    const discoveryOutput = path.join(root, "discovery.json")
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { test: "node real-test.cjs" } })
    )
    fs.writeFileSync(
      npmCli,
      `require("node:fs").writeFileSync(process.env.DISCOVERY_OUTPUT, JSON.stringify(process.argv.slice(2)))\n`
    )
    const env = { ...process.env, npm_execpath: npmCli, DISCOVERY_OUTPUT: discoveryOutput }
    const discovered = discoverVerificationCommands({
      cwd: root,
      env,
      platform: "win32",
      execPath: process.execPath,
    })
    assert.deepEqual(discovered, [
      { name: "package:test", argv: [process.execPath, npmCli, "run", "test"] },
    ])

    const { report, exitCode } = await runVerification({
      cwd: root,
      output: path.join(root, "verification.json"),
      discover: true,
      artifacts: ["artifact.txt"],
      env,
      echo: false,
    })
    assert.equal(exitCode, 0)
    assert.equal(report.status, "passed")
    assert.deepEqual(JSON.parse(fs.readFileSync(discoveryOutput, "utf8")), ["run", "test"])
  }
)

test("Windows discovery resolves npm's JavaScript entry beside Node instead of a batch shim", (t) => {
  const root = makeProject(t)
  const runtime = path.join(root, "runtime")
  const npmCli = path.join(runtime, "node_modules", "npm", "bin", "npm-cli.js")
  fs.mkdirSync(path.dirname(npmCli), { recursive: true })
  fs.writeFileSync(npmCli, "// discovery fixture\n")
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ scripts: { test: "node test.cjs" } })
  )
  const execPath = path.join(runtime, "node.exe")

  assert.deepEqual(
    discoverVerificationCommands({ cwd: root, env: {}, platform: "win32", execPath }),
    [{ name: "package:test", argv: [execPath, npmCli, "run", "test"] }]
  )
})

test("argv validation rejects implicit command strings and empty commands", () => {
  assert.throws(() => parseArgv("node test.js"), /JSON|Unexpected token/)
  assert.throws(() => parseArgv([]), /non-empty/)
  assert.throws(() => parseArgv(["node", 2]), /array of strings/)
})
