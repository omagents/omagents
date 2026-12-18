#!/usr/bin/env python3
"""Pre-research landscape scan for deep-research.

Uses the shared loop_engine to iteratively scan the current landscape
before generating a research plan. This ensures items are based on
real-world, up-to-date data rather than stale model knowledge.

Subcommands:
    init      Initialize pre-research loop with broad search tasks
    next      Get next pending pre-research task (outputs JSON or null)
    complete  Mark a task complete (reads agent-written findings)
    evaluate  Check if pre-research should continue (adds tasks if needed)
    finalize  Merge all pre-findings into pre_research.json
    status    Print pre-research loop status
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from layout import LayoutError, ResearchLayout, checkpoint_workspace_matches
from plan import MODE_BUDGETS
import triggers
from validate import _validate_usage

SKILL_DIR = Path(__file__).resolve().parent.parent
LOOP_ENGINE = SKILL_DIR.parent / "_shared" / "scripts" / "loop_engine.py"

_LOOP_ENGINE_SPEC = importlib.util.spec_from_file_location(
    "omagents_pre_research_loop_engine", LOOP_ENGINE
)
_LOOP_ENGINE_MODULE = importlib.util.module_from_spec(_LOOP_ENGINE_SPEC)
_LOOP_ENGINE_SPEC.loader.exec_module(_LOOP_ENGINE_MODULE)
LoopEngineError = _LOOP_ENGINE_MODULE.LoopEngineError
validate_loop_state = _LOOP_ENGINE_MODULE.validate_state

DEFAULT_MAX_PRE_LOOPS = 2
DEFAULT_MIN_CANDIDATES = 5
DEFAULT_MIN_SOURCES = 3


def _current_date_string() -> str:
    """Return a human-readable current date for search context injection.

    Example: 'July 2026'
    """
    now = datetime.now(timezone.utc)
    return now.strftime("%B %Y")


def _current_year() -> str:
    """Return the current year as a string."""
    return str(datetime.now(timezone.utc).year)


def _currency_required(query: str) -> bool:
    return triggers.requires_currency(query)


def _search_context() -> str:
    """Build a search context string with the current date.

    This is injected into task descriptions so the agent searches for
    the most recent information rather than relying on training data.
    """
    return f"Current date: {_current_date_string()}. Search for the latest information available as of {_current_year()}."


def _run_loop(cmd: list[str], layout: ResearchLayout) -> str:
    """Run a checked loop command from the canonical project root."""
    result = subprocess.run(
        cmd,
        capture_output=True,
        encoding="utf-8",
        check=False,
        cwd=layout.project_root,
    )
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip()
        suffix = f": {detail}" if detail else ""
        raise LayoutError(
            f"Pre-research loop command failed with exit code "
            f"{result.returncode}{suffix}"
        )
    return (result.stdout or "").strip()


def _atomic_write_json(path: Path, value: dict[str, Any]) -> None:
    """Atomically replace JSON using a temporary file in the same directory."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as temporary:
            temporary_path = Path(temporary.name)
            json.dump(value, temporary, indent=2, ensure_ascii=False)
            temporary.flush()
            os.fsync(temporary.fileno())
        _LOOP_ENGINE_MODULE.atomic_replace(temporary_path, path)
        temporary_path = None
    finally:
        if temporary_path is not None:
            try:
                _LOOP_ENGINE_MODULE.atomic_unlink(temporary_path)
            except FileNotFoundError:
                pass


def save_state(layout: ResearchLayout, state: dict[str, Any]) -> None:
    _atomic_write_json(layout.pre_research_state_path, state)


def _pre_findings_path(layout: ResearchLayout, task_id: str) -> Path:
    """Resolve one direct child of the canonical pre-findings directory."""
    if (
        not isinstance(task_id, str)
        or not task_id.strip()
        or task_id in {".", ".."}
        or "/" in task_id
        or "\\" in task_id
        or Path(task_id).drive
        or Path(task_id).is_absolute()
    ):
        raise LayoutError(f"Invalid pre-research task ID for findings path: {task_id!r}")
    directory = layout.pre_findings_dir
    candidate = directory / f"{task_id}.json"
    try:
        resolved_directory = directory.resolve()
        resolved_candidate = candidate.resolve()
        if resolved_candidate.parent != resolved_directory:
            raise LayoutError(
                f"Pre-research findings path escapes its canonical directory: {candidate}"
            )
    except (OSError, ValueError) as exc:
        raise LayoutError(
            f"Invalid pre-research findings path for task {task_id!r}: {exc}"
        ) from exc
    return candidate


def _load_validated_pre_findings(
    layout: ResearchLayout, task_id: str, mode: str | None = "standard"
) -> dict[str, Any]:
    """Require matching pre-findings, explicit empty outcomes, and mode budgets."""
    path = _pre_findings_path(layout, task_id)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise LayoutError(f"Pre-research findings not found: {path}") from exc
    except (OSError, json.JSONDecodeError) as exc:
        raise LayoutError(f"Pre-research findings are unreadable: {path}: {exc}") from exc
    if not isinstance(data, dict):
        raise LayoutError(f"Pre-research findings must be a JSON object: {path}")
    if not isinstance(data.get("task_id"), str) or data["task_id"] != task_id:
        raise LayoutError(
            f"Pre-research findings task_id must equal {task_id!r}: {path}"
        )
    if not isinstance(data.get("candidates"), list) or any(
        not isinstance(candidate, dict) for candidate in data["candidates"]
    ):
        raise LayoutError("Pre-research candidates must be an array of objects")
    if not isinstance(data.get("sources"), list) or any(
        not isinstance(source, str) for source in data["sources"]
    ):
        raise LayoutError("Pre-research sources must be an array of strings")
    if not isinstance(data.get("summary"), str):
        raise LayoutError("Pre-research summary must be a string")

    candidate_names: set[str] = set()
    for index, candidate in enumerate(data["candidates"]):
        name = candidate.get("name")
        if not isinstance(name, str) or not name.strip():
            raise LayoutError(f"Pre-research candidate {index} requires a non-blank name")
        identity = name.strip().casefold()
        if identity in candidate_names:
            raise LayoutError(f"Duplicate pre-research candidate name: {name.strip()!r}")
        candidate_names.add(identity)
        if "source" in candidate and (
            not isinstance(candidate["source"], str) or not candidate["source"].strip()
        ):
            raise LayoutError(f"Pre-research candidate {index} has a blank source")
    source_identities = [source.strip() for source in data["sources"]]
    if any(not source for source in source_identities):
        raise LayoutError("Pre-research sources must be non-blank strings")
    if len(set(source_identities)) != len(source_identities):
        raise LayoutError("Duplicate pre-research sources are not valid coverage")

    source_references = set(data["sources"])
    source_references.update(
        candidate["source"].strip()
        for candidate in data["candidates"]
        if isinstance(candidate.get("source"), str) and candidate["source"].strip()
    )
    if (data["candidates"] or data["sources"]) and not source_references:
        raise LayoutError("Completed pre-research evidence requires at least one source reference")

    empty = not data["candidates"] and not data["sources"]
    outcome = data.get("outcome")
    if "outcome" in data and (
        not isinstance(outcome, dict)
        or outcome.get("status") not in {"completed", "no_evidence"}
    ):
        raise LayoutError("Pre-research outcome must be an object with status completed or no_evidence")
    if empty:
        if not isinstance(outcome, dict) or outcome.get("status") != "no_evidence":
            raise LayoutError(
                "Empty pre-research evidence requires an explicit no_evidence outcome"
            )
        if not isinstance(outcome.get("reason"), str) or not outcome["reason"].strip():
            raise LayoutError("Pre-research no_evidence requires a reason")
        queries = outcome.get("attempted_queries")
        if (
            not isinstance(queries, list)
            or not queries
            or any(not isinstance(query, str) or not query.strip() for query in queries)
        ):
            raise LayoutError("Pre-research no_evidence requires attempted_queries")
    elif isinstance(outcome, dict) and outcome.get("status") == "no_evidence":
        raise LayoutError("Pre-research no_evidence cannot include candidates or sources")

    if mode is not None:
        if mode not in MODE_BUDGETS:
            raise LayoutError(f"Invalid pre-research mode: {mode}")
        result = {"valid": True, "errors": [], "warnings": []}
        _validate_usage(data, {"config": {"budgets": MODE_BUDGETS[mode]}}, result)
        if len(source_references) > MODE_BUDGETS[mode]["max_sources"]:
            result["errors"].append(
                f"Pre-research source count {len(source_references)} exceeds "
                f"{MODE_BUDGETS[mode]['max_sources']}"
            )
        if result["errors"]:
            raise LayoutError("; ".join(result["errors"]))
    return data


def _load_pre_research_state(layout: ResearchLayout) -> dict[str, Any] | None:
    """Read and validate optional pre-research state before using or mutating it."""
    state_path = layout.pre_research_state_path
    if not state_path.exists():
        return None
    if not state_path.is_file():
        raise LayoutError(f"Pre-research checkpoint is not a regular file: {state_path}")
    try:
        state = json.loads(state_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise LayoutError(
            f"Pre-research checkpoint is unreadable: {state_path}: {exc}"
        ) from exc
    if not isinstance(state, dict):
        raise LayoutError(
            f"Pre-research checkpoint must contain an object: {state_path}"
        )
    if "phase" in state and (
        not isinstance(state["phase"], str) or not state["phase"].strip()
    ):
        raise LayoutError(f"Pre-research checkpoint has an invalid phase: {state_path}")
    for marker in ("initialized", "finalized"):
        if marker in state and type(state[marker]) is not bool:
            raise LayoutError(
                f"Pre-research checkpoint {marker} marker must be a boolean: {state_path}"
            )
    if not checkpoint_workspace_matches(state, layout.workspace, layout.project_root):
        raise LayoutError(
            f"Pre-research checkpoint workspace does not match "
            f"{layout.workspace}: {state_path}"
        )
    return state


def _valid_consolidated_handoff(layout: ResearchLayout) -> dict[str, Any] | None:
    """Recognize only the old writer's complete consolidated output shape."""
    output_path = layout.pre_research_path
    if not output_path.exists() or not output_path.is_file():
        return None
    try:
        output = json.loads(output_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(output, dict):
        return None
    if not isinstance(output.get("candidates"), list) or any(
        not isinstance(candidate, dict) for candidate in output["candidates"]
    ):
        return None
    if not isinstance(output.get("sources"), list) or any(
        not isinstance(source, str) for source in output["sources"]
    ):
        return None
    if not isinstance(output.get("summary"), str):
        return None
    return output


def initialization_required(layout: ResearchLayout, query: str) -> bool:
    """Retry absent initialization, or adopt a validated legacy handoff safely."""
    state = _load_pre_research_state(layout)
    queue_path = layout.loop_state_path(pre=True)

    if (
        state is not None
        and not state.get("finalized")
        and not os.path.lexists(queue_path)
        and _valid_consolidated_handoff(layout) is not None
    ):
        # The original writer committed output and reset the queue but had no
        # finalized marker. Its interrupted planning checkpoint is already a
        # durable handoff, so adopt it rather than repeating pre-1.
        recovered = dict(state)
        recovered.setdefault("phase", "pre_research")
        recovered.setdefault("query", query)
        recovered.setdefault("max_pre_loops", DEFAULT_MAX_PRE_LOOPS)
        recovered.setdefault("mode", "standard")
        recovered.setdefault("workspace", str(layout.workspace))
        recovered.setdefault("started_at", datetime.now(timezone.utc).isoformat())
        recovered["initialized"] = True
        recovered["finalized"] = True
        recovered.setdefault(
            "finalized_at", datetime.now(timezone.utc).isoformat()
        )
        save_state(layout, recovered)
        return False

    if state and (state.get("initialized") or state.get("finalized")):
        return False

    if not os.path.lexists(queue_path):
        return True

    # A valid pre-marker queue is legacy work, not permission to reset it.
    # The checked status read rejects missing, corrupt, and malformed queues.
    _run_loop([
        sys.executable,
        str(LOOP_ENGINE),
        "status",
        layout.loop_skill(pre=True),
    ], layout)
    recovered = dict(state) if state is not None else {}
    recovered.setdefault("phase", "pre_research")
    recovered.setdefault("query", query)
    recovered.setdefault("max_pre_loops", DEFAULT_MAX_PRE_LOOPS)
    recovered.setdefault("workspace", str(layout.workspace))
    recovered.setdefault("started_at", datetime.now(timezone.utc).isoformat())
    recovered["initialized"] = True
    recovered.setdefault("finalized", False)
    save_state(layout, recovered)
    return False


def _workspace_pre_findings_dir(workspace: Path) -> Path:
    d = ResearchLayout.resolve(workspace).pre_findings_dir
    d.mkdir(parents=True, exist_ok=True)
    return d


def _load_pre_findings(
    workspace: Path, mode: str | None = "standard"
) -> list[dict[str, Any]]:
    """Validate every durable discovery object before counting its coverage."""
    layout = ResearchLayout.resolve(workspace)
    directory = layout.pre_findings_dir
    if not directory.exists():
        return []
    findings: list[dict[str, Any]] = []
    for path in sorted(directory.glob("*.json")):
        findings.append(_load_validated_pre_findings(layout, path.stem, mode=mode))
    return findings


def cmd_init(args: argparse.Namespace) -> int:
    """Initialize the pre-research loop with a broad search task."""
    workspace = Path(args.workspace)
    layout = ResearchLayout.resolve(workspace)
    _load_pre_research_state(layout)
    workspace.mkdir(parents=True, exist_ok=True)

    query = args.query
    max_loops = args.max_loops
    date_str = _current_date_string()
    description = (
        f"Current date: {date_str}. Search for current information about '{query}'. "
        "Identify relevant entities, versions, vendors/creators, and differentiators "
        "from recent primary sources; do not rely on training data."
        if _currency_required(query)
        else f"Map the landscape relevant to '{query}' without adding a current-year filter "
        "unless the query or a source requires it. Identify entities, vendors/creators, "
        "and differentiators from appropriate primary sources; do not rely on training data."
    )

    initial_tasks = [
        {
            "task_id": "pre-1",
            "focus": f"Broad landscape scan: {query}",
            "description": description,
            "iteration": 0,
        }
    ]

    task_json = json.dumps(initial_tasks, ensure_ascii=False)
    _run_loop([
        sys.executable,
        str(LOOP_ENGINE),
        "init",
        layout.loop_skill(pre=True),
        task_json,
    ], layout)

    state = {
        "phase": "pre_research",
        "query": query,
        "max_pre_loops": max_loops,
        "mode": getattr(args, "mode", "standard"),
        "workspace": str(layout.workspace),
        "started_at": datetime.now(timezone.utc).isoformat(),
        "initialized": True,
        "finalized": False,
    }
    save_state(layout, state)

    print(json.dumps({
        "action": "pre_research_initialized",
        "query": query,
        "max_loops": max_loops,
        "message": "Pre-research loop initialized. Run 'next' to get the first task.",
    }, indent=2, ensure_ascii=False))
    return 0


def cmd_next(args: argparse.Namespace) -> int:
    """Get the next pending pre-research task.

    Outputs just the task JSON (or null), consistent with loop_engine.
    The orchestrator wraps it with instructions.
    """
    layout = ResearchLayout.resolve(args.workspace)
    state = _load_pre_research_state(layout)
    if state and state.get("finalized"):
        print("null")
        return 0
    output = _run_loop([
        sys.executable,
        str(LOOP_ENGINE),
        "next",
        layout.loop_skill(pre=True),
    ], layout)
    if output == "null":
        print("null")
        return 0

    try:
        task = json.loads(output)
    except json.JSONDecodeError as exc:
        raise LayoutError(f"Pre-research loop returned malformed task JSON: {exc}") from exc
    if (
        not isinstance(task, dict)
        or not isinstance(task.get("task_id"), str)
        or not task["task_id"].strip()
    ):
        raise LayoutError("Pre-research loop returned an invalid task object")
    # Clean up loop_engine internal fields
    task.pop("id", None)
    task.pop("status", None)
    task.pop("attempts", None)

    print(json.dumps(task, ensure_ascii=False, indent=2))
    return 0


def cmd_complete(args: argparse.Namespace) -> int:
    """Mark a pre-research task complete."""
    result = args.result if args.result else "Pre-research search completed"
    layout = ResearchLayout.resolve(args.workspace)
    state = _load_pre_research_state(layout) or {}
    mode = state.get("mode") if state else None
    evidence = _load_validated_pre_findings(layout, args.task_id, mode=mode)
    from leases import complete_task

    outcome = "completed" if evidence.get("candidates") or evidence.get("sources") else "no_evidence"
    complete_task(
        layout,
        args.task_id,
        outcome=outcome,
        result=result,
        evidence_path=_pre_findings_path(layout, args.task_id),
        dispatch_id=getattr(args, "dispatch_id", None),
        require_lease=False,
        pre=True,
        max_seconds=MODE_BUDGETS[mode]["max_seconds"] if mode is not None else None,
        evidence=evidence,
        evidence_bytes=_pre_findings_path(layout, args.task_id).read_bytes(),
    )
    print(f"Pre-research task {args.task_id} completed with outcome {outcome}.")
    return 0


_PRE_TASK_ID = re.compile(r"pre-([1-9][0-9]*)")


def _durable_pre_loop_count(layout: ResearchLayout) -> int:
    """Derive the scheduled supplemental round from canonical durable rows."""
    queue_path = layout.loop_state_path(pre=True)
    try:
        queue = json.loads(queue_path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise LayoutError(f"Pre-research loop queue is missing: {queue_path}") from exc
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise LayoutError(
            f"Pre-research loop queue is unreadable: {queue_path}: {exc}"
        ) from exc
    try:
        validate_loop_state(queue)
    except LoopEngineError as exc:
        raise LayoutError(
            f"Pre-research loop queue is invalid: {queue_path}: {exc}"
        ) from exc

    scheduled_numbers: set[int] = set()
    for index, row in enumerate(queue["tasks"]):
        task_id = row.get("task_id")
        if not isinstance(task_id, str):
            continue
        match = _PRE_TASK_ID.fullmatch(task_id)
        if match is None:
            continue
        number = int(match.group(1))
        expected_iteration = number - 1
        # Old rows always carry iteration, but deriving it from an unambiguous
        # canonical ID keeps markerless legacy queues readable.
        iteration = row.get("iteration", expected_iteration)
        if type(iteration) is not int or iteration != expected_iteration:
            raise LayoutError(
                f"Pre-research task {task_id!r} at queue row {index} has "
                f"conflicting iteration {iteration!r}; expected {expected_iteration}"
            )
        scheduled_numbers.add(number)

    if scheduled_numbers:
        highest = max(scheduled_numbers)
        expected_numbers = set(range(1, highest + 1))
        if scheduled_numbers != expected_numbers:
            missing = sorted(expected_numbers - scheduled_numbers)
            raise LayoutError(
                "Pre-research queue has a non-contiguous scan schedule; "
                f"missing task numbers: {missing}"
            )
        return highest - 1
    return 0


def cmd_evaluate(args: argparse.Namespace) -> int:
    """Evaluate pre-research coverage and add tasks if needed."""
    workspace = Path(args.workspace)
    layout = ResearchLayout.resolve(workspace)
    state = _load_pre_research_state(layout)
    if state is None:
        print(json.dumps({"should_continue": False, "reason": "No pre-research state found"}))
        return 0
    if state.get("finalized"):
        print(json.dumps({
            "should_continue": False,
            "finalized": True,
            "reason": "Pre-research is already finalized",
        }))
        return 0

    max_loops = state.get("max_pre_loops", DEFAULT_MAX_PRE_LOOPS)

    durable_loop_count = _durable_pre_loop_count(layout)
    findings = _load_pre_findings(workspace, mode=state.get("mode"))

    all_candidates: list[dict[str, Any]] = []
    all_sources: list[str] = []
    seen_names: set[str] = set()
    for f in findings:
        for candidate in f.get("candidates", []):
            identity = candidate.get("name", "").strip().casefold()
            if identity and identity not in seen_names:
                seen_names.add(identity)
                all_candidates.append(candidate)
        for source in f.get("sources", []):
            identity = source.strip()
            if identity and identity not in all_sources:
                all_sources.append(identity)

    persisted_loop_count = state.get("loops_completed", 0)
    if type(persisted_loop_count) is not int or persisted_loop_count < 0:
        raise LayoutError("Pre-research loops_completed must be a non-negative integer")
    if durable_loop_count < persisted_loop_count:
        raise LayoutError(
            "Pre-research checkpoint loops_completed "
            f"{persisted_loop_count} is ahead of the durable queue schedule "
            f"{durable_loop_count}; refusing to regenerate or skip scans"
        )
    loop_count = durable_loop_count
    if loop_count > persisted_loop_count:
        # The old writer could commit a supplemental row and crash before its
        # counter replacement. Reconcile from queue identity/iteration rather
        # than adding that same terminal row again or treating null next as done.
        state["loops_completed"] = loop_count
        save_state(layout, state)

    min_candidates = args.min_candidates or DEFAULT_MIN_CANDIDATES
    min_sources = args.min_sources or DEFAULT_MIN_SOURCES

    reasons: list[str] = []
    should_continue = True

    if loop_count >= max_loops:
        should_continue = False
        reasons.append(f"Max pre-research loops ({max_loops}) reached")

    if len(all_candidates) < min_candidates:
        reasons.append(f"Only {len(all_candidates)} candidates found (need {min_candidates})")
    elif len(all_sources) < min_sources:
        reasons.append(f"Only {len(all_sources)} sources (need {min_sources})")
    else:
        should_continue = False
        reasons.append(f"Sufficient coverage: {len(all_candidates)} candidates from {len(all_sources)} sources")

    if should_continue and loop_count < max_loops:
        next_loop = loop_count + 1
        date_str = _current_date_string()
        new_task = {
            "task_id": f"pre-{next_loop + 1}",
            "focus": f"Targeted supplemental scan (loop {next_loop}): {state['query']}",
            "description": (
                f"Current date: {date_str}. Search for additional entities or updates for "
                f"'{state['query']}' using appropriately current sources. "
                if _currency_required(state["query"])
                else f"Search for additional relevant entities for '{state['query']}' "
                "without adding a current-year filter unless a source requires it. "
            ) + (
                f"Current candidates: {', '.join(c.get('name', '') for c in all_candidates[:10])}. "
                "Do not rely on training data."
            ),
            "iteration": next_loop,
        }
        _run_loop([
            sys.executable,
            str(LOOP_ENGINE),
            "add",
            layout.loop_skill(pre=True),
            json.dumps(new_task, ensure_ascii=False),
        ], layout)
        state["loops_completed"] = next_loop
        save_state(layout, state)
        reasons.append(f"Added targeted search task pre-{next_loop + 1}")

    print(json.dumps({
        "should_continue": should_continue,
        "loop_count": loop_count,
        "max_loops": max_loops,
        "candidate_count": len(all_candidates),
        "source_count": len(all_sources),
        "reasons": reasons,
    }, indent=2, ensure_ascii=False))
    return 0


def cmd_finalize(args: argparse.Namespace) -> int:
    """Write output, durable finalization state, then retryably reset the queue."""
    workspace = Path(args.workspace)
    layout = ResearchLayout.resolve(workspace)
    state = _load_pre_research_state(layout) or {}
    already_finalized = state.get("finalized", False)
    output_path = layout.pre_research_path
    pre_research: dict[str, Any] | None = None

    if already_finalized:
        try:
            existing = json.loads(output_path.read_text(encoding="utf-8"))
            if isinstance(existing, dict):
                pre_research = existing
        except (OSError, json.JSONDecodeError):
            # The explicit marker, not output-file existence, owns the phase.
            # Rebuild a missing or damaged payload before retrying the reset.
            pre_research = None

    if pre_research is None:
        findings = _load_pre_findings(workspace, mode=state.get("mode"))
        all_candidates: list[dict[str, Any]] = []
        all_sources: list[str] = []
        summaries: list[str] = []

        seen_names: set[str] = set()
        for f in findings:
            for c in f.get("candidates", []):
                name = c.get("name", "").strip()
                if name and name.lower() not in seen_names:
                    seen_names.add(name.lower())
                    all_candidates.append(c)
            for s in f.get("sources", []):
                if s not in all_sources:
                    all_sources.append(s)
            summary = f.get("summary", "")
            if summary:
                summaries.append(summary)

        pre_research = {
            "query": state.get("query", ""),
            "scanned_at": datetime.now(timezone.utc).isoformat(),
            "summary": " ".join(summaries) if summaries else "",
            "candidates": all_candidates,
            "sources": all_sources,
            "loops_completed": state.get("loops_completed", 0),
            "finding_count": len(findings),
            "outcomes": {
                str(f.get("task_id", "unknown")): f["outcome"]
                for f in findings if isinstance(f.get("outcome"), dict)
            },
        }
        _atomic_write_json(output_path, pre_research)

    if not already_finalized:
        # This atomic marker is the durable handoff boundary. The queue remains
        # available until both the output and marker have been committed.
        state["initialized"] = True
        state["finalized"] = True
        state["finalized_at"] = datetime.now(timezone.utc).isoformat()
        save_state(layout, state)

    _run_loop([
        sys.executable,
        str(LOOP_ENGINE),
        "reset",
        layout.loop_skill(pre=True),
    ], layout)

    candidates = pre_research.get("candidates", [])
    sources = pre_research.get("sources", [])
    print(json.dumps({
        "action": "pre_research_finalized",
        "output": str(output_path),
        "candidate_count": len(candidates),
        "source_count": len(sources),
        "candidates": [c.get("name", "") for c in candidates],
    }, indent=2, ensure_ascii=False))
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    """Print pre-research loop status."""
    layout = ResearchLayout.resolve(args.workspace)
    output = _run_loop([
        sys.executable,
        str(LOOP_ENGINE),
        "status",
        layout.loop_skill(pre=True),
    ], layout)
    print(output)
    return 0


def main() -> int:
    os.environ["PYTHONIOENCODING"] = "utf-8"
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")

    parser = argparse.ArgumentParser(description="Pre-research landscape scan for deep-research.")
    subparsers = parser.add_subparsers(dest="command", required=True)

    init_parser = subparsers.add_parser("init", help="Initialize pre-research loop")
    init_parser.add_argument("--query", "-q", required=True, help="Research query")
    init_parser.add_argument("--workspace", "-w", required=True, help="Workspace directory")
    init_parser.add_argument("--max-loops", type=int, default=DEFAULT_MAX_PRE_LOOPS, help="Max pre-research loops")
    init_parser.add_argument("--mode", choices=["quick", "standard", "deep"], default="standard")
    init_parser.set_defaults(func=cmd_init)

    next_parser = subparsers.add_parser("next", help="Get next pending task")
    next_parser.add_argument("--workspace", "-w", required=True, help="Workspace directory")
    next_parser.set_defaults(func=cmd_next)

    complete_parser = subparsers.add_parser("complete", help="Mark task complete")
    complete_parser.add_argument("task_id", help="Task ID to complete")
    complete_parser.add_argument("--result", "-r", default="", help="Completion result")
    complete_parser.add_argument("--dispatch-id", help="Expected active dispatch lease identity")
    complete_parser.add_argument("--workspace", "-w", required=True, help="Workspace directory")
    complete_parser.set_defaults(func=cmd_complete)

    eval_parser = subparsers.add_parser("evaluate", help="Evaluate coverage and add tasks if needed")
    eval_parser.add_argument("--workspace", "-w", required=True, help="Workspace directory")
    eval_parser.add_argument("--min-candidates", type=int, default=0, help="Override min candidates")
    eval_parser.add_argument("--min-sources", type=int, default=0, help="Override min sources")
    eval_parser.set_defaults(func=cmd_evaluate)

    finalize_parser = subparsers.add_parser("finalize", help="Merge findings into pre_research.json")
    finalize_parser.add_argument("--workspace", "-w", required=True, help="Workspace directory")
    finalize_parser.set_defaults(func=cmd_finalize)

    status_parser = subparsers.add_parser("status", help="Print loop status")
    status_parser.add_argument("--workspace", "-w", required=True, help="Workspace directory")
    status_parser.set_defaults(func=cmd_status)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except LayoutError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)
