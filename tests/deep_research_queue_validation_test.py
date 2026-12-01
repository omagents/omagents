from __future__ import annotations

import copy
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from tests.deep_research_gap_rounds_test import RoundFixture

ROOT = Path(__file__).resolve().parent.parent
DEEP_RESEARCH = (
    ROOT
    / "packages"
    / "core"
    / "skills"
    / "deep-research"
    / "scripts"
    / "deep_research.py"
)
LOOP_ENGINE = (
    ROOT
    / "packages"
    / "core"
    / "skills"
    / "_shared"
    / "scripts"
    / "loop_engine.py"
)


class AuthoritativeQueueValidationTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()

    def make_fixture(self, name: str) -> RoundFixture:
        project = self.root / name
        project.mkdir()
        fixture = RoundFixture(project, gap_fields=0, max_loops=0)
        fixture.save_checkpoint(phase="dispatch")
        return fixture

    def run_resume(self, fixture: RoundFixture) -> subprocess.CompletedProcess[str]:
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
            check=False,
            env={**os.environ, "OMAGENTS_SEARCH_PROVIDER": "auto"},
        )

    def corrupt_queue(self, fixture: RoundFixture, mode: str) -> None:
        queue = fixture.read_queue()
        row = queue["tasks"][0]
        if mode == "invalid-status":
            row["status"] = "not-a-valid-status"
        elif mode == "invalid-numeric-id":
            row["id"] = 0
        elif mode == "invalid-attempts":
            row["attempts"] = -1
        elif mode == "duplicate-numeric-id":
            duplicate = copy.deepcopy(row)
            duplicate["task_id"] = "task-copy"
            queue["tasks"].append(duplicate)
        elif mode == "duplicate-task-id":
            queue["tasks"].append(copy.deepcopy(row))
        elif mode == "malformed-stats":
            queue["stats"] = []
        elif mode == "invalid-retried-stats":
            queue["stats"]["retried"] = -1
        elif mode == "missing-research-task-id":
            del row["task_id"]
        else:
            raise AssertionError(f"Unknown queue corruption mode: {mode}")
        fixture.queue_path.write_text(json.dumps(queue), encoding="utf-8")

    def test_authoritative_malformed_rows_fail_before_any_downstream_stage(self):
        # The shared engine deliberately accepts generic rows without task_id;
        # the research reader retains its stricter canonical identity requirement.
        modes = (
            "invalid-status",
            "invalid-numeric-id",
            "invalid-attempts",
            "duplicate-numeric-id",
            "duplicate-task-id",
            "malformed-stats",
            "invalid-retried-stats",
            "missing-research-task-id",
        )
        for mode in modes:
            with self.subTest(mode=mode):
                fixture = self.make_fixture(mode)
                self.corrupt_queue(fixture, mode)
                queue_before = fixture.queue_path.read_bytes()
                checkpoint_before = fixture.layout.orchestration_state_path.read_bytes()

                checked = subprocess.run(
                    [
                        sys.executable,
                        str(LOOP_ENGINE),
                        "status",
                        fixture.layout.loop_skill(),
                    ],
                    cwd=fixture.project,
                    capture_output=True,
                    encoding="utf-8",
                    check=False,
                )
                expected_engine_rc = 0 if mode == "missing-research-task-id" else 1
                self.assertEqual(
                    checked.returncode,
                    expected_engine_rc,
                    f"Unexpected shared-engine fixture result:\n{checked.stdout}\n{checked.stderr}",
                )

                # Repeat resume to expose the old two-step auditing -> done path.
                results = [self.run_resume(fixture) for _ in range(2)]
                checkpoint_after = fixture.layout.orchestration_state_path.read_bytes()
                checkpoint = json.loads(checkpoint_after)
                details = "\n".join(
                    f"resume {index}: rc={result.returncode}\n"
                    f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}"
                    for index, result in enumerate(results, 1)
                )
                self.assertEqual(
                    [result.returncode for result in results],
                    [1, 1],
                    f"Malformed {mode} queue was accepted/advanced; "
                    f"final phase={checkpoint['phase']}\n{details}",
                )
                for result in results:
                    combined = result.stdout + result.stderr
                    self.assertIn("research loop queue", combined.lower())
                    self.assertRegex(combined.lower(), r"invalid|unreadable")
                    self.assertNotIn("Phase 3:", result.stdout)
                    self.assertNotIn("Phase 4:", result.stdout)
                    self.assertNotIn("Phase 5:", result.stdout)
                    self.assertNotIn("Phase 6:", result.stdout)
                    self.assertNotIn("Phase 7:", result.stdout)
                    self.assertNotIn("Research complete!", result.stdout)

                self.assertEqual(fixture.queue_path.read_bytes(), queue_before)
                self.assertEqual(checkpoint_after, checkpoint_before)
                self.assertEqual(checkpoint["phase"], "dispatch")
                for artifact in (
                    fixture.layout.gap_path,
                    fixture.layout.merged_path,
                    fixture.layout.report_path,
                    fixture.layout.raw_report_path,
                    fixture.layout.audit_path,
                    fixture.layout.package_path,
                ):
                    self.assertFalse(
                        artifact.exists(),
                        f"Malformed {mode} queue created downstream artifact {artifact}",
                    )


if __name__ == "__main__":
    unittest.main()
