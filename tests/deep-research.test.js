import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const ROOT = path.resolve(import.meta.dirname, "..")
const PYTHON_SETTING = process.env.OMAGENTS_TEST_PYTHON || "python3"
const PYTHON =
  PYTHON_SETTING.includes("/") || PYTHON_SETTING.includes("\\")
    ? path.resolve(ROOT, PYTHON_SETTING)
    : PYTHON_SETTING
const SCRIPTS = path.join(ROOT, "packages", "core", "skills", "deep-research", "scripts")
const LEGACY_CONSOLE = {
  PYTHONIOENCODING: "cp1252",
  ...(process.platform === "win32"
    ? { PYTHONUTF8: "0", PYTHONCOERCECLOCALE: "0", LC_ALL: "C" }
    : {}),
}
const PRE_RESEARCH = path.join(SCRIPTS, "pre_research.py")
const DEEP_RESEARCH = path.join(SCRIPTS, "deep_research.py")
const LOOP_ENGINE = path.join(
  ROOT,
  "packages",
  "core",
  "skills",
  "_shared",
  "scripts",
  "loop_engine.py"
)

function makeProject(t) {
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omagents-research-")))
  let project = temporary
  if (process.platform === "win32") {
    const resolved = spawnSync(
      PYTHON,
      ["-c", "import os, sys; print(os.path.realpath(sys.argv[1]))", temporary],
      { encoding: "utf-8" }
    )
    assert.strictEqual(resolved.status, 0, resolved.stderr)
    project = resolved.stdout.trim()
  }
  t.after(() => fs.rmSync(project, { recursive: true, force: true }))
  return project
}

function runPython(script, args, cwd, expectedStatus = 0, environment = {}) {
  const env = { ...process.env }
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  const result = spawnSync(PYTHON, [script, ...args], {
    cwd,
    encoding: "utf-8",
    env,
  })
  if (expectedStatus !== null) {
    assert.strictEqual(
      result.status,
      expectedStatus,
      `Python command failed (${result.status}): ${result.stdout}\n${result.stderr}\n${result.error?.message || ""}`
    )
  }
  assert.ifError(result.error)
  return result
}

function makeDirectorySymlink(t, target, link) {
  fs.mkdirSync(path.dirname(link), { recursive: true })
  try {
    fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir")
    return true
  } catch (error) {
    if (["EPERM", "EACCES", "ENOSYS", "EOPNOTSUPP"].includes(error.code)) {
      t.skip(`Directory symlinks are unavailable: ${error.message}`)
      return false
    }
    throw error
  }
}

function runDir(project) {
  const parent = path.join(project, ".omagents", "deep-research")
  const entries = fs.readdirSync(parent)
  assert.strictEqual(entries.length, 1, `Expected one run in ${parent}`)
  return path.join(parent, entries[0])
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2), "utf-8")
}

function preFinding() {
  return {
    task_id: "pre-1",
    candidates: ["A", "B", "C", "D", "E"].map((name) => ({
      name,
      vendor: "Test",
      note: `${name} note`,
      source: `https://example.com/${name}`,
    })),
    sources: ["https://example.com/A", "https://example.com/B", "https://example.com/C"],
    summary: "Landscape summary",
  }
}

function dispatchFrom(output) {
  const normalized = output.replaceAll("\r\n", "\n")
  const start = normalized.lastIndexOf('{\n  "action"')
  assert.notStrictEqual(start, -1, `No dispatch JSON in output:\n${output}`)
  return JSON.parse(normalized.slice(start))
}

function shellRoundTrip(quoted) {
  if (process.platform === "win32") {
    return spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::Out.Write(${quoted})`,
      ],
      { encoding: "utf-8" }
    )
  }
  return spawnSync("/bin/sh", ["-c", `printf '%s' ${quoted}`], { encoding: "utf-8" })
}

test("dispatch parser accepts Windows CRLF output", () => {
  const dispatch = dispatchFrom(
    'Phase 1: Creating research plan...\r\n{\r\n  "action": "dispatch_subagent",\r\n  "run_id": "windows-crlf",\r\n  "tasks": []\r\n}\r\n'
  )
  assert.equal(dispatch.action, "dispatch_subagent")
  assert.equal(dispatch.run_id, "windows-crlf")
})

test("Python research layout resolver", () => {
  const result = spawnSync(
    PYTHON,
    ["-m", "unittest", "discover", "-s", "tests", "-p", "deep_research_*_test.py", "-v"],
    { cwd: ROOT, stdio: "inherit" }
  )

  assert.strictEqual(result.status, 0, result.error?.message)
})

test("test_pre_research_uses_internal_state_and_namespaced_loop", (t) => {
  const project = makeProject(t)
  const workspace = path.join(project, "topic")

  runPython(PRE_RESEARCH, ["init", "--query", "AI agents", "--workspace", "topic"], project)

  const internal = runDir(project)
  const runId = path.basename(internal)
  const queue = path.join(project, ".omagents", "loops", `deep-research-pre-${runId}`, "tasks.json")
  assert.ok(fs.existsSync(path.join(internal, "state", "pre_research_state.json")))
  assert.ok(fs.existsSync(queue))
  assert.ok(!fs.existsSync(path.join(workspace, "pre_research_state.json")))
  assert.ok(!fs.existsSync(path.join(workspace, "pre_findings")))

  const next = JSON.parse(runPython(PRE_RESEARCH, ["next", "-w", "topic"], project).stdout)
  assert.strictEqual(next.task_id, "pre-1")
  writeJson(path.join(internal, "pre_findings", "pre-1.json"), preFinding())
  runPython(PRE_RESEARCH, ["complete", "pre-1", "-w", "topic"], project)

  const evaluation = JSON.parse(
    runPython(PRE_RESEARCH, ["evaluate", "-w", "topic"], project).stdout
  )
  assert.strictEqual(evaluation.should_continue, false)
  runPython(PRE_RESEARCH, ["finalize", "-w", "topic"], project)

  const consolidated = JSON.parse(
    fs.readFileSync(path.join(internal, "pre_research.json"), "utf-8")
  )
  assert.strictEqual(consolidated.candidates.length, 5)
  assert.strictEqual(consolidated.summary, "Landscape summary")
  assert.ok(!fs.existsSync(path.join(workspace, "pre_research.json")))
  assert.ok(!fs.existsSync(path.join(workspace, "pre_findings")))
})

test("test_two_pre_research_runs_have_independent_queues", (t) => {
  const project = makeProject(t)
  for (const [workspace, query] of [
    ["alpha", "Alpha landscape"],
    ["beta", "Beta landscape"],
  ]) {
    runPython(PRE_RESEARCH, ["init", "--query", query, "--workspace", workspace], project)
  }

  const alpha = JSON.parse(runPython(PRE_RESEARCH, ["next", "-w", "alpha"], project).stdout)
  const beta = JSON.parse(runPython(PRE_RESEARCH, ["next", "-w", "beta"], project).stdout)
  assert.match(alpha.description, /Alpha landscape/)
  assert.match(beta.description, /Beta landscape/)

  const runsParent = path.join(project, ".omagents", "deep-research")
  const runIds = fs.readdirSync(runsParent)
  assert.strictEqual(runIds.length, 2)
  for (const runId of runIds) {
    assert.ok(
      fs.existsSync(
        path.join(project, ".omagents", "loops", `deep-research-pre-${runId}`, "tasks.json")
      )
    )
  }
})

test("pre-research loop commands reuse the recovered project root from a nested cwd", (t) => {
  const project = makeProject(t)
  const workspace = path.join(project, "topic")
  runPython(PRE_RESEARCH, ["init", "--query", "Nested landscape", "--workspace", "topic"], project)

  const internal = runDir(project)
  const runId = path.basename(internal)
  const queuePath = path.join(
    project,
    ".omagents",
    "loops",
    `deep-research-pre-${runId}`,
    "tasks.json"
  )
  const nested = path.join(project, "caller", "nested")
  fs.mkdirSync(nested, { recursive: true })

  const first = JSON.parse(runPython(PRE_RESEARCH, ["next", "-w", workspace], nested).stdout)
  assert.ok(first, "The original pre-research queue should be found from a nested cwd")
  assert.strictEqual(first.task_id, "pre-1")
  assert.match(runPython(PRE_RESEARCH, ["status", "-w", workspace], nested).stdout, /Total: 1/)

  writeJson(path.join(internal, "pre_findings", "pre-1.json"), {
    task_id: "pre-1",
    candidates: [],
    sources: [],
    summary: "",
  })
  runPython(PRE_RESEARCH, ["complete", "pre-1", "-w", workspace], nested)
  let queue = JSON.parse(fs.readFileSync(queuePath, "utf-8"))
  assert.strictEqual(queue.tasks[0].status, "completed")

  const evaluation = JSON.parse(
    runPython(PRE_RESEARCH, ["evaluate", "-w", workspace], nested).stdout
  )
  assert.strictEqual(evaluation.should_continue, true)
  queue = JSON.parse(fs.readFileSync(queuePath, "utf-8"))
  assert.ok(queue.tasks.some((task) => task.task_id === "pre-2" && task.status === "pending"))
  const second = JSON.parse(runPython(PRE_RESEARCH, ["next", "-w", workspace], nested).stdout)
  assert.strictEqual(second.task_id, "pre-2")

  runPython(PRE_RESEARCH, ["finalize", "-w", workspace], nested)
  assert.ok(fs.existsSync(path.join(internal, "pre_research.json")))
  assert.ok(!fs.existsSync(queuePath))

  runPython(PRE_RESEARCH, ["init", "--query", "Nested landscape", "--workspace", workspace], nested)
  queue = JSON.parse(fs.readFileSync(queuePath, "utf-8"))
  assert.strictEqual(queue.tasks[0].task_id, "pre-1")
  assert.strictEqual(queue.tasks[0].status, "pending")
  const checkpoint = JSON.parse(
    fs.readFileSync(path.join(internal, "state", "pre_research_state.json"), "utf-8")
  )
  assert.strictEqual(checkpoint.workspace, workspace)
  assert.ok(path.isAbsolute(checkpoint.workspace))
  assert.ok(!fs.existsSync(path.join(nested, ".omagents")))
})

test("test_pre_research_supports_unicode_workspace_with_spaces", (t) => {
  const project = makeProject(t)
  const workspace = "研究 topic with spaces"
  const query = "边缘计算 2026"
  const runWithLegacyConsole = (args) => runPython(PRE_RESEARCH, args, project, 0, LEGACY_CONSOLE)

  runWithLegacyConsole(["init", "--query", query, "--workspace", workspace])
  const next = JSON.parse(runWithLegacyConsole(["next", "-w", workspace]).stdout)
  assert.match(next.description, /边缘计算 2026/)

  const internal = runDir(project)
  writeJson(path.join(internal, "pre_findings", "pre-1.json"), preFinding())
  runWithLegacyConsole(["complete", "pre-1", "-w", workspace])
  runWithLegacyConsole(["finalize", "-w", workspace])
  const consolidated = JSON.parse(
    fs.readFileSync(path.join(internal, "pre_research.json"), "utf-8")
  )
  assert.strictEqual(consolidated.query, query)
  assert.ok(fs.existsSync(path.join(project, workspace)))
})

test("test_legacy_pre_research_uses_original_loop_key", (t) => {
  const project = makeProject(t)
  const workspace = path.join(project, "legacy")
  fs.mkdirSync(workspace)
  writeJson(path.join(workspace, "pre_research_state.json"), {
    query: "Legacy",
    max_pre_loops: 2,
  })

  runPython(PRE_RESEARCH, ["init", "--query", "Legacy", "--workspace", "legacy"], project)

  assert.ok(fs.existsSync(path.join(workspace, "pre_research_state.json")))
  assert.ok(
    fs.existsSync(path.join(project, ".omagents", "loops", "deep-research-pre", "tasks.json"))
  )
  assert.ok(!fs.existsSync(path.join(project, ".omagents", "deep-research")))
})

test("test_plan_and_run_all_keep_internal_files_out_of_workspace", (t) => {
  const project = makeProject(t)

  runPython(
    DEEP_RESEARCH,
    ["plan", "--query", "Standalone plan", "--workspace", "standalone"],
    project
  )
  const standaloneRun = runDir(project)
  const standaloneWorkspace = path.join(project, "standalone")
  assert.ok(fs.existsSync(path.join(standaloneRun, "plan.json")))
  assert.ok(!fs.existsSync(path.join(standaloneWorkspace, "plan.json")))
  assert.ok(!fs.existsSync(path.join(standaloneWorkspace, "provenance.jsonl")))

  const result = runPython(
    DEEP_RESEARCH,
    ["run-all", "--query", "Pipeline", "--workspace", "pipeline", "--skip-pre-research"],
    project
  )
  const dispatch = dispatchFrom(result.stdout)
  const pipelineWorkspace = path.join(project, "pipeline")
  const pipelineRun = path.join(project, ".omagents", "deep-research", dispatch.run_id)

  assert.strictEqual(dispatch.workspace, pipelineWorkspace)
  assert.strictEqual(dispatch.run_id, path.basename(pipelineRun))
  assert.strictEqual(dispatch.findings_dir, path.join(pipelineRun, "findings"))
  assert.ok(path.isAbsolute(dispatch.findings_dir))
  assert.ok(fs.existsSync(path.join(pipelineRun, "state", "orchestration_state.json")))
  assert.ok(
    fs.existsSync(
      path.join(project, ".omagents", "loops", `deep-research-${dispatch.run_id}`, "tasks.json")
    )
  )
  assert.ok(!fs.existsSync(path.join(pipelineWorkspace, "plan.json")))
  assert.ok(!fs.existsSync(path.join(pipelineWorkspace, "orchestration_state.json")))
})

test("test_two_main_research_runs_have_independent_queues", (t) => {
  const project = makeProject(t)
  const dispatches = []

  for (const workspace of ["main-a", "main-b"]) {
    const result = runPython(
      DEEP_RESEARCH,
      [
        "run-all",
        "--query",
        `Research ${workspace}`,
        "--workspace",
        workspace,
        "--skip-pre-research",
      ],
      project
    )
    dispatches.push(dispatchFrom(result.stdout))
  }

  assert.notStrictEqual(dispatches[0].run_id, dispatches[1].run_id)
  for (const dispatch of dispatches) {
    assert.ok(
      fs.existsSync(
        path.join(project, ".omagents", "loops", `deep-research-${dispatch.run_id}`, "tasks.json")
      )
    )
  }
})

test("absolute workspaces resume and package the exact original run from a nested cwd", (t) => {
  const project = makeProject(t)
  const workspaces = [path.join(project, "one", "topic"), path.join(project, "two", "topic")]
  const dispatches = workspaces.map((workspace, index) =>
    dispatchFrom(
      runPython(
        DEEP_RESEARCH,
        [
          "run-all",
          "--query",
          `Same-name run ${index}`,
          "--workspace",
          workspace,
          "--skip-pre-research",
        ],
        project
      ).stdout
    )
  )
  assert.notStrictEqual(dispatches[0].run_id, dispatches[1].run_id)
  assert.ok(dispatches.every((dispatch) => dispatch.run_id.startsWith("topic-")))

  const runDirs = dispatches.map((dispatch) =>
    path.join(project, ".omagents", "deep-research", dispatch.run_id)
  )
  const planBytes = runDirs.map((runDir) => fs.readFileSync(path.join(runDir, "plan.json")))
  const nested = path.join(project, "caller", "nested", "cwd")
  fs.mkdirSync(nested, { recursive: true })

  const resumed = dispatchFrom(
    runPython(DEEP_RESEARCH, ["run-all", "--resume", "--workspace", workspaces[0]], nested).stdout
  )
  assert.strictEqual(resumed.run_id, dispatches[0].run_id)
  assert.notStrictEqual(resumed.run_id, dispatches[1].run_id)
  assert.strictEqual(resumed.tasks[0].output_path, dispatches[0].tasks[0].output_path)
  assert.ok(!fs.existsSync(path.join(nested, ".omagents")))

  runPython(DEEP_RESEARCH, ["package", "--workspace", workspaces[0]], nested)
  const manifestPath = path.join(runDirs[0], "artifacts", "package.json")
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"))
  assert.strictEqual(manifest.run_id, dispatches[0].run_id)
  assert.strictEqual(manifest.query, "Same-name run 0")
  assert.strictEqual(manifest.workspace, "one/topic")
  assert.ok(!fs.existsSync(path.join(runDirs[1], "artifacts", "package.json")))
  runDirs.forEach((runDir, index) => {
    assert.deepStrictEqual(fs.readFileSync(path.join(runDir, "plan.json")), planBytes[index])
  })
  assert.ok(!fs.existsSync(path.join(nested, ".omagents")))
})

test("nested resume initializes the main loop in the recovered project root", (t) => {
  const project = makeProject(t)
  const workspace = path.join(project, "topic")
  runPython(DEEP_RESEARCH, ["plan", "--query", "Nested planning", "--workspace", "topic"], project)
  const internal = runDir(project)
  const runId = path.basename(internal)
  writeJson(path.join(internal, "state", "orchestration_state.json"), {
    phase: "planning",
    loop: 0,
    query: "Nested planning",
    template: "survey",
    workspace,
    run_id: runId,
    started_at: "2026-01-01T00:00:00+00:00",
  })
  const nested = path.join(project, "caller", "nested")
  fs.mkdirSync(nested, { recursive: true })

  const resumed = dispatchFrom(
    runPython(DEEP_RESEARCH, ["run-all", "--resume", "--workspace", workspace], nested).stdout
  )
  assert.strictEqual(resumed.run_id, runId)
  for (const dispatch of resumed.dispatches || [resumed]) {
    assert.strictEqual(dispatch.cwd, project)
  }
  assert.ok(
    fs.existsSync(path.join(project, ".omagents", "loops", `deep-research-${runId}`, "tasks.json"))
  )
  assert.ok(!fs.existsSync(path.join(nested, ".omagents")))
})

test("test_resume_without_state_fails_without_creating_run", (t) => {
  const project = makeProject(t)
  const result = runPython(
    DEEP_RESEARCH,
    ["run-all", "--resume", "--workspace", "missing"],
    project,
    1
  )

  assert.match(
    `${result.stdout}\n${result.stderr}`,
    /no orchestration checkpoint found for --resume/
  )
  assert.ok(!fs.existsSync(path.join(project, ".omagents", "deep-research")))
})

test("test_report_reads_new_derived_paths_and_legacy_root_fallback", (t) => {
  const project = makeProject(t)
  const gap = (itemId) => ({
    overall_coverage: 0.5,
    gaps: [
      {
        item_id: itemId,
        field_id: "field-1",
        reason: "sentinel",
        severity: "high",
      },
    ],
    new_tasks: [],
    should_continue: false,
  })

  runPython(
    DEEP_RESEARCH,
    ["plan", "--query", "New derived", "--workspace", "new-derived"],
    project
  )
  const internal = runDir(project)
  writeJson(path.join(internal, "artifacts", "gap_report.json"), gap("NEW_GAP"))
  runPython(DEEP_RESEARCH, ["report", "--workspace", "new-derived"], project)

  const newWorkspace = path.join(project, "new-derived")
  const newReport = fs.readFileSync(path.join(newWorkspace, "report.md"), "utf-8")
  assert.match(newReport, /NEW_GAP/)
  assert.ok(!fs.existsSync(path.join(newWorkspace, "provenance.jsonl")))
  assert.ok(fs.existsSync(path.join(internal, "logs", "provenance.jsonl")))

  const legacyWorkspace = path.join(project, "legacy-derived")
  fs.mkdirSync(legacyWorkspace)
  writeJson(path.join(legacyWorkspace, "plan.json"), {})
  runPython(
    DEEP_RESEARCH,
    ["plan", "--query", "Legacy derived", "--workspace", "legacy-derived"],
    project
  )
  writeJson(path.join(legacyWorkspace, "gap_report.json"), gap("LEGACY_ROOT_GAP"))
  runPython(DEEP_RESEARCH, ["report", "--workspace", "legacy-derived"], project)

  const legacyReport = fs.readFileSync(path.join(legacyWorkspace, "report.md"), "utf-8")
  assert.match(legacyReport, /LEGACY_ROOT_GAP/)
  assert.ok(!fs.existsSync(path.join(legacyWorkspace, "logs", "provenance.jsonl")))
})

test("test_completed_run_separates_deliverables_and_internal_artifacts", (t) => {
  const project = makeProject(t)
  const workspace = path.join(project, "complete")

  runPython(DEEP_RESEARCH, ["plan", "--query", "Complete run", "--workspace", "complete"], project)
  const internal = runDir(project)
  const runId = path.basename(internal)
  const planPath = path.join(internal, "plan.json")
  const plan = JSON.parse(fs.readFileSync(planPath, "utf-8"))
  plan.tasks = []
  plan.config.max_research_loops = 0
  writeJson(planPath, plan)
  runPython(LOOP_ENGINE, ["init", `deep-research-${runId}`, "[]"], project)
  writeJson(path.join(internal, "state", "orchestration_state.json"), {
    phase: "dispatch",
    loop: 0,
    query: "Complete run",
    template: "survey",
    workspace,
    run_id: runId,
    started_at: "2026-01-01T00:00:00+00:00",
  })

  runPython(DEEP_RESEARCH, ["run-all", "--resume", "--workspace", "complete"], project)
  const checkpoint = JSON.parse(
    fs.readFileSync(path.join(internal, "state", "orchestration_state.json"), "utf-8")
  )
  assert.strictEqual(checkpoint.phase, "auditing")

  const custom = new Map([
    ["summary.md", "# Custom summary\n"],
    ["execution_roadmap.md", "# Custom roadmap\n"],
    ["tco_model.md", "# Custom TCO\n"],
  ])
  for (const [name, content] of custom) {
    fs.writeFileSync(path.join(workspace, name), content, "utf-8")
  }

  runPython(DEEP_RESEARCH, ["run-all", "--resume", "--workspace", "complete"], project)

  for (const name of [
    "plan.json",
    "findings",
    "pre_findings",
    "artifacts",
    "orchestration_state.json",
    "pre_research_state.json",
    "provenance.jsonl",
  ]) {
    assert.ok(!fs.existsSync(path.join(workspace, name)), `Leaked ${name}`)
  }
  for (const name of ["report.md", "README.md", ...custom.keys()]) {
    assert.ok(fs.existsSync(path.join(workspace, name)), `Missing ${name}`)
  }
  for (const relative of [
    "artifacts/findings_merged.json",
    "artifacts/gap_report.json",
    "artifacts/audit_report.json",
    "artifacts/report_raw.md",
    "artifacts/package.json",
    "state/orchestration_state.json",
    "logs/provenance.jsonl",
  ]) {
    assert.ok(fs.existsSync(path.join(internal, relative)), `Missing ${relative}`)
  }

  const publicFiles = []
  const collectFiles = (directory, prefix = "") => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const relative = path.join(prefix, entry.name)
      if (entry.isDirectory()) {
        collectFiles(path.join(directory, entry.name), relative)
      } else {
        publicFiles.push(relative)
      }
    }
  }
  collectFiles(workspace)
  assert.deepStrictEqual(publicFiles.sort(), [
    "README.md",
    "execution_roadmap.md",
    "report.md",
    "summary.md",
    "tco_model.md",
  ])

  const manifest = JSON.parse(
    fs.readFileSync(path.join(internal, "artifacts", "package.json"), "utf-8")
  )
  assert.strictEqual(manifest.deliverables.report, "report.md")
  assert.strictEqual(manifest.deliverables.summary, "summary.md")
  assert.ok(manifest.files.plan)

  const readme = fs.readFileSync(path.join(workspace, "README.md"), "utf-8")
  assert.ok(!readme.includes(".omagents"))
  const links = [...readme.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map((match) => match[1])
  assert.strictEqual(links.length, 4, `README:\n${readme}`)
  for (const link of links) {
    assert.ok(!link.startsWith(".."), `Internal link exposed: ${link}`)
    assert.ok(fs.existsSync(path.resolve(workspace, link)), `Broken link ${link}`)
  }
  for (const [name, content] of custom) {
    assert.strictEqual(fs.readFileSync(path.join(workspace, name), "utf-8"), content)
  }
})

test("test_legacy_package_readme_links_resolve_from_artifacts", (t) => {
  const project = makeProject(t)
  const workspace = path.join(project, "legacy-package")
  fs.mkdirSync(workspace)
  writeJson(path.join(workspace, "plan.json"), {})
  runPython(
    DEEP_RESEARCH,
    ["plan", "--query", "Legacy package", "--workspace", "legacy-package"],
    project
  )
  fs.writeFileSync(path.join(workspace, "report.md"), "# Legacy report\n", "utf-8")
  fs.mkdirSync(path.join(workspace, "findings"), { recursive: true })

  runPython(DEEP_RESEARCH, ["package", "--workspace", "legacy-package"], project)

  const readmePath = path.join(workspace, "artifacts", "README.md")
  assert.ok(fs.existsSync(readmePath))
  assert.ok(!fs.existsSync(path.join(workspace, "README.md")))
  const readme = fs.readFileSync(readmePath, "utf-8")
  const links = [...readme.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map((match) => match[1])
  assert.ok(
    links.some((link) => link.startsWith("../")),
    `Legacy README:\n${readme}`
  )
  for (const link of links) {
    assert.ok(
      fs.existsSync(path.resolve(path.dirname(readmePath), link)),
      `Broken legacy link ${link}`
    )
  }
})

test("test_default_and_ancestor_workspaces_are_rejected_before_writes", (t) => {
  const project = makeProject(t)
  const originalReadme = "# Existing project readme\n"
  fs.writeFileSync(path.join(project, "README.md"), originalReadme, "utf-8")

  const defaultResult = runPython(
    DEEP_RESEARCH,
    ["plan", "--query", "Default workspace"],
    project,
    1
  )
  assert.match(`${defaultResult.stdout}\n${defaultResult.stderr}`, /separate child workspace/)
  assert.strictEqual(fs.readFileSync(path.join(project, "README.md"), "utf-8"), originalReadme)
  assert.ok(!fs.existsSync(path.join(project, ".omagents")))
  assert.ok(!fs.existsSync(path.join(project, "plan.json")))

  const nested = path.join(project, "nested")
  fs.mkdirSync(nested)
  const ancestorResult = runPython(
    DEEP_RESEARCH,
    ["plan", "--query", "Ancestor workspace", "--workspace", ".."],
    nested,
    1
  )
  assert.match(`${ancestorResult.stdout}\n${ancestorResult.stderr}`, /separate child workspace/)
  assert.ok(!fs.existsSync(path.join(nested, ".omagents")))
})

for (const targetKind of ["run", "run-child", "loops", "loops-child"]) {
  test(`internal ${targetKind} workspace is rejected before legacy markers or writes`, (t) => {
    const project = makeProject(t)
    runPython(DEEP_RESEARCH, ["plan", "--query", "Protected plan", "--workspace", "topic"], project)
    const internal = runDir(project)
    const originalPlanPath = path.join(internal, "plan.json")
    const originalPlan = fs.readFileSync(originalPlanPath)
    const loopRoot = path.join(project, ".omagents", "loops")
    const targets = {
      run: internal,
      "run-child": path.join(internal, "nested", "public"),
      loops: loopRoot,
      "loops-child": path.join(loopRoot, "deep-research-demo", "public"),
    }
    const target = targets[targetKind]
    fs.mkdirSync(target, { recursive: true })
    const targetPlanPath = path.join(target, "plan.json")
    if (targetPlanPath !== originalPlanPath) {
      fs.writeFileSync(targetPlanPath, '{"legacy":true}\n', "utf-8")
    }
    const targetPlan = fs.readFileSync(targetPlanPath)

    const result = runPython(
      DEEP_RESEARCH,
      ["plan", "--query", "Must not overwrite", "--workspace", target],
      project,
      1
    )

    assert.match(
      `${result.stdout}\n${result.stderr}`,
      /internal run or loop storage|separate child workspace/
    )
    assert.deepStrictEqual(fs.readFileSync(originalPlanPath), originalPlan)
    assert.deepStrictEqual(fs.readFileSync(targetPlanPath), targetPlan)
    assert.deepStrictEqual(fs.readdirSync(path.join(project, ".omagents", "deep-research")), [
      path.basename(internal),
    ])
  })
}

const SYMLINK_OVERLAP_CASES = [
  [".omagents", "run"],
  [".omagents", "run-child"],
  [".omagents", "loops"],
  [".omagents", "loops-child"],
  ["deep-research", "run"],
  ["deep-research", "run-child"],
  ["loops", "loops"],
  ["loops", "loops-child"],
]

for (const [containerKind, targetKind] of SYMLINK_OVERLAP_CASES) {
  test(`symlinked ${containerKind} rejects internal ${targetKind} workspace without mutation`, (t) => {
    const project = makeProject(t)
    const physical = makeProject(t)
    const linkTarget = path.join(physical, `${containerKind.replaceAll(".", "")}-target`)
    fs.mkdirSync(linkTarget, { recursive: true })
    const link =
      containerKind === ".omagents"
        ? path.join(project, ".omagents")
        : path.join(project, ".omagents", containerKind)
    if (!makeDirectorySymlink(t, linkTarget, link)) return

    runPython(
      DEEP_RESEARCH,
      ["run-all", "--query", "Protected plan", "--workspace", "topic", "--skip-pre-research"],
      project
    )
    const internal = runDir(project)
    const runId = path.basename(internal)
    const originalPlanPath = path.join(internal, "plan.json")
    const originalQueuePath = path.join(
      project,
      ".omagents",
      "loops",
      `deep-research-${runId}`,
      "tasks.json"
    )
    const loopRoot = path.join(project, ".omagents", "loops")
    const targets = {
      run: internal,
      "run-child": path.join(internal, "nested", "public"),
      loops: loopRoot,
      "loops-child": path.join(loopRoot, "deep-research-demo", "public"),
    }
    const target = targets[targetKind]
    fs.mkdirSync(target, { recursive: true })
    const targetPlanPath = path.join(target, "plan.json")
    if (targetPlanPath !== originalPlanPath) {
      fs.writeFileSync(targetPlanPath, '{"legacy":"symlink-target"}\n', "utf-8")
    }
    const protectedPaths = [...new Set([originalPlanPath, targetPlanPath, originalQueuePath])]
    const originalBytes = new Map(protectedPaths.map((file) => [file, fs.readFileSync(file)]))

    const result = runPython(
      DEEP_RESEARCH,
      ["plan", "--query", "Must not overwrite", "--workspace", target],
      project,
      null
    )

    for (const [file, bytes] of originalBytes) {
      assert.deepStrictEqual(fs.readFileSync(file), bytes, `${file} was modified`)
    }
    assert.notStrictEqual(
      result.status,
      0,
      `Internal symlink target was accepted:\n${result.stdout}\n${result.stderr}`
    )
    assert.match(
      `${result.stdout}\n${result.stderr}`,
      /internal run or loop storage|separate child workspace/
    )
  })
}

test("legitimate non-overlapping symlinked public workspace remains supported", (t) => {
  const project = makeProject(t)
  const physical = makeProject(t)
  const publicTarget = path.join(physical, "public-target")
  fs.mkdirSync(publicTarget)
  const workspaceLink = path.join(project, "linked-workspace")
  if (!makeDirectorySymlink(t, publicTarget, workspaceLink)) return

  runPython(
    DEEP_RESEARCH,
    ["plan", "--query", "Legitimate linked workspace", "--workspace", workspaceLink],
    project
  )

  const internal = runDir(project)
  const plan = JSON.parse(fs.readFileSync(path.join(internal, "plan.json"), "utf-8"))
  assert.strictEqual(plan.query, "Legitimate linked workspace")
  assert.ok(!fs.existsSync(path.join(publicTarget, "plan.json")))
})

test("symlink followed by dot-dot selects the physical workspace without overwriting its lexical parent", (t) => {
  const base = makeProject(t)
  const project = path.join(base, "project")
  const control = path.join(base, "control")
  const external = path.join(base, "external")
  const linkTarget = path.join(external, "child")
  fs.mkdirSync(project)
  fs.mkdirSync(control)
  fs.mkdirSync(linkTarget, { recursive: true })
  const workspaceLink = path.join(project, "link")
  if (!makeDirectorySymlink(t, linkTarget, workspaceLink)) return
  const protectedPlanPath = path.join(project, "plan.json")
  const protectedPlan = Buffer.from('{"query":"protected-legacy"}\n', "utf-8")
  fs.writeFileSync(protectedPlanPath, protectedPlan)

  runPython(DEEP_RESEARCH, ["plan", "--query", "Direct external", "--workspace", external], control)
  const directRunId = path.basename(runDir(control))
  const spelledWorkspace = workspaceLink + path.sep + ".."
  const result = runPython(
    DEEP_RESEARCH,
    ["plan", "--query", "WRONG_WORKSPACE_WRITE", "--workspace", spelledWorkspace],
    project,
    null
  )

  const actualProtectedPlan = fs.readFileSync(protectedPlanPath)
  assert.ok(
    actualProtectedPlan.equals(protectedPlan),
    `Lexical parent's protected legacy plan was overwritten: ${actualProtectedPlan.toString("utf-8")}`
  )
  assert.strictEqual(
    result.status,
    0,
    `Physical external workspace was not planned successfully:\n${result.stdout}\n${result.stderr}`
  )
  const aliasedRun = runDir(project)
  assert.strictEqual(
    path.basename(aliasedRun),
    directRunId,
    "Symlink/.. and direct external spellings selected different runs"
  )
  const aliasedPlan = JSON.parse(fs.readFileSync(path.join(aliasedRun, "plan.json"), "utf-8"))
  assert.strictEqual(aliasedPlan.query, "WRONG_WORKSPACE_WRITE")
  assert.ok(!fs.existsSync(path.join(external, "plan.json")))

  const repeated = runPython(
    DEEP_RESEARCH,
    ["plan", "--query", "WRONG_WORKSPACE_WRITE", "--workspace", spelledWorkspace],
    project,
    null
  )
  assert.strictEqual(
    repeated.status,
    0,
    `Existing physical external run was rejected through its symlink/.. spelling:\n${repeated.stdout}\n${repeated.stderr}`
  )
  assert.ok(fs.readFileSync(protectedPlanPath).equals(protectedPlan))
  assert.strictEqual(path.basename(runDir(project)), directRunId)
})

test("interior symlink traversal and missing tails select the physical workspace", (t) => {
  const base = makeProject(t)
  const project = path.join(base, "project")
  const control = path.join(base, "control")
  const external = path.join(base, "external")
  const linkTarget = path.join(external, "child")
  const lexicalWorkspace = path.join(project, "topic")
  fs.mkdirSync(project)
  fs.mkdirSync(control)
  fs.mkdirSync(linkTarget, { recursive: true })
  fs.mkdirSync(lexicalWorkspace)
  const workspaceLink = path.join(project, "link")
  if (!makeDirectorySymlink(t, linkTarget, workspaceLink)) return
  const protectedPlanPath = path.join(lexicalWorkspace, "plan.json")
  const protectedPlan = Buffer.from('{"query":"protected-nested-legacy"}\n', "utf-8")
  fs.writeFileSync(protectedPlanPath, protectedPlan)

  const externalWorkspace = path.join(external, "topic")
  runPython(
    DEEP_RESEARCH,
    ["plan", "--query", "Direct nested external", "--workspace", externalWorkspace],
    control
  )
  const directRunId = path.basename(runDir(control))
  const spelledWorkspace =
    workspaceLink + path.sep + ".." + path.sep + "missing" + path.sep + ".." + path.sep + "topic"
  const result = runPython(
    DEEP_RESEARCH,
    ["plan", "--query", "Aliased nested external", "--workspace", spelledWorkspace],
    project,
    null
  )

  const actualProtectedPlan = fs.readFileSync(protectedPlanPath)
  assert.ok(
    actualProtectedPlan.equals(protectedPlan),
    `Interior traversal overwrote the lexical workspace's legacy plan: ${actualProtectedPlan.toString("utf-8")}`
  )
  assert.strictEqual(
    result.status,
    0,
    `Physical nested external workspace was not planned successfully:\n${result.stdout}\n${result.stderr}`
  )
  const aliasedRun = runDir(project)
  assert.strictEqual(path.basename(aliasedRun), directRunId)
  const aliasedPlan = JSON.parse(fs.readFileSync(path.join(aliasedRun, "plan.json"), "utf-8"))
  assert.strictEqual(aliasedPlan.query, "Aliased nested external")
  assert.ok(!fs.existsSync(path.join(externalWorkspace, "plan.json")))
})

test("ordinary dot-dot without a symlink retains lexical parent semantics", (t) => {
  const project = makeProject(t)
  const child = path.join(project, "child")
  fs.mkdirSync(child)
  const legacyPlanPath = path.join(project, "plan.json")
  fs.writeFileSync(legacyPlanPath, '{"query":"before-ordinary-parent"}\n', "utf-8")

  runPython(
    DEEP_RESEARCH,
    ["plan", "--query", "Ordinary parent", "--workspace", child + path.sep + ".."],
    project
  )

  const legacyPlan = JSON.parse(fs.readFileSync(legacyPlanPath, "utf-8"))
  assert.strictEqual(legacyPlan.query, "Ordinary parent")
})

for (const targetKind of ["run", "loops"]) {
  test(`symlink followed by dot-dot rejects internal ${targetKind} storage without mutation`, (t) => {
    const base = makeProject(t)
    const project = path.join(base, "project")
    const aliasParent = path.join(base, "alias-parent")
    fs.mkdirSync(project)
    fs.mkdirSync(aliasParent)

    runPython(
      DEEP_RESEARCH,
      ["run-all", "--query", "Protected plan", "--workspace", "topic", "--skip-pre-research"],
      project
    )
    const internal = runDir(project)
    const runId = path.basename(internal)
    const originalPlanPath = path.join(internal, "plan.json")
    const originalQueuePath = path.join(
      project,
      ".omagents",
      "loops",
      `deep-research-${runId}`,
      "tasks.json"
    )
    const targetParent =
      targetKind === "run"
        ? path.join(internal, "nested")
        : path.join(project, ".omagents", "loops", "deep-research-demo", "public")
    const linkTarget = path.join(targetParent, "child")
    fs.mkdirSync(linkTarget, { recursive: true })
    const workspaceLink = path.join(aliasParent, "link")
    if (!makeDirectorySymlink(t, linkTarget, workspaceLink)) return
    const protectedLexicalPlanPath = path.join(aliasParent, "plan.json")
    fs.writeFileSync(protectedLexicalPlanPath, '{"query":"protected-alias-parent"}\n', "utf-8")
    const protectedPaths = [originalPlanPath, originalQueuePath, protectedLexicalPlanPath]
    const originalBytes = new Map(protectedPaths.map((file) => [file, fs.readFileSync(file)]))

    const result = runPython(
      DEEP_RESEARCH,
      [
        "plan",
        "--query",
        "MUST_NOT_WRITE_INTERNAL_OR_LEXICAL_PLAN",
        "--workspace",
        workspaceLink + path.sep + "..",
      ],
      project,
      null
    )

    for (const [file, bytes] of originalBytes) {
      assert.deepStrictEqual(fs.readFileSync(file), bytes, `${file} was modified`)
    }
    assert.notStrictEqual(
      result.status,
      0,
      `Internal ${targetKind} storage was accepted through symlink/..:\n${result.stdout}\n${result.stderr}`
    )
    assert.match(
      `${result.stdout}\n${result.stderr}`,
      /internal run or loop storage|separate child workspace/
    )
  })
}

for (const origin of ["original-cwd", "nested-cwd"]) {
  test(`valid plan cannot hide mismatched orchestration checkpoint during ${origin} resume`, (t) => {
    const project = makeProject(t)
    const workspace = path.join(project, "one", "topic")
    const first = dispatchFrom(
      runPython(
        DEEP_RESEARCH,
        [
          "run-all",
          "--query",
          "Original protected query",
          "--workspace",
          workspace,
          "--skip-pre-research",
        ],
        project
      ).stdout
    )
    const internal = path.join(project, ".omagents", "deep-research", first.run_id)
    const planPath = path.join(internal, "plan.json")
    const checkpointPath = path.join(internal, "state", "orchestration_state.json")
    const queuePath = path.join(
      project,
      ".omagents",
      "loops",
      `deep-research-${first.run_id}`,
      "tasks.json"
    )
    writeJson(checkpointPath, {
      phase: "planning",
      loop: 0,
      query: "Wrong workspace query",
      template: "survey",
      workspace: path.join(project, "two", "topic"),
      run_id: first.run_id,
      started_at: "2026-01-01T00:00:00+00:00",
    })
    const protectedPaths = [planPath, checkpointPath, queuePath]
    const originalBytes = new Map(protectedPaths.map((file) => [file, fs.readFileSync(file)]))
    const nested = path.join(project, "caller", "nested")
    fs.mkdirSync(nested, { recursive: true })
    const cwd = origin === "original-cwd" ? project : nested

    const result = runPython(
      DEEP_RESEARCH,
      ["run-all", "--resume", "--workspace", workspace],
      cwd,
      null
    )

    for (const [file, bytes] of originalBytes) {
      assert.deepStrictEqual(fs.readFileSync(file), bytes, `${file} was modified`)
    }
    assert.notStrictEqual(
      result.status,
      0,
      `Mismatched checkpoint was resumed:\n${result.stdout}\n${result.stderr}`
    )
    assert.match(`${result.stdout}\n${result.stderr}`, /checkpoint|workspace|marker/i)
    assert.ok(!fs.existsSync(path.join(nested, ".omagents")))
  })
}

test("valid plan cannot hide mismatched pre-research state before evaluate mutations", (t) => {
  const project = makeProject(t)
  const workspace = path.join(project, "topic")
  runPython(
    DEEP_RESEARCH,
    ["run-all", "--query", "Protected pre-research", "--workspace", workspace],
    project
  )
  runPython(
    DEEP_RESEARCH,
    ["plan", "--query", "Protected pre-research", "--workspace", workspace],
    project
  )
  const internal = runDir(project)
  const runId = path.basename(internal)
  const planPath = path.join(internal, "plan.json")
  const orchestrationPath = path.join(internal, "state", "orchestration_state.json")
  const preStatePath = path.join(internal, "state", "pre_research_state.json")
  const queuePath = path.join(
    project,
    ".omagents",
    "loops",
    `deep-research-pre-${runId}`,
    "tasks.json"
  )
  const preState = JSON.parse(fs.readFileSync(preStatePath, "utf-8"))
  writeJson(preStatePath, { ...preState, workspace: path.join(project, "other") })
  const protectedPaths = [planPath, orchestrationPath, preStatePath, queuePath]
  const originalBytes = new Map(protectedPaths.map((file) => [file, fs.readFileSync(file)]))
  const nested = path.join(project, "caller", "nested")
  fs.mkdirSync(nested, { recursive: true })

  const result = runPython(PRE_RESEARCH, ["evaluate", "--workspace", workspace], nested, null)

  for (const [file, bytes] of originalBytes) {
    assert.deepStrictEqual(fs.readFileSync(file), bytes, `${file} was modified`)
  }
  assert.notStrictEqual(
    result.status,
    0,
    `Mismatched pre-research state was evaluated:\n${result.stdout}\n${result.stderr}`
  )
  assert.match(`${result.stdout}\n${result.stderr}`, /checkpoint|workspace|marker/i)
  assert.ok(!fs.existsSync(path.join(nested, ".omagents")))
})

const AUTO_PROVIDER_CASES = [
  ["explicit auto", { OMAGENTS_SEARCH_PROVIDER: "auto" }],
  ["unset environment", { OMAGENTS_SEARCH_PROVIDER: undefined }],
  ["empty environment", { OMAGENTS_SEARCH_PROVIDER: "" }],
]

function assertAutoProxyPrompt(prompt) {
  for (const tool of [
    "websearch_search",
    "websearch_fetch",
    "tools.websearch.search",
    "tools.websearch.fetch",
    "mcp__websearch__search",
    "mcp__websearch__fetch",
  ]) {
    assert.ok(prompt.includes(`\`${tool}\``), `auto prompt must name ${tool}`)
  }
  assert.match(prompt, /local Search MCP Proxy/i)
  assert.match(prompt, /Exa → Keenable → You\.com/)
  assert.match(prompt, /Keenable → You\.com → Exa/)
  assert.match(prompt, /same Proxy process/i)
  assert.match(prompt, /until the Proxy is recreated/i)
  assert.match(prompt, /at most one attempt per eligible position/i)
  assert.match(prompt, /after a fallback-eligible failure at that position/i)
  assert.match(prompt, /do not perform provider fallback yourself/i)
  assert.match(prompt, /do not use direct Exa, direct Keenable, or direct You\.com tools/i)
  assert.doesNotMatch(
    prompt,
    /youdotcom_you-(?:search|extract)|mcp__youdotcom__you-(?:search|extract)/
  )
  assert.match(
    prompt,
    /do not use native web search\/fetch tools: `websearch_web_search_exa`, `webfetch`, `web_search`, or `web_fetch`/i
  )
}

test("auto structured research children receive generic proxy routing", async (t) => {
  for (const [mode, environment] of AUTO_PROVIDER_CASES) {
    await t.test(mode, (t) => {
      const project = makeProject(t)
      const envelope = dispatchFrom(
        runPython(
          DEEP_RESEARCH,
          [
            "run-all",
            "--query",
            "Research current agent frameworks",
            "--workspace",
            `auto-dispatch-${mode.replaceAll(" ", "-")}`,
            "--skip-pre-research",
          ],
          project,
          0,
          environment
        ).stdout
      )

      assert.equal(envelope.search_provider, "auto")
      const dispatches = envelope.dispatches || [envelope]
      assert.ok(dispatches.length > 0)
      for (const dispatch of dispatches) {
        assert.equal(dispatch.search_provider, "auto")
        assertAutoProxyPrompt(dispatch.prompt)
      }
    })
  }
})

test("auto pre-research instructions receive generic proxy routing", async (t) => {
  for (const [mode, environment] of AUTO_PROVIDER_CASES) {
    await t.test(mode, (t) => {
      const project = makeProject(t)
      const instruction = dispatchFrom(
        runPython(
          DEEP_RESEARCH,
          [
            "run-all",
            "--query",
            "Research current agent frameworks",
            "--workspace",
            `auto-pre-${mode.replaceAll(" ", "-")}`,
          ],
          project,
          0,
          environment
        ).stdout
      )

      assert.equal(instruction.action, "pre_research_search")
      assert.equal(instruction.search_provider, "auto")
      assertAutoProxyPrompt(instruction.instruction)
    })
  }
})

function assertNoYoucomTools(prompt) {
  assert.doesNotMatch(prompt, /You\.com|youdotcom/i)
}

function assertExclusiveYoucomPrompt(prompt) {
  assert.match(prompt, /use only You\.com tools/i)
  assert.match(
    prompt,
    /Search with `youdotcom_you-search` \(OpenCode 1\.x\), `tools\.youdotcom\.you-search` \(OpenCode 2\.x\), or `mcp__youdotcom__you-search` \(Codex\/DSH\)/i
  )
  assert.match(
    prompt,
    /matching `youdotcom_you-extract`, `tools\.youdotcom\.you-extract`, or `mcp__youdotcom__you-extract` tool/i
  )
  assert.match(
    prompt,
    /Do not use Exa, Keenable, the Search MCP Proxy, or native web search\/fetch tools/i
  )
  for (const tool of [
    "websearch_search",
    "websearch_fetch",
    "tools.websearch.search",
    "tools.websearch.fetch",
    "mcp__websearch__search",
    "mcp__websearch__fetch",
    "websearch_web_search_exa",
    "webfetch",
    "web_search",
    "web_fetch",
    "keenable_search_web_pages",
    "keenable_fetch_page_content",
    "mcp__keenable__search_web_pages",
    "mcp__keenable__fetch_page_content",
  ]) {
    assert.ok(!prompt.includes(`\`${tool}\``), `explicit You.com prompt must exclude ${tool}`)
  }
}

function assertExclusiveExaPrompt(prompt) {
  assert.match(prompt, /use only Exa tools/i)
  assertNoYoucomTools(prompt)
  assert.match(
    prompt,
    /Search with `websearch_web_search_exa` \(OpenCode 1\.x\), `tools\.websearch\.web_search_exa` \(OpenCode 2\.x\), or `web_search` \(Codex\/DSH\)/i
  )
  assert.match(
    prompt,
    /fetch promising sources with `webfetch` \(OpenCode\) or `web_fetch` \(Codex\/DSH\)/i
  )
  assert.match(
    prompt,
    /Do not use Keenable tools in any host form: `keenable_search_web_pages`, `keenable_fetch_page_content`, `tools\.keenable\.search_web_pages`, `tools\.keenable\.fetch_page_content`, `mcp__keenable__search_web_pages`, or `mcp__keenable__fetch_page_content`/i
  )
}

test("structured research children receive exclusive Exa routing", (t) => {
  const project = makeProject(t)
  const envelope = dispatchFrom(
    runPython(
      DEEP_RESEARCH,
      [
        "run-all",
        "--query",
        "Research current agent frameworks",
        "--workspace",
        "exa-dispatch",
        "--skip-pre-research",
      ],
      project,
      0,
      { OMAGENTS_SEARCH_PROVIDER: "exa" }
    ).stdout
  )

  assert.equal(envelope.search_provider, "exa")
  const dispatches = envelope.dispatches || [envelope]
  assert.ok(dispatches.length > 0)
  for (const dispatch of dispatches) {
    assert.equal(dispatch.search_provider, "exa")
    assertExclusiveExaPrompt(dispatch.prompt)
  }
})

test("pre-research instructions receive exclusive Exa routing", (t) => {
  const project = makeProject(t)
  const instruction = dispatchFrom(
    runPython(
      DEEP_RESEARCH,
      ["run-all", "--query", "Research current agent frameworks", "--workspace", "exa-pre"],
      project,
      0,
      { OMAGENTS_SEARCH_PROVIDER: "exa" }
    ).stdout
  )

  assert.equal(instruction.action, "pre_research_search")
  assert.equal(instruction.search_provider, "exa")
  assertExclusiveExaPrompt(instruction.instruction)
})

test("structured research children receive exclusive Keenable routing", (t) => {
  const project = makeProject(t)
  const envelope = dispatchFrom(
    runPython(
      DEEP_RESEARCH,
      [
        "run-all",
        "--query",
        "Research current agent frameworks",
        "--workspace",
        "keenable-dispatch",
        "--skip-pre-research",
      ],
      project,
      0,
      { OMAGENTS_SEARCH_PROVIDER: "keenable" }
    ).stdout
  )

  assert.equal(envelope.search_provider, "keenable")
  const dispatches = envelope.dispatches || [envelope]
  assert.ok(dispatches.length > 0)
  for (const dispatch of dispatches) {
    assert.equal(dispatch.search_provider, "keenable")
    assert.match(dispatch.prompt, /use only Keenable/i)
    assertNoYoucomTools(dispatch.prompt)
    assert.match(dispatch.prompt, /`keenable_search_web_pages`/)
    assert.match(dispatch.prompt, /`keenable_fetch_page_content`/)
    assert.match(dispatch.prompt, /`tools\.keenable\.search_web_pages`/)
    assert.match(dispatch.prompt, /`tools\.keenable\.fetch_page_content`/)
    assert.match(dispatch.prompt, /`mcp__keenable__search_web_pages`/)
    assert.match(dispatch.prompt, /`mcp__keenable__fetch_page_content`/)
    assert.match(dispatch.prompt, /do not use Exa/i)
    assert.match(dispatch.prompt, /do not use native web search\/fetch tools/i)
    assert.doesNotMatch(dispatch.prompt, /host's available web/)
  }
})

test("pre-research instructions receive exclusive Keenable routing", (t) => {
  const project = makeProject(t)
  const instruction = dispatchFrom(
    runPython(
      DEEP_RESEARCH,
      ["run-all", "--query", "Research current agent frameworks", "--workspace", "keenable-pre"],
      project,
      0,
      { OMAGENTS_SEARCH_PROVIDER: "keenable" }
    ).stdout
  )

  assert.equal(instruction.action, "pre_research_search")
  assert.equal(instruction.search_provider, "keenable")
  assert.match(instruction.instruction, /use only Keenable/i)
  assertNoYoucomTools(instruction.instruction)
  assert.match(instruction.instruction, /`keenable_search_web_pages`/)
  assert.match(instruction.instruction, /`keenable_fetch_page_content`/)
  assert.match(instruction.instruction, /`tools\.keenable\.search_web_pages`/)
  assert.match(instruction.instruction, /`tools\.keenable\.fetch_page_content`/)
  assert.match(instruction.instruction, /`mcp__keenable__search_web_pages`/)
  assert.match(instruction.instruction, /`mcp__keenable__fetch_page_content`/)
  assert.match(instruction.instruction, /do not use Exa/i)
  assert.match(instruction.instruction, /do not use native web search\/fetch tools/i)
})

test("structured research children receive exclusive You.com routing", (t) => {
  const project = makeProject(t)
  const envelope = dispatchFrom(
    runPython(
      DEEP_RESEARCH,
      [
        "run-all",
        "--query",
        "Research current agent frameworks",
        "--workspace",
        "youcom-dispatch",
        "--skip-pre-research",
      ],
      project,
      0,
      { OMAGENTS_SEARCH_PROVIDER: "youcom" }
    ).stdout
  )

  assert.equal(envelope.search_provider, "youcom")
  const dispatches = envelope.dispatches || [envelope]
  assert.ok(dispatches.length > 0)
  for (const dispatch of dispatches) {
    assert.equal(dispatch.search_provider, "youcom")
    assertExclusiveYoucomPrompt(dispatch.prompt)
  }
})

test("pre-research instructions receive exclusive You.com routing", (t) => {
  const project = makeProject(t)
  const instruction = dispatchFrom(
    runPython(
      DEEP_RESEARCH,
      ["run-all", "--query", "Research current agent frameworks", "--workspace", "youcom-pre"],
      project,
      0,
      { OMAGENTS_SEARCH_PROVIDER: "youcom" }
    ).stdout
  )

  assert.equal(instruction.action, "pre_research_search")
  assert.equal(instruction.search_provider, "youcom")
  assertExclusiveYoucomPrompt(instruction.instruction)
})

test("orchestration rejects providers outside the expanded provider set", (t) => {
  const project = makeProject(t)
  const result = runPython(
    DEEP_RESEARCH,
    [
      "run-all",
      "--query",
      "Research current agent frameworks",
      "--workspace",
      "unsupported-provider",
      "--skip-pre-research",
    ],
    project,
    1,
    { OMAGENTS_SEARCH_PROVIDER: "tavily" }
  )

  assert.match(
    `${result.stdout}\n${result.stderr}`,
    /expected "auto", "exa", "keenable", or "youcom"/
  )
})

test("structured subagent dispatch is host-neutral and complete", (t) => {
  const project = makeProject(t)
  const plan = {
    query: "Compare Alpha and Beta agent frameworks in 2026",
    items: [
      {
        id: "item-1",
        name: "Alpha Framework",
        type: "framework",
        description: "Alpha's orchestration runtime and maintainer",
      },
      {
        id: "item-2",
        name: "Beta Framework",
        type: "framework",
        description: "Beta's graph runtime and maintainer",
      },
    ],
    fields: [
      {
        id: "field-1",
        name: "Latest Version",
        category: "Version",
        description: "Most recent stable upstream release with its release date",
        required: true,
      },
      {
        id: "field-2",
        name: "Strengths",
        category: "Assessment",
        description: "Evidence-backed architectural and developer-experience advantages",
        required: false,
      },
    ],
  }
  const source = `
import json
import sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
from layout import ResearchLayout
from orchestrate import output_dispatch_instructions
layout = ResearchLayout.resolve("structured", ${JSON.stringify(project)})
plan = json.loads(r'''${JSON.stringify(plan)}''')
layout.plan_path.parent.mkdir(parents=True, exist_ok=True)
layout.plan_path.write_text(json.dumps(plan), encoding="utf-8")
tasks = [
    {"task_id": "task-a", "type": "web", "item_id": "item-1", "field_ids": ["field-1", "field-2"], "focus": "Research Alpha", "description": "Research Alpha"},
    {"task_id": "task-b", "type": "github", "item_id": "item-2", "field_ids": ["field-2"], "focus": "Research Beta", "description": "Research Beta"},
]
output_dispatch_instructions(tasks[:1], layout.workspace, layout)
print("---BATCH---")
output_dispatch_instructions(tasks, layout.workspace, layout)
`
  const result = runPython("-c", [source], project, 0, LEGACY_CONSOLE)
  const [singleOutput, batchOutput] = result.stdout.split("---BATCH---")
  const single = dispatchFrom(singleOutput)
  const batch = dispatchFrom(batchOutput)

  for (const key of ["action", "description", "prompt", "name", "cwd"]) {
    assert.ok(single[key], `single dispatch is missing ${key}`)
  }
  assert.strictEqual(single.action, "dispatch_subagent")
  assert.strictEqual(single.name, "task-a")
  assert.strictEqual(single.cwd, project)
  assert.match(single.prompt, /Research Alpha/)
  assert.match(single.prompt, /task-a\.json/)
  assert.match(single.prompt, /deep_research\.py/)
  for (const expected of [
    "Compare Alpha and Beta agent frameworks in 2026",
    "Alpha Framework",
    "Alpha's orchestration runtime and maintainer",
    "Latest Version",
    "Most recent stable upstream release with its release date",
    '"required": true',
    "Strengths",
    "Evidence-backed architectural and developer-experience advantages",
    '"required": false',
    path.join(project, ".omagents", "deep-research", single.run_id, "plan.json"),
  ]) {
    assert.ok(
      single.prompt.includes(expected),
      `fresh child prompt is missing research context: ${expected}\n${single.prompt}`
    )
  }
  assert.ok(path.isAbsolute(single.resume_command.executable))
  assert.strictEqual(single.resume_command.args[0], path.join(SCRIPTS, "deep_research.py"))
  assert.deepStrictEqual(single.resume_command.args.slice(1), [
    "run-all",
    "--resume",
    "--workspace",
    path.join(project, "structured"),
  ])
  assert.strictEqual(single.legacy_resume_command.executable, "deep_research.py")
  assert.deepStrictEqual(single.legacy_resume_command.args, [
    "run-all",
    "--resume",
    "--workspace",
    path.join(project, "structured"),
  ])
  assert.doesNotMatch(result.stdout, /\btask\s*\(\s*background|background\s*[:=]\s*true|OPENCODE_/)

  assert.strictEqual(batch.action, "dispatch_subagents_batch")
  assert.strictEqual(batch.dispatches.length, 2)
  for (const [index, dispatch] of batch.dispatches.entries()) {
    assert.strictEqual(dispatch.action, "dispatch_subagent")
    assert.strictEqual(dispatch.name, `task-${index === 0 ? "a" : "b"}`)
    assert.strictEqual(dispatch.cwd, project)
    assert.ok(dispatch.description)
    assert.match(dispatch.prompt, new RegExp(`task-${index === 0 ? "a" : "b"}\\.json`))
    assert.match(dispatch.prompt, /Compare Alpha and Beta agent frameworks in 2026/)
    assert.match(dispatch.prompt, new RegExp(index === 0 ? "Alpha Framework" : "Beta Framework"))
    assert.match(dispatch.prompt, /Strengths/)
    assert.match(
      dispatch.prompt,
      /Evidence-backed architectural and developer-experience advantages/
    )
    assert.match(dispatch.prompt, /"required": false/)
  }
})

test("gap analysis adds a run-scoped task and resumes the same research lane", (t) => {
  const project = makeProject(t)
  const first = dispatchFrom(
    runPython(
      DEEP_RESEARCH,
      ["run-all", "--query", "Gap resume", "--workspace", "gap-resume", "--skip-pre-research"],
      project
    ).stdout
  )
  const runId = first.run_id
  const internal = path.join(project, ".omagents", "deep-research", runId)
  const planPath = path.join(internal, "plan.json")
  const plan = JSON.parse(fs.readFileSync(planPath, "utf-8"))
  plan.fields.push({
    id: "field-gap",
    name: "Missing dimension",
    category: "General",
    description: "A required field with no initial research task",
    required: true,
  })
  writeJson(planPath, plan)

  let resumed = first
  for (let batch = 0; batch < 5; batch += 1) {
    for (const task of resumed.tasks) {
      writeJson(task.output_path, {
        type: task.type,
        task_id: task.task_id,
        item_id: task.item_id,
        field_ids: task.field_ids,
        focus: task.focus,
        iteration: 0,
        findings: [
          {
            source: `https://example.com/${task.task_id}`,
            title: task.focus,
            published_date: "2026-01-01",
            field_data: Object.fromEntries(task.field_ids.map((field) => [field, "covered"])),
            summary: "Covered initial fields",
            key_quotes: [],
            relevance: "high",
            uncertain: false,
          },
        ],
        gaps: [],
      })
      runPython(
        LOOP_ENGINE,
        ["complete", `deep-research-${runId}`, task.task_id, "initial findings written"],
        project
      )
    }
    resumed = dispatchFrom(
      runPython(DEEP_RESEARCH, ["run-all", "--resume", "--workspace", "gap-resume"], project).stdout
    )
    if (resumed.action === "dispatch_subagent" && resumed.name?.startsWith("task-r1-")) break
    assert.ok(batch < 4, "gap dispatch was not reached after draining initial tasks")
  }

  assert.strictEqual(resumed.run_id, runId)
  assert.strictEqual(resumed.action, "dispatch_subagent")
  assert.match(resumed.name, /^task-r1-/)
  assert.match(resumed.prompt, /field-gap|Missing dimension/)
  const checkpoint = JSON.parse(
    fs.readFileSync(path.join(internal, "state", "orchestration_state.json"), "utf-8")
  )
  assert.strictEqual(checkpoint.phase, "dispatch")
  assert.strictEqual(checkpoint.loop, 1)
  const queue = JSON.parse(
    fs.readFileSync(
      path.join(project, ".omagents", "loops", `deep-research-${runId}`, "tasks.json"),
      "utf-8"
    )
  )
  assert.ok(queue.tasks.some((task) => task.task_id === resumed.name && task.status === "pending"))
  assert.ok(!fs.existsSync(path.join(project, "gap-resume", "plan.json")))
})

test("missing and corrupt loop queues fail resume before gap or report stages", (t) => {
  for (const mode of ["missing", "corrupt", "null-row", "empty-row"]) {
    const project = makeProject(t)
    const first = dispatchFrom(
      runPython(
        DEEP_RESEARCH,
        [
          "run-all",
          "--query",
          `Queue ${mode}`,
          "--workspace",
          "queue-failure",
          "--skip-pre-research",
        ],
        project
      ).stdout
    )
    const queuePath = path.join(
      project,
      ".omagents",
      "loops",
      `deep-research-${first.run_id}`,
      "tasks.json"
    )
    if (mode === "missing") {
      fs.rmSync(queuePath)
    } else if (mode === "corrupt") {
      fs.writeFileSync(queuePath, "{not-json", "utf-8")
    } else {
      const queue = JSON.parse(fs.readFileSync(queuePath, "utf-8"))
      writeJson(queuePath, {
        ...queue,
        tasks: [mode === "null-row" ? null : {}],
      })
    }

    const resumed = runPython(
      DEEP_RESEARCH,
      ["run-all", "--resume", "--workspace", "queue-failure"],
      project,
      1
    )
    const output = `${resumed.stdout}\n${resumed.stderr}`
    assert.match(output, /loop queue.*(missing|unreadable|invalid)/i)
    assert.doesNotMatch(output, /Phase 3|Phase 4|Phase 5|Research complete/)
    assert.ok(!fs.existsSync(path.join(project, "queue-failure", "report.md")))
    assert.ok(
      !fs.existsSync(
        path.join(
          project,
          ".omagents",
          "deep-research",
          first.run_id,
          "artifacts",
          "gap_report.json"
        )
      )
    )
    const checkpoint = JSON.parse(
      fs.readFileSync(
        path.join(
          project,
          ".omagents",
          "deep-research",
          first.run_id,
          "state",
          "orchestration_state.json"
        ),
        "utf-8"
      )
    )
    assert.strictEqual(checkpoint.phase, "dispatch")
  }

  const project = makeProject(t)
  const first = dispatchFrom(
    runPython(
      DEEP_RESEARCH,
      [
        "run-all",
        "--query",
        "Valid empty queue",
        "--workspace",
        "valid-empty",
        "--skip-pre-research",
      ],
      project
    ).stdout
  )
  const queuePath = path.join(
    project,
    ".omagents",
    "loops",
    `deep-research-${first.run_id}`,
    "tasks.json"
  )
  const queue = JSON.parse(fs.readFileSync(queuePath, "utf-8"))
  writeJson(queuePath, { ...queue, tasks: [] })
  const resumed = runPython(
    DEEP_RESEARCH,
    ["run-all", "--resume", "--workspace", "valid-empty"],
    project
  )
  assert.match(resumed.stdout, /Phase 3: Running gap analysis/)
  assert.ok(
    fs.existsSync(
      path.join(project, ".omagents", "deep-research", first.run_id, "artifacts", "gap_report.json")
    )
  )
})

test("test_agent_output_paths_shell_round_trip", (t) => {
  const project = makeProject(t)
  const preWorkspace = "研究 topic's & spaces"
  const preResult = runPython(
    DEEP_RESEARCH,
    ["run-all", "--query", "Shell paths 研究", "--workspace", preWorkspace],
    project,
    0,
    LEGACY_CONSOLE
  )
  const pre = dispatchFrom(preResult.stdout)
  assert.ok(pre.task.description.includes("Shell paths 研究"))
  assert.strictEqual(pre.shell, process.platform === "win32" ? "powershell" : "posix")
  assert.strictEqual(path.basename(pre.output_path), "pre-1.json")
  assert.ok(pre.output_path.includes(".omagents"))
  const preRoundTrip = shellRoundTrip(pre.output_path_quoted)
  assert.strictEqual(preRoundTrip.status, 0, preRoundTrip.stderr)
  assert.strictEqual(preRoundTrip.stdout, pre.output_path)
  assert.ok(path.isAbsolute(pre.resume_command.executable))
  assert.deepStrictEqual(pre.resume_command.args, [
    path.join(SCRIPTS, "deep_research.py"),
    "run-all",
    "--resume",
    "--workspace",
    path.join(project, preWorkspace),
  ])
  assert.strictEqual(pre.legacy_resume_command.executable, "deep_research.py")
  assert.deepStrictEqual(pre.legacy_resume_command.args, [
    "run-all",
    "--resume",
    "--workspace",
    path.join(project, preWorkspace),
  ])

  const mainWorkspace = "main topic's & spaces"
  const mainResult = runPython(
    DEEP_RESEARCH,
    ["run-all", "--query", "Main shell paths", "--workspace", mainWorkspace, "--skip-pre-research"],
    project,
    0,
    LEGACY_CONSOLE
  )
  const main = dispatchFrom(mainResult.stdout)
  assert.strictEqual(main.shell, process.platform === "win32" ? "powershell" : "posix")
  assert.ok(main.tasks.length > 0)
  for (const task of main.tasks) {
    assert.strictEqual(path.basename(task.output_path), `${task.task_id}.json`)
    const roundTrip = shellRoundTrip(task.output_path_quoted)
    assert.strictEqual(roundTrip.status, 0, roundTrip.stderr)
    assert.strictEqual(roundTrip.stdout, task.output_path)
  }
})

test("test_package_encodes_special_deliverable_links_and_labels", (t) => {
  const project = makeProject(t)
  const workspace = path.join(project, "special-package")
  runPython(
    DEEP_RESEARCH,
    ["plan", "--query", "Special package", "--workspace", "special-package"],
    project
  )
  fs.writeFileSync(path.join(workspace, "my report#1).md"), "# Special\n", "utf-8")
  fs.writeFileSync(path.join(workspace, "my [draft].md"), "# Draft\n", "utf-8")
  runPython(DEEP_RESEARCH, ["package", "--workspace", "special-package"], project)

  const readme = fs.readFileSync(path.join(workspace, "README.md"), "utf-8")
  assert.match(readme, /my%20report%231%29\.md/)
  assert.match(readme, /my%20%5Bdraft%5D\.md/)
  assert.match(readme, /My \\\[Draft\\\]/)
  const links = [...readme.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map((match) => match[1])
  for (const link of links) {
    assert.ok(fs.existsSync(path.join(workspace, decodeURIComponent(link))))
  }
})

test("test_malformed_required_json_fails_clearly", (t) => {
  const project = makeProject(t)
  const legacyWorkspace = path.join(project, "broken-package")
  fs.mkdirSync(legacyWorkspace)
  fs.writeFileSync(path.join(legacyWorkspace, "plan.json"), "{invalid", "utf-8")
  const invalidPlan = runPython(
    DEEP_RESEARCH,
    ["package", "--workspace", "broken-package"],
    project,
    1
  )
  assert.match(`${invalidPlan.stdout}\n${invalidPlan.stderr}`, /invalid plan\.json/)
  assert.ok(!fs.existsSync(path.join(legacyWorkspace, "artifacts", "package.json")))

  writeJson(path.join(legacyWorkspace, "plan.json"), [])
  const arrayPlan = runPython(
    DEEP_RESEARCH,
    ["package", "--workspace", "broken-package"],
    project,
    1
  )
  assert.match(`${arrayPlan.stdout}\n${arrayPlan.stderr}`, /plan\.json must contain an object/)

  runPython(
    DEEP_RESEARCH,
    ["plan", "--query", "Broken checkpoint", "--workspace", "broken-checkpoint"],
    project
  )
  const internal = path.join(
    project,
    ".omagents",
    "deep-research",
    fs
      .readdirSync(path.join(project, ".omagents", "deep-research"))
      .find((name) => name.startsWith("broken-checkpoint-"))
  )
  writeJson(path.join(internal, "state", "orchestration_state.json"), [])
  const checkpoint = runPython(
    DEEP_RESEARCH,
    ["run-all", "--resume", "--workspace", "broken-checkpoint"],
    project,
    1
  )
  const checkpointOutput = `${checkpoint.stdout}\n${checkpoint.stderr}`
  assert.match(
    checkpointOutput,
    /could not read orchestration checkpoint|invalid or conflicting markers/
  )
  assert.ok(!checkpointOutput.includes("TypeError"))
})
