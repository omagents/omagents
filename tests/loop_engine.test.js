import { test } from "node:test"
import assert from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { resolvePythonCommand } from "../scripts/python-command.js"

const ROOT = path.resolve(import.meta.dirname, "..")
const ENGINE = path.join(ROOT, "packages", "core", "skills", "_shared", "scripts", "loop_engine.py")
const SKILL = "test-unit"

function useTempDir(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-loop-engine-"))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  return cwd
}

function runResult(cwd, args, expectedStatus = 0, environment = {}, options = {}) {
  const result = spawnSync(resolvePythonCommand(), [ENGINE, ...args], {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, ...environment },
    ...options,
  })
  assert.strictEqual(
    result.status,
    expectedStatus,
    `Loop engine failed (${result.status}): ${result.stdout}\n${result.stderr}\n${result.error?.message || ""}`
  )
  return result
}

function run(cwd, args, expectedStatus = 0, environment = {}, options = {}) {
  return runResult(cwd, args, expectedStatus, environment, options).stdout.trim()
}

function assertJsonError(result) {
  const output = result.stdout.trim()
  assert.ok(output.length > 0, `missing JSON error: ${result.stderr}`)
  assert.ok(output.length <= 2000, `error output was not bounded: ${output.length} characters`)
  const payload = JSON.parse(output)
  assert.deepStrictEqual(Object.keys(payload), ["error"])
  assert.ok(typeof payload.error === "string" && payload.error.length > 0)
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /Traceback \(most recent call last\)/)
  assert.strictEqual(result.stderr, "")
  return payload
}

function runConcurrent(cwd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(resolvePythonCommand(), [ENGINE, ...args], {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf-8")
    child.stderr.setEncoding("utf-8")
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))
    child.on("error", reject)
    child.on("close", (status) => resolve({ status, stdout, stderr }))
  })
}

function loopPath(cwd, skill = SKILL) {
  return path.join(cwd, ".omagents", "loops", skill, "tasks.json")
}

function loadState(cwd, skill = SKILL) {
  return JSON.parse(fs.readFileSync(loopPath(cwd, skill), "utf-8"))
}

test("--help prints the command reference and exits successfully", (t) => {
  const cwd = useTempDir(t)
  const output = run(cwd, ["--help"])
  assert.match(output, /Usage:/)
  assert.match(output, /init <skill>/)
  assert.match(output, /State machine per task:/)
})

test("init creates task queue with correct stats", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ description: "task A" }, { description: "task B" }])])
  const state = loadState(cwd)
  assert.strictEqual(state.tasks.length, 2)
  assert.strictEqual(state.stats.total, 2)
  assert.strictEqual(state.stats.pending, 2)
  assert.strictEqual(state.stats.completed, 0)
})

test("next returns first pending task", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ description: "task A" }, { description: "task B" }])])
  const out = run(cwd, ["next", SKILL])
  const task = JSON.parse(out)
  assert.strictEqual(task.id, 1)
  assert.strictEqual(task.status, "pending")
  assert.strictEqual(task.description, "task A")
})

test("complete marks task done and updates stats", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ description: "task A" }, { description: "task B" }])])
  run(cwd, ["complete", SKILL, "1", "found 3 issues"])
  const state = loadState(cwd)
  assert.strictEqual(state.tasks[0].status, "completed")
  assert.strictEqual(state.tasks[0].result, "found 3 issues")
  assert.strictEqual(state.stats.completed, 1)
  assert.strictEqual(state.stats.pending, 1)
})

test("next skips completed tasks", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ description: "task A" }, { description: "task B" }])])
  run(cwd, ["complete", SKILL, "1", "done"])
  const out = run(cwd, ["next", SKILL])
  const task = JSON.parse(out)
  assert.strictEqual(task.id, 2)
  assert.strictEqual(task.description, "task B")
})

test("next returns null when all done", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ description: "task A" }, { description: "task B" }])])
  run(cwd, ["complete", SKILL, "1", "found 3 issues"])
  run(cwd, ["complete", SKILL, "2", "clean"])
  const out = run(cwd, ["next", SKILL])
  assert.strictEqual(out, "null")
})

test("fail retries 3 times then blocks", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ description: "failing task" }])])

  run(cwd, ["fail", SKILL, "1", "error 1"])
  let state = loadState(cwd)
  assert.strictEqual(state.tasks[0].status, "pending")
  assert.strictEqual(state.tasks[0].attempts, 1)

  run(cwd, ["fail", SKILL, "1", "error 2"])
  state = loadState(cwd)
  assert.strictEqual(state.tasks[0].status, "pending")
  assert.strictEqual(state.tasks[0].attempts, 2)

  run(cwd, ["fail", SKILL, "1", "error 3"])
  state = loadState(cwd)
  assert.strictEqual(state.tasks[0].status, "blocked")
  assert.strictEqual(state.tasks[0].attempts, 3)
  assert.strictEqual(state.stats.blocked, 1)
  assert.strictEqual(state.stats.pending, 0)
})

test("add appends new task with auto-incremented id", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ description: "original" }])])
  run(cwd, ["complete", SKILL, "1", "done"])
  run(cwd, ["add", SKILL, JSON.stringify({ description: "new task" })])
  const state = loadState(cwd)
  assert.strictEqual(state.tasks.length, 2)
  assert.strictEqual(state.tasks[1].id, 2)
  assert.strictEqual(state.tasks[1].status, "pending")
  assert.strictEqual(state.stats.total, 2)
  assert.strictEqual(state.stats.pending, 1)
})

test("status prints correct stats", (t) => {
  const cwd = useTempDir(t)
  run(cwd, [
    "init",
    SKILL,
    JSON.stringify([{ description: "a" }, { description: "b" }, { description: "c" }]),
  ])
  run(cwd, ["complete", SKILL, "1", "done"])
  const out = run(cwd, ["status", SKILL])
  assert.ok(out.includes("Total: 3"))
  assert.ok(out.includes("Completed: 1"))
  assert.ok(out.includes("Pending: 2"))
})

test("summary shows icons and results", (t) => {
  const cwd = useTempDir(t)
  run(cwd, [
    "init",
    SKILL,
    JSON.stringify([{ description: "a" }, { description: "b" }, { description: "c" }]),
  ])
  run(cwd, ["complete", SKILL, "1", "done"])
  const out = run(cwd, ["summary", SKILL])
  assert.ok(out.includes("[x]"))
  assert.ok(out.includes("[ ]"))
})

test("next emits Unicode tasks with a legacy console encoding", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ description: "研究 task" }])])
  const out = run(cwd, ["next", SKILL], 0, { PYTHONIOENCODING: "cp1252" })
  assert.strictEqual(JSON.parse(out).description, "研究 task")
})

test("reset clears the queue", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ description: "task A" }])])
  run(cwd, ["reset", SKILL])
  assert.ok(!fs.existsSync(loopPath(cwd)))
})

test("next on non-existent skill returns error", (t) => {
  const cwd = useTempDir(t)
  const out = run(cwd, ["next", "non-existent-skill"], 1)
  assert.ok(out.includes("error") || out.includes("No loop found"))
})

test("adding an equivalent duplicate task_id is a no-op", (t) => {
  const cwd = useTempDir(t)
  run(cwd, [
    "init",
    SKILL,
    JSON.stringify([{ task_id: "task-a", description: "Research Alpha", field_ids: ["field-1"] }]),
  ])
  run(cwd, ["complete", SKILL, "task-a", "original result"])
  const before = fs.readFileSync(loopPath(cwd), "utf-8")

  const out = run(cwd, [
    "add",
    SKILL,
    JSON.stringify({
      field_ids: ["field-1"],
      description: "Research Alpha",
      task_id: "task-a",
    }),
  ])

  assert.match(out, /already exists|duplicate|no-op/i)
  assert.strictEqual(fs.readFileSync(loopPath(cwd), "utf-8"), before)
})

test("adding a conflicting duplicate task_id fails without mutation", (t) => {
  const cwd = useTempDir(t)
  run(cwd, [
    "init",
    SKILL,
    JSON.stringify([{ task_id: "task-a", description: "original definition" }]),
  ])
  const before = fs.readFileSync(loopPath(cwd), "utf-8")

  run(
    cwd,
    ["add", SKILL, JSON.stringify({ task_id: "task-a", description: "changed definition" })],
    1
  )

  assert.strictEqual(fs.readFileSync(loopPath(cwd), "utf-8"), before)
})

test("init rejects duplicate task_id and numeric id values", (t) => {
  const cwd = useTempDir(t)
  const duplicates = [
    {
      skill: "duplicate-task-id",
      tasks: [
        { task_id: "same", description: "first" },
        { task_id: "same", description: "second" },
      ],
    },
    {
      skill: "duplicate-numeric-id",
      tasks: [{ id: 2, description: "first" }, { description: "auto id collides" }],
    },
  ]

  for (const { skill, tasks } of duplicates) {
    run(cwd, ["init", skill, JSON.stringify(tasks)], 1)
    assert.ok(!fs.existsSync(loopPath(cwd, skill)), `${skill} must not be created`)
  }
})

test("repeated complete preserves the original result, timestamp, and stats", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ description: "a" }, { description: "b" }])])
  run(cwd, ["complete", SKILL, "1", "original result"])
  const before = fs.readFileSync(loopPath(cwd), "utf-8")

  run(cwd, ["complete", SKILL, "1", "replacement result"])

  assert.strictEqual(fs.readFileSync(loopPath(cwd), "utf-8"), before)
  const state = loadState(cwd)
  assert.strictEqual(state.tasks[0].result, "original result")
  assert.strictEqual(state.stats.completed, 1)
  assert.strictEqual(state.stats.pending, 1)
})

test("terminal tasks reject invalid complete and fail transitions without mutation", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ description: "done" }, { description: "blocked" }])])
  run(cwd, ["complete", SKILL, "1", "done"])
  for (const error of ["error 1", "error 2", "error 3"]) {
    run(cwd, ["fail", SKILL, "2", error])
  }
  const before = fs.readFileSync(loopPath(cwd), "utf-8")

  run(cwd, ["complete", SKILL, "2", "must not complete"], 1)
  assert.strictEqual(fs.readFileSync(loopPath(cwd), "utf-8"), before)
  run(cwd, ["fail", SKILL, "1", "must not retry completed"], 1)
  assert.strictEqual(fs.readFileSync(loopPath(cwd), "utf-8"), before)
  run(cwd, ["fail", SKILL, "2", "must not retry blocked"], 1)
  assert.strictEqual(fs.readFileSync(loopPath(cwd), "utf-8"), before)
})

test("unknown complete and fail ids exit nonzero without mutation", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ description: "known" }])])
  const before = fs.readFileSync(loopPath(cwd), "utf-8")

  run(cwd, ["complete", SKILL, "missing", "unknown"], 1)
  assert.strictEqual(fs.readFileSync(loopPath(cwd), "utf-8"), before)
  run(cwd, ["fail", SKILL, "missing", "unknown"], 1)
  assert.strictEqual(fs.readFileSync(loopPath(cwd), "utf-8"), before)
})

test("legacy numeric ids and generic rows without task_id remain supported", (t) => {
  const cwd = useTempDir(t)
  run(cwd, [
    "init",
    SKILL,
    JSON.stringify([{ description: "generic a" }, { description: "generic b" }]),
  ])

  const first = JSON.parse(run(cwd, ["next", SKILL]))
  assert.strictEqual(first.id, 1)
  assert.ok(!Object.hasOwn(first, "task_id"))
  run(cwd, ["complete", SKILL, "1", "numeric id works"])
  run(cwd, ["add", SKILL, JSON.stringify({ description: "generic c" })])

  const state = loadState(cwd)
  assert.deepStrictEqual(
    state.tasks.map((task) => task.id),
    [1, 2, 3]
  )
  assert.ok(state.tasks.every((task) => !Object.hasOwn(task, "task_id")))
  assert.strictEqual(JSON.parse(run(cwd, ["next", SKILL])).id, 2)
  assert.strictEqual(state.stats.total, 3)
  assert.strictEqual(state.stats.completed, 1)
  assert.strictEqual(state.stats.pending, 2)
})

test("absolute and parent skill paths cannot escape the loop store", (t) => {
  const cwd = useTempDir(t)
  const absoluteSkill = path.join(cwd, "absolute-escape")

  run(cwd, ["init", absoluteSkill, "[]"], 1)
  assert.ok(!fs.existsSync(path.join(absoluteSkill, "tasks.json")))
  run(cwd, ["init", "../parent-escape", "[]"], 1)
  assert.ok(!fs.existsSync(path.join(cwd, ".omagents", "parent-escape", "tasks.json")))
})

test("init rejects invalid task containers, rows, and task_id values", (t) => {
  const cwd = useTempDir(t)
  const invalidInputs = [{}, "not-a-list", [null], [42], [{ task_id: "" }], [{ task_id: 7 }]]

  for (const [index, input] of invalidInputs.entries()) {
    const skill = `invalid-init-${index}`
    run(cwd, ["init", skill, JSON.stringify(input)], 1)
    assert.ok(!fs.existsSync(loopPath(cwd, skill)))
  }
})

test("add rejects non-object rows and invalid task_id values without mutation", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ description: "original" }])])
  const before = fs.readFileSync(loopPath(cwd), "utf-8")

  for (const input of [[], null, "not-an-object", { task_id: "" }, { task_id: 7 }]) {
    run(cwd, ["add", SKILL, JSON.stringify(input)], 1)
    assert.strictEqual(fs.readFileSync(loopPath(cwd), "utf-8"), before)
  }
})

test("status derives row counts while retaining cumulative retried stats", (t) => {
  const cwd = useTempDir(t)
  run(cwd, [
    "init",
    SKILL,
    JSON.stringify([{ description: "done" }, { description: "retry" }, { description: "blocked" }]),
  ])
  run(cwd, ["complete", SKILL, "1", "done"])
  for (const error of ["retry 1", "retry 2"]) run(cwd, ["fail", SKILL, "2", error])
  for (const error of ["error 1", "error 2", "error 3"]) run(cwd, ["fail", SKILL, "3", error])

  const statePath = loopPath(cwd)
  const state = loadState(cwd)
  state.stats = { total: 99, pending: 99, completed: 99, blocked: 99, retried: 4 }
  fs.writeFileSync(statePath, JSON.stringify(state), "utf-8")

  const out = run(cwd, ["status", SKILL])
  assert.ok(out.includes("Total: 3"))
  assert.ok(out.includes("Completed: 1"))
  assert.ok(out.includes("Pending: 1"))
  assert.ok(out.includes("Blocked: 1"))
  assert.ok(out.includes("Retried: 4"))
})

test("40 simultaneous completions persist every distinct row and result", async (t) => {
  const cwd = useTempDir(t)
  const count = 40
  run(cwd, [
    "init",
    SKILL,
    JSON.stringify(
      Array.from({ length: count }, (_, index) => ({ description: `task ${index + 1}` }))
    ),
  ])

  const results = await Promise.all(
    Array.from({ length: count }, (_, index) =>
      runConcurrent(cwd, ["complete", SKILL, String(index + 1), `result ${index + 1}`])
    )
  )
  for (const [index, result] of results.entries()) {
    assert.strictEqual(
      result.status,
      0,
      `completion ${index + 1} failed: ${result.stdout}\n${result.stderr}`
    )
  }

  const state = loadState(cwd)
  assert.strictEqual(state.tasks.length, count)
  for (const [index, task] of state.tasks.entries()) {
    assert.strictEqual(task.status, "completed", `task ${index + 1} was lost`)
    assert.strictEqual(task.result, `result ${index + 1}`)
  }
  assert.deepStrictEqual(state.stats, {
    total: count,
    pending: 0,
    completed: count,
    blocked: 0,
    retried: 0,
  })
  assert.ok(
    fs.readdirSync(path.dirname(loopPath(cwd))).every((name) => !name.endsWith(".tmp")),
    "atomic writes must not leave temporary files"
  )
})

test("init rejects cross-row numeric id and task_id aliases without mutation", (t) => {
  const cwd = useTempDir(t)
  const collisions = [
    [{ task_id: "2", description: "string alias first" }, { description: "numeric id second" }],
    [
      { description: "numeric id first" },
      { description: "unrelated middle row" },
      { task_id: "1", description: "string alias last" },
    ],
  ]

  for (const [index, tasks] of collisions.entries()) {
    const skill = `cross-row-init-${index}`
    run(cwd, ["init", skill, JSON.stringify(tasks)], 1)
    assert.ok(!fs.existsSync(loopPath(cwd, skill)), `${skill} must not be created`)
  }

  run(cwd, ["init", SKILL, JSON.stringify([{ description: "original queue" }])])
  const before = fs.readFileSync(loopPath(cwd))
  run(cwd, ["init", SKILL, JSON.stringify(collisions[0])], 1)
  assert.ok(fs.readFileSync(loopPath(cwd)).equals(before), "existing init state must survive")
})

test("add rejects new cross-row aliases in either direction without mutation", (t) => {
  const cwd = useTempDir(t)
  const cases = [
    {
      skill: "add-string-to-numeric-collision",
      initial: [{ description: "generic one" }, { description: "generic two" }],
      added: { task_id: "2", description: "aliases existing numeric id" },
    },
    {
      skill: "add-numeric-to-string-collision",
      initial: [{ task_id: "3", description: "future alias" }, { description: "generic two" }],
      added: { description: "auto id aliases existing task_id" },
    },
  ]

  for (const { skill, initial, added } of cases) {
    run(cwd, ["init", skill, JSON.stringify(initial)])
    const before = fs.readFileSync(loopPath(cwd, skill))
    const result = runResult(cwd, ["add", skill, JSON.stringify(added)], 1)
    assert.match(assertJsonError(result).error, /alias|ambiguous|shared/i)
    assert.ok(fs.readFileSync(loopPath(cwd, skill)).equals(before), `${skill} was mutated`)
  }
})

function persistLegacyAliasCollision(cwd, skill, aliasOnFirstRow) {
  run(cwd, [
    "init",
    skill,
    JSON.stringify([{ description: "first row" }, { description: "second row" }]),
  ])
  const state = loadState(cwd, skill)
  const identifier = aliasOnFirstRow ? "2" : "1"
  state.tasks[aliasOnFirstRow ? 0 : 1].task_id = identifier
  fs.writeFileSync(loopPath(cwd, skill), `${JSON.stringify(state, null, 2)}\n`, "utf-8")
  return { identifier, before: fs.readFileSync(loopPath(cwd, skill)) }
}

test("legacy cross-row aliases make complete and fail ambiguous and non-mutating", (t) => {
  const cwd = useTempDir(t)

  for (const aliasOnFirstRow of [true, false]) {
    for (const command of ["complete", "fail"]) {
      const skill = `legacy-${command}-${aliasOnFirstRow ? "first" : "second"}-alias`
      const { identifier, before } = persistLegacyAliasCollision(cwd, skill, aliasOnFirstRow)
      const result = runResult(cwd, [command, skill, identifier, "must not be persisted"], 1)
      const { error } = assertJsonError(result)
      assert.match(error, /ambiguous/i)
      assert.match(error, /2 tasks/i)
      assert.ok(
        fs.readFileSync(loopPath(cwd, skill)).equals(before),
        `${command} mutated an ambiguous ${skill} queue`
      )
    }
  }
})

test("same-row aliases and unambiguous mixed generic and canonical rows remain valid", (t) => {
  const cwd = useTempDir(t)
  run(cwd, [
    "init",
    SKILL,
    JSON.stringify([
      { task_id: "1", description: "same-row alias" },
      { description: "generic numeric two" },
      { task_id: "canonical-three", description: "canonical three" },
    ]),
  ])

  run(cwd, ["complete", SKILL, "1", "same-row result"])
  run(cwd, ["complete", SKILL, "2", "numeric result"])
  run(cwd, ["complete", SKILL, "canonical-three", "canonical result"])
  run(cwd, ["add", SKILL, JSON.stringify({ task_id: "4", description: "same-row added alias" })])
  run(cwd, ["complete", SKILL, "4", "added alias result"])
  run(cwd, ["add", SKILL, JSON.stringify({ description: "generic five" })])

  const state = loadState(cwd)
  assert.deepStrictEqual(
    state.tasks.map((task) => task.id),
    [1, 2, 3, 4, 5]
  )
  assert.deepStrictEqual(
    state.tasks.map((task) => task.status),
    ["completed", "completed", "completed", "completed", "pending"]
  )
  assert.strictEqual(state.tasks[0].result, "same-row result")
  assert.strictEqual(state.tasks[1].result, "numeric result")
  assert.strictEqual(state.tasks[3].result, "added alias result")
})

test("legacy alias collisions leave unambiguous reads and transitions usable", (t) => {
  const cwd = useTempDir(t)
  const { before } = persistLegacyAliasCollision(cwd, SKILL, true)

  assert.strictEqual(JSON.parse(run(cwd, ["next", SKILL])).id, 1)
  assert.match(run(cwd, ["status", SKILL]), /Total: 2/)
  run(cwd, ["complete", SKILL, "1", "unambiguous numeric id"])
  const state = loadState(cwd)
  assert.strictEqual(state.tasks[0].status, "completed")
  assert.strictEqual(state.tasks[0].result, "unambiguous numeric id")
  assert.strictEqual(state.tasks[1].status, "pending")
  assert.ok(!fs.readFileSync(loopPath(cwd)).equals(before))
})

test("malformed persisted status containers return bounded JSON errors without mutation", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ description: "original" }])])
  const validState = loadState(cwd)

  for (const status of [[], {}]) {
    const malformedState = structuredClone(validState)
    malformedState.tasks[0].status = status
    fs.writeFileSync(loopPath(cwd), JSON.stringify(malformedState), "utf-8")
    const before = fs.readFileSync(loopPath(cwd))

    const result = runResult(cwd, ["complete", SKILL, "1", "must not persist"], 1)
    assert.match(assertJsonError(result).error, /status/i)
    assert.ok(fs.readFileSync(loopPath(cwd)).equals(before))
  }
})

test("malformed persisted UTF-8 returns a bounded JSON error without mutation", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ description: "original" }])])
  fs.writeFileSync(loopPath(cwd), Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d]))
  const before = fs.readFileSync(loopPath(cwd))

  const result = runResult(cwd, ["complete", SKILL, "1", "must not persist"], 1)
  assert.match(assertJsonError(result).error, /load|utf|decode/i)
  assert.ok(fs.readFileSync(loopPath(cwd)).equals(before))
})

test("fsync and os.replace failures preserve state, clean up, release locks, and recover", (t) => {
  const cwd = useTempDir(t)

  for (const target of ["fsync", "replace"]) {
    const skill = `injected-${target}-failure`
    run(cwd, ["init", skill, JSON.stringify([{ description: "original" }])])
    const before = fs.readFileSync(loopPath(cwd, skill))
    const script = `
import contextlib
import importlib.util
import io
import json
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("loop_engine_under_test", sys.argv[1])
engine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(engine)
skill = sys.argv[2]
target = sys.argv[3]
queue = Path.cwd() / ".omagents" / "loops" / skill / "tasks.json"
before = queue.read_bytes()
original = getattr(engine.os, target)

def injected_failure(*args, **kwargs):
    raise OSError("injected " + target + " failure")

setattr(engine.os, target, injected_failure)
try:
    with contextlib.redirect_stdout(io.StringIO()):
        engine.cmd_complete(skill, "1", "failed mutation")
except OSError as exc:
    assert str(exc) == "injected " + target + " failure"
else:
    raise AssertionError("injected failure did not escape")

assert queue.read_bytes() == before, "original queue bytes changed"
assert list(queue.parent.glob("*.tmp")) == [], "temporary file survived failure"
setattr(engine.os, target, original)
with contextlib.redirect_stdout(io.StringIO()):
    engine.cmd_complete(skill, "1", "subsequent mutation succeeded")
print(json.dumps({"target": target, "result": "subsequent mutation succeeded"}))
`
    const injected = spawnSync(resolvePythonCommand(), ["-c", script, ENGINE, skill, target], {
      cwd,
      encoding: "utf-8",
      env: process.env,
      timeout: 20000,
    })
    assert.strictEqual(
      injected.status,
      0,
      `${target} injection/recovery failed: ${injected.stdout}\n${injected.stderr}\n${injected.error?.message || ""}`
    )
    assert.deepStrictEqual(JSON.parse(injected.stdout), {
      target,
      result: "subsequent mutation succeeded",
    })
    assert.ok(!fs.readFileSync(loopPath(cwd, skill)).equals(before))
    const recovered = loadState(cwd, skill)
    assert.strictEqual(recovered.tasks[0].status, "completed")
    assert.strictEqual(recovered.tasks[0].result, "subsequent mutation succeeded")
    assert.ok(
      fs.readdirSync(path.dirname(loopPath(cwd, skill))).every((name) => !name.endsWith(".tmp"))
    )
  }
})

test("atomic replacement retries transient Windows sharing failures", (t) => {
  const cwd = useTempDir(t)
  for (const variant of ["errno", "winerror"]) {
    const skill = `transient-replace-${variant}`
    run(cwd, ["init", skill, JSON.stringify([{ description: "retry replacement" }])])
    const script = `
import errno
import importlib.util
import io
import json
import sys
from contextlib import redirect_stdout

spec = importlib.util.spec_from_file_location("loop_engine_under_test", sys.argv[1])
engine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(engine)
engine.ATOMIC_REPLACE_INITIAL_DELAY = 0
engine.ATOMIC_REPLACE_MAX_DELAY = 0
skill = sys.argv[2]
variant = sys.argv[3]
original = engine.os.replace
calls = {"count": 0}

def flaky(source, target):
    calls["count"] += 1
    if calls["count"] <= 2:
        failure = PermissionError("transient sharing failure")
        if variant == "errno":
            failure.errno = errno.EACCES
        else:
            failure.winerror = 32
        raise failure
    return original(source, target)

engine.os.replace = flaky
with redirect_stdout(io.StringIO()):
    engine.cmd_complete(skill, "1", "retried replacement")
print(json.dumps({"attempts": calls["count"]}))
`
    const result = spawnSync(resolvePythonCommand(), ["-c", script, ENGINE, skill, variant], {
      cwd,
      encoding: "utf-8",
      env: process.env,
      timeout: 20000,
    })
    assert.strictEqual(
      result.status,
      0,
      `${variant} retry failed: ${result.stdout}\n${result.stderr}\n${result.error?.message || ""}`
    )
    assert.deepStrictEqual(JSON.parse(result.stdout), { attempts: 3 })
    assert.strictEqual(loadState(cwd, skill).tasks[0].result, "retried replacement")
    assert.ok(
      fs.readdirSync(path.dirname(loopPath(cwd, skill))).every((name) => !name.endsWith(".tmp")),
      `${variant} retry left a temporary file`
    )
  }
})

test("atomic replacement gives up after the bounded transient retry budget", (t) => {
  const cwd = useTempDir(t)
  const skill = "transient-replace-exhausted"
  run(cwd, ["init", skill, JSON.stringify([{ description: "original" }])])
  const before = fs.readFileSync(loopPath(cwd, skill))
  const script = `
import errno
import importlib.util
import io
import json
import sys
from contextlib import redirect_stdout

spec = importlib.util.spec_from_file_location("loop_engine_under_test", sys.argv[1])
engine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(engine)
engine.ATOMIC_REPLACE_ATTEMPTS = 4
engine.ATOMIC_REPLACE_INITIAL_DELAY = 0
engine.ATOMIC_REPLACE_MAX_DELAY = 0
skill = sys.argv[2]
calls = {"count": 0}

def always_sharing(source, target):
    calls["count"] += 1
    raise PermissionError(errno.EACCES, "persistent sharing failure")

engine.os.replace = always_sharing
try:
    with redirect_stdout(io.StringIO()):
        engine.cmd_complete(skill, "1", "must not persist")
except PermissionError:
    pass
else:
    raise AssertionError("persistent sharing failure did not escape")
print(json.dumps({"attempts": calls["count"]}))
`
  const result = spawnSync(resolvePythonCommand(), ["-c", script, ENGINE, skill], {
    cwd,
    encoding: "utf-8",
    env: process.env,
    timeout: 20000,
  })
  assert.strictEqual(
    result.status,
    0,
    `bounded retry failed: ${result.stdout}\n${result.stderr}\n${result.error?.message || ""}`
  )
  assert.deepStrictEqual(JSON.parse(result.stdout), { attempts: 4 })
  assert.ok(fs.readFileSync(loopPath(cwd, skill)).equals(before), "queue changed after exhaustion")
  assert.ok(
    fs.readdirSync(path.dirname(loopPath(cwd, skill))).every((name) => !name.endsWith(".tmp")),
    "temporary file survived exhausted retries"
  )
})

test(
  "POSIX abnormal termination leaves a lock pathname but not a stale logical lock",
  { skip: process.platform === "win32" },
  (t) => {
    const cwd = useTempDir(t)
    run(cwd, ["init", SKILL, JSON.stringify([{ description: "survives crash" }])])
    const before = fs.readFileSync(loopPath(cwd))
    const script = `
import importlib.util
import os
import signal
import sys

spec = importlib.util.spec_from_file_location("loop_engine_under_test", sys.argv[1])
engine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(engine)
with engine._queue_lock(sys.argv[2]):
    os.kill(os.getpid(), signal.SIGKILL)
`
    const crashed = spawnSync(resolvePythonCommand(), ["-c", script, ENGINE, SKILL], {
      cwd,
      encoding: "utf-8",
      env: process.env,
      timeout: 10000,
    })
    assert.strictEqual(crashed.status, null, crashed.stderr)
    assert.strictEqual(crashed.signal, "SIGKILL")
    assert.ok(fs.existsSync(`${loopPath(cwd)}.lock`), "crash fixture must leave the lock pathname")
    assert.ok(fs.readFileSync(loopPath(cwd)).equals(before))

    run(cwd, ["complete", SKILL, "1", "post-crash mutation"], 0, {}, { timeout: 10000 })
    assert.strictEqual(loadState(cwd).tasks[0].result, "post-crash mutation")
    assert.ok(fs.existsSync(`${loopPath(cwd)}.lock`))
  }
)

test("Windows lock timeouts retry and lock release remains in finally", (t) => {
  const cwd = useTempDir(t)
  const script = `
import errno
import importlib.util
import json
import sys
import types
from pathlib import Path

spec = importlib.util.spec_from_file_location("loop_engine_under_test", sys.argv[1])
engine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(engine)
queue = Path.cwd() / ".omagents" / "loops" / "windows-lock" / "tasks.json"
engine._state_path = lambda skill: queue
fake = types.ModuleType("msvcrt")
fake.LK_LOCK = 1
fake.LK_NBLCK = 2
fake.LK_UNLCK = 3
state = {"held": False, "attempts": 0, "unlocks": 0}
modes = []

def locking(fd, mode, nbytes):
    modes.append(mode)
    if mode in (fake.LK_LOCK, fake.LK_NBLCK):
        if state["attempts"] < 2:
            state["attempts"] += 1
            raise OSError(errno.EACCES, "simulated ten-second lock timeout")
        assert not state["held"], "acquired an already-held fake lock"
        state["held"] = True
        return
    if mode == fake.LK_UNLCK:
        assert state["held"], "released an unlocked fake lock"
        state["held"] = False
        state["unlocks"] += 1
        return
    raise AssertionError("unexpected locking mode")

fake.locking = locking
sys.modules["msvcrt"] = fake
sleeps = []
if hasattr(engine, "time"):
    engine.time.sleep = lambda delay: sleeps.append(delay)
engine.os.name = "nt"
try:
    with engine._queue_lock("windows-lock"):
        assert state["held"]
        raise RuntimeError("expected body failure")
except RuntimeError as exc:
    assert str(exc) == "expected body failure"
else:
    raise AssertionError("lock body did not run")
assert not state["held"], "finally did not release after a body failure"
assert state["unlocks"] == 1
with engine._queue_lock("windows-lock"):
    assert state["held"]
assert not state["held"]
assert state["attempts"] == 2
assert state["unlocks"] == 2
assert len(sleeps) == 2 and all(delay > 0 for delay in sleeps)
print(json.dumps({"attempts": state["attempts"] + 1, "unlocks": state["unlocks"]}))
`
  const result = spawnSync(resolvePythonCommand(), ["-c", script, ENGINE], {
    cwd,
    encoding: "utf-8",
    env: process.env,
    timeout: 10000,
  })
  assert.strictEqual(
    result.status,
    0,
    `mocked Windows locking failed: ${result.stdout}\n${result.stderr}\n${result.error?.message || ""}`
  )
  assert.deepStrictEqual(JSON.parse(result.stdout), { attempts: 3, unlocks: 2 })
})
