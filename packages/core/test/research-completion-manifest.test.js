/**
 * Characterization tests for the untrusted completion-manifest validator.
 *
 * Every rejection is pinned to its exact public error code and message so the
 * validator can be decomposed into focused checks without drifting any
 * fail-closed boundary, task normalization, or evidence-staging rule.
 */

import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import {
  RESEARCH_COMPLETION_ERROR_CODES,
  RESEARCH_COMPLETION_SCHEMA_VERSION,
  validateResearchCompletionManifest,
} from "../src/research-result.js"

const DIGEST_A = "a".repeat(64)
const DIGEST_B = "b".repeat(64)
const DIGEST_C = "c".repeat(64)
const EVIDENCE = "d".repeat(64)

function makeStagingDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-completion-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function attemptFixture(overrides = {}) {
  return {
    resultBinding: { runId: "run-1" },
    leaseGeneration: 2,
    planSha256: DIGEST_A,
    actionDigest: DIGEST_B,
    leaseDigest: DIGEST_C,
    leaseAttempts: { "task-1": 1, "task-2": 2 },
    ...overrides,
  }
}

function taskFixture(taskId, overrides = {}) {
  return {
    taskId,
    outcome: "completed",
    leaseAttempt: taskId === "task-1" ? 1 : 2,
    evidencePath: `findings/${taskId}.json`,
    evidenceSha256: EVIDENCE,
    ...overrides,
  }
}

function fileFixture(taskId, overrides = {}) {
  return {
    taskId,
    relativePath: `findings/${taskId}.json`,
    mediaType: "application/json",
    ...overrides,
  }
}

function exportedFixture(overrides = {}) {
  const manifest = {
    schemaVersion: RESEARCH_COMPLETION_SCHEMA_VERSION,
    runId: "run-1",
    dispatchId: "dispatch-1",
    leaseGeneration: 2,
    planSha256: DIGEST_A,
    actionDigest: DIGEST_B,
    leaseDigest: DIGEST_C,
    createdBy: "fixture",
    tasks: [taskFixture("task-1"), taskFixture("task-2")],
    ...overrides.manifest,
  }
  return {
    manifest,
    files: overrides.files ?? [fileFixture("task-1"), fileFixture("task-2")],
  }
}

function rejectWith(code, message) {
  return (error) => {
    assert.equal(error?.code, code, `expected ${code}, received ${error?.code}: ${error?.message}`)
    assert.equal(error.message, message)
    return true
  }
}

function validate(exported, { stagingDir, attempt = attemptFixture(), dispatchId = "dispatch-1" }) {
  return validateResearchCompletionManifest(exported, { attempt, dispatchId, stagingDir })
}

test("a complete manifest normalizes tasks, fills defaults, and maps staged files", (t) => {
  const stagingDir = makeStagingDir(t)
  const validated = validate(exportedFixture(), { stagingDir })

  assert.equal(validated.manifest.schemaVersion, RESEARCH_COMPLETION_SCHEMA_VERSION)
  assert.deepEqual(
    validated.tasks.map((task) => task.taskId),
    ["task-1", "task-2"],
    "tasks are ordered by task id"
  )
  assert.deepEqual(validated.tasks, [
    {
      taskId: "task-1",
      outcome: "completed",
      summary: "Validated task-1",
      leaseAttempt: 1,
      evidenceSha256: EVIDENCE,
      evidencePath: "findings/task-1.json",
      usableFindings: 0,
      sourceCount: 0,
    },
    {
      taskId: "task-2",
      outcome: "completed",
      summary: "Validated task-2",
      leaseAttempt: 2,
      evidenceSha256: EVIDENCE,
      evidencePath: "findings/task-2.json",
      usableFindings: 0,
      sourceCount: 0,
    },
  ])
  assert.deepEqual([...validated.staged.keys()], ["task-1", "task-2"])
  assert.deepEqual(validated.staged.get("task-1"), {
    relativePath: "findings/task-1.json",
    absolute: path.resolve(stagingDir, "findings/task-1.json"),
    mediaType: "application/json",
  })
})

test("no_evidence tasks, explicit summaries, and integer counters are preserved", (t) => {
  const stagingDir = makeStagingDir(t)
  const validated = validate(
    exportedFixture({
      manifest: {
        tasks: [
          taskFixture("task-1", { summary: "explicit", usableFindings: 3, sourceCount: 2 }),
          taskFixture("task-2", { outcome: "no_evidence", summary: undefined }),
        ],
      },
    }),
    { stagingDir }
  )
  assert.equal(validated.tasks[0].summary, "explicit")
  assert.equal(validated.tasks[0].usableFindings, 3)
  assert.equal(validated.tasks[0].sourceCount, 2)
  assert.equal(validated.tasks[1].summary, "No evidence for task-2")
  // A non-integer counter falls back to zero rather than failing the manifest.
  assert.equal(validated.tasks[1].usableFindings, 0)
})

test("the manifest envelope requires an object with a supported schema version", (t) => {
  const stagingDir = makeStagingDir(t)
  assert.throws(
    () => validate(undefined, { stagingDir }),
    rejectWith(
      RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
      "The completion engine did not return a manifest"
    )
  )
  assert.throws(
    () => validate({ manifest: [] }, { stagingDir }),
    rejectWith(
      RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
      "The completion engine did not return a manifest"
    )
  )
  assert.throws(
    () =>
      validate(
        exportedFixture({ manifest: { schemaVersion: RESEARCH_COMPLETION_SCHEMA_VERSION + 1 } }),
        {
          stagingDir,
        }
      ),
    rejectWith(
      RESEARCH_COMPLETION_ERROR_CODES.UNSUPPORTED,
      "The completion manifest was written by a newer version"
    )
  )
  assert.throws(
    () => validate(exportedFixture({ manifest: { schemaVersion: 0 } }), { stagingDir }),
    rejectWith(
      RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
      "The completion manifest schema is unsupported"
    )
  )
  assert.throws(
    () => validate(exportedFixture({ manifest: { schemaVersion: "1" } }), { stagingDir }),
    rejectWith(
      RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
      "The completion manifest schema is unsupported"
    )
  )
})

test("every trusted dispatch identity field must match exactly", (t) => {
  const stagingDir = makeStagingDir(t)
  const fields = {
    runId: "run-1",
    dispatchId: "dispatch-1",
    leaseGeneration: 2,
    planSha256: DIGEST_A,
    actionDigest: DIGEST_B,
    leaseDigest: DIGEST_C,
  }
  for (const [field, expected] of Object.entries(fields)) {
    const replacement = typeof expected === "number" ? expected + 1 : `${expected}-other`
    assert.throws(
      () => validate(exportedFixture({ manifest: { [field]: replacement } }), { stagingDir }),
      rejectWith(
        RESEARCH_COMPLETION_ERROR_CODES.DIGEST_CONFLICT,
        `The completion manifest ${field} does not match the trusted dispatch attempt`
      ),
      field
    )
  }
  assert.throws(
    () => validate(exportedFixture(), { stagingDir, dispatchId: "dispatch-2" }),
    rejectWith(
      RESEARCH_COMPLETION_ERROR_CODES.DIGEST_CONFLICT,
      "The completion manifest dispatchId does not match the trusted dispatch attempt"
    )
  )
})

test("tasks and staged files must both be arrays", (t) => {
  const stagingDir = makeStagingDir(t)
  for (const exported of [
    { manifest: { ...exportedFixture().manifest, tasks: undefined }, files: [] },
    { manifest: exportedFixture().manifest, files: "nope" },
  ]) {
    assert.throws(
      () => validate(exported, { stagingDir }),
      rejectWith(
        RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
        "The completion manifest requires tasks and staged files"
      )
    )
  }
})

test("each task entry is validated in declaration order", (t) => {
  const stagingDir = makeStagingDir(t)
  const base = exportedFixture()
  const cases = [
    {
      tasks: [null],
      code: RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
      message: "completion.tasks[0] is invalid",
    },
    {
      tasks: [taskFixture("task-1"), taskFixture("task-1")],
      code: RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
      message: "completion.tasks[1] repeats task-1",
    },
    {
      tasks: [taskFixture("task-1"), taskFixture("task-9")],
      code: RESEARCH_COMPLETION_ERROR_CODES.PARTIAL_GROUP,
      message: "Completion task task-9 is not part of this dispatch",
    },
    {
      tasks: [taskFixture("task-1", { outcome: "done" })],
      code: RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
      message: "Completion task task-1 has an invalid outcome",
    },
    {
      tasks: [taskFixture("task-1", { leaseAttempt: 7 })],
      code: RESEARCH_COMPLETION_ERROR_CODES.DIGEST_CONFLICT,
      message: "Completion task task-1 does not match its lease attempt",
    },
    {
      tasks: [taskFixture("task-1", { evidenceSha256: "not-a-hash" })],
      code: RESEARCH_COMPLETION_ERROR_CODES.DIGEST_CONFLICT,
      message: "Completion task task-1 has an invalid evidence hash",
    },
    {
      tasks: [taskFixture("task-1", { summary: "x".repeat(4097) })],
      code: RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE,
      message: "Completion task task-1 has an invalid summary",
    },
    {
      tasks: [taskFixture("task-1", { evidencePath: "findings/../escape.json" })],
      code: RESEARCH_COMPLETION_ERROR_CODES.EVIDENCE_PATH,
      message: "Completion evidence paths cannot traverse or be empty",
    },
    {
      tasks: [taskFixture("task-1")],
      code: RESEARCH_COMPLETION_ERROR_CODES.PARTIAL_GROUP,
      message: "A completion manifest must cover every task in the dispatch group exactly once",
    },
  ]
  for (const entry of cases) {
    assert.throws(
      () =>
        validate(
          { manifest: { ...base.manifest, tasks: entry.tasks }, files: base.files },
          {
            stagingDir,
          }
        ),
      rejectWith(entry.code, entry.message),
      entry.message
    )
  }
})

test("evidence paths are canonical run-relative paths only", (t) => {
  const stagingDir = makeStagingDir(t)
  const cases = [
    ["/etc/passwd", "Completion evidence paths must be canonical run-relative paths"],
    ["C:/windows/win.ini", "Completion evidence paths must be canonical run-relative paths"],
    ["findings\\task-1.json", "Completion evidence paths must be canonical run-relative paths"],
    ["findings/./task-1.json", "Completion evidence paths cannot traverse or be empty"],
    ["findings//task-1.json", "Completion evidence paths cannot traverse or be empty"],
    ["", "Every completion evidence record requires a run-relative path"],
  ]
  for (const [evidencePath, message] of cases) {
    const exported = exportedFixture({
      manifest: { tasks: [taskFixture("task-1", { evidencePath }), taskFixture("task-2")] },
    })
    const code = message.startsWith("Every")
      ? RESEARCH_COMPLETION_ERROR_CODES.EVIDENCE_PATH
      : RESEARCH_COMPLETION_ERROR_CODES.EVIDENCE_PATH
    assert.throws(() => validate(exported, { stagingDir }), rejectWith(code, message), evidencePath)
  }
})

test("staged files are validated, deduplicated, and must cover every task", (t) => {
  const stagingDir = makeStagingDir(t)
  const base = exportedFixture()
  assert.throws(
    () => validate({ manifest: base.manifest, files: [null] }, { stagingDir }),
    rejectWith(RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE, "completion.files[0] is invalid")
  )
  assert.throws(
    () =>
      validate(
        { manifest: base.manifest, files: [fileFixture("task-1"), fileFixture("task-1")] },
        {
          stagingDir,
        }
      ),
    rejectWith(RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE, "completion.files[1] repeats task-1")
  )
  assert.throws(
    () => validate({ manifest: base.manifest, files: [fileFixture("task-1")] }, { stagingDir }),
    rejectWith(
      RESEARCH_COMPLETION_ERROR_CODES.PARTIAL_GROUP,
      "Every completion task requires exactly one staged evidence file"
    )
  )
  assert.throws(
    () =>
      validate(
        {
          manifest: base.manifest,
          files: [fileFixture("task-1"), fileFixture("task-2"), fileFixture("task-3")],
        },
        { stagingDir }
      ),
    rejectWith(
      RESEARCH_COMPLETION_ERROR_CODES.PARTIAL_GROUP,
      "Every completion task requires exactly one staged evidence file"
    )
  )
})

test("the staged map keeps the declared media type and an absent one stays absent", (t) => {
  const stagingDir = makeStagingDir(t)
  const validated = validate(
    exportedFixture({
      files: [fileFixture("task-1", { mediaType: undefined }), fileFixture("task-2")],
    }),
    { stagingDir }
  )
  assert.equal(validated.staged.get("task-1").mediaType, undefined)
  assert.equal(validated.staged.get("task-2").mediaType, "application/json")
})
