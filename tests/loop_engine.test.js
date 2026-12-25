import { test } from "node:test"
import assert from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { resolvePythonCommand } from "../scripts/python-command.js"

const ROOT = path.resolve(import.meta.dirname, "..")
const ENGINE = path.join(ROOT, "packages", "core", "skills", "_shared", "scripts", "loop_engine.py")
const SKILL = "test-unit"
const PLAN_HASH = "a".repeat(64)
const OTHER_PLAN_HASH = "b".repeat(64)

function writePlan(cwd, skill, overrides = {}, filename = `plan-${skill}.json`) {
  const absolutePath = path.join(cwd, ".omagents", "code-maintenance", filename)
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true })
  const document = {
    schemaVersion: 1,
    kind: "code-maintenance-plan",
    mode: skill,
    ...overrides,
  }
  const bytes = Buffer.from(JSON.stringify(document), "utf8")
  fs.writeFileSync(absolutePath, bytes)
  return { absolutePath, document, sha256: createHash("sha256").update(bytes).digest("hex") }
}

function writeEvidence(cwd, filename, overrides = {}) {
  const absolutePath = path.join(cwd, filename)
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true })
  const document = {
    schemaVersion: 1,
    kind: "code-maintenance-result",
    status: "verified",
    verified: true,
    exitCode: 0,
    planSha256: PLAN_HASH,
    verificationSha256: "c".repeat(64),
    finalArtifactsSha256: "d".repeat(64),
    ...overrides,
    trust: { execution: "same-operation", ...overrides.trust },
  }
  const bytes = Buffer.from(JSON.stringify(document), "utf8")
  fs.writeFileSync(absolutePath, bytes)
  return { absolutePath, document, sha256: createHash("sha256").update(bytes).digest("hex") }
}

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

test("init refuses to overwrite any existing queue", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ task_id: "task-a", description: "original" }])])
  run(cwd, ["complete", SKILL, "task-a", "retained result"])
  const before = fs.readFileSync(loopPath(cwd), "utf8")

  const result = runResult(
    cwd,
    ["init", SKILL, JSON.stringify([{ task_id: "task-a", description: "replacement" }])],
    1
  )
  assertJsonError(result)
  assert.match(result.stdout, /ensure|reset/)
  assert.strictEqual(fs.readFileSync(loopPath(cwd), "utf8"), before)
})

test("ensure resumes without resetting outcomes and rejects a different plan or definition", (t) => {
  const cwd = useTempDir(t)
  const tasks = JSON.stringify([{ task_id: "task-a", description: "original" }])
  const plan = writePlan(cwd, SKILL)
  const otherPlan = writePlan(cwd, SKILL, { description: "different" }, "other-plan.json")
  const options = ["--plan", plan.absolutePath, "--max-attempts", "4", "--max-tasks", "3"]
  run(cwd, ["ensure", SKILL, tasks, ...options])
  run(cwd, ["complete", SKILL, "task-a", "trusted result"])
  run(cwd, ["add", SKILL, JSON.stringify({ task_id: "task-b", description: "supplement" })])
  const before = fs.readFileSync(loopPath(cwd), "utf8")

  const resumed = run(cwd, ["ensure", SKILL, tasks, ...options])
  assert.match(resumed, /already exists|no changes/i)
  assert.strictEqual(fs.readFileSync(loopPath(cwd), "utf8"), before)

  run(cwd, ["ensure", SKILL, tasks, "--plan", otherPlan.absolutePath], 1)
  assert.strictEqual(fs.readFileSync(loopPath(cwd), "utf8"), before)
  run(
    cwd,
    ["ensure", SKILL, JSON.stringify([{ task_id: "task-a", description: "changed" }]), ...options],
    1
  )
  assert.strictEqual(fs.readFileSync(loopPath(cwd), "utf8"), before)

  const state = loadState(cwd)
  assert.strictEqual(state.plan_sha256, plan.sha256)
  assert.deepStrictEqual(state.budget, { maxAttempts: 4, maxTasks: 3 })
  assert.strictEqual(state.tasks[0].status, "completed")
  assert.strictEqual(state.tasks[0].attempts, 0)
})

test("status --json distinguishes blocked, completed, and empty queues", (t) => {
  const cwd = useTempDir(t)
  const tasks = JSON.stringify([
    { task_id: "task-a", description: "blocked" },
    { task_id: "task-b", description: "done" },
  ])
  const plan = writePlan(cwd, SKILL)
  run(cwd, [
    "ensure",
    SKILL,
    tasks,
    "--plan",
    plan.absolutePath,
    "--max-attempts",
    "4",
    "--max-tasks",
    "3",
  ])
  run(cwd, [
    "fail",
    SKILL,
    "task-a",
    "--failure",
    JSON.stringify({ kind: "permanent", message: "denied" }),
  ])
  run(cwd, ["complete", SKILL, "task-b", "done"])

  const mixed = JSON.parse(run(cwd, ["status", SKILL, "--json"]))
  assert.strictEqual(mixed.noPending, true)
  assert.strictEqual(mixed.allRowsCompleted, false)
  assert.strictEqual(mixed.allRowsVerified, false)
  assert.deepStrictEqual(mixed.pendingTaskIds, [])
  assert.deepStrictEqual(mixed.blockedTaskIds, ["task-a"])
  assert.deepStrictEqual(mixed.budget, {
    maxAttempts: 4,
    maxTasks: 3,
    attemptsUsed: 1,
    tasksUsed: 2,
    exhausted: false,
  })

  run(cwd, ["init", "status-complete", JSON.stringify([{ description: "done" }])])
  run(cwd, ["complete", "status-complete", "1", "done"])
  const completed = JSON.parse(run(cwd, ["status", "status-complete", "--json"]))
  assert.strictEqual(completed.noPending, true)
  assert.strictEqual(completed.allRowsCompleted, true)
  assert.strictEqual(completed.allRowsVerified, false)

  run(cwd, ["init", "status-empty", "[]"])
  const empty = JSON.parse(run(cwd, ["status", "status-empty", "--json"]))
  assert.strictEqual(empty.noPending, true)
  assert.strictEqual(empty.allRowsCompleted, false)
  assert.strictEqual(empty.allRowsVerified, false)
})

test("permanent, interrupted, and cancelled failures block without a retry", (t) => {
  const cwd = useTempDir(t)
  for (const kind of ["permanent", "interrupted", "cancelled"]) {
    const skill = `failure-${kind}`
    run(cwd, [
      "init",
      skill,
      JSON.stringify([
        { task_id: "task-a", description: "stop" },
        { task_id: "task-b", description: "next" },
      ]),
    ])
    run(cwd, [
      "fail",
      skill,
      "task-a",
      "--failure",
      JSON.stringify({ kind, message: `${kind} outcome`, key: `${kind}-1` }),
    ])

    const state = loadState(cwd, skill)
    assert.strictEqual(state.tasks[0].status, "blocked")
    assert.strictEqual(state.tasks[0].attempts, 1)
    assert.strictEqual(state.tasks[0].blocked_reason, kind)
    assert.strictEqual(state.stats.retried, 0)
    assert.strictEqual(state.tasks[0].failure_history.length, 1)
    assert.strictEqual(state.tasks[0].failure_history[0].kind, kind)
    assert.strictEqual(JSON.parse(run(cwd, ["next", skill])).task_id, "task-b")
  }
})

test("a repeated failure key stops no-progress retries and retains bounded history", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ task_id: "task-a", description: "retry" }])])
  const failure = (key) =>
    run(cwd, [
      "fail",
      SKILL,
      "task-a",
      "--failure",
      JSON.stringify({ kind: "transient", message: "same check failed", key }),
    ])

  failure("check-a:exit-1:artifact-hash-a")
  assert.strictEqual(loadState(cwd).tasks[0].status, "pending")
  failure("check-a:exit-1:artifact-hash-a")

  const state = loadState(cwd)
  assert.strictEqual(state.tasks[0].status, "blocked")
  assert.strictEqual(state.tasks[0].attempts, 2)
  assert.strictEqual(state.tasks[0].blocked_reason, "repeated-failure")
  assert.strictEqual(state.stats.retried, 1)
  assert.deepStrictEqual(
    state.tasks[0].failure_history.map((entry) => [entry.attempt, entry.kind, entry.key]),
    [
      [1, "transient", "check-a:exit-1:artifact-hash-a"],
      [2, "transient", "check-a:exit-1:artifact-hash-a"],
    ]
  )
})

test("different failure keys keep the legacy three-attempt ceiling", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ task_id: "task-a", description: "retry" }])])
  for (const key of ["failure-a", "failure-b", "failure-c"]) {
    run(cwd, [
      "fail",
      SKILL,
      "task-a",
      "--failure",
      JSON.stringify({ kind: "transient", message: key, key }),
    ])
  }
  const state = loadState(cwd)
  assert.strictEqual(state.tasks[0].attempts, 3)
  assert.strictEqual(state.tasks[0].blocked_reason, "attempt-limit")
  assert.strictEqual(state.tasks[0].failure_history.length, 3)
  assert.strictEqual(state.stats.retried, 2)
})

test("an exhausted queue reports a budget error and resumes only after explicit review", (t) => {
  const cwd = useTempDir(t)
  const tasks = JSON.stringify([
    { task_id: "task-a", description: "first" },
    { task_id: "task-b", description: "second" },
  ])
  run(cwd, ["ensure", SKILL, tasks, "--max-attempts", "2", "--max-tasks", "2"])
  for (const taskId of ["task-a", "task-b"]) {
    run(cwd, [
      "fail",
      SKILL,
      taskId,
      "--failure",
      JSON.stringify({ kind: "transient", message: `${taskId} failed`, key: `${taskId}-1` }),
    ])
  }

  const exhausted = runResult(cwd, ["next", SKILL], 1)
  assert.match(exhausted.stdout, /BUDGET_EXHAUSTED/)
  assert.strictEqual(
    loadState(cwd).tasks.every((task) => task.status === "pending"),
    true
  )

  run(cwd, ["budget", SKILL, "--max-attempts", "2", "--reason", "not an increase"], 1)
  run(cwd, [
    "budget",
    SKILL,
    "--max-attempts",
    "4",
    "--max-tasks",
    "3",
    "--reason",
    "reviewed transient failures",
  ])
  assert.strictEqual(JSON.parse(run(cwd, ["next", SKILL])).task_id, "task-a")
  run(cwd, ["add", SKILL, JSON.stringify({ task_id: "task-c", description: "supersedes task-a" })])
  const beforeExtra = fs.readFileSync(loopPath(cwd), "utf8")
  run(cwd, ["add", SKILL, JSON.stringify({ task_id: "task-d", description: "over budget" })], 1)
  assert.strictEqual(fs.readFileSync(loopPath(cwd), "utf8"), beforeExtra)

  const state = loadState(cwd)
  assert.strictEqual(state.budget.attemptsUsed, undefined)
  assert.strictEqual(state.budget_history.at(-1).reason, "reviewed transient failures")
  assert.strictEqual(state.budget_history.at(-1).before.maxAttempts, 2)
  assert.strictEqual(state.budget_history.at(-1).after.maxAttempts, 4)
  const status = JSON.parse(run(cwd, ["status", SKILL, "--json"]))
  assert.strictEqual(status.budget.tasksUsed, 3)
  assert.strictEqual(status.budget.maxTasks, 3)
  assert.strictEqual(
    status.budget.exhausted,
    false,
    "maxTasks bounds additions, not existing pending work"
  )
})

test("verified evidence completes a plan-bound task idempotently", (t) => {
  const cwd = useTempDir(t)
  const plan = writePlan(cwd, SKILL)
  run(cwd, [
    "ensure",
    SKILL,
    JSON.stringify([{ task_id: "task-a", description: "verified" }]),
    "--plan",
    plan.absolutePath,
  ])
  const evidence = writeEvidence(cwd, ".omagents/code-maintenance/result-1.json", {
    planSha256: plan.sha256,
  })

  run(cwd, ["complete", SKILL, "task-a", "--evidence", evidence.absolutePath])
  const state = loadState(cwd)
  assert.strictEqual(state.tasks[0].status, "completed")
  assert.strictEqual(state.tasks[0].evidence.path, ".omagents/code-maintenance/result-1.json")
  assert.strictEqual(state.tasks[0].evidence.sha256, evidence.sha256)
  assert.strictEqual(state.tasks[0].evidence.planSha256, plan.sha256)
  assert.strictEqual(state.tasks[0].evidence.execution, "same-operation")
  assert.strictEqual(state.tasks[0].result, ".omagents/code-maintenance/result-1.json")
  assert.strictEqual(JSON.parse(run(cwd, ["status", SKILL, "--json"])).allRowsVerified, true)

  const before = fs.readFileSync(loopPath(cwd), "utf8")
  run(cwd, ["complete", SKILL, "task-a", "--evidence", evidence.absolutePath])
  assert.strictEqual(fs.readFileSync(loopPath(cwd), "utf8"), before)
})

test("wrong-plan, self-reported, offline, and failed evidence cannot complete a task", (t) => {
  const cwd = useTempDir(t)
  const variants = [
    ["wrong-plan", { planSha256: OTHER_PLAN_HASH }],
    ["self-reported", { status: "self-reported", verified: false }],
    ["offline", { trust: { execution: "offline-intake" } }],
    ["failed", { status: "failed", verified: false, exitCode: 1 }],
  ]
  for (const [name, overrides] of variants) {
    const skill = `evidence-${name}`
    const plan = writePlan(cwd, skill)
    run(cwd, [
      "ensure",
      skill,
      JSON.stringify([{ task_id: "task-a", description: name }]),
      "--plan",
      plan.absolutePath,
    ])
    const evidence = writeEvidence(cwd, `.omagents/code-maintenance/${name}.json`, {
      planSha256: plan.sha256,
      ...overrides,
    })
    run(cwd, ["complete", skill, "task-a", "--evidence", evidence.absolutePath], 1)
    assert.strictEqual(loadState(cwd, skill).tasks[0].status, "pending")
    assert.strictEqual(loadState(cwd, skill).tasks[0].evidence, undefined)
  }
})

test("failure metadata retains normalized evidence without treating it as completion", (t) => {
  const cwd = useTempDir(t)
  const plan = writePlan(cwd, SKILL)
  run(cwd, [
    "ensure",
    SKILL,
    JSON.stringify([{ task_id: "task-a", description: "failed" }]),
    "--plan",
    plan.absolutePath,
  ])
  const evidence = writeEvidence(cwd, ".omagents/code-maintenance/failed.json", {
    planSha256: plan.sha256,
    status: "failed",
    verified: false,
    exitCode: 1,
  })
  run(cwd, [
    "fail",
    SKILL,
    "task-a",
    "--failure",
    JSON.stringify({
      kind: "permanent",
      message: "check failed",
      key: "check-1",
      evidence: evidence.absolutePath,
    }),
  ])

  const task = loadState(cwd).tasks[0]
  assert.strictEqual(task.status, "blocked")
  assert.strictEqual(
    task.failure_history[0].evidence.path,
    ".omagents/code-maintenance/failed.json"
  )
  assert.strictEqual(task.failure_history[0].evidence.status, "failed")
  assert.strictEqual(task.failure_history[0].evidence.sha256, evidence.sha256)
  assert.strictEqual(JSON.parse(run(cwd, ["status", SKILL, "--json"])).allRowsVerified, false)
})

test("structured failures reject invalid metadata and evidence outside the project", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ task_id: "task-a", description: "safe" }])])
  const before = fs.readFileSync(loopPath(cwd), "utf8")
  const invalid = [
    { kind: "transient", message: "bad evidence", evidence: 42 },
    { kind: "unknown", message: "bad kind" },
    { kind: "transient", message: " " },
  ]
  for (const metadata of invalid) {
    const result = runResult(
      cwd,
      ["fail", SKILL, "task-a", "--failure", JSON.stringify(metadata)],
      1
    )
    assertJsonError(result)
    assert.strictEqual(fs.readFileSync(loopPath(cwd), "utf8"), before)
  }

  const outside = writeEvidence(cwd, `../${path.basename(cwd)}-outside.json`)
  t.after(() => fs.rmSync(outside.absolutePath, { force: true }))
  const result = runResult(
    cwd,
    [
      "fail",
      SKILL,
      "task-a",
      "--failure",
      JSON.stringify({ kind: "permanent", message: "outside", evidence: outside.absolutePath }),
    ],
    1
  )
  assertJsonError(result)
  assert.strictEqual(fs.readFileSync(loopPath(cwd), "utf8"), before)
})

test("changed evidence bytes and malformed evidence state fail closed", (t) => {
  const cwd = useTempDir(t)
  const plan = writePlan(cwd, SKILL)
  run(cwd, [
    "ensure",
    SKILL,
    JSON.stringify([{ task_id: "task-a", description: "verified" }]),
    "--plan",
    plan.absolutePath,
  ])
  const evidence = writeEvidence(cwd, ".omagents/code-maintenance/result.json", {
    planSha256: plan.sha256,
  })
  run(cwd, ["complete", SKILL, "task-a", "--evidence", evidence.absolutePath])
  const before = fs.readFileSync(loopPath(cwd), "utf8")

  fs.writeFileSync(
    evidence.absolutePath,
    JSON.stringify({ ...evidence.document, status: "failed" })
  )
  const changed = runResult(
    cwd,
    ["complete", SKILL, "task-a", "--evidence", evidence.absolutePath],
    1
  )
  assertJsonError(changed)
  assert.strictEqual(fs.readFileSync(loopPath(cwd), "utf8"), before)

  const state = loadState(cwd)
  state.tasks[0].evidence = null
  fs.writeFileSync(loopPath(cwd), JSON.stringify(state))
  const malformed = runResult(cwd, ["status", SKILL, "--json"], 1)
  assertJsonError(malformed)
})

test("next is a read operation, not a concurrent claim", (t) => {
  const cwd = useTempDir(t)
  run(cwd, ["init", SKILL, JSON.stringify([{ task_id: "task-a", description: "shared read" }])])
  assert.strictEqual(JSON.parse(run(cwd, ["next", SKILL])).task_id, "task-a")
  assert.strictEqual(JSON.parse(run(cwd, ["next", SKILL])).task_id, "task-a")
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
