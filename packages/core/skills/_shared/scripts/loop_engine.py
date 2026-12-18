#!/usr/bin/env python3
"""
Loop Engine - Durable task queue for iterative skill workflows.

Manages a JSON-based task queue per skill, stored in .omagents/loops/<skill>/tasks.json.
Supports: init, next, complete, fail (with retry), status, summary, reset, add.

Usage:
    loop_engine.py init <skill> '<tasks_json>'
    loop_engine.py next <skill>
    loop_engine.py complete <skill> <task_id> [result]
    loop_engine.py fail <skill> <task_id> [error]
    loop_engine.py status <skill>
    loop_engine.py summary <skill>
    loop_engine.py reset <skill>
    loop_engine.py add <skill> '<task_json>'

State machine per task:
    pending -> (execute) -> completed (success) or pending/retry (fail, attempts < 3) or blocked (fail, attempts >= 3)
"""

import errno
import json
import os
import sys
import tempfile
import time
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

MAX_ATTEMPTS = 3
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
    {"id", "status", "attempts", "result", "completed_at", "last_error", "error"}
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


def _validate_state(state, reject_id_aliases=False):
    if not isinstance(state, dict):
        raise LoopEngineError("Loop state must be an object")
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


def cmd_init(skill, tasks_json):
    with _queue_lock(skill):
        tasks = _parse_json(tasks_json, "task list")
        if not isinstance(tasks, list):
            raise LoopEngineError("Task list must be a JSON array")
        for index, task in enumerate(tasks):
            _validate_task_shape(task, index)
        for index, task in enumerate(tasks):
            task.setdefault("id", index + 1)
            task["status"] = "pending"
            task["attempts"] = 0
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
        validate_state(state, reject_id_aliases=True)
        _save(skill, state)
        print(f"Initialized {len(tasks)} tasks for '{skill}' at {_state_path(skill)}")


def cmd_next(skill):
    state = _load(skill)
    for task in state["tasks"]:
        if task["status"] == "pending":
            print(json.dumps(task, ensure_ascii=False))
            return
    print("null")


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


def cmd_complete(skill, task_id, result=""):
    with _queue_lock(skill):
        state = _load(skill)
        task = _find_task_by_id(state, task_id)
        if task is None:
            raise LoopEngineError(f"Task {task_id} not found")
        if task["status"] == "completed":
            print(f"Task {task_id} already completed; no changes")
            return
        if task["status"] != "pending":
            raise LoopEngineError(f"Task {task_id} is {task['status']}; cannot complete")
        task["status"] = "completed"
        task["result"] = result
        task["completed_at"] = datetime.now().isoformat()
        state["updated_at"] = datetime.now().isoformat()
        _save(skill, state)
        print(f"Task {task_id} completed: {result}")


def cmd_fail(skill, task_id, error=""):
    with _queue_lock(skill):
        state = _load(skill)
        task = _find_task_by_id(state, task_id)
        if task is None:
            raise LoopEngineError(f"Task {task_id} not found")
        if task["status"] != "pending":
            raise LoopEngineError(f"Task {task_id} is {task['status']}; cannot fail")
        task["attempts"] += 1
        task["last_error"] = error
        if task["attempts"] >= MAX_ATTEMPTS:
            task["status"] = "blocked"
            task["error"] = error
            print(f"Task {task_id} BLOCKED after {MAX_ATTEMPTS} attempts: {error}")
        else:
            task["status"] = "pending"
            state["stats"]["retried"] += 1
            print(f"Task {task_id} retry {task['attempts']}/{MAX_ATTEMPTS}: {error}")
        state["updated_at"] = datetime.now().isoformat()
        _save(skill, state)


def cmd_status(skill):
    state = _load(skill)
    stats = state["stats"]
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
    "next": lambda args: cmd_next(args[0]),
    "complete": lambda args: cmd_complete(args[0], args[1], args[2] if len(args) > 2 else ""),
    "fail": lambda args: cmd_fail(args[0], args[1], args[2] if len(args) > 2 else ""),
    "status": lambda args: cmd_status(args[0]),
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
