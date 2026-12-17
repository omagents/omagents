import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"

const ROOT = path.resolve(import.meta.dirname, "..")
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"))

test("Pi package declares one extension, one CLI, and an exact Core dependency", () => {
  assert.equal(pkg.name, "@omagents/omagents-pi")
  assert.equal(pkg.type, "module")
  assert.equal(pkg.main, "src/extension.js")
  assert.deepEqual(pkg.pi.extensions, ["./src/extension.js"])
  assert.deepEqual(pkg.bin, { "omagents-pi": "bin/install.js" })
  assert.ok(
    pkg.keywords.includes("pi-package"),
    "Pi gallery discovery needs the pi-package keyword"
  )
  assert.equal(pkg.dependencies["@omagents/core"], pkg.version)
  assert.equal(pkg.dependencies["@earendil-works/pi-coding-agent"], undefined)
  assert.equal(pkg.peerDependencies["@earendil-works/pi-coding-agent"], "*")
  assert.equal(pkg.peerDependencies.typebox, "*")
  assert.equal(pkg.engines.pi, ">=1.10.0 <2")
  assert.deepEqual(pkg.files, ["bin/", "src/", "README.md"])
  assert.equal(pkg.scripts.test, "node --test test/*.test.js")
})

test("the published package never ships tests or generated caches", () => {
  assert.ok(!pkg.files.includes("test/"))
  assert.ok(!pkg.files.includes("AGENTS.md"))
  for (const entry of pkg.files) {
    assert.ok(!entry.includes("dist"), `unexpected build output in files: ${entry}`)
  }
})
