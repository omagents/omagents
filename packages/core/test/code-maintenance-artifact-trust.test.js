import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import * as maintenance from "../skills/_shared/scripts/code_maintenance_runner.js"
import { snapshotArtifacts } from "../skills/_shared/scripts/verification-runner.js"

const { buildPlan } = maintenance
const posixExecution = { skip: process.platform === "win32" }
const risk = {
  level: "low",
  behavior: "preserved",
  publicApi: "no",
  dynamicReferences: "no",
  entryPoint: "no",
  externalWrite: "no",
}
const finding = {
  id: "finding-1",
  type: "mechanical-cleanup",
  path: "target.txt",
  summary: "Narrow edit",
  evidence: [{ type: "static-analysis", detail: "Exact syntax checked", supportsFinding: true }],
  action: { type: "edit", description: "Edit only the target" },
  changeClass: "deterministic-autofix",
  risk,
}
const check = { name: "check", argv: [process.execPath, "-e", ""] }

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-artifact-trust-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, "target.txt"), "before\n")
  return root
}

function execution(code) {
  return { findingId: "finding-1", name: "mutation", argv: [process.execPath, "-e", code] }
}

function makePlan(root, mutation, overrides = {}) {
  const document = {
    schemaVersion: 1,
    kind: "code-maintenance-findings",
    mode: "refactor",
    findings: [finding],
    executionCommands: [execution(mutation)],
    commands: [check],
    ...overrides,
  }
  const findingsPath = path.join(root, "findings.json")
  const planPath = path.join(root, "plan.json")
  fs.writeFileSync(findingsPath, JSON.stringify(document))
  const plan = buildPlan(document, { findingsPath, projectRoot: root })
  fs.writeFileSync(planPath, JSON.stringify(plan))
  return planPath
}

async function run(root, planPath) {
  return maintenance.runAndRecord({
    planPath,
    verificationPath: path.join(root, "verification.json"),
    outputPath: path.join(root, "result.json"),
    artifacts: ["target.txt"],
    echo: false,
  })
}

test("snapshots omit directory link counts but retain file hardlink identities", async (t) => {
  const root = project(t)
  const snapshot = snapshotArtifacts({ cwd: root })
  assert.equal(snapshot.find((entry) => entry.path === ".").nlink, undefined)
  assert.equal(typeof snapshot.find((entry) => entry.path === "target.txt").nlink, "number")
})

test("skipped directory creation and removal stay visible without traversing contents", async (t) => {
  for (const directory of ["node_modules", ".git"]) {
    for (const operation of ["create", "remove"]) {
      const root = project(t)
      const nested = path.join(root, directory, "ignored.txt")
      if (operation === "remove") {
        fs.mkdirSync(path.dirname(nested), { recursive: true })
        fs.writeFileSync(nested, "ignored\n")
      }
      const mutation =
        operation === "create"
          ? `require('node:fs').mkdirSync(${JSON.stringify(directory)}); require('node:fs').writeFileSync(${JSON.stringify(path.join(directory, "ignored.txt"))}, 'ignored')`
          : `require('node:fs').rmSync(${JSON.stringify(directory)}, { recursive: true })`
      const planPath = makePlan(
        root,
        `require('node:fs').appendFileSync('target.txt','after'); ${mutation}`
      )
      const outcome = await run(root, planPath)
      assert.equal(outcome.result.status, "rejected", `${directory} ${operation}`)
      assert.match(
        outcome.result.safetyErrors.join("\n"),
        new RegExp(directory.replace(".", "\\.")),
        `${directory} ${operation}`
      )
      assert.equal(
        outcome.result.finalArtifacts.some((entry) => entry.path === `${directory}/ignored.txt`),
        false,
        `${directory} contents must stay untraversed`
      )
    }
  }
})

test("root-wide observation cannot be reduced and rejects an unreported sibling write", async (t) => {
  const root = project(t)
  const planPath = makePlan(
    root,
    "const fs=require('node:fs'); fs.appendFileSync('target.txt','after'); fs.writeFileSync('sibling.txt','unexpected')"
  )
  const outcome = await run(root, planPath)
  assert.equal(outcome.result.status, "rejected")
  assert.match(outcome.result.safetyErrors.join("\n"), /sibling\.txt|outside.*scope|unexpected/i)
})

test("out-of-scope metadata mutations are unexpected root changes", posixExecution, async (t) => {
  const root = project(t)
  fs.writeFileSync(path.join(root, "sibling.txt"), "stable\n")
  fs.chmodSync(path.join(root, "sibling.txt"), 0o644)
  const planPath = makePlan(
    root,
    "const fs=require('node:fs'); fs.appendFileSync('target.txt','after'); fs.chmodSync('sibling.txt',0o600)"
  )
  const outcome = await run(root, planPath)
  assert.equal(outcome.result.status, "rejected")
  assert.match(outcome.result.safetyErrors.join("\n"), /sibling\.txt|outside.*scope|unexpected/i)
})

test("only predetermined evidence files are ignored, not extra evidence-directory writes", async (t) => {
  const root = project(t)
  const planPath = makePlan(
    root,
    "const fs=require('node:fs'); fs.appendFileSync('target.txt','after'); fs.writeFileSync('verification.json.logs/extra','unexpected')"
  )
  const outcome = await run(root, planPath)
  assert.equal(outcome.result.status, "rejected")
  assert.match(outcome.result.safetyErrors.join("\n"), /extra|outside.*scope|unexpected/i)
})

test(
  "empty directories and special files cannot hide from root observation",
  posixExecution,
  async (t) => {
    for (const [name, mutation] of [
      ["empty-directory", "require('node:fs').mkdirSync('empty-directory')"],
      ["fifo", "require('node:child_process').execFileSync('mkfifo',['observed.fifo'])"],
    ]) {
      const root = project(t)
      const planPath = makePlan(
        root,
        `require('node:fs').appendFileSync('target.txt','after'); ${mutation}`
      )
      const outcome = await run(root, planPath)
      assert.equal(outcome.result.status, "rejected", name)
      assert.match(
        outcome.result.safetyErrors.join("\n"),
        /directory|socket|special|outside.*scope|unexpected/i,
        name
      )
    }
  }
)

test("a zero-byte or same-byte replacement cannot qualify as an executed finding", async (t) => {
  for (const [name, mutation] of [
    ["zero-byte", "require('node:fs').appendFileSync('target.txt','')"],
    [
      "same-byte",
      "const fs=require('node:fs'); const b=fs.readFileSync('target.txt'); fs.writeFileSync('temporary',b); fs.renameSync('temporary','target.txt')",
    ],
  ]) {
    const root = project(t)
    const planPath = makePlan(root, mutation)
    const outcome = await run(root, planPath)
    assert.notEqual(outcome.result.status, "verified", name)
    assert.match(
      outcome.result.safetyErrors.join("\n"),
      /no-op|substantive|changed artifacts|byte/i,
      name
    )
  }
})

test(
  "hardlink and symlink alias mutations outside the finding are rejected",
  posixExecution,
  async (t) => {
    for (const kind of ["hardlink", "symlink"]) {
      const root = project(t)
      const alias = path.join(root, "alias")
      if (kind === "hardlink") fs.linkSync(path.join(root, "target.txt"), alias)
      else fs.symlinkSync("target.txt", alias)
      const aliasMutation =
        kind === "hardlink"
          ? "fs.appendFileSync('alias','after')"
          : "fs.unlinkSync('alias'); fs.symlinkSync('other-target','alias'); fs.appendFileSync('target.txt','after')"
      const planPath = makePlan(root, `const fs=require('node:fs'); ${aliasMutation}`)
      const outcome = await run(root, planPath)
      assert.equal(outcome.result.status, "rejected", kind)
      assert.match(outcome.result.safetyErrors.join("\n"), /alias|outside.*scope|unexpected/i, kind)
    }
  }
)

test(
  "an external hardlink membership change fails even without an observed alias",
  posixExecution,
  async (t) => {
    const root = project(t)
    const outsideAlias = path.join(root, "..", `${path.basename(root)}-external-hardlink`)
    t.after(() => fs.rmSync(outsideAlias, { force: true }))
    const planPath = makePlan(
      root,
      `const fs=require('node:fs'); fs.linkSync('target.txt',${JSON.stringify(outsideAlias)}); fs.appendFileSync('target.txt','after')`
    )
    const outcome = await run(root, planPath)
    assert.equal(outcome.result.status, "rejected")
    assert.match(outcome.result.safetyErrors.join("\n"), /hardlink|link.count|membership|identity/i)
  }
)

test(
  "snapshots retain symlink targets and supported file identities",
  posixExecution,
  async (t) => {
    const root = project(t)
    fs.symlinkSync("target.txt", path.join(root, "link"))
    const planPath = makePlan(root, "require('node:fs').appendFileSync('target.txt','after')")
    const outcome = await run(root, planPath)
    assert.equal(outcome.result.status, "verified")
    const target = outcome.result.finalArtifacts.find((entry) => entry.path === "target.txt")
    const link = outcome.result.finalArtifacts.find((entry) => entry.path === "link")
    assert.equal(link.target, "target.txt")
    assert.equal(link.type, "symlink")
    if (process.platform !== "win32") {
      assert.ok(target.ino)
      assert.ok(target.dev)
      assert.ok(target.nlink >= 1)
    }
  }
)

test("a broken external symlink target is not treated as approved", posixExecution, async (t) => {
  const root = project(t)
  fs.symlinkSync("target.txt", path.join(root, "link"))
  const planPath = makePlan(
    root,
    "const fs=require('node:fs'); fs.appendFileSync('target.txt','after'); fs.unlinkSync('link'); fs.symlinkSync('../outside-missing-target','link')",
    { findings: [{ ...finding, path: "." }] }
  )
  const outcome = await run(root, planPath)
  assert.equal(outcome.result.status, "rejected")
  assert.match(
    outcome.result.safetyErrors.join("\n"),
    /containment|resolve|external|symlink|target/i
  )
})

test(
  "evidence destinations cannot escape through an in-project symlink",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const root = project(t)
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-evidence-outside-"))
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }))
    fs.symlinkSync(outside, path.join(root, "evidence-link"), "dir")
    const planPath = makePlan(root, "require('node:fs').appendFileSync('target.txt','after')")
    await assert.rejects(
      maintenance.runAndRecord({
        planPath,
        verificationPath: path.join(root, "evidence-link", "verification.json"),
        outputPath: path.join(root, "evidence-link", "result.json"),
        echo: false,
      }),
      /outside|contain|evidence|symlink/i
    )
    assert.equal(fs.existsSync(path.join(outside, "verification.json")), false)
    assert.equal(fs.existsSync(path.join(outside, "result.json")), false)
    assert.equal(fs.readFileSync(path.join(root, "target.txt"), "utf8"), "before\n")
  }
)

test("ordinary actions with external-write risk cannot execute after approval", async (t) => {
  for (const actionType of ["edit", "remove-code"]) {
    const root = project(t)
    const outside = path.join(root, "..", `${path.basename(root)}-${actionType}-outside`)
    t.after(() => fs.rmSync(outside, { force: true }))
    const risky = {
      ...finding,
      action: { type: actionType, description: "Local action with an external side effect" },
      risk: { ...risk, externalWrite: "yes" },
    }
    const mutation = execution(
      `const fs=require('node:fs'); fs.appendFileSync('target.txt','after'); fs.writeFileSync(${JSON.stringify(outside)},'outside')`
    )
    const document = {
      schemaVersion: 1,
      kind: "code-maintenance-findings",
      mode: "refactor",
      findings: [risky],
      executionCommands: [mutation],
      commands: [check],
    }
    const findingsPath = path.join(root, "findings.json")
    const planPath = path.join(root, "plan.json")
    fs.writeFileSync(findingsPath, JSON.stringify(document))
    const plan = buildPlan(document, {
      findingsPath,
      projectRoot: root,
      approvedIds: ["finding-1"],
    })
    fs.writeFileSync(planPath, JSON.stringify(plan))
    const outcome = await run(root, planPath)
    assert.equal(plan.entries[0].execution, "manual-only", actionType)
    assert.notEqual(outcome.result.status, "verified", actionType)
    assert.equal(fs.existsSync(outside), false, actionType)
    assert.equal(fs.readFileSync(path.join(root, "target.txt"), "utf8"), "before\n", actionType)
  }
})

test("approved external writes stay manual-only and cannot enter project verification", async (t) => {
  const root = project(t)
  const outside = path.join(root, "..", `${path.basename(root)}-outside.txt`)
  t.after(() => fs.rmSync(outside, { force: true }))
  const external = {
    ...finding,
    path: outside,
    action: { type: "external-write", description: "Approved external write" },
    risk: { ...risk, externalWrite: "yes" },
  }
  const mutation = execution(
    `require('node:fs').writeFileSync(${JSON.stringify(outside)},'outside')`
  )
  const document = {
    schemaVersion: 1,
    kind: "code-maintenance-findings",
    mode: "refactor",
    findings: [external],
    executionCommands: [mutation],
    commands: [check],
  }
  const findingsPath = path.join(root, "findings.json")
  const planPath = path.join(root, "plan.json")
  fs.writeFileSync(findingsPath, JSON.stringify(document))
  const plan = buildPlan(document, { findingsPath, projectRoot: root, approvedIds: ["finding-1"] })
  assert.equal(plan.entries[0].execution, "manual-only")
  assert.equal(plan.entries[0].externalEvidenceRequired, true)
  fs.writeFileSync(planPath, JSON.stringify(plan))
  const outcome = await run(root, planPath)
  assert.notEqual(outcome.result.status, "verified")
  assert.equal(fs.existsSync(outside), false)
  assert.ok(outcome.result.externalManualOnlyFindingIds.includes("finding-1"))
})
