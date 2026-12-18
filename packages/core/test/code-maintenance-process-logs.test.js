import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { createHash } from "node:crypto"

import { runVerification } from "../skills/_shared/scripts/verification-runner.js"

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-process-logs-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, "target.txt"), "before\n")
  return root
}

const idle = [process.execPath, "-e", ""]

test("spawn failures retain exact diagnostic log bytes and hashes", async (t) => {
  const root = project(t)
  const output = path.join(root, "verification.json")
  const outcome = await runVerification({
    cwd: root,
    output,
    commands: [[path.join(root, "missing-executable"), "argument"]],
    echo: false,
  })
  assert.equal(outcome.exitCode, 127)
  assert.equal(outcome.report.commands[0].spawnError.code, "ENOENT")
  assert.equal(outcome.report.commands[0].logError, null)
  const reference = outcome.report.commands[0].logs
  const stderr = path.resolve(path.dirname(output), reference.stderr)
  assert.match(fs.readFileSync(stderr, "utf8"), /verification-runner.*ENOENT|spawn/i)
  assert.equal(
    createHash("sha256").update(fs.readFileSync(stderr)).digest("hex"),
    reference.stderrSha256
  )
})

test("short log writes are completed with matching retained bytes and hashes", async (t) => {
  const root = project(t)
  const output = path.join(root, "verification.json")
  let calls = 0
  const outcome = await runVerification({
    cwd: root,
    output,
    commands: [
      [
        process.execPath,
        "-e",
        "process.stdout.write('short-write-evidence\\n'); process.stderr.write('stderr-evidence\\n')",
      ],
    ],
    logWriter(fd, bytes) {
      calls += 1
      const count = Math.max(1, Math.floor(bytes.length / 2))
      return fs.writeSync(fd, bytes.subarray(0, count))
    },
    echo: false,
  })
  assert.ok(calls > 0)
  const command = outcome.report.commands[0]
  if (process.platform === "win32") {
    assert.equal(outcome.report.status, "failed")
    assert.equal(command.exitCode, 0)
    assert.match(command.terminationError, /Windows|settlement|reliable/i)
  } else {
    assert.equal(outcome.report.status, "passed")
  }
  const logs = command.logs
  for (const [stream, expected] of [
    ["stdout", "short-write-evidence\n"],
    ["stderr", "stderr-evidence\n"],
  ]) {
    const bytes = fs.readFileSync(path.resolve(path.dirname(output), logs[stream]))
    assert.equal(bytes.toString("utf8"), expected)
    assert.equal(createHash("sha256").update(bytes).digest("hex"), logs[`${stream}Sha256`])
  }
})

test("a zero log write fails the command instead of truncating evidence", async (t) => {
  const root = project(t)
  const outcome = await runVerification({
    cwd: root,
    output: path.join(root, "verification.json"),
    commands: [[process.execPath, "-e", "process.stdout.write('must-not-pass')"]],
    logWriter: () => 0,
    echo: false,
  })
  assert.notEqual(outcome.exitCode, 0)
  assert.equal(outcome.report.commands[0].status, "failed")
  assert.ok(outcome.report.commands[0].logError)
  assert.match(outcome.report.commands[0].terminationError, /write|log|stalled|zero/i)
})

test("a later log collision prevents the first command and still writes a failure report", async (t) => {
  const root = project(t)
  const output = path.join(root, "verification.json")
  const logs = `${output}.logs`
  fs.mkdirSync(logs)
  fs.writeFileSync(path.join(logs, "command-02.stderr.log"), "collision")
  const marker = path.join(root, "first-ran")
  const outcome = await runVerification({
    cwd: root,
    output,
    commands: [
      [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)},'yes')`],
      idle,
    ],
    echo: false,
  })
  assert.notEqual(outcome.exitCode, 0)
  assert.equal(outcome.report.status, "failed")
  assert.equal(fs.existsSync(marker), false)
  assert.match(
    outcome.report.lifecycleErrors.map((error) => error.phase).join("\n"),
    /setup|preallocat|log/i
  )
  assert.equal(JSON.parse(fs.readFileSync(output, "utf8")).status, "failed")
})

test(
  "a command that removes later log destinations produces a retained failure report",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const root = project(t)
    const output = path.join(root, "verification.json")
    const logs = `${output}.logs`
    const outcome = await runVerification({
      cwd: root,
      output,
      commands: [
        [
          process.execPath,
          "-e",
          `require('node:fs').rmSync(${JSON.stringify(logs)},{recursive:true,force:true})`,
        ],
        idle,
      ],
      echo: false,
    })
    assert.notEqual(outcome.exitCode, 0)
    assert.equal(outcome.report.status, "failed")
    assert.ok(outcome.report.commands.length >= 1)
    assert.ok(outcome.report.lifecycleErrors.length > 0)
    assert.equal(JSON.parse(fs.readFileSync(output, "utf8")).status, "failed")
  }
)

test(
  "a zero-exit leader with a late-writing grandchild fails and is settled before snapshots",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const root = project(t)
    const late = path.join(root, "late.txt")
    const grandchild = path.join(root, "grandchild.cjs")
    const leader = path.join(root, "leader.cjs")
    fs.writeFileSync(
      grandchild,
      `
const fs = require('node:fs')
process.on('SIGTERM', () => {})
setTimeout(() => fs.writeFileSync(${JSON.stringify(late)}, 'late'), 250)
setTimeout(() => process.exit(0), 1000)
`
    )
    fs.writeFileSync(
      leader,
      `
const { spawn } = require('node:child_process')
spawn(process.execPath, [${JSON.stringify(grandchild)}], { stdio: 'ignore' })
process.exit(0)
`
    )
    const outcome = await runVerification({
      cwd: root,
      output: path.join(root, "verification.json"),
      commands: [[process.execPath, leader]],
      killGraceMs: 30,
      treeSettleMs: 1000,
      echo: false,
    })
    assert.notEqual(outcome.exitCode, 0)
    assert.equal(outcome.report.commands[0].exitCode, 0)
    assert.match(outcome.report.commands[0].terminationError || "", /descendant|tree|settlement/i)
    assert.equal(
      outcome.report.changedArtifacts.some((change) => change.path === "late.txt"),
      false
    )
    await delay(400)
    assert.equal(fs.existsSync(late), false)
  }
)

test(
  "leader exit settles descendants before inherited pipes can delay close",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const root = project(t)
    const late = path.join(root, "late-inherited.txt")
    const grandchild = path.join(root, "inherited-grandchild.cjs")
    const leader = path.join(root, "inherited-leader.cjs")
    fs.writeFileSync(
      grandchild,
      `
const fs = require('node:fs')
setTimeout(() => fs.writeFileSync(${JSON.stringify(late)}, 'late'), 200)
setTimeout(() => process.exit(0), 400)
`
    )
    fs.writeFileSync(
      leader,
      `
const { spawn } = require('node:child_process')
spawn(process.execPath, [${JSON.stringify(grandchild)}], { stdio: ['ignore', 'inherit', 'inherit'] })
process.exit(0)
`
    )
    const outcome = await runVerification({
      cwd: root,
      output: path.join(root, "verification.json"),
      commands: [[process.execPath, leader]],
      killGraceMs: 30,
      treeSettleMs: 1000,
      echo: false,
    })
    assert.notEqual(outcome.exitCode, 0)
    assert.match(outcome.report.commands[0].terminationError || "", /descendant|tree|settlement/i)
    await delay(300)
    assert.equal(fs.existsSync(late), false)
  }
)

test("zero exit fails closed when Windows post-leader tree settlement is unreliable", async (t) => {
  const root = project(t)
  const outcome = await runVerification({
    cwd: root,
    output: path.join(root, "verification.json"),
    commands: [idle],
    platform: "win32",
    echo: false,
  })
  assert.notEqual(outcome.exitCode, 0)
  assert.equal(outcome.report.commands[0].exitCode, 0)
  assert.match(outcome.report.commands[0].terminationError, /Windows|settlement|reliable/i)
  assert.equal(outcome.report.status, "failed")
})
