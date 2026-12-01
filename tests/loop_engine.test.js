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

function run(cwd, args, expectedStatus = 0, environment = {}) {
  const result = spawnSync(resolvePythonCommand(), [ENGINE, ...args], {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, ...environment },
  })
  assert.strictEqual(
    result.status,
    expectedStatus,
    `Loop engine failed (${result.status}): ${result.stdout}\n${result.stderr}\n${result.error?.message || ""}`
  )
  return result.stdout.trim()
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
