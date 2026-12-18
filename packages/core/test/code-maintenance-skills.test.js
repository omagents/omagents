import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const coreRoot = fileURLToPath(new URL("..", import.meta.url))
const skillNames = ["refactor", "remove-ai-slops", "remove-deadcode", "tech-debt-audit"]
const documents = Object.fromEntries(
  skillNames.map((name) => [
    name,
    fs.readFileSync(path.join(coreRoot, "skills", name, "SKILL.md"), "utf8"),
  ])
)

test("maintenance skills remove failure masking and obsolete metrics", () => {
  for (const [name, content] of Object.entries(documents)) {
    assert.ok(!content.includes("||" + " true"), name)
    assert.ok(!content.includes("2>/dev/null"), name)
    assert.ok(!content.includes("duplicate pattern"), name)
    assert.ok(!content.includes("Commit after each"), name)
    assert.ok(!content.includes("Source files without test files"), name)
    assert.ok(!content.includes("# Refactor (Loop Engine)"), name)
    assert.ok(content.includes("plan.campaign.required"), `${name} gates durable state`)
    assert.ok(content.includes("code_maintenance_runner.js"), `${name} uses typed planning`)
  }
})

test("mode entries retain their distinct safety contracts", () => {
  assert.match(
    documents.refactor,
    /observable behavior, public contracts, and side effects stay unchanged/
  )
  assert.match(documents.refactor, /Do not commit automatically/)
  assert.match(documents["remove-ai-slops"], /deterministic-autofix/)
  assert.match(documents["remove-ai-slops"], /model-proposed/)
  assert.match(documents["remove-ai-slops"], /manual-only/)
  assert.match(documents["remove-ai-slops"], /Authorship.*never sufficient evidence/)
  for (const evidence of [
    "static-reachability",
    "dynamic-reachability",
    "public-api",
    "entry-point",
  ]) {
    assert.ok(documents["remove-deadcode"].includes(evidence), evidence)
  }
  assert.match(documents["remove-deadcode"], /once per coherent batch/)
  assert.match(documents["tech-debt-audit"], /Assess without fixing/)
  assert.match(documents["tech-debt-audit"], /report-only/)
  assert.match(documents["tech-debt-audit"], /coverage-not-measured/)
  assert.match(documents["tech-debt-audit"], /never zero findings or silent success/)
  assert.ok(
    documents["tech-debt-audit"].indexOf("Execute collectors") <
      documents["tech-debt-audit"].indexOf("Produce typed findings"),
    "collector evidence exists before findings are typed"
  )
  for (const name of ["refactor", "remove-ai-slops", "remove-deadcode"]) {
    assert.ok(documents[name].includes("run-and-record"), `${name} uses the trusted operation`)
    assert.ok(documents[name].includes("executionCommands"), `${name} retains exact execution argv`)
    assert.ok(
      !documents[name].includes("--execute <finding-id>"),
      `${name} has no command override`
    )
    assert.match(documents[name], /no-clobber|new destination per attempt/i)
  }
  for (const [name, content] of Object.entries(documents)) {
    assert.match(content, /self-reported/)
    assert.match(content, /observed artifacts only/i)
    assert.ok(!content.toLowerCase().includes("immutable"), `${name} uses no-clobber wording`)
  }
})

test("shared runners use no shell fallback, automatic commits, or unconditional loop initialization", () => {
  const verification = fs.readFileSync(
    path.join(coreRoot, "skills", "_shared", "scripts", "verification-runner.js"),
    "utf8"
  )
  const maintenance = fs.readFileSync(
    path.join(coreRoot, "skills", "_shared", "scripts", "code_maintenance_runner.js"),
    "utf8"
  )
  assert.match(verification, /shell: false/)
  assert.ok(!verification.includes("shell: true"))
  assert.ok(!verification.includes("||" + " true"))
  assert.ok(!verification.toLowerCase().includes("immutable"))
  assert.ok(!maintenance.toLowerCase().includes("immutable"))
  assert.ok(!maintenance.includes("loop_engine.py"))
  assert.ok(!maintenance.includes("git commit"))
  assert.match(maintenance, /state: "not-initialized"/)
})
