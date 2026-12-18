from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import chdir
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "packages" / "core" / "skills" / "deep-research" / "scripts"
DEEP_RESEARCH = SCRIPTS / "deep_research.py"
sys.path.insert(0, str(SCRIPTS))

import pre_research  # noqa: E402
from layout import LayoutError, ResearchLayout  # noqa: E402


def action_from(output: str) -> dict:
    normalized = output.replace("\r\n", "\n")
    start = normalized.rfind('{\n  "action"')
    if start < 0:
        raise AssertionError(f"No structured action in output:\n{output}")
    return json.loads(normalized[start:])


class PreResearchHandoffRecoveryTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.project = Path(self.temporary.name).resolve()
        self.workspace = self.project / "topic"

    def run_cli(self, *args: str, expected: int = 0) -> subprocess.CompletedProcess[str]:
        result = subprocess.run(
            [sys.executable, str(DEEP_RESEARCH), *map(str, args)],
            cwd=self.project,
            capture_output=True,
            encoding="utf-8",
            check=False,
            env={**os.environ, "OMAGENTS_SEARCH_PROVIDER": "auto"},
        )
        self.assertEqual(
            result.returncode,
            expected,
            f"CLI {args} returned {result.returncode}, expected {expected}\n"
            f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}",
        )
        return result

    def resume(self) -> tuple[dict, subprocess.CompletedProcess[str]]:
        result = self.run_cli(
            "run-all", "--resume", "--workspace", str(self.workspace)
        )
        return action_from(result.stdout), result

    def complete_scan(self, instruction: dict) -> None:
        self.assertEqual(instruction["action"], "pre_research_search")
        task_id = instruction["task"]["task_id"]
        output_path = Path(instruction["output_path"])
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(
            json.dumps(
                {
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
            ),
            encoding="utf-8",
        )
        self.run_cli(
            "scan-complete", task_id, "--workspace", str(self.workspace)
        )

    def queue_rows(self, layout: ResearchLayout) -> list[dict]:
        return json.loads(layout.loop_state_path(pre=True).read_text(encoding="utf-8"))[
            "tasks"
        ]

    def test_post_add_checkpoint_interruption_reconciles_and_dispatches_pre3(self):
        first, _ = self.resume_without_checkpoint()
        self.assertEqual(first["task"]["task_id"], "pre-1")
        self.complete_scan(first)
        layout = ResearchLayout.resolve(self.workspace, self.project)

        # Inject only the state replacement after the real loop engine has
        # committed pending pre-2. This is the old writer's durable crash shape.
        args = argparse.Namespace(
            workspace=str(self.workspace), min_candidates=0, min_sources=0
        )
        with chdir(self.project), patch.object(
            pre_research,
            "save_state",
            side_effect=LayoutError("injected post-add checkpoint failure"),
        ):
            with self.assertRaisesRegex(LayoutError, "injected post-add"):
                pre_research.cmd_evaluate(args)

        self.assertEqual(
            [(row["task_id"], row["status"]) for row in self.queue_rows(layout)],
            [("pre-1", "completed"), ("pre-2", "pending")],
        )
        interrupted_state = json.loads(
            layout.pre_research_state_path.read_text(encoding="utf-8")
        )
        self.assertNotIn("loops_completed", interrupted_state)

        second, _ = self.resume()
        self.assertEqual(second["task"]["task_id"], "pre-2")
        # Repeating resume waits on the existing lease instead of redispatching.
        second_again, second_again_result = self.resume()
        self.assertEqual(second_again["action"], "awaiting_dispatches")
        self.assertEqual(second_again["leases"][0]["task_id"], "pre-2")
        self.assertTrue(layout.loop_state_path(pre=True).is_file())
        self.assertNotIn("Phase 0: Pre-research complete", second_again_result.stdout)
        self.assertNotIn("dispatch_subagents_batch", second_again_result.stdout)
        self.complete_scan(second)
        self.assertEqual(
            [(row["task_id"], row["status"]) for row in self.queue_rows(layout)],
            [("pre-1", "completed"), ("pre-2", "completed")],
        )

        third, third_result = self.resume()
        pre_state = json.loads(layout.pre_research_state_path.read_text(encoding="utf-8"))
        phase = json.loads(layout.orchestration_state_path.read_text(encoding="utf-8"))[
            "phase"
        ]
        recovery_details = (
            f"third action: {third}\nfinalized: {pre_state.get('finalized')}\n"
            f"orchestration phase: {phase}\n"
            f"pre queue exists: {layout.loop_state_path(pre=True).exists()}\n"
            f"stdout:\n{third_result.stdout}\nstderr:\n{third_result.stderr}"
        )
        self.assertEqual(
            third.get("action"),
            "pre_research_search",
            f"Recovery skipped the scheduled supplemental scan:\n{recovery_details}",
        )
        self.assertEqual(third["task"]["task_id"], "pre-3", recovery_details)
        self.assertIs(pre_state.get("finalized"), False)
        self.assertEqual(pre_state.get("loops_completed"), 2)
        self.assertEqual(phase, "pre_research")
        self.assertTrue(layout.loop_state_path(pre=True).is_file())
        self.assertFalse(layout.pre_research_path.exists())
        self.assertNotIn("Phase 0: Pre-research complete", third_result.stdout)
        self.assertNotIn("Phase 1: Creating research plan", third_result.stdout)
        self.assertNotIn("dispatch_subagents_batch", third_result.stdout)
        self.assertEqual(
            [(row["task_id"], row["status"]) for row in self.queue_rows(layout)],
            [
                ("pre-1", "completed"),
                ("pre-2", "completed"),
                ("pre-3", "pending"),
            ],
        )

        # A repeated resume waits on pre-3 and never adds, resets, or advances.
        queue_before = layout.loop_state_path(pre=True).read_bytes()
        third_again, third_again_result = self.resume()
        self.assertEqual(third_again["action"], "awaiting_dispatches")
        self.assertEqual(third_again["leases"][0]["task_id"], "pre-3")
        self.assertEqual(layout.loop_state_path(pre=True).read_bytes(), queue_before)
        self.assertNotIn("Phase 0: Pre-research complete", third_again_result.stdout)
        self.assertNotIn("dispatch_subagents_batch", third_again_result.stdout)

        # Empty evidence remains insufficient, but the existing max_pre_loops=2
        # stopping rule permits finalization after pre-3, not before it.
        self.complete_scan(third)
        main, main_result = self.resume()
        self.assertIn(main["action"], {"dispatch_subagent", "dispatch_subagents_batch"})
        self.assertIn("Phase 0: Pre-research complete", main_result.stdout)
        self.assertFalse(layout.loop_state_path(pre=True).exists())
        finalized = json.loads(layout.pre_research_state_path.read_text(encoding="utf-8"))
        self.assertIs(finalized["finalized"], True)
        self.assertEqual(finalized["loops_completed"], 2)

    def resume_without_checkpoint(self) -> tuple[dict, subprocess.CompletedProcess[str]]:
        result = self.run_cli(
            "run-all",
            "--query",
            "Pre handoff recovery",
            "--workspace",
            str(self.workspace),
            "--discover",
        )
        return action_from(result.stdout), result


if __name__ == "__main__":
    unittest.main()
