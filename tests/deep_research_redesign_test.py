from __future__ import annotations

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
LOOP_ENGINE = ROOT / "packages" / "core" / "skills" / "_shared" / "scripts" / "loop_engine.py"
sys.path.insert(0, str(SCRIPTS))

import audit  # noqa: E402
import orchestrate  # noqa: E402
import plan as plan_module  # noqa: E402
import validate as findings_validator  # noqa: E402
from layout import ResearchLayout  # noqa: E402


def action_from(output: str) -> dict:
    normalized = output.replace("\r\n", "\n")
    start = normalized.rfind('{\n  "action"')
    if start < 0:
        raise AssertionError(f"No structured action in output:\n{output}")
    return json.loads(normalized[start:])


def tasks_of(envelope: dict) -> list[dict]:
    return envelope.get("tasks", [envelope["task"]])


def dispatch_for(envelope: dict, task_id: str) -> dict:
    dispatches = envelope.get("dispatches", [envelope])
    return next(
        dispatch
        for dispatch in dispatches
        if dispatch.get("name") == task_id
        or task_id in dispatch.get("task_ids", [])
    )


def usable_finding(task: dict, plan: dict | None = None) -> dict:
    evidence = {
        "type": task["type"],
        "task_id": task["task_id"],
        "item_id": task["item_id"],
        "field_ids": task["field_ids"],
        "focus": task.get("focus", ""),
        "iteration": task.get("iteration", 0),
        "findings": [
            {
                "source": f"https://example.com/{task['task_id']}",
                "title": "Primary evidence",
                "published_date": "2026-01-01",
                "field_data": {field_id: "A source-backed value" for field_id in task["field_ids"]},
                "summary": "Evidence summary",
                "key_quotes": [],
                "relevance": "high",
                "uncertain": False,
            }
        ],
        "gaps": [],
    }
    if plan is not None and "budgets" in plan.get("config", {}):
        evidence["usage"] = {"search_calls": 1, "fetch_calls": 1, "elapsed_seconds": 1}
    return evidence


class RedesignFixture(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.project = Path(self.temporary.name).resolve()
        self.workspace = self.project / "topic"

    def run_cli(
        self,
        *args: str,
        expected: int | None = 0,
        stdin: str | None = None,
    ) -> subprocess.CompletedProcess[str]:
        result = subprocess.run(
            [sys.executable, str(DEEP_RESEARCH), *map(str, args)],
            cwd=self.project,
            input=stdin,
            capture_output=True,
            encoding="utf-8",
            check=False,
            env={**os.environ, "OMAGENTS_SEARCH_PROVIDER": "auto", "PYTHONIOENCODING": "utf-8"},
        )
        if expected is not None:
            self.assertEqual(
                result.returncode,
                expected,
                f"CLI {args}: expected {expected}, got {result.returncode}\n"
                f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}",
            )
        return result

    def start(self, *extra: str) -> dict:
        result = self.run_cli(
            "run-all",
            "--query",
            "Stable event-sourcing architecture",
            "--workspace",
            str(self.workspace),
            "--skip-pre-research",
            *extra,
        )
        return action_from(result.stdout)

    def resume(self, *, expected: int | None = 0) -> tuple[dict | None, subprocess.CompletedProcess[str]]:
        result = self.run_cli(
            "run-all", "--resume", "--workspace", str(self.workspace), expected=expected
        )
        if expected == 0:
            return action_from(result.stdout), result
        return None, result


class AdaptiveBudgetTest(RedesignFixture):
    def test_modes_are_bounded_and_default_planning_does_not_explode(self):
        quick = plan_module.default_plan("A stable concept", config_overrides={"mode": "quick"})
        self.assertEqual(quick["config"]["mode"], "quick")
        self.assertEqual(quick["config"]["budgets"]["max_children"], 1)
        self.assertEqual(len(quick["tasks"]), 1)
        self.assertEqual(
            set(quick["tasks"][0]["field_ids"]),
            {field["id"] for field in quick["fields"]},
        )

        standard = plan_module.default_plan("A stable concept")
        self.assertEqual(standard["config"]["mode"], "standard")
        self.assertLessEqual(len(standard["tasks"]), standard["config"]["budgets"]["max_tasks"])
        self.assertEqual(len(standard["tasks"]), 1)

        deep = plan_module.default_plan("A stable concept", config_overrides={"mode": "deep"})
        self.assertGreater(deep["config"]["max_research_loops"], 0)
        for candidate in (quick, standard, deep):
            budgets = candidate["config"]["budgets"]
            for key in (
                "max_items",
                "max_sources",
                "max_children",
                "max_search_calls",
                "max_fetch_calls",
                "max_seconds",
            ):
                self.assertIs(type(budgets[key]), int)
                self.assertGreater(budgets[key], 0)

    def test_quick_run_uses_one_lead_without_landscape_fanout(self):
        envelope = self.start("--mode", "quick")
        self.assertEqual(envelope["action"], "dispatch_subagent")
        self.assertEqual(len(tasks_of(envelope)), 1)
        self.assertEqual(envelope["mode"], "quick")
        self.assertNotIn("pre_research_search", json.dumps(envelope))

    def test_items_per_agent_groups_children_without_merging_task_identity(self):
        plan = plan_module.default_plan(
            "Stable event-sourcing architecture",
            config_overrides={"mode": "standard", "items_per_agent": 2, "batch_size": 1},
        )
        second = {"id": "item-2", "name": "Second item", "type": "concept"}
        plan["items"].append(second)
        plan["tasks"] = plan_module.build_tasks(plan["items"], plan["fields"], plan["config"])
        layout = ResearchLayout.resolve(self.workspace, self.project)
        layout.plan_path.parent.mkdir(parents=True, exist_ok=True)
        layout.plan_path.write_text(json.dumps(plan), encoding="utf-8")
        orchestrate.init_loop_engine(plan["tasks"], layout)
        pending = orchestrate.get_pending_tasks(layout)
        with chdir(self.project), redirect_stdout(io.StringIO()) as output:
            orchestrate.output_dispatch_instructions(pending, self.workspace, layout)
        envelope = action_from(output.getvalue())
        self.assertEqual(envelope["action"], "dispatch_subagent")
        self.assertEqual(len(envelope["tasks"]), 2)
        self.assertEqual(len(envelope["task_ids"]), 2)
        self.assertEqual(len({task["output_path"] for task in envelope["tasks"]}), 2)
        self.assertIn("## Assignment task-1", envelope["prompt"])
        self.assertIn("## Assignment task-2", envelope["prompt"])
        leases = json.loads(layout.leases_path.read_text(encoding="utf-8"))["leases"]
        self.assertEqual({lease["dispatch_id"] for lease in leases.values()}, {envelope["dispatch_id"]})

    def test_landscape_discovery_without_currency_does_not_force_year(self):
        result = self.run_cli(
            "run-all",
            "--query",
            "Compare monolith and event-sourcing architecture",
            "--workspace",
            str(self.workspace),
            "--mode",
            "standard",
        )
        instruction = action_from(result.stdout)
        self.assertEqual(instruction["action"], "pre_research_search")
        self.assertIn("budgets", instruction)
        self.assertNotIn("Include '2026'", instruction["instruction"])
        self.assertIn("Do not add a current-year filter", instruction["instruction"])

    def test_non_currency_prompt_does_not_force_current_year_or_landscape(self):
        envelope = self.start("--mode", "quick")
        prompt = dispatch_for(envelope, "task-1")["prompt"]
        self.assertNotIn("Include '2026' in search queries", prompt)
        self.assertIn("Do not add a current-year filter", prompt)


class EvidenceIngestionTest(RedesignFixture):
    def test_empty_or_source_less_findings_are_not_successful_coverage(self):
        envelope = self.start("--mode", "quick")
        task = tasks_of(envelope)[0]
        layout = ResearchLayout.resolve(self.workspace, self.project)
        plan = json.loads(layout.plan_path.read_text(encoding="utf-8"))
        evidence = usable_finding(task, plan)

        for mutation in (
            {**evidence, "findings": []},
            {**evidence, "findings": [{**evidence["findings"][0], "source": ""}]},
            {**evidence, "findings": [{**evidence["findings"][0], "field_data": {}}]},
        ):
            result = findings_validator.validate_findings(mutation, plan, task_id=task["task_id"])
            self.assertFalse(result["valid"], result)
            self.assertTrue(result["errors"])

        no_evidence = {
            **evidence,
            "findings": [],
            "outcome": {
                "status": "no_evidence",
                "reason": "Both targeted searches returned only unrelated pages.",
                "attempted_queries": ["event sourcing architecture primary documentation"],
            },
        }
        result = findings_validator.validate_findings(
            no_evidence, plan, task_id=task["task_id"]
        )
        self.assertTrue(result["valid"], result["errors"])
        self.assertEqual(result["outcome"], "no_evidence")
        self.assertTrue(all(value == "missing" for value in result["coverage"].values()))

    def test_empty_landscape_scan_requires_explicit_no_evidence_and_usage(self):
        started = self.run_cli(
            "run-all",
            "--query",
            "Compare monolith and event-sourcing architecture",
            "--workspace",
            str(self.workspace),
            "--discover",
        )
        instruction = action_from(started.stdout)
        task_id = instruction["task"]["task_id"]
        layout = ResearchLayout.resolve(self.workspace, self.project)
        queue_path = layout.loop_state_path(pre=True)
        original_queue = queue_path.read_bytes()
        empty = {
            "task_id": task_id,
            "candidates": [],
            "sources": [],
            "summary": "",
        }
        output = Path(instruction["output_path"])
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(empty), encoding="utf-8")
        rejected = self.run_cli(
            "scan-complete",
            task_id,
            "--workspace",
            str(self.workspace),
            "--dispatch-id",
            instruction["dispatch_id"],
            expected=None,
        )
        self.assertNotEqual(rejected.returncode, 0)
        self.assertEqual(queue_path.read_bytes(), original_queue)

        empty["outcome"] = {
            "status": "no_evidence",
            "attempted_queries": ["monolith event sourcing comparison primary sources"],
            "reason": "The search produced no directly relevant landscape source",
        }
        empty["usage"] = {"search_calls": 1, "fetch_calls": 0, "elapsed_seconds": 1}
        output.write_text(json.dumps(empty), encoding="utf-8")
        self.run_cli(
            "scan-complete",
            task_id,
            "--workspace",
            str(self.workspace),
            "--dispatch-id",
            instruction["dispatch_id"],
        )
        queue = json.loads(queue_path.read_text(encoding="utf-8"))
        row = next(row for row in queue["tasks"] if row["task_id"] == task_id)
        self.assertEqual(row["status"], "completed")
        self.assertEqual(row["outcome"], "no_evidence")

    def test_budget_usage_and_source_limits_are_enforced(self):
        envelope = self.start("--mode", "quick")
        task = tasks_of(envelope)[0]
        layout = ResearchLayout.resolve(self.workspace, self.project)
        plan = json.loads(layout.plan_path.read_text(encoding="utf-8"))
        evidence = usable_finding(task, plan)
        budgets = plan["config"]["budgets"]

        missing_usage = dict(evidence)
        missing_usage.pop("usage")
        result = findings_validator.validate_findings(missing_usage, plan, task_id=task["task_id"])
        self.assertFalse(result["valid"])

        excessive = {
            **evidence,
            "usage": {"search_calls": budgets["max_search_calls"] + 1, "fetch_calls": 0, "elapsed_seconds": 1},
        }
        result = findings_validator.validate_findings(excessive, plan, task_id=task["task_id"])
        self.assertFalse(result["valid"])
        self.assertTrue(any("search" in error for error in result["errors"]))

        too_many_sources = {
            **evidence,
            "findings": [
                {
                    **evidence["findings"][0],
                    "source": f"https://example.com/source-{index}",
                }
                for index in range(budgets["max_sources"] + 1)
            ],
        }
        result = findings_validator.validate_findings(too_many_sources, plan, task_id=task["task_id"])
        self.assertFalse(result["valid"])
        self.assertTrue(any("source" in error.lower() for error in result["errors"]))

    def test_dispatched_lease_deadline_is_enforced(self):
        envelope = self.start("--mode", "quick")
        task = tasks_of(envelope)[0]
        dispatch = dispatch_for(envelope, task["task_id"])
        layout = ResearchLayout.resolve(self.workspace, self.project)
        plan = json.loads(layout.plan_path.read_text(encoding="utf-8"))
        leases_path = layout.leases_path
        leases = json.loads(leases_path.read_text(encoding="utf-8"))
        leases["leases"][task["task_id"]]["dispatched_at"] = "2020-01-01T00:00:00+00:00"
        leases_path.write_text(json.dumps(leases), encoding="utf-8")
        output = Path(task["output_path"])
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(usable_finding(task, plan)), encoding="utf-8")
        queue_before = layout.loop_state_path().read_bytes()

        result = self.run_cli(
            "complete", task["task_id"], "--workspace", str(self.workspace),
            "--dispatch-id", dispatch["dispatch_id"], expected=None,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("deadline", (result.stdout + result.stderr).lower())
        self.assertEqual(layout.loop_state_path().read_bytes(), queue_before)

    def test_stdin_ingestion_is_validated_before_queue_and_lease_transition(self):
        envelope = self.start("--mode", "quick")
        task = tasks_of(envelope)[0]
        dispatch = dispatch_for(envelope, task["task_id"])
        layout = ResearchLayout.resolve(self.workspace, self.project)
        plan = json.loads(layout.plan_path.read_text(encoding="utf-8"))
        queue_path = layout.loop_state_path()
        original_queue = queue_path.read_bytes()
        invalid = usable_finding(task, plan)
        invalid["findings"] = []

        rejected = self.run_cli(
            "complete",
            task["task_id"],
            "--workspace",
            str(self.workspace),
            "--dispatch-id",
            dispatch["dispatch_id"],
            "--stdin",
            stdin=json.dumps(invalid),
            expected=None,
        )
        self.assertNotEqual(rejected.returncode, 0)
        self.assertEqual(queue_path.read_bytes(), original_queue)
        self.assertFalse(Path(task["output_path"]).exists())

        accepted = {
            **invalid,
            "outcome": {
                "status": "no_evidence",
                "reason": "The only relevant result did not contain the requested fields.",
                "attempted_queries": ["stable event sourcing architecture specification"],
            },
        }
        self.run_cli(
            "complete",
            task["task_id"],
            "--workspace",
            str(self.workspace),
            "--dispatch-id",
            dispatch["dispatch_id"],
            "--stdin",
            stdin=json.dumps(accepted),
        )
        queue = json.loads(queue_path.read_text(encoding="utf-8"))
        row = next(row for row in queue["tasks"] if row.get("task_id") == task["task_id"])
        self.assertEqual(row["status"], "completed")
        self.assertEqual(row["outcome"], "no_evidence")
        stored = json.loads(Path(task["output_path"]).read_text(encoding="utf-8"))
        self.assertEqual(stored, accepted)
        leases = json.loads((layout.run_dir / "state" / "dispatch_leases.json").read_text(encoding="utf-8"))
        lease = leases["leases"][task["task_id"]]
        self.assertEqual(lease["outcome"], "no_evidence")
        self.assertEqual(lease["dispatch_id"], dispatch["dispatch_id"])


class LeaseResumeTest(RedesignFixture):
    def test_early_resume_waits_and_explicit_terminal_requeue_creates_new_attempt(self):
        first = self.start("--mode", "quick")
        task = tasks_of(first)[0]
        dispatch = dispatch_for(first, task["task_id"])
        self.assertEqual(dispatch["attempt"], 1)
        self.assertTrue(dispatch["dispatch_id"])

        waiting, _ = self.resume()
        self.assertEqual(waiting["action"], "awaiting_dispatches")
        self.assertNotIn("dispatches", waiting)
        self.assertEqual(waiting["leases"][0]["dispatch_id"], dispatch["dispatch_id"])

        self.run_cli(
            "bind",
            task["task_id"],
            "--workspace",
            str(self.workspace),
            "--dispatch-id",
            dispatch["dispatch_id"],
            "--job-id",
            "native-job-17",
        )
        self.run_cli(
            "requeue",
            task["task_id"],
            "--workspace",
            str(self.workspace),
            "--dispatch-id",
            dispatch["dispatch_id"],
            "--outcome",
            "interrupted",
            "--reason",
            "The native Job Board reported interrupted.",
        )

        second, _ = self.resume()
        second_dispatch = dispatch_for(second, task["task_id"])
        self.assertEqual(second_dispatch["attempt"], 2)
        self.assertNotEqual(second_dispatch["dispatch_id"], dispatch["dispatch_id"])
        self.assertNotEqual(second_dispatch.get("job_id"), "native-job-17")

        layout = ResearchLayout.resolve(self.workspace, self.project)
        leases = json.loads((layout.run_dir / "state" / "dispatch_leases.json").read_text(encoding="utf-8"))
        history = leases["leases"][task["task_id"]]["history"]
        self.assertEqual(history[-1]["outcome"], "interrupted")
        self.assertEqual(history[-1]["job_id"], "native-job-17")


class TaskTypeRouteTest(RedesignFixture):
    def test_repository_and_codebase_prompts_use_only_their_host_tools(self):
        plan = plan_module.default_plan(
            "Stable event-sourcing implementation",
            config_overrides={
                "mode": "standard",
                "items_per_agent": 3,
                "batch_size": 1,
                "search_tools": ["websearch", "github", "codegraph"],
            },
        )
        layout = ResearchLayout.resolve(self.workspace, self.project)
        layout.plan_path.parent.mkdir(parents=True, exist_ok=True)
        layout.plan_path.write_text(json.dumps(plan), encoding="utf-8")
        orchestrate.init_loop_engine(plan["tasks"], layout)
        with chdir(self.project), redirect_stdout(io.StringIO()) as output:
            orchestrate.output_dispatch_instructions(
                orchestrate.get_pending_tasks(layout), self.workspace, layout
            )
        dispatch = action_from(output.getvalue())
        expected = {
            "opencode-v1": ("github_search_code", "codegraph_codegraph_explore"),
            "opencode-v2": ("tools.github.search_code", "tools.codegraph.codegraph_explore"),
            "codex": ("mcp__github__search_code", "mcp__codegraph__codegraph_explore"),
            "dsh": ("mcp__github__search_code", "mcp__codegraph__codegraph_explore"),
            "pi": ("mcp__github__search_code", "mcp__codegraph__codegraph_explore"),
        }
        for host, (github, codegraph) in expected.items():
            prompt = dispatch["prompts"][host]
            self.assertIn(f"`{github}`", prompt, host)
            self.assertIn(f"`{codegraph}`", prompt, host)
            for other_host, (other_github, other_codegraph) in expected.items():
                if other_host == host:
                    continue
                if other_github != github:
                    self.assertNotIn(f"`{other_github}`", prompt, host)
                if other_codegraph != codegraph:
                    self.assertNotIn(f"`{other_codegraph}`", prompt, host)


class GroupLeaseTest(RedesignFixture):
    def test_native_binding_and_terminal_requeue_cover_the_whole_child_group(self):
        plan = plan_module.default_plan(
            "Stable event-sourcing architecture",
            config_overrides={"mode": "standard", "items_per_agent": 2, "batch_size": 1},
        )
        plan["items"].append({"id": "item-2", "name": "Second item"})
        plan["tasks"] = plan_module.build_tasks(plan["items"], plan["fields"], plan["config"])
        layout = ResearchLayout.resolve(self.workspace, self.project)
        layout.plan_path.parent.mkdir(parents=True, exist_ok=True)
        layout.plan_path.write_text(json.dumps(plan), encoding="utf-8")
        orchestrate.init_loop_engine(plan["tasks"], layout)
        orchestrate.save_state(layout, {
            "phase": "dispatch",
            "loop": 0,
            "query": plan["query"],
            "template": "survey",
            "workspace": str(self.workspace),
            "run_id": layout.run_id,
            "mode": "standard",
            "started_at": "2026-01-01T00:00:00+00:00",
        })
        with chdir(self.project), redirect_stdout(io.StringIO()) as output:
            orchestrate.output_dispatch_instructions(
                orchestrate.get_pending_tasks(layout), self.workspace, layout
            )
        envelope = action_from(output.getvalue())
        dispatch_id = envelope["dispatch_id"]

        self.run_cli(
            "bind", "task-1", "--workspace", str(self.workspace),
            "--dispatch-id", dispatch_id, "--job-id", "group-job-1",
        )
        leases = json.loads(layout.leases_path.read_text(encoding="utf-8"))["leases"]
        self.assertEqual(
            {task_id: lease["job_id"] for task_id, lease in leases.items()},
            {"task-1": "group-job-1", "task-2": "group-job-1"},
        )

        self.run_cli(
            "requeue", "task-1", "--workspace", str(self.workspace),
            "--dispatch-id", dispatch_id, "--outcome", "interrupted",
            "--reason", "The shared native child was interrupted",
        )
        leases = json.loads(layout.leases_path.read_text(encoding="utf-8"))["leases"]
        self.assertEqual({lease["outcome"] for lease in leases.values()}, {"interrupted"})
        queue = json.loads(layout.loop_state_path().read_text(encoding="utf-8"))
        self.assertEqual({row["status"] for row in queue["tasks"]}, {"pending"})
        self.assertEqual({row["attempts"] for row in queue["tasks"]}, {0})

        resumed, _ = self.resume()
        self.assertEqual(resumed["attempt"], 2)
        self.assertEqual(set(resumed["task_ids"]), {"task-1", "task-2"})
        self.assertNotEqual(resumed["dispatch_id"], dispatch_id)


class AuditAndSynthesisFixture(RedesignFixture):
    def prepare_completed_run(self) -> tuple[ResearchLayout, dict, dict]:
        plan = plan_module.default_plan(
            "Stable event-sourcing architecture", config_overrides={"mode": "quick"}
        )
        plan["config"]["max_research_loops"] = 0
        layout = ResearchLayout.resolve(self.workspace, self.project)
        layout.plan_path.parent.mkdir(parents=True, exist_ok=True)
        layout.plan_path.write_text(json.dumps(plan, indent=2), encoding="utf-8")
        # This fixture intentionally starts a fresh campaign on repeated calls.
        # Production initialization remains protected from accidental overwrites.
        subprocess.run(
            [sys.executable, str(LOOP_ENGINE), "reset", layout.loop_skill()],
            cwd=self.project,
            check=True,
            capture_output=True,
            encoding="utf-8",
        )
        orchestrate.init_loop_engine(plan["tasks"], layout)
        task = {
            **plan["tasks"][0],
            "task_id": plan["tasks"][0]["id"],
            "output_path": str(layout.findings_dir / f"{plan['tasks'][0]['id']}.json"),
        }
        layout.findings_dir.mkdir(parents=True, exist_ok=True)
        Path(task["output_path"]).write_text(
            json.dumps(usable_finding(task, plan)), encoding="utf-8"
        )
        subprocess.run(
            [sys.executable, str(LOOP_ENGINE), "complete", layout.loop_skill(), task["task_id"], "fixture"],
            cwd=self.project,
            check=True,
            capture_output=True,
            encoding="utf-8",
        )
        orchestrate.save_state(
            layout,
            {
                "phase": "dispatch",
                "loop": 0,
                "query": plan["query"],
                "template": "survey",
                "workspace": str(self.workspace),
                "run_id": layout.run_id,
                "started_at": "2026-01-01T00:00:00+00:00",
                "mode": "quick",
            },
        )
        return layout, plan, task

    def invoke(self, layout: ResearchLayout, mutate_report: bool = False):
        calls = []
        real_run_script = orchestrate.run_script

        def record(script, args):
            calls.append(script)
            rc = real_run_script(script, args)
            if script == "synthesize.py" and rc == 0 and mutate_report:
                report = layout.report_path.read_text(encoding="utf-8")
                layout.report_path.write_text(report.replace("[S1]", "[]"), encoding="utf-8")
            return rc

        stdout = io.StringIO()
        stderr = io.StringIO()
        with chdir(self.project), patch.object(
            orchestrate, "run_script", side_effect=record
        ), redirect_stdout(stdout), redirect_stderr(stderr):
            rc = orchestrate.run_all(
                "", self.workspace, "survey", resume=True, skip_pre_research=True
            )
        return rc, calls, stdout.getvalue(), stderr.getvalue()

class AuditAndSynthesisTest(AuditAndSynthesisFixture):
    def test_evidence_audit_precedes_synthesis_and_final_citation_gate(self):
        layout, _, _ = self.prepare_completed_run()
        rc, calls, stdout, stderr = self.invoke(layout, mutate_report=True)
        self.assertNotEqual(rc, 0, stdout + stderr)
        audit_positions = [index for index, script in enumerate(calls) if script == "audit.py"]
        self.assertGreaterEqual(len(audit_positions), 2, calls)
        self.assertLess(audit_positions[0], calls.index("synthesize.py"))
        self.assertGreater(audit_positions[1], calls.index("synthesize.py"))
        self.assertNotIn("package.py", calls)
        self.assertTrue(layout.audit_path.exists())
        self.assertTrue(layout.final_audit_path.exists())
        self.assertFalse(layout.package_path.exists())
        checkpoint = json.loads(layout.orchestration_state_path.read_text(encoding="utf-8"))
        self.assertEqual(checkpoint["phase"], "final_validation")
        self.assertIn("citation", (stdout + stderr).lower())

    def test_successful_report_has_inline_citations_and_audited_chart_checkpoint(self):
        layout, _, _ = self.prepare_completed_run()
        rc, calls, stdout, stderr = self.invoke(layout)
        self.assertEqual(rc, 0, stdout + stderr)
        report = layout.report_path.read_text(encoding="utf-8")
        self.assertIn("A source-backed value [S1]", report)
        self.assertIn("[S1] https://example.com/task-1", report)
        manifest = json.loads(layout.report_manifest_path.read_text(encoding="utf-8"))
        self.assertTrue(manifest["chart_blocks"])
        self.assertTrue(manifest["required_sections"])
        final_audit = json.loads(layout.final_audit_path.read_text(encoding="utf-8"))
        self.assertTrue(final_audit["valid"])
        checkpoint = json.loads(layout.orchestration_state_path.read_text(encoding="utf-8"))
        self.assertEqual(checkpoint["phase"], "done")

    def test_different_prose_is_not_a_deterministic_conflict(self):
        plan = {
            "version": 2,
            "items": [{"id": "item-1"}],
            "fields": [{"id": "field-1", "required": True}],
            "config": {},
        }
        findings = [
            {
                "task_id": "task-a",
                "item_id": "item-1",
                "type": "web",
                "findings": [
                    {"source": "https://a.example", "field_data": {"field-1": "A concise statement"}},
                    {"source": "https://b.example", "field_data": {"field-1": "A longer but compatible explanation"}},
                ],
            }
        ]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "plan.json").write_text(json.dumps(plan), encoding="utf-8")
            (root / "findings").mkdir()
            (root / "findings" / "task-a.json").write_text(json.dumps(findings[0]), encoding="utf-8")
            report = audit.run_audit(root / "plan.json", root / "findings")
        self.assertNotIn("conflicting_data", report["checks"])
        self.assertTrue(report["semantic_review"]["required"])


class HostRouteTest(RedesignFixture):
    def test_each_generated_prompt_uses_only_its_host_route_including_pi_exa(self):
        result = subprocess.run(
            [
                sys.executable,
                str(DEEP_RESEARCH),
                "run-all",
                "--query",
                "Stable protocol architecture",
                "--workspace",
                str(self.workspace),
                "--skip-pre-research",
                "--mode",
                "quick",
            ],
            cwd=self.project,
            capture_output=True,
            encoding="utf-8",
            check=False,
            env={**os.environ, "OMAGENTS_SEARCH_PROVIDER": "exa", "PYTHONIOENCODING": "utf-8"},
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        envelope = action_from(result.stdout)
        dispatch = envelope["dispatches"][0] if "dispatches" in envelope else envelope
        expected = {
            "opencode-v1": ("websearch_web_search_exa", "webfetch"),
            "opencode-v2": ("tools.websearch.web_search_exa", "webfetch"),
            "codex": ("web_search", "web_fetch"),
            "dsh": ("web_search", "web_fetch"),
            "pi": ("mcp__websearch__web_search_exa", "mcp__websearch__web_fetch_exa"),
        }
        self.assertEqual(set(dispatch["prompts"]), set(expected))
        for host, (search, fetch) in expected.items():
            prompt = dispatch["prompts"][host]
            self.assertIn(f"`{search}`", prompt, host)
            self.assertIn(f"`{fetch}`", prompt, host)
            for other_host, (other_search, other_fetch) in expected.items():
                if other_host == host:
                    continue
                if other_search not in {search, fetch}:
                    self.assertNotIn(f"`{other_search}`", prompt, f"{host} contains {other_host}")
                if other_fetch not in {search, fetch}:
                    self.assertNotIn(f"`{other_fetch}`", prompt, f"{host} contains {other_host}")
        self.assertNotIn("mcp__websearch__web_search_exa", dispatch["prompt"])
        self.assertNotIn("tools.websearch.web_search_exa", dispatch["prompt"])


if __name__ == "__main__":
    unittest.main()
