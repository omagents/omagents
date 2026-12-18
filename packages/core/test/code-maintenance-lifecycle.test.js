import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import {
  buildPlan,
  inspectFindingsDocument,
  recordResult,
  validateFindingsDocument,
} from "../skills/_shared/scripts/code_maintenance_runner.js"
import { runVerification } from "../skills/_shared/scripts/verification-runner.js"

const maintenanceRunner = fileURLToPath(
  new URL("../skills/_shared/scripts/code_maintenance_runner.js", import.meta.url)
)
const posixExecution = { skip: process.platform === "win32" }

function makeProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-maintenance-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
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

function document(mode = "refactor", findings = [finding()], extra = {}) {
  return {
    schemaVersion: 1,
    kind: "code-maintenance-findings",
    mode,
    findings,
    ...extra,
  }
}

function deadcodeFinding(overrides = {}) {
  return finding({
    id: "dead-1",
    type: "unreferenced-function",
    action: { type: "remove-code", description: "Remove the private unreferenced function" },
    changeClass: "model-proposed",
    evidence: ["static-reachability", "dynamic-reachability", "public-api", "entry-point"].map(
      (type) => ({ type, detail: `Checked ${type}`, supportsFinding: true })
    ),
    ...overrides,
  })
}

test("findings schema accepts typed evidence and rejects invalid or authorship-only candidates", () => {
  assert.equal(validateFindingsDocument(document()).mode, "refactor")
  assert.match(
    inspectFindingsDocument(document("refactor", [finding(), finding()])).join("\n"),
    /must be unique/
  )
  assert.match(
    inspectFindingsDocument(
      document("remove-ai-slops", [
        finding({
          evidence: [
            { type: "ai-generated", detail: "The code looks generated", supportsFinding: true },
          ],
        }),
      ])
    ).join("\n"),
    /only on AI authorship/
  )
  const incompleteDeadcode = deadcodeFinding()
  incompleteDeadcode.evidence = incompleteDeadcode.evidence.filter(
    (item) => item.type !== "dynamic-reachability"
  )
  assert.match(
    inspectFindingsDocument(document("remove-deadcode", [incompleteDeadcode])).join("\n"),
    /missing dynamic-reachability/
  )
  assert.ok(
    inspectFindingsDocument(document("refactor", [finding({ changeClass: "automatic" })])).length >
      0
  )
  assert.match(
    inspectFindingsDocument(document("tech-debt-audit", [finding()])).join("\n"),
    /requires a non-empty collectors array/
  )
  assert.match(
    inspectFindingsDocument(document("refactor", [finding({ path: 42 })])).join("\n"),
    /path must be a non-empty string/
  )
})

test("planning gates unsafe candidates and never makes approval automatic", () => {
  const safe = buildPlan(document())
  assert.equal(safe.entries[0].execution, "ready")
  assert.equal(safe.entries[0].autoExecutable, true)
  assert.equal(safe.findings.length, 1)
  assert.equal(safe.findings[0].evidence[0].type, "static-analysis")

  const model = buildPlan(document("refactor", [finding({ changeClass: "model-proposed" })]))
  assert.equal(model.entries[0].execution, "review-required")
  assert.equal(model.entries[0].autoExecutable, false)

  const external = finding({
    action: { type: "external-write", description: "Update a remote service" },
    risk: risk({ externalWrite: "yes" }),
  })
  const blocked = buildPlan(document("refactor", [external]))
  assert.equal(blocked.entries[0].execution, "approval-required")
  assert.equal(blocked.entries[0].autoExecutable, false)
  const approved = buildPlan(document("refactor", [external]), { approvedIds: ["finding-1"] })
  assert.equal(approved.entries[0].execution, "manual-only")
  assert.equal(approved.entries[0].externalEvidenceRequired, true)
  assert.equal(approved.entries[0].autoExecutable, false)

  const deletion = buildPlan(
    document("remove-deadcode", [
      deadcodeFinding({
        action: { type: "delete-file", description: "Delete the unreferenced file" },
        changeClass: "deterministic-autofix",
      }),
    ])
  )
  assert.equal(deletion.entries[0].execution, "approval-required")
  assert.equal(deletion.entries[0].autoExecutable, false)

  const behaviorRisk = buildPlan(
    document("remove-ai-slops", [finding({ risk: risk({ behavior: "unknown" }) })])
  )
  assert.equal(behaviorRisk.entries[0].execution, "manual-only")

  const dynamicRisk = buildPlan(
    document("remove-deadcode", [deadcodeFinding({ risk: risk({ dynamicReferences: "unknown" }) })])
  )
  assert.equal(dynamicRisk.entries[0].execution, "approval-required")
  assert.equal(dynamicRisk.entries[0].autoExecutable, false)
})

test("audit entries are report-only and refuted dead code is rejected", () => {
  const audit = buildPlan(
    document("tech-debt-audit", [finding()], {
      collectors: [
        {
          id: "source",
          status: "failed",
          argv: ["node", "collector.js"],
          detail: "Collector failed",
        },
      ],
    })
  )
  assert.equal(audit.entries[0].execution, "report-only")
  assert.equal(audit.entries[0].autoExecutable, false)

  const refuted = deadcodeFinding()
  refuted.evidence[0].supportsFinding = false
  const rejected = buildPlan(document("remove-deadcode", [refuted]))
  assert.equal(rejected.entries[0].execution, "rejected")
})

test("small planning creates no queue state and only large campaigns request durability", (t) => {
  const root = makeProject(t)
  const findingsPath = path.join(root, "findings.json")
  const planPath = path.join(root, "plan.json")
  fs.writeFileSync(findingsPath, JSON.stringify(document()))
  const child = spawnSync(process.execPath, [maintenanceRunner, "plan", findingsPath, planPath], {
    encoding: "utf8",
    shell: false,
  })
  assert.equal(child.status, 0, child.stderr)
  assert.equal(JSON.parse(fs.readFileSync(planPath, "utf8")).campaign.required, false)
  assert.equal(fs.existsSync(path.join(root, ".omagents")), false)
  assert.equal(fs.existsSync(path.join(root, ".omagents", "loops")), false)

  const many = Array.from({ length: 9 }, (_, index) =>
    finding({ id: `finding-${index + 1}`, path: `target-${index + 1}.txt` })
  )
  const large = buildPlan(document("refactor", many))
  assert.equal(large.campaign.required, true)
  assert.equal(large.campaign.state, "not-initialized")
  assert.equal(fs.existsSync(path.join(root, ".omagents", "loops")), false)
})

test(
  "result recording binds exact plans, preserves failed evidence, and rejects unsafe execution",
  posixExecution,
  async (t) => {
    const root = makeProject(t)
    const findingsPath = path.join(root, "findings.json")
    const planPath = path.join(root, "plan.json")
    fs.writeFileSync(findingsPath, JSON.stringify(document()))
    const plan = buildPlan(JSON.parse(fs.readFileSync(findingsPath, "utf8")), {
      findingsPath,
      projectRoot: root,
    })
    fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`)

    const passingReport = path.join(root, "passing.json")
    await runVerification({
      cwd: root,
      output: passingReport,
      planPath,
      executions: [
        {
          findingId: "finding-1",
          argv: [
            process.execPath,
            "-e",
            "require('node:fs').appendFileSync('target.txt', 'after\\n')",
          ],
        },
      ],
      commands: [[process.execPath, "-e", ""]],
      artifacts: ["target.txt"],
      echo: false,
    })
    const verified = recordResult({
      planPath,
      verificationPath: passingReport,
      outputPath: path.join(root, "verified-result.json"),
      executedFindingIds: ["finding-1"],
    })
    assert.notEqual(verified.exitCode, 0)
    assert.equal(verified.result.status, "self-reported")
    assert.equal(verified.result.verified, false)
    assert.equal(verified.result.changedArtifacts.length, 1)

    const failingReport = path.join(root, "failing.json")
    await runVerification({
      cwd: root,
      output: failingReport,
      planPath,
      executions: [
        {
          findingId: "finding-1",
          argv: [
            process.execPath,
            "-e",
            "require('node:fs').appendFileSync('target.txt', 'failed\\n')",
          ],
        },
      ],
      commands: [[process.execPath, "-e", "process.exit(6)"]],
      artifacts: ["target.txt"],
      echo: false,
    })
    const failedOutput = path.join(root, "failed-result.json")
    const failed = recordResult({
      planPath,
      verificationPath: failingReport,
      outputPath: failedOutput,
      executedFindingIds: ["finding-1"],
    })
    assert.equal(failed.exitCode, 6)
    assert.equal(failed.result.status, "failed")
    assert.equal(JSON.parse(fs.readFileSync(failedOutput, "utf8")).exitCode, 6)
    assert.equal(failed.result.commands[0].exitCode, 6)

    const fakeReport = JSON.parse(fs.readFileSync(passingReport, "utf8"))
    fakeReport.commands = []
    const fakeReportPath = path.join(root, "fake.json")
    fs.writeFileSync(fakeReportPath, JSON.stringify(fakeReport))
    const notVerified = recordResult({
      planPath,
      verificationPath: fakeReportPath,
      outputPath: path.join(root, "fake-result.json"),
      executedFindingIds: ["finding-1"],
    })
    assert.equal(notVerified.result.status, "failed")
    assert.match(notVerified.result.verificationErrors.join("\n"), /no executed checks/)

    fakeReport.commands = [null]
    fs.writeFileSync(fakeReportPath, JSON.stringify(fakeReport))
    const malformed = recordResult({
      planPath,
      verificationPath: fakeReportPath,
      outputPath: path.join(root, "malformed-result.json"),
      executedFindingIds: ["finding-1"],
    })
    assert.equal(malformed.result.status, "failed")
    assert.match(malformed.result.verificationErrors.join("\n"), /did not complete successfully/)

    const unsafeDocument = document("refactor", [finding({ risk: risk({ publicApi: "yes" }) })])
    fs.writeFileSync(findingsPath, JSON.stringify(unsafeDocument))
    const unsafePlan = buildPlan(unsafeDocument, { findingsPath, projectRoot: root })
    fs.writeFileSync(planPath, JSON.stringify(unsafePlan))
    const unsafeReport = path.join(root, "unsafe.json")
    await runVerification({
      cwd: root,
      output: unsafeReport,
      planPath,
      executions: [
        {
          findingId: "finding-1",
          argv: [
            process.execPath,
            "-e",
            "require('node:fs').appendFileSync('target.txt', 'unsafe\\n')",
          ],
        },
      ],
      commands: [[process.execPath, "-e", ""]],
      artifacts: ["target.txt"],
      echo: false,
    })
    const rejected = recordResult({
      planPath,
      verificationPath: unsafeReport,
      outputPath: path.join(root, "rejected-result.json"),
      executedFindingIds: ["finding-1"],
    })
    assert.equal(rejected.result.status, "rejected")
    assert.match(rejected.result.safetyErrors.join("\n"), /not eligible/)
  }
)
