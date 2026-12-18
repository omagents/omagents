import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"

import * as maintenance from "../skills/_shared/scripts/code_maintenance_runner.js"

const { buildPlan } = maintenance
const posixExecution = { skip: process.platform === "win32" }
const hash = (value) => createHash("sha256").update(value).digest("hex")

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-collector-trust-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function collector(root, overrides = {}) {
  fs.writeFileSync(path.join(root, "source.stdout.log"), "source evidence\n")
  fs.writeFileSync(path.join(root, "source.stderr.log"), "")
  return {
    id: "source",
    required: true,
    status: "completed",
    argv: [process.execPath, "-e", "process.stdout.write('source evidence\\n')"],
    logs: {
      stdout: "source.stdout.log",
      stderr: "source.stderr.log",
      stdoutSha256: hash("source evidence\n"),
      stderrSha256: hash(""),
    },
    ...overrides,
  }
}

function makePlan(root, collectorValue) {
  const document = {
    schemaVersion: 1,
    kind: "code-maintenance-findings",
    mode: "tech-debt-audit",
    collectors: [collectorValue],
    executionCommands: [],
    commands: [[process.execPath, "-e", ""]],
    findings: [
      {
        id: "debt-1",
        type: "complexity",
        path: "target.txt",
        summary: "Observed debt",
        evidence: [
          { type: "collector:source", detail: "Exact retained output", supportsFinding: true },
        ],
        action: { type: "review", description: "Review only" },
        changeClass: "manual-only",
        risk: {
          level: "low",
          behavior: "preserved",
          publicApi: "no",
          dynamicReferences: "no",
          entryPoint: "no",
          externalWrite: "no",
        },
      },
    ],
  }
  const findingsPath = path.join(root, "findings.json")
  const planPath = path.join(root, "plan.json")
  fs.writeFileSync(findingsPath, JSON.stringify(document))
  const plan = buildPlan(document, { findingsPath, projectRoot: root })
  fs.writeFileSync(planPath, JSON.stringify(plan))
  return { plan, planPath }
}

async function run(root, planPath) {
  return maintenance.runAndRecord({
    planPath,
    verificationPath: path.join(root, "verification.json"),
    outputPath: path.join(root, "result.json"),
    echo: false,
  })
}

test(
  "all required collectors need exact same-operation argv and matching log hashes",
  posixExecution,
  async (t) => {
    const root = project(t)
    const { plan, planPath } = makePlan(root, collector(root))
    assert.equal(plan.collectors[0].id, "source")
    assert.deepEqual(plan.collectors[0].argv, collector(root).argv)
    assert.equal(plan.collectors[0].logs.stdoutSha256, hash("source evidence\n"))
    const outcome = await run(root, planPath)
    assert.equal(outcome.result.status, "verified")
    assert.equal(outcome.report.collectorCommands[0].collectorId, "source")
    assert.equal(outcome.result.collectorEvidence[0].status, "completed")
  }
)

test("failed collector execution makes the audit partial and non-successful", async (t) => {
  const root = project(t)
  const value = collector(root, {
    argv: [process.execPath, "-e", "process.exit(7)"],
    logs: {
      stdout: "source.stdout.log",
      stderr: "source.stderr.log",
      stdoutSha256: hash(""),
      stderrSha256: hash(""),
    },
  })
  fs.writeFileSync(path.join(root, "source.stdout.log"), "")
  const { planPath } = makePlan(root, value)
  const outcome = await run(root, planPath)
  assert.equal(outcome.result.status, "partial")
  assert.notEqual(outcome.exitCode, 0)
  assert.equal(outcome.result.verified, false)
})

test("a swapped required collector command fails before execution", async (t) => {
  const root = project(t)
  const { plan, planPath } = makePlan(root, collector(root))
  plan.collectors[0].argv = [
    process.execPath,
    "-e",
    "require('node:fs').writeFileSync('swapped','yes')",
  ]
  fs.writeFileSync(planPath, JSON.stringify(plan))
  const outcome = await run(root, planPath)
  assert.notEqual(outcome.result.status, "verified")
  assert.equal(fs.existsSync(path.join(root, "swapped")), false)
  assert.match(outcome.result.safetyErrors.join("\n"), /collector|rebuild|plan/i)
})

test("completed collector declarations without retained log hashes are invalid", (t) => {
  const root = project(t)
  const value = collector(root)
  delete value.logs
  assert.throws(() => makePlan(root, value), /collector.*log|logs.*collector/i)
})
