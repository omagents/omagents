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
        "usage": {"search_calls": 1, "fetch_calls": 1, "elapsed_seconds": 1},
    }


def sufficient_pre_finding() -> dict:
    return {
        "task_id": "pre-1",
        "candidates": [
            {
                "name": f"Candidate {index}",
                "vendor": "Test",
                "note": "Candidate note",
                "source": f"https://example.com/source-{index % 3}",
            }
            for index in range(5)
        ],
        "sources": [f"https://example.com/source-{index}" for index in range(3)],
        "summary": "Sufficient landscape coverage",
        "usage": {"search_calls": 1, "fetch_calls": 1, "elapsed_seconds": 1},
    }


def empty_pre_finding(task_id: str = "pre-1") -> dict:
    return {
        "task_id": task_id,
        "candidates": [],
        "sources": [],
        "summary": "",
        "outcome": {
            "status": "no_evidence",
            "attempted_queries": ["landscape query"],
            "reason": "No relevant landscape evidence was available",
        },
        "usage": {"search_calls": 1, "fetch_calls": 0, "elapsed_seconds": 1},
    }


def envelope_tasks(envelope: dict) -> list[dict]:
    if "tasks" in envelope:
        return envelope["tasks"]
    return [envelope["task"]]


def envelope_dispatches(envelope: dict) -> list[dict]:
    return envelope.get("dispatches", [envelope])


def embedded_command(prompt: str, marker: str) -> str:
    return next(
        line.split(marker, 1)[1]
        for line in prompt.splitlines()
        if marker in line
    )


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
            "--discover",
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
        self.assertIn("Research complete!", resumed.stdout)
        self.assertNotIn('"name": "task-1"', resumed.stdout)
        self.assertTrue((workspace / "report.md").is_file())

    def test_gap_instructed_completion_uses_plan_identity_and_prevents_redispatch(self):
        workspace, envelope, queue_path = self.start_main("gap completion")
        initial_tasks = envelope_tasks(envelope)
        run_dir = Path(initial_tasks[0]["output_path"]).parent.parent
        plan_path = run_dir / "plan.json"
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
        plan["fields"].append(
            {
                "id": "field-gap",
                "name": "Missing dimension",
                "category": "General",
                "description": "A required field with no initial research task",
                "required": True,
            }
        )
        plan_path.write_text(json.dumps(plan), encoding="utf-8")

        gap_dispatch = None
        for _ in range(6):
            dispatches = envelope_dispatches(envelope)
            gap_dispatch = next(
                (
                    dispatch
                    for dispatch in dispatches
                    if dispatch.get("name", "").startswith("task-r1-")
                ),
                None,
            )
            if gap_dispatch is not None:
                break
            for task in envelope_tasks(envelope):
                dispatch = next(
                    item
                    for item in dispatches
                    if item.get("name") == task["task_id"]
                )
                output_path = Path(task["output_path"])
                output_path.parent.mkdir(parents=True, exist_ok=True)
                output_path.write_text(
                    json.dumps(finding_for(task)), encoding="utf-8"
                )
                command = embedded_command(dispatch["prompt"], MAIN_COMPLETE_MARKER)
                completed = self.run_shell(command)
                self.assertEqual(
                    completed.returncode,
                    0,
                    f"stdout:\n{completed.stdout}\nstderr:\n{completed.stderr}",
                )
            resumed = self.run_cli(
                "run-all", "--resume", "--workspace", str(workspace), expected=0
            )
            envelope = dispatch_from(resumed.stdout)

        self.assertIsNotNone(gap_dispatch, "A real round-1 gap dispatch was not reached")
        gap_id = gap_dispatch["name"]
        gap_task = next(
            task for task in envelope_tasks(envelope) if task["task_id"] == gap_id
        )
        output_path = Path(gap_task["output_path"])
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(json.dumps(finding_for(gap_task)), encoding="utf-8")

        command = embedded_command(gap_dispatch["prompt"], MAIN_COMPLETE_MARKER)
        completed = self.run_shell(command)
        self.assertEqual(
            completed.returncode,
            0,
            f"Gap completion command failed:\n{completed.stdout}\n{completed.stderr}",
        )

        queue = json.loads(queue_path.read_text(encoding="utf-8"))
        row = next(row for row in queue["tasks"] if row.get("task_id") == gap_id)
        self.assertEqual(row["status"], "completed")
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
        selected = next(task for task in plan["tasks"] if task.get("id") == gap_id)
        for key in ("item_id", "type", "field_ids"):
            self.assertEqual(selected[key], gap_task[key])

        resumed = self.run_cli(
            "run-all", "--resume", "--workspace", str(workspace), expected=0
        )
        self.assertIn("Research complete!", resumed.stdout)
        self.assertNotIn(f'"name": "{gap_id}"', resumed.stdout)

    def test_pre_remediation_pending_gap_dispatch_is_upgraded_before_completion(self):
        workspace, envelope, queue_path = self.start_main("legacy pending gap upgrade")
        initial_tasks = envelope_tasks(envelope)
        run_dir = Path(initial_tasks[0]["output_path"]).parent.parent
        plan_path = run_dir / "plan.json"
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
        plan["fields"].append(
            {
                "id": "field-gap",
                "name": "Missing dimension",
                "category": "General",
                "description": "A required field with no initial research task",
                "required": True,
            }
        )
        plan_path.write_text(json.dumps(plan), encoding="utf-8")

        gap_dispatch = None
        for _ in range(6):
            dispatches = envelope_dispatches(envelope)
            gap_dispatch = next(
                (
                    dispatch
                    for dispatch in dispatches
                    if dispatch.get("name", "").startswith("task-r1-")
                ),
                None,
            )
            if gap_dispatch is not None:
                break
            for task in envelope_tasks(envelope):
                dispatch = next(
                    item
                    for item in dispatches
                    if item.get("name") == task["task_id"]
                )
                output_path = Path(task["output_path"])
                output_path.parent.mkdir(parents=True, exist_ok=True)
                output_path.write_text(
                    json.dumps(finding_for(task)), encoding="utf-8"
                )
                command = embedded_command(dispatch["prompt"], MAIN_COMPLETE_MARKER)
                completed = self.run_shell(command)
                self.assertEqual(
                    completed.returncode,
                    0,
                    f"stdout:\n{completed.stdout}\nstderr:\n{completed.stderr}",
                )
            resumed = self.run_cli(
                "run-all", "--resume", "--workspace", str(workspace), expected=0
            )
            envelope = dispatch_from(resumed.stdout)

        self.assertIsNotNone(gap_dispatch, "A real round-1 gap dispatch was not reached")
        gap_id = gap_dispatch["name"]

        # Reconstruct the legal pre-Task-3 byte shape: the old writer committed
        # the pending queue row and gap checkpoint but never wrote plan identity.
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
        self.assertTrue(any(task.get("id") == gap_id for task in plan["tasks"]))
        plan["tasks"] = [task for task in plan["tasks"] if task.get("id") != gap_id]
        plan_path.write_text(json.dumps(plan, indent=2), encoding="utf-8")
        with chdir(self.project):
            layout = ResearchLayout.resolve(workspace)
        gap_checkpoint = json.loads(layout.gap_path.read_text(encoding="utf-8"))
        checkpoint_definitions = [
            task
            for task in gap_checkpoint["new_tasks"]
            if task.get("id") == gap_id
        ]
        self.assertEqual(len(checkpoint_definitions), 1)
        queue = json.loads(queue_path.read_text(encoding="utf-8"))
        legacy_row = next(row for row in queue["tasks"] if row.get("task_id") == gap_id)
        self.assertEqual(legacy_row["status"], "pending")
        self.assertFalse(any(task.get("id") == gap_id for task in plan["tasks"]))
        self.run_cli(
            "requeue",
            gap_id,
            "--workspace",
            str(workspace),
            "--dispatch-id",
            gap_dispatch["dispatch_id"],
            "--outcome",
            "interrupted",
            "--reason",
            "Interrupted before the legacy identity upgrade",
        )

        upgraded = self.run_cli(
            "run-all", "--resume", "--workspace", str(workspace), expected=0
        )
        upgraded_envelope = dispatch_from(upgraded.stdout)
        upgraded_dispatch = next(
            dispatch
            for dispatch in envelope_dispatches(upgraded_envelope)
            if dispatch.get("name") == gap_id
        )
        gap_task = next(
            task
            for task in envelope_tasks(upgraded_envelope)
            if task["task_id"] == gap_id
        )
        output_path = Path(gap_task["output_path"])
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(json.dumps(finding_for(gap_task)), encoding="utf-8")

        # Execute the literal command emitted by the upgraded old checkpoint.
        command = embedded_command(upgraded_dispatch["prompt"], MAIN_COMPLETE_MARKER)
        completed = self.run_shell(command)
        self.assertEqual(
            completed.returncode,
            0,
            "The upgraded legacy gap command must know its canonical plan identity:"
            f"\nstdout:\n{completed.stdout}\nstderr:\n{completed.stderr}",
        )
        queue = json.loads(queue_path.read_text(encoding="utf-8"))
        row = next(row for row in queue["tasks"] if row.get("task_id") == gap_id)
        self.assertEqual(row["status"], "completed")
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
        selected = next(task for task in plan["tasks"] if task.get("id") == gap_id)
        for key in ("item_id", "type", "field_ids", "focus", "iteration"):
            self.assertEqual(selected[key], checkpoint_definitions[0][key])

        resumed = self.run_cli(
            "run-all", "--resume", "--workspace", str(workspace), expected=0
        )
        self.assertIn("Research complete!", resumed.stdout)
        self.assertNotIn(f'"name": "{gap_id}"', resumed.stdout)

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
            json.dumps(empty_pre_finding()),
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

    def test_pre_initialization_marker_recovers_legacy_queues_without_reset(self):
        for mode in ("active", "completed", "corrupt"):
            with self.subTest(mode=mode):
                with tempfile.TemporaryDirectory() as tmp:
                    original_project = self.project
                    self.project = Path(tmp).resolve()
                    try:
                        workspace, instruction, queue_path = self.start_pre(
                            f"pre-recovery-{mode}"
                        )
                        if mode == "completed":
                            output_path = Path(instruction["output_path"])
                            output_path.parent.mkdir(parents=True, exist_ok=True)
                            output_path.write_text(
                                json.dumps(empty_pre_finding()),
                                encoding="utf-8",
                            )
                            self.run_cli(
                                "scan-complete",
                                "pre-1",
                                "--workspace",
                                str(workspace),
                                expected=0,
                            )
                        with chdir(self.project):
                            layout = ResearchLayout.resolve(workspace)
                        pre_state_path = layout.pre_research_state_path
                        pre_state = json.loads(
                            pre_state_path.read_text(encoding="utf-8")
                        )
                        pre_state.pop("initialized", None)
                        pre_state.pop("finalized", None)
                        pre_state.pop("finalized_at", None)
                        pre_state_path.write_text(
                            json.dumps(pre_state), encoding="utf-8"
                        )
                        if mode == "corrupt":
                            queue_path.write_text("{not-json", encoding="utf-8")
                        before = queue_path.read_bytes()

                        stdout = io.StringIO()
                        stderr = io.StringIO()
                        with chdir(self.project), patch.object(
                            orchestrate,
                            "pre_research_init",
                            side_effect=AssertionError("legacy queue was reinitialized"),
                        ) as init:
                            with redirect_stdout(stdout), redirect_stderr(stderr):
                                rc = orchestrate.run_all(
                                    "", workspace, "survey", resume=True
                                )
                        init.assert_not_called()
                        if mode == "corrupt":
                            self.assertNotEqual(rc, 0)
                            self.assertEqual(queue_path.read_bytes(), before)
                            self.assertIn("loop", stderr.getvalue().lower())
                            continue

                        self.assertEqual(
                            rc,
                            0,
                            f"stdout:\n{stdout.getvalue()}\nstderr:\n{stderr.getvalue()}",
                        )
                        dispatch = dispatch_from(stdout.getvalue())
                        queue = json.loads(queue_path.read_text(encoding="utf-8"))
                        first = next(
                            row for row in queue["tasks"] if row["task_id"] == "pre-1"
                        )
                        if mode == "active":
                            self.assertEqual(dispatch["action"], "awaiting_dispatches")
                            self.assertEqual(first["status"], "pending")
                            self.assertEqual(dispatch["leases"][0]["task_id"], "pre-1")
                            self.assertEqual(queue_path.read_bytes(), before)
                        else:
                            self.assertEqual(dispatch["action"], "pre_research_search")
                            self.assertEqual(first["status"], "completed")
                            self.assertEqual(dispatch["task"]["task_id"], "pre-2")
                        recovered_state = json.loads(
                            pre_state_path.read_text(encoding="utf-8")
                        )
                        self.assertIs(recovered_state.get("initialized"), True)
                    finally:
                        self.project = original_project

    def test_pre_finalization_checkpoint_failure_recovers_on_next_resume(self):
        workspace, instruction, queue_path = self.start_pre("pre-checkpoint-recovery")
        output_path = Path(instruction["output_path"])
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(
            json.dumps(sufficient_pre_finding()), encoding="utf-8"
        )
        self.run_cli(
            "scan-complete", "pre-1", "--workspace", str(workspace), expected=0
        )
        with chdir(self.project):
            layout = ResearchLayout.resolve(workspace)
        checkpoint_path = layout.orchestration_state_path
        retained_checkpoint = None
        real_replace = os.replace

        def fail_planning_checkpoint(source, destination):
            nonlocal retained_checkpoint
            if Path(destination) == checkpoint_path:
                candidate = json.loads(Path(source).read_text(encoding="utf-8"))
                if candidate.get("phase") == "planning":
                    raise OSError("injected planning checkpoint failure")
                real_replace(source, destination)
                retained_checkpoint = checkpoint_path.read_bytes()
                return
            return real_replace(source, destination)

        with chdir(self.project), patch.object(
            orchestrate.os, "replace", side_effect=fail_planning_checkpoint
        ):
            with self.assertRaisesRegex(OSError, "injected planning checkpoint"):
                orchestrate.run_all("", workspace, "survey", resume=True)

        self.assertIsNotNone(retained_checkpoint)
        self.assertEqual(checkpoint_path.read_bytes(), retained_checkpoint)
        self.assertTrue(layout.pre_research_path.is_file())
        self.assertFalse(queue_path.exists())

        resumed = self.run_cli(
            "run-all", "--resume", "--workspace", str(workspace), expected=0
        )
        dispatch = dispatch_from(resumed.stdout)
        self.assertIn(dispatch["action"], {"dispatch_subagent", "dispatch_subagents_batch"})
        pre_state = json.loads(
            layout.pre_research_state_path.read_text(encoding="utf-8")
        )
        self.assertTrue(pre_state["finalized"])

    def test_markerless_finalized_pre_research_handoff_is_adopted(self):
        for layout_mode in ("new-layout", "legacy-workspace"):
            with self.subTest(layout=layout_mode):
                with tempfile.TemporaryDirectory() as tmp:
                    original_project = self.project
                    self.project = Path(tmp).resolve()
                    try:
                        if layout_mode == "new-layout":
                            workspace, instruction, queue_path = self.start_pre(
                                "pre-markerless-finalized"
                            )
                        else:
                            workspace = self.project / "legacy-finalized"
                            workspace.mkdir(parents=True)
                            # A real legacy marker selects the original public
                            # workspace and unnamespaced queue before startup.
                            (workspace / "pre_research_state.json").write_text(
                                json.dumps(
                                    {
                                        "phase": "pre_research",
                                        "query": "Pre-completion integration",
                                        "workspace": str(workspace),
                                    }
                                ),
                                encoding="utf-8",
                            )
                            started = self.run_cli(
                                "run-all",
                                "--query",
                                "Pre-completion integration",
                                "--workspace",
                                str(workspace),
                                "--discover",
                                expected=0,
                            )
                            instruction = dispatch_from(started.stdout)
                            with chdir(self.project):
                                initial_layout = ResearchLayout.resolve(workspace)
                            self.assertTrue(initial_layout.legacy)
                            queue_path = initial_layout.loop_state_path(pre=True)

                        output_path = Path(instruction["output_path"])
                        output_path.parent.mkdir(parents=True, exist_ok=True)
                        output_path.write_text(
                            json.dumps(sufficient_pre_finding()), encoding="utf-8"
                        )
                        self.run_cli(
                            "scan-complete",
                            "pre-1",
                            "--workspace",
                            str(workspace),
                            expected=0,
                        )
                        with chdir(self.project):
                            layout = ResearchLayout.resolve(workspace)
                        self.assertEqual(
                            layout.legacy, layout_mode == "legacy-workspace"
                        )

                        # Run finalization, then remove only the markers that the
                        # original writer did not have. The resulting bytes are
                        # the old committed handoff: consolidated output exists,
                        # finalization reset the queue, and planning never began.
                        pre_state = json.loads(
                            layout.pre_research_state_path.read_text(encoding="utf-8")
                        )
                        for marker in ("initialized", "finalized", "finalized_at"):
                            pre_state.pop(marker, None)
                        layout.pre_research_state_path.write_text(
                            json.dumps(pre_state, indent=2), encoding="utf-8"
                        )
                        args = type("Args", (), {"workspace": str(workspace)})()
                        with chdir(self.project), redirect_stdout(io.StringIO()):
                            self.assertEqual(pre_research.cmd_finalize(args), 0)
                        pre_state = json.loads(
                            layout.pre_research_state_path.read_text(encoding="utf-8")
                        )
                        for marker in ("initialized", "finalized", "finalized_at"):
                            pre_state.pop(marker, None)
                        layout.pre_research_state_path.write_text(
                            json.dumps(pre_state, indent=2), encoding="utf-8"
                        )
                        consolidated_before = layout.pre_research_path.read_bytes()
                        self.assertFalse(queue_path.exists())
                        checkpoint = json.loads(
                            layout.orchestration_state_path.read_text(encoding="utf-8")
                        )
                        self.assertEqual(checkpoint["phase"], "pre_research")
                        self.assertNotIn("finalized", pre_state)

                        stdout = io.StringIO()
                        stderr = io.StringIO()
                        with chdir(self.project), patch.object(
                            orchestrate,
                            "pre_research_init",
                            wraps=orchestrate.pre_research_init,
                        ) as initialize:
                            with redirect_stdout(stdout), redirect_stderr(stderr):
                                rc = orchestrate.run_all(
                                    "", workspace, "survey", resume=True
                                )
                        self.assertEqual(
                            rc,
                            0,
                            f"stdout:\n{stdout.getvalue()}\nstderr:\n{stderr.getvalue()}",
                        )
                        dispatch = dispatch_from(stdout.getvalue())
                        self.assertIn(
                            dispatch["action"],
                            {"dispatch_subagent", "dispatch_subagents_batch"},
                            "The old finalized handoff was reinitialized into pre-1:"
                            f"\n{stdout.getvalue()}",
                        )
                        initialize.assert_not_called()
                        self.assertNotIn("pre_research_search", stdout.getvalue())
                        self.assertFalse(queue_path.exists())
                        self.assertEqual(
                            layout.pre_research_path.read_bytes(), consolidated_before
                        )
                        adopted = json.loads(
                            layout.pre_research_state_path.read_text(encoding="utf-8")
                        )
                        self.assertIs(adopted.get("initialized"), True)
                        self.assertIs(adopted.get("finalized"), True)
                    finally:
                        self.project = original_project

    def test_pre_finalized_marker_survives_reset_failure_and_retries_idempotently(self):
        workspace, instruction, queue_path = self.start_pre("pre-reset-recovery")
        output_path = Path(instruction["output_path"])
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(
            json.dumps(sufficient_pre_finding()), encoding="utf-8"
        )
        self.run_cli(
            "scan-complete", "pre-1", "--workspace", str(workspace), expected=0
        )
        with chdir(self.project):
            layout = ResearchLayout.resolve(workspace)
        args = type("Args", (), {"workspace": str(workspace)})()
        original_queue = queue_path.read_bytes()

        with chdir(self.project), patch.object(
            pre_research,
            "_run_loop",
            side_effect=LayoutError("injected reset failure"),
        ):
            with self.assertRaisesRegex(LayoutError, "injected reset failure"):
                pre_research.cmd_finalize(args)

        self.assertEqual(queue_path.read_bytes(), original_queue)
        pre_state = json.loads(
            layout.pre_research_state_path.read_text(encoding="utf-8")
        )
        self.assertIs(pre_state.get("finalized"), True)
        consolidated_before = layout.pre_research_path.read_bytes()

        with chdir(self.project), patch.object(
            pre_research,
            "_run_loop",
            side_effect=AssertionError("finalized pre-research required its queue"),
        ) as loop:
            next_stdout = io.StringIO()
            with redirect_stdout(next_stdout):
                self.assertEqual(pre_research.cmd_next(args), 0)
            evaluate_stdout = io.StringIO()
            with redirect_stdout(evaluate_stdout):
                self.assertEqual(pre_research.cmd_evaluate(args), 0)
        loop.assert_not_called()
        self.assertEqual(next_stdout.getvalue().strip(), "null")
        self.assertFalse(json.loads(evaluate_stdout.getvalue())["should_continue"])

        finalize_stdout = io.StringIO()
        with chdir(self.project), redirect_stdout(finalize_stdout):
            self.assertEqual(pre_research.cmd_finalize(args), 0)
        self.assertFalse(queue_path.exists())
        self.assertEqual(layout.pre_research_path.read_bytes(), consolidated_before)

        with chdir(self.project), redirect_stdout(io.StringIO()):
            self.assertEqual(pre_research.cmd_finalize(args), 0)
        self.assertEqual(layout.pre_research_path.read_bytes(), consolidated_before)

    def test_pre_completion_rejects_invalid_evidence_without_mutation_or_success(self):
        workspace, instruction, queue_path = self.start_pre("pre-validation")
        output_path = Path(instruction["output_path"])
        output_path.parent.mkdir(parents=True, exist_ok=True)
        original_queue = queue_path.read_bytes()
        valid = empty_pre_finding()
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
                    json.dumps(empty_pre_finding()),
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
                        json.dumps(empty_pre_finding(task_id)),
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
            "missing": (None, r"findings not found"),
            "malformed-json": ("{not-json", r"Expecting property name"),
            "malformed-schema": ({}, r"Missing required field"),
            "embedded-task": (
                {**valid, "task_id": "task-2"},
                r"does not match selected task",
            ),
            "item": (
                {**valid, "item_id": "item-2"},
                r"does not match selected task item_id",
            ),
            "type": (
                {**valid, "type": "github"},
                r"does not match selected task type",
            ),
            "fields": (
                {**valid, "field_ids": ["field-other"]},
                r"do not match selected task field_ids",
            ),
            "field-data": (
                {
                    **valid,
                    "findings": [
                        {
                            **valid["findings"][0],
                            "field_data": {"field-other": "wrong task field"},
                        }
                    ],
                },
                r"not requested by selected task",
            ),
        }
        for name, (evidence, expected_error) in cases.items():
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
                self.assertRegex(output, expected_error)
                self.assertEqual(queue_path.read_bytes(), before)
                self.assertNotIn("Validation: PASS", output)
                self.assertNotIn("Task task-1 completed", output)

    def test_main_completion_rejects_unknown_task_and_queue_transition_failure(self):
        for mode in ("unknown", "queue-missing", "blocked"):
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
                expected_errors = {
                    "unknown": r"Unknown selected task_id 'task-unknown'",
                    "queue-missing": r'Task task-1 not found',
                    "blocked": r"Task task-1 is blocked; cannot complete",
                }
                if mode == "queue-missing":
                    queue = json.loads(queue_path.read_text(encoding="utf-8"))
                    queue["tasks"] = [
                        row
                        for row in queue["tasks"]
                        if row.get("task_id") != "task-1"
                    ]
                    queue_path.write_text(json.dumps(queue), encoding="utf-8")
                elif mode == "blocked":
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
                self.assertRegex(output, expected_errors[mode])
                self.assertEqual(queue_path.read_bytes(), before)
                self.assertNotIn(f"Task {selected_id} completed with outcome", output)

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
        self.assertRegex(
            validated.stdout + validated.stderr, r"does not match selected task"
        )
        completed = self.run_cli(
            "complete", "task-1", "--workspace", str(workspace)
        )
        self.assertNotEqual(completed.returncode, 0)
        self.assertRegex(
            completed.stdout + completed.stderr, r"does not match selected task"
        )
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
        self.assertFalse(result["valid"], result["errors"])
        self.assertTrue(result["warnings"])
        no_evidence = {
            **uncovered,
            "outcome": {
                "status": "no_evidence",
                "attempted_queries": ["targeted query"],
                "reason": "No source contained the requested field",
            },
        }
        result = findings_validator.validate_findings(
            no_evidence, self.plan, task_id="task-1"
        )
        self.assertTrue(result["valid"], result["errors"])
        self.assertEqual(result["outcome"], "no_evidence")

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

    def write_plan(self, tasks: list[dict]) -> bytes:
        self.layout.plan_path.parent.mkdir(parents=True, exist_ok=True)
        contents = json.dumps(
            {
                "version": 2,
                "items": [{"id": "item-1"}],
                "fields": [{"id": "field-1"}, {"id": "field-2"}],
                "tasks": tasks,
            },
            indent=2,
        ).encode("utf-8")
        self.layout.plan_path.write_bytes(contents)
        return contents

    def write_queue(self, tasks: list[dict]) -> bytes:
        queue_path = self.layout.loop_state_path()
        queue_path.parent.mkdir(parents=True, exist_ok=True)
        rows = []
        for index, task in enumerate(tasks):
            row = dict(task)
            row.setdefault("id", index + 1)
            row.setdefault("status", "pending")
            row.setdefault("attempts", 0)
            rows.append(row)
        state = {
            "skill": self.layout.loop_skill(),
            "created_at": "2026-01-01T00:00:00",
            "updated_at": "2026-01-01T00:00:00",
            "tasks": rows,
            "stats": {
                "total": len(rows),
                "pending": sum(row["status"] == "pending" for row in rows),
                "completed": sum(row["status"] == "completed" for row in rows),
                "blocked": sum(row["status"] == "blocked" for row in rows),
                "retried": 0,
            },
        }
        contents = json.dumps(state, indent=2).encode("utf-8")
        queue_path.write_bytes(contents)
        return contents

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
                    [
                        self.task,
                        {**self.task, "id": "task-2", "task_id": "task-2"},
                    ],
                    self.layout,
                ),
            ),
        )
        for name, operation in operations:
            with self.subTest(operation=name):
                if name == "add":
                    self.write_plan([])
                with patch.object(
                    orchestrate.subprocess, "run", return_value=result
                ) as run:
                    with self.assertRaises(LayoutError):
                        operation()
                self.assertEqual(run.call_count, 1)

    def test_gap_plan_identities_persist_before_queue_handoff(self):
        self.write_plan([])
        gap = {
            "id": "task-r1-2",
            "type": "web",
            "item_id": "item-1",
            "field_ids": ["field-2"],
            "focus": "Fill the missing field",
            "status": "pending",
            "iteration": 1,
        }
        plan_identities_at_handoff = []

        def queue_result(*args, **kwargs):
            plan = json.loads(self.layout.plan_path.read_text(encoding="utf-8"))
            plan_identities_at_handoff.append(
                [task.get("id") for task in plan["tasks"]]
            )
            return subprocess.CompletedProcess(args[0], 0, stdout="", stderr="")

        with patch.object(orchestrate.subprocess, "run", side_effect=queue_result):
            orchestrate.add_gap_tasks([gap], self.layout)

        self.assertEqual(plan_identities_at_handoff, [["task-r1-2"]])
        plan = json.loads(self.layout.plan_path.read_text(encoding="utf-8"))
        self.assertEqual(plan["tasks"], [gap])

    def test_gap_plan_atomic_failure_prevents_queue_handoff(self):
        original_plan = self.write_plan([])
        gap = {
            "id": "task-r1-2",
            "type": "web",
            "item_id": "item-1",
            "field_ids": ["field-2"],
        }
        result = subprocess.CompletedProcess(["loop"], 0, stdout="", stderr="")
        with patch.object(orchestrate.os, "replace", side_effect=OSError("plan failed")):
            with patch.object(orchestrate.subprocess, "run", return_value=result) as run:
                with self.assertRaisesRegex(OSError, "plan failed"):
                    orchestrate.add_gap_tasks([gap], self.layout)
        run.assert_not_called()
        self.assertEqual(self.layout.plan_path.read_bytes(), original_plan)

    def test_gap_plan_equal_and_conflicting_ids_never_silently_replace(self):
        gap = {
            "id": "task-r1-2",
            "type": "web",
            "item_id": "item-1",
            "field_ids": ["field-2"],
            "focus": "Original definition",
        }
        original_plan = self.write_plan([gap])
        result = subprocess.CompletedProcess(["loop"], 0, stdout="", stderr="")
        with patch.object(orchestrate.subprocess, "run", return_value=result) as run:
            orchestrate.add_gap_tasks([gap], self.layout)
        self.assertEqual(run.call_count, 1, "The queue must still be reconciled")
        self.assertEqual(self.layout.plan_path.read_bytes(), original_plan)

        conflict = {**gap, "field_ids": ["field-1"]}
        with patch.object(orchestrate.subprocess, "run", return_value=result) as run:
            with self.assertRaisesRegex(LayoutError, "conflict|different"):
                orchestrate.add_gap_tasks([conflict], self.layout)
        run.assert_not_called()
        self.assertEqual(self.layout.plan_path.read_bytes(), original_plan)

    def test_pending_gap_dispatch_conflicts_fail_before_output_or_mutation(self):
        gap = {
            "id": "task-r1-2",
            "type": "web",
            "item_id": "item-1",
            "field_ids": ["field-2"],
            "focus": "Original definition",
            "status": "pending",
            "iteration": 1,
        }
        queue_task = {
            "task_id": gap["id"],
            "type": gap["type"],
            "item_id": gap["item_id"],
            "field_ids": gap["field_ids"],
            "focus": gap["focus"],
            "description": gap["focus"],
        }
        self.layout.gap_path.parent.mkdir(parents=True, exist_ok=True)
        self.layout.gap_path.write_text(
            json.dumps({"should_continue": True, "new_tasks": [gap]}),
            encoding="utf-8",
        )
        for mode in ("conflicting-plan", "ambiguous-plan"):
            with self.subTest(mode=mode):
                planned = (
                    [{**gap, "field_ids": ["field-1"]}]
                    if mode == "conflicting-plan"
                    else [gap, gap]
                )
                original_plan = self.write_plan(planned)
                original_queue = self.write_queue([queue_task])
                pending = json.loads(original_queue)["tasks"][0]
                stdout = io.StringIO()
                with patch.dict(
                    os.environ, {"OMAGENTS_SEARCH_PROVIDER": "auto"}
                ), redirect_stdout(stdout):
                    with self.assertRaisesRegex(
                        LayoutError, "conflict|different|ambiguous"
                    ):
                        orchestrate.output_dispatch_instructions(
                            [pending], self.layout.workspace, self.layout
                        )
                self.assertNotIn('"action": "dispatch_subagent"', stdout.getvalue())
                self.assertEqual(self.layout.plan_path.read_bytes(), original_plan)
                self.assertEqual(
                    self.layout.loop_state_path().read_bytes(), original_queue
                )

    def test_gap_queue_conflicts_preserve_plan_and_queue(self):
        gap = {
            "id": "task-r1-2",
            "type": "web",
            "item_id": "item-1",
            "field_ids": ["field-2"],
            "focus": "Original definition",
            "status": "pending",
            "iteration": 1,
        }
        queue_task = {
            "task_id": gap["id"],
            "type": gap["type"],
            "item_id": gap["item_id"],
            "field_ids": gap["field_ids"],
            "focus": gap["focus"],
            "description": gap["focus"],
        }
        cases = {
            "field-identity": [{**queue_task, "field_ids": ["field-1"]}],
            "type-identity": [{**queue_task, "type": "github"}],
            "item-identity": [{**queue_task, "item_id": "item-2"}],
            "ambiguous-queue": [queue_task, queue_task],
            # The shared engine would assign numeric id 3 to the new gap row,
            # colliding with the existing string task_id "3" alias.
            "numeric-alias": [
                {**queue_task, "task_id": "task-1"},
                {**queue_task, "task_id": "3"},
            ],
        }
        for mode, queue_tasks in cases.items():
            with self.subTest(mode=mode):
                original_plan = self.write_plan([])
                original_queue = self.write_queue(queue_tasks)
                program = f"""
import json
import sys
from pathlib import Path
sys.path.insert(0, {str(SCRIPTS)!r})
import orchestrate
from layout import LayoutError, ResearchLayout
layout = ResearchLayout.resolve(Path({str(self.layout.workspace)!r}), Path({str(self.project)!r}))
try:
    orchestrate.add_gap_tasks([json.loads({json.dumps(gap)!r})], layout)
except LayoutError as exc:
    print(f"Error: {{exc}}", file=sys.stderr)
    raise SystemExit(1)
raise SystemExit(0)
"""
                result = subprocess.run(
                    [sys.executable, "-c", program],
                    cwd=self.project,
                    capture_output=True,
                    encoding="utf-8",
                    check=False,
                )
                combined = result.stdout + result.stderr
                self.assertNotEqual(result.returncode, 0, combined)
                self.assertRegex(
                    combined,
                    "different definition|conflict|ambiguous|Duplicate task_id|Identifier alias",
                )
                self.assertNotIn("Added task #", combined)
                self.assertNotIn("already exists; no changes", combined)
                self.assertEqual(self.layout.plan_path.read_bytes(), original_plan)
                self.assertEqual(
                    self.layout.loop_state_path().read_bytes(), original_queue
                )

    def test_gap_equal_plan_and_queue_duplicates_are_idempotent(self):
        gap = {
            "id": "task-r1-2",
            "type": "web",
            "item_id": "item-1",
            "field_ids": ["field-2"],
            "focus": "Original definition",
            "status": "pending",
            "iteration": 1,
        }
        queue_task = {
            "task_id": gap["id"],
            "type": gap["type"],
            "item_id": gap["item_id"],
            "field_ids": gap["field_ids"],
            "focus": gap["focus"],
            "description": gap["focus"],
            "status": "completed",
            "result": "Already researched",
            "completed_at": "2026-01-01T00:00:00",
        }
        original_plan = self.write_plan([gap])
        original_queue = self.write_queue([queue_task])

        with chdir(self.project):
            orchestrate.add_gap_tasks([gap, gap], self.layout)

        self.assertEqual(self.layout.plan_path.read_bytes(), original_plan)
        self.assertEqual(self.layout.loop_state_path().read_bytes(), original_queue)
        queue = json.loads(original_queue)
        self.assertEqual(queue["tasks"][0]["status"], "completed")

    def test_malformed_gap_output_and_stale_failed_refresh_fail_closed(self):
        stale_report = {
            "should_continue": True,
            "new_tasks": [
                {
                    "id": "task-r1-2",
                    "type": "web",
                    "item_id": "item-1",
                    "field_ids": ["field-1"],
                }
            ],
        }
        for mode in ("malformed", "failed-refresh"):
            with self.subTest(mode=mode):
                with tempfile.TemporaryDirectory() as tmp:
                    project = Path(tmp).resolve()
                    workspace = project / "topic"
                    layout = ResearchLayout.resolve(workspace, project)
                    orchestrate.save_state(
                        layout,
                        {
                            "phase": "gap_analysis",
                            "loop": 0,
                            "query": "Gap failure handling",
                            "template": "survey",
                            "workspace": str(workspace),
                            "run_id": layout.run_id,
                        },
                    )
                    layout.gap_path.parent.mkdir(parents=True, exist_ok=True)
                    layout.gap_path.write_text(
                        "{not-json"
                        if mode == "malformed"
                        else json.dumps(stale_report),
                        encoding="utf-8",
                    )
                    stdout = io.StringIO()
                    stderr = io.StringIO()
                    with chdir(project), patch.object(
                        orchestrate,
                        "run_script",
                        return_value=0 if mode == "malformed" else 23,
                    ), patch.object(orchestrate, "add_gap_tasks") as add:
                        with redirect_stdout(stdout), redirect_stderr(stderr):
                            rc = orchestrate.run_all(
                                "",
                                workspace,
                                "survey",
                                resume=True,
                                skip_pre_research=True,
                            )
                            if rc == 0 and mode == "malformed":
                                rc = orchestrate.run_all(
                                    "",
                                    workspace,
                                    "survey",
                                    resume=True,
                                    skip_pre_research=True,
                                )
                    self.assertNotEqual(rc, 0)
                    add.assert_not_called()
                    checkpoint = json.loads(
                        layout.orchestration_state_path.read_text(encoding="utf-8")
                    )
                    self.assertEqual(checkpoint["phase"], "gap_analysis")
                    combined_output = stdout.getvalue() + stderr.getvalue()
                    self.assertNotIn("Research complete", combined_output)
                    self.assertNotIn('"action": "dispatch_subagent"', combined_output)
                    if mode == "malformed":
                        self.assertIn("malformed", stderr.getvalue().lower())

    def test_missing_gap_output_after_successful_refresh_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            workspace = project / "topic"
            layout = ResearchLayout.resolve(workspace, project)
            orchestrate.save_state(
                layout,
                {
                    "phase": "gap_analysis",
                    "loop": 0,
                    "query": "Missing gap output",
                    "template": "survey",
                    "workspace": str(workspace),
                    "run_id": layout.run_id,
                },
            )
            stdout = io.StringIO()
            stderr = io.StringIO()
            return_codes = []
            with chdir(project), patch.object(
                orchestrate, "run_script", return_value=0
            ), patch.object(orchestrate, "add_gap_tasks") as add:
                with redirect_stdout(stdout), redirect_stderr(stderr):
                    # On the broken implementation these two resumes advance
                    # through auditing and then emit a false done/completion.
                    for _ in range(2):
                        return_codes.append(
                            orchestrate.run_all(
                                "",
                                workspace,
                                "survey",
                                resume=True,
                                skip_pre_research=True,
                            )
                        )
            self.assertNotEqual(return_codes[0], 0, stdout.getvalue())
            self.assertNotEqual(return_codes[1], 0, stdout.getvalue())
            add.assert_not_called()
            checkpoint = json.loads(
                layout.orchestration_state_path.read_text(encoding="utf-8")
            )
            self.assertEqual(checkpoint["phase"], "gap_analysis")
            combined_output = stdout.getvalue() + stderr.getvalue()
            self.assertIn("gap analysis output", stderr.getvalue().lower())
            self.assertIn("missing", stderr.getvalue().lower())
            self.assertNotIn("Research complete", combined_output)
            self.assertNotIn('"action": "dispatch_subagent"', combined_output)

    def test_legacy_missing_gap_output_after_successful_refresh_fails_closed(self):
        for should_continue in (False, True):
            with self.subTest(should_continue=should_continue):
                with tempfile.TemporaryDirectory() as tmp:
                    project = Path(tmp).resolve()
                    workspace = project / "topic"
                    workspace.mkdir()
                    # A workspace plan marker makes this a genuine legacy layout.
                    (workspace / "plan.json").write_text(
                        json.dumps(
                            {
                                "version": 2,
                                "query": "Legacy missing gap output",
                                "items": [{"id": "item-1", "name": "Item"}],
                                "fields": [{"id": "field-1", "name": "Field"}],
                                "tasks": [],
                            }
                        ),
                        encoding="utf-8",
                    )
                    layout = ResearchLayout.resolve(workspace, project)
                    self.assertTrue(layout.legacy)
                    orchestrate.save_state(
                        layout,
                        {
                            "phase": "gap_analysis",
                            "loop": 0,
                            "query": "Legacy missing gap output",
                            "template": "survey",
                            "workspace": str(workspace),
                            "run_id": layout.run_id,
                        },
                    )
                    stale_report = {
                        "should_continue": should_continue,
                        "new_tasks": [
                            {
                                "id": "task-r1-2",
                                "type": "web",
                                "item_id": "item-1",
                                "field_ids": ["field-1"],
                                "focus": "Stale gap task",
                            }
                        ]
                        if should_continue
                        else [],
                    }
                    # This old checkpoint is not output from the current refresh.
                    (workspace / "gap_report.json").write_text(
                        json.dumps(stale_report), encoding="utf-8"
                    )
                    queue_path = layout.loop_state_path()
                    queue_path.parent.mkdir(parents=True, exist_ok=True)
                    original_queue = json.dumps(
                        {
                            "skill": layout.loop_skill(),
                            "tasks": [
                                {
                                    "id": 1,
                                    "task_id": "task-existing",
                                    "type": "web",
                                    "item_id": "item-1",
                                    "field_ids": ["field-1"],
                                    "focus": "Existing work",
                                    "description": "Existing work",
                                    "status": "pending",
                                    "attempts": 0,
                                }
                            ],
                        },
                        indent=2,
                    ).encode("utf-8")
                    queue_path.write_bytes(original_queue)

                    stdout = io.StringIO()
                    stderr = io.StringIO()
                    return_codes = []
                    with chdir(project), patch.object(
                        orchestrate, "run_script", return_value=0
                    ) as run_script, patch.object(
                        orchestrate, "add_gap_tasks"
                    ) as add:
                        with redirect_stdout(stdout), redirect_stderr(stderr):
                            for _ in range(2):
                                return_codes.append(
                                    orchestrate.run_all(
                                        "",
                                        workspace,
                                        "survey",
                                        resume=True,
                                        skip_pre_research=True,
                                    )
                                )

                    checkpoint = json.loads(
                        layout.orchestration_state_path.read_text(encoding="utf-8")
                    )
                    details = (
                        f"return_codes={return_codes}, phase={checkpoint['phase']}, "
                        f"queue_handoffs={add.call_count}\n"
                        f"stdout:\n{stdout.getvalue()}\nstderr:\n{stderr.getvalue()}"
                    )
                    self.assertTrue(
                        all(rc != 0 for rc in return_codes),
                        f"Stale legacy output was accepted: {details}",
                    )
                    add.assert_not_called()
                    self.assertEqual(checkpoint["phase"], "gap_analysis")
                    self.assertFalse(layout.gap_path.exists())
                    self.assertEqual(queue_path.read_bytes(), original_queue)
                    first_gap_call = run_script.call_args_list[0]
                    self.assertEqual(first_gap_call.args[0], "gap_analysis.py")
                    output_args = first_gap_call.args[1]
                    self.assertEqual(
                        output_args[output_args.index("--output") + 1],
                        str(layout.gap_path),
                    )
                    combined_output = stdout.getvalue() + stderr.getvalue()
                    self.assertIn("gap analysis output", stderr.getvalue().lower())
                    self.assertIn("missing", stderr.getvalue().lower())
                    self.assertNotIn("Research complete", combined_output)
                    self.assertNotIn('"action": "dispatch_subagent"', combined_output)

    def test_pre_initialization_transient_failure_retries_once_on_resume(self):
        original_init = orchestrate.pre_research_init
        calls = []

        def transient_init(workspace, query, layout, mode="standard"):
            calls.append(1)
            if len(calls) == 1:
                raise LayoutError("transient init failure")
            return original_init(workspace, query, layout)

        stdout = io.StringIO()
        stderr = io.StringIO()
        with chdir(self.project), patch.object(
            orchestrate, "pre_research_init", side_effect=transient_init
        ):
            with redirect_stdout(stdout), redirect_stderr(stderr):
                first_rc = orchestrate.run_all(
                    "Retry initialization", self.layout.workspace, "survey", discover=True
                )
                resumed_rc = orchestrate.run_all(
                    "", self.layout.workspace, "survey", resume=True
                )

        self.assertNotEqual(first_rc, 0)
        self.assertEqual(
            resumed_rc,
            0,
            f"stdout:\n{stdout.getvalue()}\nstderr:\n{stderr.getvalue()}",
        )
        self.assertEqual(len(calls), 2, "Resume must retry initialization exactly once")
        dispatch = dispatch_from(stdout.getvalue())
        self.assertEqual(dispatch["action"], "pre_research_search")
        self.assertEqual(dispatch["task"]["task_id"], "pre-1")
        pre_state = json.loads(
            self.layout.pre_research_state_path.read_text(encoding="utf-8")
        )
        self.assertTrue(pre_state["initialized"])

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
                                    "Failure handling", workspace, "survey", resume=resume,
                                    discover=True,
                                )
                        else:
                            with patches[1], patches[2]:
                                with redirect_stdout(stdout), redirect_stderr(stderr):
                                    rc = orchestrate.run_all(
                                        "Failure handling",
                                        workspace,
                                        "survey",
                                        resume=resume,
                                        discover=True,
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
