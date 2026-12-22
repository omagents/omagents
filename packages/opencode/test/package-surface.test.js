import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"

const ROOT = path.resolve(import.meta.dirname, "..")
const REPOSITORY_ROOT = path.resolve(ROOT, "..", "..")
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"))
const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8")

test("OpenCode package declares plugin, installer, doctor, and an exact Core dependency", () => {
  assert.equal(pkg.name, "@omagents/omagents")
  assert.equal(pkg.type, "module")
  assert.equal(pkg.main, "src/index.js")
  assert.deepEqual(pkg.bin, {
    omagents: "bin/install.js",
    "omagents-doctor": "bin/doctor.js",
  })
  assert.equal(
    pkg.homepage,
    "https://github.com/omagents/omagents/tree/main/packages/opencode#readme"
  )
  assert.equal(pkg.repository.directory, "packages/opencode")
  assert.match(pkg.description, /^Background OpenCode subagents with a durable Job Board/)
  for (const keyword of ["opencode", "opencode-plugin", "subagents", "job-board", "agent-skills"]) {
    assert.ok(pkg.keywords.includes(keyword), `missing discovery keyword: ${keyword}`)
  }
  assert.equal(pkg.dependencies["@omagents/core"], pkg.version)
  assert.deepEqual(pkg.files, ["bin/", "src/", "README.md"])
  assert.equal(pkg.scripts.test, "node ../../scripts/run-tests-per-file.js test/*.test.js")
})

test("the published package never ships tests or the package guide", () => {
  assert.ok(!pkg.files.includes("test/"))
  assert.ok(!pkg.files.includes("AGENTS.md"))
})

test("the README first screen points at assets that exist in the repository", () => {
  assert.match(readme, /^# @omagents\/omagents\n/)
  assert.match(readme, /npx @omagents\/omagents/)
  for (const asset of [
    "docs/assets/opencode/opencode-package-cover.png",
    "docs/assets/opencode/opencode-demo-poster.png",
    "docs/assets/opencode/opencode-demo.mp4",
    "docs/assets/opencode/opencode-demo.gif",
  ]) {
    assert.ok(readme.includes(asset), `README does not reference ${asset}`)
    assert.ok(
      fs.existsSync(path.join(REPOSITORY_ROOT, asset)),
      `README references a missing asset: ${asset}`
    )
  }
  assert.match(readme, /real OpenCode 2\.5\.1 TUI/)
  assert.match(readme, /tmux/)
})
