#!/usr/bin/env python3
"""
Loop Engine - Durable task queue for iterative skill workflows.

Manages a JSON-based task queue per skill, stored in .omagents/loops/<skill>/tasks.json.
Supports: init, ensure, next, complete, fail, budget, status, summary, reset, add.

Usage:
    loop_engine.py init <skill> '<tasks_json>'
    loop_engine.py ensure <skill> '<tasks_json>' [--plan <plan-json>] [--max-attempts N] [--max-tasks N]
    loop_engine.py next <skill>
    loop_engine.py complete <skill> <task_id> [result]
    loop_engine.py complete <skill> <task_id> --evidence <result-json>
    loop_engine.py fail <skill> <task_id> [error]
    loop_engine.py fail <skill> <task_id> --failure '<metadata_json>'
    loop_engine.py budget <skill> [--max-attempts N] [--max-tasks N] --reason '<reason>'
    loop_engine.py status <skill> [--json]
    loop_engine.py summary <skill>
    loop_engine.py reset <skill>
    loop_engine.py add <skill> '<task_json>'

State machine per task:
    pending -> (execute) -> completed (success) or pending/retry (retryable failure) or blocked.
    Legacy failures retain the three-attempt ceiling. Structured failures classify terminal outcomes and repeated no-progress keys.
    `next` reads but never claims a row; it is not a parallel lease or completion proof.
"""

import errno
import hashlib
import json
import os
import sys
import tempfile
import time
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

MAX_ATTEMPTS = 3
MAX_EVIDENCE_BYTES = 4 * 1024 * 1024
MAX_FAILURE_KEY_LENGTH = 256
MAX_FAILURE_MESSAGE_LENGTH = 4000
BUDGET_HISTORY_LIMIT = 20
FAILURE_KINDS = frozenset({"transient", "permanent", "interrupted", "cancelled"})
LOOP_BASE = Path(".omagents") / "loops"
WINDOWS_LOCK_RETRY_DELAY = 0.05
WINDOWS_LOCK_RETRY_ERRNOS = frozenset(
    {
        errno.EACCES,
        errno.EAGAIN,
        errno.EDEADLK,
        getattr(errno, "EDEADLOCK", errno.EDEADLK),
    }
)
# Windows scanners, search indexers, and antivirus software can hold a short
# lived handle on a freshly written temporary file or its destination. A
# MoveFileEx-backed os.replace then fails with ERROR_ACCESS_DENIED (5),
# ERROR_SHARING_VIOLATION (32), or ERROR_LOCK_VIOLATION (33) even though the
# queue lock serializes every writer. Retry only those transient sharing
# failures, with a bounded budget so a real permission problem still surfaces.
ATOMIC_REPLACE_ATTEMPTS = 20
ATOMIC_REPLACE_INITIAL_DELAY = 0.025
ATOMIC_REPLACE_MAX_DELAY = 0.1
TRANSIENT_FILE_ERROR_ERRNOS = frozenset(
    {errno.EACCES, errno.EPERM, errno.EBUSY, errno.EAGAIN}
)
TRANSIENT_FILE_ERROR_WINERRORS = frozenset({5, 32, 33})
TASK_RUNTIME_FIELDS = frozenset(
    {
        "id", "status", "attempts", "result", "completed_at", "last_error", "error",
        "blocked_reason", "failure_history", "evidence",
    }
)


class LoopEngineError(Exception):
    """A user-facing queue validation or transition error."""


def _state_path(skill):
    if not isinstance(skill, str) or not skill.strip():
        raise LoopEngineError("Skill must be a non-empty string")
    skill_path = Path(skill)
    if not skill_path.parts or skill_path.is_absolute() or ".." in skill_path.parts:
        raise LoopEngineError(f"Invalid skill path: {skill!r}")
    path = LOOP_BASE / skill_path / "tasks.json"
    base = LOOP_BASE.resolve()
    try:
        path.resolve().relative_to(base)
    except (OSError, ValueError) as exc:
        raise LoopEngineError(f"Skill path escapes the loop store: {skill!r}") from exc
    return path


def _parse_json(value, label):
    try:
        return json.loads(value)
    except (json.JSONDecodeError, TypeError) as exc:
        raise LoopEngineError(f"Invalid {label} JSON: {exc}") from exc


def _validate_sha256(value, label):
    if (
        not isinstance(value, str)
        or len(value) != 64
        or any(character not in "0123456789abcdef" for character in value)
    ):
        raise LoopEngineError(f"{label} must be a lowercase SHA-256 hash")
    return value


def _positive_int(value, label):
    if isinstance(value, bool):
        raise LoopEngineError(f"{label} must be a positive integer")
    try:
        parsed = int(value)
    except (TypeError, ValueError) as exc:
        raise LoopEngineError(f"{label} must be a positive integer") from exc
    if parsed < 1 or str(parsed) != str(value):
        raise LoopEngineError(f"{label} must be a positive integer")
    return parsed


def _parse_options(args, value_options=frozenset(), flag_options=frozenset()):
    options = {}
    index = 0
    while index < len(args):
        name = args[index]
        if name in flag_options:
            if name in options:
                raise LoopEngineError(f"Duplicate option {name}")
            options[name] = True
            index += 1
            continue
        if name not in value_options:
            raise LoopEngineError(f"Unsupported option: {name}")
        if name in options or index + 1 >= len(args):
            raise LoopEngineError(f"Option {name} requires one value and no duplicates")
        options[name] = args[index + 1]
        index += 2
    return options


def _validate_task_shape(task, index):
    if not isinstance(task, dict):
        raise LoopEngineError(f"Task row {index} must be an object")
    if "id" in task and (type(task["id"]) is not int or task["id"] < 1):
        raise LoopEngineError(f"Task row {index} id must be a positive integer")
    if "task_id" in task and (
        not isinstance(task["task_id"], str) or not task["task_id"].strip()
    ):
        raise LoopEngineError(f"Task row {index} task_id must be a non-empty string")


def _validate_unique_ids(tasks):
    seen_ids = set()
    seen_task_ids = set()
    for index, task in enumerate(tasks):
        task_id = task.get("task_id")
        if task_id is not None:
            if task_id in seen_task_ids:
                raise LoopEngineError(f"Duplicate task_id {task_id!r} at row {index}")
            seen_task_ids.add(task_id)
        numeric_id = task["id"]
        if numeric_id in seen_ids:
            raise LoopEngineError(f"Duplicate numeric id {numeric_id} at row {index}")
        seen_ids.add(numeric_id)


def _task_aliases(task):
    aliases = {str(task["id"])}
    if task.get("task_id") is not None:
        aliases.add(task["task_id"])
    return aliases


def _validate_id_aliases(tasks):
    owners = {}
    for index, task in enumerate(tasks):
        for alias in sorted(_task_aliases(task)):
            previous = owners.get(alias)
            if previous is not None and previous != index:
                raise LoopEngineError(
                    f"Identifier alias {alias!r} is shared by task rows "
                    f"{previous} and {index}"
                )
            owners[alias] = index


def _validate_new_id_aliases(tasks, task):
    new_aliases = _task_aliases(task)
    for index, existing in enumerate(tasks):
        collisions = new_aliases & _task_aliases(existing)
        if collisions:
            alias = sorted(collisions)[0]
            raise LoopEngineError(
                f"Identifier alias {alias!r} would be shared by task rows "
                f"{index} and {len(tasks)}"
            )


def _refresh_stats(state):
    tasks = state["tasks"]
    retried = state["stats"].get("retried", 0)
    state["stats"] = {
        "total": len(tasks),
        "pending": sum(task["status"] == "pending" for task in tasks),
        "completed": sum(task["status"] == "completed" for task in tasks),
        "blocked": sum(task["status"] == "blocked" for task in tasks),
        "retried": retried,
    }


def _validate_evidence_record(evidence, label):
    if not isinstance(evidence, dict):
        raise LoopEngineError(f"{label} must be an object")
    if not isinstance(evidence.get("path"), str) or not evidence["path"]:
        raise LoopEngineError(f"{label}.path must be a non-empty string")
    _validate_sha256(evidence.get("sha256"), f"{label}.sha256")
    _validate_sha256(evidence.get("planSha256"), f"{label}.planSha256")
    if not isinstance(evidence.get("status"), str) or not evidence["status"]:
        raise LoopEngineError(f"{label}.status must be a non-empty string")
    if type(evidence.get("verified")) is not bool:
        raise LoopEngineError(f"{label}.verified must be a boolean")
    if not isinstance(evidence.get("execution"), str) or not evidence["execution"]:
        raise LoopEngineError(f"{label}.execution must be a non-empty string")


def _validate_state(state, reject_id_aliases=False):
    if not isinstance(state, dict):
        raise LoopEngineError("Loop state must be an object")
    if "plan_sha256" in state:
        _validate_sha256(state["plan_sha256"], "plan_sha256")
    budget = state.get("budget")
    if budget is not None:
        if not isinstance(budget, dict):
            raise LoopEngineError("Loop budget must be an object")
        for key in ("maxAttempts", "maxTasks"):
            if key in budget:
                _positive_int(budget[key], f"budget.{key}")
    if "budget_history" in state and not isinstance(state["budget_history"], list):
        raise LoopEngineError("Loop budget_history must be a list")
    tasks = state.get("tasks")
    stats = state.get("stats")
    if not isinstance(tasks, list):
        raise LoopEngineError("Loop state tasks must be a list")
    if not isinstance(stats, dict):
        raise LoopEngineError("Loop state stats must be an object")
    for index, task in enumerate(tasks):
        _validate_task_shape(task, index)
        if "id" not in task:
            raise LoopEngineError(f"Task row {index} requires a numeric id")
        status = task.get("status")
        if not isinstance(status, str) or status not in {
            "pending",
            "completed",
            "blocked",
        }:
            raise LoopEngineError(f"Task row {index} has an invalid status")
        if type(task.get("attempts")) is not int or task["attempts"] < 0:
            raise LoopEngineError(f"Task row {index} attempts must be a non-negative integer")
        if "evidence" in task:
            _validate_evidence_record(task["evidence"], f"Task row {index} evidence")
        history = task.get("failure_history")
        if history is not None:
            if not isinstance(history, list) or len(history) > MAX_ATTEMPTS:
                raise LoopEngineError(f"Task row {index} failure_history must be a bounded list")
            for entry in history:
                if not isinstance(entry, dict):
                    raise LoopEngineError(f"Task row {index} failure entry must be an object")
                _positive_int(entry.get("attempt"), f"Task row {index} failure attempt")
                if entry.get("kind") not in FAILURE_KINDS:
                    raise LoopEngineError(f"Task row {index} failure kind is invalid")
                if not isinstance(entry.get("message"), str):
                    raise LoopEngineError(f"Task row {index} failure message must be a string")
                if "key" in entry and not isinstance(entry["key"], str):
                    raise LoopEngineError(f"Task row {index} failure key must be a string")
                if "evidence" in entry:
                    _validate_evidence_record(entry["evidence"], f"Task row {index} failure evidence")
    _validate_unique_ids(tasks)
    if reject_id_aliases:
        _validate_id_aliases(tasks)
    if "retried" in stats and (type(stats["retried"]) is not int or stats["retried"] < 0):
        raise LoopEngineError("Loop stats retried must be a non-negative integer")
    _refresh_stats(state)


def validate_state(state, reject_id_aliases=False):
    """Validate one parsed queue snapshot and refresh its in-memory row stats."""
    _validate_state(state, reject_id_aliases=reject_id_aliases)
    return state


def _load(skill):
    path = _state_path(skill)
    if not path.exists():
        raise LoopEngineError(f"No loop found for '{skill}'. Run 'init' first.")
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise LoopEngineError(f"Unable to load loop '{skill}': {exc}") from exc
    validate_state(state)
    return state


def _is_transient_file_error(exc):
    """Report whether a file operation failed for a recoverable sharing reason."""
    winerror = getattr(exc, "winerror", None)
    if winerror in TRANSIENT_FILE_ERROR_WINERRORS:
        return True
    return getattr(exc, "errno", None) in TRANSIENT_FILE_ERROR_ERRNOS


def _retry_transient_file_operation(operation, *args):
    """Run a file operation again while transient sharing errors persist."""
    for attempt in range(1, ATOMIC_REPLACE_ATTEMPTS + 1):
        try:
            return operation(*args)
        except OSError as exc:
            if attempt == ATOMIC_REPLACE_ATTEMPTS or not _is_transient_file_error(exc):
                raise
            time.sleep(
                min(
                    ATOMIC_REPLACE_INITIAL_DELAY * (2 ** (attempt - 1)),
                    ATOMIC_REPLACE_MAX_DELAY,
                )
            )


def atomic_replace(source, target):
    """Atomically replace a path, tolerating transient Windows sharing errors."""
    _retry_transient_file_operation(os.replace, source, target)


def atomic_unlink(path):
    """Remove a path, tolerating transient Windows sharing errors."""
    _retry_transient_file_operation(os.unlink, path)


def _acquire_windows_lock(lock_file, msvcrt):
    while True:
        try:
            lock_file.seek(0)
            msvcrt.locking(lock_file.fileno(), msvcrt.LK_LOCK, 1)
            return
        except OSError as exc:
            if exc.errno not in WINDOWS_LOCK_RETRY_ERRNOS:
                raise
            # LK_LOCK gives up after about ten seconds; contention must not
            # turn a valid queued mutation into a permanent failure.
            time.sleep(WINDOWS_LOCK_RETRY_DELAY)


@contextmanager
def _queue_lock(skill):
    path = _state_path(skill)
    path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = path.with_name(path.name + ".lock")
    with open(lock_path, "a+b") as lock_file:
        if os.name == "nt":
            import msvcrt

            lock_file.seek(0, os.SEEK_END)
            if lock_file.tell() == 0:
                lock_file.write(b"\0")
                lock_file.flush()
            _acquire_windows_lock(lock_file, msvcrt)
        else:
            import fcntl

            fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            if os.name == "nt":
                lock_file.seek(0)
                msvcrt.locking(lock_file.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)


def _save(skill, state):
    path = _state_path(skill)
    path.parent.mkdir(parents=True, exist_ok=True)
    _refresh_stats(state)
    temp_name = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as temp_file:
            temp_name = temp_file.name
            json.dump(state, temp_file, indent=2, ensure_ascii=False)
            temp_file.flush()
            os.fsync(temp_file.fileno())
        atomic_replace(temp_name, path)
        temp_name = None
    finally:
        if temp_name is not None:
            try:
                atomic_unlink(temp_name)
            except FileNotFoundError:
                pass


def _prepare_tasks(tasks_json):
    tasks = _parse_json(tasks_json, "task list")
    if not isinstance(tasks, list):
        raise LoopEngineError("Task list must be a JSON array")
    for index, task in enumerate(tasks):
        _validate_task_shape(task, index)
    for index, task in enumerate(tasks):
        task.setdefault("id", index + 1)
        task["status"] = "pending"
        task["attempts"] = 0
    return tasks


def _create_queue(skill, tasks_json, plan=None, budget=None):
    tasks = _prepare_tasks(tasks_json)
    if budget and budget.get("maxTasks", len(tasks)) < len(tasks):
        raise LoopEngineError("BUDGET_EXHAUSTED: initial tasks exceed maxTasks")
    now = datetime.now().isoformat()
    state = {
        "skill": skill,
        "created_at": now,
        "updated_at": now,
        "tasks": tasks,
        "stats": {
            "total": len(tasks),
            "pending": len(tasks),
            "completed": 0,
            "blocked": 0,
            "retried": 0,
        },
    }
    if plan is not None:
        state["plan_sha256"] = plan["sha256"]
        state["plan_path"] = plan["path"]
    if budget:
        state["budget"] = budget
    validate_state(state, reject_id_aliases=True)
    _save(skill, state)
    return state


def _budget_status(state):
    budget = state.get("budget", {})
    attempts_used = sum(task["attempts"] for task in state["tasks"])
    tasks_used = len(state["tasks"])
    max_attempts = budget.get("maxAttempts")
    max_tasks = budget.get("maxTasks")
    return {
        "maxAttempts": max_attempts,
        "maxTasks": max_tasks,
        "attemptsUsed": attempts_used,
        "tasksUsed": tasks_used,
        "exhausted": (
            (max_attempts is not None and attempts_used >= max_attempts)
            or (max_tasks is not None and tasks_used > max_tasks)
        ),
    }


def _ensure_definitions_match(state, tasks):
    for expected in tasks:
        aliases = _task_aliases(expected)
        matches = [
            task for task in state["tasks"] if aliases & _task_aliases(task)
        ]
        if len(matches) != 1 or _task_definition(matches[0]) != _task_definition(expected):
            raise LoopEngineError("Existing loop has a different task definition")


def cmd_init(skill, tasks_json):
    with _queue_lock(skill):
        if _state_path(skill).exists():
            raise LoopEngineError("Loop already exists; use ensure to resume or reset before a new campaign")
        state = _create_queue(skill, tasks_json)
        print(f"Initialized {len(state['tasks'])} tasks for '{skill}' at {_state_path(skill)}")


def cmd_ensure(skill, tasks_json, *args):
    options = _parse_options(
        args,
        value_options=frozenset({"--plan", "--max-attempts", "--max-tasks"}),
    )
    plan = _read_plan(skill, options["--plan"]) if "--plan" in options else None
    budget = {}
    if "--max-attempts" in options:
        budget["maxAttempts"] = _positive_int(options["--max-attempts"], "--max-attempts")
    if "--max-tasks" in options:
        budget["maxTasks"] = _positive_int(options["--max-tasks"], "--max-tasks")

    with _queue_lock(skill):
        if not _state_path(skill).exists():
            state = _create_queue(skill, tasks_json, plan, budget)
            print(f"Initialized {len(state['tasks'])} tasks for '{skill}' at {_state_path(skill)}")
            return

        state = _load(skill)
        if state.get("plan_sha256") != (plan["sha256"] if plan is not None else None):
            raise LoopEngineError("Existing loop is bound to a different plan")
        current_budget = state.get("budget", {})
        if any(current_budget.get(key) != value for key, value in budget.items()):
            raise LoopEngineError("Use budget to review and increase an existing queue budget")
        tasks = _prepare_tasks(tasks_json)
        _ensure_definitions_match(state, tasks)
        print(f"Loop for '{skill}' already exists; no changes")


def cmd_next(skill):
    state = _load(skill)
    pending = next((task for task in state["tasks"] if task["status"] == "pending"), None)
    if pending is None:
        print("null")
        return
    if _budget_status(state)["exhausted"]:
        raise LoopEngineError("BUDGET_EXHAUSTED: review the queue and explicitly increase its budget")
    print(json.dumps(pending, ensure_ascii=False))


def cmd_budget(skill, *args):
    options = _parse_options(
        args,
        value_options=frozenset({"--max-attempts", "--max-tasks", "--reason"}),
    )
    reason = options.get("--reason", "").strip()
    if not reason or len(reason) > 2000:
        raise LoopEngineError("Budget review requires a non-empty reason of at most 2000 characters")
    if "--max-attempts" not in options and "--max-tasks" not in options:
        raise LoopEngineError("Budget review requires --max-attempts or --max-tasks")

    with _queue_lock(skill):
        state = _load(skill)
        before = dict(state.get("budget", {}))
        after = dict(before)
        if "--max-attempts" in options:
            after["maxAttempts"] = _positive_int(options["--max-attempts"], "--max-attempts")
        if "--max-tasks" in options:
            after["maxTasks"] = _positive_int(options["--max-tasks"], "--max-tasks")
        for key, value in after.items():
            if key in before and value < before[key]:
                raise LoopEngineError(f"Budget {key} cannot be decreased")
        if after == before:
            raise LoopEngineError("Budget review must increase at least one limit")
        status = _budget_status(state)
        if after.get("maxAttempts", status["attemptsUsed"]) < status["attemptsUsed"]:
            raise LoopEngineError("Budget maxAttempts cannot be below attempts already used")
        if after.get("maxTasks", status["tasksUsed"]) < status["tasksUsed"]:
            raise LoopEngineError("Budget maxTasks cannot be below tasks already present")

        now = datetime.now().isoformat()
        state["budget"] = after
        history = state.setdefault("budget_history", [])
        history.append({"before": before, "after": after, "reason": reason, "recorded_at": now})
        if len(history) > BUDGET_HISTORY_LIMIT:
            del history[:-BUDGET_HISTORY_LIMIT]
        state["updated_at"] = now
        _save(skill, state)
        print(json.dumps({"budget": _budget_status(state), "reason": reason}, ensure_ascii=False))


def _find_task_by_id(state, task_id):
    """Find one task by numeric id or task_id, rejecting legacy ambiguity."""
    task_id_str = str(task_id)
    matches = [
        (index, task)
        for index, task in enumerate(state["tasks"])
        if str(task.get("id", "")) == task_id_str
        or task.get("task_id") == task_id_str
    ]
    if len(matches) > 1:
        rows = ", ".join(str(index) for index, _ in matches)
        raise LoopEngineError(
            f"Task {task_id_str!r} is ambiguous; matches {len(matches)} tasks "
            f"at rows {rows}"
        )
    return matches[0][1] if matches else None


def _read_project_json(path_value, label):
    root = Path.cwd().resolve()
    try:
        supplied = Path(path_value)
        absolute = (supplied if supplied.is_absolute() else root / supplied).resolve()
        relative = absolute.relative_to(root).as_posix()
        if not absolute.is_file() or absolute.stat().st_size > MAX_EVIDENCE_BYTES:
            raise LoopEngineError(f"{label} must be a regular file within the size limit")
        raw = absolute.read_bytes()
        document = json.loads(raw.decode("utf-8"))
    except LoopEngineError:
        raise
    except (OSError, TypeError, ValueError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise LoopEngineError(f"Unable to read {label.lower()}: {exc}") from exc
    if not isinstance(document, dict):
        raise LoopEngineError(f"{label} must contain a JSON object")
    return relative, raw, document


def _read_plan(skill, plan_path):
    relative, raw, document = _read_project_json(plan_path, "Plan")
    if document.get("kind") != "code-maintenance-plan" or document.get("mode") != skill:
        raise LoopEngineError("Plan kind and mode must match the queue skill")
    return {"path": relative, "sha256": hashlib.sha256(raw).hexdigest()}


def _read_evidence(state, evidence_path):
    relative, raw, document = _read_project_json(evidence_path, "Evidence")
    if document.get("kind") != "code-maintenance-result":
        raise LoopEngineError("Evidence must be a code-maintenance-result object")
    plan_sha256 = document.get("planSha256")
    _validate_sha256(plan_sha256, "evidence.planSha256")
    if state.get("plan_sha256") is not None and state["plan_sha256"] != plan_sha256:
        raise LoopEngineError("Evidence belongs to a different plan")
    status = document.get("status")
    verified = document.get("verified")
    if not isinstance(status, str) or not status or type(verified) is not bool:
        raise LoopEngineError("Evidence status and verified flag are invalid")
    trust = document.get("trust")
    if not isinstance(trust, dict) or not isinstance(trust.get("execution"), str):
        raise LoopEngineError("Evidence trust.execution is required")
    for field in ("verificationSha256", "finalArtifactsSha256"):
        if document.get(field) is not None:
            _validate_sha256(document[field], f"evidence.{field}")
    return {
        "path": relative,
        "sha256": hashlib.sha256(raw).hexdigest(),
        "planSha256": plan_sha256,
        "status": status,
        "verified": verified,
        "execution": trust["execution"],
        "verificationSha256": document.get("verificationSha256"),
        "finalArtifactsSha256": document.get("finalArtifactsSha256"),
    }


def cmd_complete(skill, task_id, result="", *args):
    structured = result == "--evidence"
    if structured and len(args) != 1:
        raise LoopEngineError("--evidence requires exactly one result JSON path")
    if not structured and args:
        raise LoopEngineError(f"Unsupported completion arguments: {args}")

    with _queue_lock(skill):
        state = _load(skill)
        task = _find_task_by_id(state, task_id)
        if task is None:
            raise LoopEngineError(f"Task {task_id} not found")
        if task["status"] == "completed":
            if not structured:
                print(f"Task {task_id} already completed; no changes")
                return
            evidence = _read_evidence(state, args[0])
            if task.get("evidence") != evidence:
                raise LoopEngineError(f"Task {task_id} is already completed with different evidence")
            print(f"Task {task_id} already completed with identical evidence; no changes")
            return
        if task["status"] != "pending":
            raise LoopEngineError(f"Task {task_id} is {task['status']}; cannot complete")

        evidence = None
        if structured:
            if "plan_sha256" not in state:
                raise LoopEngineError("Evidence completion requires a plan-bound queue")
            evidence = _read_evidence(state, args[0])
            if (
                evidence["status"] != "verified"
                or evidence["verified"] is not True
                or evidence["execution"] != "same-operation"
            ):
                raise LoopEngineError("Completion evidence must be verified by the same operation")
            result = evidence["path"]

        task["status"] = "completed"
        task["result"] = result
        if evidence is not None:
            task["evidence"] = evidence
        task["completed_at"] = datetime.now().isoformat()
        state["updated_at"] = datetime.now().isoformat()
        _save(skill, state)
        print(f"Task {task_id} completed: {result}")


def _failure_metadata(error, args):
    if error != "--failure":
        if args:
            raise LoopEngineError(f"Unsupported failure arguments: {args}")
        return None
    if len(args) != 1:
        raise LoopEngineError("--failure requires exactly one metadata JSON object")
    metadata = _parse_json(args[0], "failure metadata")
    if not isinstance(metadata, dict) or set(metadata) - {"kind", "message", "key", "evidence"}:
        raise LoopEngineError("Failure metadata must contain only kind, message, key, and evidence")
    kind = metadata.get("kind")
    if kind not in FAILURE_KINDS:
        raise LoopEngineError(f"Failure kind must be one of {sorted(FAILURE_KINDS)}")
    message = metadata.get("message")
    if (
        not isinstance(message, str)
        or not message.strip()
        or len(message) > MAX_FAILURE_MESSAGE_LENGTH
    ):
        raise LoopEngineError("Failure message must be non-empty and bounded")
    key = metadata.get("key")
    if key is not None and (
        not isinstance(key, str) or not key.strip() or len(key) > MAX_FAILURE_KEY_LENGTH
    ):
        raise LoopEngineError("Failure key must be non-empty and bounded")
    evidence = metadata.get("evidence")
    if evidence is not None and (not isinstance(evidence, str) or not evidence.strip()):
        raise LoopEngineError("Failure evidence must be a non-empty path string")
    return {
        "kind": kind,
        "message": message,
        "key": key,
        "evidence": metadata.get("evidence"),
    }


def cmd_fail(skill, task_id, error="", *args):
    metadata = _failure_metadata(error, args)
    with _queue_lock(skill):
        state = _load(skill)
        task = _find_task_by_id(state, task_id)
        if task is None:
            raise LoopEngineError(f"Task {task_id} not found")
        if task["status"] != "pending":
            raise LoopEngineError(f"Task {task_id} is {task['status']}; cannot fail")

        message = metadata["message"] if metadata is not None else error
        task["attempts"] += 1
        task["last_error"] = message
        blocked_reason = None
        if metadata is not None:
            entry = {
                "attempt": task["attempts"],
                "kind": metadata["kind"],
                "message": message,
                "recorded_at": datetime.now().isoformat(),
            }
            if metadata["key"] is not None:
                entry["key"] = metadata["key"]
            if metadata["evidence"] is not None:
                entry["evidence"] = _read_evidence(state, metadata["evidence"])
            history = task.setdefault("failure_history", [])
            previous_key = history[-1].get("key") if history else None
            history.append(entry)
            if metadata["kind"] != "transient":
                blocked_reason = metadata["kind"]
            elif metadata["key"] is not None and metadata["key"] == previous_key:
                blocked_reason = "repeated-failure"
            elif task["attempts"] >= MAX_ATTEMPTS:
                blocked_reason = "attempt-limit"
        elif task["attempts"] >= MAX_ATTEMPTS:
            task["status"] = "blocked"

        if metadata is not None and blocked_reason is not None:
            task["blocked_reason"] = blocked_reason
        if task["status"] == "blocked" or blocked_reason is not None:
            task["status"] = "blocked"
            task["error"] = message
            print(f"Task {task_id} BLOCKED after {task['attempts']} attempts: {message}")
        else:
            task["status"] = "pending"
            state["stats"]["retried"] += 1
            print(f"Task {task_id} retry {task['attempts']}/{MAX_ATTEMPTS}: {message}")
        state["updated_at"] = datetime.now().isoformat()
        _save(skill, state)


def _task_identity(task):
    return task.get("task_id", str(task["id"]))


def cmd_status(skill, *args):
    options = _parse_options(args, flag_options=frozenset({"--json"}))
    state = _load(skill)
    stats = state["stats"]
    if options.get("--json"):
        all_completed = stats["total"] > 0 and stats["completed"] == stats["total"]
        all_verified = all_completed and all(
            task.get("evidence", {}).get("status") == "verified"
            and task.get("evidence", {}).get("verified") is True
            and task.get("evidence", {}).get("execution") == "same-operation"
            for task in state["tasks"]
        )
        print(json.dumps({
            "skill": state["skill"],
            **stats,
            "planSha256": state.get("plan_sha256"),
            "planPath": state.get("plan_path"),
            "budget": _budget_status(state),
            "pendingTaskIds": [_task_identity(task) for task in state["tasks"] if task["status"] == "pending"],
            "blockedTaskIds": [_task_identity(task) for task in state["tasks"] if task["status"] == "blocked"],
            "noPending": stats["pending"] == 0,
            "allRowsCompleted": all_completed,
            "allRowsVerified": all_verified,
        }, ensure_ascii=False))
        return
    print(
        f"Total: {stats['total']} | "
        f"Completed: {stats['completed']} | "
        f"Pending: {stats['pending']} | "
        f"Blocked: {stats['blocked']} | "
        f"Retried: {stats['retried']}"
    )


def cmd_summary(skill):
    state = _load(skill)
    icons = {"completed": "[x]", "blocked": "[!]", "pending": "[ ]"}
    for task in state["tasks"]:
        icon = icons.get(task["status"], "[?]")
        desc = task.get("description", task.get("file", task.get("name", "unknown")))
        extra = ""
        if task["status"] == "blocked":
            extra = f"  ERROR: {task.get('error', 'unknown')}"
        elif task["status"] == "completed":
            extra = f"  -> {task.get('result', '')}"
        elif task.get("attempts", 0) > 0:
            extra = f"  (attempts: {task['attempts']})"
        print(f"{icon} #{task['id']} {desc}{extra}")
    stats = state["stats"]
    print(
        f"\nCompleted: {stats['completed']}/{stats['total']} | "
        f"Blocked: {stats['blocked']} | Pending: {stats['pending']}"
    )


def cmd_reset(skill):
    with _queue_lock(skill):
        path = _state_path(skill)
        if path.exists():
            atomic_unlink(path)
            print(f"Reset loop for '{skill}'")
        else:
            print(f"No loop found for '{skill}'")


def _task_definition(task):
    definition = {
        key: value for key, value in task.items() if key not in TASK_RUNTIME_FIELDS
    }
    return json.dumps(
        definition, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    )


def cmd_add(skill, task_json):
    with _queue_lock(skill):
        state = _load(skill)
        task = _parse_json(task_json, "task")
        _validate_task_shape(task, 0)
        if "task_id" in task:
            existing = next(
                (row for row in state["tasks"] if row.get("task_id") == task["task_id"]),
                None,
            )
            if existing is not None:
                if _task_definition(existing) != _task_definition(task):
                    raise LoopEngineError(
                        f"Task {task['task_id']!r} already exists with a different definition"
                    )
                print(f"Task {task['task_id']!r} already exists; no changes")
                return
        max_tasks = state.get("budget", {}).get("maxTasks")
        if max_tasks is not None and len(state["tasks"]) >= max_tasks:
            raise LoopEngineError("BUDGET_EXHAUSTED: adding this task would exceed maxTasks")
        max_id = max((row["id"] for row in state["tasks"]), default=0)
        task["id"] = max_id + 1
        task["status"] = "pending"
        task["attempts"] = 0
        _validate_new_id_aliases(state["tasks"], task)
        state["tasks"].append(task)
        state["updated_at"] = datetime.now().isoformat()
        _save(skill, state)
        print(f"Added task #{task['id']} to '{skill}'")


COMMANDS = {
    "init": lambda args: cmd_init(args[0], args[1]),
    "ensure": lambda args: cmd_ensure(args[0], args[1], *args[2:]),
    "next": lambda args: cmd_next(args[0]),
    "complete": lambda args: cmd_complete(args[0], args[1], *args[2:]),
    "fail": lambda args: cmd_fail(args[0], args[1], *args[2:]),
    "budget": lambda args: cmd_budget(args[0], *args[1:]),
    "status": lambda args: cmd_status(args[0], *args[1:]),
    "summary": lambda args: cmd_summary(args[0]),
    "reset": lambda args: cmd_reset(args[0]),
    "add": lambda args: cmd_add(args[0], args[1]),
}


def main():
    os.environ["PYTHONIOENCODING"] = "utf-8"
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")

    if len(sys.argv) == 2 and sys.argv[1] in {"-h", "--help"}:
        print(__doc__)
        return
    if len(sys.argv) < 3 or sys.argv[1] not in COMMANDS:
        print(__doc__)
        sys.exit(1)
    cmd = sys.argv[1]
    args = sys.argv[2:]
    try:
        COMMANDS[cmd](args)
    except LoopEngineError as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
