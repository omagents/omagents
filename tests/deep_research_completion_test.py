from __future__ import annotations

import copy
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import chdir, redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "packages" / "core" / "skills" / "deep-research" / "scripts"
DEEP_RESEARCH = SCRIPTS / "deep_research.py"
sys.path.insert(0, str(SCRIPTS))

import deep_research  # noqa: E402
import orchestrate  # noqa: E402
import pre_research  # noqa: E402
import validate as findings_validator  # noqa: E402
from layout import LayoutError, ResearchLayout  # noqa: E402


MAIN_COMPLETE_MARKER = "Complete the validated task with: "
PRE_COMPLETE_MARKER = "Complete the scan with: "


def dispatch_from(output: str) -> dict:
    normalized = output.replace("\r\n", "\n")
    start = normalized.rfind('{\n  "action"')
    if start < 0:
        raise AssertionError(f"No structured dispatch in output:\n{output}")
    return json.loads(normalized[start:])


def finding_for(task: dict) -> dict:
    return {
        "type": task["type"],
        "task_id": task["task_id"],
        "item_id": task["item_id"],
        "field_ids": task["field_ids"],
        "focus": task.get("focus", ""),
        "iteration": task.get("iteration", 0),
        "findings": [
            {
                "source": f"https://example.com/{task['task_id']}",
                "title": "Evidence",
                "published_date": "2026-01-01",
                "field_data": {
                    field_id: "covered" for field_id in task["field_ids"]
                },
                "summary": "Evidence summary",
                "key_quotes": [],
                "relevance": "high",
                "uncertain": False,
            }
        ],
        "gaps": [],
    }


class CompletionIntegrationTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.project = Path(self.temporary.name).resolve()

    def run_cli(
        self,
        *args: str,
        cwd: Path | None = None,
        expected: int | None = None,
    ) -> subprocess.CompletedProcess[str]:
        env = os.environ.copy()
        env["PYTHONIOENCODING"] = "utf-8"
        env["OMAGENTS_SEARCH_PROVIDER"] = "auto"
        result = subprocess.run(
            [sys.executable, str(DEEP_RESEARCH), *map(str, args)],
            cwd=cwd or self.project,
            capture_output=True,
            encoding="utf-8",
            env=env,
            check=False,
        )
        if expected is not None:
            self.assertEqual(
                result.returncode,
                expected,
                f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}",
            )
        return result

    def run_shell(self, command: str) -> subprocess.CompletedProcess[str]:
        if os.name == "nt":
            cmd = [
                "powershell.exe",
                "-NoProfile",
                "-Command",
                command,
            ]
        else:
            cmd = ["/bin/sh", "-c", command]
        return subprocess.run(
            cmd,
            cwd=self.project,
            capture_output=True,
            encoding="utf-8",
            check=False,
        )

    def start_main(self, workspace_name: str) -> tuple[Path, dict, Path]:
        workspace = self.project / workspace_name
        result = self.run_cli(
            "run-all",
            "--query",
            "Completion integration",
            "--workspace",
            str(workspace),
            "--skip-pre-research",
            expected=0,
        )
        dispatch = dispatch_from(result.stdout)
        queue_path = (
            self.project
            / ".omagents"
            / "loops"
            / f"deep-research-{dispatch['run_id']}"
            / "tasks.json"
        )
        return workspace, dispatch, queue_path

    def start_pre(self, workspace_name: str) -> tuple[Path, dict, Path]:
        workspace = self.project / workspace_name
        result = self.run_cli(
            "run-all",
            "--query",
            "Pre-completion integration",
            "--workspace",
            str(workspace),
            expected=0,
        )
        dispatch = dispatch_from(result.stdout)
        queue_path = (
            self.project
            / ".omagents"
            / "loops"
            / f"deep-research-pre-{dispatch['run_id']}"
            / "tasks.json"
        )
        return workspace, dispatch, queue_path

    def test_main_instructed_completion_prevents_stall_and_redispatch(self):
        workspace, envelope, queue_path = self.start_main("main stall's & workspace")
        dispatches = envelope.get("dispatches", [envelope])
        dispatch = next(item for item in dispatches if item.get("name") == "task-1")
        tasks = envelope["tasks"] if "tasks" in envelope else [envelope["task"]]
        task = next(task for task in tasks if task["task_id"] == "task-1")

        self.assertIn(MAIN_COMPLETE_MARKER, dispatch["prompt"])
        command = next(
            line.split(MAIN_COMPLETE_MARKER, 1)[1]
            for line in dispatch["prompt"].splitlines()
            if MAIN_COMPLETE_MARKER in line
        )
        self.assertIn(sys.executable, command)
        self.assertIn(str(DEEP_RESEARCH), command)
        Path(task["output_path"]).parent.mkdir(parents=True, exist_ok=True)
        Path(task["output_path"]).write_text(
            json.dumps(finding_for(task)), encoding="utf-8"
        )

        completed = self.run_shell(command)
        self.assertEqual(
            completed.returncode,
            0,
            f"stdout:\n{completed.stdout}\nstderr:\n{completed.stderr}",
        )
        queue = json.loads(queue_path.read_text(encoding="utf-8"))
        row = next(row for row in queue["tasks"] if row.get("task_id") == "task-1")
        self.assertEqual(row["status"], "completed")

        resumed = self.run_cli(
            "run-all",
            "--resume",
            "--workspace",
            str(workspace),
            expected=0,
        )
        next_envelope = dispatch_from(resumed.stdout)
        next_dispatches = next_envelope.get("dispatches", [next_envelope])
        self.assertNotIn(
            "task-1", {item.get("name") for item in next_dispatches}
        )

    def test_empty_pre_findings_complete_and_resume_without_pre1_redispatch(self):
        workspace, instruction, queue_path = self.start_pre("pre stall's & workspace")
        self.assertEqual(instruction["task"]["task_id"], "pre-1")
        self.assertIn(PRE_COMPLETE_MARKER, instruction["instruction"])
        command = next(
            line.split(PRE_COMPLETE_MARKER, 1)[1]
            for line in instruction["instruction"].splitlines()
            if PRE_COMPLETE_MARKER in line
        )
        self.assertIn(sys.executable, command)
        self.assertIn(str(DEEP_RESEARCH), command)
        output_path = Path(instruction["output_path"])
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(
            json.dumps(
                {
                    "task_id": "pre-1",
                    "candidates": [],
                    "sources": [],
                    "summary": "",
                }
            ),
            encoding="utf-8",
        )

        completed = self.run_shell(command)
        self.assertEqual(
            completed.returncode,
            0,
            f"stdout:\n{completed.stdout}\nstderr:\n{completed.stderr}",
        )
        queue = json.loads(queue_path.read_text(encoding="utf-8"))
        row = next(row for row in queue["tasks"] if row.get("task_id") == "pre-1")
        self.assertEqual(row["status"], "completed")

        resumed = self.run_cli(
            "run-all",
            "--resume",
            "--workspace",
            str(workspace),
            expected=0,
        )
        next_instruction = dispatch_from(resumed.stdout)
        self.assertEqual(next_instruction["action"], "pre_research_search")
        self.assertNotEqual(next_instruction["task"]["task_id"], "pre-1")
        queue = json.loads(queue_path.read_text(encoding="utf-8"))
        row = next(row for row in queue["tasks"] if row.get("task_id") == "pre-1")
        self.assertEqual(row["status"], "completed")

    def test_pre_completion_rejects_invalid_evidence_without_mutation_or_success(self):
        workspace, instruction, queue_path = self.start_pre("pre-validation")
        output_path = Path(instruction["output_path"])
        output_path.parent.mkdir(parents=True, exist_ok=True)
        original_queue = queue_path.read_bytes()
        valid = {
            "task_id": "pre-1",
            "candidates": [],
            "sources": [],
            "summary": "",
        }
        cases = {
            "missing": None,
            "malformed": "{not-json",
            "top-level-array": [],
            "wrong-task": {**valid, "task_id": "pre-2"},
            "candidates-object": {**valid, "candidates": {}},
            "candidate-not-object": {**valid, "candidates": ["not-an-object"]},
            "sources-object": {**valid, "sources": {}},
            "source-not-string": {**valid, "sources": [42]},
            "summary-not-string": {**valid, "summary": None},
        }
        for name, contents in cases.items():
            with self.subTest(case=name):
                queue_path.write_bytes(original_queue)
                if contents is None:
                    output_path.unlink(missing_ok=True)
                elif isinstance(contents, str):
                    output_path.write_text(contents, encoding="utf-8")
                else:
                    output_path.write_text(json.dumps(contents), encoding="utf-8")
                before = queue_path.read_bytes()
                result = self.run_cli(
                    "scan-complete",
                    "pre-1",
                    "--workspace",
                    str(workspace),
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(queue_path.read_bytes(), before)
                self.assertNotIn(
                    "Pre-research task pre-1 completed",
                    result.stdout + result.stderr,
                )

    def test_pre_completion_propagates_unknown_task_and_transition_failure(self):
        for mode in ("unknown", "blocked"):
            with self.subTest(mode=mode):
                workspace, instruction, queue_path = self.start_pre(
                    f"pre-queue-{mode}"
                )
                output_path = Path(instruction["output_path"])
                output_path.parent.mkdir(parents=True, exist_ok=True)
                output_path.write_text(
                    json.dumps(
                        {
                            "task_id": "pre-1",
                            "candidates": [],
                            "sources": [],
                            "summary": "",
                        }
                    ),
                    encoding="utf-8",
                )
                pending_queue = queue_path.read_bytes()
                task_id = "pre-1"
                if mode == "blocked":
                    queue = json.loads(pending_queue)
                    queue["tasks"][0]["status"] = "blocked"
                    queue_path.write_text(json.dumps(queue), encoding="utf-8")
                else:
                    task_id = "pre-unknown"
                    # Pass evidence validation so the unknown queue ID is what fails.
                    output_path.with_name(f"{task_id}.json").write_text(
                        json.dumps(
                            {
                                "task_id": task_id,
                                "candidates": [],
                                "sources": [],
                                "summary": "",
                            }
                        ),
                        encoding="utf-8",
                    )
                before = queue_path.read_bytes()

                result = self.run_cli(
                    "scan-complete", task_id, "--workspace", str(workspace)
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(queue_path.read_bytes(), before)
                self.assertNotIn(
                    f"Pre-research task {task_id} completed",
                    result.stdout + result.stderr,
                )

    def test_main_completion_binds_evidence_to_selected_task(self):
        workspace, envelope, queue_path = self.start_main("main-validation")
        tasks = envelope["tasks"] if "tasks" in envelope else [envelope["task"]]
        task = next(task for task in tasks if task["task_id"] == "task-1")
        run_dir = Path(task["output_path"]).parent.parent
        plan_path = run_dir / "plan.json"
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
        plan["items"].append({"id": "item-2", "name": "Other item"})
        plan["fields"].append({"id": "field-other", "name": "Other field"})
        plan_path.write_text(json.dumps(plan), encoding="utf-8")
        output_path = Path(task["output_path"])
        output_path.parent.mkdir(parents=True, exist_ok=True)
        original_queue = queue_path.read_bytes()
        valid = finding_for(task)
        cases = {
            "missing": None,
            "malformed-json": "{not-json",
            "malformed-schema": {},
            "embedded-task": {**valid, "task_id": "task-2"},
            "item": {**valid, "item_id": "item-2"},
            "type": {**valid, "type": "github"},
            "fields": {**valid, "field_ids": ["field-other"]},
            "field-data": {
                **valid,
                "findings": [
                    {
                        **valid["findings"][0],
                        "field_data": {"field-other": "wrong task field"},
                    }
                ],
            },
        }
        for name, evidence in cases.items():
            with self.subTest(case=name):
                queue_path.write_bytes(original_queue)
                if evidence is None:
                    output_path.unlink(missing_ok=True)
                elif isinstance(evidence, str):
                    output_path.write_text(evidence, encoding="utf-8")
                else:
                    output_path.write_text(json.dumps(evidence), encoding="utf-8")
                before = queue_path.read_bytes()
                result = self.run_cli(
                    "complete", "task-1", "--workspace", str(workspace)
                )
                output = result.stdout + result.stderr
                self.assertNotEqual(result.returncode, 0, output)
                self.assertEqual(queue_path.read_bytes(), before)
                self.assertNotIn("Validation: PASS", output)
                self.assertNotIn("Task task-1 completed", output)

    def test_main_completion_rejects_unknown_task_and_queue_transition_failure(self):
        for mode in ("unknown", "blocked"):
            with self.subTest(mode=mode):
                workspace, envelope, queue_path = self.start_main(
                    f"main-queue-{mode}"
                )
                tasks = envelope["tasks"] if "tasks" in envelope else [envelope["task"]]
                task = next(task for task in tasks if task["task_id"] == "task-1")
                output_path = Path(task["output_path"])
                selected_id = "task-1"
                if mode == "unknown":
                    selected_id = "task-unknown"
                    task = {**task, "task_id": selected_id}
                    output_path = output_path.with_name(f"{selected_id}.json")
                output_path.parent.mkdir(parents=True, exist_ok=True)
                output_path.write_text(
                    json.dumps(finding_for(task)), encoding="utf-8"
                )
                if mode == "blocked":
                    queue = json.loads(queue_path.read_text(encoding="utf-8"))
                    row = next(
                        row for row in queue["tasks"] if row.get("task_id") == "task-1"
                    )
                    row["status"] = "blocked"
                    queue_path.write_text(json.dumps(queue), encoding="utf-8")
                before = queue_path.read_bytes()

                result = self.run_cli(
                    "complete", selected_id, "--workspace", str(workspace)
                )
                output = result.stdout + result.stderr
                self.assertNotEqual(result.returncode, 0, output)
                self.assertEqual(queue_path.read_bytes(), before)
                self.assertNotIn("Validation: PASS", output)
                self.assertNotIn(f"Task {selected_id} completed", output)

    def test_unified_validate_and_complete_use_task_binding(self):
        workspace, envelope, queue_path = self.start_main("validate-binding")
        tasks = envelope["tasks"] if "tasks" in envelope else [envelope["task"]]
        task = next(task for task in tasks if task["task_id"] == "task-1")
        output_path = Path(task["output_path"])
        evidence = finding_for(task)
        evidence["task_id"] = "task-2"
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(json.dumps(evidence), encoding="utf-8")
        before = queue_path.read_bytes()

        validated = self.run_cli(
            "validate", "--task-id", "task-1", "--workspace", str(workspace)
        )
        self.assertNotEqual(validated.returncode, 0)
        completed = self.run_cli(
            "complete", "task-1", "--workspace", str(workspace)
        )
        self.assertNotEqual(completed.returncode, 0)
        self.assertEqual(queue_path.read_bytes(), before)

    def test_findings_task_ids_cannot_escape_canonical_directories(self):
        workspace, envelope, queue_path = self.start_main("path-containment")
        with chdir(self.project):
            layout = ResearchLayout.resolve(workspace)
        for task_id in ("../task-1", "nested/task-1", "nested\\task-1", "/tmp/task-1"):
            with self.subTest(task_id=task_id):
                with self.assertRaises(LayoutError):
                    deep_research._findings_path(layout, task_id)
                with self.assertRaises(LayoutError):
                    pre_research._pre_findings_path(layout, task_id)
        before = queue_path.read_bytes()
        result = self.run_cli(
            "complete", "../task-1", "--workspace", str(workspace)
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(queue_path.read_bytes(), before)

    def test_dispatch_output_paths_reject_unsafe_task_ids(self):
        workspace, envelope, queue_path = self.start_main("dispatch-containment")
        with chdir(self.project):
            layout = ResearchLayout.resolve(workspace)
        operations = (
            (
                "main",
                lambda: orchestrate.output_dispatch_instructions(
                    [
                        {
                            "task_id": "../escape",
                            "type": "web",
                            "item_id": "item-1",
                            "field_ids": ["field-1"],
                        }
                    ],
                    workspace,
                    layout,
                ),
            ),
            (
                "pre",
                lambda: orchestrate.output_pre_research_instructions(
                    {"task_id": "../escape", "description": "Unsafe"}, workspace, layout
                ),
            ),
        )
        for name, operation in operations:
            with self.subTest(operation=name):
                with redirect_stdout(io.StringIO()):
                    with self.assertRaises(LayoutError):
                        operation()


class ValidatorBindingTest(unittest.TestCase):
    def setUp(self):
        self.plan = {
            "version": 2,
            "items": [{"id": "item-1"}, {"id": "item-2"}],
            "fields": [{"id": "field-1"}, {"id": "field-2"}],
            "tasks": [
                {
                    "id": "task-1",
                    "type": "web",
                    "item_id": "item-1",
                    "field_ids": ["field-1"],
                },
                {
                    "id": "task-2",
                    "type": "github",
                    "item_id": "item-2",
                    "field_ids": ["field-2"],
                },
            ],
        }
        self.findings = {
            "type": "web",
            "task_id": "task-1",
            "item_id": "item-1",
            "field_ids": ["field-1"],
            "findings": [
                {"source": "https://example.com", "field_data": {"field-1": "value"}}
            ],
        }

    def test_valid_task_binding_and_deferred_coverage_policy(self):
        result = findings_validator.validate_findings(
            self.findings, self.plan, task_id="task-1"
        )
        self.assertTrue(result["valid"], result["errors"])

        uncovered = {**self.findings, "findings": []}
        result = findings_validator.validate_findings(
            uncovered, self.plan, task_id="task-1"
        )
        self.assertTrue(result["valid"], result["errors"])
        self.assertTrue(result["warnings"])

    def test_task_binding_rejects_identity_and_field_mismatches(self):
        cases = {
            "embedded-task": {**self.findings, "task_id": "task-2"},
            "item": {**self.findings, "item_id": "item-2"},
            "type": {**self.findings, "type": "github"},
            "fields": {**self.findings, "field_ids": ["field-2"]},
            "field-data": {
                **self.findings,
                "findings": [{"field_data": {"field-2": "wrong"}}],
            },
        }
        for name, findings in cases.items():
            with self.subTest(case=name):
                result = findings_validator.validate_findings(
                    findings, self.plan, task_id="task-1"
                )
                self.assertFalse(result["valid"])
                self.assertTrue(result["errors"])

        result = findings_validator.validate_findings(
            self.findings, self.plan, task_id="task-unknown"
        )
        self.assertFalse(result["valid"])

    def test_unbound_direct_validation_remains_compatible(self):
        result = findings_validator.validate_findings(self.findings, self.plan)
        self.assertTrue(result["valid"], result["errors"])

    def test_malformed_containers_return_clean_validation_failures(self):
        cases = []
        for key in ("items", "fields", "tasks"):
            plan = copy.deepcopy(self.plan)
            plan[key] = None
            cases.append((f"plan-{key}", self.findings, plan))
        cases.extend(
            [
                ("type-container", {**self.findings, "type": []}, self.plan),
                ("fields-string", {**self.findings, "field_ids": "field-1"}, self.plan),
                ("fields-row", {**self.findings, "field_ids": [[]]}, self.plan),
                ("finding-row", {**self.findings, "findings": [None]}, self.plan),
                (
                    "relevance-container",
                    {
                        **self.findings,
                        "findings": [
                            {"source": "https://example.com", "relevance": ["high"]}
                        ],
                    },
                    self.plan,
                ),
            ]
        )
        for name, findings, plan in cases:
            with self.subTest(case=name):
                result = findings_validator.validate_findings(
                    findings, plan, task_id="task-1"
                )
                self.assertFalse(result["valid"])
                self.assertTrue(result["errors"])


class CheckedHelperTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.project = Path(self.temporary.name).resolve()
        self.layout = ResearchLayout.resolve(self.project / "topic", self.project)
        self.task = {
            "id": "task-1",
            "task_id": "task-1",
            "type": "web",
            "item_id": "item-1",
            "field_ids": ["field-1"],
            "focus": "Coverage",
        }

    def test_pre_run_loop_rejects_nonzero_status(self):
        result = subprocess.CompletedProcess(
            ["loop"], 7, stdout='{"error":"missing queue"}', stderr=""
        )
        with patch.object(pre_research.subprocess, "run", return_value=result):
            with self.assertRaisesRegex(LayoutError, "loop|7|missing"):
                pre_research._run_loop(["loop"], self.layout)

    def test_main_loop_init_and_gap_add_check_return_codes(self):
        result = subprocess.CompletedProcess(["loop"], 9, stdout="", stderr="failed")
        operations = (
            ("init", lambda: orchestrate.init_loop_engine([self.task], self.layout)),
            (
                "add",
                lambda: orchestrate.add_gap_tasks(
                    [self.task, {**self.task, "id": "task-2"}], self.layout
                ),
            ),
        )
        for name, operation in operations:
            with self.subTest(operation=name):
                with patch.object(
                    orchestrate.subprocess, "run", return_value=result
                ) as run:
                    with self.assertRaises(LayoutError):
                        operation()
                self.assertEqual(run.call_count, 1)

    def test_orchestration_pre_helpers_fail_visibly(self):
        nonzero = subprocess.CompletedProcess(
            ["pre"], 4, stdout='{"error":"missing queue"}', stderr=""
        )
        operations = (
            (
                "next",
                lambda: orchestrate.pre_research_next(
                    self.layout.workspace, self.layout
                ),
            ),
            (
                "evaluate",
                lambda: orchestrate.pre_research_evaluate(
                    self.layout.workspace, self.layout
                ),
            ),
            (
                "init",
                lambda: orchestrate.pre_research_init(
                    self.layout.workspace, "q", self.layout
                ),
            ),
            (
                "complete",
                lambda: orchestrate.pre_research_complete(
                    self.layout.workspace, "pre-1", self.layout
                ),
            ),
            (
                "finalize",
                lambda: orchestrate.pre_research_finalize(
                    self.layout.workspace, self.layout
                ),
            ),
        )
        for name, operation in operations:
            with self.subTest(operation=name, status="nonzero"):
                with patch.object(orchestrate.subprocess, "run", return_value=nonzero):
                    with self.assertRaises(LayoutError):
                        operation()

        for helper in (
            orchestrate.pre_research_next,
            orchestrate.pre_research_evaluate,
        ):
            with self.subTest(helper=helper.__name__, malformed=True):
                with patch.object(orchestrate, "_run_capture", return_value="{bad"):
                    with self.assertRaises(LayoutError):
                        helper(self.layout.workspace, self.layout)

        with patch.object(
            orchestrate, "_run_capture", return_value='{"error":"missing queue"}'
        ):
            with self.assertRaisesRegex(LayoutError, "task|error|invalid"):
                orchestrate.pre_research_next(self.layout.workspace, self.layout)

    def test_pre_next_rejects_malformed_or_error_task_json(self):
        args = type("Args", (), {"workspace": str(self.layout.workspace)})()
        with patch.object(pre_research.ResearchLayout, "resolve", return_value=self.layout):
            for output in ("{bad", '{"error":"missing queue"}', "[]"):
                with self.subTest(output=output):
                    with patch.object(pre_research, "_run_loop", return_value=output):
                        with self.assertRaises(LayoutError):
                            pre_research.cmd_next(args)

    def test_run_all_returns_helper_failure_and_retains_current_phase(self):
        phases = {
            "gap_analysis": "gap_analysis.py",
            "merging": "merge.py",
            "reporting": "synthesize.py",
            "auditing": "audit.py",
            "packaging": "package.py",
        }
        for phase, script in phases.items():
            with self.subTest(phase=phase):
                with tempfile.TemporaryDirectory() as tmp:
                    project = Path(tmp).resolve()
                    workspace = project / "topic"
                    layout = ResearchLayout.resolve(workspace, project)
                    orchestrate.save_state(
                        layout,
                        {
                            "phase": phase,
                            "loop": 0,
                            "query": "Failure handling",
                            "template": "survey",
                            "workspace": str(workspace),
                            "run_id": layout.run_id,
                        },
                    )
                    stdout = io.StringIO()
                    with chdir(project), patch.object(
                        orchestrate, "run_script", return_value=19
                    ) as run_script, redirect_stdout(stdout):
                        rc = orchestrate.run_all(
                            "Failure handling",
                            workspace,
                            "survey",
                            resume=True,
                            skip_pre_research=True,
                        )
                    self.assertEqual(rc, 19)
                    self.assertEqual(run_script.call_args.args[0], script)
                    checkpoint = json.loads(
                        layout.orchestration_state_path.read_text(encoding="utf-8")
                    )
                    self.assertEqual(checkpoint["phase"], phase)
                    self.assertNotIn("Research complete", stdout.getvalue())

    def test_run_all_pre_helper_errors_return_nonzero_without_phase_advance(self):
        for stage in ("init", "finalize"):
            with self.subTest(stage=stage):
                with tempfile.TemporaryDirectory() as tmp:
                    project = Path(tmp).resolve()
                    workspace = project / "topic"
                    layout = ResearchLayout.resolve(workspace, project)
                    patches = []
                    if stage == "init":
                        patches.append(
                            patch.object(
                                orchestrate,
                                "pre_research_init",
                                side_effect=LayoutError("init failed"),
                            )
                        )
                        resume = False
                    else:
                        orchestrate.save_state(
                            layout,
                            {
                                "phase": "pre_research",
                                "loop": 0,
                                "query": "Failure handling",
                                "template": "survey",
                                "workspace": str(workspace),
                                "run_id": layout.run_id,
                            },
                        )
                        patches.extend(
                            [
                                patch.object(
                                    orchestrate, "pre_research_next", return_value=None
                                ),
                                patch.object(
                                    orchestrate,
                                    "pre_research_evaluate",
                                    return_value={"should_continue": False},
                                ),
                                patch.object(
                                    orchestrate,
                                    "pre_research_finalize",
                                    side_effect=LayoutError("finalize failed"),
                                ),
                            ]
                        )
                        resume = True
                    stdout = io.StringIO()
                    stderr = io.StringIO()
                    with chdir(project), patches[0]:
                        if len(patches) == 1:
                            with redirect_stdout(stdout), redirect_stderr(stderr):
                                rc = orchestrate.run_all(
                                    "Failure handling", workspace, "survey", resume=resume
                                )
                        else:
                            with patches[1], patches[2]:
                                with redirect_stdout(stdout), redirect_stderr(stderr):
                                    rc = orchestrate.run_all(
                                        "Failure handling",
                                        workspace,
                                        "survey",
                                        resume=resume,
                                    )
                    self.assertNotEqual(rc, 0)
                    checkpoint = json.loads(
                        layout.orchestration_state_path.read_text(encoding="utf-8")
                    )
                    self.assertEqual(checkpoint["phase"], "pre_research")
                    self.assertNotIn("Research complete", stdout.getvalue())
                    self.assertIn("failed", stderr.getvalue())


class CheckpointAtomicityTest(unittest.TestCase):
    def assert_atomic_failure(self, module, layout: ResearchLayout, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        original = b'{"phase":"previous","protected":true}\n'
        path.write_bytes(original)
        with patch.object(module.os, "replace", side_effect=OSError("injected")):
            with self.assertRaisesRegex(OSError, "injected"):
                module.save_state(layout, {"phase": "replacement"})
        self.assertEqual(path.read_bytes(), original)
        self.assertEqual(
            [entry.name for entry in path.parent.iterdir() if entry != path], []
        )

    def test_orchestration_checkpoint_failure_preserves_previous_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            layout = ResearchLayout.resolve(project / "topic", project)
            self.assert_atomic_failure(
                orchestrate, layout, layout.orchestration_state_path
            )

    def test_pre_research_checkpoint_failure_preserves_previous_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            layout = ResearchLayout.resolve(project / "topic", project)
            self.assert_atomic_failure(
                pre_research, layout, layout.pre_research_state_path
            )


if __name__ == "__main__":
    unittest.main()
