from __future__ import annotations

import copy
import json
import subprocess
import sys
import unittest
from contextlib import chdir
from pathlib import Path
from unittest.mock import patch

from tests.deep_research_redesign_test import (
    AuditAndSynthesisFixture,
    SCRIPTS,
    usable_finding,
)

import audit
import synthesize


class AuditIntegrityFixture(AuditAndSynthesisFixture):
    def direct_synthesis(self, layout, *, expected: int | None = 0):
        args = (
            "--plan", str(layout.plan_path),
            "--findings-dir", str(layout.findings_dir),
            "--output", str(layout.report_path),
        )
        result = subprocess.run(
            [sys.executable, str(SCRIPTS / "synthesize.py"), *args],
            cwd=self.project,
            capture_output=True,
            encoding="utf-8",
            check=False,
        )
        if expected is not None:
            self.assertEqual(result.returncode, expected, result.stdout + result.stderr)
        return result

    def completed_report(self):
        layout, plan, task = self.prepare_completed_run()
        rc, _, stdout, stderr = self.invoke(layout)
        self.assertEqual(rc, 0, stdout + stderr)
        return layout, plan, task

    def final_result(self, layout):
        return audit.validate_final_report(
            layout.report_path,
            layout.report_manifest_path,
            layout.orchestration_state_path,
        )

    def prepare_two_statements(self, *, repeated_names=False):
        layout, plan, task = self.prepare_completed_run()
        if repeated_names:
            for field in plan["fields"]:
                field["name"] = "Repeated field"
            layout.plan_path.write_text(json.dumps(plan), encoding="utf-8")
        evidence = usable_finding(task, plan)
        first = evidence["findings"][0]
        first["source"] = "https://one.example"
        first["field_data"] = {"field-1": "First statement"}
        second = copy.deepcopy(first)
        second["source"] = "https://two.example"
        second["field_data"] = {"field-1": "Second statement"}
        evidence["findings"] = [first, second]
        Path(task["output_path"]).write_text(json.dumps(evidence), encoding="utf-8")
        rc, _, stdout, stderr = self.invoke(layout)
        self.assertEqual(rc, 0, stdout + stderr)
        return layout


class FreshEvidenceAuditTest(AuditIntegrityFixture):
    def test_direct_new_layout_synthesis_requires_a_fresh_exact_audit(self):
        layout, _, _ = self.prepare_completed_run()
        missing = self.direct_synthesis(layout, expected=None)
        self.assertNotEqual(missing.returncode, 0, missing.stdout + missing.stderr)

        self.run_cli("audit", "--workspace", str(self.workspace))
        self.direct_synthesis(layout)
        manifest = json.loads(layout.report_manifest_path.read_text(encoding="utf-8"))
        evidence_audit = json.loads(layout.audit_path.read_text(encoding="utf-8"))
        self.assertEqual(manifest["evidence_fingerprint"], evidence_audit["fingerprint"])
        self.assertEqual(manifest["evidence_fingerprint"]["run_id"], layout.run_id)

        plan = json.loads(layout.plan_path.read_text(encoding="utf-8"))
        plan["context"] = "post-audit plan mutation"
        layout.plan_path.write_text(json.dumps(plan), encoding="utf-8")
        stale = self.direct_synthesis(layout, expected=None)
        self.assertNotEqual(stale.returncode, 0, stale.stdout + stale.stderr)

    def test_generate_report_api_also_requires_a_fresh_audit(self):
        layout, plan, _ = self.prepare_completed_run()
        findings = synthesize.load_findings(layout.findings_dir)
        with chdir(self.project):
            with self.assertRaisesRegex(ValueError, "audit|fingerprint|stale"):
                synthesize.generate_report(plan, findings, layout.report_path)
        self.run_cli("audit", "--workspace", str(self.workspace))
        with chdir(self.project):
            synthesize.generate_report(plan, findings, layout.report_path)
        self.assertTrue(layout.report_manifest_path.is_file())

    def test_final_validation_and_package_recheck_plan_and_findings_hashes(self):
        for mutation in ("plan", "findings", "run-id"):
            with self.subTest(mutation=mutation):
                self.workspace = self.project / mutation
                layout, plan, task = self.completed_report()
                if mutation == "plan":
                    changed = copy.deepcopy(plan)
                    changed["objectives"] = ["changed after the report"]
                    layout.plan_path.write_text(json.dumps(changed), encoding="utf-8")
                elif mutation == "findings":
                    evidence = json.loads(Path(task["output_path"]).read_text(encoding="utf-8"))
                    evidence["findings"][0]["summary"] = "changed after the report"
                    Path(task["output_path"]).write_text(json.dumps(evidence), encoding="utf-8")
                else:
                    evidence_audit = json.loads(layout.audit_path.read_text(encoding="utf-8"))
                    evidence_audit["run_id"] = "another-run"
                    if "fingerprint" in evidence_audit:
                        evidence_audit["fingerprint"]["run_id"] = "another-run"
                    layout.audit_path.write_text(json.dumps(evidence_audit), encoding="utf-8")

                final = self.run_cli(
                    "audit", "--final", "--workspace", str(self.workspace), expected=None
                )
                self.assertNotEqual(final.returncode, 0, final.stdout + final.stderr)
                package = self.run_cli("package", "--workspace", str(self.workspace), expected=None)
                self.assertNotEqual(package.returncode, 0, package.stdout + package.stderr)

    def test_a_mutation_during_synthesis_invalidates_the_commit(self):
        layout, _, task = self.prepare_completed_run()
        self.run_cli("audit", "--workspace", str(self.workspace))
        original = synthesize.generate_report

        def mutate_while_rendering(*args, **kwargs):
            report = original(*args, **kwargs)
            evidence = json.loads(Path(task["output_path"]).read_text(encoding="utf-8"))
            evidence["findings"][0]["field_data"]["field-1"] = "concurrent replacement"
            Path(task["output_path"]).write_text(json.dumps(evidence), encoding="utf-8")
            return report

        argv = [
            str(SCRIPTS / "synthesize.py"),
            "--plan", str(layout.plan_path),
            "--findings-dir", str(layout.findings_dir),
            "--output", str(layout.report_path),
        ]
        with patch.object(synthesize, "generate_report", side_effect=mutate_while_rendering):
            with patch.object(sys, "argv", argv):
                with self.assertRaisesRegex(ValueError, "audit|fingerprint|stale|changed"):
                    synthesize.main()


class VisibleCitationTest(AuditIntegrityFixture):
    def test_hidden_comments_supply_neither_citations_nor_definitions(self):
        for hidden in ("inline", "definitions", "required-section"):
            with self.subTest(hidden=hidden):
                self.workspace = self.project / hidden
                layout, _, _ = self.completed_report()
                report = layout.report_path.read_text(encoding="utf-8")
                if hidden == "inline":
                    report = report.replace(
                        "A source-backed value [S1]",
                        "A source-backed value <!-- [S1] -->",
                        1,
                    )
                elif hidden == "definitions":
                    report = report.replace(
                        "- [S1] https://example.com/task-1",
                        "<!-- - [S1] https://example.com/task-1 -->",
                    )
                else:
                    report = report.replace(
                        "## Executive Summary", "<!-- ## Executive Summary -->", 1
                    )
                layout.report_path.write_text(report, encoding="utf-8")
                self.assertFalse(self.final_result(layout)["valid"])

    def test_an_unregistered_id_in_a_hidden_comment_is_not_visible_markdown(self):
        layout, _, _ = self.completed_report()
        report = layout.report_path.read_text(encoding="utf-8")
        layout.report_path.write_text(report + "\n<!-- [S999] -->\n", encoding="utf-8")
        self.assertTrue(self.final_result(layout)["valid"])

    def test_unregistered_ids_are_rejected_throughout_the_visible_report(self):
        for mutation in ("source-prose", "append-definition", "relocated-definition"):
            with self.subTest(mutation=mutation):
                self.workspace = self.project / mutation
                layout, _, _ = self.completed_report()
                report = layout.report_path.read_text(encoding="utf-8")
                if mutation == "source-prose":
                    report += "\nVisible source notes also mention [S999].\n"
                elif mutation == "append-definition":
                    report += "\n- [S999] https://unregistered.example\n"
                else:
                    definition = "- [S1] https://example.com/task-1"
                    report = report.replace(definition, "")
                    report = report.replace("## Executive Summary", f"## Executive Summary\n\n{definition}", 1)
                layout.report_path.write_text(report, encoding="utf-8")
                result = self.final_result(layout)
                self.assertFalse(result["valid"])
                self.assertIn("S999" if mutation != "relocated-definition" else "S1", json.dumps(result))


class StatementCitationTest(AuditIntegrityFixture):
    def test_statement_citation_sets_survive_swaps_and_borrowed_ids(self):
        for mutation in ("swap", "borrow"):
            with self.subTest(mutation=mutation):
                self.workspace = self.project / mutation
                layout = self.prepare_two_statements()
                report = layout.report_path.read_text(encoding="utf-8")
                if mutation == "swap":
                    report = report.replace("First statement [S1]", "First statement [S2]", 1)
                    report = report.replace("Second statement [S2]", "Second statement [S1]", 1)
                else:
                    report = report.replace(
                        "First statement [S1]", "First statement [S1] [S2]", 1
                    )
                layout.report_path.write_text(report, encoding="utf-8")
                self.assertFalse(self.final_result(layout)["valid"])

    def test_manifest_binds_stable_item_field_and_statement_identity(self):
        layout = self.prepare_two_statements(repeated_names=True)
        manifest = json.loads(layout.report_manifest_path.read_text(encoding="utf-8"))
        self.assertTrue(manifest["field_citations"])
        self.assertTrue(all("item_id" in row and "field_id" in row for row in manifest["field_citations"]))
        field = next(
            row for row in manifest["field_citations"] if row["field_id"] == "field-1"
        )
        self.assertEqual(field["item_id"], "item-1")
        self.assertIn("statement_citations", manifest)
        statements = [
            row for row in manifest["statement_citations"]
            if row["item_id"] == "item-1" and row["field_id"] == "field-1"
        ]
        self.assertEqual(len(statements), 2)
        self.assertEqual({tuple(row["citation_ids"]) for row in statements}, {("S1",), ("S2",)})
        self.assertEqual(len({row["statement_id"] for row in statements}), 2)

        report = layout.report_path.read_text(encoding="utf-8")
        report = report.replace("First statement [S1]", "First statement [S2]", 1)
        report = report.replace("Second statement [S2]", "Second statement [S1]", 1)
        layout.report_path.write_text(report, encoding="utf-8")
        self.assertFalse(self.final_result(layout)["valid"])

    def test_citation_maps_cannot_be_deleted_or_emptied(self):
        layout = self.prepare_two_statements()
        manifest = json.loads(layout.report_manifest_path.read_text(encoding="utf-8"))
        manifest["field_citations"] = []
        manifest["statement_citations"] = []
        layout.report_manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        result = self.final_result(layout)
        self.assertFalse(result["valid"])
        self.assertIn("citation map", json.dumps(result).lower())

    def test_unhashable_manifest_ids_fail_as_audit_issues_not_type_errors(self):
        for target in ("field-citation", "statement-item", "statement-citation"):
            with self.subTest(target=target):
                self.workspace = self.project / target
                layout = self.prepare_two_statements()
                manifest = json.loads(layout.report_manifest_path.read_text(encoding="utf-8"))
                if target == "field-citation":
                    manifest["field_citations"][0]["citation_ids"] = [["S1"]]
                elif target == "statement-item":
                    manifest["statement_citations"][0]["item_id"] = ["item-1"]
                else:
                    manifest["statement_citations"][0]["citation_ids"] = [["S1"]]
                layout.report_manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
                result = self.final_result(layout)
                self.assertFalse(result["valid"])

    def test_uncertain_sources_are_not_registered_or_given_coverage_credit(self):
        layout, plan, task = self.prepare_completed_run()
        evidence = usable_finding(task, plan)
        uncertain = copy.deepcopy(evidence["findings"][0])
        uncertain["source"] = "https://uncertain.example"
        uncertain["uncertain"] = True
        uncertain["field_data"] = {"field-1": "Unverified statement"}
        evidence["findings"].append(uncertain)
        Path(task["output_path"]).write_text(json.dumps(evidence), encoding="utf-8")
        rc, _, stdout, stderr = self.invoke(layout)
        self.assertEqual(rc, 0, stdout + stderr)
        manifest = json.loads(layout.report_manifest_path.read_text(encoding="utf-8"))
        self.assertEqual(manifest["citation_ids"], ["S1"])
        self.assertNotIn("uncertain.example", layout.report_path.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
