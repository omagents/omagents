import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { setTimeout as delay } from "node:timers/promises"

import { buildPlan, recordResult } from "../skills/_shared/scripts/code_maintenance_runner.js"
import {
  discoverVerificationCommands,
  runVerification,
} from "../skills/_shared/scripts/verification-runner.js"

const maintenanceRunner = fileURLToPath(
  new URL("../skills/_shared/scripts/code_maintenance_runner.js", import.meta.url)
)
const posixExecution = { skip: process.platform === "win32" }

function makeProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-maintenance-hardening-"))
  t.after(() => {
    const target = path.join(root, "target.txt")
    if (fs.existsSync(target)) {
      try {
        fs.chmodSync(target, 0o600)
      } catch {
        // Cleanup still removes the temporary tree on platforms without POSIX modes.
      }
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  fs.writeFileSync(path.join(root, "target.txt"), "before\n")
  return root
}

function risk(overrides = {}) {
  return {
    level: "low",
    behavior: "preserved",
    publicApi: "no",
    dynamicReferences: "no",
    entryPoint: "no",
    externalWrite: "no",
    ...overrides,
  }
}

function finding(overrides = {}) {
  return {
    id: "finding-1",
    type: "mechanical-cleanup",
    path: "target.txt",
    summary: "Apply a narrowly scoped mechanical cleanup",
    evidence: [
      { type: "static-analysis", detail: "Parser confirmed the exact edit", supportsFinding: true },
    ],
    action: { type: "edit", description: "Edit only the identified expression" },
    changeClass: "deterministic-autofix",
    risk: risk(),
    ...overrides,
  }
}

function document(mode = "refactor", findings = [finding()]) {
  return { schemaVersion: 1, kind: "code-maintenance-findings", mode, findings }
}

function writePlan(root, value = document(), options = {}) {
  const findingsPath = path.join(root, "findings.json")
  const planPath = path.join(root, "plan.json")
  fs.writeFileSync(findingsPath, `${JSON.stringify(value, null, 2)}\n`)
  const plan = buildPlan(JSON.parse(fs.readFileSync(findingsPath, "utf8")), {
    findingsPath,
    projectRoot: root,
    ...options,
  })
  fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`)
  return { findingsPath, planPath, plan }
}

function editExecution(id = "finding-1", target = "target.txt") {
  return {
    findingId: id,
    name: `execute-${id}`,
    argv: [
      process.execPath,
      "-e",
      `require("node:fs").appendFileSync(${JSON.stringify(target)}, "after\\n")`,
    ],
  }
}

async function passingExecutionReport(root, planPath, name = "verification.json", options = {}) {
  const output = path.join(root, name)
  const outcome = await runVerification({
    cwd: root,
    output,
    planPath,
    executions: [editExecution()],
    commands: [[process.execPath, "-e", ""]],
    artifacts: ["target.txt"],
    echo: false,
    ...options,
  })
  assert.equal(outcome.report.status, "passed")
  return { output, ...outcome }
}

test(
  "recordResult rebuilds entries from original findings and rejects approval tampering",
  posixExecution,
  async (t) => {
    const root = makeProject(t)
    const external = finding({
      action: { type: "external-write", description: "Requires approval" },
      risk: risk({ externalWrite: "yes" }),
    })
    const { planPath, plan } = writePlan(root, document("refactor", [external]))
    plan.entries[0].execution = "ready"
    plan.entries[0].approvalRequired = false
    plan.entries[0].autoExecutable = true
    fs.writeFileSync(planPath, JSON.stringify(plan))
    const { output } = await passingExecutionReport(root, planPath)

    const outcome = recordResult({
      planPath,
      verificationPath: output,
      outputPath: path.join(root, "result.json"),
      executedFindingIds: ["finding-1"],
    })
    assert.equal(outcome.result.status, "rejected")
    assert.match(outcome.result.safetyErrors.join("\n"), /plan|entry|findings/i)
  }
)

test(
  "recordResult verifies original findings bytes rather than trusting embedded copies",
  posixExecution,
  async (t) => {
    const root = makeProject(t)
    const { findingsPath, planPath } = writePlan(root)
    const { output } = await passingExecutionReport(root, planPath)
    const changed = JSON.parse(fs.readFileSync(findingsPath, "utf8"))
    changed.findings[0].summary = "Changed after planning"
    fs.writeFileSync(findingsPath, JSON.stringify(changed))

    const outcome = recordResult({
      planPath,
      verificationPath: output,
      outputPath: path.join(root, "result.json"),
      executedFindingIds: ["finding-1"],
    })
    assert.equal(outcome.result.status, "rejected")
    assert.match(outcome.result.safetyErrors.join("\n"), /findings.*(hash|bytes|match)/i)
  }
)

test("recordResult rejects hand-written empty plans and reports without throwing away the failure", (t) => {
  const root = makeProject(t)
  const planPath = path.join(root, "empty-plan.json")
  const verificationPath = path.join(root, "empty-report.json")
  fs.writeFileSync(planPath, "{}\n")
  fs.writeFileSync(verificationPath, "{}\n")

  const outcome = recordResult({
    planPath,
    verificationPath,
    outputPath: path.join(root, "result.json"),
  })
  assert.equal(outcome.result.status, "rejected")
  assert.notEqual(outcome.exitCode, 0)
  assert.equal(JSON.parse(fs.readFileSync(outcome.outputPath, "utf8")).status, "rejected")
})

test(
  "recordResult requires executed IDs and execution-backed scoped changes in mutating modes",
  posixExecution,
  async (t) => {
    const root = makeProject(t)
    const { planPath } = writePlan(root)
    const { output } = await passingExecutionReport(root, planPath)
    const missing = recordResult({
      planPath,
      verificationPath: output,
      outputPath: path.join(root, "missing-result.json"),
    })
    assert.equal(missing.result.status, "rejected")
    assert.match(missing.result.safetyErrors.join("\n"), /executed/i)

    const checkEditRoot = makeProject(t)
    const checkEdit = writePlan(checkEditRoot)
    const checkEditReport = path.join(checkEditRoot, "check-edit.json")
    await runVerification({
      cwd: checkEditRoot,
      output: checkEditReport,
      planPath: checkEdit.planPath,
      commands: [
        [process.execPath, "-e", "require('node:fs').appendFileSync('target.txt', 'check\\n')"],
      ],
      artifacts: ["target.txt"],
      echo: false,
    })
    const fakeExecution = recordResult({
      planPath: checkEdit.planPath,
      verificationPath: checkEditReport,
      outputPath: path.join(checkEditRoot, "result.json"),
      executedFindingIds: ["finding-1"],
    })
    assert.equal(fakeExecution.result.status, "rejected")
    assert.match(fakeExecution.result.safetyErrors.join("\n"), /execution|executed/i)
  }
)

test("recordResult rejects changes outside the executed finding's declared scope", async (t) => {
  const root = makeProject(t)
  const { planPath } = writePlan(root)
  const output = path.join(root, "verification.json")
  await runVerification({
    cwd: root,
    output,
    planPath,
    executions: [editExecution("finding-1", "other.txt")],
    commands: [[process.execPath, "-e", ""]],
    artifacts: ["target.txt", "other.txt"],
    echo: false,
  })
  const outcome = recordResult({
    planPath,
    verificationPath: output,
    outputPath: path.join(root, "result.json"),
    executedFindingIds: ["finding-1"],
  })
  assert.equal(outcome.result.status, "rejected")
  assert.match(outcome.result.safetyErrors.join("\n"), /scope|outside/i)
})

test(
  "recordResult strictly validates command logs and internally consistent artifact diffs",
  posixExecution,
  async (t) => {
    const root = makeProject(t)
    const { planPath } = writePlan(root)
    const { output } = await passingExecutionReport(root, planPath)
    const original = JSON.parse(fs.readFileSync(output, "utf8"))

    const missingLogs = structuredClone(original)
    missingLogs.commands[0].logs = null
    const missingLogsPath = path.join(root, "missing-logs.json")
    fs.writeFileSync(missingLogsPath, JSON.stringify(missingLogs))
    const badLogs = recordResult({
      planPath,
      verificationPath: missingLogsPath,
      outputPath: path.join(root, "missing-logs-result.json"),
      executedFindingIds: ["finding-1"],
    })
    assert.equal(badLogs.result.status, "failed")
    assert.match(badLogs.result.verificationErrors.join("\n"), /log|command/i)

    const malformedArtifacts = structuredClone(original)
    malformedArtifacts.artifacts.before = [{}]
    malformedArtifacts.changedArtifacts = []
    const malformedArtifactsPath = path.join(root, "malformed-artifacts.json")
    fs.writeFileSync(malformedArtifactsPath, JSON.stringify(malformedArtifacts))
    const badArtifacts = recordResult({
      planPath,
      verificationPath: malformedArtifactsPath,
      outputPath: path.join(root, "malformed-artifacts-result.json"),
      executedFindingIds: ["finding-1"],
    })
    assert.equal(badArtifacts.result.status, "failed")
    assert.match(badArtifacts.result.verificationErrors.join("\n"), /artifact|diff/i)
  }
)

test(
  "recordResult rejects broken chains between per-execution and aggregate snapshots",
  posixExecution,
  async (t) => {
    const root = makeProject(t)
    const { planPath } = writePlan(root)
    const { output } = await passingExecutionReport(root, planPath)
    const report = JSON.parse(fs.readFileSync(output, "utf8"))
    report.artifacts.after = report.artifacts.before
    report.changedArtifacts = []
    const brokenPath = path.join(root, "broken-chain.json")
    fs.writeFileSync(brokenPath, JSON.stringify(report))

    const outcome = recordResult({
      planPath,
      verificationPath: brokenPath,
      outputPath: path.join(root, "result.json"),
      executedFindingIds: ["finding-1"],
    })
    assert.equal(outcome.result.status, "failed")
    assert.match(outcome.result.verificationErrors.join("\n"), /chain|snapshot|execution/i)
  }
)

test(
  "verification-phase writes remain unbound even beside a valid execution",
  posixExecution,
  async (t) => {
    const root = makeProject(t)
    const { planPath } = writePlan(root)
    const output = path.join(root, "verification.json")
    await runVerification({
      cwd: root,
      output,
      planPath,
      executions: [editExecution()],
      commands: [
        [
          process.execPath,
          "-e",
          "require('node:fs').writeFileSync('check-output.txt', 'unbound\\n')",
        ],
      ],
      artifacts: ["target.txt", "check-output.txt"],
      echo: false,
    })
    const outcome = recordResult({
      planPath,
      verificationPath: output,
      outputPath: path.join(root, "result.json"),
      executedFindingIds: ["finding-1"],
    })
    assert.equal(outcome.result.status, "rejected")
    assert.match(outcome.result.safetyErrors.join("\n"), /verification.*(change|artifact)|unbound/i)
  }
)

test(
  "offline intake keeps an unchanged explicit no-op self-reported",
  posixExecution,
  async (t) => {
    const root = makeProject(t)
    const { planPath } = writePlan(root)
    const output = path.join(root, "verification.json")
    await runVerification({
      cwd: root,
      output,
      planPath,
      commands: [[process.execPath, "-e", ""]],
      artifacts: ["target.txt"],
      echo: false,
    })
    const outcome = recordResult({
      planPath,
      verificationPath: output,
      outputPath: path.join(root, "result.json"),
      noOp: true,
    })
    assert.equal(outcome.result.status, "self-reported")
    assert.notEqual(outcome.exitCode, 0)
    assert.equal(outcome.result.noOp, true)
  }
)

test("plan regeneration remains available for approval reruns while result evidence stays no-clobber", (t) => {
  const root = makeProject(t)
  const { findingsPath, planPath } = writePlan(root)
  const child = spawnSync(process.execPath, [maintenanceRunner, "plan", findingsPath, planPath], {
    encoding: "utf8",
    shell: false,
  })
  assert.equal(child.status, 0, child.stderr)
  assert.equal(JSON.parse(fs.readFileSync(planPath, "utf8")).kind, "code-maintenance-plan")
})

test("explicit no-op cannot hide changes made by verification commands", async (t) => {
  const root = makeProject(t)
  const { planPath } = writePlan(root)
  const output = path.join(root, "verification.json")
  await runVerification({
    cwd: root,
    output,
    planPath,
    commands: [
      [process.execPath, "-e", "require('node:fs').appendFileSync('target.txt', 'check\\n')"],
    ],
    artifacts: ["target.txt"],
    echo: false,
  })
  const outcome = recordResult({
    planPath,
    verificationPath: output,
    outputPath: path.join(root, "result.json"),
    noOp: true,
  })
  assert.equal(outcome.result.status, "rejected")
  assert.match(outcome.result.safetyErrors.join("\n"), /no-op|execution|changed/i)
})

test(
  "reports, logs, and results are no-clobber and later batches preserve earlier bytes",
  posixExecution,
  async (t) => {
    const root = makeProject(t)
    const { planPath } = writePlan(root)
    const first = await passingExecutionReport(root, planPath, "batch-1.json")
    const reportBytes = fs.readFileSync(first.output)
    const report = JSON.parse(reportBytes.toString("utf8"))
    const stdoutPath = path.resolve(
      path.dirname(first.output),
      report.executionCommands[0].logs.stdout
    )
    const logBytes = fs.readFileSync(stdoutPath)
    const targetBytes = fs.readFileSync(path.join(root, "target.txt"))

    await assert.rejects(
      passingExecutionReport(root, planPath, "batch-1.json"),
      /exist|EEXIST|no-clobber/i
    )
    assert.deepEqual(fs.readFileSync(first.output), reportBytes)
    assert.deepEqual(fs.readFileSync(stdoutPath), logBytes)
    assert.deepEqual(fs.readFileSync(path.join(root, "target.txt")), targetBytes)

    const second = await passingExecutionReport(root, planPath, "batch-2.json")
    assert.deepEqual(fs.readFileSync(first.output), reportBytes)
    assert.deepEqual(fs.readFileSync(stdoutPath), logBytes)
    assert.notEqual(second.output, first.output)

    const resultPath = path.join(root, "result.json")
    const recorded = recordResult({
      planPath,
      verificationPath: first.output,
      outputPath: resultPath,
      executedFindingIds: ["finding-1"],
    })
    assert.equal(recorded.result.status, "self-reported")
    assert.notEqual(recorded.exitCode, 0)
    const resultBytes = fs.readFileSync(resultPath)
    assert.throws(
      () =>
        recordResult({
          planPath,
          verificationPath: second.output,
          outputPath: resultPath,
          executedFindingIds: ["finding-1"],
        }),
      /exist|EEXIST|no-clobber/i
    )
    assert.deepEqual(fs.readFileSync(resultPath), resultBytes)
  }
)

test(
  "a failed attempt remains byte-identical after a later passing attempt",
  posixExecution,
  async (t) => {
    const root = makeProject(t)
    const { planPath } = writePlan(root)
    const failedOutput = path.join(root, "attempt-failed.json")
    const failedRun = await runVerification({
      cwd: root,
      output: failedOutput,
      planPath,
      executions: [editExecution()],
      commands: [[process.execPath, "-e", "process.exit(6)"]],
      artifacts: ["target.txt"],
      echo: false,
    })
    const failedBytes = fs.readFileSync(failedOutput)
    const failedLog = path.resolve(
      path.dirname(failedOutput),
      failedRun.report.commands[0].logs.stderr
    )
    const failedLogBytes = fs.readFileSync(failedLog)
    const failedResult = recordResult({
      planPath,
      verificationPath: failedOutput,
      outputPath: path.join(root, "failed-result.json"),
      executedFindingIds: ["finding-1"],
    })
    assert.equal(failedResult.result.status, "failed")

    const passing = await passingExecutionReport(root, planPath, "attempt-passed.json")
    const passedResult = recordResult({
      planPath,
      verificationPath: passing.output,
      outputPath: path.join(root, "passed-result.json"),
      executedFindingIds: ["finding-1"],
    })
    assert.equal(passedResult.result.status, "self-reported")
    assert.notEqual(passedResult.exitCode, 0)
    assert.deepEqual(fs.readFileSync(failedOutput), failedBytes)
    assert.deepEqual(fs.readFileSync(failedLog), failedLogBytes)
  }
)

test("actionable findings require supporting evidence without contradictory evidence", () => {
  const unsupported = buildPlan(
    document("refactor", [
      finding({
        evidence: [{ type: "hunch", detail: "No parser or caller check", supportsFinding: false }],
      }),
    ])
  )
  assert.equal(unsupported.entries[0].execution, "rejected")

  const contradictory = buildPlan(
    document("refactor", [
      finding({
        evidence: [
          {
            type: "static-analysis",
            detail: "One search supports the edit",
            supportsFinding: true,
          },
          { type: "caller-check", detail: "A caller contradicts it", supportsFinding: false },
        ],
      }),
    ])
  )
  assert.equal(contradictory.entries[0].execution, "rejected")
})

test("finding paths reject POSIX, Windows, UNC, and symlink escapes without explicit external approval", (t) => {
  assert.throws(
    () =>
      buildPlan(document("refactor", [finding({ path: "../outside.txt" })]), {
        projectRoot: "/work/project",
      }),
    /outside|contain|project/i
  )
  assert.throws(
    () =>
      buildPlan(document("refactor", [finding({ path: "C:\\other\\file.txt" })]), {
        projectRoot: "C:\\work\\project",
      }),
    /outside|contain|project/i
  )
  assert.throws(
    () =>
      buildPlan(document("refactor", [finding({ path: "\\\\server\\other\\file.txt" })]), {
        projectRoot: "\\\\server\\share\\project",
      }),
    /outside|contain|project/i
  )

  const root = makeProject(t)
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-outside-"))
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }))
  fs.writeFileSync(path.join(outside, "target.txt"), "outside\n")
  fs.symlinkSync(outside, path.join(root, "linked"), "dir")
  assert.throws(
    () =>
      buildPlan(document("refactor", [finding({ path: "linked/target.txt" })]), {
        projectRoot: root,
      }),
    /outside|contain|symlink/i
  )

  const external = finding({
    path: path.join(outside, "target.txt"),
    action: { type: "external-write", description: "Explicitly approved external file write" },
    risk: risk({ externalWrite: "yes" }),
  })
  const approved = buildPlan(document("refactor", [external]), {
    projectRoot: root,
    approvedIds: ["finding-1"],
  })
  assert.equal(approved.entries[0].execution, "manual-only")
  assert.equal(approved.entries[0].externalEvidenceRequired, true)
})

test("Windows npm discovery fails instead of returning npm.cmd when no JavaScript CLI exists", (t) => {
  const root = makeProject(t)
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ scripts: { test: "node test.cjs" } })
  )
  const missingRuntime = path.join(root, "missing-runtime", "node.exe")
  assert.throws(
    () =>
      discoverVerificationCommands({
        cwd: root,
        env: {},
        platform: "win32",
        execPath: missingRuntime,
      }),
    /npm.*(CLI|JavaScript)|discover/i
  )
})

test("a before-snapshot failure writes a failure report and prevents execution", async (t) => {
  const root = makeProject(t)
  const marker = path.join(root, "should-not-run")
  const output = path.join(root, "verification.json")
  const outcome = await runVerification({
    cwd: root,
    output,
    artifacts: ["../outside"],
    executions: [
      {
        findingId: "finding-1",
        argv: [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "bad")`,
        ],
      },
    ],
    commands: [[process.execPath, "-e", ""]],
    echo: false,
  })
  assert.notEqual(outcome.exitCode, 0)
  assert.equal(outcome.report.status, "failed")
  assert.ok(outcome.report.lifecycleErrors.length > 0)
  assert.equal(fs.existsSync(marker), false)
  assert.equal(JSON.parse(fs.readFileSync(output, "utf8")).status, "failed")
})

test(
  "an after-execution snapshot failure preserves command results and logs in a failure report",
  {
    skip:
      process.platform === "win32" ||
      (typeof process.getuid === "function" && process.getuid() === 0),
  },
  async (t) => {
    const root = makeProject(t)
    const output = path.join(root, "verification.json")
    const outcome = await runVerification({
      cwd: root,
      output,
      artifacts: ["target.txt"],
      executions: [
        {
          findingId: "finding-1",
          argv: [process.execPath, "-e", "require('node:fs').chmodSync('target.txt', 0)"],
        },
      ],
      commands: [[process.execPath, "-e", ""]],
      echo: false,
    })
    assert.notEqual(outcome.exitCode, 0)
    assert.equal(outcome.report.status, "failed")
    assert.ok(outcome.report.lifecycleErrors.length > 0)
    assert.equal(outcome.report.executionCommands.length, 1)
    assert.ok(outcome.report.executionCommands[0].logs.stdout)
    assert.equal(JSON.parse(fs.readFileSync(output, "utf8")).status, "failed")
  }
)

test(
  "an after-verification snapshot failure retains the completed check and its logs",
  {
    skip:
      process.platform === "win32" ||
      (typeof process.getuid === "function" && process.getuid() === 0),
  },
  async (t) => {
    const root = makeProject(t)
    const output = path.join(root, "verification.json")
    const outcome = await runVerification({
      cwd: root,
      output,
      artifacts: ["target.txt"],
      commands: [
        [
          process.execPath,
          "-e",
          "process.stdout.write('check ran\\n'); require('node:fs').chmodSync('target.txt', 0)",
        ],
      ],
      echo: false,
    })
    assert.notEqual(outcome.exitCode, 0)
    assert.equal(outcome.report.status, "failed")
    assert.equal(outcome.report.lifecycleErrors[0].phase, "after-verification")
    assert.equal(outcome.report.commands[0].status, "completed")
    const stdout = path.resolve(path.dirname(output), outcome.report.commands[0].logs.stdout)
    assert.equal(fs.readFileSync(stdout, "utf8"), "check ran\n")
    assert.equal(JSON.parse(fs.readFileSync(output, "utf8")).status, "failed")
  }
)

test(
  "timeout escalates to force-kill a SIGTERM-ignoring child and grandchild before hashing",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const root = makeProject(t)
    const latePath = path.join(root, "late.txt")
    const grandchildPath = path.join(root, "grandchild.cjs")
    const parentPath = path.join(root, "parent.cjs")
    fs.writeFileSync(
      grandchildPath,
      `const fs = require("node:fs")
process.on("SIGTERM", () => {})
setTimeout(() => fs.writeFileSync(${JSON.stringify(latePath)}, "late"), 400)
setTimeout(() => process.exit(0), 1100)
`
    )
    fs.writeFileSync(
      parentPath,
      `const { spawn } = require("node:child_process")
process.on("SIGTERM", () => {})
spawn(process.execPath, [${JSON.stringify(grandchildPath)}], { stdio: "ignore" })
setTimeout(() => process.exit(0), 1100)
`
    )

    const outcome = await runVerification({
      cwd: root,
      output: path.join(root, "verification.json"),
      artifacts: ["artifact.txt", "late.txt"],
      commands: [[process.execPath, parentPath]],
      timeoutMs: 50,
      killGraceMs: 50,
      echo: false,
    })
    assert.equal(outcome.exitCode, 124)
    assert.equal(outcome.report.commands[0].timedOut, true)
    await delay(500)
    assert.equal(fs.existsSync(latePath), false, "a killed grandchild must not write after hashing")
  }
)

test("nine trivial findings on one target do not request campaign durability", () => {
  const many = Array.from({ length: 9 }, (_, index) => finding({ id: `finding-${index + 1}` }))
  const plan = buildPlan(document("refactor", many))
  assert.equal(plan.campaign.required, false)
})
