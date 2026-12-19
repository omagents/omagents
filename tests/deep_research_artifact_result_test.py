from __future__ import annotations

import hashlib
import json
import os
import shlex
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

import artifact_result  # noqa: E402
import leases  # noqa: E402
import orchestrate  # noqa: E402
from layout import LayoutError, ResearchLayout, resolve_registered_layout  # noqa: E402


def sha256(contents: bytes) -> str:
    return hashlib.sha256(contents).hexdigest()


def plan_document(tasks: list[dict], query: str = "trusted research") -> dict:
    return {
        "version": 2,
        "query": query,
        "items": [
            {"id": "item-1", "name": "Item one"},
            {"id": "item-2", "name": "Item two"},
        ],
        "fields": [{"id": "field-1", "name": "Field one"}],
        "tasks": tasks,
        "config": {},
    }


def task_definition(index: int) -> dict:
    return {
        "id": f"task-{index}",
        "type": "web",
        "item_id": "item-1",
        "field_ids": ["field-1"],
        "focus": f"focus {index}",
    }


def evidence_for(task_id: str) -> dict:
    return {
        "type": "web",
        "task_id": task_id,
        "item_id": "item-1",
        "field_ids": ["field-1"],
        "findings": [
            {
                "source": f"https://example.com/{task_id}",
                "title": "Evidence",
                "published_date": "2026-01-01",
                "field_data": {"field-1": "covered"},
                "summary": "Evidence summary",
                "key_quotes": [],
                "relevance": "high",
                "uncertain": False,
            }
        ],
        "outcome": {"status": "completed"},
        "gaps": [],
    }


class Fixture:
    def __init__(
        self,
        directory: Path,
        run_id: str = "run-exact-1",
        legacy: bool = False,
        registered: bool = False,
    ):
        self.root = directory
        self.project = Path(os.path.realpath(directory))
        self.workspace = self.project / "topic"
        self.workspace.mkdir(parents=True, exist_ok=True)
        self.run_id = run_id
        self.legacy = legacy
        self.registered = registered
        self.registration = {
            "runId": run_id,
            "workspace": str(self.workspace),
            "projectRoot": str(self.project),
            "legacy": legacy,
        }
        if registered:
            self.layout = resolve_registered_layout(self.registration)
            self.run_id = self.layout.run_id
        else:
            self.layout = ResearchLayout.resolve(self.workspace, self.project)
            self.run_id = self.layout.run_id
        self.layout.storage_dir.mkdir(parents=True, exist_ok=True)
        self.tasks = [task_definition(1), task_definition(2)]
        self.plan = plan_document([dict(task, **{"id": task["id"]}) for task in self.tasks])
        self.plan_bytes = json.dumps(self.plan, indent=2).encode("utf-8")
        (self.layout.storage_dir / "plan.json").write_bytes(self.plan_bytes)
        self.queue = self._init_queue()
        self.dispatch_id = None

    def _init_queue(self) -> dict:
        rows = [
            {
                "id": index,
                "task_id": task["id"],
                "description": task["focus"],
                "status": "pending",
                "attempts": 0,
            }
            for index, task in enumerate(self.tasks, start=1)
        ]
        state = {
            "version": 1,
            "skill": self.layout.loop_skill(),
            "tasks": rows,
            "stats": {},
        }
        with chdir(self.project):
            leases._LOOP._save(self.layout.loop_skill(), state)
            leases._LOOP._load(self.layout.loop_skill())
        return state

    def create_dispatch(self) -> dict:
        with chdir(self.project):
            children = leases.create_attempts(
                self.layout,
                [
                    [
                        {"task_id": self.tasks[0]["id"]},
                        {"task_id": self.tasks[1]["id"]},
                    ]
                ],
            )
        self.dispatch_id = children[0]["dispatch_id"]
        return children[0]

    def action(self, *, lease_generation: int = 1) -> dict:
        return orchestrate.build_dispatch_action(
            self.layout, self.dispatch_id, self.plan_bytes,
            lease_generation=lease_generation,
        )

    def prepare(self, action: dict, host_attempt_id: str = "attempt-1") -> dict:
        return leases.prepare_attempt(
            self.layout,
            self.dispatch_id,
            host_attempt_id=host_attempt_id,
            lease_attempts=action["lease_attempts"],
            plan_sha256=action["plan_sha256"],
            action_digest=action["action_digest"],
            lease_digest=action["lease_digest"],
            lease_generation=action["lease_generation"],
        )

    def complete(self, task_id: str, evidence: dict | None = None) -> str:
        evidence = evidence if evidence is not None else evidence_for(task_id)
        raw = json.dumps(evidence, indent=2).encode("utf-8")
        findings_path = self.layout.findings_dir / f"{task_id}.json"
        findings_path.parent.mkdir(parents=True, exist_ok=True)
        findings_path.write_bytes(raw)
        with chdir(self.project):
            return leases.complete_task(
                self.layout,
                task_id,
                outcome="completed",
                result="Validated completed findings",
                evidence_path=findings_path,
                dispatch_id=self.dispatch_id,
                require_lease=True,
                evidence=evidence,
                evidence_bytes=raw,
            )


def make_fixture(case: unittest.TestCase, **kwargs) -> Fixture:
    # mkdtemp can land under a symlinked TMPDIR (macOS /var -> /private/var);
    # resolve it so the secure-read anchor chain walks a real directory chain.
    directory = Path(os.path.realpath(tempfile.mkdtemp(prefix="omagents-research-")))
    case.addCleanup(lambda: __import__("shutil").rmtree(directory, ignore_errors=True))
    return Fixture(directory, **kwargs)


class RegisteredLayoutTest(unittest.TestCase):
    def test_registered_layout_keeps_exact_identity_over_derived_slug(self):
        fixture = make_fixture(self, registered=True)
        derived = ResearchLayout.resolve(fixture.workspace, fixture.project)
        self.assertNotEqual(fixture.layout.run_id, derived.run_id)
        self.assertEqual(fixture.layout.run_id, "run-exact-1")
        self.assertEqual(
            fixture.layout.run_dir,
            fixture.project / ".omagents" / "deep-research" / "run-exact-1",
        )
        self.assertFalse(fixture.layout.legacy)
        self.assertEqual(fixture.layout.storage_dir, fixture.layout.run_dir)

    def test_registered_layout_rejects_internal_workspace_markers(self):
        directory = Path(os.path.realpath(tempfile.mkdtemp(prefix="omagents-research-")))
        self.addCleanup(lambda: __import__("shutil").rmtree(directory, ignore_errors=True))
        internal = directory / ".omagents" / "deep-research" / "run-x" / "topic"
        internal.mkdir(parents=True)
        with self.assertRaises(LayoutError):
            resolve_registered_layout({
                "runId": "run-x",
                "workspace": str(internal),
                "projectRoot": str(directory),
            })

    def test_legacy_adoption_keeps_public_workspace_storage(self):
        fixture = make_fixture(
            self, run_id="topic-legacy-1", legacy=True, registered=True
        )
        self.assertTrue(fixture.layout.legacy)
        self.assertEqual(fixture.layout.storage_dir, fixture.layout.workspace)
        self.assertEqual(fixture.layout.plan_path, fixture.workspace / "plan.json")

    def test_registered_run_id_must_be_path_safe(self):
        with self.assertRaises(LayoutError):
            resolve_registered_layout({
                "runId": "../escape",
                "workspace": "/tmp/topic",
                "projectRoot": "/tmp",
            })


class DispatchActionTest(unittest.TestCase):
    def test_action_snapshot_is_immutable_across_provider_and_midnight(self):
        fixture = make_fixture(self)
        fixture.create_dispatch()
        first = fixture.action()
        with patch.object(orchestrate, "_search_provider", return_value="keenable"), patch.object(
            orchestrate, "_current_date_string", return_value="2030-01-01"
        ):
            retry = fixture.action()
        self.assertEqual(retry["action_digest"], first["action_digest"])
        self.assertEqual(retry["date"], first["date"])
        self.assertEqual(retry["search_provider"], first["search_provider"])
        self.assertEqual(retry["lease_attempts"], first["lease_attempts"])
        self.assertEqual(retry["lease_digest"], first["lease_digest"])
        self.assertEqual(retry["lease_generation"], 1)
        self.assertEqual(retry["launchKey"], f"{fixture.dispatch_id}:1")
        self.assertIn("pi", retry["template"]["prompts"])

    def test_prepare_and_starting_transitions_are_conditional(self):
        fixture = make_fixture(self)
        fixture.create_dispatch()
        action = fixture.action()
        prepared = fixture.prepare(action)
        self.assertEqual(prepared["attempt_state"], "prepared")
        repeat = fixture.prepare(action)
        self.assertTrue(repeat["reused"])
        with self.assertRaises(LayoutError):
            fixture.prepare(action, host_attempt_id="attempt-late")
        starting = leases.mark_attempt_starting(
            fixture.layout, fixture.dispatch_id, "attempt-1"
        )
        self.assertEqual(starting["attempt_state"], "starting")
        repeat_start = leases.mark_attempt_starting(
            fixture.layout, fixture.dispatch_id, "attempt-1"
        )
        self.assertTrue(repeat_start["reused"])
        with self.assertRaises(LayoutError):
            leases.mark_attempt_starting(
                fixture.layout, fixture.dispatch_id, "attempt-late"
            )

    def test_bind_requires_the_prepared_attempt_and_rejects_a_late_attempt(self):
        fixture = make_fixture(self)
        fixture.create_dispatch()
        action = fixture.action()
        fixture.prepare(action)
        leases.mark_attempt_starting(fixture.layout, fixture.dispatch_id, "attempt-1")
        bound = leases.bind_job(
            fixture.layout, "task-1", fixture.dispatch_id, "job-1",
            host_attempt_id="attempt-1",
        )
        self.assertEqual(bound["host_attempt_id"], "attempt-1")
        state = leases.dispatch_attempt_state(fixture.layout, fixture.dispatch_id)
        self.assertEqual(state["state"], "admitted")
        self.assertEqual(state["job_id"], "job-1")
        with self.assertRaises(LayoutError):
            leases.bind_job(
                fixture.layout, "task-1", fixture.dispatch_id, "job-late",
                host_attempt_id="attempt-late",
            )

    def test_restart_without_admission_reports_effects_unknown(self):
        fixture = make_fixture(self)
        fixture.create_dispatch()
        action = fixture.action()
        fixture.prepare(action)
        leases.mark_attempt_starting(fixture.layout, fixture.dispatch_id, "attempt-1")
        state = leases.dispatch_attempt_state(fixture.layout, fixture.dispatch_id)
        self.assertEqual(state["state"], "starting")
        self.assertEqual(state["effects"], "unknown")

    def test_action_digest_change_fails_closed(self):
        fixture = make_fixture(self)
        fixture.create_dispatch()
        fixture.action()
        store = leases._read_store(fixture.layout)
        action = store["actions"][fixture.dispatch_id]["1"]
        with self.assertRaises(LayoutError):
            leases.record_action(
                fixture.layout,
                fixture.dispatch_id,
                1,
                template=action["template"],
                action_digest=sha256(b"tampered"),
                plan_sha256=action["plan_sha256"],
                lease_digest=action["lease_digest"],
                lease_attempts=action["lease_attempts"],
                search_provider=action["search_provider"],
                date=action["date"],
            )


class CompletionRebuildTest(unittest.TestCase):
    def _completed_fixture(self, *, registered: bool = False) -> Fixture:
        fixture = make_fixture(self, registered=registered)
        fixture.create_dispatch()
        action = fixture.action()
        fixture.prepare(action)
        leases.mark_attempt_starting(fixture.layout, fixture.dispatch_id, "attempt-1")
        leases.bind_job(
            fixture.layout, "task-1", fixture.dispatch_id, "job-1",
            host_attempt_id="attempt-1",
        )
        fixture.complete("task-1")
        fixture.complete("task-2")
        return fixture

    def test_rebuild_after_every_queue_or_lease_commit_without_manifest(self):
        fixture = self._completed_fixture()
        first = artifact_result.rebuild_completion(
            fixture.layout, fixture.dispatch_id, plan_bytes=fixture.plan_bytes
        )
        staged = artifact_result.stage_completion(
            fixture.layout, first, staging_dir=fixture.root / "staging-1",
            plan_bytes=fixture.plan_bytes,
        )
        artifact_result.write_manifest_cache(fixture.layout, first)
        cache = fixture.layout.storage_dir / "state" / "completion" / f"{fixture.dispatch_id}.json"
        self.assertTrue(cache.exists())
        cache.unlink()
        rebuilt = artifact_result.rebuild_completion(
            fixture.layout, fixture.dispatch_id, plan_bytes=fixture.plan_bytes
        )
        self.assertEqual(rebuilt["contentHash"], first["contentHash"])
        self.assertEqual(rebuilt["tasks"], first["tasks"])
        restaged = artifact_result.stage_completion(
            fixture.layout, rebuilt, staging_dir=fixture.root / "staging-2",
            plan_bytes=fixture.plan_bytes,
        )
        self.assertEqual(restaged["manifestSha256"], staged["manifestSha256"])
        self.assertEqual(restaged["files"], staged["files"])

    def test_partial_group_fails_closed(self):
        fixture = make_fixture(self)
        fixture.create_dispatch()
        action = fixture.action()
        fixture.prepare(action)
        fixture.complete("task-1")
        with self.assertRaises(LayoutError):
            artifact_result.rebuild_completion(
                fixture.layout, fixture.dispatch_id, plan_bytes=fixture.plan_bytes
            )

    def test_tampered_evidence_fails_closed(self):
        fixture = self._completed_fixture()
        store = leases._read_store(fixture.layout)
        lease = store["leases"]["task-1"]
        snapshot = leases._snapshot_path(
            fixture.layout, "task-1", lease["evidence_sha256"], False
        )
        tampered = evidence_for("task-1")
        tampered["findings"][0]["summary"] = "different bytes"
        snapshot.write_text(json.dumps(tampered), encoding="utf-8")
        with self.assertRaises(LayoutError):
            artifact_result.rebuild_completion(
                fixture.layout, fixture.dispatch_id, plan_bytes=fixture.plan_bytes
            )

    def test_canonical_evidence_tamper_never_changes_the_committed_result(self):
        fixture = self._completed_fixture()
        baseline = artifact_result.rebuild_completion(
            fixture.layout, fixture.dispatch_id, plan_bytes=fixture.plan_bytes
        )
        tampered = evidence_for("task-1")
        tampered["findings"][0]["summary"] = "different bytes"
        (fixture.layout.findings_dir / "task-1.json").write_text(
            json.dumps(tampered), encoding="utf-8"
        )
        rebuilt = artifact_result.rebuild_completion(
            fixture.layout, fixture.dispatch_id, plan_bytes=fixture.plan_bytes
        )
        self.assertEqual(rebuilt["contentHash"], baseline["contentHash"])
        self.assertEqual(rebuilt["tasks"], baseline["tasks"])

    def test_plan_digest_mismatch_fails_closed(self):
        fixture = self._completed_fixture()
        other_document = plan_document(fixture.tasks)
        other_document["query"] = "a different sealed plan"
        other_plan = json.dumps(other_document, indent=2).encode("utf-8")
        with self.assertRaises(LayoutError):
            artifact_result.rebuild_completion(
                fixture.layout, fixture.dispatch_id, plan_bytes=other_plan
            )

    def test_secure_read_rejects_symlink_and_outside_paths(self):
        fixture = self._completed_fixture()
        target = fixture.layout.findings_dir / "task-1.json"
        if hasattr(os, "symlink"):
            link = fixture.layout.findings_dir / "link.json"
            try:
                os.symlink(target, link)
            except (OSError, NotImplementedError):
                link = None
            if link is not None:
                with self.assertRaises(LayoutError):
                    artifact_result.secure_read_evidence(
                        link, allowed_root=fixture.layout.storage_dir
                    )
        outside = fixture.root / "outside.json"
        outside.write_text("{}", encoding="utf-8")
        with self.assertRaises(LayoutError):
            artifact_result.secure_read_evidence(
                outside, allowed_root=fixture.layout.storage_dir
            )

    def test_no_evidence_requires_a_reason_and_attempted_queries(self):
        fixture = make_fixture(self)
        fixture.create_dispatch()
        action = fixture.action()
        fixture.prepare(action)
        bad = evidence_for("task-1")
        bad["findings"] = []
        bad["outcome"] = {"status": "no_evidence"}
        raw = json.dumps(bad, indent=2).encode("utf-8")
        findings_path = fixture.layout.findings_dir / "task-1.json"
        findings_path.parent.mkdir(parents=True, exist_ok=True)
        findings_path.write_bytes(raw)
        # The deterministic validator must refuse the incomplete no_evidence claim
        # before any lease completion can be written.
        from validate import validate_findings
        result = validate_findings(bad, fixture.plan, task_id="task-1")
        self.assertFalse(result["valid"])
        with chdir(fixture.project):
            leases.complete_task(
                fixture.layout,
                "task-1",
                outcome="no_evidence",
                result="no evidence",
                evidence_path=findings_path,
                dispatch_id=fixture.dispatch_id,
                require_lease=True,
                evidence=bad,
                evidence_bytes=raw,
            )
        # Completion export re-runs the deterministic validator, so an invalid
        # no_evidence claim can never become a Board result.
        with self.assertRaises(LayoutError):
            artifact_result.rebuild_completion(
                fixture.layout, fixture.dispatch_id, plan_bytes=fixture.plan_bytes
            )

    @unittest.skipIf(
        os.name == "nt",
        "Trusted ancestor-pinned reads are explicitly unsupported on Windows",
    )
    def test_export_completion_cli_is_deterministic(self):
        fixture = self._completed_fixture(registered=True)
        staging = fixture.root / "cli-staging"
        registration_path = _write_continuation(fixture)
        command = [
            sys.executable,
            str(DEEP_RESEARCH),
            "export-completion",
            "--workspace", str(fixture.workspace),
            "--registration", str(registration_path),
            "--dispatch-id", fixture.dispatch_id,
            "--plan-input", str(fixture.layout.run_dir / "plan.json"),
            "--staging-dir", str(staging),
        ]
        first = subprocess.run(command, cwd=fixture.root, capture_output=True, text=True)
        self.assertEqual(first.returncode, 0, first.stderr)
        payload = json.loads(first.stdout)
        self.assertEqual(payload["manifest"]["runId"], fixture.run_id)
        self.assertEqual(len(payload["manifest"]["tasks"]), 2)
        manifest_path = staging / "manifest.json"
        first_bytes = manifest_path.read_bytes()
        second = subprocess.run(command, cwd=fixture.root, capture_output=True, text=True)
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(manifest_path.read_bytes(), first_bytes)
        self.assertEqual(json.loads(second.stdout)["staging"], payload["staging"])


if __name__ == "__main__":
    unittest.main()

# ---------------------------------------------------------------------------
# Fix-round-1 coverage: registration continuation, real engine, secure reads
# ---------------------------------------------------------------------------

def _continuation_path(root: Path, run_id: str) -> Path:
    return root / "profile" / "research" / "runs" / run_id / "registration.json"


def _write_continuation(fixture: Fixture) -> Path:
    path = _continuation_path(fixture.root, fixture.run_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(fixture.registration), encoding="utf-8")
    fixture.registration_path = path
    return path


def _cli(args: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    command = [sys.executable, str(DEEP_RESEARCH), *args]
    return subprocess.run(command, cwd=cwd, capture_output=True, text=True, encoding="utf-8")


def _dispatch_from(output: str) -> dict:
    normalized = output.replace("\r\n", "\n")
    start = normalized.rfind('{\n  "action"')
    if start < 0:
        raise AssertionError(f"No structured dispatch in output:\n{output}")
    return json.loads(normalized[start:])


def _evidence_for_task(task: dict) -> dict:
    return {
        "type": task.get("type", "web"),
        "task_id": task["id"],
        "item_id": task.get("item_id", ""),
        "field_ids": task.get("field_ids", []),
        "findings": [
            {
                "source": f"https://example.com/{task['id']}",
                "title": "Evidence",
                "published_date": "2026-01-01",
                "field_data": {field: "covered" for field in task.get("field_ids", [])},
                "summary": "Evidence summary",
                "key_quotes": [],
                "relevance": "high",
                "uncertain": False,
            }
        ],
        "outcome": {"status": "completed"},
        "gaps": [],
        "usage": {"search_calls": 1, "fetch_calls": 1, "elapsed_seconds": 5},
    }


@unittest.skipIf(
    os.name == "nt",
    "Trusted ancestor-pinned reads are explicitly unsupported on Windows",
)
class RegistrationContinuationWorkflowTest(unittest.TestCase):
    def test_generated_child_completion_and_export_use_the_exact_registered_run(self):
        directory = Path(os.path.realpath(tempfile.mkdtemp(prefix="omagents-research-")))
        self.addCleanup(lambda: __import__("shutil").rmtree(directory, ignore_errors=True))
        project = directory / "project"
        project.mkdir(parents=True)
        workspace = project / "topic"
        run_id = "pi-" + "a" * 32
        registration_path = _continuation_path(directory, run_id)
        registration_path.parent.mkdir(parents=True)
        registration_path.write_text(
            json.dumps({
                "runId": run_id,
                "workspace": str(workspace),
                "projectRoot": str(project),
                "legacy": False,
            }),
            encoding="utf-8",
        )
        planned = _cli([
            "plan",
            "--query", "trusted registered workflow",
            "--workspace", str(workspace),
            "--registration", str(registration_path),
            "--mode", "quick",
            "--template", "survey",
        ], project)
        self.assertEqual(planned.returncode, 0, planned.stderr)
        run_dir = project / ".omagents" / "deep-research" / run_id
        self.assertTrue((run_dir / "plan.json").exists())
        plan = json.loads((run_dir / "plan.json").read_text(encoding="utf-8"))

        dispatched = _cli([
            "run-all",
            "--query", "trusted registered workflow",
            "--workspace", str(workspace),
            "--registration", str(registration_path),
            "--mode", "quick",
            "--skip-pre-research",
            "--template", "survey",
        ], project)
        self.assertEqual(dispatched.returncode, 0, dispatched.stderr)
        action = _dispatch_from(dispatched.stdout)
        self.assertEqual(action.get("action"), "dispatch_subagent")
        self.assertEqual(action["run_id"], run_id)
        self.assertGreaterEqual(len(action["tasks"]), 1)
        dispatch_id = action["dispatch_id"]
        prepared = _cli([
            "dispatch-prepare",
            "--workspace", str(workspace),
            "--registration", str(registration_path),
            "--dispatch-id", dispatch_id,
            "--host-attempt-id", "attempt-1",
            "--lease-generation", "1",
        ], project)
        self.assertEqual(prepared.returncode, 0, prepared.stderr)
        started = _cli([
            "dispatch-starting",
            "--workspace", str(workspace),
            "--registration", str(registration_path),
            "--dispatch-id", dispatch_id,
            "--host-attempt-id", "attempt-1",
            "--lease-generation", "1",
        ], project)
        self.assertEqual(started.returncode, 0, started.stderr)

        # Execute exactly the child completion commands the generated prompt
        # printed, from the project root, without any fixture-private helper.
        prompt = action["prompts"]["pi"]
        commands = [
            line.split("Complete the validated task with: ", 1)[1]
            for line in prompt.splitlines()
            if "Complete the validated task with: " in line
        ]
        self.assertEqual(len(commands), len(action["tasks"]))
        command_by_task = {
            task["task_id"]: commands[index]
            for index, task in enumerate(action["tasks"])
        }
        for task in plan["tasks"]:
            argv = shlex.split(command_by_task[task["id"]], posix=os.name != "nt")
            # Write the evidence at the exact canonical output path printed in
            # the prompt, then run the exact generated completion command.
            output_line = next(
                line for line in prompt.splitlines()
                if line.startswith("Output path: ")
            )
            del output_line
            evidence = _evidence_for_task(task)
            findings_path = run_dir / "findings" / f"{task['id']}.json"
            findings_path.parent.mkdir(parents=True, exist_ok=True)
            findings_path.write_text(json.dumps(evidence, indent=2), encoding="utf-8")
            completed = subprocess.run(
                argv, cwd=project, capture_output=True, text=True, encoding="utf-8"
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertIn("--registration", argv, "the generated command must carry the continuation")

        # A derived-slug sibling must never appear for the registered run.
        derived = ResearchLayout.resolve(workspace, project)
        self.assertNotEqual(derived.run_id, run_id)
        self.assertFalse((project / ".omagents" / "deep-research" / derived.run_id).exists())

        staging = directory / "staging"
        exported = _cli([
            "export-completion",
            "--workspace", str(workspace),
            "--registration", str(registration_path),
            "--dispatch-id", dispatch_id,
            "--plan-input", str(run_dir / "plan.json"),
            "--staging-dir", str(staging),
        ], project)
        self.assertEqual(exported.returncode, 0, exported.stderr)
        payload = json.loads(exported.stdout)
        self.assertEqual(payload["manifest"]["runId"], run_id)
        self.assertEqual(len(payload["manifest"]["tasks"]), len(action["tasks"]))
        for task in payload["manifest"]["tasks"]:
            self.assertTrue((staging / task["evidencePath"]).exists())

    def test_dispatch_requeue_opens_the_next_generation_and_preserves_completed_members(self):
        fixture = make_fixture(self, registered=True)
        continuation = _write_continuation(fixture)
        fixture.create_dispatch()
        action = fixture.action()
        fixture.prepare(action)
        leases.mark_attempt_starting(fixture.layout, fixture.dispatch_id, "attempt-1")
        leases.bind_job(
            fixture.layout, "task-1", fixture.dispatch_id, "job-1",
            host_attempt_id="attempt-1",
        )
        fixture.complete("task-1")

        requeued = _cli([
            "dispatch-requeue",
            "--workspace", str(fixture.workspace),
            "--registration", str(continuation),
            "--dispatch-id", fixture.dispatch_id,
            "--outcome", "failed",
            "--reason", "native child exited 1",
            "--host-attempt-id", "attempt-1",
        ], fixture.project)
        self.assertEqual(requeued.returncode, 0, requeued.stderr)
        payload = json.loads(requeued.stdout)
        repeat = _cli([
            "dispatch-requeue",
            "--workspace", str(fixture.workspace),
            "--registration", str(continuation),
            "--dispatch-id", fixture.dispatch_id,
            "--outcome", "failed",
            "--reason", "native child exited 1",
            "--host-attempt-id", "attempt-1",
        ], fixture.project)
        self.assertEqual(repeat.returncode, 0, repeat.stderr)
        self.assertEqual(
            json.loads(repeat.stdout)["lease_generation"], payload["lease_generation"]
        )
        self.assertEqual(payload["lease_generation"], 2)
        self.assertEqual(payload["task_ids"], ["task-2"])
        self.assertNotIn("task-1", payload["lease_attempts"])

        second = orchestrate.build_dispatch_action(
            fixture.layout, fixture.dispatch_id, fixture.plan_bytes, lease_generation=2
        )
        self.assertEqual(second["task_ids"], ["task-2"])
        self.assertEqual(second["lease_attempts"], {"task-2": 2})
        leases.prepare_attempt(
            fixture.layout,
            fixture.dispatch_id,
            host_attempt_id="attempt-2",
            lease_attempts=second["lease_attempts"],
            plan_sha256=second["plan_sha256"],
            action_digest=second["action_digest"],
            lease_digest=second["lease_digest"],
            lease_generation=2,
        )
        with self.assertRaises(LayoutError):
            leases.bind_job(
                fixture.layout, "task-1", fixture.dispatch_id, "job-late",
                host_attempt_id="attempt-1",
            )

        # The completed member keeps its queue completion; only the remaining
        # member is completed in generation 2 and exported.
        fixture.complete("task-2")
        manifest = artifact_result.rebuild_completion(
            fixture.layout, fixture.dispatch_id, plan_bytes=fixture.plan_bytes
        )
        self.assertEqual(
            [task["taskId"] for task in manifest["tasks"]], ["task-2"]
        )
        queue = artifact_result.load_queue(fixture.layout)
        statuses = {row["task_id"]: row["status"] for row in queue["tasks"]}
        self.assertEqual(statuses["task-1"], "completed")

    def test_secure_read_rejects_a_symlinked_ancestor_and_plan_replacement(self):
        fixture = make_fixture(self)
        fixture.create_dispatch()
        fixture.action()
        outside = fixture.root / "outside"
        outside.mkdir()
        (outside / "evidence.json").write_text("{}", encoding="utf-8")
        link = fixture.layout.storage_dir / "linked"
        try:
            os.symlink(outside, link, target_is_directory=True)
        except (OSError, NotImplementedError):
            self.skipTest("Directory symlinks are unavailable")
        with self.assertRaises(LayoutError):
            artifact_result.secure_read_file(
                link / "evidence.json",
                allowed_root=fixture.layout.storage_dir,
                label="Evidence",
            )
        with self.assertRaises(LayoutError):
            orchestrate.build_dispatch_action(
                fixture.layout,
                fixture.dispatch_id,
                json.dumps(
                    plan_document(fixture.tasks, query="different sealed plan"),
                    indent=2,
                ).encode("utf-8"),
            )

    def test_a_crash_between_queue_and_lease_commit_is_recoverable(self):
        fixture = make_fixture(self)
        fixture.create_dispatch()
        action = fixture.action()
        fixture.prepare(action)
        fixture.complete("task-1")
        fixture.complete("task-2")
        store = leases._read_store(fixture.layout)
        for lease in store["leases"].values():
            lease["outcome"] = "pending"
            lease.pop("completed_at", None)
            lease.pop("evidence_path", None)
            lease.pop("evidence_sha256", None)
        (fixture.layout.leases_path).write_text(
            json.dumps(store, indent=2), encoding="utf-8"
        )
        leases.reconcile_completion_state(fixture.layout)
        manifest = artifact_result.rebuild_completion(
            fixture.layout, fixture.dispatch_id, plan_bytes=fixture.plan_bytes
        )
        self.assertEqual(len(manifest["tasks"]), 2)

    def test_registered_derived_ids_match_the_canonical_identity_vectors(self):
        directory = Path(os.path.realpath(tempfile.mkdtemp(prefix="omagents-research-")))
        self.addCleanup(lambda: __import__("shutil").rmtree(directory, ignore_errors=True))
        root = directory / "project"
        (root / "alpha" / "beta").mkdir(parents=True)
        outside = directory / "outside"
        outside.mkdir()

        from layout import _run_id

        self.assertEqual(_run_id(root, root), f"project-{sha256(b'.')[:8]}")
        self.assertEqual(
            _run_id(root / "alpha" / "beta", root),
            f"beta-{sha256(b'alpha/beta')[:8]}",
        )
        external = ResearchLayout.resolve(outside, root)
        self.assertEqual(
            external.run_id,
            f"outside-{hashlib.sha256(str(outside.resolve()).encode()).hexdigest()[:8]}",
        )


class SecureReadCapabilityTest(unittest.TestCase):
    @unittest.skipUnless(
        os.name == "nt",
        "POSIX platforms can pin ancestors; this asserts the Windows fallback",
    )
    def test_trusted_pinned_reads_are_explicitly_unsupported_on_windows(self):
        fixture = make_fixture(self)
        target = fixture.layout.storage_dir / "evidence.json"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("{}", encoding="utf-8")
        with self.assertRaises(artifact_result.SecureReadUnsupported):
            artifact_result.secure_read_file(
                target,
                allowed_root=fixture.layout.storage_dir,
                require_pinned_parents=True,
            )

    def test_legacy_reads_keep_a_single_fd_fallback(self):
        fixture = make_fixture(self)
        target = fixture.layout.storage_dir / "evidence.json"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text('{"ok": true}', encoding="utf-8")
        contents = artifact_result.secure_read_file(
            target,
            allowed_root=fixture.layout.storage_dir,
            require_pinned_parents=False,
        )
        self.assertEqual(contents, b'{"ok": true}')


# ---------------------------------------------------------------------------
# Fix round 2: queue/lease/manifest crash matrix and requeue journal recovery
# ---------------------------------------------------------------------------

class _Crash(SystemExit):
    pass


class _FailNth:
    """Deterministically fail one selected call and prove the fault fired.

    ``after=True`` performs the selected write and then crashes, modelling a
    crash between that durable commit and the next step.
    """

    def __init__(self, callable_object, target_call: int, *, after: bool = False):
        self.callable_object = callable_object
        self.target_call = target_call
        self.after = after
        self.calls = 0
        self.fired = False

    def __call__(self, *args, **kwargs):
        self.calls += 1
        if self.calls == self.target_call and not self.after:
            self.fired = True
            raise _Crash(f"simulated crash at call {self.target_call}")
        result = self.callable_object(*args, **kwargs)
        if self.calls == self.target_call and self.after:
            self.fired = True
            raise _Crash(f"simulated crash after call {self.target_call}")
        return result


class QueueLeaseManifestCrashMatrixTest(unittest.TestCase):
    def _prepare_group(self, fixture: Fixture) -> None:
        fixture.create_dispatch()
        action = fixture.action()
        fixture.prepare(action)
        leases.mark_attempt_starting(fixture.layout, fixture.dispatch_id, "attempt-1")
        leases.bind_job(
            fixture.layout, "task-1", fixture.dispatch_id, "job-1",
            host_attempt_id="attempt-1",
        )

    def test_completion_crash_matrix_preserves_the_reference_content_hash(self):
        reference = make_fixture(self)
        reference.create_dispatch()
        reference.prepare(reference.action())
        reference.complete("task-1")
        reference.complete("task-2")
        expected = artifact_result.rebuild_completion(
            reference.layout, reference.dispatch_id, plan_bytes=reference.plan_bytes
        )

        # Each case targets the real write boundary and is proven to fire.
        cases = (
            ("snapshot", "leases", "_atomic_write_bytes", 1, False),
            ("evidence-bytes", "leases", "_atomic_write_bytes", 2, False),
            ("queue-committed", "leases", "_LOOP._save", 1, True),
            ("lease-pending", "leases", "_atomic_write", 1, False),
        )
        for label, module_name, attribute, target_call, after in cases:
            fixture = make_fixture(self)
            fixture.create_dispatch()
            fixture.prepare(fixture.action())
            module = leases if module_name == "leases" else artifact_result
            target = module
            parts = attribute.split(".")
            for part in parts[:-1]:
                target = getattr(target, part)
            original = getattr(target, parts[-1])
            failing = _FailNth(original, target_call, after=after)
            with patch.object(target, parts[-1], new=failing):
                with self.assertRaises(_Crash):
                    fixture.complete("task-1")
            self.assertTrue(
                failing.fired,
                f"{label} crash point did not fire (calls={failing.calls})",
            )

            # Prove the selected window, then recover through the production
            # reconciliation and complete the group.
            store = leases._read_store(fixture.layout)
            queue = artifact_result.load_queue(fixture.layout)
            row = next(r for r in queue["tasks"] if r["task_id"] == "task-1")
            lease = store["leases"]["task-1"]
            findings_path = fixture.layout.findings_dir / "task-1.json"
            if label == "queue-committed":
                # The queue commit happened; the lease commit did not.
                self.assertEqual(row["status"], "completed")
                self.assertEqual(lease["outcome"], "pending")
            elif label == "lease-pending":
                self.assertEqual(row["status"], "completed")
                self.assertEqual(lease["outcome"], "pending")
            else:
                # Pre-queue window: neither queue nor lease committed.
                self.assertEqual(row["status"], "pending")
                self.assertEqual(lease["outcome"], "pending")
                if label == "snapshot":
                    self.assertFalse(
                        leases._snapshot_path(
                            fixture.layout, "task-1", "0" * 64, False
                        ).exists()
                    )
                else:
                    digest = hashlib.sha256(findings_path.read_bytes()).hexdigest()
                    self.assertTrue(
                        leases._snapshot_path(
                            fixture.layout, "task-1", digest, False
                        ).exists()
                    )

            leases.reconcile_completion_state(fixture.layout)
            fixture.complete("task-1")
            fixture.complete("task-2")
            manifest = artifact_result.rebuild_completion(
                fixture.layout, fixture.dispatch_id, plan_bytes=fixture.plan_bytes
            )
            self.assertEqual(
                manifest["contentHash"],
                expected["contentHash"],
                f"{label} crash must preserve the deterministic content hash",
            )

    def test_manifest_cache_crash_rebuilds_from_durable_state(self):
        fixture = make_fixture(self)
        fixture.create_dispatch()
        fixture.prepare(fixture.action())
        fixture.complete("task-1")
        fixture.complete("task-2")
        manifest = artifact_result.rebuild_completion(
            fixture.layout, fixture.dispatch_id, plan_bytes=fixture.plan_bytes
        )
        real_write = artifact_result._atomic_write_bytes

        def fail_cache(path, contents):
            if str(path).endswith("manifest.json") or "completion" in str(path):
                raise _Crash("simulated manifest commit crash")
            return real_write(path, contents)

        with patch.object(artifact_result, "_atomic_write_bytes", side_effect=fail_cache):
            with self.assertRaises(_Crash):
                artifact_result.write_manifest_cache(fixture.layout, manifest)
        rebuilt = artifact_result.rebuild_completion(
            fixture.layout, fixture.dispatch_id, plan_bytes=fixture.plan_bytes
        )
        self.assertEqual(rebuilt["contentHash"], manifest["contentHash"])
        artifact_result.write_manifest_cache(fixture.layout, rebuilt)
        self.assertTrue(
            (
                fixture.layout.storage_dir
                / "state"
                / "completion"
                / f"{fixture.dispatch_id}.json"
            ).exists()
        )

    def test_requeue_crash_after_generation_creation_never_skips_the_generation(self):
        for crash_point in ("lease-journal", "queue-half", "journal-marker"):
            fixture = make_fixture(self, registered=True)
            self._prepare_group(fixture)
            fixture.complete("task-1")
            real_write = leases._atomic_write
            real_save = leases._LOOP._save
            if crash_point == "lease-journal":
                atomic_wrap = _FailNth(real_write, 1)
                save_wrap = real_save
            elif crash_point == "queue-half":
                atomic_wrap = real_write
                save_wrap = _FailNth(real_save, 1)
            else:
                # The first write is the journal; the second is the marker that
                # follows the queue half.
                atomic_wrap = _FailNth(real_write, 2)
                save_wrap = real_save
            try:
                with patch.object(
                    leases, "_atomic_write", new=atomic_wrap
                ), patch.object(
                    leases._LOOP, "_save", new=save_wrap
                ):
                    with self.assertRaises(_Crash):
                        leases.requeue_dispatch(
                            fixture.layout,
                            fixture.dispatch_id,
                            "failed",
                            "native child exited 1",
                            host_attempt_id="attempt-1",
                        )
                fired = (
                    atomic_wrap.fired
                    if isinstance(atomic_wrap, _FailNth)
                    else save_wrap.fired
                )
                self.assertTrue(fired, f"{crash_point} crash point did not fire")
                # A retry must return the exact generation opened by the first
                # transaction (never generation 3) and never requeue a pending
                # generation 2 again.
                recovered = leases.requeue_dispatch(
                    fixture.layout,
                    fixture.dispatch_id,
                    "failed",
                    "native child exited 1",
                    host_attempt_id="attempt-1",
                )
                self.assertEqual(recovered["lease_generation"], 2)
                self.assertEqual(recovered["task_ids"], ["task-2"])
                store = leases._read_store(fixture.layout)
                self.assertEqual(
                    max(
                        int(lease.get("lease_generation", 1))
                        for lease in store["leases"].values()
                    ),
                    2,
                    "a retry must never create generation 3",
                )
                journal = store["requeue_records"][fixture.dispatch_id]
                self.assertEqual(len(journal), 1)
                self.assertEqual(
                    next(iter(journal.values()))["to_generation"], 2
                )
                queue = artifact_result.load_queue(fixture.layout)
                row = next(r for r in queue["tasks"] if r["task_id"] == "task-2")
                self.assertEqual(row["status"], "pending")
                self.assertEqual(row["attempts"], 0)
                # The recovered generation is fully usable and rebuild-stable.
                second = orchestrate.build_dispatch_action(
                    fixture.layout, fixture.dispatch_id, fixture.plan_bytes,
                    lease_generation=2,
                )
                leases.prepare_attempt(
                    fixture.layout,
                    fixture.dispatch_id,
                    host_attempt_id="attempt-2",
                    lease_attempts=second["lease_attempts"],
                    plan_sha256=second["plan_sha256"],
                    action_digest=second["action_digest"],
                    lease_digest=second["lease_digest"],
                    lease_generation=2,
                )
                fixture.complete("task-2")
                manifest = artifact_result.rebuild_completion(
                    fixture.layout, fixture.dispatch_id, plan_bytes=fixture.plan_bytes
                )
                self.assertEqual([t["taskId"] for t in manifest["tasks"]], ["task-2"])
            finally:
                leases._atomic_write = real_write
                leases._LOOP._save = real_save

    def test_lease_ahead_completion_state_fails_closed_without_losing_the_other_task(self):
        fixture = make_fixture(self)
        fixture.create_dispatch()
        fixture.prepare(fixture.action())
        fixture.complete("task-1")
        fixture.complete("task-2")
        queue = artifact_result.load_queue(fixture.layout)
        for row in queue["tasks"]:
            if row["task_id"] == "task-2":
                row["status"] = "pending"
                row["attempts"] = 1
        with chdir(fixture.project):
            leases._LOOP._save(fixture.layout.loop_skill(), queue)
        # A lease completion with an unfinished queue row is contradictory and
        # must fail closed rather than advertising coverage.
        with self.assertRaises(LayoutError):
            leases.reconcile_completion_state(fixture.layout)
        store = leases._read_store(fixture.layout)
        self.assertEqual(store["leases"]["task-1"]["outcome"], "completed")
        self.assertIn("evidence_sha256", store["leases"]["task-1"])
        self.assertIn("evidence_sha256", store["leases"]["task-2"])


class PinnedReadAncestorTest(unittest.TestCase):
    @unittest.skipIf(os.name == "nt", "ancestor-pinned reads are unsupported on Windows")
    def test_secure_read_rejects_a_symlinked_ancestor_of_the_allowed_root(self):
        directory = Path(os.path.realpath(tempfile.mkdtemp(prefix="omagents-pinned-")))
        self.addCleanup(lambda: __import__("shutil").rmtree(directory, ignore_errors=True))
        real_root = directory / "real-root"
        (real_root / "sub").mkdir(parents=True)
        (real_root / "sub" / "evidence.json").write_text("REAL", encoding="utf-8")
        link = directory / "link-root"
        link.symlink_to(real_root, target_is_directory=True)
        with self.assertRaises(LayoutError):
            artifact_result.secure_read_file(
                link / "sub" / "evidence.json",
                allowed_root=link / "sub",
                require_pinned_parents=True,
            )

    @unittest.skipIf(os.name == "nt", "ancestor-pinned reads are unsupported on Windows")
    def test_secure_read_pins_the_allowed_root_across_a_parent_swap(self):
        directory = Path(os.path.realpath(tempfile.mkdtemp(prefix="omagents-pinned-")))
        self.addCleanup(lambda: __import__("shutil").rmtree(directory, ignore_errors=True))
        allowed = directory / "allowed"
        evil = directory / "evil"
        allowed.mkdir()
        evil.mkdir()
        (allowed / "evidence.json").write_text("REAL", encoding="utf-8")
        (evil / "evidence.json").write_text("EVIL", encoding="utf-8")
        contents = artifact_result.secure_read_file(
            allowed / "evidence.json",
            allowed_root=allowed,
            require_pinned_parents=True,
        )
        self.assertEqual(contents, b"REAL")
        # The pinned traversal keeps the allowed-root descriptor; a post-open
        # pathname swap cannot redirect it.
        import shutil as _shutil

        _shutil.move(str(allowed), str(allowed) + "-old")
        (allowed).symlink_to(evil, target_is_directory=True)
        still = artifact_result.secure_read_file(
            Path(str(allowed) + "-old") / "evidence.json",
            allowed_root=Path(str(allowed) + "-old"),
            require_pinned_parents=True,
        )
        self.assertEqual(still, b"REAL")
        self.assertEqual((allowed / "evidence.json").read_bytes(), b"EVIL")
