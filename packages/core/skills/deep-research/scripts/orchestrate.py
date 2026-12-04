#!/usr/bin/env python3
"""Meta-orchestration for deep-research: pausable state machine.

Runs all Python-side phases automatically and pauses only when
subagent dispatch is needed. The agent calls `--resume` after
subagents complete.

Phases:
  0. pre_research  - Iterative landscape scan (loop-based)
  1. plan          - Create plan.json from pre-research results
  2. dispatch      - Dispatch research subagents (pauses, batch-aware)
  3. gap_analysis  - Detect coverage gaps, add new tasks if needed
  4. merging       - Merge findings
  5. reporting     - Generate report.md
  5b. polishing    - LLM polish (pauses)
  6. auditing      - Integrity audit
  7. packaging     - Artifact package
"""
from __future__ import annotations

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
    return batch_size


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
    {"id", "status", "attempts", "result", "completed_at", "last_error", "error"}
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
    workspace: Path, query: str, layout: ResearchLayout, max_loops: int = 2
) -> None:
    """Initialize pre-research loop."""
    result = subprocess.run([
        sys.executable, str(PRE_RESEARCH_SCRIPT), "init",
        "-q", query, "-w", str(layout.workspace),
        "--max-loops", str(max_loops),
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

def _deep_research_invocation(layout: ResearchLayout, *args: str) -> str:
    """Return an absolute, shell-quoted invocation for the current shell."""
    invocation = " ".join(
        command_arg(value)
        for value in (
            sys.executable,
            SCRIPTS_DIR / "deep_research.py",
            *args,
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


def _search_tool_instruction(provider: str) -> str:
    """Embed unambiguous provider routing in prompts consumed by fresh host children."""
    if provider == "auto":
        return (
            "For web research, use only the local Search MCP Proxy. Search with "
            "`websearch_search` (OpenCode 1.x), `tools.websearch.search` (OpenCode 2.x), "
            "or `mcp__websearch__search` (Codex/DSH), then fetch promising sources with "
            "the matching `websearch_fetch`, `tools.websearch.fetch`, or "
            "`mcp__websearch__fetch` tool. The Proxy initially follows Exa → Keenable → "
            "You.com. After a fallback-eligible Exa failure, later calls in the same Proxy "
            "process use Keenable → You.com → Exa until the Proxy is recreated. It makes at "
            "most one attempt per eligible position per call, advancing only after a "
            "fallback-eligible failure at that position; do not perform provider fallback "
            "yourself. Do not use direct Exa, direct Keenable, "
            "or direct You.com tools. Do not use native web search/fetch tools: "
            "`websearch_web_search_exa`, `webfetch`, `web_search`, or `web_fetch`."
        )
    if provider == "youcom":
        return (
            "For web research, use only You.com tools. Search with `youdotcom_you-search` "
            "(OpenCode 1.x), `tools.youdotcom.you-search` (OpenCode 2.x), or "
            "`mcp__youdotcom__you-search` (Codex/DSH), then fetch promising sources with "
            "the matching `youdotcom_you-extract`, `tools.youdotcom.you-extract`, or "
            "`mcp__youdotcom__you-extract` tool. Do not use Exa, Keenable, the "
            "Search MCP Proxy, or native web search/fetch tools."
        )
    if provider == "keenable":
        return (
            "For web research, use only Keenable tools. Search with "
            "`keenable_search_web_pages` (OpenCode 1.x), "
            "`tools.keenable.search_web_pages` (OpenCode 2.x), or "
            "`mcp__keenable__search_web_pages` (Codex/DSH), then fetch promising sources "
            "with the matching `keenable_fetch_page_content`, "
            "`tools.keenable.fetch_page_content`, or `mcp__keenable__fetch_page_content` "
            "tool. Do not use Exa. Do not use native web search/fetch tools: "
            "`websearch_web_search_exa`, `webfetch`, `web_search`, or `web_fetch`."
        )
    return (
        "For web research, use only Exa tools. Search with `websearch_web_search_exa` "
        "(OpenCode 1.x), `tools.websearch.web_search_exa` (OpenCode 2.x), or `web_search` "
        "(Codex/DSH), then fetch promising sources with `webfetch` (OpenCode) or "
        "`web_fetch` (Codex/DSH). Do not use Keenable tools in any host form: "
        "`keenable_search_web_pages`, `keenable_fetch_page_content`, "
        "`tools.keenable.search_web_pages`, `tools.keenable.fetch_page_content`, "
        "`mcp__keenable__search_web_pages`, or `mcp__keenable__fetch_page_content`."
    )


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
    task: dict[str, Any], layout: ResearchLayout, date_str: str, year_str: str,
    plan: dict[str, Any],
) -> dict[str, Any]:
    """Describe one host-neutral delegation and its complete child prompt."""
    provider = _search_provider()
    task_id = task["task_id"]
    output_path = Path(task["output_path"])
    validate_invocation = _deep_research_invocation(
        layout, "validate", "--task-id", task_id, "--workspace", str(layout.workspace)
    )
    completion_invocation = _completion_invocation(layout, task_id)
    field_ids = task.get("field_ids", [])
    item_id = task.get("item_id", "")
    items = plan.get("items", [])
    if not isinstance(items, list):
        items = []
    item = next(
        (candidate for candidate in items if isinstance(candidate, dict) and candidate.get("id") == item_id),
        {"id": item_id},
    )
    plan_fields = plan.get("fields", [])
    if not isinstance(plan_fields, list):
        plan_fields = []
    fields_by_id = {
        field.get("id"): field for field in plan_fields
        if isinstance(field, dict) and isinstance(field.get("id"), str)
    }
    fields = [fields_by_id.get(field_id, {"id": field_id}) for field_id in field_ids]
    prompt = "\n".join([
        f"Research {task_id}: {task.get('focus') or task.get('description') or task_id}",
        "",
        f"Research query: {plan.get('query', '')}",
        f"Item details (complete JSON): {json.dumps(item, ensure_ascii=False)}",
        f"Field definitions (complete JSON for every requested field): {json.dumps(fields, indent=2, ensure_ascii=False)}",
        f"Plan path: {layout.plan_path}",
        "The query, item details, and every requested field definition are embedded above. Read the absolute plan path only for additional context; field IDs are not self-describing.",
        f"Current date: {date_str}. Include '{year_str}' in search queries and use current sources; do not rely on training data.",
        f"Task type: {task.get('type', 'web')}",
        f"Item ID: {item_id}",
        f"Field IDs: {json.dumps(field_ids, ensure_ascii=False)}",
        f"Run ID: {layout.run_id}",
        f"Findings directory: {layout.findings_dir}",
        f"Output path: {output_path}",
        f"Shell-quoted output path: {task['output_path_quoted']}",
        f"Shell: {shell_name()}",
        "",
        f"Use the research tools appropriate to the task type. {_search_tool_instruction(provider)} For GitHub or codebase tasks, use the corresponding repository or local-code tools. Read key sources, extract every requested field, cite original sources with publication dates when available, mark uncertainty explicitly, and perform targeted follow-up searches for missing or contradictory evidence.",
        "Write one JSON object to the exact output path with this shape:",
        json.dumps({
            "type": task.get("type", "web"),
            "task_id": task_id,
            "item_id": task.get("item_id", ""),
            "field_ids": field_ids,
            "focus": task.get("focus", ""),
            "iteration": task.get("iteration", 0),
            "findings": [{
                "source": "URL, repository, or file",
                "title": "...",
                "published_date": "YYYY-MM-DD or null",
                "field_data": {field_id: "evidence" for field_id in field_ids},
                "summary": "...",
                "key_quotes": ["..."],
                "relevance": "high|medium|low",
                "uncertain": False,
            }],
            "gaps": ["..."],
        }, indent=2, ensure_ascii=False),
        "Create the parent directory if needed. Use the supplied absolute output path and shell-safe quoted value when writing through a shell.",
        f"Validate the findings with: {validate_invocation}",
        "If validation succeeds, complete this task's durable queue row before returning.",
        f"Complete the validated task with: {completion_invocation}",
        "Do not report success if validation or completion fails. Return a concise evidence summary to the parent agent only after both succeed. The parent will resume the orchestrator after all delegated children finish and complete their own tasks.",
    ])
    return {
        "action": "dispatch_subagent",
        "search_provider": provider,
        "description": f"Research {task_id}",
        "prompt": prompt,
        "name": task_id,
        "cwd": str(layout.project_root),
    }


def output_dispatch_instructions(
    tasks: list[dict[str, Any]], workspace: Path, layout: ResearchLayout
) -> None:
    """Output structured, host-neutral instructions for native subagent dispatch."""
    _reconcile_pending_gap_identities(tasks, layout)

    # Reuse the completion command's canonical path validation.
    from deep_research import _findings_path

    tasks_with_paths = []
    for task in tasks:
        output_path = _findings_path(layout, task["task_id"])
        tasks_with_paths.append({
            **task,
            "output_path": str(output_path),
            "output_path_quoted": command_arg(output_path),
        })
    date_str = _current_date_string()
    year_str = _current_year()
    plan = _research_plan(layout)
    dispatches = [
        _subagent_dispatch(task, layout, date_str, year_str, plan)
        for task in tasks_with_paths
    ]
    common = {
        "search_provider": _search_provider(),
        "workspace": str(layout.workspace),
        "run_id": layout.run_id,
        "findings_dir": str(layout.findings_dir),
        "shell": shell_name(),
        "workspace_quoted": command_arg(layout.workspace),
        "resume_command": resume_command(layout),
        "legacy_resume_command": legacy_resume_command(layout),
        "current_date": date_str,
    }

    if len(dispatches) == 1:
        print(json.dumps({
            "action": "dispatch_subagent",
            **common,
            **{key: value for key, value in dispatches[0].items() if key != "action"},
            "task": tasks_with_paths[0],
            "instruction": (
                "Translate dispatch_subagent into the current host's native asynchronous subagent mechanism. "
                f"After the child finishes, validates its findings, and successfully completes its own queue task, resume with: {_resume_invocation(layout)}"
            ),
        }, indent=2, ensure_ascii=True))
    else:
        print(json.dumps({
            "action": "dispatch_subagents_batch",
            **common,
            "tasks": tasks_with_paths,
            "dispatches": dispatches,
            "instruction": (
                "Translate every dispatch_subagent entry into the current host's native asynchronous subagent mechanism and start independent entries concurrently. "
                f"After all children finish, validate their findings, and successfully complete their own queue tasks, resume with: {_resume_invocation(layout)}"
            ),
        }, indent=2, ensure_ascii=True))


def output_pre_research_instructions(
    task_data: dict[str, Any], workspace: Path, layout: ResearchLayout
) -> None:
    """Output JSON instructions for the agent to do pre-research search."""
    provider = _search_provider()
    date_str = _current_date_string()
    year_str = _current_year()
    # Reuse scan-complete's canonical path validation before emitting a dispatch.
    from pre_research import _pre_findings_path

    task_id = task_data.get("task_id")
    output_path = _pre_findings_path(layout, task_id)
    completion_invocation = _completion_invocation(layout, task_id, pre=True)
    print(json.dumps({
        "action": "pre_research_search",
        "search_provider": provider,
        "workspace": str(layout.workspace),
        "run_id": layout.run_id,
        "pre_findings_dir": str(layout.pre_findings_dir),
        "output_path": str(output_path),
        "output_path_quoted": command_arg(output_path),
        "shell": shell_name(),
        "workspace_quoted": command_arg(layout.workspace),
        "resume_command": resume_command(layout),
        "legacy_resume_command": legacy_resume_command(layout),
        "current_date": date_str,
        "task": task_data,
        "instruction": (
            f"Current date: {date_str}. "
            f"{_search_tool_instruction(provider)} "
            "Search for the MOST RECENT information about the research topic. "
            f"Include '{year_str}' or '{date_str}' in your search queries to get current results. "
            "Do NOT rely on your training data - it may be outdated. "
            "Extract key entities (models, frameworks, projects, etc.) with their latest versions, "
            "vendors, and source URLs. "
            f"Write findings to {command_arg(output_path)} using a {shell_name()} shell command. "
            "The same value is available as output_path and output_path_quoted.\n"
            f"Complete the scan with: {completion_invocation}\n"
            "The scan-complete command validates the canonical pre-findings object before changing the queue. "
            f"After scan-complete succeeds, resume with: {_resume_invocation(layout)}"
        ),
        "output_schema": {
            "task_id": task_id,
            "focus": "...",
            "candidates": [{"name": "...", "vendor": "...", "note": "...", "source": "https://..."}],
            "sources": ["https://..."],
            "summary": "Brief overview of the current landscape",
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
) -> int:
    """Return a nonzero status for checked helper and layout failures."""
    try:
        return _run_all(query, workspace, template, resume, skip_pre_research)
    except LayoutError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1


def _run_all(
    query: str,
    workspace: Path,
    template: str,
    resume: bool = False,
    skip_pre_research: bool = False,
) -> int:
    """Run the full research pipeline with pause/resume support."""
    layout = ResearchLayout.resolve(workspace)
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

    # Identity is validated before creating directories or mutating any state.
    layout.workspace.mkdir(parents=True, exist_ok=True)

    # Phase 0: Pre-research (Landscape Scan)
    if state is None and not skip_pre_research:
        state = {
            "phase": "pre_research",
            "loop": 0,
            "query": query,
            "template": template,
            "workspace": str(layout.workspace),
            "run_id": layout.run_id,
            "started_at": now(),
        }
        save_state(layout, state)

    if state is None and skip_pre_research:
        state = {
            "phase": "planning",
            "loop": 0,
            "query": query,
            "template": template,
            "workspace": str(layout.workspace),
            "run_id": layout.run_id,
            "started_at": now(),
        }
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
            pre_research_init(workspace, state.get("query", query) or query, layout)
            print("Phase 0: Pre-research (landscape scan) initialized.")
        pre_task = pre_research_next(workspace, layout)
        if pre_task:
            output_pre_research_instructions(pre_task, workspace, layout)
            return 0  # Pause - agent needs to do search

        # No more pending tasks, try to complete any in-progress
        # and evaluate
        eval_result = pre_research_evaluate(workspace, layout)
        if eval_result.get("should_continue"):
            pre_task = pre_research_next(workspace, layout)
            if pre_task:
                output_pre_research_instructions(pre_task, workspace, layout)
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
        plan_cmd = [
            "--query", state.get("query", query) or query,
            "--template", plan_template,
            "--output", str(layout.plan_path),
        ]
        if pre_research_path.exists():
            plan_cmd.extend(["--pre-research", str(pre_research_path)])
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
        batch_size = _research_batch_size(plan)

        if pending_tasks is None:
            # Planning can enter dispatch during this same invocation.
            pending_tasks = get_pending_tasks(layout)
        if pending_tasks:
            output_dispatch_instructions(pending_tasks[:batch_size], workspace, layout)
            return 0  # Pause - agent needs to dispatch subagents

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
            return run_all(query, workspace, plan_template, resume=True, skip_pre_research=True)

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
        state["phase"] = "reporting"
        save_state(layout, state)

    # Phase 5: Report
    if state["phase"] == "reporting":
        print("Phase 5: Generating report...")
        rc = run_script("synthesize.py", [
            "--plan", str(layout.plan_path),
            "--findings-dir", str(layout.findings_dir),
            "--output", str(layout.report_path),
        ])
        if rc != 0:
            return rc
        state["phase"] = "polishing"
        save_state(layout, state)

    # Phase 5b: Polish (LLM-powered, pauses for agent)
    if state["phase"] == "polishing":
        print("Phase 5b: Preparing report for LLM polishing...")
        report_path = layout.report_path
        layout.artifacts_dir.mkdir(parents=True, exist_ok=True)
        raw_path = layout.raw_report_path

        if report_path.exists():
            import shutil
            shutil.copy2(report_path, raw_path)

        plan: dict[str, Any] = {}
        plan_path = layout.plan_path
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

        polish_prompt = SKILL_DIR / "prompts" / "polish_report.md"

        print(json.dumps({
            "action": "polish_report",
            "raw_report": str(raw_path),
            "output": str(report_path),
            "plan_context": plan_context,
            "prompt_file": str(polish_prompt),
            "instruction": (
                f"Read the raw report at {raw_path} and the plan context above. "
                "Rewrite the report into a polished, coherent narrative following "
                f"the polish prompt file. Save the polished version to {report_path} "
                "(overwrite). Keep SVG charts and source citations intact. "
                f"After polishing, run: {_resume_invocation(layout)}"
            ),
        }, indent=2, ensure_ascii=False))
        state["phase"] = "auditing"
        save_state(layout, state)
        return 0  # Pause - agent needs to polish

    # Phase 6: Audit
    if state["phase"] == "auditing":
        print("Phase 6: Running integrity audit...")
        layout.artifacts_dir.mkdir(parents=True, exist_ok=True)
        rc = run_script("audit.py", [
            "--plan", str(layout.plan_path),
            "--findings-dir", str(layout.findings_dir),
            "--output", str(layout.audit_path),
        ])
        if rc != 0:
            return rc
        state["phase"] = "packaging"
        save_state(layout, state)

    # Phase 7: Package
    if state["phase"] == "packaging":
        print("Phase 7: Generating artifact package...")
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


def get_status(workspace: Path) -> dict[str, Any]:
    """Check workspace state and return current status."""
    layout = ResearchLayout.resolve(workspace)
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
    package_exists = layout.package_path.exists()

    return {
        "phase": state.get("phase", "unknown"),
        "loop": state.get("loop", 0),
        "query": state.get("query", ""),
        "started_at": state.get("started_at", ""),
        "files": {
            "pre_research": pre_research_exists,
            "plan": plan_exists,
            "report": report_exists,
            "audit": audit_exists,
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
        "auditing": "Run: run-all --resume (will audit automatically)",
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
    run_parser.add_argument("--template", "-t", default="survey",
                          choices=["comparison", "survey", "technical", "custom"])
    run_parser.add_argument("--workspace", "-w", required=True, help="Workspace directory")
    run_parser.add_argument("--resume", action="store_true", help="Resume from last checkpoint")
    run_parser.add_argument("--skip-pre-research", action="store_true",
                          help="Skip pre-research landscape scan phase")

    # status
    status_parser = subparsers.add_parser("status", help="Check orchestration status")
    status_parser.add_argument("--workspace", "-w", required=True, help="Workspace directory")

    args = parser.parse_args()

    if args.command == "run-all":
        workspace = Path(args.workspace)
        if not args.resume and not args.query:
            print("Error: --query is required for first run (or use --resume)", file=sys.stderr)
            return 1
        return run_all(
            args.query or "", workspace, args.template,
            resume=args.resume, skip_pre_research=args.skip_pre_research,
        )

    if args.command == "status":
        workspace = Path(args.workspace)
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
