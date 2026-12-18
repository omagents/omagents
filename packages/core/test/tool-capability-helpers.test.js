import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { spawnSync } from "node:child_process"

test("Python document/browser helpers pass their isolated behavior suite", () => {
  const python =
    process.env.OMAGENTS_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3")
  const testFile = path.resolve(import.meta.dirname, "tool_capability_helpers_test.py")
  const result = spawnSync(python, [testFile], {
    encoding: "utf8",
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    timeout: 30_000,
  })
  assert.equal(
    result.status,
    0,
    `Python helper tests failed (${result.status}):\n${result.stdout}\n${result.stderr}\n${result.error || ""}`
  )
})
