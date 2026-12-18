from __future__ import annotations

import json
import math
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from tests.deep_research_redesign_test import (
    AuditAndSynthesisFixture,
    LOOP_ENGINE,
    RedesignFixture,
    action_from,
    dispatch_for,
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


class CompletionSafetyTest(RedesignFixture):
    def test_rejected_retry_preserves_canonical_evidence_queue_and_lease(self):
        envelope = self.start("--mode", "quick")
        task = tasks_of(envelope)[0]
        dispatch = dispatch_for(envelope, task["task_id"])
        layout = ResearchLayout.resolve(self.workspace, self.project)
        plan = json.loads(layout.plan_path.read_text(encoding="utf-8"))
        evidence = usable_finding(task, plan)
        self.run_cli(
            "complete", task["task_id"], "--workspace", str(self.workspace),
            "--dispatch-id", dispatch["dispatch_id"],
            "--input", self._write_input(evidence),
        )
        canonical = Path(task["output_path"])
        original_evidence = canonical.read_bytes()
        original_queue = layout.loop_state_path().read_bytes()
        original_leases = layout.leases_path.read_bytes()

        rejected = dict(evidence)
        rejected["findings"] = [{**evidence["findings"][0], "field_data": {"field-1": "REJECTED"}}]
        result = self.run_cli(
            "complete", task["task_id"], "--workspace", str(self.workspace),
            "--dispatch-id", "wrong-dispatch",
            "--input", self._write_input(rejected), expected=None,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(canonical.read_bytes(), original_evidence)
        self.assertEqual(layout.loop_state_path().read_bytes(), original_queue)
        self.assertEqual(layout.leases_path.read_bytes(), original_leases)

        result = self.run_cli(
            "complete", task["task_id"], "--workspace", str(self.workspace),
            "--dispatch-id", dispatch["dispatch_id"],
            "--input", self._write_input(rejected), expected=None,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(canonical.read_bytes(), original_evidence)
        self.assertEqual(layout.loop_state_path().read_bytes(), original_queue)
        self.assertEqual(layout.leases_path.read_bytes(), original_leases)

    def _write_input(self, value: dict) -> str:
        path = self.project / "input.json"
        path.write_text(json.dumps(value), encoding="utf-8")
        return str(path)


class DiscoveryRequeueTest(RedesignFixture):
    def test_interrupted_discovery_child_requeues_pre_queue_and_resumes(self):
        started = self.run_cli(
            "run-all", "--query", "Compare monolith and event sourcing",
            "--workspace", str(self.workspace), "--discover",
        )
        instruction = action_from(started.stdout)
        self.assertEqual(instruction["action"], "pre_research_search")
        self.run_cli(
            "requeue", "pre-1", "--workspace", str(self.workspace),
            "--dispatch-id", instruction["dispatch_id"],
            "--outcome", "interrupted", "--reason", "Native discovery child interrupted",
            "--pre",
        )
        resumed, _ = self.resume()
        self.assertEqual(resumed["action"], "pre_research_search")
        self.assertEqual(resumed["task"]["task_id"], "pre-1")
        self.assertEqual(resumed["attempt"], 2)
        self.assertNotEqual(resumed["dispatch_id"], instruction["dispatch_id"])


class CitationIntegrityTest(AuditAndSynthesisFixture):
    def test_bare_or_mutated_source_definitions_fail(self):
        for mode in ("bare", "changed-url"):
            with self.subTest(mode=mode):
                layout, _, _ = self.prepare_completed_run()
                rc, _, stdout, stderr = self.invoke(layout)
                self.assertEqual(rc, 0, stdout + stderr)
                report = layout.report_path.read_text(encoding="utf-8")
                if mode == "bare":
                    report = report.replace("- [S1] https://example.com/task-1", "- [S1]")
                else:
                    report = report.replace("https://example.com/task-1", "https://example.com/fabricated")
                layout.report_path.write_text(report, encoding="utf-8")
                result = audit.validate_final_report(
                    layout.report_path, layout.report_manifest_path,
                    layout.orchestration_state_path,
                )
                self.assertFalse(result["valid"], result)

    def test_every_evidence_field_keeps_its_citations(self):
        layout, _, _ = self.prepare_completed_run()
        rc, _, stdout, stderr = self.invoke(layout)
        self.assertEqual(rc, 0, stdout + stderr)
        report = layout.report_path.read_text(encoding="utf-8")
        # Other fields retain S1, so a global-ID-only check would miss this loss.
        report = report.replace("A source-backed value [S1]", "A source-backed value", 1)
        layout.report_path.write_text(report, encoding="utf-8")
        result = audit.validate_final_report(
            layout.report_path, layout.report_manifest_path,
            layout.orchestration_state_path,
        )
        self.assertFalse(result["valid"], result)


class ItemScopedCitationTest(AuditAndSynthesisFixture):
    def prepare_two_item_run(self):
        plan = plan_module.default_plan("Two items", config_overrides={"mode": "standard"})
        plan["items"][0]["name"] = "Item one"
        plan["items"].append({"id": "item-2", "name": "Item two", "type": "concept"})
        plan["tasks"] = plan_module.build_tasks(plan["items"], plan["fields"], plan["config"])
        plan["config"]["max_research_loops"] = 0
        layout = ResearchLayout.resolve(self.workspace, self.project)
        layout.plan_path.parent.mkdir(parents=True, exist_ok=True)
        layout.plan_path.write_text(json.dumps(plan), encoding="utf-8")
        orchestrate.init_loop_engine(plan["tasks"], layout)
        for task in plan["tasks"]:
            evidence = usable_finding(
                {**task, "task_id": task["id"]}, plan
            )
            evidence["findings"][0]["source"] = (
                "https://one.example" if task["item_id"] == "item-1" else "https://two.example"
            )
            path = layout.findings_dir / f"{task['id']}.json"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(evidence), encoding="utf-8")
            subprocess.run(
                [sys.executable, str(LOOP_ENGINE), "complete", layout.loop_skill(), task["id"], "fixture"],
                cwd=self.project, check=True, capture_output=True, encoding="utf-8",
            )
        orchestrate.save_state(layout, {
            "phase": "dispatch", "loop": 0, "query": plan["query"],
            "template": "survey", "workspace": str(self.workspace),
            "run_id": layout.run_id, "mode": "standard",
            "started_at": "2026-01-01T00:00:00+00:00",
        })
        return layout

    def test_field_citations_cannot_be_borrowed_from_the_next_item(self):
        layout = self.prepare_two_item_run()
        rc, _, stdout, stderr = self.invoke(layout)
        self.assertEqual(rc, 0, stdout + stderr)
        report = layout.report_path.read_text(encoding="utf-8")
        first = report.index("#### Overview")
        next_field = report.index("#### Key Technologies/Projects", first + 1)
        report = report[:first] + report[next_field:]
        item_two = report.index("### 2. Item two")
        item_two_overview = report.index("#### Overview", item_two)
        borrowed = report.index("A source-backed value [S2]", item_two_overview)
        report = (
            report[:borrowed]
            + report[borrowed:].replace("A source-backed value [S2]", "A source-backed value [S2] [S1]", 1)
        )
        layout.report_path.write_text(report, encoding="utf-8")
        result = audit.validate_final_report(
            layout.report_path, layout.report_manifest_path,
            layout.orchestration_state_path,
        )
        self.assertFalse(result["valid"], result)


class PlanningCoverageTest(unittest.TestCase):
    def test_every_selected_item_receives_a_primary_assignment_before_source_fanout(self):
        with tempfile.TemporaryDirectory() as tmp:
            pre = Path(tmp) / "pre.json"
            pre.write_text(json.dumps({
                "candidates": [
                    {"name": f"Item {index}", "note": "Candidate"}
                    for index in range(1, 7)
                ]
            }), encoding="utf-8")
            plan = plan_module.default_plan(
                "Compare implementations",
                config_overrides={
                    "mode": "standard",
                    "search_tools": ["websearch", "github", "codegraph"],
                },
                pre_research_path=str(pre),
            )
        item_ids = {item["id"] for item in plan["items"]}
        assigned = {task["item_id"] for task in plan["tasks"]}
        self.assertEqual(assigned, item_ids)
        self.assertTrue(all(
            any(task["item_id"] == item_id and task["type"] == "web" for task in plan["tasks"])
            for item_id in item_ids
        ))
        self.assertLessEqual(len(plan["tasks"]), plan["config"]["budgets"]["max_tasks"])
        plan_module.validate_plan(plan)


class DiscoveryValidationTest(RedesignFixture):
    def test_blank_or_duplicate_discovery_records_cannot_complete(self):
        for mode in ("blank", "duplicate"):
            with self.subTest(mode=mode):
                self.workspace = self.project / mode
                started = self.run_cli(
                    "run-all", "--query", "Compare monolith and event sourcing",
                    "--workspace", str(self.workspace), "--discover",
                )
                instruction = action_from(started.stdout)
                if mode == "blank":
                    candidates = [{}, {}, {}, {}, {}]
                    sources = ["", " ", "  "]
                else:
                    candidates = [{"name": "Same"}, {"name": "same"}]
                    sources = ["https://example.com", "https://example.com"]
                evidence = {
                    "task_id": "pre-1",
                    "candidates": candidates,
                    "sources": sources,
                    "summary": "No usable discovery evidence",
                    "usage": {"search_calls": 1, "fetch_calls": 0, "elapsed_seconds": 1},
                }
                output = Path(instruction["output_path"])
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_text(json.dumps(evidence), encoding="utf-8")
                layout = ResearchLayout.resolve(self.workspace, self.project)
                before = layout.loop_state_path(pre=True).read_bytes()
                result = self.run_cli(
                    "scan-complete", "pre-1", "--workspace", str(self.workspace),
                    "--dispatch-id", instruction["dispatch_id"], expected=None,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(layout.loop_state_path(pre=True).read_bytes(), before)


class DuplicateEvidenceTest(RedesignFixture):
    def test_duplicate_task_objects_fail_before_gap_or_synthesis(self):
        envelope = self.start("--mode", "quick")
        task = tasks_of(envelope)[0]
        layout = ResearchLayout.resolve(self.workspace, self.project)
        plan = json.loads(layout.plan_path.read_text(encoding="utf-8"))
        evidence = usable_finding(task, plan)
        for index, name in enumerate(("task-1.json", "copy-a.json", "copy-b.json")):
            duplicate = json.loads(json.dumps(evidence))
            duplicate["findings"][0]["source"] = f"https://example.com/source-{index}"
            path = layout.findings_dir / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(duplicate), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "duplicate|Duplicate"):
            audit.run_audit(layout.plan_path, layout.findings_dir)
        with self.assertRaisesRegex(ValueError, "duplicate|Duplicate"):
            gap_analysis.analyze(layout.plan_path, layout.findings_dir)


class EvidenceSemanticsTest(RedesignFixture):
    def test_uncertain_entries_are_not_usable_and_false_is_real_evidence(self):
        envelope = self.start("--mode", "quick")
        task = tasks_of(envelope)[0]
        layout = ResearchLayout.resolve(self.workspace, self.project)
        plan = json.loads(layout.plan_path.read_text(encoding="utf-8"))
        uncertain = usable_finding(task, plan)
        uncertain["findings"][0]["uncertain"] = True
        result = findings_validator.validate_findings(uncertain, plan, task_id="task-1")
        self.assertFalse(result["valid"], result)

        boolean = usable_finding(task, plan)
        boolean["findings"][0]["field_data"] = {"field-1": False}
        result = findings_validator.validate_findings(boolean, plan, task_id="task-1")
        self.assertTrue(result["valid"], result["errors"])
        self.assertEqual(result["coverage"]["field-1"], "covered")

    def test_non_finite_and_fractional_usage_fails_closed(self):
        envelope = self.start("--mode", "quick")
        task = tasks_of(envelope)[0]
        layout = ResearchLayout.resolve(self.workspace, self.project)
        plan = json.loads(layout.plan_path.read_text(encoding="utf-8"))
        for key, value in (("search_calls", math.nan), ("fetch_calls", 1.5), ("elapsed_seconds", math.nan)):
            with self.subTest(key=key, value=value):
                evidence = usable_finding(task, plan)
                evidence["usage"][key] = value
                result = findings_validator.validate_findings(evidence, plan, task_id="task-1")
                self.assertFalse(result["valid"], result)


class PackageGateTest(AuditAndSynthesisFixture):
    def test_new_layout_package_requires_a_passing_final_audit(self):
        self.run_cli("plan", "--query", "Package gate", "--workspace", str(self.workspace))
        result = self.run_cli("package", "--workspace", str(self.workspace), expected=None)
        self.assertNotEqual(result.returncode, 0)

        layout, _, _ = self.prepare_completed_run()
        rc, _, stdout, stderr = self.invoke(layout, mutate_report=True)
        self.assertNotEqual(rc, 0, stdout + stderr)
        result = self.run_cli("package", "--workspace", str(self.workspace), expected=None)
        self.assertNotEqual(result.returncode, 0)


class StalePackageTest(AuditAndSynthesisFixture):
    def test_package_rejects_a_stale_passing_audit_after_report_mutation(self):
        layout, _, _ = self.prepare_completed_run()
        rc, _, stdout, stderr = self.invoke(layout)
        self.assertEqual(rc, 0, stdout + stderr)
        report = layout.report_path.read_text(encoding="utf-8")
        layout.report_path.write_text(
            report.replace("A source-backed value [S1]", "A source-backed value", 1),
            encoding="utf-8",
        )
        fresh = audit.validate_final_report(
            layout.report_path, layout.report_manifest_path,
            layout.orchestration_state_path,
        )
        self.assertFalse(fresh["valid"])
        result = self.run_cli("package", "--workspace", str(self.workspace), expected=None)
        self.assertNotEqual(result.returncode, 0)


class CrossRoundDiscoveryTest(RedesignFixture):
    def test_duplicate_candidates_across_rounds_do_not_satisfy_minimum_coverage(self):
        started = self.run_cli(
            "run-all", "--query", "Compare monolith and event sourcing",
            "--workspace", str(self.workspace), "--discover",
        )
        instruction = action_from(started.stdout)
        candidates = [{"name": f"Shared {index}"} for index in range(3)]

        def complete(instruction, sources):
            output = Path(instruction["output_path"])
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(json.dumps({
                "task_id": instruction["task"]["task_id"],
                "candidates": candidates,
                "sources": sources,
                "summary": "Repeated landscape entries",
                "usage": {"search_calls": 1, "fetch_calls": 1, "elapsed_seconds": 1},
            }), encoding="utf-8")
            self.run_cli(
                "scan-complete", instruction["task"]["task_id"],
                "--workspace", str(self.workspace),
                "--dispatch-id", instruction["dispatch_id"],
            )

        complete(instruction, ["https://one.example", "https://two.example"])
        second, _ = self.resume()
        self.assertEqual(second["task"]["task_id"], "pre-2")
        complete(second, ["https://two.example", "https://three.example"])
        third, _ = self.resume()
        self.assertEqual(third["action"], "pre_research_search", third)
        self.assertEqual(third["task"]["task_id"], "pre-3")


class QuickModeTest(RedesignFixture):
    def test_auto_recognizes_fact_check_and_general_simple_requests(self):
        self.assertEqual(orchestrate.resolve_research_mode("Please fact-check this"), "quick")
        self.assertEqual(orchestrate.resolve_research_mode("simple request"), "quick")

    def test_explicit_quick_discovery_uses_the_discovery_budget(self):
        result = self.run_cli(
            "run-all", "--query", "Compare monolith and event sourcing",
            "--workspace", str(self.workspace), "--mode", "quick", "--discover",
        )
        instruction = action_from(result.stdout)
        self.assertEqual(instruction["action"], "pre_research_search")
        self.assertEqual(instruction["mode"], "quick")


class RepositoryCitationTest(unittest.TestCase):
    def test_repo_only_entries_keep_the_repository_as_statement_source(self):
        plan = {
            "items": [{"id": "item-1", "name": "Repository"}],
            "fields": [{"id": "field-1", "name": "Overview"}],
            "config": {},
        }
        findings = [{
            "task_id": "task-1", "item_id": "item-1", "type": "github",
            "findings": [{"repo": "org/repository", "field_data": {"field-1": "Evidence"}}],
        }]
        _, mapping = synthesize.build_citation_index(findings)
        enriched = synthesize.build_enriched_items(plan, findings, mapping)
        cell = enriched[0]["fields"]["field-1"]
        self.assertEqual(cell["sources"], ["org/repository"])
        raw = synthesize.build_item_field_data(plan, findings, mapping)
        self.assertEqual(raw["item-1"]["field-1"]["statements"][0]["source"], "org/repository")


if __name__ == "__main__":
    unittest.main()
