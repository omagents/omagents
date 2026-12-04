from __future__ import annotations

import argparse
import errno
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import chdir, redirect_stdout
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "packages" / "core" / "skills" / "deep-research" / "scripts"
sys.path.insert(0, str(SCRIPTS))

import deep_research  # noqa: E402
import orchestrate  # noqa: E402
import pre_research  # noqa: E402
from layout import LayoutError, ResearchLayout  # noqa: E402
from provenance import load_events, log_event  # noqa: E402


class ResearchLayoutTest(unittest.TestCase):
    def test_new_workspace_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            layout = ResearchLayout.resolve("AI Research 2026", project)

            self.assertFalse(layout.legacy)
            self.assertRegex(layout.run_id, r"^ai-research-2026-[0-9a-f]{8}$")
            expected_run = (
                project / ".omagents" / "deep-research" / layout.run_id
            )
            self.assertEqual(layout.run_dir, expected_run)
            self.assertEqual(layout.storage_dir, expected_run)
            self.assertEqual(layout.plan_path, expected_run / "plan.json")
            self.assertEqual(
                layout.pre_research_path, expected_run / "pre_research.json"
            )
            self.assertEqual(
                layout.curated_pre_research_path,
                expected_run / "pre_research_curated.json",
            )
            self.assertEqual(
                layout.pre_research_state_path,
                expected_run / "state" / "pre_research_state.json",
            )
            self.assertEqual(
                layout.orchestration_state_path,
                expected_run / "state" / "orchestration_state.json",
            )
            self.assertEqual(
                layout.pre_findings_dir, expected_run / "pre_findings"
            )
            self.assertEqual(layout.findings_dir, expected_run / "findings")
            self.assertEqual(layout.artifacts_dir, expected_run / "artifacts")
            self.assertEqual(
                layout.merged_path,
                expected_run / "artifacts" / "findings_merged.json",
            )
            self.assertEqual(
                layout.gap_path, expected_run / "artifacts" / "gap_report.json"
            )
            self.assertEqual(
                layout.audit_path,
                expected_run / "artifacts" / "audit_report.json",
            )
            self.assertEqual(
                layout.raw_report_path,
                expected_run / "artifacts" / "report_raw.md",
            )
            self.assertEqual(
                layout.package_path,
                expected_run / "artifacts" / "package.json",
            )
            self.assertEqual(
                layout.provenance_path,
                expected_run / "logs" / "provenance.jsonl",
            )

            workspace = project / "AI Research 2026"
            self.assertEqual(layout.workspace, workspace)
            self.assertEqual(layout.report_path, workspace / "report.md")
            self.assertEqual(layout.summary_path, workspace / "summary.md")
            self.assertEqual(layout.readme_path, workspace / "README.md")
            self.assertEqual(
                layout.loop_skill(), f"deep-research-{layout.run_id}"
            )
            self.assertEqual(
                layout.loop_skill(pre=True),
                f"deep-research-pre-{layout.run_id}",
            )
            self.assertEqual(
                layout.display_path(layout.plan_path),
                (Path(".omagents") / "deep-research" / layout.run_id / "plan.json").as_posix(),
            )

    def test_same_slug_in_different_directories_gets_distinct_run_ids(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            first = ResearchLayout.resolve("one/topic", project)
            repeated = ResearchLayout.resolve("one/topic", project)
            second = ResearchLayout.resolve("two/topic", project)

            self.assertEqual(first.run_id, repeated.run_id)
            self.assertNotEqual(first.run_id, second.run_id)
            self.assertTrue(first.run_id.startswith("topic-"))
            self.assertTrue(second.run_id.startswith("topic-"))

    def test_absolute_workspace_recovers_exact_run_from_nested_cwd(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            first = ResearchLayout.resolve(project / "one" / "topic", project)
            second = ResearchLayout.resolve(project / "two" / "topic", project)
            for layout, query in ((first, "first"), (second, "second")):
                layout.run_dir.mkdir(parents=True)
                (layout.run_dir / "plan.json").write_text(
                    json.dumps({"query": query}), encoding="utf-8"
                )

            first_state = first.orchestration_state_path
            first_state.parent.mkdir(parents=True)
            first_state.write_text(
                json.dumps({"phase": "dispatch", "workspace": str(first.workspace)}),
                encoding="utf-8",
            )
            decoy = project / ".omagents" / "deep-research" / "topic-decoy"
            decoy.mkdir()
            (decoy / "plan.json").write_text(
                json.dumps({"query": "decoy"}), encoding="utf-8"
            )
            nested = project / "caller" / "nested"
            nested.mkdir(parents=True)

            with chdir(nested):
                recovered = ResearchLayout.resolve(first.workspace)

            self.assertEqual(recovered.project_root, project)
            self.assertEqual(recovered.run_id, first.run_id)
            self.assertEqual(recovered.run_dir, first.run_dir)
            self.assertNotEqual(recovered.run_id, second.run_id)
            self.assertEqual(
                json.loads(recovered.plan_path.read_text(encoding="utf-8"))["query"],
                "first",
            )

    def test_checkpoint_without_workspace_identity_recovers_ancestor(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            original = ResearchLayout.resolve(project / "topic", project)
            original.orchestration_state_path.parent.mkdir(parents=True)
            original.orchestration_state_path.write_text(
                json.dumps({"phase": "dispatch"}), encoding="utf-8"
            )
            nested = project / "one" / "two"
            nested.mkdir(parents=True)

            with chdir(nested):
                recovered = ResearchLayout.resolve(original.workspace)

            self.assertEqual(recovered.project_root, project)
            self.assertEqual(recovered.run_dir, original.run_dir)
            self.assertFalse(recovered.legacy)

    def test_pre_research_checkpoint_without_phase_recovers_ancestor(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            original = ResearchLayout.resolve(project / "topic", project)
            original.pre_research_state_path.parent.mkdir(parents=True)
            original.pre_research_state_path.write_text(
                json.dumps(
                    {
                        "query": "Existing pre-research",
                        "max_pre_loops": 2,
                        "workspace": str(original.workspace),
                    }
                ),
                encoding="utf-8",
            )
            nested = project / "one" / "two"
            nested.mkdir(parents=True)

            with chdir(nested):
                recovered = ResearchLayout.resolve(original.workspace)

            self.assertEqual(recovered.project_root, project)
            self.assertEqual(recovered.run_dir, original.run_dir)
            self.assertFalse(recovered.legacy)

    def test_invalid_or_mismatched_ancestor_markers_are_not_recovered(self):
        cases = (
            ("plan.json", "{not-json"),
            ("plan.json", "[]"),
            ("state/orchestration_state.json", json.dumps({})),
            ("state/orchestration_state.json", json.dumps({"phase": ""})),
            ("state/pre_research_state.json", json.dumps({"phase": ""})),
            ("state/pre_research_state.json", json.dumps({"phase": 7})),
            (
                "state/pre_research_state.json",
                json.dumps({"phase": "pre_research", "workspace": "elsewhere"}),
            ),
            (
                "state/orchestration_state.json",
                json.dumps({"phase": "dispatch", "workspace": 42}),
            ),
            (
                "state/orchestration_state.json",
                json.dumps({"phase": "dispatch", "workspace": "elsewhere"}),
            ),
        )
        for marker_name, contents in cases:
            with self.subTest(marker=marker_name, contents=contents):
                with tempfile.TemporaryDirectory() as tmp:
                    project = Path(tmp).resolve()
                    workspace = project / "public" / "topic"
                    original = ResearchLayout.resolve(workspace, project)
                    marker = original.run_dir / marker_name
                    marker.parent.mkdir(parents=True)
                    marker.write_text(contents, encoding="utf-8")
                    nested = project / "caller" / "nested"
                    nested.mkdir(parents=True)

                    with chdir(nested):
                        resolved = ResearchLayout.resolve(workspace)

                    self.assertEqual(resolved.project_root, nested)
                    self.assertNotEqual(resolved.run_id, original.run_id)
                    self.assertEqual(
                        resolved.run_dir,
                        nested / ".omagents" / "deep-research" / resolved.run_id,
                    )

    def test_valid_plan_does_not_hide_invalid_or_mismatched_checkpoints(self):
        cases = (
            ("state/orchestration_state.json", "{not-json"),
            (
                "state/orchestration_state.json",
                json.dumps({"phase": "planning", "workspace": "elsewhere"}),
            ),
            ("state/pre_research_state.json", "{not-json"),
            (
                "state/pre_research_state.json",
                json.dumps({"query": "Legacy phase-less", "workspace": "elsewhere"}),
            ),
        )
        for marker_name, contents in cases:
            with self.subTest(marker=marker_name, contents=contents):
                with tempfile.TemporaryDirectory() as tmp:
                    project = Path(tmp).resolve()
                    workspace = project / "public" / "topic"
                    original = ResearchLayout.resolve(workspace, project)
                    original.run_dir.mkdir(parents=True)
                    plan_path = original.run_dir / "plan.json"
                    plan_path.write_text('{"query":"protected"}\n', encoding="utf-8")
                    marker = original.run_dir / marker_name
                    marker.parent.mkdir(parents=True, exist_ok=True)
                    marker.write_text(contents, encoding="utf-8")
                    plan_bytes = plan_path.read_bytes()
                    nested = project / "caller" / "nested"
                    nested.mkdir(parents=True)

                    with chdir(nested):
                        with self.assertRaisesRegex(
                            LayoutError, "invalid|conflicting|checkpoint"
                        ):
                            ResearchLayout.resolve(workspace)

                    self.assertEqual(plan_path.read_bytes(), plan_bytes)
                    self.assertEqual(marker.read_text(encoding="utf-8"), contents)

    def test_directory_checkpoint_conflicts_with_valid_plan(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            workspace = project / "public" / "topic"
            original = ResearchLayout.resolve(workspace, project)
            original.run_dir.mkdir(parents=True)
            plan_path = original.run_dir / "plan.json"
            plan_path.write_text('{"query":"protected"}\n', encoding="utf-8")
            original.orchestration_state_path.mkdir(parents=True)
            plan_bytes = plan_path.read_bytes()
            nested = project / "caller" / "nested"
            nested.mkdir(parents=True)

            with chdir(nested):
                with self.assertRaisesRegex(LayoutError, "invalid|conflicting"):
                    ResearchLayout.resolve(workspace)

            self.assertEqual(plan_path.read_bytes(), plan_bytes)

    @unittest.skipUnless(
        os.name == "posix" and hasattr(os, "mkfifo"),
        "FIFO marker regression requires POSIX FIFO support",
    )
    def test_fifo_marker_resolution_is_bounded(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            workspace = project / "public" / "topic"
            original = ResearchLayout.resolve(workspace, project)
            original.run_dir.mkdir(parents=True)
            os.mkfifo(original.run_dir / "plan.json")
            nested = project / "caller" / "nested"
            nested.mkdir(parents=True)
            source = """
import os
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from layout import ResearchLayout
os.chdir(sys.argv[3])
layout = ResearchLayout.resolve(Path(sys.argv[2]))
print(layout.project_root)
"""
            try:
                result = subprocess.run(
                    [
                        sys.executable,
                        "-c",
                        source,
                        str(SCRIPTS),
                        str(workspace),
                        str(nested),
                    ],
                    capture_output=True,
                    encoding="utf-8",
                    timeout=2,
                    check=False,
                )
            except subprocess.TimeoutExpired as exc:
                self.fail(f"FIFO marker blocked layout resolution: {exc}")

            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(Path(result.stdout.strip()), nested)

    def test_orchestration_load_enforces_workspace_with_explicit_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            layout = ResearchLayout.resolve(project / "topic", project)
            state_path = layout.orchestration_state_path
            state_path.parent.mkdir(parents=True)
            mismatched = json.dumps(
                {"phase": "planning", "workspace": str(project / "other")}
            )
            state_path.write_text(mismatched, encoding="utf-8")

            with self.assertRaisesRegex(LayoutError, "workspace"):
                orchestrate.load_state(layout)
            self.assertEqual(state_path.read_text(encoding="utf-8"), mismatched)

            state_path.write_text(json.dumps({"phase": "dispatch"}), encoding="utf-8")
            legacy = orchestrate.load_state(layout)
            self.assertIsNotNone(legacy)
            self.assertEqual(legacy["phase"], "dispatch")

    def test_pre_research_evaluate_enforces_identity_before_mutation(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            workspace = project / "topic"
            layout = ResearchLayout.resolve(workspace, project)
            with chdir(project), redirect_stdout(io.StringIO()):
                pre_research.cmd_init(
                    argparse.Namespace(
                        workspace=str(workspace), query="Protected", max_loops=2
                    )
                )

            state_path = layout.pre_research_state_path
            mismatched = json.dumps(
                {
                    "phase": "pre_research",
                    "query": "Protected",
                    "max_pre_loops": 2,
                    "workspace": str(project / "other"),
                }
            )
            state_path.write_text(mismatched, encoding="utf-8")
            queue_path = layout.loop_state_path(pre=True)
            queue_bytes = queue_path.read_bytes()
            args = argparse.Namespace(
                workspace=str(workspace), min_candidates=0, min_sources=0
            )

            with patch.object(pre_research.ResearchLayout, "resolve", return_value=layout):
                with self.assertRaisesRegex(LayoutError, "workspace"):
                    with redirect_stdout(io.StringIO()):
                        pre_research.cmd_evaluate(args)

            self.assertEqual(state_path.read_text(encoding="utf-8"), mismatched)
            self.assertEqual(queue_path.read_bytes(), queue_bytes)

    def test_ambiguous_candidate_roots_fail_but_explicit_root_is_deterministic(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            intermediate = project / "caller"
            workspace = project / "public" / "topic"
            candidates = []
            for root in (project, intermediate):
                layout = ResearchLayout.resolve(workspace, root)
                layout.run_dir.mkdir(parents=True)
                (layout.run_dir / "plan.json").write_text("{}", encoding="utf-8")
                candidates.append(layout)
            nested = intermediate / "nested" / "cwd"
            nested.mkdir(parents=True)

            with chdir(nested):
                with self.assertRaisesRegex(LayoutError, "multiple|ambiguous"):
                    ResearchLayout.resolve(workspace)
                explicit = ResearchLayout.resolve(workspace, project)

            self.assertEqual(explicit.project_root, project)
            self.assertEqual(explicit.run_dir, candidates[0].run_dir)
            self.assertNotEqual(candidates[0].run_id, candidates[1].run_id)

    def test_new_and_relative_workspaces_retain_caller_cwd_behavior(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            nested = project / "caller" / "nested"
            nested.mkdir(parents=True)

            with chdir(nested):
                absolute = ResearchLayout.resolve(project / "public" / "topic")
                relative = ResearchLayout.resolve("relative/topic")

            self.assertEqual(absolute.project_root, nested)
            self.assertEqual(absolute.workspace, project / "public" / "topic")
            self.assertEqual(relative.project_root, nested)
            self.assertEqual(relative.workspace, nested / "relative" / "topic")

    def test_project_relative_run_id_survives_project_relocation(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            original = base / "original" / "project"
            relocated = base / "relocated" / "project"

            before = ResearchLayout.resolve("research/topic", original)
            after = ResearchLayout.resolve("research/topic", relocated)

            self.assertEqual(before.run_id, after.run_id)

    def test_legacy_workspace_paths_and_loop_keys(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            workspace = project / "legacy"
            workspace.mkdir()
            (workspace / "plan.json").write_text("{}", encoding="utf-8")

            layout = ResearchLayout.resolve(workspace, project)

            self.assertTrue(layout.legacy)
            self.assertEqual(layout.storage_dir, workspace)
            self.assertEqual(layout.plan_path, workspace / "plan.json")
            self.assertEqual(
                layout.orchestration_state_path,
                workspace / "orchestration_state.json",
            )
            self.assertEqual(
                layout.pre_research_state_path,
                workspace / "pre_research_state.json",
            )
            self.assertEqual(layout.gap_path, workspace / "artifacts" / "gap_report.json")
            self.assertEqual(
                layout.readme_path, workspace / "artifacts" / "README.md"
            )
            self.assertEqual(layout.loop_skill(), "deep-research")
            self.assertEqual(layout.loop_skill(pre=True), "deep-research-pre")

    def test_new_layout_wins_when_both_layouts_exist(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            workspace = project / "mixed"
            workspace.mkdir()
            (workspace / "plan.json").write_text("{}", encoding="utf-8")
            legacy = ResearchLayout.resolve(workspace, project)
            self.assertTrue(legacy.legacy)

            legacy.run_dir.mkdir(parents=True)
            (legacy.run_dir / "plan.json").write_text("{}", encoding="utf-8")
            resolved = ResearchLayout.resolve(workspace, project)

            self.assertFalse(resolved.legacy)
            self.assertEqual(resolved.plan_path, legacy.run_dir / "plan.json")

    def test_new_provenance_path_does_not_depend_on_artifacts_existence(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            layout = ResearchLayout.resolve("new-run", project)
            self.assertFalse(layout.artifacts_dir.exists())

            log_event(layout.run_dir, "plan_created", query="demo")

            self.assertTrue(layout.provenance_path.exists())
            self.assertFalse((layout.run_dir / "provenance.jsonl").exists())
            self.assertFalse(
                (layout.artifacts_dir / "provenance.jsonl").exists()
            )
            events = load_events(layout.run_dir)
            self.assertEqual(len(events), 1)
            self.assertEqual(events[0]["event_type"], "plan_created")

    def test_legacy_provenance_loads_root_and_artifacts(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            workspace = project / "legacy"
            workspace.mkdir()
            (workspace / "plan.json").write_text("{}", encoding="utf-8")
            artifacts = workspace / "artifacts"
            artifacts.mkdir()
            root_event = {
                "timestamp": "2026-01-01T00:00:00+00:00",
                "event_type": "plan_created",
            }
            artifact_event = {
                "timestamp": "2026-01-02T00:00:00+00:00",
                "event_type": "report_generated",
            }
            (workspace / "provenance.jsonl").write_text(
                json.dumps(root_event) + "\n", encoding="utf-8"
            )
            (artifacts / "provenance.jsonl").write_text(
                json.dumps(artifact_event) + "\n", encoding="utf-8"
            )

            events = load_events(workspace)

            self.assertEqual(
                [event["event_type"] for event in events],
                ["plan_created", "report_generated"],
            )

    def test_new_workspace_containing_project_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            with self.assertRaisesRegex(ValueError, "separate child workspace"):
                ResearchLayout.resolve(project, project)

            (project / "plan.json").write_text("{}", encoding="utf-8")
            legacy = ResearchLayout.resolve(project, project)
            self.assertTrue(legacy.legacy)

    def test_legacy_workspace_with_actual_internal_storage_is_rejected(self):
        for storage_name in ("deep-research", "loops"):
            with self.subTest(storage=storage_name):
                with tempfile.TemporaryDirectory() as tmp:
                    project = Path(tmp).resolve()
                    storage = project / ".omagents" / storage_name / "existing"
                    storage.mkdir(parents=True)
                    (project / "plan.json").write_text("{}", encoding="utf-8")

                    with self.assertRaisesRegex(LayoutError, "internal run or loop storage"):
                        ResearchLayout.resolve(project, project)

                    nested = project / "caller" / "nested"
                    nested.mkdir(parents=True)
                    with chdir(nested):
                        with self.assertRaisesRegex(LayoutError, "internal run or loop storage"):
                            ResearchLayout.resolve(project)

                    self.assertEqual((project / "plan.json").read_text(encoding="utf-8"), "{}")

    def test_new_workspace_named_artifacts_keeps_provenance_anchor(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            with chdir(project):
                layout = ResearchLayout.resolve("artifacts", project)
                log_event(layout.workspace, "report_generated")

                self.assertTrue(layout.provenance_path.exists())
                self.assertEqual(len(load_events(layout.workspace)), 1)
            run_parent = project / ".omagents" / "deep-research"
            self.assertEqual(len(list(run_parent.iterdir())), 1)

    def test_legacy_workspace_named_artifacts_keeps_provenance_anchor(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            workspace = project / "artifacts"
            workspace.mkdir()
            (workspace / "plan.json").write_text("{}", encoding="utf-8")
            layout = ResearchLayout.resolve(workspace, project)
            self.assertTrue(layout.legacy)

            log_event(workspace, "report_generated")

            self.assertTrue((workspace / "artifacts" / "provenance.jsonl").exists())
            self.assertFalse((project / ".omagents" / "deep-research").exists())

    def test_main_loop_engine_mutations_use_layout_project_root_as_cwd(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp).resolve()
            nested = project / "nested" / "caller"
            nested.mkdir(parents=True)
            layout = ResearchLayout.resolve(project / "topic", project)
            task = {"id": "task-1", "type": "web", "focus": "Coverage"}
            layout.plan_path.parent.mkdir(parents=True, exist_ok=True)
            layout.plan_path.write_text(
                json.dumps({"version": 2, "tasks": []}), encoding="utf-8"
            )

            with chdir(nested), patch.object(orchestrate.subprocess, "run") as run:
                run.return_value.returncode = 0
                orchestrate.init_loop_engine([task], layout)
                orchestrate.add_gap_tasks([task], layout)

            self.assertEqual(run.call_count, 2)
            for call in run.call_args_list:
                self.assertEqual(call.kwargs.get("cwd"), layout.project_root)

    def test_windows_command_arg_uses_powershell_quoting(self):
        value = "R&D 100% O'Brien"
        expected = "'R&D 100% O''Brien'"
        with patch.object(deep_research.os, "name", "nt"):
            self.assertEqual(deep_research.command_arg(value), expected)
        with patch.object(orchestrate.os, "name", "nt"):
            self.assertEqual(orchestrate.command_arg(value), expected)

    def test_atomic_json_writes_retry_transient_windows_sharing_errors(self):
        for module in (orchestrate, pre_research):
            engine = module._LOOP_ENGINE_MODULE
            original_replace = engine.os.replace
            calls = []

            def flaky(source, target, _original=original_replace, _calls=calls):
                _calls.append((source, target))
                if len(_calls) <= 2:
                    failure = PermissionError("transient sharing failure")
                    failure.errno = errno.EACCES
                    raise failure
                return _original(source, target)

            with tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "state.json"
                with (
                    patch.object(engine.os, "replace", flaky),
                    patch.object(engine, "ATOMIC_REPLACE_INITIAL_DELAY", 0),
                    patch.object(engine, "ATOMIC_REPLACE_MAX_DELAY", 0),
                ):
                    module._atomic_write_json(path, {"ok": True})
                self.assertEqual(json.loads(path.read_text(encoding="utf-8")), {"ok": True})
                self.assertEqual(len(calls), 3)
                self.assertFalse(any(entry.name.endswith(".tmp") for entry in Path(tmp).iterdir()))


if __name__ == "__main__":
    unittest.main()
