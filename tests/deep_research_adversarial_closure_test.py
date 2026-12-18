from __future__ import annotations

import copy
import json
import sys
import unittest
from contextlib import chdir
from pathlib import Path
from unittest.mock import patch

from tests.deep_research_audit_integrity_test import AuditIntegrityFixture
from tests.deep_research_redesign_test import RedesignFixture, action_from, usable_finding

import audit
import gap_analysis
import orchestrate
import package as package_module
import plan as plan_module
import synthesize
from layout import ResearchLayout


class SynthesisPreservationTest(AuditIntegrityFixture):
    def test_rejected_synthesis_preserves_previous_report_and_manifest(self):
        layout, _, task = self.completed_report()
        previous_report = b"manually polished report\n"
        previous_manifest = b'{"previous": true}\n'
        layout.report_path.write_bytes(previous_report)
        layout.report_manifest_path.write_bytes(previous_manifest)
        self.run_cli("audit", "--workspace", str(self.workspace))
        original = synthesize.generate_report

        def mutate_after_render(*args, **kwargs):
            report = original(*args, **kwargs)
            evidence = json.loads(Path(task["output_path"]).read_text(encoding="utf-8"))
            evidence["findings"][0]["field_data"]["field-1"] = "concurrent replacement"
            Path(task["output_path"]).write_text(json.dumps(evidence), encoding="utf-8")
            return report

        argv = [
            str(synthesize.Path(synthesize.__file__)),
            "--plan", str(layout.plan_path),
            "--findings-dir", str(layout.findings_dir),
            "--output", str(layout.report_path),
        ]
        with chdir(self.project):
            with patch.object(synthesize, "generate_report", side_effect=mutate_after_render):
                with patch.object(sys, "argv", argv):
                    with self.assertRaisesRegex(ValueError, "audit|fingerprint|stale|changed"):
                        synthesize.main()
        self.assertEqual(layout.report_path.read_bytes(), previous_report)
        self.assertEqual(layout.report_manifest_path.read_bytes(), previous_manifest)
        self.assertEqual(list(layout.workspace.glob("*.tmp")), [])

    def test_packaging_rejects_a_report_changed_during_fresh_validation(self):
        layout, _, _ = self.completed_report()
        previous_package = layout.package_path.read_bytes()
        previous_readme = layout.readme_path.read_bytes()
        original = audit.validate_final_report

        def mutate_before_validation(*args, **kwargs):
            with layout.report_path.open("a", encoding="utf-8") as stream:
                stream.write("\nVisible prose added during packaging.\n")
            return original(*args, **kwargs)

        with chdir(self.project):
            with patch.object(audit, "validate_final_report", side_effect=mutate_before_validation):
                with self.assertRaisesRegex(package_module.PackageInputError, "stale|changed"):
                    package_module.generate_package(layout.workspace)
        self.assertEqual(layout.package_path.read_bytes(), previous_package)
        self.assertEqual(layout.readme_path.read_bytes(), previous_readme)


class CompleteNarrativeSetTest(AuditIntegrityFixture):
    def test_statement_order_and_complete_item_field_sets_are_enforced(self):
        for mutation in ("reorder", "extra-field", "extra-item"):
            with self.subTest(mutation=mutation):
                self.workspace = self.project / mutation
                layout = self.prepare_two_statements()
                report = layout.report_path.read_text(encoding="utf-8")
                if mutation == "reorder":
                    report = report.replace(
                        "First statement [S1]\n\nSecond statement [S2]",
                        "Second statement [S2]\n\nFirst statement [S1]",
                        1,
                    )
                elif mutation == "extra-field":
                    report = report.replace(
                        "#### Key Technologies/Projects",
                        "#### Unregistered\n\nBorrowed [S1]\n\n#### Key Technologies/Projects",
                        1,
                    )
                else:
                    report = report.replace(
                        "## Cross-Cutting Insights",
                        "### 2. Unregistered\n\n#### Overview\n\nBorrowed [S1]\n\n"
                        "## Cross-Cutting Insights",
                        1,
                    )
                layout.report_path.write_text(report, encoding="utf-8")
                self.assertFalse(self.final_result(layout)["valid"])


class TasklessEvidenceTest(RedesignFixture):
    def make_taskless_plan(self):
        plan = plan_module.default_plan("Taskless evidence", config_overrides={"mode": "quick"})
        plan["tasks"] = []
        layout = ResearchLayout.resolve(self.workspace, self.project)
        layout.plan_path.parent.mkdir(parents=True, exist_ok=True)
        layout.plan_path.write_text(json.dumps(plan), encoding="utf-8")
        layout.findings_dir.mkdir(parents=True, exist_ok=True)
        return layout, plan

    def evidence(self, task_id: str):
        return {
            "type": "web", "task_id": task_id, "item_id": "item-1",
            "field_ids": ["field-1"],
            "findings": [{
                "source": f"https://{task_id.strip() or 'blank'}.example",
                "field_data": {"field-1": "Evidence"},
            }],
            "usage": {"search_calls": 1, "fetch_calls": 1, "elapsed_seconds": 1},
        }

    def test_explicit_taskless_plans_reject_unregistered_evidence(self):
        layout, _ = self.make_taskless_plan()
        (layout.findings_dir / "task-x.json").write_text(
            json.dumps(self.evidence("task-x")), encoding="utf-8"
        )
        result = audit.run_audit(layout.plan_path, layout.findings_dir)
        self.assertFalse(result["valid"])
        self.assertGreater(result["checks"]["schema"]["count"], 0)
        with self.assertRaisesRegex(ValueError, "unknown plan task|taskless"):
            gap_analysis.analyze(layout.plan_path, layout.findings_dir)

    def test_blank_task_ids_and_duplicates_fail_at_the_evidence_loader(self):
        layout, _ = self.make_taskless_plan()
        for index in range(2):
            evidence = self.evidence(" ")
            evidence["findings"][0]["source"] = f"https://blank-{index}.example"
            (layout.findings_dir / f"blank-{index}.json").write_text(
                json.dumps(evidence), encoding="utf-8"
            )
        with self.assertRaisesRegex(ValueError, "task_id.*nonblank|nonblank.*task_id"):
            audit.run_audit(layout.plan_path, layout.findings_dir)
        with self.assertRaisesRegex(ValueError, "task_id.*nonblank|nonblank.*task_id"):
            gap_analysis.analyze(layout.plan_path, layout.findings_dir)


class GapTaskCapTest(RedesignFixture):
    def test_gap_scheduling_enforces_max_tasks_without_plan_or_queue_mutation(self):
        plan = plan_module.default_plan("Gap cap", config_overrides={"mode": "standard"})
        layout = ResearchLayout.resolve(self.workspace, self.project)
        layout.plan_path.parent.mkdir(parents=True, exist_ok=True)
        layout.plan_path.write_text(json.dumps(plan), encoding="utf-8")
        orchestrate.init_loop_engine(plan["tasks"], layout)
        new_tasks = [
            {
                "id": f"task-r1-{index}", "type": "web", "item_id": "item-1",
                "field_ids": ["field-1"], "focus": f"Supplement {index}",
                "status": "pending", "iteration": 1,
            }
            for index in range(2, 8)
        ]
        plan_before = layout.plan_path.read_bytes()
        queue_before = layout.loop_state_path().read_bytes()
        with self.assertRaisesRegex(orchestrate.LayoutError, "max_tasks"):
            orchestrate.schedule_gap_round(new_tasks, 1, layout)
        self.assertEqual(layout.plan_path.read_bytes(), plan_before)
        self.assertEqual(layout.loop_state_path().read_bytes(), queue_before)


class DiscoveryEvidenceTest(RedesignFixture):
    def test_source_free_candidates_cannot_complete_discovery(self):
        started = self.run_cli(
            "run-all", "--query", "Compare monolith and event sourcing",
            "--workspace", str(self.workspace), "--mode", "quick", "--discover",
        )
        instruction = action_from(started.stdout)
        output = Path(instruction["output_path"])
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps({
            "task_id": "pre-1",
            "candidates": [{"name": "Unverified"}],
            "sources": [],
            "summary": "No source supports this candidate",
            "outcome": {"status": "completed"},
            "usage": {"search_calls": 1, "fetch_calls": 0, "elapsed_seconds": 1},
        }), encoding="utf-8")
        layout = ResearchLayout.resolve(self.workspace, self.project)
        before = layout.loop_state_path(pre=True).read_bytes()
        result = self.run_cli(
            "scan-complete", "pre-1", "--workspace", str(self.workspace),
            "--dispatch-id", instruction["dispatch_id"], expected=None,
        )
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(layout.loop_state_path(pre=True).read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
