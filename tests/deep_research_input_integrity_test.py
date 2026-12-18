from __future__ import annotations

import copy
import json
import math
import unittest
from pathlib import Path

from tests.deep_research_redesign_test import (
    RedesignFixture,
    action_from,
    tasks_of,
    usable_finding,
)

import audit
import gap_analysis
import orchestrate
import plan as plan_module
import pre_research
import synthesize
import validate as findings_validator
from layout import ResearchLayout


class ExactEvidenceInputTest(RedesignFixture):
    def test_only_exact_merged_artifacts_are_excluded_and_duplicates_fail_closed(self):
        for filename in ("ordinary.json", "copy_merged.json", "merged.json"):
            with self.subTest(filename=filename):
                self.workspace = self.project / filename.removesuffix(".json")
                envelope = self.start("--mode", "quick")
                task = tasks_of(envelope)[0]
                layout = ResearchLayout.resolve(self.workspace, self.project)
                plan = json.loads(layout.plan_path.read_text(encoding="utf-8"))
                evidence = usable_finding(task, plan)
                layout.findings_dir.mkdir(parents=True, exist_ok=True)
                (layout.findings_dir / "task-1.json").write_text(
                    json.dumps(evidence), encoding="utf-8"
                )
                duplicate = copy.deepcopy(evidence)
                duplicate["findings"][0]["source"] = "https://conflicting.example"
                (layout.findings_dir / filename).write_text(
                    json.dumps(duplicate), encoding="utf-8"
                )
                if filename == "merged.json":
                    self.assertEqual(len(audit.load_findings(layout.findings_dir)), 1)
                    self.assertEqual(len(synthesize.load_findings(layout.findings_dir)), 1)
                    continue
                for loader in (audit.load_findings, gap_analysis.load_findings, synthesize.load_findings):
                    with self.assertRaisesRegex(ValueError, "Duplicate evidence"):
                        loader(layout.findings_dir)
                with self.assertRaisesRegex(ValueError, "Duplicate evidence"):
                    audit.run_audit(layout.plan_path, layout.findings_dir)
                with self.assertRaisesRegex(ValueError, "Duplicate evidence"):
                    gap_analysis.analyze(layout.plan_path, layout.findings_dir)

    def test_type_aware_references_win_over_generic_urls(self):
        plan = {
            "items": [{"id": "item-1", "name": "Mixed references"}],
            "fields": [{"id": "field-1", "name": "Overview"}],
            "config": {},
        }
        findings = [
            {
                "task_id": "task-1", "item_id": "item-1", "type": "github",
                "findings": [{
                    "source": "https://generic.example", "url": "https://url.example",
                    "repo": "org/repository", "field_data": {"field-1": "Repo evidence"},
                }],
            },
            {
                "task_id": "task-2", "item_id": "item-1", "type": "codebase",
                "findings": [{
                    "source": "https://generic.example", "url": "https://url.example",
                    "file": "src/implementation.py", "field_data": {"field-1": "File evidence"},
                }],
            },
        ]
        citations, mapping = synthesize.build_citation_index(findings, plan)
        self.assertEqual(
            [(row["id"], row["source"], row["type"]) for row in citations],
            [("S1", "org/repository", "github"), ("S2", "src/implementation.py", "codebase")],
        )
        enriched = synthesize.build_enriched_items(plan, findings, mapping)
        self.assertEqual(
            enriched[0]["fields"]["field-1"]["sources"],
            ["org/repository", "src/implementation.py"],
        )
        import merge
        merged = merge.merge_findings(findings)
        self.assertEqual(len(merged["github"]), 1)
        self.assertEqual(len(merged["codebase"]), 1)


class IdentifierValidationTest(unittest.TestCase):
    def test_plan_ids_are_unique_nonblank_strings_without_type_errors(self):
        mutations = (
            ("item-numeric", lambda plan: plan["items"][0].__setitem__("id", 7)),
            ("item-list", lambda plan: plan["items"][0].__setitem__("id", ["item-1"])),
            ("item-blank", lambda plan: plan["items"][0].__setitem__("id", "  ")),
            ("field-numeric", lambda plan: plan["fields"][0].__setitem__("id", 7)),
            ("field-dict", lambda plan: plan["fields"][0].__setitem__("id", {"id": "field-1"})),
            ("task-numeric", lambda plan: plan["tasks"][0].__setitem__("id", 7)),
            ("task-item-list", lambda plan: plan["tasks"][0].__setitem__("item_id", ["item-1"])),
            ("task-field-numeric", lambda plan: plan["tasks"][0]["field_ids"].__setitem__(0, 7)),
            ("task-field-list", lambda plan: plan["tasks"][0]["field_ids"].__setitem__(0, ["field-1"])),
        )
        for name, mutate in mutations:
            with self.subTest(name=name):
                plan = plan_module.default_plan("Identifiers", config_overrides={"mode": "quick"})
                mutate(plan)
                if name == "item-numeric":
                    plan["tasks"][0]["item_id"] = 7
                if name == "field-numeric":
                    plan["tasks"][0]["field_ids"][0] = 7
                with self.assertRaisesRegex(ValueError, "id|ID|string|blank"):
                    plan_module.validate_plan(plan)

    def test_finding_and_plan_object_ids_fail_cleanly(self):
        plan = plan_module.default_plan("Identifiers", config_overrides={"mode": "quick"})
        task = plan["tasks"][0]
        for key, value in (("task_id", 1), ("task_id", []), ("item_id", " "), ("field_ids", [1])):
            with self.subTest(key=key, value=value):
                evidence = usable_finding({**task, "task_id": task["id"]}, plan)
                evidence[key] = value
                result = findings_validator.validate_findings(evidence, plan, task_id=task["id"])
                self.assertFalse(result["valid"])

        malformed = copy.deepcopy(plan)
        malformed["items"].append(copy.deepcopy(malformed["items"][0]))
        result = findings_validator.validate_findings(
            usable_finding({**task, "task_id": task["id"]}, plan), malformed, task_id=task["id"]
        )
        self.assertFalse(result["valid"])


class UsageValidationTest(RedesignFixture):
    def test_all_usage_fields_reject_blank_numeric_nonfinite_and_oversized_values(self):
        envelope = self.start("--mode", "quick")
        task = tasks_of(envelope)[0]
        layout = ResearchLayout.resolve(self.workspace, self.project)
        plan = json.loads(layout.plan_path.read_text(encoding="utf-8"))
        for key in ("search_calls", "fetch_calls", "elapsed_seconds"):
            for value in ("", "1", math.nan, math.inf, -math.inf, 10**1000):
                with self.subTest(key=key, value=repr(value)[:40]):
                    evidence = usable_finding(task, plan)
                    evidence["usage"][key] = value
                    result = findings_validator.validate_findings(evidence, plan, task_id=task["task_id"])
                    self.assertFalse(result["valid"], result)

        evidence = usable_finding(task, plan)
        evidence["usage"].update({"search_calls": 1, "fetch_calls": 1, "elapsed_seconds": 1})
        self.assertTrue(findings_validator.validate_findings(evidence, plan, task_id=task["task_id"])["valid"])
        for key in ("search_calls", "fetch_calls"):
            evidence = usable_finding(task, plan)
            evidence["usage"][key] = 1.0
            self.assertFalse(findings_validator.validate_findings(evidence, plan, task_id=task["task_id"])["valid"])


class AddItemsTransactionTest(unittest.TestCase):
    def test_add_items_stages_on_a_copy_and_generates_primaries_first_once(self):
        plan = plan_module.default_plan(
            "Add items",
            config_overrides={"mode": "standard", "search_tools": ["websearch", "github"]},
        )
        original = copy.deepcopy(plan)
        updated = plan_module.add_items(plan, json.dumps([{"name": "Two"}, {"name": "Three"}]))
        self.assertIs(updated, plan)
        self.assertNotEqual(plan, original)
        new_tasks = plan["tasks"][len(original["tasks"]):]
        self.assertEqual(
            [(task["item_id"], task["type"]) for task in new_tasks],
            [("item-2", "web"), ("item-3", "web"), ("item-2", "github"), ("item-3", "github")],
        )

    def test_plan_mutations_reject_numeric_and_unhashable_ids_without_partial_changes(self):
        for helper_name in ("add_items", "add_fields"):
            for bad_id in (7, ["bad"], {"bad": True}):
                with self.subTest(helper=helper_name, bad_id=bad_id):
                    plan = plan_module.default_plan("Mutation IDs", config_overrides={"mode": "standard"})
                    original = copy.deepcopy(plan)
                    helper = getattr(plan_module, helper_name)
                    with self.assertRaisesRegex(ValueError, "id|ID|string"):
                        helper(plan, json.dumps([{"id": bad_id, "name": "Invalid"}]))
                    self.assertEqual(plan, original)

    def test_add_items_cap_failure_preserves_the_input_and_file_bytes(self):
        plan = plan_module.default_plan(
            "Add items",
            config_overrides={"mode": "standard", "search_tools": ["websearch", "github"]},
        )
        original = copy.deepcopy(plan)
        additions = json.dumps([{"name": "Two"}, {"name": "Three"}, {"name": "Four"}])
        with self.assertRaisesRegex(ValueError, "max_tasks|assignment|exceed"):
            plan_module.add_items(plan, additions)
        self.assertEqual(plan, original)

        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "plan.json"
            original_bytes = json.dumps(original, indent=4).encode("utf-8")
            path.write_bytes(original_bytes)
            from tests.deep_research_redesign_test import SCRIPTS
            import subprocess
            import sys
            result = subprocess.run(
                [sys.executable, str(SCRIPTS / "plan.py"), "--input", str(path),
                 "--add-items", additions, "--output", str(path)],
                capture_output=True, encoding="utf-8", check=False,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(path.read_bytes(), original_bytes)


class TriggerAndCliTest(RedesignFixture):
    def test_one_trigger_contract_covers_all_documented_forms(self):
        for query in ("deep-dive into compilers", "deep dive into compilers", "full research on compilers"):
            with self.subTest(query=query):
                self.assertEqual(orchestrate.resolve_research_mode(query), "deep")
        for query in ("this-year releases", "this year releases", "latest release", "2026 roadmap"):
            with self.subTest(query=query):
                self.assertTrue(orchestrate.requires_currency(query))
                self.assertTrue(pre_research._currency_required(query))
                self.assertTrue(orchestrate.requires_landscape_discovery(query))
        self.assertTrue(orchestrate.requires_landscape_discovery("Map the ecosystem"))
        self.assertTrue(orchestrate.requires_landscape_discovery("state-of-the-art"))
        self.assertFalse(orchestrate.requires_currency("A stable historical design"))

    def test_run_all_exposes_search_tools_and_items_per_agent(self):
        result = self.run_cli(
            "run-all", "--query", "Stable implementation", "--workspace", str(self.workspace),
            "--skip-pre-research", "--mode", "standard",
            "--search-tools", "websearch,github", "--items-per-agent", "2",
        )
        envelope = action_from(result.stdout)
        self.assertEqual(envelope["action"], "dispatch_subagent")
        self.assertEqual([task["type"] for task in tasks_of(envelope)], ["web", "github"])
        self.assertEqual(len(envelope["task_ids"]), 2)

    def test_resume_rejects_new_run_only_flags_without_mutating_state(self):
        self.start("--mode", "quick")
        layout = ResearchLayout.resolve(self.workspace, self.project)
        paths = (
            layout.orchestration_state_path, layout.plan_path,
            layout.loop_state_path(), layout.leases_path,
        )
        before = {path: path.read_bytes() for path in paths}
        variants = (
            ("--query", "replacement"), ("--template", "technical"), ("--mode", "deep"),
            ("--discover",), ("--skip-pre-research",), ("--polish",),
            ("--search-tools", "github"), ("--items-per-agent", "2"),
        )
        for flags in variants:
            with self.subTest(flags=flags):
                result = self.run_cli(
                    "run-all", "--resume", "--workspace", str(self.workspace), *flags,
                    expected=None,
                )
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                for path, contents in before.items():
                    self.assertEqual(path.read_bytes(), contents)

    def test_conflicting_discovery_flags_fail_before_creating_a_workspace(self):
        result = self.run_cli(
            "run-all", "--query", "Compare systems", "--workspace", str(self.workspace),
            "--discover", "--skip-pre-research", expected=None,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.workspace.exists())

    def test_invalid_initial_batch_cap_fails_before_first_lease(self):
        plan = plan_module.default_plan("Invalid batch", config_overrides={"mode": "quick"})
        plan["config"]["batch_size"] = plan["config"]["budgets"]["max_children"] + 1
        layout = ResearchLayout.resolve(self.workspace, self.project)
        layout.plan_path.parent.mkdir(parents=True, exist_ok=True)
        layout.plan_path.write_text(json.dumps(plan), encoding="utf-8")
        orchestrate.init_loop_engine(plan["tasks"], layout)
        orchestrate.save_state(layout, {
            "phase": "dispatch", "loop": 0, "query": plan["query"], "template": "survey",
            "workspace": str(self.workspace), "run_id": layout.run_id, "mode": "quick",
            "started_at": "2026-01-01T00:00:00+00:00",
        })
        before = {
            path: path.read_bytes()
            for path in (layout.plan_path, layout.loop_state_path(), layout.orchestration_state_path)
        }
        _, result = self.resume(expected=None)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(layout.leases_path.exists())
        for path, contents in before.items():
            self.assertEqual(path.read_bytes(), contents)

    def test_lease_ids_are_nonblank_strings_and_fail_without_mutation(self):
        self.start("--mode", "quick")
        layout = ResearchLayout.resolve(self.workspace, self.project)
        before = layout.leases_path.read_bytes()
        import leases
        for task_id in (" ", 7, ["task-2"]):
            with self.subTest(task_id=task_id):
                with self.assertRaises(leases.LayoutError):
                    leases.create_attempts(layout, [[{"task_id": task_id}]])
                self.assertEqual(layout.leases_path.read_bytes(), before)

    def test_invalid_resume_preflights_before_recovery_writes(self):
        envelope = self.start("--mode", "quick")
        task = tasks_of(envelope)[0]
        dispatch = envelope
        layout = ResearchLayout.resolve(self.workspace, self.project)
        plan = json.loads(layout.plan_path.read_text(encoding="utf-8"))
        output = Path(task["output_path"])
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(usable_finding(task, plan)), encoding="utf-8")
        self.run_cli(
            "complete", task["task_id"], "--workspace", str(self.workspace),
            "--dispatch-id", dispatch["dispatch_id"],
        )
        plan["config"]["batch_size"] = plan["config"]["budgets"]["max_children"] + 1
        layout.plan_path.write_text(json.dumps(plan), encoding="utf-8")
        store = json.loads(layout.leases_path.read_text(encoding="utf-8"))
        store["leases"][task["task_id"]]["outcome"] = "pending"
        layout.leases_path.write_text(json.dumps(store), encoding="utf-8")
        paths = (
            layout.orchestration_state_path, layout.plan_path,
            layout.loop_state_path(), layout.leases_path,
        )
        before = {path: path.read_bytes() for path in paths}
        _, result = self.resume(expected=None)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        for path, contents in before.items():
            self.assertEqual(path.read_bytes(), contents)

    def test_invalid_resumed_items_per_agent_does_not_mutate_or_lease(self):
        envelope = self.start("--mode", "quick")
        task = tasks_of(envelope)[0]
        dispatch = envelope
        layout = ResearchLayout.resolve(self.workspace, self.project)
        plan = json.loads(layout.plan_path.read_text(encoding="utf-8"))
        output = Path(task["output_path"])
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(usable_finding(task, plan)), encoding="utf-8")
        self.run_cli(
            "complete", task["task_id"], "--workspace", str(self.workspace),
            "--dispatch-id", dispatch["dispatch_id"],
        )
        plan["config"]["items_per_agent"] = 0
        layout.plan_path.write_text(json.dumps(plan), encoding="utf-8")
        store = json.loads(layout.leases_path.read_text(encoding="utf-8"))
        store["leases"][task["task_id"]]["outcome"] = "pending"
        layout.leases_path.write_text(json.dumps(store), encoding="utf-8")
        paths = (
            layout.orchestration_state_path, layout.plan_path,
            layout.loop_state_path(), layout.leases_path,
        )
        before = {path: path.read_bytes() for path in paths}
        _, result = self.resume(expected=None)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        for path, contents in before.items():
            self.assertEqual(path.read_bytes(), contents)

    def test_invalid_resumed_batch_cap_does_not_mutate_or_lease(self):
        self.start("--mode", "quick")
        layout = ResearchLayout.resolve(self.workspace, self.project)
        plan = json.loads(layout.plan_path.read_text(encoding="utf-8"))
        plan["config"]["batch_size"] = plan["config"]["budgets"]["max_children"] + 1
        layout.plan_path.write_text(json.dumps(plan), encoding="utf-8")
        paths = (
            layout.orchestration_state_path, layout.plan_path,
            layout.loop_state_path(), layout.leases_path,
        )
        before = {path: path.read_bytes() for path in paths}
        _, result = self.resume(expected=None)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        for path, contents in before.items():
            self.assertEqual(path.read_bytes(), contents)


if __name__ == "__main__":
    unittest.main()
