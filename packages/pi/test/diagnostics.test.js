import assert from "node:assert/strict"
import { test } from "node:test"

import { createDiagnostics } from "../src/diagnostics.js"

test("the first occurrence of a code wins and repeats never re-order the footer", () => {
  const diagnostics = createDiagnostics()

  assert.equal(diagnostics.record("ERR_A", "first", { status: "board: in-memory" }), true)
  assert.equal(diagnostics.record("ERR_B", "second", { status: "python: needs repair" }), true)
  assert.equal(diagnostics.record("ERR_A", "again", { status: "board: in-memory" }), false)

  assert.equal(diagnostics.statusText(), "board: in-memory · python: needs repair")
  assert.equal(diagnostics.size, 2)
  assert.deepEqual(
    diagnostics.list().map((entry) => entry.message),
    ["first", "second"]
  )
})

test("a healthy adapter keeps the footer clean", () => {
  const diagnostics = createDiagnostics()

  assert.equal(diagnostics.statusText(), undefined)
  assert.equal(diagnostics.describe(), "")
})

test("records without a status chip never occupy the footer", () => {
  const diagnostics = createDiagnostics()

  diagnostics.record("ERR_INFO", "redacted loader hooks", { severity: "info" })

  assert.equal(diagnostics.statusText(), undefined)
  assert.match(diagnostics.describe(), /ERR_INFO: redacted loader hooks/)
})

test("describe orders errors before warnings and stays bounded", () => {
  const diagnostics = createDiagnostics({ limit: 2 })

  diagnostics.record("ERR_WARN", "warned", { severity: "warning" })
  diagnostics.record("ERR_ERROR", "failed", { severity: "error" })
  diagnostics.record("ERR_OVERFLOW", "dropped")

  assert.equal(diagnostics.has("ERR_OVERFLOW"), false)
  assert.deepEqual(diagnostics.describe().split("\n"), [
    "OmAgents diagnostics for this session:",
    "- ERR_ERROR: failed",
    "- ERR_WARN: warned",
  ])
})

test("clear resets both the records and the deduplication set", () => {
  const diagnostics = createDiagnostics()

  diagnostics.record("ERR_A", "first")
  diagnostics.clear()

  assert.equal(diagnostics.statusText(), undefined)
  assert.equal(diagnostics.record("ERR_A", "second"), true)
  assert.match(diagnostics.describe(), /ERR_A: second/)
})
