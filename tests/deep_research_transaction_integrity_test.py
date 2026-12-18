from __future__ import annotations

import copy
import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from tests.deep_research_redesign_test import (
    LOOP_ENGINE,
    RedesignFixture,
    action_from,
    dispatch_for,
    tasks_of,
    usable_finding,
)

import leases
import orchestrate
from layout import ResearchLayout


class HardInterrupt(BaseException):
    """Simulate process death after a durable replacement, before rollback."""


class CompletionFixture(RedesignFixture):
    def start_lane(self, pre: bool):
        if pre:
            started = self.run_cli(
                "run-all", "--query", "Compare monolith and event sourcing",
                "--workspace", str(self.workspace), "--mode", "standard", "--discover",
            )
            instruction = action_from(started.stdout)
            layout = ResearchLayout.resolve(self.workspace, self.project)
            return layout, instruction["task"], instruction, instruction
        envelope = self.start("--mode", "quick")
        task = tasks_of(envelope)[0]
        dispatch = dispatch_for(envelope, task["task_id"])
        layout = ResearchLayout.resolve(self.workspace, self.project)
        return layout, task, dispatch, envelope

    def evidence(self, pre: bool, outcome: str, task: dict, plan: dict | None = None):
        if pre:
            empty = outcome == "no_evidence"
            return {
                "task_id": task["task_id"],
                "candidates": [] if empty else [
                    {"name": f"Candidate {index}", "source": f"https://source-{index}.example"}
                    for index in range(1, 4)
                ],
                "sources": [] if empty else [
                    "https://source-1.example", "https://source-2.example", "https://source-3.example"
                ],
                "summary": "Landscape evidence" if not empty else "No discovery evidence",
                "outcome": {
                    "status": outcome,
                    **({
                        "attempted_queries": ["landscape query"],
                        "reason": "No relevant discovery source was available",
                    } if empty else {}),
                },
                "usage": {"search_calls": 1, "fetch_calls": 1, "elapsed_seconds": 1},
            }
        evidence = usable_finding(task, plan)
        if outcome == "no_evidence":
            evidence["findings"] = []
            evidence["outcome"] = {
                "status": "no_evidence",
                "attempted_queries": ["stable architecture primary source"],
                "reason": "No usable source was available",
            }
        else:
            evidence["outcome"] = {"status": "completed"}
        return evidence

    def write_lane_evidence(self, pre: bool, task: dict, value: dict) -> bytes:
        if pre:
            layout = ResearchLayout.resolve(self.workspace, self.project)
            import pre_research
            path = pre_research._pre_findings_path(layout, task["task_id"])
        else:
            path = Path(task["output_path"])
        path.parent.mkdir(parents=True, exist_ok=True)
        contents = (json.dumps(value, indent=3, ensure_ascii=False) + "\n").encode("utf-8")
        path.write_bytes(contents)
        return contents

    def complete_lane(self, pre: bool, task: dict, dispatch: dict, *, expected: int | None = 0):
        if pre:
            return self.run_cli(
                "scan-complete", task["task_id"], "--workspace", str(self.workspace),
                "--dispatch-id", dispatch["dispatch_id"], expected=expected,
            )
        return self.run_cli(
            "complete", task["task_id"], "--workspace", str(self.workspace),
            "--dispatch-id", dispatch["dispatch_id"], expected=expected,
        )

    def lane_paths(self, layout, pre: bool, task: dict):
        evidence_path = (
            __import__("pre_research")._pre_findings_path(layout, task["task_id"])
            if pre else Path(task["output_path"])
        )
        return layout.loop_state_path(pre=pre), layout.leases_path, evidence_path

    def assert_bytes(self, paths, expected):
        for path, contents in zip(paths, expected):
            self.assertEqual(path.read_bytes(), contents, str(path))


class RequeueOutcomeMatrixTest(CompletionFixture):
    def test_main_and_pre_terminal_outcomes_requeue_without_touching_evidence(self):
        for pre in (False, True):
            for outcome in ("failed", "interrupted", "cancelled"):
                with self.subTest(pre=pre, outcome=outcome):
                    self.workspace = self.project / f"{pre}-{outcome}"
                    layout, task, dispatch, _ = self.start_lane(pre)
                    plan = json.loads(layout.plan_path.read_text(encoding="utf-8")) if not pre else None
                    evidence = self.evidence(pre, "completed", task, plan)
                    original = self.write_lane_evidence(pre, task, evidence)
                    queue_path, lease_path, evidence_path = self.lane_paths(layout, pre, task)
                    self.run_cli(
                        "requeue", task["task_id"], "--workspace", str(self.workspace),
                        "--dispatch-id", dispatch["dispatch_id"], "--outcome", outcome,
                        "--reason", f"Native child {outcome}", *( ("--pre",) if pre else () ),
                    )
                    self.assertEqual(evidence_path.read_bytes(), original)
                    queue = json.loads(queue_path.read_text(encoding="utf-8"))
                    row = next(row for row in queue["tasks"] if row["task_id"] == task["task_id"])
                    self.assertEqual(row["status"], "pending")
                    self.assertEqual(row["attempts"], 0)
                    store = json.loads(lease_path.read_text(encoding="utf-8"))
                    self.assertEqual(store["leases"][task["task_id"]]["outcome"], outcome)
                    self.assertEqual(store["leases"][task["task_id"]]["history"][-1]["outcome"], outcome)

                    resumed, _ = self.resume()
                    resumed_dispatch = (
                        resumed if pre else dispatch_for(resumed, task["task_id"])
                    )
                    self.assertEqual(resumed_dispatch["attempt"], 2)
                    self.assertNotEqual(resumed_dispatch["dispatch_id"], dispatch["dispatch_id"])
                    self.assertEqual(evidence_path.read_bytes(), original)

    def test_success_outcomes_and_wrong_attempts_preserve_all_bytes(self):
        for pre in (False, True):
            for outcome in ("completed", "no_evidence", "pending"):
                with self.subTest(pre=pre, outcome=outcome):
                    self.workspace = self.project / f"invalid-{pre}-{outcome}"
                    layout, task, dispatch, _ = self.start_lane(pre)
                    plan = json.loads(layout.plan_path.read_text(encoding="utf-8")) if not pre else None
                    self.write_lane_evidence(pre, task, self.evidence(pre, "completed", task, plan))
                    paths = self.lane_paths(layout, pre, task)
                    before = tuple(path.read_bytes() for path in paths)
                    with self.assertRaises(leases.LayoutError):
                        leases.requeue(
                            layout, task["task_id"], dispatch["dispatch_id"], outcome,
                            "Success is not a native requeue outcome", pre=pre,
                        )
                    self.assert_bytes(paths, before)
                    with self.assertRaises(leases.LayoutError):
                        leases.requeue(
                            layout, task["task_id"], "wrong-attempt", "failed",
                            "Wrong attempt", pre=pre,
                        )
                    self.assert_bytes(paths, before)


class CompletionRetryTest(CompletionFixture):
    def test_completed_and_no_evidence_flips_restore_last_good_bytes(self):
        for pre in (False, True):
            for initial, flipped in (("completed", "no_evidence"), ("no_evidence", "completed")):
                with self.subTest(pre=pre, initial=initial, flipped=flipped):
                    self.workspace = self.project / f"flip-{pre}-{initial}"
                    layout, task, dispatch, _ = self.start_lane(pre)
                    plan = json.loads(layout.plan_path.read_text(encoding="utf-8")) if not pre else None
                    original = self.write_lane_evidence(pre, task, self.evidence(pre, initial, task, plan))
                    self.complete_lane(pre, task, dispatch)
                    queue_path, lease_path, evidence_path = self.lane_paths(layout, pre, task)
                    committed_queue = queue_path.read_bytes()
                    committed_lease = lease_path.read_bytes()

                    self.write_lane_evidence(pre, task, self.evidence(pre, flipped, task, plan))
                    rejected = self.complete_lane(pre, task, dispatch, expected=None)
                    self.assertNotEqual(rejected.returncode, 0, rejected.stdout + rejected.stderr)
                    self.assertEqual(evidence_path.read_bytes(), original)
                    self.assertEqual(queue_path.read_bytes(), committed_queue)
                    self.assertEqual(lease_path.read_bytes(), committed_lease)

    def test_discovery_outcomes_are_exact_objects_and_valid_bytes_are_preserved(self):
        layout, task, dispatch, _ = self.start_lane(True)
        for outcome in ("completed", {"status": "other"}, {"status": "completed", "extra": True}):
            with self.subTest(outcome=outcome):
                evidence = self.evidence(True, "completed", task)
                evidence["outcome"] = outcome
                self.write_lane_evidence(True, task, evidence)
                queue_path, _, _ = self.lane_paths(layout, True, task)
                before = queue_path.read_bytes()
                rejected = self.complete_lane(True, task, dispatch, expected=None)
                if outcome == {"status": "completed", "extra": True}:
                    self.assertEqual(rejected.returncode, 0, rejected.stdout + rejected.stderr)
                    _, _, evidence_path = self.lane_paths(layout, True, task)
                    self.assertEqual(evidence_path.read_bytes(), (json.dumps(evidence, indent=3) + "\n").encode())
                    return
                self.assertNotEqual(rejected.returncode, 0)
                self.assertEqual(queue_path.read_bytes(), before)


class ReplacementInterruptionTest(CompletionFixture):
    def test_interruption_at_every_replacement_recovers_main_and_pre(self):
        for pre in (False, True):
            for stage in ("evidence", "queue", "lease"):
                with self.subTest(pre=pre, stage=stage):
                    self.workspace = self.project / f"crash-{pre}-{stage}"
                    layout, task, dispatch, _ = self.start_lane(pre)
                    plan = json.loads(layout.plan_path.read_text(encoding="utf-8")) if not pre else None
                    evidence = self.evidence(pre, "completed", task, plan)
                    original = self.write_lane_evidence(pre, task, evidence)
                    queue_path, lease_path, evidence_path = self.lane_paths(layout, pre, task)
                    evidence_path_from_args = evidence_path
                    target = patch.object(leases._LOOP, "_save", side_effect=HardInterrupt)
                    if stage == "evidence":
                        real = leases._atomic_write_bytes
                        def replace_then_interrupt(path, contents):
                            real(path, contents)
                            if path == evidence_path_from_args:
                                raise HardInterrupt
                        target = patch.object(leases, "_atomic_write_bytes", side_effect=replace_then_interrupt)
                    elif stage == "queue":
                        real = leases._LOOP._save
                        def save_then_interrupt(*args):
                            real(*args)
                            raise HardInterrupt
                        target = patch.object(leases._LOOP, "_save", side_effect=save_then_interrupt)
                    else:
                        real = leases._atomic_write
                        def lease_then_interrupt(path, value):
                            real(path, value)
                            if path == lease_path:
                                raise HardInterrupt
                        target = patch.object(leases, "_atomic_write", side_effect=lease_then_interrupt)

                    with target:
                        with self.assertRaises(HardInterrupt):
                            leases.complete_task(
                                layout, task["task_id"], outcome="completed", result="crash fixture",
                                evidence_path=evidence_path, dispatch_id=dispatch["dispatch_id"],
                                require_lease=not pre, pre=pre, evidence=evidence,
                                evidence_bytes=original,
                            )
                    if stage == "evidence":
                        leases.reconcile_completion_state(layout, pre=pre)
                        self.assertEqual(len(leases.active_leases(layout)), 1)
                        with self.assertRaises(leases.LayoutError):
                            leases.require_no_active_leases(layout)
                    else:
                        leases.reconcile_completion_state(layout, pre=pre)
                        store = json.loads(lease_path.read_text(encoding="utf-8"))
                        self.assertEqual(store["leases"][task["task_id"]]["outcome"], "completed")
                        self.assertEqual(leases.active_leases(layout), [])
                        self.assertEqual(evidence_path.read_bytes(), original)

                    # A clean retry remains valid after every interrupted stage.
                    outcome = leases.complete_task(
                        layout, task["task_id"], outcome="completed", result="retry",
                        evidence_path=evidence_path, dispatch_id=dispatch["dispatch_id"],
                        require_lease=not pre, pre=pre, evidence=evidence,
                        evidence_bytes=original,
                    )
                    self.assertEqual(outcome, "completed")
                    self.assertEqual(evidence_path.read_bytes(), original)


class ActiveLeaseGateTest(CompletionFixture):
    def test_direct_report_cannot_bypass_an_active_main_or_pre_lease(self):
        for pre in (False, True):
            with self.subTest(pre=pre):
                self.workspace = self.project / f"active-{pre}"
                layout, task, dispatch, _ = self.start_lane(pre)
                plan = json.loads(layout.plan_path.read_text(encoding="utf-8")) if not pre else None
                self.write_lane_evidence(pre, task, self.evidence(pre, "completed", task, plan))
                result = self.run_cli("report", "--workspace", str(self.workspace), expected=None)
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertFalse(layout.report_path.exists())


class LegacyEndToEndTest(RedesignFixture):
    def test_mode_budget_and_usage_less_legacy_run_preserves_queues_and_layout(self):
        import plan as plan_module

        self.workspace = self.project / "legacy"
        self.workspace.mkdir(parents=True)
        plan = plan_module.default_plan("Legacy stable architecture", config_overrides={"mode": "quick"})
        plan["config"].pop("mode")
        plan["config"].pop("budgets")
        plan["config"]["max_research_loops"] = 0
        (self.workspace / "plan.json").write_text(json.dumps(plan, indent=2), encoding="utf-8")
        layout = ResearchLayout.resolve(self.workspace, self.project)
        self.assertTrue(layout.legacy)
        orchestrate.init_loop_engine(plan["tasks"], layout)
        task = {**plan["tasks"][0], "task_id": plan["tasks"][0]["id"]}
        evidence = usable_finding(task)
        evidence.pop("usage", None)
        layout.findings_dir.mkdir(parents=True)
        (layout.findings_dir / "task-1.json").write_text(json.dumps(evidence), encoding="utf-8")
        subprocess.run(
            [sys.executable, str(LOOP_ENGINE), "complete", "deep-research", "task-1", "legacy"],
            cwd=self.project, check=True, capture_output=True,
        )
        subprocess.run(
            [sys.executable, str(LOOP_ENGINE), "init", "deep-research-pre", json.dumps([{"task_id": "pre-1"}])],
            cwd=self.project, check=True, capture_output=True,
        )
        subprocess.run(
            [sys.executable, str(LOOP_ENGINE), "complete", "deep-research-pre", "pre-1", "legacy"],
            cwd=self.project, check=True, capture_output=True,
        )
        orchestrate.save_state(layout, {
            "phase": "dispatch", "loop": 0, "query": plan["query"],
            "template": "survey", "workspace": str(self.workspace), "run_id": layout.run_id,
            "started_at": "2026-01-01T00:00:00+00:00",
        })
        main_queue = layout.loop_state_path().read_bytes()
        pre_queue = layout.loop_state_path(pre=True).read_bytes()
        result = self.run_cli("run-all", "--resume", "--workspace", str(self.workspace), expected=None)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        state = json.loads(layout.orchestration_state_path.read_text(encoding="utf-8"))
        self.assertEqual(state["phase"], "done")
        self.assertTrue(layout.report_path.is_file())
        self.assertTrue(layout.package_path.is_file())
        self.assertEqual(layout.loop_state_path().read_bytes(), main_queue)
        self.assertEqual(layout.loop_state_path(pre=True).read_bytes(), pre_queue)
        self.assertFalse(layout.run_dir.exists())
        self.assertNotIn("mode", json.loads(layout.plan_path.read_text())["config"])
        self.assertNotIn("budgets", json.loads(layout.plan_path.read_text())["config"])
        self.assertNotIn("usage", json.loads((layout.findings_dir / "task-1.json").read_text()))


if __name__ == "__main__":
    unittest.main()
