import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"

const ROOT = path.resolve(import.meta.dirname, "..")
const REPOSITORY_ROOT = path.resolve(ROOT, "..", "..")
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"))
const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8")

test("Codex package declares installer, doctor, and an exact Core dependency", () => {
  assert.equal(pkg.name, "@omagents/omagents-codex")
  assert.equal(pkg.type, "module")
  assert.equal(pkg.main, "src/setup.js")
  assert.deepEqual(pkg.bin, {
    "omagents-codex": "bin/install.js",
    "omagents-codex-doctor": "bin/doctor.js",
  })
  assert.equal(pkg.homepage, "https://github.com/omagents/omagents/tree/main/packages/codex#readme")
  assert.equal(pkg.repository.directory, "packages/codex")
  assert.match(pkg.description, /^Codex plugin with 31 skills/)
  for (const keyword of ["codex", "codex-plugin", "subagents", "agent-skills", "mcp"]) {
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
  assert.match(readme, /^# @omagents\/omagents-codex\n/)
  assert.match(readme, /npx @omagents\/omagents-codex/)
  for (const asset of [
    "docs/assets/codex/codex-package-cover.png",
    "docs/assets/codex/codex-demo-poster.png",
    "docs/assets/codex/codex-demo.mp4",
    "docs/assets/codex/codex-demo.gif",
  ]) {
    assert.ok(readme.includes(asset), `README does not reference ${asset}`)
    assert.ok(
      fs.existsSync(path.join(REPOSITORY_ROOT, asset)),
      `README references a missing asset: ${asset}`
    )
  }
  assert.match(readme, /real Codex 0\.178\.0 TUI/)
  assert.match(readme, /tmux/)
  assert.match(readme, /skills\.max_context_tokens/)
})
