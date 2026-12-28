from __future__ import annotations

import json
import os
import shlex
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "packages" / "core" / "skills" / "deep-research" / "scripts"
DEEP_RESEARCH = SCRIPTS / "deep_research.py"
sys.path.insert(0, str(SCRIPTS))

import plan as plan_module  # noqa: E402


def dispatch_from(output: str) -> dict:
    normalized = output.replace("\r\n", "\n")
    start = normalized.rfind('{\n  "action"')
    if start < 0:
        raise AssertionError(f"No structured dispatch in output:\n{output}")
    return json.loads(normalized[start:])


def command_argv(command: str) -> list[str]:
    """Parse a generated command for the platform shell printed in the prompt."""
    if os.name != "nt":
        return shlex.split(command)
    text = command.strip()
    if text.startswith("& "):
        text = text[2:].lstrip()
    args: list[str] = []
    index = 0
    while index < len(text):
        if text[index].isspace():
            index += 1
            continue
        if text[index] == "'":
            index += 1
            value: list[str] = []
            while index < len(text):
                if text[index] == "'":
                    if index + 1 < len(text) and text[index + 1] == "'":
                        value.append("'")
                        index += 2
                        continue
                    index += 1
                    break
                value.append(text[index])
                index += 1
            args.append("".join(value))
            continue
        start = index
        while index < len(text) and not text[index].isspace():
            index += 1
        args.append(text[start:index])
    return args


def payload_finding(task: dict) -> dict:
    return {
        "findings": [
            {
                "source": f"https://example.com/{task['task_id']}",
                "title": "Primary evidence",
                "published_date": "2026-01-01",
                "field_data": {
                    field_id: "A source-backed value" for field_id in task["field_ids"]
                },
                "summary": "Evidence summary",
                "key_quotes": [],
                "relevance": "high",
                "uncertain": False,
            }
        ],
        "gaps": ["follow-up gap"],
    }


class BriefAndEvidenceTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.project = Path(self.temporary.name).resolve()
        self.workspace = self.project / "research" / "topic"

    def run_cli(
        self,
        *args: str,
        expected: int | None = 0,
    ) -> subprocess.CompletedProcess[str]:
        result = subprocess.run(
            [sys.executable, str(DEEP_RESEARCH), *map(str, args)],
            cwd=self.project,
            capture_output=True,
            encoding="utf-8",
            check=False,
            env={
                **os.environ,
                "OMAGENTS_SEARCH_PROVIDER": "auto",
                "PYTHONIOENCODING": "utf-8",
            },
        )
        if expected is not None:
            self.assertEqual(
                result.returncode,
                expected,
                f"CLI {args}: expected {expected}, got {result.returncode}\n"
                f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}",
            )
        return result

    def brief(self, **overrides) -> dict:
        brief = {
            "query": "Brief parameter plan",
            "template": "survey",
            "mode": "standard",
            "language": "zh",
            "items": [
                {"name": "Item A", "description": "First item"},
                {"name": "Item B", "description": "Second item"},
            ],
            "fields": [
                {"name": "Overview", "description": "Overview field"},
                {"name": "Risks", "description": "Risk field"},
            ],
        }
        brief.update(overrides)
        return brief

    def write_brief(self, brief: dict, name: str = "brief.json") -> Path:
        path = self.project / name
        path.write_text(json.dumps(brief, ensure_ascii=False), encoding="utf-8")
        return path

    def test_plan_brief_builds_task_ids_and_config_in_one_command(self):
        brief_path = self.write_brief(self.brief())
        result = self.run_cli(
            "plan",
            "--brief",
            str(brief_path),
            "--workspace",
            str(self.workspace),
        )
        self.assertIn("Plan written", result.stdout)
        plans = list((self.project / ".omagents" / "deep-research").glob("*/plan.json"))
        self.assertEqual(len(plans), 1)
        plan = json.loads(plans[0].read_text(encoding="utf-8"))
        self.assertEqual([item["id"] for item in plan["items"]], ["item-1", "item-2"])
        self.assertEqual([field["id"] for field in plan["fields"]], ["field-1", "field-2"])
        self.assertEqual([task["id"] for task in plan["tasks"]], ["task-1", "task-2"])
        self.assertEqual(plan["config"]["language"], "zh")
        self.assertEqual(
            [task["field_ids"] for task in plan["tasks"]],
            [["field-1", "field-2"], ["field-1", "field-2"]],
        )

    def test_plan_brief_rejects_unknown_keys_and_over_budget_items(self):
        unknown = self.write_brief(self.brief(unexpected=True), "unknown.json")
        rejected = self.run_cli(
            "plan",
            "--brief",
            str(unknown),
            "--workspace",
            str(self.workspace),
            expected=1,
        )
        self.assertIn("unsupported keys", rejected.stderr)

        too_many = self.write_brief(
            {
                "query": "Over budget",
                "mode": "quick",
                "items": [
                    {"name": "One", "description": "One"},
                    {"name": "Two", "description": "Two"},
                ],
            },
            "too-many.json",
        )
        rejected = self.run_cli(
            "plan",
            "--brief",
            str(too_many),
            "--workspace",
            str(self.project / "research" / "over-budget"),
            expected=1,
        )
        self.assertIn("exceed", rejected.stderr)

    def test_run_all_brief_dispatch_and_evidence_helper_complete_one_task(self):
        brief_path = self.write_brief(self.brief(mode="quick", items=[{"name": "Item A", "description": "First item"}]))
        dispatched = self.run_cli(
            "run-all",
            "--brief",
            str(brief_path),
            "--workspace",
            str(self.workspace),
            "--skip-pre-research",
        )
        envelope = dispatch_from(dispatched.stdout)
        dispatch = envelope.get("dispatches", [envelope])[0]
        task = envelope.get("tasks", [envelope["task"]])[0]
        prompt = dispatch["prompts"]["pi"]
        self.assertIn(f"Payload path: ", prompt)
        self.assertIn("Write and complete with:", prompt)
        self.assertIn(str(self.workspace), prompt)

        payload = payload_finding(task)
        payload_path = next(
            line.split("Payload path: ", 1)[1]
            for line in prompt.splitlines()
            if line.startswith("Payload path: ")
        )
        Path(payload_path).write_text(json.dumps(payload), encoding="utf-8")
        evidence_command = next(
            line.split("Write and complete with: ", 1)[1]
            for line in prompt.splitlines()
            if line.startswith("Write and complete with: ")
        )
        run_id = dispatch["run_id"]
        findings_path = (
            self.project
            / ".omagents"
            / "deep-research"
            / run_id
            / "findings"
            / f"{task['task_id']}.json"
        )
        # Missing usage fails validation before any canonical evidence is written.
        evidence_argv = command_argv(evidence_command)
        missing = subprocess.run(
            evidence_argv,
            cwd=self.project,
            capture_output=True,
            encoding="utf-8",
            check=False,
        )
        self.assertEqual(missing.returncode, 1)
        self.assertIn("usage", (missing.stdout + missing.stderr).lower())
        self.assertFalse(findings_path.exists())

        completed = subprocess.run(
            [
                *evidence_argv,
                "--search-calls",
                "2",
                "--fetch-calls",
                "1",
                "--elapsed-seconds",
                "12",
            ],
            cwd=self.project,
            capture_output=True,
            encoding="utf-8",
            check=False,
        )
        self.assertEqual(
            completed.returncode,
            0,
            f"stdout:\n{completed.stdout}\nstderr:\n{completed.stderr}",
        )
        self.assertIn("Validation: PASS", completed.stdout)
        self.assertIn("completed with outcome completed", completed.stdout)
        evidence = json.loads(findings_path.read_text(encoding="utf-8"))
        self.assertEqual(evidence["task_id"], task["task_id"])
        self.assertEqual(evidence["field_ids"], task["field_ids"])
        self.assertEqual(evidence["type"], task["type"])
        self.assertEqual(evidence["gaps"], ["follow-up gap"])
        self.assertEqual(
            evidence["usage"],
            {"search_calls": 2, "fetch_calls": 1, "elapsed_seconds": 12.0},
        )
        queue_path = (
            self.project
            / ".omagents"
            / "loops"
            / f"deep-research-{run_id}"
            / "tasks.json"
        )
        queue = json.loads(queue_path.read_text(encoding="utf-8"))
        row = next(row for row in queue["tasks"] if row.get("task_id") == task["task_id"])
        self.assertEqual(row["status"], "completed")

    def test_evidence_payload_rejects_derived_metadata_keys(self):
        brief_path = self.write_brief(self.brief(mode="quick", items=[{"name": "Item A", "description": "First item"}]))
        dispatched = self.run_cli(
            "run-all",
            "--brief",
            str(brief_path),
            "--workspace",
            str(self.workspace),
            "--skip-pre-research",
        )
        envelope = dispatch_from(dispatched.stdout)
        task = envelope.get("tasks", [envelope["task"]])[0]
        payload = payload_finding(task)
        payload["task_id"] = task["task_id"]
        payload_path = self.project / "payload.json"
        payload_path.write_text(json.dumps(payload), encoding="utf-8")
        rejected = self.run_cli(
            "evidence",
            task["task_id"],
            "--workspace",
            str(self.workspace),
            "--input",
            str(payload_path),
            expected=1,
        )
        self.assertIn("derived", rejected.stderr)

    def test_plan_from_brief_module_rejects_non_object_brief(self):
        with self.assertRaises(ValueError):
            plan_module.plan_from_brief([])


if __name__ == "__main__":
    unittest.main()
