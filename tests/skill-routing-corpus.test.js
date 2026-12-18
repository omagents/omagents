import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"

import { listSkillDefinitions } from "../packages/core/src/skills/catalog.js"

const ROOT = path.resolve(import.meta.dirname, "..")
const cases = JSON.parse(
  fs.readFileSync(path.join(ROOT, "evals", "skill-routing", "cases.json"), "utf8")
)
const available = new Set(listSkillDefinitions({ host: "opencode-v2" }).map((skill) => skill.id))
const selectionFields = ["required_now", "required_later", "forbidden", "sequence"]

function validateSelections(testCase) {
  for (const field of selectionFields) {
    const selected = testCase[field] ?? []
    assert.ok(Array.isArray(selected), `${testCase.id}: ${field} must be an array`)
    assert.equal(new Set(selected).size, selected.length, `${testCase.id}: ${field} has duplicates`)
    for (const id of selected) {
      assert.ok(available.has(id), `${testCase.id}: ${field} references unavailable skill ${id}`)
    }
  }

  const forbidden = new Set(testCase.forbidden ?? [])
  for (const field of ["required_now", "required_later", "sequence"]) {
    for (const id of testCase[field] ?? []) {
      assert.ok(!forbidden.has(id), `${testCase.id}: ${id} is both required and forbidden`)
    }
  }
}

test("skill-routing corpus is versioned by concrete cases with valid live skill IDs", () => {
  assert.ok(cases.length >= 20, "the initial corpus must cover more than three happy paths")
  const ids = new Set()
  for (const testCase of cases) {
    assert.ok(testCase && typeof testCase === "object" && !Array.isArray(testCase))
    assert.ok(testCase.id && !ids.has(testCase.id), `duplicate or missing case id: ${testCase.id}`)
    ids.add(testCase.id)
    assert.ok(testCase.prompt.trim().length > 0, `${testCase.id}: prompt is required`)
    validateSelections(testCase)
    const hasExpectation = selectionFields.some((field) => (testCase[field] ?? []).length > 0)
    assert.ok(hasExpectation, `${testCase.id}: must contain an explicit routing expectation`)
    if (testCase.sequence) {
      const later = new Set(testCase.required_later ?? [])
      const now = new Set(testCase.required_now ?? [])
      for (const id of testCase.sequence) {
        assert.ok(
          now.has(id) || later.has(id),
          `${testCase.id}: sequence skill ${id} is unscheduled`
        )
      }
    }
    if (testCase.same_run) {
      assert.equal(testCase.phase?.includes("existing deep-research run"), true)
    }
  }
})

test("skill-routing corpus balances positive, negative and phase-transition cases", () => {
  assert.ok(cases.some((testCase) => (testCase.required_now ?? []).length > 0))
  assert.ok(cases.some((testCase) => (testCase.forbidden ?? []).length > 0))
  assert.ok(cases.some((testCase) => (testCase.required_later ?? []).length > 0))
  assert.ok(cases.some((testCase) => testCase.sequence))
  assert.ok(cases.some((testCase) => testCase.observations?.length > 0))
  assert.ok(cases.some((testCase) => testCase.same_run))
  assert.ok(cases.some((testCase) => testCase.attachments?.length > 0))
})
