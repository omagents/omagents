#!/usr/bin/env python3
"""Unified host-neutral CLI for the Deep Research skill.

This script wraps the individual research helpers (plan, validate, gap,
merge, synthesize) into a single command-line entry point.

Typical workflow:

    deep_research.py plan --query "..." --workspace agent-frameworks
    # run research subagents, writing findings to the internal run's findings/
    deep_research.py gaps --workspace agent-frameworks   # optional loop
    deep_research.py merge --workspace agent-frameworks
    deep_research.py report --workspace agent-frameworks

If --workspace is omitted, the CLI defaults to the current working directory for
legacy operations. New runs reject a workspace that would contain .omagents.
"""

from __future__ import annotations

import argparse
import json
import os
import shlex
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from layout import LayoutError, ResearchLayout, resolve_registered_layout
from leases import (
    LoopEngineError,
    bind_job,
    complete_task,
    prepare_attempt,
    mark_attempt_starting,
    reconcile_completion_state,
    requeue,
    requeue_dispatch,
    require_no_active_leases,
)
from validate import validate_findings

SKILL_DIR = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = SKILL_DIR / "scripts"
LOOP_ENGINE = SKILL_DIR.parent / "_shared" / "scripts" / "loop_engine.py"


def resolve_workspace(args: argparse.Namespace) -> Path:
    """Resolve workspace from CLI args or fall back to current working directory."""
    if args.workspace:
        return Path(args.workspace)
    return Path.cwd()


def resolve_registration_continuation(
    registration_path: str | Path,
) -> tuple[dict[str, Any], Path]:
    from layout import read_registration_continuation

    return read_registration_continuation(registration_path)


def resolve_layout(args: argparse.Namespace) -> ResearchLayout:
    registration_path = getattr(args, "registration", None)
    if registration_path:
        registration, absolute = resolve_registration_continuation(registration_path)
        return resolve_registered_layout(registration, registration_path=absolute)
    return ResearchLayout.resolve(resolve_workspace(args))


def command_arg(value: str | Path) -> str:
    """Quote one path for a command printed to the user."""
    if os.name == "nt":
        return "'" + str(value).replace("'", "''") + "'"
    return shlex.quote(str(value))


def run_script(script_name: str, extra_args: list[str]) -> int:
    """Run a helper script with the current Python interpreter."""
    cmd = [sys.executable, str(SCRIPTS_DIR / script_name), *extra_args]
    return subprocess.run(cmd, check=False).returncode


def run_plan(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    layout.workspace.mkdir(parents=True, exist_ok=True)
    layout.storage_dir.mkdir(parents=True, exist_ok=True)
    plan_path = layout.plan_path

    brief = getattr(args, "brief", None)
    if brief:
        overrides = [
            name for name, value in (
                ("--query", args.query),
                ("--template", args.template),
                ("--mode", getattr(args, "mode", None)),
                ("--context", args.context or None),
                ("--max-loops", args.max_loops),
                ("--batch-size", args.batch_size),
                ("--items-per-agent", getattr(args, "items_per_agent", None)),
                ("--search-tools", args.search_tools),
                ("--language", args.language),
            ) if value is not None
        ]
        if overrides:
            print(
                "Error: --brief carries the plan parameters; omit "
                + ", ".join(overrides),
                file=sys.stderr,
            )
            return 1
        cmd_args: list[str] = ["--brief", brief, "--output", str(plan_path)]
    else:
        if not args.query:
            print("Error: --query or --brief is required", file=sys.stderr)
            return 1
        cmd_args = [
            "--query", args.query,
            "--template", args.template or "survey",
            "--mode", getattr(args, "mode", None) or "standard",
            "--output", str(plan_path),
        ]
        if args.context:
            cmd_args.extend(["--context", args.context])
    pre_research = args.pre_research
    if not pre_research and layout.pre_research_path.exists():
        pre_research = str(layout.pre_research_path)
    if pre_research:
        cmd_args.extend(["--pre-research", pre_research])
    if not brief:
        if args.max_loops is not None:
            cmd_args.extend(["--max-loops", str(args.max_loops)])
        if args.batch_size is not None:
            cmd_args.extend(["--batch-size", str(args.batch_size)])
        if getattr(args, "items_per_agent", None) is not None:
            cmd_args.extend(["--items-per-agent", str(args.items_per_agent)])
        if args.search_tools:
            cmd_args.extend(["--search-tools", args.search_tools])
        if args.language:
            cmd_args.extend(["--language", args.language])
    return run_script("plan.py", cmd_args)


def run_add_items(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    plan_path = layout.plan_path

    if not plan_path.exists():
        print(f"Error: no plan.json found in {layout.workspace}", file=sys.stderr)
        return 1

    return run_script("plan.py", [
        "--input", str(plan_path),
        "--add-items", args.items_json,
        "--output", str(plan_path),
    ])


def run_add_fields(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    plan_path = layout.plan_path

    if not plan_path.exists():
        print(f"Error: no plan.json found in {layout.workspace}", file=sys.stderr)
        return 1

    return run_script("plan.py", [
        "--input", str(plan_path),
        "--add-fields", args.fields_json,
        "--output", str(plan_path),
    ])


def run_merge(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    return run_script("merge.py", [
        "--input-dir", str(layout.findings_dir),
        "--output", str(layout.merged_path),
    ])


def run_gaps(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    plan_path = layout.plan_path
    findings_dir = layout.findings_dir
    output = layout.gap_path

    if not plan_path.exists():
        print(f"Error: no plan.json found in {layout.workspace}", file=sys.stderr)
        return 1

    return run_script("gap_analysis.py", [
        "--plan", str(plan_path),
        "--findings-dir", str(findings_dir),
        "--output", str(output),
    ])


def _findings_path(layout: ResearchLayout, task_id: str) -> Path:
    """Resolve one direct child of the canonical findings directory."""
    if (
        not isinstance(task_id, str)
        or not task_id.strip()
        or task_id in {".", ".."}
        or "/" in task_id
        or "\\" in task_id
        or Path(task_id).drive
        or Path(task_id).is_absolute()
    ):
        raise LayoutError(f"Invalid research task ID for findings path: {task_id!r}")
    directory = layout.findings_dir
    candidate = directory / f"{task_id}.json"
    try:
        resolved_directory = directory.resolve()
        resolved_candidate = candidate.resolve()
        if resolved_candidate.parent != resolved_directory:
            raise LayoutError(
                f"Research findings path escapes its canonical directory: {candidate}"
            )
    except LayoutError:
        raise
    except (OSError, ValueError) as exc:
        raise LayoutError(
            f"Invalid research findings path for task {task_id!r}: {exc}"
        ) from exc
    return candidate


def run_validate(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    plan_path = layout.plan_path
    findings_path = _findings_path(layout, args.task_id)

    if not plan_path.exists():
        print(f"Error: no plan.json found in {layout.workspace}", file=sys.stderr)
        return 1
    if not findings_path.exists():
        print(f"Error: findings not found: {findings_path}", file=sys.stderr)
        return 1

    return run_script("validate.py", [
        "--plan", str(plan_path),
        "--findings", str(findings_path),
        "--task-id", args.task_id,
    ])


def _relay_output(result: subprocess.CompletedProcess[str]) -> None:
    if result.stdout:
        sys.stdout.write(result.stdout)
    if result.stderr:
        sys.stderr.write(result.stderr)


def _print_validation(result: dict[str, Any]) -> None:
    print(f"Validation: {'PASS' if result['valid'] else 'FAIL'}")
    if result["warnings"]:
        print(f"Warnings ({len(result['warnings'])}):")
        for warning in result["warnings"]:
            print(f"  - {warning}")
    if result["errors"]:
        print(f"Errors ({len(result['errors'])}):")
        for error in result["errors"]:
            print(f"  - {error}")


def run_complete(args: argparse.Namespace) -> int:
    """Validate file/stdin evidence before atomically storing and completing it."""
    layout = resolve_layout(args)
    plan_path = layout.plan_path
    findings_path = _findings_path(layout, args.task_id)
    if not plan_path.exists():
        print(f"Error: no plan.json found in {layout.workspace}", file=sys.stderr)
        return 1
    input_path = Path(args.input) if getattr(args, "input", None) else findings_path
    if not getattr(args, "stdin", False) and not input_path.exists():
        print(f"Error: findings not found: {input_path}", file=sys.stderr)
        return 1

    try:
        if getattr(args, "stdin", False):
            raw_bytes = sys.stdin.buffer.read()
        else:
            absolute_input = Path(os.path.abspath(input_path))
            storage_root = Path(os.path.abspath(layout.storage_dir))
            try:
                absolute_input.relative_to(storage_root)
                from artifact_result import secure_read_file

                raw_bytes = secure_read_file(
                    absolute_input, allowed_root=storage_root, label="Findings evidence"
                )
            except ValueError:
                # An explicitly supplied external --input is validated before
                # any commit; the committed snapshot is re-read securely.
                raw_bytes = input_path.read_bytes()
        raw = raw_bytes.decode("utf-8")
        evidence = json.loads(raw)
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
        if not isinstance(plan, dict) or plan.get("version") != 2:
            raise ValueError("plan.json must be a v2 object")
    except (OSError, json.JSONDecodeError, ValueError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    result = validate_findings(evidence, plan, task_id=args.task_id)
    _print_validation(result)
    if not result["valid"]:
        return 1

    try:
        outcome = complete_task(
            layout,
            args.task_id,
            outcome=result["outcome"],
            result=f"Validated {result['outcome']} findings",
            evidence_path=findings_path,
            dispatch_id=getattr(args, "dispatch_id", None),
            require_lease="budgets" in plan.get("config", {}),
            max_seconds=plan.get("config", {}).get("budgets", {}).get("max_seconds"),
            evidence=evidence,
            evidence_bytes=raw_bytes,
        )
    except (LayoutError, OSError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    print(f"Task {args.task_id} completed with outcome {outcome}.")
    return 0


def _selected_plan_task(plan: dict[str, Any], task_id: str) -> dict[str, Any]:
    tasks = plan.get("tasks")
    if not isinstance(tasks, list):
        raise ValueError("plan.json tasks must be a list")
    matches = [
        task for task in tasks
        if isinstance(task, dict) and task.get("id") == task_id
    ]
    if not matches:
        raise ValueError(f"Unknown selected task_id {task_id!r}")
    if len(matches) > 1:
        raise ValueError(f"Selected task_id {task_id!r} is ambiguous in the plan")
    return matches[0]


def _compose_evidence(
    plan: dict[str, Any],
    task_id: str,
    payload: Any,
    args: argparse.Namespace,
) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise ValueError("Evidence payload must be one JSON object")
    allowed = {"findings", "usage", "gaps", "outcome"}
    unexpected = sorted(set(payload) - allowed)
    if unexpected:
        raise ValueError(
            "Evidence payload must contain only findings, usage, gaps, and outcome; "
            "task identity is derived from the plan. Remove: " + ", ".join(unexpected)
        )
    task = _selected_plan_task(plan, task_id)
    usage = payload.get("usage")
    if usage is None:
        usage = {}
    if not isinstance(usage, dict):
        raise ValueError("Evidence payload usage must be an object")
    usage = dict(usage)
    for key in ("search_calls", "fetch_calls", "elapsed_seconds"):
        flag = key if key == "elapsed_seconds" else key.replace("_seconds", "")
        value = getattr(args, flag, None)
        if value is not None:
            usage[key] = value
    composed: dict[str, Any] = {
        "type": task.get("type", "web"),
        "task_id": task_id,
        "item_id": task.get("item_id", ""),
        "field_ids": list(task.get("field_ids", [])),
        "focus": task.get("focus", ""),
        "iteration": task.get("iteration", 0),
        "findings": payload.get("findings"),
    }
    if usage:
        composed["usage"] = usage
    if "gaps" in payload:
        composed["gaps"] = payload["gaps"]
    else:
        composed["gaps"] = []
    if "outcome" in payload:
        composed["outcome"] = payload["outcome"]
    return composed


def run_evidence(args: argparse.Namespace) -> int:
    """Compose, validate, and optionally complete one task from a compact payload."""
    layout = resolve_layout(args)
    plan_path = layout.plan_path
    if not plan_path.exists():
        print(f"Error: no plan.json found in {layout.workspace}", file=sys.stderr)
        return 1
    try:
        if args.input == "-":
            raw = sys.stdin.buffer.read()
        else:
            raw = Path(args.input).read_bytes()
        payload = json.loads(raw.decode("utf-8"))
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
        if not isinstance(plan, dict) or plan.get("version") != 2:
            raise ValueError("plan.json must be a v2 object")
        evidence = _compose_evidence(plan, args.task_id, payload, args)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    result = validate_findings(evidence, plan, task_id=args.task_id)
    _print_validation(result)
    if not result["valid"]:
        return 1
    if "budgets" in plan.get("config", {}) and "usage" not in evidence:
        print(
            "Error: this plan requires usage; pass --search-calls, --fetch-calls, "
            "and --elapsed-seconds (or include usage in the payload)",
            file=sys.stderr,
        )
        return 1

    findings_path = _findings_path(layout, args.task_id)
    canonical_bytes = (
        json.dumps(evidence, ensure_ascii=False, indent=2) + "\n"
    ).encode("utf-8")
    if getattr(args, "complete", False):
        try:
            outcome = complete_task(
                layout,
                args.task_id,
                outcome=result["outcome"],
                result=f"Validated {result['outcome']} findings",
                evidence_path=findings_path,
                dispatch_id=getattr(args, "dispatch_id", None),
                require_lease="budgets" in plan.get("config", {}),
                max_seconds=plan.get("config", {}).get("budgets", {}).get("max_seconds"),
                evidence=evidence,
                evidence_bytes=canonical_bytes,
            )
        except (LayoutError, OSError) as exc:
            print(f"Error: {exc}", file=sys.stderr)
            return 1
        print(f"Task {args.task_id} completed with outcome {outcome}.")
        return 0
    if getattr(args, "dispatch_id", None):
        print("Error: --dispatch-id requires --complete", file=sys.stderr)
        return 1
    try:
        from leases import _atomic_write_bytes

        _atomic_write_bytes(findings_path, canonical_bytes)
    except OSError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    print(f"Evidence written to {findings_path}.")
    return 0


def run_bind(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    try:
        lease = bind_job(
            layout, args.task_id, args.dispatch_id, args.job_id,
            host_attempt_id=getattr(args, "host_attempt_id", None),
        )
    except LayoutError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    print(json.dumps({"action": "job_bound", "lease": lease}, indent=2, ensure_ascii=False))
    return 0


def run_requeue(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    try:
        lease = requeue(
            layout, args.task_id, args.dispatch_id, args.outcome, args.reason,
            pre=getattr(args, "pre", False),
        )
    except (LayoutError, LoopEngineError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    print(json.dumps({"action": "task_requeued", "lease": lease}, indent=2, ensure_ascii=False))
    return 0


def _read_plan_bytes_once(args: argparse.Namespace) -> bytes:
    """Read the sealed plan exactly once, preferring the host-provided stdin."""
    if getattr(args, "plan_stdin", False):
        return sys.stdin.buffer.read()
    plan_input = getattr(args, "plan_input", None)
    if not plan_input:
        raise LayoutError("A trusted dispatch requires sealed plan bytes")
    from orchestrate import read_sealed_plan

    return read_sealed_plan(
        plan_input, require_pinned_parents=getattr(args, "registration", None) is not None
    )


def _require_plan_input(args: argparse.Namespace) -> bytes:
    return _read_plan_bytes_once(args)


def run_dispatch_action(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    try:
        plan_bytes = _read_plan_bytes_once(args)
        from orchestrate import build_dispatch_action
        action = build_dispatch_action(
            layout,
            args.dispatch_id,
            plan_bytes,
            lease_generation=args.lease_generation,
        )
    except (LayoutError, OSError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(action, indent=2, ensure_ascii=False))
    return 0


def run_dispatch_prepare(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    try:
        from leases import read_action
        action = read_action(layout, args.dispatch_id, args.lease_generation)
        if action is None:
            raise LayoutError(
                f"Dispatch {args.dispatch_id!r} has no prepared action snapshot"
            )
        prepared = prepare_attempt(
            layout,
            args.dispatch_id,
            host_attempt_id=args.host_attempt_id,
            lease_attempts=action["lease_attempts"],
            plan_sha256=action["plan_sha256"],
            action_digest=action["action_digest"],
            lease_digest=action["lease_digest"],
            lease_generation=args.lease_generation,
        )
    except (LayoutError, OSError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(prepared, indent=2, ensure_ascii=False))
    return 0


def run_dispatch_starting(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    try:
        starting = mark_attempt_starting(
            layout,
            args.dispatch_id,
            args.host_attempt_id,
            lease_generation=getattr(args, "lease_generation", None),
        )
    except LayoutError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(starting, indent=2, ensure_ascii=False))
    return 0


def run_dispatch(args: argparse.Namespace) -> int:
    """Lease the next batch for a registered run from exactly one sealed read."""
    layout = resolve_layout(args)
    try:
        plan_bytes = _read_plan_bytes_once(args)
        from orchestrate import dispatch_ready

        return dispatch_ready(layout, plan_bytes)
    except (LayoutError, OSError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1


def run_dispatch_requeue(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    try:
        result = requeue_dispatch(
            layout,
            args.dispatch_id,
            args.outcome,
            args.reason,
            host_attempt_id=getattr(args, "host_attempt_id", None),
        )
    except (LayoutError, LoopEngineError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    print(json.dumps({"action": "dispatch_requeued", **result}, indent=2, ensure_ascii=False))
    return 0


def run_export_completion(args: argparse.Namespace) -> int:
    """Deterministically rebuild and stage one trusted completion result."""
    layout = resolve_layout(args)
    try:
        plan_bytes = _require_plan_input(args)
        from artifact_result import (
            rebuild_completion,
            stage_completion,
            write_manifest_cache,
        )
        manifest = rebuild_completion(layout, args.dispatch_id, plan_bytes=plan_bytes)
        staging = Path(args.staging_dir)
        staged = stage_completion(
            layout,
            manifest,
            staging_dir=staging,
            plan_bytes=plan_bytes,
            require_pinned_parents=getattr(args, "registration", None) is not None,
        )
        write_manifest_cache(layout, manifest)
    except (LayoutError, OSError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    print(json.dumps({
        "action": "completion_exported",
        "run_id": layout.run_id,
        "dispatch_id": args.dispatch_id,
        "manifest": manifest,
        "staging": staged,
    }, indent=2, ensure_ascii=False))
    return 0


def run_report(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    findings_dir = layout.findings_dir
    plan_path = layout.plan_path
    output = layout.report_path

    if not plan_path.exists() and not args.plan:
        print(
            "Error: no plan.json found in workspace. Run `plan` first or pass --plan.",
            file=sys.stderr,
        )
        return 1

    used_plan = Path(args.plan) if args.plan else plan_path
    reconcile_completion_state(layout)
    require_no_active_leases(layout)
    audit_rc = run_script("audit.py", [
        "--plan", str(used_plan),
        "--findings-dir", str(findings_dir),
        "--semantic-review", str(layout.semantic_review_path),
        "--run-id", layout.run_id,
        "--output", str(layout.audit_path),
    ])
    if audit_rc != 0:
        return audit_rc

    return run_script("synthesize.py", [
        "--plan", str(used_plan),
        "--findings-dir", str(findings_dir),
        "--output", str(output),
    ])


def run_polish(args: argparse.Namespace) -> int:
    """Prepare report for LLM polishing: backup raw, output instructions."""
    layout = resolve_layout(args)
    report_path = layout.report_path
    raw_path = layout.raw_report_path
    raw_path.parent.mkdir(parents=True, exist_ok=True)
    plan_path = layout.plan_path

    if not report_path.exists():
        print("Error: no report.md found. Run `report` first.", file=sys.stderr)
        return 1

    # Backup raw report
    shutil.copy2(report_path, raw_path)

    # Load plan context
    plan_context: dict[str, Any] = {}
    if plan_path.exists():
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
        plan_context = {
            "query": plan.get("query", ""),
            "context": plan.get("context", ""),
            "objectives": plan.get("objectives", []),
            "language": plan.get("config", {}).get("language", "auto"),
            "items": [i.get("name", i.get("id", "")) for i in plan.get("items", [])],
            "fields": [f.get("name", f.get("id", "")) for f in plan.get("fields", [])],
        }

    # Output instructions for the agent
    instructions = {
        "action": "polish_report",
        "raw_report": str(raw_path),
        "output": str(report_path),
        "plan_context": plan_context,
        "prompt_file": str(Path(__file__).resolve().parent.parent / "prompts" / "polish_report.md"),
        "instruction": (
            f"Read the raw report at {raw_path} and the plan context above. "
            "Rewrite the report into a polished, coherent narrative following "
            f"the polish prompt file. Save the polished version to {report_path} "
            "(overwrite). Keep SVG charts and source citations intact."
        ),
    }
    print(json.dumps(instructions, indent=2, ensure_ascii=False))
    return 0


def run_report_with_polish(args: argparse.Namespace) -> int:
    """Generate report and optionally prepare for polishing."""
    rc = run_report(args)
    if rc != 0:
        return rc
    if getattr(args, "polish", False):
        return run_polish(args)
    return 0


def run_audit(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    plan_path = layout.plan_path
    findings_dir = layout.findings_dir
    output = layout.final_audit_path if getattr(args, "final", False) else layout.audit_path

    if not plan_path.exists():
        print(f"Error: no plan.json found in {layout.workspace}", file=sys.stderr)
        return 1

    audit_args = [
        "--plan", str(plan_path),
        "--findings-dir", str(findings_dir),
        "--run-id", layout.run_id,
        "--output", str(output),
    ]
    if getattr(args, "final", False):
        audit_args.extend([
            "--report", str(layout.report_path),
            "--manifest", str(layout.report_manifest_path),
            "--checkpoint", str(layout.orchestration_state_path),
        ])
    else:
        audit_args.extend(["--semantic-review", str(layout.semantic_review_path)])
    return run_script("audit.py", audit_args)


def run_package(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    reconcile_completion_state(layout)
    require_no_active_leases(layout)
    return run_script("package.py", ["--workspace", str(layout.workspace)])


def run_provenance(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    return run_script("provenance.py", [
        "--workspace", str(layout.workspace),
        "--format", args.format,
    ])


def run_status(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    status_args = ["status", "--workspace", str(layout.workspace)]
    if getattr(layout, "registration_path", None) is not None:
        status_args.extend(["--registration", str(layout.registration_path)])
    return run_script("orchestrate.py", status_args)


def run_pipeline(args: argparse.Namespace) -> int:
    brief = getattr(args, "brief", None)
    new_run_values = {
        "--query": args.query,
        "--template": args.template,
        "--mode": args.mode,
        "--search-tools": getattr(args, "search_tools", None),
        "--items-per-agent": getattr(args, "items_per_agent", None),
        "--brief": brief,
    }
    if args.resume:
        conflicts = [name for name, value in new_run_values.items() if value is not None]
        conflicts.extend(
            name for name, enabled in (
                ("--discover", args.discover),
                ("--skip-pre-research", args.skip_pre_research),
                ("--polish", args.polish),
            ) if enabled
        )
        if conflicts:
            print(
                "Error: new-run-only flags cannot be used with --resume: "
                + ", ".join(conflicts),
                file=sys.stderr,
            )
            return 1
    elif args.discover and args.skip_pre_research:
        print("Error: --discover and --skip-pre-research are mutually exclusive", file=sys.stderr)
        return 1
    if brief and not args.resume:
        conflicts = [
            name for name, value in new_run_values.items()
            if name != "--brief" and value is not None
        ]
        if conflicts:
            print(
                "Error: --brief carries the plan parameters; omit " + ", ".join(conflicts),
                file=sys.stderr,
            )
            return 1

    layout = resolve_layout(args)
    extra_args = ["run-all", "--workspace", str(layout.workspace)]
    if getattr(layout, "registration_path", None) is not None:
        extra_args.extend(["--registration", str(layout.registration_path)])
    if args.resume:
        extra_args.append("--resume")
    elif brief:
        extra_args.extend(["--brief", brief])
    elif args.query:
        extra_args.extend(["--query", args.query])
        extra_args.extend(["--template", args.template or "survey"])
    else:
        print("Error: --query, --brief, or --resume required", file=sys.stderr)
        return 1
    if getattr(args, "skip_pre_research", False):
        extra_args.append("--skip-pre-research")
    if getattr(args, "discover", False):
        extra_args.append("--discover")
    if getattr(args, "polish", False):
        extra_args.append("--polish")
    if not args.resume and not brief:
        extra_args.extend(["--mode", args.mode or "auto"])
        if getattr(args, "search_tools", None):
            extra_args.extend(["--search-tools", args.search_tools])
        if getattr(args, "items_per_agent", None) is not None:
            extra_args.extend(["--items-per-agent", str(args.items_per_agent)])
    return run_script("orchestrate.py", extra_args)


def run_scan(args: argparse.Namespace) -> int:
    """Run pre-research landscape scan."""
    layout = resolve_layout(args)
    layout.workspace.mkdir(parents=True, exist_ok=True)
    workspace_arg = command_arg(layout.workspace)

    extra_args = ["init", "-q", args.query, "-w", str(layout.workspace)]
    if args.max_loops:
        extra_args.extend(["--max-loops", str(args.max_loops)])
    rc = run_script("pre_research.py", extra_args)
    if rc != 0:
        return rc

    print(
        f"\nPre-research initialized. Now:\n"
        f"1. Run `deep_research.py scan-next --workspace {workspace_arg}` to get the next search task\n"
        f"2. Do the web search and write findings to {layout.pre_findings_dir}/\n"
        f"3. Run `deep_research.py scan-complete <task_id> --workspace {workspace_arg}`\n"
        f"4. Run `deep_research.py scan-evaluate --workspace {workspace_arg}`\n"
        f"5. Repeat from step 1 until evaluate says should_continue=false\n"
        f"6. Run `deep_research.py scan-finalize --workspace {workspace_arg}`\n"
        f"7. Run `deep_research.py plan --query {command_arg(args.query)} --workspace {workspace_arg}`\n"
    )
    return 0


def run_scan_next(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    return run_script("pre_research.py", ["next", "-w", str(layout.workspace)])


def run_scan_complete(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    extra_args = ["complete", args.task_id, "-w", str(layout.workspace)]
    if args.result:
        extra_args.extend(["--result", args.result])
    if getattr(args, "dispatch_id", None):
        extra_args.extend(["--dispatch-id", args.dispatch_id])
    return run_script("pre_research.py", extra_args)


def run_scan_evaluate(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    return run_script("pre_research.py", ["evaluate", "-w", str(layout.workspace)])


def run_scan_finalize(args: argparse.Namespace) -> int:
    layout = resolve_layout(args)
    return run_script("pre_research.py", ["finalize", "-w", str(layout.workspace)])


def run_all(args: argparse.Namespace) -> int:
    """Plan + prompt for research."""
    layout = resolve_layout(args)
    layout.workspace.mkdir(parents=True, exist_ok=True)

    rc = run_plan(args)
    if rc != 0:
        return rc

    workspace_arg = command_arg(layout.workspace)
    print(
        "\nPlan created. Now run your web/github/codebase subagents and write "
        f"findings to {layout.findings_dir}/. Then run:\n\n"
        f"  deep_research.py gaps --workspace {workspace_arg}\n"
        f"  deep_research.py merge --workspace {workspace_arg}\n"
        f"  deep_research.py report --workspace {workspace_arg}\n"
    )
    return 0


def main() -> int:
    os.environ["PYTHONIOENCODING"] = "utf-8"
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")

    parser = argparse.ArgumentParser(
        prog="deep_research",
        description="OpenCode Deep Research unified CLI",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    # plan
    plan_parser = subparsers.add_parser("plan", help="Generate a research plan")
    plan_parser.add_argument("--query", "-q", help="Research query")
    plan_parser.add_argument(
        "--brief", help="One JSON plan brief carrying query, template, mode, items, and fields"
    )
    plan_parser.add_argument("--context", "-c", default="", help="Additional research context")
    plan_parser.add_argument("--template", "-t", default=None, choices=["comparison", "survey", "technical", "custom"],
                            help="Report template (default: survey)")
    plan_parser.add_argument("--workspace", "-w", help="Public deliverable directory (new runs must not contain .omagents)")
    plan_parser.add_argument("--pre-research", help="Path to pre_research.json for generating items from landscape scan")
    plan_parser.add_argument("--mode", choices=["quick", "standard", "deep"], default=None, help="Bounded operation mode")
    plan_parser.add_argument("--max-loops", type=int, help="Override max_research_loops")
    plan_parser.add_argument("--batch-size", type=int, help="Override batch_size")
    plan_parser.add_argument("--items-per-agent", type=int, help="Maximum independent item assignments per child")
    plan_parser.add_argument("--search-tools", help="Comma-separated search tools (websearch,github,codegraph)")
    plan_parser.add_argument("--language", help="Report language (auto, en, zh, ja, ko)")
    plan_parser.set_defaults(func=run_plan)

    # add-items
    add_items_parser = subparsers.add_parser("add-items", help="Add research items to an existing plan")
    add_items_parser.add_argument("--items-json", required=True, help="JSON list of items to add")
    add_items_parser.add_argument("--workspace", "-w", help="Working directory")
    add_items_parser.set_defaults(func=run_add_items)

    # add-fields
    add_fields_parser = subparsers.add_parser("add-fields", help="Add research fields to an existing plan")
    add_fields_parser.add_argument("--fields-json", required=True, help="JSON list of fields to add")
    add_fields_parser.add_argument("--workspace", "-w", help="Working directory")
    add_fields_parser.set_defaults(func=run_add_fields)

    # merge
    merge_parser = subparsers.add_parser("merge", help="Merge findings into a single view")
    merge_parser.add_argument("--workspace", "-w", help="Working directory")
    merge_parser.set_defaults(func=run_merge)

    # gaps
    gaps_parser = subparsers.add_parser("gaps", help="Detect coverage gaps and propose new tasks")
    gaps_parser.add_argument("--workspace", "-w", help="Working directory")
    gaps_parser.set_defaults(func=run_gaps)

    # complete
    complete_parser = subparsers.add_parser(
        "complete", help="Validate findings and complete a durable research task"
    )
    complete_parser.add_argument("task_id", help="Task ID to complete")
    complete_parser.add_argument("--workspace", "-w", help="Working directory")
    complete_parser.add_argument("--dispatch-id", help="Expected active dispatch lease identity")
    ingestion = complete_parser.add_mutually_exclusive_group()
    ingestion.add_argument("--input", help="Read findings JSON from this file")
    ingestion.add_argument("--stdin", action="store_true", help="Read exactly one findings JSON object from stdin")
    complete_parser.set_defaults(func=run_complete)

    evidence_parser = subparsers.add_parser(
        "evidence",
        help="Compose canonical evidence from a compact payload and optionally complete the lease",
    )
    evidence_parser.add_argument("task_id", help="Research task ID")
    evidence_parser.add_argument("--workspace", "-w", help="Working directory")
    evidence_parser.add_argument("--input", required=True, help="Payload JSON file path, or - for stdin")
    evidence_parser.add_argument("--dispatch-id", help="Expected active dispatch lease identity")
    evidence_parser.add_argument("--complete", action="store_true", help="Complete the dispatched lease after validation")
    evidence_parser.add_argument("--search-calls", type=int, help="Actual web search call count")
    evidence_parser.add_argument("--fetch-calls", type=int, help="Actual fetch call count")
    evidence_parser.add_argument("--elapsed-seconds", type=float, help="Actual elapsed seconds for this task")
    evidence_parser.set_defaults(func=run_evidence)

    bind_parser = subparsers.add_parser("bind", help="Bind a native Job Board ID to a pending dispatch lease")
    bind_parser.add_argument("task_id", help="Research task ID")
    bind_parser.add_argument("--workspace", "-w", required=True, help="Working directory")
    bind_parser.add_argument("--dispatch-id", required=True, help="Pending dispatch identity")
    bind_parser.add_argument("--job-id", required=True, help="Native host Job Board ID")
    bind_parser.add_argument("--host-attempt-id", help="Expected prepared native attempt")
    bind_parser.add_argument("--registration", help="Trusted run registration JSON")
    bind_parser.set_defaults(func=run_bind)

    dispatch_action_parser = subparsers.add_parser(
        "dispatch-action", help="Build or reuse one immutable dispatch action snapshot"
    )
    dispatch_action_parser.add_argument("--workspace", "-w", required=True, help="Working directory")
    dispatch_action_parser.add_argument("--dispatch-id", required=True, help="Leased dispatch identity")
    plan_source = dispatch_action_parser.add_mutually_exclusive_group(required=True)
    plan_source.add_argument("--plan-input", help="Profile-owned sealed plan bytes")
    plan_source.add_argument("--plan-stdin", action="store_true", help="Read the sealed plan bytes once from stdin")
    dispatch_action_parser.add_argument("--lease-generation", type=int, default=1)
    dispatch_action_parser.add_argument("--registration", help="Trusted run registration JSON")
    dispatch_action_parser.set_defaults(func=run_dispatch_action)

    dispatch_prepare_parser = subparsers.add_parser(
        "dispatch-prepare", help="Mark the run-scoped lease prepared before the native call"
    )
    dispatch_prepare_parser.add_argument("--workspace", "-w", required=True, help="Working directory")
    dispatch_prepare_parser.add_argument("--dispatch-id", required=True, help="Leased dispatch identity")
    dispatch_prepare_parser.add_argument("--host-attempt-id", required=True, help="Trusted native attempt identity")
    dispatch_prepare_parser.add_argument("--plan-input", help="Profile-owned sealed plan bytes")
    dispatch_prepare_parser.add_argument("--lease-generation", type=int, default=1)
    dispatch_prepare_parser.add_argument("--registration", help="Trusted run registration JSON")
    dispatch_prepare_parser.set_defaults(func=run_dispatch_prepare)

    dispatch_starting_parser = subparsers.add_parser(
        "dispatch-starting", help="Conditionally enter the native start boundary"
    )
    dispatch_starting_parser.add_argument("--workspace", "-w", required=True, help="Working directory")
    dispatch_starting_parser.add_argument("--dispatch-id", required=True, help="Leased dispatch identity")
    dispatch_starting_parser.add_argument("--host-attempt-id", required=True, help="Trusted native attempt identity")
    dispatch_starting_parser.add_argument("--lease-generation", type=int, default=None)
    dispatch_starting_parser.add_argument("--registration", help="Trusted run registration JSON")
    dispatch_starting_parser.set_defaults(func=run_dispatch_starting)

    dispatch_parser = subparsers.add_parser(
        "dispatch", help="Lease the next batch for a registered run and emit its action"
    )
    dispatch_parser.add_argument("--workspace", "-w", required=True, help="Working directory")
    dispatch_plan_source = dispatch_parser.add_mutually_exclusive_group(required=True)
    dispatch_plan_source.add_argument("--plan-input", help="Profile-owned sealed plan bytes")
    dispatch_plan_source.add_argument("--plan-stdin", action="store_true", help="Read the sealed plan once from stdin")
    dispatch_parser.add_argument("--registration", help="Trusted run registration JSON")
    dispatch_parser.set_defaults(func=run_dispatch)

    dispatch_requeue_parser = subparsers.add_parser(
        "dispatch-requeue", help="Reconcile an authoritative native failure and open the next generation"
    )
    dispatch_requeue_parser.add_argument("--workspace", "-w", required=True, help="Working directory")
    dispatch_requeue_parser.add_argument("--dispatch-id", required=True, help="Leased dispatch identity")
    dispatch_requeue_parser.add_argument("--outcome", required=True, choices=["failed", "interrupted", "cancelled"])
    dispatch_requeue_parser.add_argument("--reason", required=True, help="Observed native terminal outcome")
    dispatch_requeue_parser.add_argument("--host-attempt-id", help="Native attempt that settled")
    dispatch_requeue_parser.add_argument("--registration", help="Trusted run registration JSON")
    dispatch_requeue_parser.set_defaults(func=run_dispatch_requeue)

    export_parser = subparsers.add_parser(
        "export-completion", help="Deterministically rebuild and stage one completion result"
    )
    export_parser.add_argument("--workspace", "-w", required=True, help="Working directory")
    export_parser.add_argument("--dispatch-id", required=True, help="Completed dispatch identity")
    export_plan_source = export_parser.add_mutually_exclusive_group(required=True)
    export_plan_source.add_argument("--plan-input", help="Profile-owned sealed plan bytes")
    export_plan_source.add_argument("--plan-stdin", action="store_true", help="Read the sealed plan bytes once from stdin")
    export_parser.add_argument("--staging-dir", required=True, help="Owner-reserved staging directory")
    export_parser.add_argument("--registration", help="Trusted run registration JSON")
    export_parser.set_defaults(func=run_export_completion)

    requeue_parser = subparsers.add_parser("requeue", help="Requeue only after an explicit native terminal/interrupted outcome")
    requeue_parser.add_argument("task_id", help="Research task ID")
    requeue_parser.add_argument("--workspace", "-w", required=True, help="Working directory")
    requeue_parser.add_argument("--dispatch-id", required=True, help="Reconciled dispatch identity")
    requeue_parser.add_argument("--outcome", required=True, choices=["failed", "interrupted", "cancelled"])
    requeue_parser.add_argument("--reason", required=True, help="Observed native outcome and reason")
    requeue_parser.add_argument("--pre", action="store_true", help="Requeue a discovery task in the pre-research queue")
    requeue_parser.set_defaults(func=run_requeue)

    # validate
    validate_parser = subparsers.add_parser("validate", help="Validate a findings file against the plan")
    validate_parser.add_argument("--task-id", required=True, help="Task ID whose findings to validate")
    validate_parser.add_argument("--workspace", "-w", help="Working directory")
    validate_parser.set_defaults(func=run_validate)

    # report
    report_parser = subparsers.add_parser("report", help="Generate the Markdown report from findings")
    report_parser.add_argument("--workspace", "-w", help="Working directory")
    report_parser.add_argument("--plan", "-p", help="Path to a custom plan.json")
    report_parser.add_argument("--polish", action="store_true",
                               help="After generating, prepare for LLM polishing (backup raw, output instructions)")
    report_parser.set_defaults(func=run_report_with_polish)

    # polish
    polish_parser = subparsers.add_parser("polish", help="Prepare existing report for LLM polishing")
    polish_parser.add_argument("--workspace", "-w", help="Working directory")
    polish_parser.set_defaults(func=run_polish)

    # audit
    audit_parser = subparsers.add_parser("audit", help="Audit evidence, or the final narrative with --final")
    audit_parser.add_argument("--final", action="store_true", help="Validate final citations, sections, charts, and checkpoint")
    audit_parser.add_argument("--workspace", "-w", help="Working directory")
    audit_parser.set_defaults(func=run_audit)

    # package
    package_parser = subparsers.add_parser("package", help="Generate artifact package manifest")
    package_parser.add_argument("--workspace", "-w", help="Working directory")
    package_parser.set_defaults(func=run_package)

    # provenance
    provenance_parser = subparsers.add_parser("provenance", help="View provenance log")
    provenance_parser.add_argument("--workspace", "-w", help="Working directory")
    provenance_parser.add_argument("--format", "-f", default="summary",
                                  choices=["summary", "json", "timeline"])
    provenance_parser.set_defaults(func=run_provenance)

    # status
    status_parser = subparsers.add_parser("status", help="Check orchestration status")
    status_parser.add_argument("--workspace", "-w", help="Working directory")
    status_parser.set_defaults(func=run_status)

    # run-all
    runall_parser = subparsers.add_parser("run-all", help="Run full research pipeline (with pause/resume)")
    runall_parser.add_argument("--query", "-q", help="Research query (required for first run)")
    runall_parser.add_argument(
        "--brief", help="One JSON plan brief carrying query, template, mode, items, and fields"
    )
    runall_parser.add_argument("--template", "-t", default=None,
                              choices=["comparison", "survey", "technical", "custom"],
                              help="Report template (new run only)")
    runall_parser.add_argument("--workspace", "-w", help="Working directory")
    runall_parser.add_argument("--resume", action="store_true", help="Resume from last checkpoint")
    runall_parser.add_argument("--skip-pre-research", action="store_true",
                              help="Skip landscape discovery even when currency requires it")
    runall_parser.add_argument("--discover", action="store_true", help="Force landscape discovery")
    runall_parser.add_argument("--mode", choices=["auto", "quick", "standard", "deep"], default=None,
                              help="Adaptive or explicit bounded operation mode (new run only)")
    runall_parser.add_argument("--search-tools", help="Comma-separated source selections (new run only)")
    runall_parser.add_argument("--items-per-agent", type=int, help="Assignments per child (new run only)")
    runall_parser.add_argument("--polish", action="store_true", help="Pause for optional narrative polishing before final validation (new run only)")
    runall_parser.set_defaults(func=run_pipeline)

    # scan (pre-research)
    scan_parser = subparsers.add_parser("scan", help="Initialize pre-research landscape scan")
    scan_parser.add_argument("--query", "-q", required=True, help="Research query")
    scan_parser.add_argument("--workspace", "-w", help="Working directory")
    scan_parser.add_argument("--max-loops", type=int, default=2, help="Max pre-research loops")
    scan_parser.set_defaults(func=run_scan)

    # scan-next
    scan_next_parser = subparsers.add_parser("scan-next", help="Get next pre-research task")
    scan_next_parser.add_argument("--workspace", "-w", help="Working directory")
    scan_next_parser.set_defaults(func=run_scan_next)

    # scan-complete
    scan_complete_parser = subparsers.add_parser("scan-complete", help="Complete a pre-research task")
    scan_complete_parser.add_argument("task_id", help="Task ID to complete")
    scan_complete_parser.add_argument("--result", "-r", default="", help="Completion result")
    scan_complete_parser.add_argument("--dispatch-id", help="Expected active dispatch lease identity")
    scan_complete_parser.add_argument("--workspace", "-w", help="Working directory")
    scan_complete_parser.set_defaults(func=run_scan_complete)

    # scan-evaluate
    scan_eval_parser = subparsers.add_parser("scan-evaluate", help="Evaluate pre-research coverage")
    scan_eval_parser.add_argument("--workspace", "-w", help="Working directory")
    scan_eval_parser.set_defaults(func=run_scan_evaluate)

    # scan-finalize
    scan_finalize_parser = subparsers.add_parser("scan-finalize", help="Finalize pre-research into pre_research.json")
    scan_finalize_parser.add_argument("--workspace", "-w", help="Working directory")
    scan_finalize_parser.set_defaults(func=run_scan_finalize)

    # run
    run_parser = subparsers.add_parser("run", help="Create plan and prompt for research")
    run_parser.add_argument("--query", "-q", required=True, help="Research query")
    run_parser.add_argument("--context", "-c", default="", help="Additional research context")
    run_parser.add_argument("--template", "-t", default="survey", choices=["comparison", "survey", "technical", "custom"],
                           help="Report template (default: survey)")
    run_parser.add_argument("--workspace", "-w", help="Working directory")
    run_parser.set_defaults(func=run_all)

    for command_parser in subparsers.choices.values():
        if not any(action.dest == "registration" for action in command_parser._actions):
            command_parser.add_argument(
                "--registration", help="Trusted research registration continuation"
            )

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except LayoutError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)
