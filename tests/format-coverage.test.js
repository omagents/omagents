import { test } from "node:test"
import assert from "node:assert"
import fs from "node:fs"
import path from "node:path"
import * as prettier from "prettier"

import {
  authoredConfigFiles,
  authoredSourceFiles,
  CHECK_COVERED,
  CHECK_PATTERNS,
  declaredWorkspaceSourceRoots,
  missingFromGate,
  ROOT,
  WRITE_PATTERNS,
} from "./architecture-governance-helpers.js"

function describeMissing(missing, suffix) {
  return [
    `${missing.length} authored file(s) are outside the root format:check globs.`,
    "Add the missing globs to both the root format and format:check scripts:",
    ...missing.map((file) => `  - ${file}`),
  ].join(`\n${suffix ? `${suffix}\n` : ""}`)
}

test("the root format and format:check scripts target the same authored files", () => {
  assert.deepEqual(
    WRITE_PATTERNS,
    CHECK_PATTERNS,
    "format and format:check must stay aligned so --write and the gate cannot drift"
  )
})

test("every workspace authored source root is covered by the root format gate", () => {
  const missing = missingFromGate(authoredSourceFiles())
  assert.deepEqual(missing, [], describeMissing(missing))
})

test("every gated workspace configuration file is covered by the root format gate", () => {
  const missing = missingFromGate(authoredConfigFiles())
  assert.deepEqual(missing, [], describeMissing(missing))
})

test("generated DSH build output stays outside the root format gate", () => {
  const generated = path.posix.join("packages", "dsh", "dist")
  for (const pattern of CHECK_PATTERNS) {
    assert.ok(
      !pattern.includes(`${generated}/`) && !pattern.includes(`${generated}/**`),
      `format:check must not target generated build output: ${pattern}`
    )
  }
  const matched = [...CHECK_COVERED].filter((file) => file.startsWith(`${generated}/`))
  assert.deepEqual(matched, [], "generated DSH build output must never be formatted by the gate")
  assert.ok(
    fs.existsSync(path.join(ROOT, generated)),
    "expected generated DSH build output to exist in this checkout for the exclusion check"
  )
})

test("prettier does not ignore any authored source or gated configuration file", async () => {
  const files = [...authoredSourceFiles(), ...authoredConfigFiles()]
  const ignored = []
  for (const file of files) {
    const info = await prettier.getFileInfo(file, {
      ignorePath: path.join(ROOT, ".prettierignore"),
    })
    if (info.ignored) ignored.push(file)
  }
  assert.deepEqual(
    ignored,
    [],
    [
      `${ignored.length} authored file(s) are matched by the globs but ignored by .prettierignore.`,
      ...ignored.map((file) => `  - ${file}`),
    ].join("\n")
  )
})

test("every workspace package declares its authored source roots", () => {
  const workspaces = fs
    .readdirSync(path.join(ROOT, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => fs.existsSync(path.join(ROOT, "packages", entry.name, "package.json")))
    .map((entry) => entry.name)
    .sort()
  assert.deepEqual(
    workspaces,
    declaredWorkspaceSourceRoots().sort(),
    "declare authored source roots for every workspace package so a new host cannot escape the format gate"
  )
})
