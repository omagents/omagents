import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import * as maintenance from "../skills/_shared/scripts/code_maintenance_runner.js"

const { assessVerificationReport, buildPlan, recordResult } = maintenance
const maintenanceRunner = fileURLToPath(
  new URL("../skills/_shared/scripts/code_maintenance_runner.js", import.meta.url)
)
const posixExecution = { skip: process.platform === "win32" }

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-trusted-run-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, "target.txt"), "before\n")
  return root
}

const risk = {
  level: "low",
  behavior: "preserved",
  publicApi: "no",
  dynamicReferences: "no",
  entryPoint: "no",
  externalWrite: "no",
}
const baseFinding = {
  id: "finding-1",
  type: "mechanical-cleanup",
  path: "target.txt",
  summary: "Narrow edit",
  evidence: [{ type: "static-analysis", detail: "Exact syntax checked", supportsFinding: true }],
  action: { type: "edit", description: "Append the reviewed bytes" },
  changeClass: "deterministic-autofix",
  risk,
}
const edit = {
  findingId: "finding-1",
  name: "edit-finding-1",
  argv: [process.execPath, "-e", "require('node:fs').appendFileSync('target.txt', 'after\\n')"],
}
const check = { name: "behavior-check", argv: [process.execPath, "-e", ""] }

function source(overrides = {}) {
  return {
    schemaVersion: 1,
    kind: "code-maintenance-findings",
    mode: "refactor",
    findings: [baseFinding],
    executionCommands: [edit],
    commands: [check],
    ...overrides,
  }
}

function planFor(root, value = source()) {
  const findingsPath = path.join(root, "findings.json")
  const planPath = path.join(root, "plan.json")
  fs.writeFileSync(findingsPath, JSON.stringify(value))
  const plan = buildPlan(value, { findingsPath, projectRoot: root })
  fs.writeFileSync(planPath, JSON.stringify(plan))
  return { findingsPath, planPath, plan }
}

function destinations(root, name = "attempt") {
  return {
    verificationPath: path.join(root, `${name}-verification.json`),
    outputPath: path.join(root, `${name}-result.json`),
  }
}

test(
  "trusted run-and-record rebuilds plan specs and is distinct from offline intake",
  posixExecution,
  async (t) => {
    const root = project(t)
    const { planPath } = planFor(root)
    const outcome = await maintenance.runAndRecord({ planPath, ...destinations(root), echo: false })
    assert.equal(outcome.result.status, "verified")
    assert.equal(outcome.result.trust.execution, "same-operation")
    assert.deepEqual(
      outcome.report.executionCommands.map((command) => command.argv),
      [edit.argv]
    )
    assert.deepEqual(
      outcome.report.commands.map((command) => command.argv),
      [check.argv]
    )
    assert.ok(Array.isArray(outcome.result.finalArtifacts))
    assert.equal(typeof outcome.result.finalArtifactsSha256, "string")

    const offline = recordResult({
      planPath,
      verificationPath: outcome.reportPath,
      outputPath: path.join(root, "offline.json"),
      executedFindingIds: ["finding-1"],
    })
    assert.equal(offline.result.status, "self-reported")
    assert.notEqual(offline.exitCode, 0)
    assert.equal(offline.result.verified, false)
  }
)

test("an unreadable plan still leaves rejected run-and-record evidence", async (t) => {
  const root = project(t)
  const planPath = path.join(root, "plan.json")
  fs.writeFileSync(planPath, "not-json")
  const outcome = await maintenance.runAndRecord({ planPath, ...destinations(root), echo: false })
  assert.equal(outcome.result.status, "rejected")
  assert.notEqual(outcome.exitCode, 0)
  assert.equal(outcome.report.status, "failed")
  assert.equal(fs.existsSync(outcome.reportPath), true)
  assert.equal(fs.existsSync(outcome.outputPath), true)
  assert.equal(fs.readFileSync(path.join(root, "target.txt"), "utf8"), "before\n")
})

test("a missing initial plan still leaves a rejected result", async (t) => {
  const root = project(t)
  const outcome = await maintenance.runAndRecord({
    planPath: path.join(root, "missing-plan.json"),
    ...destinations(root),
    echo: false,
  })
  assert.equal(outcome.report.status, "failed")
  assert.equal(outcome.result.status, "rejected")
  assert.notEqual(outcome.exitCode, 0)
  assert.equal(fs.existsSync(outcome.outputPath), true)
  assert.match(outcome.result.safetyErrors.join("\n"), /plan|read/i)
})

test("a plan deleted during execution produces failed verification and rejected recording", async (t) => {
  const root = project(t)
  const deletePlan = {
    findingId: "finding-1",
    name: "edit-and-delete-plan",
    argv: [
      process.execPath,
      "-e",
      "const fs=require('node:fs'); fs.appendFileSync('target.txt','after'); fs.unlinkSync('plan.json')",
    ],
  }
  const { planPath } = planFor(root, source({ executionCommands: [deletePlan] }))
  const outcome = await maintenance.runAndRecord({ planPath, ...destinations(root), echo: false })
  assert.equal(outcome.report.status, "failed")
  assert.equal(outcome.result.status, "rejected")
  assert.notEqual(outcome.exitCode, 0)
  assert.equal(fs.existsSync(outcome.outputPath), true)
  assert.match(outcome.result.safetyErrors.join("\n"), /plan|read/i)
})

test("fabricated plan commands fail before any command runs", async (t) => {
  const root = project(t)
  const { planPath, plan } = planFor(root)
  plan.executionCommands[0].argv = [
    process.execPath,
    "-e",
    "require('node:fs').writeFileSync('fabricated', 'yes')",
  ]
  fs.writeFileSync(planPath, JSON.stringify(plan))
  const outcome = await maintenance.runAndRecord({ planPath, ...destinations(root), echo: false })
  assert.notEqual(outcome.exitCode, 0)
  assert.notEqual(outcome.result.status, "verified")
  assert.equal(fs.existsSync(path.join(root, "fabricated")), false)
  assert.match(outcome.result.safetyErrors.join("\n"), /executionCommands|rebuild|validated/i)
})

test("reordered plan checks fail closed instead of selecting a new order", async (t) => {
  const root = project(t)
  const second = { name: "second-check", argv: [process.execPath, "-e", ""] }
  const { planPath, plan } = planFor(root, source({ commands: [check, second] }))
  plan.commands.reverse()
  fs.writeFileSync(planPath, JSON.stringify(plan))
  const outcome = await maintenance.runAndRecord({ planPath, ...destinations(root), echo: false })
  assert.notEqual(outcome.exitCode, 0)
  assert.match(outcome.result.safetyErrors.join("\n"), /commands|order|rebuild/i)
  assert.equal(
    outcome.report.commands.every((command) => command.status === "not-run"),
    true
  )
})

test(
  "report assessment requires exact order and unique predetermined logs",
  posixExecution,
  async (t) => {
    const root = project(t)
    const second = {
      name: "second-check",
      argv: [process.execPath, "-e", "process.stdout.write('two')"],
    }
    const { planPath } = planFor(root, source({ commands: [check, second] }))
    const outcome = await maintenance.runAndRecord({ planPath, ...destinations(root), echo: false })
    const planBytes = fs.readFileSync(planPath)
    const planHash = requireHash(planBytes)
    const reordered = structuredClone(outcome.report)
    reordered.commands.reverse()
    assert.match(
      assessVerificationReport(reordered, planHash, {
        planPath,
        verificationPath: outcome.reportPath,
        projectRoot: root,
        expectedPlan: outcome.plan,
      }).join("\n"),
      /order|exact|plan/i
    )

    const shared = structuredClone(outcome.report)
    shared.commands[1].logs = shared.commands[0].logs
    assert.match(
      assessVerificationReport(shared, planHash, {
        planPath,
        verificationPath: outcome.reportPath,
        projectRoot: root,
        expectedPlan: outcome.plan,
      }).join("\n"),
      /unique|shared|predetermined|destination/i
    )
  }
)

function requireHash(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

test(
  "a hand-written successful report remains self-reported, never verified",
  posixExecution,
  async (t) => {
    const root = project(t)
    const { planPath } = planFor(root)
    const trusted = await maintenance.runAndRecord({ planPath, ...destinations(root), echo: false })
    const handwritten = structuredClone(trusted.report)
    handwritten.status = "passed"
    handwritten.ok = true
    handwritten.exitCode = 0
    const verificationPath = path.join(root, "handwritten.json")
    for (const field of ["collectorCommands", "executionCommands", "commands"]) {
      for (const command of handwritten[field]) {
        if (!command.logs) continue
        command.logs.stdout = command.logs.stdout.replace(
          `${path.basename(trusted.reportPath)}.logs`,
          "handwritten.json.logs"
        )
        command.logs.stderr = command.logs.stderr.replace(
          `${path.basename(trusted.reportPath)}.logs`,
          "handwritten.json.logs"
        )
      }
    }
    fs.cpSync(`${trusted.reportPath}.logs`, `${verificationPath}.logs`, { recursive: true })
    fs.writeFileSync(verificationPath, JSON.stringify(handwritten))
    const outcome = recordResult({
      planPath,
      verificationPath,
      outputPath: path.join(root, "handwritten-result.json"),
      executedFindingIds: ["finding-1"],
    })
    assert.equal(
      outcome.result.status,
      "self-reported",
      [...outcome.result.safetyErrors, ...outcome.result.verificationErrors].join("\n")
    )
    assert.notEqual(outcome.exitCode, 0)
    assert.equal(outcome.result.trust.execution, "offline-intake")
  }
)

test(
  "an explicitly planned no-op can verify only through the same operation",
  posixExecution,
  async (t) => {
    const root = project(t)
    const { planPath } = planFor(root, source({ executionCommands: [], noOp: true }))
    const outcome = await maintenance.runAndRecord({ planPath, ...destinations(root), echo: false })
    const diagnostics = JSON.stringify(
      {
        safetyErrors: outcome.result.safetyErrors,
        verificationErrors: outcome.result.verificationErrors,
        changedArtifacts: outcome.report.changedArtifacts,
        verificationChangedArtifacts: outcome.report.verificationChangedArtifacts,
        expectedFinalArtifacts: outcome.report.verificationArtifacts.after,
        actualFinalArtifacts: outcome.result.finalArtifacts,
      },
      null,
      2
    )
    assert.equal(outcome.result.status, "verified", diagnostics)
    assert.equal(outcome.result.noOp, true)
    assert.deepEqual(outcome.result.executedFindingIds, [])
  }
)

test(
  "the trusted CLI rejects artifact reduction and executes the retained plan",
  posixExecution,
  async (t) => {
    const root = project(t)
    const { planPath } = planFor(root)
    const reduced = destinations(root, "reduced")
    const rejected = spawnSync(
      process.execPath,
      [
        maintenanceRunner,
        "run-and-record",
        planPath,
        reduced.verificationPath,
        reduced.outputPath,
        "--artifact",
        "target.txt",
      ],
      { encoding: "utf8", shell: false }
    )
    assert.notEqual(rejected.status, 0)
    assert.equal(fs.readFileSync(path.join(root, "target.txt"), "utf8"), "before\n")
    assert.equal(fs.existsSync(reduced.verificationPath), false)

    const accepted = destinations(root, "accepted")
    const child = spawnSync(
      process.execPath,
      [
        maintenanceRunner,
        "run-and-record",
        planPath,
        accepted.verificationPath,
        accepted.outputPath,
      ],
      { encoding: "utf8", shell: false }
    )
    assert.equal(child.status, 0, child.stderr)
    assert.equal(JSON.parse(fs.readFileSync(accepted.outputPath, "utf8")).status, "verified")
  }
)
