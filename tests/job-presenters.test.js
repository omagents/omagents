import assert from "node:assert/strict"
import { test } from "node:test"

import { buildLegacyParallelStatus } from "../packages/opencode/src/job-presenters.js"

test("OpenCode diagnostics serialization exposes coalesced counts", () => {
  const board = {
    revision: 1,
    now: () => 1_000,
    list: () => [],
    diagnostics: [
      {
        code: "ERR_JOB_BOARD_PERSIST",
        operation: "save",
        message: "persistent write failure",
        occurrences: 3,
        lastAt: 900,
      },
    ],
  }

  const status = buildLegacyParallelStatus(board)
  assert.deepEqual(status.diagnostics, [
    {
      code: "ERR_JOB_BOARD_PERSIST",
      message: "persistent write failure",
      operation: "save",
      occurrences: 3,
      lastAt: 900,
    },
  ])
})
