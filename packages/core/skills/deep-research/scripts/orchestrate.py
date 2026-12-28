#!/usr/bin/env python3
"""Meta-orchestration for deep-research: pausable state machine.

Runs all Python-side phases automatically and pauses only when
subagent dispatch is needed. The agent calls `--resume` after
subagents complete.

Phases:
  0. optional discovery - Only for discovery/currency queries
  1. plan               - Bounded quick/standard/deep plan
  2. dispatch           - Leased children with explicit native outcomes
  3. gap_analysis       - Deterministic missing coverage only
  4. merging            - Merge findings
  5. auditing           - Evidence audit before synthesis
  6. reporting          - Cited report and manifest
  6b. polishing         - Optional narrative pause
  7. final_validation   - Citations, sections, charts, checkpoint
  8. packaging          - Artifact package
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from layout import LayoutError, ResearchLayout, checkpoint_workspace_matches
from leases import (
    active_leases,
    create_attempts,
    reconcile_completion_state,
    require_no_active_leases,
)
from plan import MODE_BUDGETS, RESEARCH_MODES, plan_from_brief
import triggers

SKILL_DIR = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = SKILL_DIR / "scripts"
LOOP_ENGINE = SKILL_DIR.parent / "_shared" / "scripts" / "loop_engine.py"
PRE_RESEARCH_SCRIPT = SCRIPTS_DIR / "pre_research.py"

_LOOP_ENGINE_SPEC = importlib.util.spec_from_file_location(
    "omagents_deep_research_loop_engine", LOOP_ENGINE
)
_LOOP_ENGINE_MODULE = importlib.util.module_from_spec(_LOOP_ENGINE_SPEC)
_LOOP_ENGINE_SPEC.loader.exec_module(_LOOP_ENGINE_MODULE)
LoopEngineError = _LOOP_ENGINE_MODULE.LoopEngineError
validate_loop_state = _LOOP_ENGINE_MODULE.validate_state


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def command_arg(value: str | Path) -> str:
    if os.name == "nt":
        return "'" + str(value).replace("'", "''") + "'"
    return shlex.quote(str(value))


def shell_name() -> str:
    return "powershell" if os.name == "nt" else "posix"


def resume_command(layout: ResearchLayout) -> dict[str, Any]:
    """Return the canonical, PATH-independent machine-readable resume command."""
    return {
        "executable": sys.executable,
        "args": [
            str(SCRIPTS_DIR / "deep_research.py"),
            "run-all",
            "--resume",
            "--workspace",
            str(layout.workspace),
        ],
    }


def legacy_resume_command(layout: ResearchLayout) -> dict[str, Any]:
    """Retain the former metadata separately for older consumers."""
    return {
        "executable": "deep_research.py",
        "args": ["run-all", "--resume", "--workspace", str(layout.workspace)],
    }


def _current_date_string() -> str:
    """Return a human-readable current date for search context injection."""
    return datetime.now(timezone.utc).strftime("%B %Y")


def _current_year() -> str:
    """Return the current year as a string."""
    return str(datetime.now(timezone.utc).year)


def run_script(script_name: str, extra_args: list[str]) -> int:
    cmd = [sys.executable, str(SCRIPTS_DIR / script_name), *extra_args]
    return subprocess.run(cmd, check=False).returncode


def _check_result(result: subprocess.CompletedProcess[str], action: str) -> None:
    """Raise a visible error instead of treating helper stdout as success."""
    if result.returncode == 0:
        return
    detail = (result.stderr or result.stdout or "").strip()
    suffix = f": {detail}" if detail else ""
    raise LayoutError(f"{action} failed with exit code {result.returncode}{suffix}")


def _run_capture(cmd: list[str], layout: ResearchLayout) -> str:
    """Run a checked command from the canonical project root and return stdout."""
    result = subprocess.run(
        cmd,
        capture_output=True,
        encoding="utf-8",
        check=False,
        cwd=layout.project_root,
    )
    _check_result(result, "Pre-research helper")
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


def state_path(layout: ResearchLayout) -> Path:
    return layout.orchestration_state_path


def load_state(layout: ResearchLayout) -> dict[str, Any] | None:
    path = state_path(layout)
    if not path.exists() or not path.is_file():
        return None
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if (
        not isinstance(state, dict)
        or not isinstance(state.get("phase"), str)
        or not state["phase"].strip()
    ):
        return None
    if not checkpoint_workspace_matches(
        state, layout.workspace, layout.project_root
    ):
        raise LayoutError(
            f"Orchestration checkpoint workspace does not match "
            f"{layout.workspace}: {path}"
        )
    return state


def save_state(layout: ResearchLayout, state: dict[str, Any]) -> None:
    _atomic_write_json(state_path(layout), state)


# ---------------------------------------------------------------------------
# Loop engine helpers
# ---------------------------------------------------------------------------

def _research_batch_size(plan: dict[str, Any]) -> int:
    """Require a usable dispatch batch size before queue decisions."""
    batch_size = plan.get("config", {}).get("batch_size", 3)
    if type(batch_size) is not int or batch_size < 1:
        raise LayoutError(
            "Research plan config batch_size must be a positive non-Boolean integer"
        )
    budgets = plan.get("config", {}).get("budgets")
    if isinstance(budgets, dict):
        max_children = budgets.get("max_children")
        if type(max_children) is not int or max_children < 1:
            raise LayoutError("Research plan max_children must be a positive integer")
        if batch_size > max_children:
            raise LayoutError("Research plan batch_size cannot exceed max_children")
    return batch_size


def _research_items_per_agent(plan: dict[str, Any]) -> int:
    """Require the assignment grouping cap before recovery or lease writes."""
    items_per_agent = plan.get("config", {}).get("items_per_agent", 1)
    if type(items_per_agent) is not int or items_per_agent < 1:
        raise LayoutError("Research plan items_per_agent must be a positive integer")
    return items_per_agent


def _read_research_queue(queue_path: Path) -> dict[str, Any]:
    """Read and authoritatively validate one exact durable queue snapshot."""
    try:
        state = json.loads(queue_path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise LayoutError(f"Research loop queue is missing: {queue_path}") from exc
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise LayoutError(f"Research loop queue is unreadable: {queue_path}: {exc}") from exc
    try:
        # Use the shared engine's read contract, including its deliberate legacy
        # alias behavior. Validation refreshes stats only in this parsed snapshot.
        validate_loop_state(state)
    except LoopEngineError as exc:
        raise LayoutError(
            f"Research loop queue is invalid: {queue_path}: {exc}"
        ) from exc
    return state


def get_pending_tasks(layout: ResearchLayout) -> list[dict[str, Any]]:
    """Read the complete pending set from the durable loop queue.

    `loop_engine.py next` is a read-only single-task view, so invoking it
    repeatedly without completing a task would return the same row repeatedly.
    Batch selection is deliberately separate: an empty batch must never be
    interpreted as proof that this complete pending set has drained.
    """
    queue_path = layout.loop_state_path()
    state = _read_research_queue(queue_path)
    tasks = state["tasks"]
    for index, task in enumerate(tasks):
        task_id = task.get("task_id")
        if not isinstance(task_id, str) or not task_id.strip():
            raise LayoutError(
                f"Research loop queue is invalid: {queue_path}: task row {index} requires a non-empty string task_id"
            )
    return [task for task in tasks if task["status"] == "pending"]


def init_loop_engine(tasks: list[dict[str, Any]], layout: ResearchLayout) -> None:
    """Initialize the loop engine with research tasks."""
    task_list = [
        {
            "task_id": t["id"],
            "type": t.get("type", "web"),
            "item_id": t.get("item_id", ""),
            "field_ids": t.get("field_ids", []),
            "focus": t.get("focus", ""),
            "description": t.get("focus", ""),
        }
        for t in tasks
    ]
    result = subprocess.run(
        [sys.executable, str(LOOP_ENGINE), "init", layout.loop_skill(), json.dumps(task_list)],
        check=False,
        cwd=layout.project_root,
    )
    _check_result(result, "Research loop initialization")


def _gap_plan_definition(task: dict[str, Any]) -> str:
    """Compare stable plan definitions, excluding queue/runtime aliases."""
    definition = {
        key: value
        for key, value in task.items()
        if key not in {"status", "task_id"}
    }
    return json.dumps(definition, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


_GAP_TASK_ID = re.compile(r"task-r[0-9]+-[0-9]+")
_GAP_QUEUE_RUNTIME_FIELDS = frozenset(
    {
        "id", "status", "attempts", "result", "completed_at", "last_error", "error",
        "outcome", "evidence_path", "evidence_sha256", "dispatch_id", "requeued_at", "requeue_outcome",
    }
)


def _gap_queue_task(task: dict[str, Any]) -> dict[str, Any]:
    """Build a queue definition without replacing the engine's numeric id."""
    candidate = {
        "task_id": task["id"],
        "type": task.get("type", "web"),
        "item_id": task.get("item_id", ""),
        "field_ids": task.get("field_ids", []),
        "focus": task.get("focus", ""),
        "description": task.get("focus", ""),
    }
    if "iteration" in task:
        candidate["iteration"] = task["iteration"]
    return candidate


def _gap_queue_definition(task: dict[str, Any]) -> str:
    """Apply Task 1's stable-definition comparison without changing its engine."""
    definition = {
        key: value
        for key, value in task.items()
        if key not in _GAP_QUEUE_RUNTIME_FIELDS
    }
    return json.dumps(definition, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _gap_queue_snapshot(layout: ResearchLayout) -> list[dict[str, Any]] | None:
    """Read an existing queue for preflight; the checked add remains authoritative."""
    queue_path = layout.loop_state_path()
    if not queue_path.exists():
        # Retain the existing checked-add behavior for absent queues. There is no
        # queue definition to preflight; the shared engine reports a missing loop.
        return None
    if not queue_path.is_file():
        raise LayoutError(f"Research loop queue is not a regular file: {queue_path}")
    try:
        state = json.loads(queue_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise LayoutError(
            f"Research loop queue is unreadable: {queue_path}: {exc}"
        ) from exc
    if not isinstance(state, dict) or not isinstance(state.get("tasks"), list):
        raise LayoutError(
            f"Research loop queue is invalid: {queue_path}: expected a tasks array"
        )
    if any(not isinstance(task, dict) for task in state["tasks"]):
        raise LayoutError(
            f"Research loop queue is invalid: {queue_path}: task rows must be objects"
        )
    return state["tasks"]


def _preflight_gap_queue(
    new_tasks: list[dict[str, Any]],
    layout: ResearchLayout,
    *,
    strict_iteration: bool = False,
    require_existing: bool = False,
) -> set[str]:
    """Validate queue identity, returning legacy rows whose add can be skipped.

    This is a non-mutating snapshot check, not cross-file atomicity. Every actual
    handoff still uses Task 1's `add`, which locks, reloads, validates, and
    atomically writes the queue. A concurrent change after this preflight can
    therefore still make that checked add fail after the additive plan commit.
    """
    queue_tasks = _gap_queue_snapshot(layout)
    if queue_tasks is None:
        if require_existing and new_tasks:
            raise LayoutError("Scheduled gap tasks require an existing research queue")
        return set()

    owners: dict[str, int] = {}
    numeric_owners: dict[int, int] = {}
    alias_owners: dict[str, int] = {}
    for index, task in enumerate(queue_tasks):
        numeric_id = task.get("id")
        if type(numeric_id) is not int or numeric_id < 1:
            raise LayoutError(
                f"Research loop queue task row {index} requires a positive integer id"
            )
        if numeric_id in numeric_owners:
            raise LayoutError(
                f"Research queue numeric id {numeric_id!r} is ambiguous at row {index}"
            )
        numeric_owners[numeric_id] = index
        aliases = {str(numeric_id)}
        if "task_id" in task:
            task_id = task["task_id"]
            if not isinstance(task_id, str) or not task_id.strip():
                raise LayoutError(
                    f"Research loop queue task row {index} requires a non-empty string task_id"
                )
            if task_id in owners:
                raise LayoutError(
                    f"Gap task {task_id!r} is ambiguous in the research queue"
                )
            owners[task_id] = index
            aliases.add(task_id)
        for alias in aliases:
            previous = alias_owners.get(alias)
            if previous is not None and previous != index:
                raise LayoutError(
                    f"Research queue identifier alias {alias!r} is ambiguous "
                    f"between rows {previous} and {index}"
                )
            alias_owners[alias] = index

    # Simulate only the engine's identifier assignments in memory. This catches
    # both string/numeric aliases and aliases created by a later task in the batch.
    simulated_tasks = list(queue_tasks)
    legacy_equal: set[str] = set()
    next_numeric_id = max(numeric_owners, default=0) + 1
    for task in new_tasks:
        candidate = _gap_queue_task(task)
        task_id = candidate["task_id"]
        match_index = owners.get(task_id)
        if match_index is not None:
            existing = simulated_tasks[match_index]
            if _gap_queue_definition(existing) != _gap_queue_definition(candidate):
                legacy_candidate = dict(candidate)
                legacy_candidate.pop("iteration", None)
                if (
                    strict_iteration
                    or "iteration" in existing
                    or _gap_queue_definition(existing)
                    != _gap_queue_definition(legacy_candidate)
                ):
                    raise LayoutError(
                        f"Gap task {task_id!r} conflicts with an existing queue task "
                        "with a different definition"
                    )
                # Pre-Task-4 rows omitted iteration. Their complete plan identity
                # is still recoverable, but the old queue bytes remain authoritative.
                legacy_equal.add(task_id)
            elif any(
                key in existing
                for key in ("outcome", "evidence_path", "dispatch_id", "requeued_at", "requeue_outcome")
            ):
                # The shared engine's generic definition comparison predates
                # Deep Research's additive execution/lease metadata.
                legacy_equal.add(task_id)
            continue

        if require_existing:
            raise LayoutError(
                f"Scheduled gap task {task_id!r} is missing from the research queue"
            )
        numeric_id = next_numeric_id
        next_numeric_id += 1
        new_aliases = {str(numeric_id), task_id}
        for index, existing in enumerate(simulated_tasks):
            existing_aliases = {str(existing["id"])}
            if existing.get("task_id") is not None:
                existing_aliases.add(existing["task_id"])
            collisions = new_aliases & existing_aliases
            if collisions:
                alias = sorted(collisions)[0]
                raise LayoutError(
                    f"Gap task {task_id!r} is ambiguous: identifier alias {alias!r} "
                    f"would be shared with research queue row {index}"
                )
        simulated_tasks.append({**candidate, "id": numeric_id})
        owners[task_id] = len(simulated_tasks) - 1

    return legacy_equal


def _merge_gap_plan_tasks(
    plan: dict[str, Any], new_tasks: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Return plan tasks extended only by unique, equivalent definitions."""
    existing_tasks = plan.get("tasks", [])
    if not isinstance(existing_tasks, list) or any(
        not isinstance(task, dict) for task in existing_tasks
    ):
        raise LayoutError("Research plan tasks must be an array of objects")

    planned_tasks = list(existing_tasks)
    for task in new_tasks:
        if not isinstance(task, dict):
            raise LayoutError("Gap task definitions must be objects")
        task_id = task.get("id")
        if not isinstance(task_id, str) or not task_id.strip():
            raise LayoutError("Gap task definitions require a non-empty string id")
        candidate = {key: value for key, value in task.items() if key != "task_id"}
        matches = [task for task in planned_tasks if task.get("id") == task_id]
        if len(matches) > 1:
            raise LayoutError(f"Gap task {task_id!r} is ambiguous in the research plan")
        if matches:
            if _gap_plan_definition(matches[0]) != _gap_plan_definition(candidate):
                raise LayoutError(
                    f"Gap task {task_id!r} conflicts with an existing plan task "
                    "with a different definition"
                )
            continue
        planned_tasks.append(candidate)
    return planned_tasks


def _validate_plan_task_cap(plan: dict[str, Any], planned_tasks: list[dict[str, Any]]) -> None:
    budgets = plan.get("config", {}).get("budgets", {})
    if not isinstance(budgets, dict) or "max_tasks" not in budgets:
        return
    max_tasks = budgets["max_tasks"]
    if type(max_tasks) is not int or max_tasks < 1:
        raise LayoutError("Research plan max_tasks must be a positive integer")
    if len(planned_tasks) > max_tasks:
        raise LayoutError(
            f"Scheduled gap tasks exceed config.budgets.max_tasks: "
            f"{len(planned_tasks)} > {max_tasks}"
        )


def add_gap_tasks(
    new_tasks: list[dict[str, Any]],
    layout: ResearchLayout,
    *,
    strict_iteration: bool = False,
) -> None:
    """Persist gap identities in the plan before reconciling their queue rows."""
    if not new_tasks:
        return

    plan = _research_plan(layout)
    existing_tasks = plan.get("tasks", [])
    planned_tasks = _merge_gap_plan_tasks(plan, new_tasks)
    _validate_plan_task_cap(plan, planned_tasks)

    # Validate both sides of the current handoff before committing either one.
    legacy_equal = _preflight_gap_queue(
        new_tasks, layout, strict_iteration=strict_iteration
    )
    if len(planned_tasks) != len(existing_tasks):
        _atomic_write_json(layout.plan_path, {**plan, "tasks": planned_tasks})

    for task in new_tasks:
        if task["id"] in legacy_equal:
            continue
        task_json = json.dumps(_gap_queue_task(task))
        result = subprocess.run(
            [sys.executable, str(LOOP_ENGINE), "add", layout.loop_skill(), task_json],
            check=False,
            cwd=layout.project_root,
        )
        _check_result(result, f"Adding research task {task['id']}")


def _plan_metadata(plan: dict[str, Any]) -> dict[str, Any]:
    metadata = plan.get("metadata", {})
    if not isinstance(metadata, dict):
        raise LayoutError("Research plan metadata must be an object")
    return metadata


def _research_loops_completed(plan: dict[str, Any]) -> int:
    completed = _plan_metadata(plan).get("research_loops_completed", 0)
    if type(completed) is not int or completed < 0:
        raise LayoutError(
            "Research plan metadata research_loops_completed must be a "
            "non-negative integer"
        )
    return completed


def _validate_gap_task_definition(
    task: dict[str, Any], plan: dict[str, Any], round_number: int
) -> None:
    """Validate one complete plan-side definition for a scheduled gap round."""
    if not isinstance(task, dict):
        raise LayoutError("Gap task definitions must be objects")
    task_id = task.get("id")
    if not isinstance(task_id, str) or re.fullmatch(
        rf"task-r{round_number}-[1-9][0-9]*", task_id
    ) is None:
        raise LayoutError(
            f"Gap task id {task_id!r} does not belong to scheduled round "
            f"{round_number}"
        )
    if task.get("type") not in {"web", "github", "codebase"}:
        raise LayoutError(f"Gap task {task_id!r} has an invalid type")
    item_id = task.get("item_id")
    items = plan.get("items", [])
    if not isinstance(items, list) or any(not isinstance(item, dict) for item in items):
        raise LayoutError("Research plan items must be an array of objects")
    if not isinstance(item_id, str) or not item_id or not any(
        item.get("id") == item_id for item in items
    ):
        raise LayoutError(f"Gap task {task_id!r} references an unknown item_id")
    field_ids = task.get("field_ids")
    if (
        not isinstance(field_ids, list)
        or not field_ids
        or any(not isinstance(field_id, str) or not field_id for field_id in field_ids)
        or len(set(field_ids)) != len(field_ids)
    ):
        raise LayoutError(
            f"Gap task {task_id!r} field_ids must be a non-empty array of unique strings"
        )
    fields = plan.get("fields", [])
    if not isinstance(fields, list) or any(
        not isinstance(field, dict) for field in fields
    ):
        raise LayoutError("Research plan fields must be an array of objects")
    known_fields = {field.get("id") for field in fields}
    if any(field_id not in known_fields for field_id in field_ids):
        raise LayoutError(f"Gap task {task_id!r} references an unknown field_id")
    if not isinstance(task.get("focus"), str):
        raise LayoutError(f"Gap task {task_id!r} requires a string focus")
    if task.get("status", "pending") != "pending":
        raise LayoutError(f"Gap task {task_id!r} must have pending plan status")
    if type(task.get("iteration")) is not int or task["iteration"] != round_number:
        raise LayoutError(
            f"Gap task {task_id!r} iteration must equal scheduled round {round_number}"
        )


def _scheduled_gap_round(plan: dict[str, Any]) -> dict[str, Any] | None:
    """Read and validate the sole durable authority for an unfinished gap round."""
    metadata = _plan_metadata(plan)
    if "scheduled_gap_round" not in metadata:
        return None
    scheduled = metadata["scheduled_gap_round"]
    if not isinstance(scheduled, dict):
        raise LayoutError("Plan metadata scheduled_gap_round must be an object")
    round_number = scheduled.get("round")
    if type(round_number) is not int or round_number < 1:
        raise LayoutError("Scheduled gap round must be a positive integer")
    expected_round = _research_loops_completed(plan) + 1
    if round_number != expected_round:
        raise LayoutError(
            f"Scheduled gap round {round_number} does not match canonical plan "
            f"round {expected_round}"
        )
    tasks = scheduled.get("tasks")
    if not isinstance(tasks, list) or not tasks:
        raise LayoutError("Scheduled gap round tasks must be a non-empty array")
    seen: set[str] = set()
    for task in tasks:
        _validate_gap_task_definition(task, plan, round_number)
        task_id = task["id"]
        if task_id in seen:
            raise LayoutError(
                f"Scheduled gap task {task_id!r} is duplicated in the recovery record"
            )
        seen.add(task_id)
    return scheduled


def _assert_scheduled_plan_tasks(
    plan: dict[str, Any], scheduled: dict[str, Any]
) -> None:
    """Require the recovery record and canonical plan to contain the same tasks."""
    plan_tasks = plan.get("tasks", [])
    if not isinstance(plan_tasks, list) or any(
        not isinstance(task, dict) for task in plan_tasks
    ):
        raise LayoutError("Research plan tasks must be an array of objects")
    for scheduled_task in scheduled["tasks"]:
        task_id = scheduled_task["id"]
        candidate = {
            key: value for key, value in scheduled_task.items() if key != "task_id"
        }
        matches = [task for task in plan_tasks if task.get("id") == task_id]
        if len(matches) != 1:
            raise LayoutError(
                f"Scheduled gap task {task_id!r} must have exactly one plan definition"
            )
        if _gap_plan_definition(matches[0]) != _gap_plan_definition(candidate):
            raise LayoutError(
                f"Scheduled gap task {task_id!r} conflicts with its plan definition"
            )


def schedule_gap_round(
    new_tasks: list[dict[str, Any]], round_number: int, layout: ResearchLayout
) -> None:
    """Atomically commit the complete round record before any queue handoff."""
    plan = _research_plan(layout)
    if _scheduled_gap_round(plan) is not None:
        raise LayoutError("Cannot schedule a gap round while another is recoverable")
    expected_round = _research_loops_completed(plan) + 1
    if type(round_number) is not int or round_number != expected_round:
        raise LayoutError(
            f"Gap round {round_number!r} does not match canonical plan round "
            f"{expected_round}"
        )
    if not isinstance(new_tasks, list) or not new_tasks:
        raise LayoutError("A scheduled gap round requires new task definitions")
    seen: set[str] = set()
    for task in new_tasks:
        _validate_gap_task_definition(task, plan, round_number)
        if task["id"] in seen:
            raise LayoutError(f"Gap task {task['id']!r} is duplicated in the report")
        seen.add(task["id"])

    planned_tasks = _merge_gap_plan_tasks(plan, new_tasks)
    _validate_plan_task_cap(plan, planned_tasks)
    canonical_tasks = []
    for task in new_tasks:
        matches = [row for row in planned_tasks if row.get("id") == task["id"]]
        if len(matches) != 1:
            raise LayoutError(
                f"Gap task {task['id']!r} is ambiguous in the scheduled plan"
            )
        canonical_tasks.append(matches[0])
    scheduled = {"round": round_number, "tasks": canonical_tasks}
    updated_plan = {
        **plan,
        "tasks": planned_tasks,
        "metadata": {**_plan_metadata(plan), "scheduled_gap_round": scheduled},
    }

    _preflight_gap_queue(canonical_tasks, layout, strict_iteration=True)
    _atomic_write_json(layout.plan_path, updated_plan)
    add_gap_tasks(canonical_tasks, layout, strict_iteration=True)
    _preflight_gap_queue(
        canonical_tasks,
        layout,
        strict_iteration=True,
        require_existing=True,
    )


def _reconcile_scheduled_gap_round(
    plan: dict[str, Any], layout: ResearchLayout
) -> dict[str, Any]:
    """Reconcile exactly the recorded round and verify every resulting queue row."""
    scheduled = _scheduled_gap_round(plan)
    if scheduled is None:
        raise LayoutError("No scheduled gap round is recorded")
    _assert_scheduled_plan_tasks(plan, scheduled)
    tasks = scheduled["tasks"]
    add_gap_tasks(tasks, layout, strict_iteration=True)
    _preflight_gap_queue(
        tasks, layout, strict_iteration=True, require_existing=True
    )
    return scheduled


def _retire_scheduled_gap_round(
    plan: dict[str, Any], scheduled: dict[str, Any], layout: ResearchLayout
) -> None:
    """Retire a drained round and advance its counter in one atomic plan write."""
    metadata = dict(_plan_metadata(plan))
    if metadata.get("scheduled_gap_round") != scheduled:
        raise LayoutError("Scheduled gap round changed during reconciliation")
    del metadata["scheduled_gap_round"]
    metadata["research_loops_completed"] = scheduled["round"]
    _atomic_write_json(layout.plan_path, {**plan, "metadata": metadata})


def _validate_gap_report_shape(gap_report: dict[str, Any]) -> None:
    """Validate report containers before consulting plan-specific round identity."""
    if type(gap_report.get("loop")) is not int or gap_report["loop"] < 1:
        raise LayoutError("Gap analysis output loop must be a positive integer")
    if not isinstance(gap_report.get("coverage_matrix"), dict):
        raise LayoutError("Gap analysis output coverage_matrix must be an object")
    if type(gap_report.get("overall_coverage")) not in {int, float}:
        raise LayoutError("Gap analysis output overall_coverage must be numeric")
    gaps = gap_report.get("gaps")
    if not isinstance(gaps, list) or any(not isinstance(gap, dict) for gap in gaps):
        raise LayoutError("Gap analysis output gaps must be an array of objects")
    for gap in gaps:
        if not isinstance(gap.get("item_id"), str) or not isinstance(
            gap.get("field_id"), str
        ):
            raise LayoutError("Gap analysis output gap rows require item_id and field_id")
    new_tasks = gap_report.get("new_tasks")
    if not isinstance(new_tasks, list) or any(
        not isinstance(task, dict) for task in new_tasks
    ):
        raise LayoutError("Gap analysis output new_tasks must be an array of objects")
    should_continue = gap_report.get("should_continue")
    if type(should_continue) is not bool:
        raise LayoutError("Gap analysis output should_continue must be a boolean")
    if should_continue != bool(new_tasks):
        raise LayoutError(
            "Gap analysis output should_continue must agree with new_tasks"
        )
    metadata = gap_report.get("metadata")
    if not isinstance(metadata, dict):
        raise LayoutError("Gap analysis output metadata must be an object")
    for key in ("findings_loaded", "max_loops", "current_loop"):
        value = metadata.get(key)
        if type(value) is not int or value < 0:
            raise LayoutError(
                f"Gap analysis output metadata {key} must be a non-negative integer"
            )


def _validate_gap_report_round(
    gap_report: dict[str, Any], plan: dict[str, Any]
) -> int:
    """Bind a fresh report to canonical plan metadata and validate every new task."""
    completed = _research_loops_completed(plan)
    round_number = completed + 1
    metadata = gap_report["metadata"]
    if metadata["current_loop"] != completed or gap_report["loop"] != round_number:
        raise LayoutError(
            "Gap analysis output round identity does not match canonical plan metadata"
        )
    config = plan.get("config", {})
    if not isinstance(config, dict):
        raise LayoutError("Research plan config must be an object")
    max_loops = config.get("max_research_loops", 2)
    if type(max_loops) is not int or max_loops < 0:
        raise LayoutError("Research plan max_research_loops must be non-negative")
    if metadata["max_loops"] != max_loops:
        raise LayoutError("Gap analysis output max_loops does not match the plan")
    seen: set[str] = set()
    for task in gap_report["new_tasks"]:
        _validate_gap_task_definition(task, plan, round_number)
        if task["id"] in seen:
            raise LayoutError(f"Gap task {task['id']!r} is duplicated in the report")
        seen.add(task["id"])
    if gap_report["should_continue"] and completed >= max_loops:
        raise LayoutError("Gap analysis output exceeds max_research_loops")
    if gap_report["gaps"] and not gap_report["new_tasks"] and completed < max_loops:
        max_tasks = config.get("budgets", {}).get("max_tasks")
        if type(max_tasks) is not int or len(plan.get("tasks", [])) < max_tasks:
            raise LayoutError("Gap analysis output stopped before max_research_loops")
    return round_number


def _gap_output_signature(path: Path) -> tuple[int, int, int, int, int, int] | None:
    try:
        stat = path.stat()
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise LayoutError(f"Gap analysis output cannot be inspected: {path}: {exc}") from exc
    return (
        stat.st_dev,
        stat.st_ino,
        stat.st_size,
        stat.st_mtime_ns,
        stat.st_ctime_ns,
        stat.st_mode,
    )


# ---------------------------------------------------------------------------
# Pre-research helpers
# ---------------------------------------------------------------------------

def pre_research_next(
    workspace: Path, layout: ResearchLayout
) -> dict[str, Any] | None:
    """Get the next pending pre-research task, failing on bad helper output."""
    output = _run_capture(
        [sys.executable, str(PRE_RESEARCH_SCRIPT), "next", "-w", str(layout.workspace)],
        layout,
    )
    if output == "null":
        return None
    try:
        task = json.loads(output)
    except json.JSONDecodeError as exc:
        raise LayoutError(f"Pre-research next returned malformed JSON: {exc}") from exc
    if (
        not isinstance(task, dict)
        or not isinstance(task.get("task_id"), str)
        or not task["task_id"].strip()
    ):
        raise LayoutError("Pre-research next returned an invalid task object")
    return task


def pre_research_init(
    workspace: Path, query: str, layout: ResearchLayout, max_loops: int = 2,
    mode: str = "standard",
) -> None:
    """Initialize pre-research loop with a concrete discovery budget."""
    result = subprocess.run([
        sys.executable, str(PRE_RESEARCH_SCRIPT), "init",
        "-q", query, "-w", str(layout.workspace),
        "--max-loops", str(max_loops), "--mode", mode,
    ], check=False, cwd=layout.project_root)
    _check_result(result, "Pre-research initialization")


def pre_research_complete(
    workspace: Path, task_id: str, layout: ResearchLayout
) -> None:
    """Complete a pre-research task."""
    result = subprocess.run([
        sys.executable, str(PRE_RESEARCH_SCRIPT), "complete",
        task_id, "-w", str(layout.workspace),
    ], check=False, cwd=layout.project_root)
    _check_result(result, f"Pre-research completion for {task_id}")


def pre_research_evaluate(
    workspace: Path, layout: ResearchLayout
) -> dict[str, Any]:
    """Evaluate pre-research coverage, rejecting malformed helper responses."""
    output = _run_capture(
        [sys.executable, str(PRE_RESEARCH_SCRIPT), "evaluate", "-w", str(layout.workspace)],
        layout,
    )
    try:
        evaluation = json.loads(output)
    except json.JSONDecodeError as exc:
        raise LayoutError(f"Pre-research evaluate returned malformed JSON: {exc}") from exc
    if not isinstance(evaluation, dict) or not isinstance(
        evaluation.get("should_continue"), bool
    ):
        raise LayoutError("Pre-research evaluate returned an invalid result object")
    return evaluation


def pre_research_finalize(workspace: Path, layout: ResearchLayout) -> None:
    """Finalize pre-research into pre_research.json."""
    result = subprocess.run([
        sys.executable, str(PRE_RESEARCH_SCRIPT), "finalize", "-w", str(layout.workspace),
    ], check=False, cwd=layout.project_root)
    _check_result(result, "Pre-research finalization")


# ---------------------------------------------------------------------------
# Dispatch helpers
# ---------------------------------------------------------------------------

def _registration_arguments(layout: ResearchLayout) -> list[str]:
    path = getattr(layout, "registration_path", None)
    if path is None:
        return []
    return ["--registration", command_arg(path)]


def _deep_research_invocation(layout: ResearchLayout, *args: str) -> str:
    """Return an absolute, shell-quoted invocation for the current shell."""
    invocation = " ".join(
        command_arg(value)
        for value in (
            sys.executable,
            SCRIPTS_DIR / "deep_research.py",
            *args,
            *_registration_arguments(layout),
        )
    )
    return f"& {invocation}" if os.name == "nt" else invocation


def _resume_invocation(layout: ResearchLayout) -> str:
    """Return a resume command that does not depend on PATH injection."""
    return _deep_research_invocation(
        layout, "run-all", "--resume", "--workspace", str(layout.workspace)
    )


def _completion_invocation(
    layout: ResearchLayout, task_id: str, *, pre: bool = False
) -> str:
    command = "scan-complete" if pre else "complete"
    return _deep_research_invocation(
        layout, command, task_id, "--workspace", str(layout.workspace)
    )


def _search_provider() -> str:
    """Resolve the configured web provider, preserving the zero-config auto default."""
    provider = os.environ.get("OMAGENTS_SEARCH_PROVIDER") or "auto"
    if provider not in {"auto", "exa", "keenable", "youcom"}:
        raise LayoutError(
            f'Unsupported OMAGENTS_SEARCH_PROVIDER "{provider}"; expected "auto", "exa", "keenable", or "youcom"'
        )
    return provider


HOSTS = ("opencode-v1", "opencode-v2", "codex", "dsh", "pi")
HOST_WEB_ROUTES: dict[str, dict[str, tuple[str, str]]] = {
    "opencode-v1": {
        "auto": ("websearch_search", "websearch_fetch"),
        "exa": ("websearch_web_search_exa", "webfetch"),
        "keenable": ("keenable_search_web_pages", "keenable_fetch_page_content"),
        "youcom": ("youdotcom_you-search", "youdotcom_you-extract"),
    },
    "opencode-v2": {
        "auto": ("tools.websearch.search", "tools.websearch.fetch"),
        "exa": ("tools.websearch.web_search_exa", "webfetch"),
        "keenable": ("tools.keenable.search_web_pages", "tools.keenable.fetch_page_content"),
        "youcom": ("tools.youdotcom.you-search", "tools.youdotcom.you-extract"),
    },
    "codex": {
        "auto": ("mcp__websearch__search", "mcp__websearch__fetch"),
        "exa": ("web_search", "web_fetch"),
        "keenable": ("mcp__keenable__search_web_pages", "mcp__keenable__fetch_page_content"),
        "youcom": ("mcp__youdotcom__you-search", "mcp__youdotcom__you-extract"),
    },
    "dsh": {
        "auto": ("mcp__websearch__search", "mcp__websearch__fetch"),
        "exa": ("web_search", "web_fetch"),
        "keenable": ("mcp__keenable__search_web_pages", "mcp__keenable__fetch_page_content"),
        "youcom": ("mcp__youdotcom__you-search", "mcp__youdotcom__you-extract"),
    },
    "pi": {
        "auto": ("mcp__websearch__search", "mcp__websearch__fetch"),
        "exa": ("mcp__websearch__web_search_exa", "mcp__websearch__web_fetch_exa"),
        "keenable": ("mcp__keenable__search_web_pages", "mcp__keenable__fetch_page_content"),
        "youcom": ("mcp__youdotcom__you-search", "mcp__youdotcom__you-extract"),
    },
}


HOST_TASK_ROUTES: dict[str, dict[str, str]] = {
    "opencode-v1": {
        "github": "github_search_code",
        "codebase": "codegraph_codegraph_explore",
    },
    "opencode-v2": {
        "github": "tools.github.search_code",
        "codebase": "tools.codegraph.codegraph_explore",
    },
    "codex": {
        "github": "mcp__github__search_code",
        "codebase": "mcp__codegraph__codegraph_explore",
    },
    "dsh": {
        "github": "mcp__github__search_code",
        "codebase": "mcp__codegraph__codegraph_explore",
    },
    "pi": {
        "github": "mcp__github__search_code",
        "codebase": "mcp__codegraph__codegraph_explore",
    },
}


def _search_tool_instruction(provider: str, host: str = "opencode-v1") -> str:
    """Return exactly one explicit host route; never detect a runtime host."""
    if host not in HOSTS:
        raise LayoutError(f"Unsupported prompt host: {host}")
    search, fetch = HOST_WEB_ROUTES[host][provider]
    if provider == "auto":
        return (
            f"For web research, use only the local Search MCP Proxy: search with `{search}`, "
            f"then fetch selected sources with `{fetch}`. The Proxy owns Exa → Keenable → "
            "You.com fallback (and Keenable → You.com → Exa after an eligible Exa failure) "
            "with at most one attempt per eligible position. Do not perform fallback yourself "
            "or use direct-provider/native web tools."
        )
    provider_name = {"exa": "Exa", "keenable": "Keenable", "youcom": "You.com"}[provider]
    return (
        f"For web research, use only {provider_name}: search with `{search}`, then fetch "
        f"selected sources with `{fetch}`. Do not use another provider, the Search MCP Proxy, "
        "or native web search/fetch tools."
    )


def requires_currency(query: str) -> bool:
    return triggers.requires_currency(query)


def requires_landscape_discovery(query: str) -> bool:
    return triggers.requires_landscape_discovery(query)


def resolve_research_mode(query: str, requested: str = "auto") -> str:
    if requested in RESEARCH_MODES:
        return requested
    if requested != "auto":
        raise LayoutError(f"Unsupported research mode: {requested}")
    return triggers.resolve_research_mode(query)

def _research_plan(layout: ResearchLayout) -> dict[str, Any]:
    """Load the canonical plan that supplies fresh children with full context."""
    try:
        plan = json.loads(layout.plan_path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise LayoutError(f"Research plan is missing: {layout.plan_path}") from exc
    except (OSError, json.JSONDecodeError) as exc:
        raise LayoutError(f"Research plan is unreadable: {layout.plan_path}: {exc}") from exc
    if not isinstance(plan, dict):
        raise LayoutError(f"Research plan is invalid: {layout.plan_path}: expected an object")
    return plan


def _read_gap_report(gap_path: Path) -> dict[str, Any]:
    """Require one selected gap report to be a readable JSON object."""
    if not gap_path.exists() or not gap_path.is_file():
        raise LayoutError(
            "Gap analysis output is missing or not a readable regular file: "
            f"{gap_path}"
        )
    try:
        gap_report = json.loads(gap_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise LayoutError(
            f"Gap analysis output is malformed or unreadable: {gap_path}: {exc}"
        ) from exc
    if not isinstance(gap_report, dict):
        raise LayoutError(
            f"Gap analysis output is malformed: {gap_path}: expected an object"
        )
    return gap_report


def _load_gap_report(layout: ResearchLayout) -> dict[str, Any]:
    """Validate only the exact output instructed for the current refresh."""
    return _read_gap_report(layout.gap_path)


def _load_legacy_gap_checkpoint(layout: ResearchLayout) -> dict[str, Any]:
    """Recover an old pending dispatch from its canonical or root checkpoint."""
    gap_path = layout.gap_path
    if layout.legacy and not gap_path.exists():
        gap_path = layout.storage_dir / "gap_report.json"
    return _read_gap_report(gap_path)


def _reconcile_pending_gap_identities(
    tasks: list[dict[str, Any]], layout: ResearchLayout
) -> None:
    """Upgrade pending legacy gap rows before any completion command is emitted."""
    gap_rows = [
        task
        for task in tasks
        if isinstance(task.get("task_id"), str)
        and _GAP_TASK_ID.fullmatch(task["task_id"])
    ]
    if not gap_rows:
        return

    plan = _research_plan(layout)
    plan_tasks = plan.get("tasks", [])
    if not isinstance(plan_tasks, list) or any(
        not isinstance(task, dict) for task in plan_tasks
    ):
        raise LayoutError("Research plan tasks must be an array of objects")

    definitions: list[dict[str, Any]] = []
    gap_report: dict[str, Any] | None = None
    for queue_task in gap_rows:
        task_id = queue_task["task_id"]
        matches = [task for task in plan_tasks if task.get("id") == task_id]
        if len(matches) > 1:
            raise LayoutError(f"Gap task {task_id!r} is ambiguous in the research plan")
        if matches:
            # Reconcile the queue against the already-canonical identity too.
            definitions.append(matches[0])
            continue

        # Pre-remediation writers persisted the complete definition only in the
        # gap checkpoint. Adopt those recorded fields instead of inventing a
        # partial identity from queue/runtime aliases.
        if gap_report is None:
            gap_report = _load_legacy_gap_checkpoint(layout)
        checkpoint_tasks = gap_report.get("new_tasks", [])
        if not isinstance(checkpoint_tasks, list) or any(
            not isinstance(task, dict) for task in checkpoint_tasks
        ):
            raise LayoutError(
                "Gap analysis output new_tasks must be an array of objects to "
                f"reconcile legacy task {task_id!r}"
            )
        checkpoint_matches = [
            task for task in checkpoint_tasks if task.get("id") == task_id
        ]
        if not checkpoint_matches:
            raise LayoutError(
                f"Cannot reconcile legacy gap task {task_id!r}: its complete "
                "definition is absent from the gap checkpoint"
            )
        definitions.extend(checkpoint_matches)

    add_gap_tasks(
        definitions,
        layout,
        strict_iteration=_scheduled_gap_round(plan) is not None,
    )


def _subagent_dispatch(
    tasks: list[dict[str, Any]], layout: ResearchLayout, date_str: str, year_str: str,
    plan: dict[str, Any], lease: dict[str, Any],
    *, provider: str | None = None, lease_attempts: dict[str, int] | None = None,
) -> dict[str, Any]:
    """Describe one child and its exact, independently completed assignments."""
    provider = provider or _search_provider()
    budgets = plan.get("config", {}).get("budgets")
    query = str(plan.get("query", ""))
    items = plan.get("items", []) if isinstance(plan.get("items", []), list) else []
    plan_fields = plan.get("fields", []) if isinstance(plan.get("fields", []), list) else []
    fields_by_id = {
        field.get("id"): field for field in plan_fields
        if isinstance(field, dict) and isinstance(field.get("id"), str)
    }
    dispatch_id = lease["dispatch_id"]
    task_ids = [task["task_id"] for task in tasks]
    attempts = (
        dict(lease_attempts) if lease_attempts is not None
        else {record["task_id"]: record["attempt"] for record in lease["leases"]}
    )

    def build_prompt(host: str) -> str:
        lines = [
            f"Research assignments: {', '.join(task_ids)}",
            "",
            f"Research query: {query}",
            f"Run ID: {layout.run_id}",
            f"Dispatch ID: {dispatch_id}",
            f"Plan path: {layout.plan_path}",
            f"Current date: {date_str}.",
            (
                f"Currency matters for this query. Include '{year_str}' where useful and prefer current primary sources."
                if requires_currency(query) else
                "Do not add a current-year filter unless a source or the query itself requires it."
            ),
            f"Web route: {_search_tool_instruction(provider, host)}",
        ]
        task_types = {task.get("type", "web") for task in tasks}
        if "github" in task_types:
            lines.append(f"GitHub route: use `{HOST_TASK_ROUTES[host]['github']}` for repository evidence.")
        if "codebase" in task_types:
            lines.append(f"Local-code route: use `{HOST_TASK_ROUTES[host]['codebase']}` plus native search/read tools.")
        if budgets:
            lines.append(
                "Hard per-task budgets (do not exceed): "
                f"{budgets['max_search_calls']} searches, {budgets['max_fetch_calls']} fetches, "
                f"{budgets['max_sources']} distinct sources, {budgets['max_seconds']} elapsed seconds. "
                "Record actual usage in every output."
            )
        lines.append(
            "Complete every assignment below. Use original sources, record publication dates when "
            "available, and mark uncertainty. A successful output needs at least one source-backed "
            "usable finding. If no usable evidence exists, use the explicit no_evidence outcome "
            "with attempted_queries and a reason; never submit bare empty findings."
        )
        for task in tasks:
            task_id = task["task_id"]
            field_ids = task.get("field_ids", [])
            item_id = task.get("item_id", "")
            item = next(
                (candidate for candidate in items if isinstance(candidate, dict) and candidate.get("id") == item_id),
                {"id": item_id},
            )
            fields = [fields_by_id.get(field_id, {"id": field_id}) for field_id in field_ids]
            completion = _deep_research_invocation(
                layout, "complete", task_id, "--workspace", str(layout.workspace),
                "--dispatch-id", dispatch_id,
            )
            payload_path = layout.storage_dir / "state" / f"{task_id}.payload.json"
            evidence_command = _deep_research_invocation(
                layout, "evidence", task_id, "--workspace", str(layout.workspace),
                "--input", str(payload_path), "--dispatch-id", dispatch_id, "--complete",
            )
            finding_schema = {
                "source": "URL, repository, or file",
                "title": "...",
                "published_date": "YYYY-MM-DD or null",
                "field_data": {field_id: "evidence" for field_id in field_ids},
                "summary": "...",
                "key_quotes": ["..."],
                "relevance": "high|medium|low",
                "uncertain": False,
            }
            payload_schema = {
                "findings": [finding_schema],
                "gaps": [],
            }
            schema = {
                "type": task.get("type", "web"),
                "task_id": task_id,
                "item_id": item_id,
                "field_ids": field_ids,
                "focus": task.get("focus", ""),
                "iteration": task.get("iteration", 0),
                "findings": [finding_schema],
                "outcome": {"status": "completed"},
                "gaps": [],
            }
            if budgets:
                schema["usage"] = {
                    "search_calls": 0,
                    "fetch_calls": 0,
                    "elapsed_seconds": 0,
                }
            usage_note = (
                "Append --search-calls <n> --fetch-calls <n> --elapsed-seconds <n> "
                "with the actual usage; this plan rejects missing or over-budget usage. "
                if budgets else ""
            )
            lines.extend([
                "",
                f"## Assignment {task_id}",
                f"Task type: {task.get('type', 'web')}",
                f"Focus: {task.get('focus') or task.get('description') or task_id}",
                f"Item details (complete JSON): {json.dumps(item, ensure_ascii=False)}",
                f"Field definitions (complete JSON): {json.dumps(fields, ensure_ascii=False)}",
                f"Payload path: {payload_path}",
                "Preferred path: write only a compact payload object to the payload path "
                "(task identity is derived from plan.json; for no_evidence use empty findings "
                "plus outcome {status: no_evidence, attempted_queries: [...], reason: ...}):",
                json.dumps(payload_schema, indent=2, ensure_ascii=False),
                f"Write and complete with: {evidence_command}",
                f"{usage_note}The helper derives task_id, item_id, type, field_ids, focus, and "
                "iteration from the plan, validates, writes the canonical findings file, and "
                "completes the dispatched lease in one step.",
                f"Output path: {task['output_path']}",
                f"Shell-quoted output path: {task['output_path_quoted']}",
                "Fallback only: write one full canonical JSON object to that exact path with this shape:",
                json.dumps(schema, indent=2, ensure_ascii=False),
                f"Complete the validated task with: {completion}",
            ])
        lines.append(
            "Do not report success unless every assigned output validates and its completion "
            "command succeeds. Return a concise evidence/no_evidence summary to the parent."
        )
        return "\n".join(lines)

    prompts = {host: build_prompt(host) for host in HOSTS}
    primary = tasks[0]
    return {
        "action": "dispatch_subagent",
        "search_provider": provider,
        "description": f"Research {', '.join(task_ids)}",
        "prompt": prompts["opencode-v1"],
        "prompts": prompts,
        "web_routes": {
            host: dict(zip(("search", "fetch"), HOST_WEB_ROUTES[host][provider]))
            for host in HOSTS
        },
        "name": task_ids[0] if len(task_ids) == 1 else f"research-group-{task_ids[0]}",
        "task_ids": task_ids,
        "dispatch_id": dispatch_id,
        "dispatched_at": lease["dispatched_at"],
        "attempt": attempts[task_ids[0]],
        "attempts": attempts,
        "job_id": None,
        "cwd": str(layout.project_root),
    }


def _awaiting_dispatches(
    active: list[dict[str, Any]],
    common: dict[str, Any],
    tasks: list[dict[str, Any]] | None = None,
) -> None:
    metadata = {"task": tasks[0], "tasks": tasks} if tasks else {}
    print(json.dumps({
        "action": "awaiting_dispatches",
        **common,
        **metadata,
        "leases": active,
        "instruction": (
            "Do not redispatch these leases. Inspect actual native outcomes; bind job IDs when supplied. "
            "Use complete for validated evidence or requeue only with an explicit failed/interrupted/cancelled "
            "native outcome. Inactivity is not an outcome."
        ),
    }, indent=2, ensure_ascii=True))


def output_dispatch_instructions(
    tasks: list[dict[str, Any]],
    workspace: Path,
    layout: ResearchLayout,
    plan_bytes: bytes | None = None,
) -> None:
    """Lease and output bounded, duplicate-safe host-neutral child dispatch."""
    plan = _research_plan(layout)
    batch_size = _research_batch_size(plan)
    items_per_agent = _research_items_per_agent(plan)
    _reconcile_pending_gap_identities(tasks, layout)
    from deep_research import _findings_path

    tasks_with_paths = [{
        **task,
        "output_path": str(_findings_path(layout, task["task_id"])),
        "output_path_quoted": command_arg(_findings_path(layout, task["task_id"])),
    } for task in tasks]
    date_str = _current_date_string()
    year_str = _current_year()
    mode = plan.get("config", {}).get("mode", "standard")
    common = {
        "search_provider": _search_provider(),
        "workspace": str(layout.workspace),
        "run_id": layout.run_id,
        "mode": mode,
        "findings_dir": str(layout.findings_dir),
        "shell": shell_name(),
        "workspace_quoted": command_arg(layout.workspace),
        "resume_command": resume_command(layout),
        "legacy_resume_command": legacy_resume_command(layout),
        "current_date": date_str,
    }
    active = active_leases(layout, {task["task_id"] for task in tasks_with_paths})
    if active:
        _awaiting_dispatches(active, common, tasks_with_paths)
        return

    selected = tasks_with_paths[: batch_size * items_per_agent]
    groups = [selected[index:index + items_per_agent] for index in range(0, len(selected), items_per_agent)]
    leases = create_attempts(layout, groups)
    if getattr(layout, "registration_path", None) is not None:
        # A registered run records the immutable semantic action for every leased
        # group through the same exact layout, so export/ingestion never needs to
        # re-derive an identity or re-read the plan from a different path.
        sealed_bytes = plan_bytes if plan_bytes is not None else read_sealed_plan(layout.plan_path)
        for lease in leases:
            build_dispatch_action(
                layout,
                lease["dispatch_id"],
                sealed_bytes,
                lease_generation=int(lease.get("lease_generation", 1)),
            )
    dispatches = [
        _subagent_dispatch(group, layout, date_str, year_str, plan, lease)
        for group, lease in zip(groups, leases)
    ]
    common["budgets"] = plan.get("config", {}).get("budgets")

    if len(dispatches) == 1:
        print(json.dumps({
            "action": "dispatch_subagent",
            **common,
            **{key: value for key, value in dispatches[0].items() if key != "action"},
            "task": selected[0],
            "tasks": selected,
            "instruction": (
                "Select prompts[<host>] for the current explicit host and translate this object into its native "
                "asynchronous subagent mechanism. Bind any returned host job ID to dispatch_id. "
                f"After authoritative settlement and validated completion, resume with: {_resume_invocation(layout)}"
            ),
        }, indent=2, ensure_ascii=True))
    else:
        print(json.dumps({
            "action": "dispatch_subagents_batch",
            **common,
            "tasks": selected,
            "dispatches": dispatches,
            "instruction": (
                "For each entry select prompts[<host>] and dispatch independent children concurrently with the "
                "current host's native mechanism. Bind returned host job IDs to each dispatch_id. "
                f"After all authoritative outcomes and validated completions, resume with: {_resume_invocation(layout)}"
            ),
        }, indent=2, ensure_ascii=True))


def output_pre_research_instructions(
    task_data: dict[str, Any], workspace: Path, layout: ResearchLayout,
    mode: str = "standard", query: str = "",
) -> None:
    """Lease one landscape scan and emit exact per-host instructions."""
    provider = _search_provider()
    date_str = _current_date_string()
    year_str = _current_year()
    from pre_research import _pre_findings_path

    task_id = task_data.get("task_id")
    output_path = _pre_findings_path(layout, task_id)
    if mode not in MODE_BUDGETS:
        raise LayoutError(f"Invalid discovery mode: {mode}")
    common = {
        "search_provider": provider,
        "workspace": str(layout.workspace),
        "run_id": layout.run_id,
        "mode": mode,
        "budgets": MODE_BUDGETS[mode],
        "pre_findings_dir": str(layout.pre_findings_dir),
        "resume_command": resume_command(layout),
        "legacy_resume_command": legacy_resume_command(layout),
        "current_date": date_str,
    }
    active = active_leases(layout, {task_id})
    if active:
        _awaiting_dispatches(active, common)
        return
    lease = create_attempts(layout, [[task_data]])[0]
    record = lease["leases"][0]
    completion_invocation = _deep_research_invocation(
        layout, "scan-complete", task_id, "--workspace", str(layout.workspace),
        "--dispatch-id", record["dispatch_id"],
    )

    currency_instruction = (
        f"Include '{year_str}' or '{date_str}' where useful because currency matters."
        if requires_currency(query)
        else "Do not add a current-year filter unless a source or the query itself requires it."
    )
    budgets = MODE_BUDGETS[mode]

    def instruction(host: str) -> str:
        return (
            f"Current date: {date_str}. {_search_tool_instruction(provider, host)} "
            "Discover the requested landscape; do not broaden it into unrelated current-year research. "
            f"{currency_instruction} Extract real candidates, vendors, and source URLs without relying on training data. "
            f"Hard budgets: {budgets['max_search_calls']} searches, {budgets['max_fetch_calls']} fetches, "
            f"{budgets['max_sources']} distinct sources, {budgets['max_seconds']} elapsed seconds; record usage. "
            "Empty candidates/sources require an explicit no_evidence outcome with attempted_queries and a reason. "
            f"Write findings to {command_arg(output_path)} using a {shell_name()} shell command. "
            f"Complete the scan with: {completion_invocation}\n"
            "scan-complete validates the canonical object before changing the queue. "
            f"After it succeeds, resume with: {_resume_invocation(layout)}"
        )

    instructions = {host: instruction(host) for host in HOSTS}
    print(json.dumps({
        "action": "pre_research_search",
        **common,
        "output_path": str(output_path),
        "output_path_quoted": command_arg(output_path),
        "shell": shell_name(),
        "workspace_quoted": command_arg(layout.workspace),
        "task": task_data,
        "dispatch_id": record["dispatch_id"],
        "dispatched_at": record["dispatched_at"],
        "attempt": record["attempt"],
        "job_id": None,
        "instruction": instructions["opencode-v1"],
        "instructions": instructions,
        "web_routes": {
            host: dict(zip(("search", "fetch"), HOST_WEB_ROUTES[host][provider]))
            for host in HOSTS
        },
        "output_schema": {
            "task_id": task_id,
            "focus": "...",
            "candidates": [{"name": "...", "vendor": "...", "note": "...", "source": "https://..."}],
            "sources": ["https://..."],
            "summary": "Brief overview of the current landscape",
            "outcome": {"status": "completed"},
            "usage": {"search_calls": 0, "fetch_calls": 0, "elapsed_seconds": 0},
        },
    }, indent=2, ensure_ascii=True))


# ---------------------------------------------------------------------------
# Main state machine
# ---------------------------------------------------------------------------

def run_all(
    query: str,
    workspace: Path,
    template: str,
    resume: bool = False,
    skip_pre_research: bool = False,
    mode: str = "auto",
    polish: bool = False,
    discover: bool = False,
    search_tools: str | None = None,
    items_per_agent: int | None = None,
    layout: ResearchLayout | None = None,
    brief: dict[str, Any] | None = None,
) -> int:
    """Return a nonzero status for checked helper and layout failures."""
    try:
        return _run_all(
            query, workspace, template, resume, skip_pre_research,
            mode=mode, polish=polish, discover=discover,
            search_tools=search_tools, items_per_agent=items_per_agent,
            layout=layout, brief=brief,
        )
    except LayoutError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1


def _run_all(
    query: str,
    workspace: Path,
    template: str,
    resume: bool = False,
    skip_pre_research: bool = False,
    mode: str = "auto",
    polish: bool = False,
    discover: bool = False,
    search_tools: str | None = None,
    items_per_agent: int | None = None,
    layout: ResearchLayout | None = None,
    brief: dict[str, Any] | None = None,
) -> int:
    """Run the full research pipeline with pause/resume support."""
    layout = layout if layout is not None else ResearchLayout.resolve(workspace)
    if brief is not None and resume:
        print("Error: --brief is a new-run-only flag", file=sys.stderr)
        return 1
    if brief is not None:
        try:
            plan_from_brief(brief)
        except ValueError as exc:
            print(f"Error: {exc}", file=sys.stderr)
            return 1
        query = str(brief.get("query", query))
        template = str(brief.get("template", template))
        if brief.get("mode"):
            mode = str(brief["mode"])
    if resume and not layout.orchestration_state_path.exists():
        print(
            f"Error: no orchestration checkpoint found for --resume in {layout.workspace}",
            file=sys.stderr,
        )
        return 1

    state = load_state(layout) if resume else None
    if resume and state is None:
        print(
            f"Error: could not read orchestration checkpoint in {layout.workspace}",
            file=sys.stderr,
        )
        return 1

    # Invalid resumed dispatch limits fail before checkpoint, plan, queue,
    # lease, or recovery mutation, including when an active lease would wait.
    if (
        state is not None
        and state.get("phase") not in {"pre_research", "planning"}
        and layout.plan_path.exists()
    ):
        resumed_plan = _research_plan(layout)
        _research_batch_size(resumed_plan)
        _research_items_per_agent(resumed_plan)

    reconcile_completion_state(layout)

    # Identity is validated before creating directories or mutating any state.
    layout.workspace.mkdir(parents=True, exist_ok=True)

    selected_mode = (
        state.get("mode", "standard") if state is not None
        else resolve_research_mode(query, mode)
    )
    if selected_mode not in RESEARCH_MODES:
        raise LayoutError(f"Checkpoint has invalid research mode: {selected_mode}")
    discovery_required = bool(
        discover or (
            not skip_pre_research
            and selected_mode != "quick"
            and requires_landscape_discovery(query or (state or {}).get("query", ""))
        )
    )
    if state is None:
        state = {
            "phase": "pre_research" if discovery_required else "planning",
            "loop": 0,
            "query": query,
            "template": template,
            "workspace": str(layout.workspace),
            "run_id": layout.run_id,
            "mode": selected_mode,
            "discovery_required": discovery_required,
            "polish": bool(polish),
            "plan_config": {
                key: value for key, value in (
                    ("search_tools", search_tools),
                    ("items_per_agent", items_per_agent),
                ) if value is not None
            },
            "started_at": now(),
        }
        if brief is not None:
            state["plan_brief"] = brief
        save_state(layout, state)

    # Validate and retain the exact dispatch snapshot before touching the
    # checkpoint. A malformed queue must not advance or even rewrite state.
    pending_tasks: list[dict[str, Any]] | None = None
    if state["phase"] == "dispatch":
        pending_tasks = get_pending_tasks(layout)

    state["last_resumed_at"] = now()
    save_state(layout, state)

    # Phase 0: Pre-research
    if state["phase"] == "pre_research":
        from pre_research import initialization_required

        if initialization_required(layout, state.get("query", query) or query):
            pre_research_init(
                workspace, state.get("query", query) or query, layout,
                mode=selected_mode,
            )
            print("Phase 0: Pre-research (landscape scan) initialized.")
        pre_task = pre_research_next(workspace, layout)
        if pre_task:
            output_pre_research_instructions(
                pre_task, workspace, layout, mode=selected_mode,
                query=state.get("query", query) or query,
            )
            return 0  # Pause - agent needs to do search

        # No pending row is not completion evidence while a native lease is active.
        require_no_active_leases(layout)
        eval_result = pre_research_evaluate(workspace, layout)
        if eval_result.get("should_continue"):
            pre_task = pre_research_next(workspace, layout)
            if pre_task:
                output_pre_research_instructions(
                pre_task, workspace, layout, mode=selected_mode,
                query=state.get("query", query) or query,
            )
                return 0
            raise LayoutError(
                "Pre-research evaluation requested continuation, but the durable "
                "queue has no pending scan; refusing to finalize"
            )

        # Pre-research complete, finalize
        pre_research_finalize(workspace, layout)
        print("Phase 0: Pre-research complete. pre_research.json generated.")
        state["phase"] = "planning"
        save_state(layout, state)

    # Phase 1: Planning
    if state["phase"] == "planning":
        print("Phase 1: Creating research plan...")
        pre_research_path = layout.pre_research_path
        plan_template = state.get("template", template)
        plan_brief = state.get("plan_brief")
        if plan_brief is not None:
            if not isinstance(plan_brief, dict):
                raise LayoutError("Checkpoint plan_brief must be an object")
            brief_path = layout.storage_dir / "state" / "plan_brief.json"
            from leases import _atomic_write as atomic_write_json

            atomic_write_json(brief_path, plan_brief)
            plan_cmd = ["--brief", str(brief_path), "--output", str(layout.plan_path)]
            if pre_research_path.exists():
                plan_cmd.extend(["--pre-research", str(pre_research_path)])
        else:
            plan_cmd = [
                "--query", state.get("query", query) or query,
                "--template", plan_template,
                "--mode", selected_mode,
                "--output", str(layout.plan_path),
            ]
            if pre_research_path.exists():
                plan_cmd.extend(["--pre-research", str(pre_research_path)])
            plan_handoff = state.get("plan_config", {})
            if not isinstance(plan_handoff, dict):
                raise LayoutError("Checkpoint plan_config must be an object")
            if plan_handoff.get("search_tools") is not None:
                plan_cmd.extend(["--search-tools", str(plan_handoff["search_tools"])])
            if plan_handoff.get("items_per_agent") is not None:
                plan_cmd.extend(["--items-per-agent", str(plan_handoff["items_per_agent"])])
        rc = run_script("plan.py", plan_cmd)
        if rc != 0:
            return rc

        plan = json.loads(layout.plan_path.read_text(encoding="utf-8"))
        init_loop_engine(plan.get("tasks", []), layout)

        state["phase"] = "dispatch"
        save_state(layout, state)

    # Phase 2: Dispatch / Research (batch-aware)
    if state["phase"] == "dispatch":
        plan = json.loads(layout.plan_path.read_text(encoding="utf-8"))
        _research_batch_size(plan)

        if pending_tasks is None:
            # Planning can enter dispatch during this same invocation.
            pending_tasks = get_pending_tasks(layout)
        if pending_tasks:
            output_dispatch_instructions(pending_tasks, workspace, layout)
            return 0  # Pause - agent needs to dispatch subagents

        require_no_active_leases(layout)
        state["phase"] = "gap_analysis"
        save_state(layout, state)

    # Phase 3: Gap Analysis
    if state["phase"] == "gap_analysis":
        # A committed schedule always wins over the checkpoint's display-only loop
        # value and must be reconciled before another analysis can generate IDs.
        plan = _research_plan(layout) if layout.plan_path.exists() else None
        scheduled = _scheduled_gap_round(plan) if plan is not None else None
        if scheduled is not None:
            _research_batch_size(plan)
            scheduled = _reconcile_scheduled_gap_round(plan, layout)
            pending = get_pending_tasks(layout)
            if pending:
                state["phase"] = "dispatch"
                state["loop"] = scheduled["round"]
                save_state(layout, state)
                plan_template = state.get("template", template)
                return run_all(
                    query,
                    workspace,
                    plan_template,
                    resume=True,
                    skip_pre_research=True,
                    layout=layout,
                )
            _retire_scheduled_gap_round(plan, scheduled, layout)

        print("Phase 3: Running gap analysis...")
        previous_gap_output = _gap_output_signature(layout.gap_path)
        rc = run_script("gap_analysis.py", [
            "--plan", str(layout.plan_path),
            "--findings-dir", str(layout.findings_dir),
            "--output", str(layout.gap_path),
        ])
        if rc != 0:
            return rc

        gap_report = _load_gap_report(layout)
        if previous_gap_output is not None and previous_gap_output == (
            _gap_output_signature(layout.gap_path)
        ):
            raise LayoutError(
                "Gap analysis output is stale; fresh output is missing: "
                f"{layout.gap_path}"
            )
        _validate_gap_report_shape(gap_report)
        plan = _research_plan(layout)
        round_number = _validate_gap_report_round(gap_report, plan)
        if gap_report["should_continue"]:
            schedule_gap_round(gap_report["new_tasks"], round_number, layout)
            state["phase"] = "dispatch"
            state["loop"] = round_number
            save_state(layout, state)
            plan_template = state.get("template", template)
            return run_all(
                query, workspace, plan_template, resume=True,
                skip_pre_research=True, layout=layout,
            )

        state["phase"] = "merging"
        save_state(layout, state)

    # Phase 4: Merge
    if state["phase"] == "merging":
        print("Phase 4: Merging findings...")
        layout.artifacts_dir.mkdir(parents=True, exist_ok=True)
        rc = run_script("merge.py", [
            "--input-dir", str(layout.findings_dir),
            "--output", str(layout.merged_path),
        ])
        if rc != 0:
            return rc
        state["phase"] = "auditing"
        save_state(layout, state)

    # Phase 5: Deterministic evidence audit (must precede synthesis)
    if state["phase"] == "auditing":
        print("Phase 5: Auditing evidence before synthesis...")
        layout.artifacts_dir.mkdir(parents=True, exist_ok=True)
        audit_args = [
            "--plan", str(layout.plan_path),
            "--findings-dir", str(layout.findings_dir),
            "--semantic-review", str(layout.semantic_review_path),
            "--run-id", layout.run_id,
            "--output", str(layout.audit_path),
        ]
        rc = run_script("audit.py", audit_args)
        if rc != 0:
            return rc
        state["phase"] = "reporting"
        save_state(layout, state)

    # Phase 6: Report synthesis
    if state["phase"] == "reporting":
        print("Phase 6: Generating cited report...")
        require_no_active_leases(layout)
        rc = run_script("synthesize.py", [
            "--plan", str(layout.plan_path),
            "--findings-dir", str(layout.findings_dir),
            "--output", str(layout.report_path),
        ])
        if rc != 0:
            return rc
        state["phase"] = "polishing" if state.get("polish") else "final_validation"
        save_state(layout, state)

    # Optional narrative polish; never masquerade as an evidence audit checkpoint.
    if state["phase"] == "polishing":
        print("Optional pause: Preparing report for narrative polishing...")
        report_path = layout.report_path
        layout.artifacts_dir.mkdir(parents=True, exist_ok=True)
        raw_path = layout.raw_report_path
        if report_path.exists():
            import shutil
            shutil.copy2(report_path, raw_path)

        plan = _research_plan(layout)
        plan_context = {
            "query": plan.get("query", ""),
            "context": plan.get("context", ""),
            "objectives": plan.get("objectives", []),
            "language": plan.get("config", {}).get("language", "auto"),
            "items": [item.get("name", item.get("id", "")) for item in plan.get("items", [])],
            "fields": [field.get("name", field.get("id", "")) for field in plan.get("fields", [])],
        }
        state["phase"] = "final_validation"
        save_state(layout, state)
        print(json.dumps({
            "action": "polish_report",
            "raw_report": str(raw_path),
            "output": str(report_path),
            "manifest": str(layout.report_manifest_path),
            "plan_context": plan_context,
            "prompt_file": str(SKILL_DIR / "prompts" / "polish_report.md"),
            "instruction": (
                "Polish without adding claims. Preserve every [S#] inline citation and Sources definition, "
                "every required section, and every SVG chart block exactly. The parent model owns semantic "
                f"conflict/independence/gap review. After polishing, run: {_resume_invocation(layout)}"
            ),
        }, indent=2, ensure_ascii=False))
        return 0

    # Phase 7: Final post-polish narrative audit
    if state["phase"] == "final_validation":
        print("Phase 7: Validating final citations, sections, charts, and checkpoint...")
        rc = run_script("audit.py", [
            "--plan", str(layout.plan_path),
            "--findings-dir", str(layout.findings_dir),
            "--report", str(layout.report_path),
            "--manifest", str(layout.report_manifest_path),
            "--checkpoint", str(layout.orchestration_state_path),
            "--output", str(layout.final_audit_path),
        ])
        if rc != 0:
            return rc
        state["phase"] = "packaging"
        save_state(layout, state)

    # Phase 7: Package
    if state["phase"] == "packaging":
        print("Phase 7: Generating artifact package...")
        require_no_active_leases(layout)
        rc = run_script("package.py", ["--workspace", str(layout.workspace)])
        if rc != 0:
            return rc
        state["phase"] = "done"
        save_state(layout, state)
        print(f"\n{'=' * 50}")
        print(f"Research complete! Report: {layout.report_path}")
        print(f"{'=' * 50}")
        return 0

    return 0


DISPATCH_ACTION_SCHEMA_VERSION = 1
DISPATCH_RENDERER_VERSION = "deep-research-dispatch-v1"


def _sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _canonical_text(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _research_plan_from_bytes(plan_bytes: bytes) -> dict[str, Any]:
    try:
        plan = json.loads(plan_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise LayoutError(f"Sealed plan bytes are not one JSON object: {exc}") from exc
    if not isinstance(plan, dict) or plan.get("version") != 2:
        raise LayoutError("Sealed plan bytes must be a v2 plan object")
    return plan


def read_sealed_plan(path: str | Path, *, require_pinned_parents: bool = False) -> bytes:
    from artifact_result import secure_read_file

    target = Path(os.path.abspath(path))
    pinned_root = (
        target.parent.parent.parent
        if target.parent.parent.name == "runs"
        else target.parent
    )
    return secure_read_file(
        target,
        allowed_root=pinned_root,
        label="Sealed research plan",
        require_pinned_parents=require_pinned_parents,
    )


def _queue_tasks_for(layout: ResearchLayout, task_ids: list[str]) -> list[dict[str, Any]]:
    from deep_research import _findings_path

    state = _read_research_queue(layout.loop_state_path())
    by_id = {row.get("task_id"): row for row in state.get("tasks", [])}
    tasks: list[dict[str, Any]] = []
    for task_id in task_ids:
        row = by_id.get(task_id)
        if row is None:
            raise LayoutError(f"Task {task_id!r} is missing from the research queue")
        output_path = _findings_path(layout, task_id)
        tasks.append({
            **row,
            "output_path": str(output_path),
            "output_path_quoted": command_arg(output_path),
        })
    return tasks


def build_dispatch_action(
    layout: ResearchLayout,
    dispatch_id: str,
    plan_bytes: bytes,
    *,
    lease_generation: int = 1,
) -> dict[str, Any]:
    """Build or return the immutable semantic action for one dispatch generation."""
    from leases import _group_for, _read_store, read_action, record_action

    store = _read_store(layout)
    generation = int(lease_generation)
    group = [
        lease for lease in _group_for(store, dispatch_id)
        if int(lease.get("lease_generation", 1)) == generation
    ]
    if not group:
        raise LayoutError(
            f"Dispatch {dispatch_id!r} has no leases for generation {generation}"
        )
    if any(lease.get("outcome") != "pending" for lease in group):
        raise LayoutError(f"Dispatch {dispatch_id!r} generation {generation} is not pending")
    existing = read_action(layout, dispatch_id, lease_generation)
    if existing is not None:
        provided_sha256 = hashlib.sha256(plan_bytes).hexdigest()
        if existing.get("plan_sha256") != provided_sha256:
            raise LayoutError(
                f"Dispatch {dispatch_id!r} was prepared for different sealed plan bytes"
            )
        return {
            **existing,
            "launch_key": f"{dispatch_id}:{lease_generation}",
            "leaseAttempts": existing["lease_attempts"],
            "taskIds": sorted(existing["lease_attempts"]),
            "launchKey": f"{dispatch_id}:{lease_generation}",
            "planSha256": existing["plan_sha256"],
        }
    plan = _research_plan_from_bytes(plan_bytes)
    plan_sha256 = hashlib.sha256(plan_bytes).hexdigest()
    task_ids = sorted(lease["task_id"] for lease in group)
    lease_attempts = {lease["task_id"]: int(lease.get("attempt", 1)) for lease in group}
    tasks = _queue_tasks_for(layout, task_ids)
    provider = _search_provider()
    date_str = _current_date_string()
    year_str = _current_year()
    lease = {
        "dispatch_id": dispatch_id,
        "dispatched_at": group[0].get("dispatched_at"),
        "task_ids": task_ids,
        "leases": group,
    }
    dispatch = _subagent_dispatch(
        tasks, layout, date_str, year_str, plan, lease,
        provider=provider, lease_attempts=lease_attempts,
    )
    template = {
        "schemaVersion": DISPATCH_ACTION_SCHEMA_VERSION,
        "rendererVersion": DISPATCH_RENDERER_VERSION,
        "searchProvider": provider,
        "date": date_str,
        "agent": "research",
        "cwd": str(layout.project_root),
        "taskIds": task_ids,
        "prompts": dispatch["prompts"],
        "webRoutes": dispatch["web_routes"],
        "instructions": (
            "Dispatch each listed assignment exactly once with the current host's native "
            "asynchronous subagent mechanism. Bind the returned native job identity to the "
            "dispatch attempt before completing or requeueing any assignment."
        ),
    }
    action_digest = _sha256_text(_canonical_text(template))
    lease_digest = _sha256_text(_canonical_text({
        "dispatchId": dispatch_id,
        "leaseGeneration": lease_generation,
        "leaseAttempts": lease_attempts,
        "taskIds": task_ids,
    }))
    action = record_action(
        layout,
        dispatch_id,
        lease_generation,
        template=template,
        action_digest=action_digest,
        plan_sha256=plan_sha256,
        lease_digest=lease_digest,
        lease_attempts=lease_attempts,
        search_provider=provider,
        date=date_str,
    )
    return {
        **action,
        "launch_key": f"{dispatch_id}:{lease_generation}",
        "leaseAttempts": lease_attempts,
        "lease_attempts": lease_attempts,
        "taskIds": task_ids,
        "task_ids": task_ids,
        "launchKey": f"{dispatch_id}:{lease_generation}",
        "planSha256": plan_sha256,
    }


def dispatch_ready(layout: ResearchLayout, plan_bytes: bytes) -> int:
    """Initialize the exact run queue and lease the next batch from sealed bytes."""
    if not layout.plan_path.exists():
        raise LayoutError(f"Research plan is missing: {layout.plan_path}")
    if not layout.loop_state_path().exists():
        plan = _research_plan_from_bytes(plan_bytes)
        init_loop_engine(plan.get("tasks", []), layout)
        # The checkpoint keeps the registration-aware continuation available to
        # later status/resume calls without re-deriving the run identity.
        state = {
            "phase": "dispatch",
            "loop": 0,
            "query": str(plan.get("query", "")),
            "template": str(plan.get("config", {}).get("template", "survey")),
            "workspace": str(layout.workspace),
            "run_id": layout.run_id,
            "mode": plan.get("config", {}).get("mode", "standard"),
            "polish": False,
            "started_at": now(),
        }
        save_state(layout, state)
    pending = get_pending_tasks(layout)
    if not pending:
        print(json.dumps({
            "action": "no_pending_tasks",
            "run_id": layout.run_id,
            "workspace": str(layout.workspace),
        }, indent=2, ensure_ascii=True))
        return 0
    output_dispatch_instructions(
        pending, layout.workspace, layout, plan_bytes=plan_bytes
    )
    return 0


def get_status(workspace: Path) -> dict[str, Any]:
    """Check workspace state and return current status."""
    return get_status_for_layout(ResearchLayout.resolve(workspace))


def get_status_for_layout(layout: ResearchLayout) -> dict[str, Any]:
    """Status for an already authorized layout (registered or derived)."""
    state = load_state(layout)
    if state is None:
        return {
            "phase": "not_started",
            "message": "No orchestration state found. Run 'run-all' to start.",
        }

    plan_exists = layout.plan_path.exists()
    report_exists = layout.report_path.exists()
    pre_research_exists = layout.pre_research_path.exists()
    audit_exists = layout.audit_path.exists()
    final_audit_exists = layout.final_audit_path.exists()
    package_exists = layout.package_path.exists()

    return {
        "phase": state.get("phase", "unknown"),
        "mode": state.get("mode", "standard"),
        "loop": state.get("loop", 0),
        "query": state.get("query", ""),
        "active_leases": len(active_leases(layout)),
        "started_at": state.get("started_at", ""),
        "files": {
            "pre_research": pre_research_exists,
            "plan": plan_exists,
            "report": report_exists,
            "audit": audit_exists,
            "final_audit": final_audit_exists,
            "report_manifest": layout.report_manifest_path.exists(),
            "package": package_exists,
        },
        "next_action": _recommend_next_action(state.get("phase", "unknown")),
    }


def _recommend_next_action(phase: str) -> str:
    actions = {
        "pre_research": "Complete pre-research search tasks, then run: run-all --resume",
        "planning": "Run: run-all --resume (will create plan automatically)",
        "dispatch": "Dispatch subagents for pending tasks, then run: run-all --resume",
        "gap_analysis": "Run: run-all --resume (will process gaps automatically)",
        "merging": "Run: run-all --resume (will merge automatically)",
        "reporting": "Run: run-all --resume (will generate report automatically)",
        "polishing": "Polish the report (read report_raw.md, rewrite, save to report.md), then run: run-all --resume",
        "auditing": "Run: run-all --resume (will audit evidence automatically)",
        "final_validation": "Run: run-all --resume (will validate the final narrative)",
        "packaging": "Run: run-all --resume (will package automatically)",
        "done": "Research complete. No further action needed.",
        "not_started": "Run: run-all --query '...' --workspace ...",
    }
    return actions.get(phase, "Run: run-all --resume")


def main() -> int:
    import argparse

    parser = argparse.ArgumentParser(description="Orchestrate deep-research pipeline.")
    subparsers = parser.add_subparsers(dest="command", required=True)

    # run-all
    run_parser = subparsers.add_parser("run-all", help="Run the full research pipeline")
    run_parser.add_argument("--query", "-q", help="Research query (required for first run)")
    run_parser.add_argument(
        "--brief", help="One JSON plan brief carrying query, template, mode, items, and fields"
    )
    run_parser.add_argument("--template", "-t", default=None,
                          choices=["comparison", "survey", "technical", "custom"],
                          help="Report template (new run only)")
    run_parser.add_argument("--workspace", "-w", required=True, help="Workspace directory")
    run_parser.add_argument("--resume", action="store_true", help="Resume from last checkpoint")
    run_parser.add_argument("--skip-pre-research", action="store_true",
                          help="Skip landscape discovery even when currency requires it")
    run_parser.add_argument("--discover", action="store_true", help="Force landscape discovery")
    run_parser.add_argument("--mode", choices=["auto", *RESEARCH_MODES], default=None,
                            help="Bounded operation mode (new run only)")
    run_parser.add_argument("--search-tools", help="Comma-separated source selections (new run only)")
    run_parser.add_argument("--items-per-agent", type=int, help="Assignments per child (new run only)")
    run_parser.add_argument("--polish", action="store_true", help="Pause for optional narrative polishing (new run only)")
    run_parser.add_argument("--registration", help="Trusted research registration continuation")

    # status
    status_parser = subparsers.add_parser("status", help="Check orchestration status")
    status_parser.add_argument("--workspace", "-w", required=True, help="Workspace directory")
    status_parser.add_argument("--registration", help="Trusted research registration continuation")

    args = parser.parse_args()

    registered_layout = None
    if getattr(args, "registration", None):
        from layout import read_registration_continuation, resolve_registered_layout

        registration, registration_path = read_registration_continuation(args.registration)
        registered_layout = resolve_registered_layout(
            registration, registration_path=registration_path
        )

    if args.command == "run-all":
        workspace = Path(args.workspace)
        new_run_values = {
            "--query": args.query,
            "--template": args.template,
            "--mode": args.mode,
            "--search-tools": args.search_tools,
            "--items-per-agent": args.items_per_agent,
            "--brief": args.brief,
        }
        brief = None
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
                    + ", ".join(conflicts), file=sys.stderr,
                )
                return 1
        else:
            if args.brief:
                conflicts = [
                    name for name, value in new_run_values.items()
                    if name != "--brief" and value is not None
                ]
                if conflicts:
                    print(
                        "Error: --brief carries the plan parameters; omit "
                        + ", ".join(conflicts),
                        file=sys.stderr,
                    )
                    return 1
                try:
                    brief = json.loads(Path(args.brief).read_text(encoding="utf-8"))
                except (OSError, ValueError) as exc:
                    print(f"Error: {exc}", file=sys.stderr)
                    return 1
                if not isinstance(brief, dict):
                    print("Error: plan brief must be a JSON object", file=sys.stderr)
                    return 1
            elif not args.query:
                print(
                    "Error: --query, --brief, or --resume is required for first run",
                    file=sys.stderr,
                )
                return 1
            if args.discover and args.skip_pre_research:
                print("Error: --discover and --skip-pre-research are mutually exclusive", file=sys.stderr)
                return 1
        return run_all(
            args.query or "", workspace, args.template or "survey",
            resume=args.resume, skip_pre_research=args.skip_pre_research,
            mode=args.mode or "auto", polish=args.polish, discover=args.discover,
            search_tools=args.search_tools, items_per_agent=args.items_per_agent,
            layout=registered_layout, brief=brief,
        )

    if args.command == "status":
        workspace = Path(args.workspace)
        if registered_layout is not None:
            status = get_status_for_layout(registered_layout)
        else:
            status = get_status(workspace)
        print(json.dumps(status, indent=2, ensure_ascii=False))
        return 0

    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except LayoutError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)
