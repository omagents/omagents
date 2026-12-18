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
LOOP_ENGINE = (
    ROOT
    / "packages"
    / "core"
    / "skills"
    / "_shared"
    / "scripts"
    / "loop_engine.py"
)
sys.path.insert(0, str(SCRIPTS))

import orchestrate  # noqa: E402
from layout import LayoutError, ResearchLayout  # noqa: E402

COMPLETE_MARKER = "Complete the validated task with: "


def dispatch_from(output: str) -> dict:
    normalized = output.replace("\r\n", "\n")
    start = normalized.rfind('{\n  "action"')
    if start < 0:
        raise AssertionError(f"No structured action in output:\n{output}")
    return json.loads(normalized[start:])


def envelope_tasks(envelope: dict) -> list[dict]:
    if "tasks" in envelope:
        return envelope["tasks"]
    return [envelope["task"]]


def envelope_dispatches(envelope: dict) -> list[dict]:
    return envelope.get("dispatches", [envelope])


def embedded_completion(dispatch: dict) -> str:
    return next(
        line.split(COMPLETE_MARKER, 1)[1]
        for line in dispatch["prompt"].splitlines()
        if COMPLETE_MARKER in line
    )


def finding_for(task: dict, relevance: str = "high") -> dict:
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
                "relevance": relevance,
                "uncertain": False,
            }
        ],
        "gaps": [],
        "usage": {"search_calls": 1, "fetch_calls": 1, "elapsed_seconds": 1},
    }


def no_evidence_for(task: dict) -> dict:
    evidence = finding_for(task)
    evidence["findings"] = []
    evidence["outcome"] = {
        "status": "no_evidence",
        "attempted_queries": ["targeted missing-field query"],
        "reason": "No source supplied the requested field",
    }
    return evidence


def canonical_gap(task_id: str, field_id: str, round_number: int = 1) -> dict:
    return {
        "id": task_id,
        "type": "web",
        "item_id": "item-1",
        "field_ids": [field_id],
        "focus": f"Resolve {field_id} in round {round_number}",
        "status": "pending",
        "iteration": round_number,
    }


def queue_definition(task: dict) -> dict:
    return {
        "task_id": task["id"],
        "type": task["type"],
        "item_id": task["item_id"],
        "field_ids": list(task["field_ids"]),
        "focus": task["focus"],
        "description": task["focus"],
        "iteration": task["iteration"],
    }


def run_loop(project: Path, *args: str, expected: int = 0) -> subprocess.CompletedProcess:
    result = subprocess.run(
        [sys.executable, str(LOOP_ENGINE), *args],
        cwd=project,
        capture_output=True,
        encoding="utf-8",
        check=False,
    )
    if result.returncode != expected:
        raise AssertionError(
            f"Loop fixture command failed ({result.returncode}): {args}\n"
            f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}"
        )
    return result


class RoundFixture:
    def __init__(
        self,
        project: Path,
        *,
        legacy: bool = False,
        gap_fields: int = 2,
        max_loops: int = 2,
    ):
        self.project = project
        self.workspace = project / "topic"
        if legacy:
            self.workspace.mkdir(parents=True)
            (self.workspace / "plan.json").write_text("{}", encoding="utf-8")
        self.layout = ResearchLayout.resolve(self.workspace, project)
        self.legacy = legacy
        initial = {
            "id": "task-1",
            "type": "web",
            "item_id": "item-1",
            "field_ids": ["field-1"],
            "focus": "Initial covered field",
            "status": "pending",
            "iteration": 0,
        }
        fields = [
            {
                "id": "field-1",
                "name": "Initial field",
                "category": "General",
                "required": True,
            }
        ]
        fields.extend(
            {
                "id": f"field-{index}",
                "name": f"Required gap {index}",
                "category": "General",
                "required": True,
            }
            for index in range(2, gap_fields + 2)
        )
        self.plan = {
            "version": 2,
            "query": "Recoverable gap rounds",
            "context": "",
            "template": "survey",
            "objectives": [],
            "items": [{"id": "item-1", "name": "Item", "type": "concept"}],
            "fields": fields,
            "tasks": [initial],
            "config": {
                "max_research_loops": max_loops,
                "batch_size": 10,
                "search_tools": ["websearch"],
                "language": "en",
            },
            "metadata": {
                "created_at": "2026-01-01T00:00:00+00:00",
                "updated_at": "2026-01-01T00:00:00+00:00",
                "research_loops_completed": 0,
            },
        }
        self.write_plan()
        orchestrate.init_loop_engine(self.plan["tasks"], self.layout)
        run_loop(project, "complete", self.layout.loop_skill(), "task-1", "fixture")
        initial_queue_task = {
            **queue_definition({**initial, "iteration": 0}),
            "task_id": "task-1",
        }
        initial_queue_task.pop("iteration")
        self.layout.findings_dir.mkdir(parents=True, exist_ok=True)
        (self.layout.findings_dir / "task-1.json").write_text(
            json.dumps(finding_for(initial_queue_task)), encoding="utf-8"
        )
        self.save_checkpoint(loop=0)

    @property
    def queue_path(self) -> Path:
        return self.layout.loop_state_path()

    def read_plan(self) -> dict:
        return json.loads(self.layout.plan_path.read_text(encoding="utf-8"))

    def write_plan(self) -> None:
        self.layout.plan_path.parent.mkdir(parents=True, exist_ok=True)
        self.layout.plan_path.write_text(
            json.dumps(self.plan, indent=2), encoding="utf-8"
        )

    def read_queue(self) -> dict:
        return json.loads(self.queue_path.read_text(encoding="utf-8"))

    def save_checkpoint(
        self, loop: int | None = 0, *, phase: str = "gap_analysis"
    ) -> None:
        state = {
            "phase": phase,
            "query": self.plan["query"],
            "template": "survey",
            "workspace": str(self.workspace),
            "run_id": self.layout.run_id,
            "started_at": "2026-01-01T00:00:00+00:00",
        }
        if loop is not None:
            state["loop"] = loop
        orchestrate.save_state(self.layout, state)

    def valid_report(self, tasks: list[dict] | None = None) -> dict:
        tasks = tasks or [canonical_gap("task-r1-2", "field-2")]
        return {
            "loop": 1,
            "coverage_matrix": {},
            "overall_coverage": 0.5,
            "gaps": [
                {
                    "item_id": task["item_id"],
                    "field_id": task["field_ids"][0],
                    "reason": "no_findings",
                    "severity": "high",
                }
                for task in tasks
            ],
            "new_tasks": tasks,
            "should_continue": True,
            "metadata": {
                "findings_loaded": 1,
                "max_loops": self.plan["config"]["max_research_loops"],
                "current_loop": 0,
            },
        }

    def record_round(self, tasks: list[dict]) -> None:
        """Create the exact durable shape whose recovery is under test."""
        self.plan = self.read_plan()
        self.plan["tasks"].extend(copy.deepcopy(tasks))
        self.plan["metadata"]["scheduled_gap_round"] = {
            "round": tasks[0]["iteration"],
            "tasks": copy.deepcopy(tasks),
        }
        self.write_plan()
        for task in tasks:
            run_loop(
                self.project,
                "add",
                self.layout.loop_skill(),
                json.dumps(queue_definition(task)),
            )


class ScheduledRoundTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.project = Path(self.temporary.name).resolve()

    def invoke(self, fixture: RoundFixture) -> tuple[int, str, str]:
        stdout = io.StringIO()
        stderr = io.StringIO()
        with chdir(fixture.project), patch.dict(
            os.environ, {"OMAGENTS_SEARCH_PROVIDER": "auto"}
        ), redirect_stdout(stdout), redirect_stderr(stderr):
            rc = orchestrate.run_all(
                "",
                fixture.workspace,
                "survey",
                resume=True,
                skip_pre_research=True,
            )
        return rc, stdout.getvalue(), stderr.getvalue()

    def assert_recorded_queue(self, fixture: RoundFixture, expected: list[dict]):
        queue = fixture.read_queue()
        rows = queue["tasks"]
        self.assertEqual(
            [row["task_id"] for row in rows],
            ["task-1", *[task["id"] for task in expected]],
        )
        self.assertEqual(len({row["id"] for row in rows}), len(rows))
        for row in rows:
            self.assertIs(type(row["id"]), int)
            self.assertGreater(row["id"], 0)
        for task in expected:
            matches = [row for row in rows if row.get("task_id") == task["id"]]
            self.assertEqual(len(matches), 1)
            row = matches[0]
            self.assertEqual(row["iteration"], task["iteration"])
            self.assertEqual(row["status"], "pending")
            self.assertIsNot(type(row["id"]), str)
        return queue

    def test_interrupted_handoffs_recover_exact_record_with_stale_or_missing_loop(self):
        for interruption in ("before-add", "partial-add", "before-checkpoint"):
            for loop_state in ("stale", "missing"):
                with self.subTest(interruption=interruption, loop=loop_state):
                    with tempfile.TemporaryDirectory() as tmp:
                        project = Path(tmp).resolve()
                        fixture = RoundFixture(project)
                        fixture.save_checkpoint(loop=91 if loop_state == "stale" else None)
                        real_run = subprocess.run
                        real_replace = os.replace
                        add_attempts = []

                        def interrupt_add(cmd, *args, **kwargs):
                            if (
                                len(cmd) > 2
                                and Path(cmd[1]) == LOOP_ENGINE
                                and cmd[2] == "add"
                            ):
                                add_attempts.append(json.loads(cmd[4])["task_id"])
                                if interruption == "before-add" or (
                                    interruption == "partial-add"
                                    and len(add_attempts) == 2
                                ):
                                    return subprocess.CompletedProcess(
                                        cmd, 47, stdout="", stderr="injected add failure"
                                    )
                            return real_run(cmd, *args, **kwargs)

                        def interrupt_checkpoint(source, destination):
                            if Path(destination) == fixture.layout.orchestration_state_path:
                                candidate = json.loads(Path(source).read_text(encoding="utf-8"))
                                if candidate.get("phase") == "dispatch":
                                    raise OSError("injected dispatch checkpoint failure")
                            return real_replace(source, destination)

                        patches = []
                        if interruption in {"before-add", "partial-add"}:
                            patches.append(
                                patch.object(
                                    orchestrate.subprocess, "run", side_effect=interrupt_add
                                )
                            )
                        else:
                            patches.append(
                                patch.object(
                                    orchestrate.os,
                                    "replace",
                                    side_effect=interrupt_checkpoint,
                                )
                            )

                        first_error = None
                        first_rc = None
                        first_stdout = io.StringIO()
                        first_stderr = io.StringIO()
                        with chdir(project), patches[0], redirect_stdout(
                            first_stdout
                        ), redirect_stderr(first_stderr):
                            try:
                                first_rc = orchestrate.run_all(
                                    "",
                                    fixture.workspace,
                                    "survey",
                                    resume=True,
                                    skip_pre_research=True,
                                )
                            except (OSError, KeyError) as exc:
                                first_error = exc

                        if interruption == "before-checkpoint":
                            self.assertIsNotNone(first_error)
                            self.assertIn("injected dispatch checkpoint", str(first_error))
                        else:
                            self.assertIsNone(first_error)
                            self.assertNotEqual(first_rc, 0)
                            self.assertIn("47", first_stderr.getvalue())

                        scheduled_plan = fixture.read_plan()
                        scheduled = scheduled_plan["metadata"].get("scheduled_gap_round")
                        self.assertIsNotNone(
                            scheduled,
                            "The complete recovery record must precede the first queue add",
                        )
                        self.assertEqual(scheduled["round"], 1)
                        expected = scheduled["tasks"]
                        self.assertEqual(len(expected), 2)
                        self.assertEqual(
                            {task["id"] for task in expected},
                            {"task-r1-2", "task-r1-3"},
                        )
                        self.assertTrue(all(task["iteration"] == 1 for task in expected))
                        self.assertEqual(
                            scheduled_plan["metadata"]["research_loops_completed"], 0
                        )
                        checkpoint = json.loads(
                            fixture.layout.orchestration_state_path.read_text(encoding="utf-8")
                        )
                        self.assertEqual(checkpoint["phase"], "gap_analysis")
                        expected_rows = 1 + {
                            "before-add": 0,
                            "partial-add": 1,
                            "before-checkpoint": 2,
                        }[interruption]
                        self.assertEqual(len(fixture.read_queue()["tasks"]), expected_rows)

                        with patch.object(
                            orchestrate,
                            "run_script",
                            side_effect=LayoutError("scheduled work must not reanalyze"),
                        ) as refresh:
                            resumed_rc, resumed_out, resumed_err = self.invoke(fixture)
                        self.assertEqual(
                            resumed_rc, 0, f"{resumed_out}\n{resumed_err}"
                        )
                        refresh.assert_not_called()
                        envelope = dispatch_from(resumed_out)
                        self.assertEqual(
                            {task["task_id"] for task in envelope_tasks(envelope)},
                            {task["id"] for task in expected},
                        )
                        output_paths = [task["output_path"] for task in envelope_tasks(envelope)]
                        self.assertEqual(len(set(output_paths)), len(output_paths))
                        for task, output_path in zip(envelope_tasks(envelope), output_paths):
                            self.assertEqual(Path(output_path).name, f"{task['task_id']}.json")
                        self.assert_recorded_queue(fixture, expected)
                        self.assertEqual(fixture.read_plan(), scheduled_plan)

                        queue_bytes = fixture.queue_path.read_bytes()
                        plan_bytes = fixture.layout.plan_path.read_bytes()
                        with patch.object(
                            orchestrate,
                            "run_script",
                            side_effect=LayoutError("pending work must not reanalyze"),
                        ) as repeated_refresh:
                            repeated_rc, repeated_out, repeated_err = self.invoke(fixture)
                        self.assertEqual(
                            repeated_rc, 0, f"{repeated_out}\n{repeated_err}"
                        )
                        repeated_refresh.assert_not_called()
                        self.assertEqual(fixture.queue_path.read_bytes(), queue_bytes)
                        self.assertEqual(fixture.layout.plan_path.read_bytes(), plan_bytes)
                        repeated_envelope = dispatch_from(repeated_out)
                        self.assertEqual(repeated_envelope["action"], "awaiting_dispatches")
                        self.assertEqual(
                            {lease["task_id"] for lease in repeated_envelope["leases"]},
                            {task["id"] for task in expected},
                        )
                        final_plan = fixture.read_plan()
                        self.assertEqual(
                            final_plan["metadata"]["research_loops_completed"], 0
                        )
                        self.assertEqual(
                            final_plan["metadata"]["scheduled_gap_round"], scheduled
                        )

    def test_scheduled_conflicts_and_aliases_fail_before_mutation_or_analysis(self):
        for mode in (
            "queue-definition",
            "queue-duplicate",
            "numeric-alias",
            "plan-definition",
            "plan-missing",
        ):
            with self.subTest(mode=mode):
                with tempfile.TemporaryDirectory() as tmp:
                    fixture = RoundFixture(Path(tmp).resolve())
                    tasks = [canonical_gap("task-r1-2", "field-2")]
                    fixture.record_round(tasks)
                    if mode == "queue-definition":
                        queue = fixture.read_queue()
                        row = next(row for row in queue["tasks"] if row.get("task_id") == tasks[0]["id"])
                        row["focus"] = "Conflicting queue identity"
                        fixture.queue_path.write_text(json.dumps(queue, indent=2), encoding="utf-8")
                    elif mode == "queue-duplicate":
                        queue = fixture.read_queue()
                        duplicate = copy.deepcopy(queue["tasks"][-1])
                        duplicate["id"] = max(row["id"] for row in queue["tasks"]) + 1
                        queue["tasks"].append(duplicate)
                        fixture.queue_path.write_text(json.dumps(queue, indent=2), encoding="utf-8")
                    elif mode == "numeric-alias":
                        queue = fixture.read_queue()
                        gap_row = queue["tasks"][-1]
                        queue["tasks"].append(
                            {
                                "id": gap_row["id"] + 1,
                                "task_id": str(gap_row["id"]),
                                "status": "pending",
                                "attempts": 0,
                            }
                        )
                        fixture.queue_path.write_text(json.dumps(queue, indent=2), encoding="utf-8")
                    else:
                        plan = fixture.read_plan()
                        if mode == "plan-definition":
                            row = next(row for row in plan["tasks"] if row["id"] == tasks[0]["id"])
                            row["focus"] = "Conflicting plan identity"
                        else:
                            plan["tasks"] = [
                                row for row in plan["tasks"] if row["id"] != tasks[0]["id"]
                            ]
                        fixture.layout.plan_path.write_text(
                            json.dumps(plan, indent=2), encoding="utf-8"
                        )

                    plan_bytes = fixture.layout.plan_path.read_bytes()
                    queue_bytes = fixture.queue_path.read_bytes()
                    with patch.object(
                        orchestrate,
                        "run_script",
                        side_effect=LayoutError("analysis must not run"),
                    ) as refresh:
                        rc, stdout, stderr = self.invoke(fixture)
                    self.assertNotEqual(rc, 0, stdout)
                    refresh.assert_not_called()
                    self.assertNotIn("analysis must not run", stderr)
                    self.assertRegex(
                        stderr,
                        r"conflict|different|ambiguous|alias|scheduled|plan",
                    )
                    self.assertEqual(fixture.layout.plan_path.read_bytes(), plan_bytes)
                    self.assertEqual(fixture.queue_path.read_bytes(), queue_bytes)
                    checkpoint = json.loads(
                        fixture.layout.orchestration_state_path.read_text(encoding="utf-8")
                    )
                    self.assertEqual(checkpoint["phase"], "gap_analysis")
                    self.assertNotIn("dispatch_subagent", stdout)

    def test_drained_round_retires_once_before_refresh_for_completed_or_blocked_rows(self):
        for terminal_mode in ("completed", "completed-and-blocked"):
            with self.subTest(mode=terminal_mode):
                with tempfile.TemporaryDirectory() as tmp:
                    fixture = RoundFixture(Path(tmp).resolve(), max_loops=1)
                    tasks = [
                        canonical_gap("task-r1-2", "field-2"),
                        canonical_gap("task-r1-3", "field-3"),
                    ]
                    fixture.record_round(tasks)
                    run_loop(
                        fixture.project,
                        "complete",
                        fixture.layout.loop_skill(),
                        tasks[0]["id"],
                        "done",
                    )
                    if terminal_mode == "completed":
                        run_loop(
                            fixture.project,
                            "complete",
                            fixture.layout.loop_skill(),
                            tasks[1]["id"],
                            "done",
                        )
                    else:
                        for attempt in range(3):
                            run_loop(
                                fixture.project,
                                "fail",
                                fixture.layout.loop_skill(),
                                tasks[1]["id"],
                                f"failure {attempt}",
                            )
                    queue_bytes = fixture.queue_path.read_bytes()
                    observations = []

                    def fail_refresh_after_recording_plan(script, args):
                        self.assertEqual(script, "gap_analysis.py")
                        plan = fixture.read_plan()
                        observations.append(copy.deepcopy(plan["metadata"]))
                        return 29

                    with patch.object(
                        orchestrate, "run_script", side_effect=fail_refresh_after_recording_plan
                    ) as refresh:
                        first = self.invoke(fixture)
                        first_plan_bytes = fixture.layout.plan_path.read_bytes()
                        second = self.invoke(fixture)

                    self.assertEqual(first[0], 29, first[1] + first[2])
                    self.assertEqual(second[0], 29, second[1] + second[2])
                    self.assertEqual(refresh.call_count, 2)
                    self.assertEqual(len(observations), 2)
                    for metadata in observations:
                        self.assertNotIn("scheduled_gap_round", metadata)
                        self.assertEqual(metadata["research_loops_completed"], 1)
                    self.assertEqual(fixture.layout.plan_path.read_bytes(), first_plan_bytes)
                    self.assertEqual(fixture.queue_path.read_bytes(), queue_bytes)
                    final_plan = fixture.read_plan()
                    self.assertNotIn("scheduled_gap_round", final_plan["metadata"])
                    self.assertEqual(final_plan["metadata"]["research_loops_completed"], 1)
                    final_queue = fixture.read_queue()
                    statuses = {
                        row["task_id"]: row["status"]
                        for row in final_queue["tasks"]
                        if row.get("task_id") in {task["id"] for task in tasks}
                    }
                    expected_statuses = {
                        tasks[0]["id"]: "completed",
                        tasks[1]["id"]: (
                            "completed" if terminal_mode == "completed" else "blocked"
                        ),
                    }
                    self.assertEqual(statuses, expected_statuses)
                    for rc, stdout, stderr in (first, second):
                        self.assertNotIn("Research complete", stdout + stderr)
                        checkpoint = json.loads(
                            fixture.layout.orchestration_state_path.read_text(encoding="utf-8")
                        )
                        self.assertEqual(checkpoint["phase"], "gap_analysis")

    def test_gap_report_schema_round_identity_and_freshness_fail_closed(self):
        valid_task = canonical_gap("task-r1-2", "field-2")
        cases = []
        mutations = (
            ("should-continue-string", lambda r: r.update(should_continue="yes")),
            ("gaps-object", lambda r: r.update(gaps={})),
            ("gap-row-scalar", lambda r: r.update(gaps=["bad"])),
            ("coverage-matrix-array", lambda r: r.update(coverage_matrix=[])),
            ("metadata-current-mismatch", lambda r: r["metadata"].update(current_loop=9)),
            ("round-mismatch", lambda r: r.update(loop=2)),
            (
                "task-round-mismatch",
                lambda r: r.update(
                    new_tasks=[canonical_gap("task-r2-2", "field-2", 2)]
                ),
            ),
            (
                "iteration-mismatch",
                lambda r: r.update(
                    new_tasks=[{**valid_task, "iteration": 0}]
                ),
            ),
            (
                "duplicate-task-id",
                lambda r: r.update(new_tasks=[valid_task, copy.deepcopy(valid_task)]),
            ),
            (
                "field-ids-string",
                lambda r: r.update(new_tasks=[{**valid_task, "field_ids": "field-2"}]),
            ),
            (
                "unsafe-task-id",
                lambda r: r.update(new_tasks=[{**valid_task, "id": "../task-r1-2"}]),
            ),
            ("false-with-new-tasks", lambda r: r.update(should_continue=False)),
            ("new-tasks-object", lambda r: r.update(new_tasks={})),
        )
        cases = list(mutations)

        for name, mutate in cases:
            with self.subTest(case=name):
                with tempfile.TemporaryDirectory() as tmp:
                    fixture = RoundFixture(Path(tmp).resolve())
                    report = fixture.valid_report([copy.deepcopy(valid_task)])
                    mutate(report)
                    plan_bytes = fixture.layout.plan_path.read_bytes()
                    queue_bytes = fixture.queue_path.read_bytes()

                    def write_report(script, args, report=report):
                        if script != "gap_analysis.py":
                            return 0
                        output = Path(args[args.index("--output") + 1])
                        output.parent.mkdir(parents=True, exist_ok=True)
                        output.write_text(json.dumps(report), encoding="utf-8")
                        return 0

                    with patch.object(orchestrate, "run_script", side_effect=write_report):
                        rc, stdout, stderr = self.invoke(fixture)
                    self.assertNotEqual(rc, 0, stdout)
                    self.assertIn("gap", stderr.lower())
                    self.assertNotIn("dispatch_subagent", stdout)
                    self.assertNotIn("Research complete", stdout + stderr)
                    self.assertEqual(fixture.layout.plan_path.read_bytes(), plan_bytes)
                    self.assertEqual(fixture.queue_path.read_bytes(), queue_bytes)
                    checkpoint = json.loads(
                        fixture.layout.orchestration_state_path.read_text(encoding="utf-8")
                    )
                    self.assertEqual(checkpoint["phase"], "gap_analysis")

        with self.subTest(case="successful-refresh-with-stale-canonical-output"):
            with tempfile.TemporaryDirectory() as tmp:
                fixture = RoundFixture(Path(tmp).resolve())
                fixture.layout.gap_path.parent.mkdir(parents=True, exist_ok=True)
                fixture.layout.gap_path.write_text(
                    json.dumps(fixture.valid_report()), encoding="utf-8"
                )
                plan_bytes = fixture.layout.plan_path.read_bytes()
                queue_bytes = fixture.queue_path.read_bytes()
                with patch.object(orchestrate, "run_script", return_value=0) as refresh:
                    first = self.invoke(fixture)
                    second = self.invoke(fixture)
                self.assertEqual(refresh.call_count, 2)
                for rc, stdout, stderr in (first, second):
                    self.assertNotEqual(rc, 0, stdout)
                    self.assertIn("missing", stderr.lower())
                    self.assertNotIn("dispatch_subagent", stdout)
                    self.assertNotIn("Research complete", stdout + stderr)
                self.assertEqual(fixture.layout.plan_path.read_bytes(), plan_bytes)
                self.assertEqual(fixture.queue_path.read_bytes(), queue_bytes)
                checkpoint = json.loads(
                    fixture.layout.orchestration_state_path.read_text(encoding="utf-8")
                )
                self.assertEqual(checkpoint["phase"], "gap_analysis")

    def test_legacy_pending_gap_checkpoint_dispatches_without_migration_or_refresh(self):
        with tempfile.TemporaryDirectory() as tmp:
            fixture = RoundFixture(Path(tmp).resolve(), legacy=True, gap_fields=1)
            self.assertTrue(fixture.layout.legacy)
            gap = canonical_gap("task-r1-2", "field-2")
            legacy_queue_definition = queue_definition(gap)
            legacy_queue_definition.pop("iteration")
            run_loop(
                fixture.project,
                "add",
                fixture.layout.loop_skill(),
                json.dumps(legacy_queue_definition),
            )
            # The old writer's complete definition existed only in its root report.
            (fixture.workspace / "gap_report.json").write_text(
                json.dumps({"should_continue": True, "new_tasks": [gap]}),
                encoding="utf-8",
            )
            fixture.save_checkpoint(loop=0, phase="dispatch")
            queue_before = fixture.queue_path.read_bytes()

            with patch.object(orchestrate, "run_script", return_value=31) as refresh:
                rc, stdout, stderr = self.invoke(fixture)
            self.assertEqual(rc, 0, stdout + stderr)
            refresh.assert_not_called()
            envelope = dispatch_from(stdout)
            self.assertEqual(envelope["name"], gap["id"])
            self.assertEqual(fixture.layout.loop_skill(), "deep-research")
            self.assertEqual(
                fixture.queue_path,
                fixture.project / ".omagents" / "loops" / "deep-research" / "tasks.json",
            )
            self.assertFalse(
                (fixture.project / ".omagents" / "deep-research").exists()
            )
            self.assertEqual(fixture.queue_path.read_bytes(), queue_before)
            plan = fixture.read_plan()
            self.assertNotIn("scheduled_gap_round", plan["metadata"])
            selected = next(task for task in plan["tasks"] if task["id"] == gap["id"])
            self.assertEqual(selected, gap)


class ScheduledRoundBatchSizeTest(unittest.TestCase):
    """Exercise batch boundaries through the real CLI and durable queue engine."""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.project = Path(self.temporary.name).resolve()

    def run_cli(self, fixture: RoundFixture) -> subprocess.CompletedProcess:
        env = os.environ.copy()
        env["PYTHONIOENCODING"] = "utf-8"
        env["OMAGENTS_SEARCH_PROVIDER"] = "auto"
        return subprocess.run(
            [
                sys.executable,
                str(DEEP_RESEARCH),
                "run-all",
                "--resume",
                "--workspace",
                str(fixture.workspace),
            ],
            cwd=fixture.project,
            capture_output=True,
            encoding="utf-8",
            env=env,
            check=False,
        )

    def scheduled_fixture(self, batch_size, completed: int = 0) -> RoundFixture:
        fixture = RoundFixture(self.project, max_loops=1)
        tasks = [
            canonical_gap("task-r1-2", "field-2"),
            canonical_gap("task-r1-3", "field-3"),
        ]
        fixture.record_round(tasks)
        for task in tasks[:completed]:
            run_loop(
                fixture.project,
                "complete",
                fixture.layout.loop_skill(),
                task["id"],
                "done",
            )
        fixture.plan = fixture.read_plan()
        fixture.plan["config"]["batch_size"] = batch_size
        fixture.write_plan()
        fixture.save_checkpoint(loop=91)
        fixture.layout.gap_path.parent.mkdir(parents=True, exist_ok=True)
        fixture.layout.gap_path.write_bytes(
            b'{"sentinel":"scheduled recovery must not regenerate analysis"}\n'
        )
        return fixture

    def assert_pending_schedule(self, fixture: RoundFixture, expected: list[dict]):
        plan = fixture.read_plan()
        self.assertEqual(plan["metadata"]["research_loops_completed"], 0)
        scheduled = plan["metadata"]["scheduled_gap_round"]
        self.assertEqual(scheduled["round"], 1)
        self.assertEqual(scheduled["tasks"], fixture.plan["metadata"]["scheduled_gap_round"]["tasks"])
        queue = fixture.read_queue()
        pending = [
            row["task_id"]
            for row in queue["tasks"]
            if row["status"] == "pending"
        ]
        self.assertEqual(pending, [task["id"] for task in expected])
        return scheduled

    def test_invalid_batch_sizes_fail_closed_and_positive_correction_recovers(self):
        cases = (
            ("zero", 0, 0),
            ("negative-empty-initial-slice", -2, 0),
            ("negative-one-with-final-pending-row", -1, 1),
            ("boolean-true", True, 0),
            ("boolean-false", False, 0),
        )
        for name, batch_size, completed in cases:
            with self.subTest(case=name):
                with tempfile.TemporaryDirectory() as tmp:
                    self.project = Path(tmp).resolve()
                    fixture = self.scheduled_fixture(batch_size, completed)
                    tasks = fixture.plan["metadata"]["scheduled_gap_round"]["tasks"]
                    expected_pending = tasks[completed:]
                    self.assert_pending_schedule(fixture, expected_pending)
                    plan_bytes = fixture.layout.plan_path.read_bytes()
                    queue_bytes = fixture.queue_path.read_bytes()
                    gap_bytes = fixture.layout.gap_path.read_bytes()

                    invalid = self.run_cli(fixture)
                    detail = (
                        f"stdout:\n{invalid.stdout}\nstderr:\n{invalid.stderr}"
                    )
                    self.assertNotEqual(
                        invalid.returncode,
                        0,
                        f"Invalid batch_size {batch_size!r} must fail closed\n{detail}",
                    )
                    self.assertIn("batch_size", invalid.stderr)
                    self.assertIn("positive", invalid.stderr.lower())
                    combined = invalid.stdout + invalid.stderr
                    for unexpected in (
                        "dispatch_subagent",
                        "dispatch_subagents_batch",
                        "polish_report",
                        "Research complete",
                        "Phase 3: Running gap analysis",
                        "Phase 4:",
                        "Phase 5:",
                    ):
                        self.assertNotIn(unexpected, combined)
                    self.assertEqual(fixture.layout.plan_path.read_bytes(), plan_bytes)
                    self.assertEqual(fixture.queue_path.read_bytes(), queue_bytes)
                    self.assertEqual(fixture.layout.gap_path.read_bytes(), gap_bytes)
                    self.assert_pending_schedule(fixture, expected_pending)
                    checkpoint = json.loads(
                        fixture.layout.orchestration_state_path.read_text(encoding="utf-8")
                    )
                    self.assertEqual(checkpoint["phase"], "gap_analysis")
                    self.assertEqual(checkpoint["loop"], 91)
                    for artifact in (
                        fixture.layout.merged_path,
                        fixture.layout.report_path,
                        fixture.layout.raw_report_path,
                        fixture.layout.audit_path,
                        fixture.layout.package_path,
                    ):
                        self.assertFalse(artifact.exists(), artifact)

                    # Correcting only the configuration must recover the same run,
                    # definitions, queue rows, and pre-existing analysis sentinel.
                    fixture.plan = fixture.read_plan()
                    fixture.plan["config"]["batch_size"] = 10
                    fixture.write_plan()
                    corrected_plan_bytes = fixture.layout.plan_path.read_bytes()
                    recovered = self.run_cli(fixture)
                    self.assertEqual(
                        recovered.returncode,
                        0,
                        f"stdout:\n{recovered.stdout}\nstderr:\n{recovered.stderr}",
                    )
                    self.assertNotIn("Phase 3: Running gap analysis", recovered.stdout)
                    self.assertNotIn("polish_report", recovered.stdout)
                    self.assertNotIn("Research complete", recovered.stdout + recovered.stderr)
                    envelope = dispatch_from(recovered.stdout)
                    self.assertEqual(
                        [task["task_id"] for task in envelope_tasks(envelope)],
                        [task["id"] for task in expected_pending],
                    )
                    self.assertEqual(
                        [dispatch["name"] for dispatch in envelope_dispatches(envelope)],
                        [task["id"] for task in expected_pending],
                    )
                    self.assertEqual(fixture.layout.plan_path.read_bytes(), corrected_plan_bytes)
                    self.assertEqual(fixture.queue_path.read_bytes(), queue_bytes)
                    self.assertEqual(fixture.layout.gap_path.read_bytes(), gap_bytes)
                    self.assert_pending_schedule(fixture, expected_pending)
                    checkpoint = json.loads(
                        fixture.layout.orchestration_state_path.read_text(encoding="utf-8")
                    )
                    self.assertEqual(checkpoint["phase"], "dispatch")
                    self.assertEqual(checkpoint["loop"], 1)

    def test_positive_batch_size_limits_dispatch_without_retiring_schedule(self):
        fixture = self.scheduled_fixture(1)
        tasks = fixture.plan["metadata"]["scheduled_gap_round"]["tasks"]

        first = self.run_cli(fixture)
        self.assertEqual(first.returncode, 0, first.stdout + first.stderr)
        self.assertEqual(
            [task["task_id"] for task in envelope_tasks(dispatch_from(first.stdout))],
            [tasks[0]["id"]],
        )
        self.assert_pending_schedule(fixture, tasks)

        # Model the old writer's queue commit together with its canonical
        # evidence so digest reconciliation has a real last-good payload.
        fixture.layout.findings_dir.mkdir(parents=True, exist_ok=True)
        (fixture.layout.findings_dir / f"{tasks[0]['id']}.json").write_text(
            json.dumps({"task_id": tasks[0]["id"], "findings": []}), encoding="utf-8"
        )
        run_loop(
            fixture.project,
            "complete",
            fixture.layout.loop_skill(),
            tasks[0]["id"],
            "done",
        )
        second = self.run_cli(fixture)
        self.assertEqual(second.returncode, 0, second.stdout + second.stderr)
        self.assertEqual(
            [task["task_id"] for task in envelope_tasks(dispatch_from(second.stdout))],
            [tasks[1]["id"]],
        )
        self.assert_pending_schedule(fixture, tasks[1:])
        self.assertNotIn("Phase 3: Running gap analysis", first.stdout + second.stdout)


class GapRoundIntegrationTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.project = Path(self.temporary.name).resolve()

    def run_cli(self, *args: str, expected: int = 0) -> subprocess.CompletedProcess:
        env = os.environ.copy()
        env["PYTHONIOENCODING"] = "utf-8"
        env["OMAGENTS_SEARCH_PROVIDER"] = "auto"
        result = subprocess.run(
            [sys.executable, str(DEEP_RESEARCH), *map(str, args)],
            cwd=self.project,
            capture_output=True,
            encoding="utf-8",
            env=env,
            check=False,
        )
        if result.returncode != expected:
            self.fail(
                f"CLI failed ({result.returncode}), expected {expected}: {args}\n"
                f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}"
            )
        return result

    def complete_envelope(
        self, envelope: dict, relevance: str = "high", no_evidence: bool = False
    ) -> list[str]:
        completed = []
        tasks = envelope_tasks(envelope)
        dispatches = envelope_dispatches(envelope)
        for task in tasks:
            dispatch = next(
                item for item in dispatches if item.get("name") == task["task_id"]
            )
            output = Path(task["output_path"])
            output.parent.mkdir(parents=True, exist_ok=True)
            evidence = no_evidence_for(task) if no_evidence else finding_for(task, relevance)
            output.write_text(json.dumps(evidence), encoding="utf-8")
            command = embedded_completion(dispatch)
            if os.name == "nt":
                cmd = ["powershell.exe", "-NoProfile", "-Command", command]
            else:
                cmd = ["/bin/sh", "-c", command]
            result = subprocess.run(
                cmd,
                cwd=self.project,
                capture_output=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(
                result.returncode,
                0,
                f"Completion failed for {task['task_id']}:\n"
                f"{result.stdout}\n{result.stderr}",
            )
            completed.append(task["task_id"])
        return completed

    def resume(self, workspace: Path) -> dict:
        result = self.run_cli(
            "run-all", "--resume", "--workspace", str(workspace)
        )
        return dispatch_from(result.stdout)

    def test_round_two_has_unique_identity_and_limit_stops_with_required_gaps(self):
        workspace = self.project / "two rounds"
        first = dispatch_from(
            self.run_cli(
                "run-all",
                "--query",
                "Two recoverable gap rounds",
                "--workspace",
                str(workspace),
                "--skip-pre-research",
                "--polish",
            ).stdout
        )
        run_dir = Path(envelope_tasks(first)[0]["output_path"]).parent.parent
        plan_path = run_dir / "plan.json"
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
        plan["config"]["max_research_loops"] = 2
        for index in (1, 2):
            plan["fields"].append(
                {
                    "id": f"field-gap-{index}",
                    "name": f"Unresolved required gap {index}",
                    "category": "General",
                    "description": "Required gap with no initial task",
                    "required": True,
                }
            )
        plan_path.write_text(json.dumps(plan, indent=2), encoding="utf-8")

        seen_paths = {}
        envelope = first
        round_one = None
        for _ in range(4):
            for task in envelope_tasks(envelope):
                previous = seen_paths.setdefault(task["task_id"], task["output_path"])
                self.assertEqual(previous, task["output_path"])
            self.complete_envelope(envelope)
            envelope = self.resume(workspace)
            names = [dispatch["name"] for dispatch in envelope_dispatches(envelope)]
            if names and all(name.startswith("task-r1-") for name in names):
                round_one = envelope
                break
        self.assertIsNotNone(round_one, f"Round 1 was not reached: {envelope}")
        round_one_ids = {task["task_id"] for task in envelope_tasks(round_one)}
        self.assertEqual(len(round_one_ids), 2)
        for task in envelope_tasks(round_one):
            previous = seen_paths.setdefault(task["task_id"], task["output_path"])
            self.assertEqual(previous, task["output_path"])

        # One field is resolved; the other records explicit no_evidence and
        # remains uncovered for the deterministic second-round retry.
        for task in envelope_tasks(round_one):
            dispatch = next(
                item
                for item in envelope_dispatches(round_one)
                if item["name"] == task["task_id"]
            )
            output = Path(task["output_path"])
            unresolved = task["field_ids"] == ["field-gap-2"]
            evidence = no_evidence_for(task) if unresolved else finding_for(task, "high")
            output.write_text(json.dumps(evidence), encoding="utf-8")
            command = embedded_completion(dispatch)
            cmd = (
                ["powershell.exe", "-NoProfile", "-Command", command]
                if os.name == "nt"
                else ["/bin/sh", "-c", command]
            )
            completed = subprocess.run(
                cmd,
                cwd=self.project,
                capture_output=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)

        round_two = self.resume(workspace)
        round_two_ids = {
            dispatch["name"] for dispatch in envelope_dispatches(round_two)
        }
        self.assertTrue(round_two_ids, round_two)
        self.assertTrue(
            all(name.startswith("task-r2-") for name in round_two_ids),
            f"Expected a distinct round 2, got {sorted(round_two_ids)}",
        )
        self.assertEqual(len(round_two_ids), 1)
        self.assertTrue(round_one_ids.isdisjoint(round_two_ids))
        for task in envelope_tasks(round_two):
            self.assertEqual(task["iteration"], 2)
            self.assertNotIn(task["output_path"], seen_paths.values())
            seen_paths[task["task_id"]] = task["output_path"]

        plan = json.loads(plan_path.read_text(encoding="utf-8"))
        self.assertEqual(plan["metadata"]["research_loops_completed"], 1)
        self.assertEqual(plan["metadata"]["scheduled_gap_round"]["round"], 2)
        plan_ids = [task["id"] for task in plan["tasks"]]
        self.assertEqual(len(plan_ids), len(set(plan_ids)))
        self.assertTrue(round_one_ids.issubset(plan_ids))
        self.assertTrue(round_two_ids.issubset(plan_ids))

        self.complete_envelope(round_two, no_evidence=True)
        stopped = self.resume(workspace)
        self.assertEqual(stopped["action"], "polish_report", stopped)

        plan = json.loads(plan_path.read_text(encoding="utf-8"))
        self.assertEqual(plan["version"], 2)
        self.assertEqual(plan["metadata"]["research_loops_completed"], 2)
        self.assertNotIn("scheduled_gap_round", plan["metadata"])
        final_ids = [task["id"] for task in plan["tasks"]]
        self.assertTrue(round_one_ids.issubset(final_ids))
        self.assertTrue(round_two_ids.issubset(final_ids))
        self.assertFalse(any(task_id.startswith("task-r3-") for task_id in final_ids))

        queue_path = (
            self.project
            / ".omagents"
            / "loops"
            / f"deep-research-{first['run_id']}"
            / "tasks.json"
        )
        queue = json.loads(queue_path.read_text(encoding="utf-8"))
        queue_ids = [row["task_id"] for row in queue["tasks"]]
        self.assertEqual(len(queue_ids), len(set(queue_ids)))
        self.assertEqual(set(queue_ids), set(final_ids))
        for row in queue["tasks"]:
            self.assertIs(type(row["id"]), int)
            self.assertGreater(row["id"], 0)
            if row["task_id"].startswith("task-r"):
                self.assertIn(row["iteration"], {1, 2})

        gap_report = json.loads((run_dir / "artifacts" / "gap_report.json").read_text(encoding="utf-8"))
        self.assertFalse(gap_report["should_continue"])
        self.assertEqual(gap_report["new_tasks"], [])
        self.assertTrue(gap_report["gaps"])
        self.assertEqual(gap_report["metadata"]["current_loop"], 2)
        checkpoint = json.loads(
            (run_dir / "state" / "orchestration_state.json").read_text(encoding="utf-8")
        )
        self.assertEqual(checkpoint["phase"], "final_validation")
        all_paths = list(seen_paths.values())
        self.assertEqual(len(all_paths), len(set(all_paths)))


if __name__ == "__main__":
    unittest.main()
