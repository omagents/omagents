"""Run-scoped dispatch leases and checked research queue transitions.

Lease records correlate research tasks with host children. They never infer a
child outcome: callers must supply native terminal outcomes explicitly, and a
host Job Board remains authoritative whenever a ``job_id`` is present.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import tempfile
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from layout import LayoutError, ResearchLayout

SKILL_DIR = Path(__file__).resolve().parent.parent
LOOP_ENGINE = SKILL_DIR.parent / "_shared" / "scripts" / "loop_engine.py"
_SPEC = importlib.util.spec_from_file_location("omagents_research_lease_loop", LOOP_ENGINE)
_LOOP = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_LOOP)
LoopEngineError = _LOOP.LoopEngineError

TERMINAL_REQUEUE_OUTCOMES = {"failed", "interrupted", "cancelled"}
COMPLETION_OUTCOMES = {"completed", "no_evidence"}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


@contextmanager
def _project_cwd(layout: ResearchLayout):
    previous = Path.cwd()
    os.chdir(layout.project_root)
    try:
        yield
    finally:
        os.chdir(previous)


def _atomic_write(path: Path, value: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as stream:
            temporary = Path(stream.name)
            json.dump(value, stream, indent=2, ensure_ascii=False)
            stream.flush()
            os.fsync(stream.fileno())
        _LOOP.atomic_replace(temporary, path)
        temporary = None
    finally:
        if temporary is not None:
            try:
                _LOOP.atomic_unlink(temporary)
            except FileNotFoundError:
                pass


def _read_store(layout: ResearchLayout) -> dict[str, Any]:
    path = layout.leases_path
    if not path.exists():
        return {"version": 1, "run_id": layout.run_id, "leases": {}}
    try:
        store = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise LayoutError(f"Dispatch lease store is unreadable: {path}: {exc}") from exc
    if (
        not isinstance(store, dict)
        or store.get("version") != 1
        or store.get("run_id") != layout.run_id
        or not isinstance(store.get("leases"), dict)
        or any(not isinstance(key, str) or not isinstance(value, dict) for key, value in store["leases"].items())
    ):
        raise LayoutError(f"Dispatch lease store is invalid: {path}")
    return store


def _history_snapshot(lease: dict[str, Any], outcome: str, reason: str) -> dict[str, Any]:
    snapshot = {
        key: value
        for key, value in lease.items()
        if key not in {"history", "requeue_available"}
    }
    snapshot.update({"outcome": outcome, "ended_at": _now(), "reason": reason})
    return snapshot


def create_attempts(
    layout: ResearchLayout, groups: list[list[dict[str, Any]]]
) -> list[dict[str, Any]]:
    """Create one child identity per group and one attempt lease per task."""
    if not groups or any(not group for group in groups):
        raise LayoutError("Dispatch attempts require non-empty task groups")
    with _project_cwd(layout), _LOOP._queue_lock(layout.loop_skill()):
        store = _read_store(layout)
        dispatched_at = _now()
        children: list[dict[str, Any]] = []
        for group in groups:
            dispatch_id = f"{layout.run_id}:{uuid.uuid4().hex}"
            task_ids: list[str] = []
            records: list[dict[str, Any]] = []
            for task in group:
                task_id = task.get("task_id")
                if not isinstance(task_id, str) or not task_id.strip():
                    raise LayoutError("Every leased task requires a nonblank string task_id")
                previous = store["leases"].get(task_id)
                if previous and previous.get("outcome") == "pending":
                    raise LayoutError(f"Task {task_id!r} already has a pending dispatch lease")
                if previous and previous.get("outcome") in COMPLETION_OUTCOMES:
                    raise LayoutError(f"Task {task_id!r} already has a terminal evidence outcome")
                attempt = (previous or {}).get("attempt", 0) + 1
                if type(attempt) is not int or attempt < 1:
                    raise LayoutError(f"Task {task_id!r} has an invalid lease attempt")
                lease = {
                    "task_id": task_id,
                    "attempt": attempt,
                    "dispatch_id": dispatch_id,
                    "dispatched_at": dispatched_at,
                    "outcome": "pending",
                    "job_id": None,
                    "history": list((previous or {}).get("history", [])),
                }
                store["leases"][task_id] = lease
                task_ids.append(task_id)
                records.append(dict(lease))
            children.append({
                "dispatch_id": dispatch_id,
                "dispatched_at": dispatched_at,
                "task_ids": task_ids,
                "leases": records,
            })
        _atomic_write(layout.leases_path, store)
    return children


def active_leases(
    layout: ResearchLayout, task_ids: set[str] | None = None
) -> list[dict[str, Any]]:
    store = _read_store(layout)
    return [
        dict(lease)
        for task_id, lease in store["leases"].items()
        if lease.get("outcome") == "pending"
        and (task_ids is None or task_id in task_ids)
    ]


def bind_job(
    layout: ResearchLayout, task_id: str, dispatch_id: str, job_id: str
) -> dict[str, Any]:
    """Bind one native child ID to every assignment in its dispatch group."""
    if not all(isinstance(value, str) and value.strip() for value in (task_id, dispatch_id, job_id)):
        raise LayoutError("bind requires non-empty task_id, dispatch_id, and job_id")
    with _project_cwd(layout), _LOOP._queue_lock(layout.loop_skill()):
        store = _read_store(layout)
        primary = store["leases"].get(task_id)
        if not primary or primary.get("dispatch_id") != dispatch_id or primary.get("outcome") != "pending":
            raise LayoutError(f"Task {task_id!r} has no matching pending dispatch lease")
        group = [
            lease for lease in store["leases"].values()
            if lease.get("dispatch_id") == dispatch_id and lease.get("outcome") == "pending"
        ]
        bound_at = _now()
        for lease in group:
            lease["job_id"] = job_id
            lease["job_bound_at"] = bound_at
        _atomic_write(layout.leases_path, store)
        return {
            **dict(primary),
            "bound_task_ids": sorted(lease["task_id"] for lease in group),
        }


def requeue(
    layout: ResearchLayout,
    task_id: str,
    dispatch_id: str,
    outcome: str,
    reason: str,
    pre: bool = False,
) -> dict[str, Any]:
    """Reconcile every unfinished assignment owned by one terminal native child."""
    if outcome not in TERMINAL_REQUEUE_OUTCOMES:
        raise LayoutError(
            f"Requeue outcome must be one of {sorted(TERMINAL_REQUEUE_OUTCOMES)}; "
            "successful completion requires validated evidence"
        )
    if not isinstance(reason, str) or not reason.strip():
        raise LayoutError("Requeue requires an explicit evidence/native-outcome reason")
    skill = layout.loop_skill(pre=pre)
    with _project_cwd(layout), _LOOP._queue_lock(skill):
        store = _read_store(layout)
        primary = store["leases"].get(task_id)
        if not primary or primary.get("dispatch_id") != dispatch_id:
            raise LayoutError(f"Task {task_id!r} has no matching dispatch lease")
        if primary.get("outcome") in COMPLETION_OUTCOMES:
            raise LayoutError(f"Task {task_id!r} already has a terminal evidence outcome")
        targets = [
            lease for lease in store["leases"].values()
            if lease.get("dispatch_id") == dispatch_id
            and lease.get("outcome") not in COMPLETION_OUTCOMES
        ]
        for lease in targets:
            if lease.get("outcome") == "pending":
                lease.setdefault("history", []).append(
                    _history_snapshot(lease, outcome, reason.strip())
                )
            elif lease.get("outcome") != outcome:
                raise LayoutError(
                    f"Task {lease['task_id']!r} was already reconciled as {lease.get('outcome')!r}"
                )
            lease["outcome"] = outcome
            lease["requeue_available"] = True
            lease["requeue_reason"] = reason.strip()

        queue = _LOOP._load(skill)
        for lease in targets:
            row = _LOOP._find_task_by_id(queue, lease["task_id"])
            if row is None:
                raise LayoutError(f"Task {lease['task_id']} not found in research queue")
            if row["status"] == "completed":
                raise LayoutError(
                    f"Task {lease['task_id']} is already completed in the research queue; "
                    "requeue cannot overwrite validated coverage"
                )
            row["status"] = "pending"
            row["attempts"] = 0
            row.pop("error", None)
            row.pop("last_error", None)
            row["requeued_at"] = _now()
            row["requeue_outcome"] = outcome
        if targets:
            queue["updated_at"] = _now()
            _LOOP._save(skill, queue)
        _atomic_write(layout.leases_path, store)
        return {
            **dict(primary),
            "requeued_task_ids": sorted(lease["task_id"] for lease in targets),
        }


def _atomic_write_bytes(path: Path, contents: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb", dir=path.parent, prefix=f".{path.name}.",
            suffix=".tmp", delete=False,
        ) as stream:
            temporary = Path(stream.name)
            stream.write(contents)
            stream.flush()
            os.fsync(stream.fileno())
        _LOOP.atomic_replace(temporary, path)
        temporary = None
    finally:
        if temporary is not None:
            try:
                _LOOP.atomic_unlink(temporary)
            except FileNotFoundError:
                pass


def _restore_file(path: Path, original: bytes | None) -> None:
    if original is None:
        try:
            _LOOP.atomic_unlink(path)
        except FileNotFoundError:
            return
    else:
        _atomic_write_bytes(path, original)


def _same_evidence(path: Path, evidence: dict[str, Any]) -> bool:
    """Compatibility comparison for commits that predate durable digests."""
    try:
        return json.loads(path.read_text(encoding="utf-8")) == evidence
    except (OSError, json.JSONDecodeError):
        return False


def _digest(contents: bytes) -> str:
    return hashlib.sha256(contents).hexdigest()


def _snapshot_path(layout: ResearchLayout, task_id: str, digest: str, pre: bool) -> Path:
    if (
        not isinstance(task_id, str) or not task_id.strip()
        or not isinstance(digest, str)
        or re_fullmatch_digest(digest) is None
    ):
        raise LayoutError("Evidence snapshot requires a task ID and SHA-256 digest")
    root = layout.storage_dir / "evidence" if layout.legacy else layout.storage_dir / "state" / "evidence"
    lane = "pre" if pre else "main"
    task_digest = hashlib.sha256(task_id.encode("utf-8")).hexdigest()
    return root / lane / f"{task_digest}-{digest}.json"


def re_fullmatch_digest(value: str):
    import re
    return re.fullmatch(r"[0-9a-f]{64}", value)


def _canonical_evidence_path(layout: ResearchLayout, task_id: str, pre: bool) -> Path:
    if (
        not isinstance(task_id, str) or not task_id.strip()
        or task_id in {".", ".."} or "/" in task_id or "\\" in task_id
        or Path(task_id).drive or Path(task_id).is_absolute()
    ):
        raise LayoutError(f"Invalid evidence task identity: {task_id!r}")
    directory = layout.pre_findings_dir if pre else layout.findings_dir
    return directory / f"{task_id}.json"


def _row_digest(row: dict[str, Any]) -> str | None:
    digest = row.get("evidence_sha256")
    if digest is None:
        return None
    if not isinstance(digest, str) or re_fullmatch_digest(digest) is None:
        raise LayoutError(f"Task {row.get('task_id')!r} has an invalid committed evidence digest")
    return digest


def _snapshot_bytes(layout: ResearchLayout, task_id: str, digest: str, pre: bool) -> bytes:
    path = _snapshot_path(layout, task_id, digest, pre)
    try:
        contents = path.read_bytes()
    except OSError as exc:
        raise LayoutError(f"Committed evidence snapshot is missing for {task_id!r}: {path}") from exc
    if _digest(contents) != digest:
        raise LayoutError(f"Committed evidence snapshot digest mismatch for {task_id!r}")
    return contents


def _restore_last_good(
    layout: ResearchLayout,
    task_id: str,
    row: dict[str, Any],
    lease: dict[str, Any] | None,
    evidence_path: Path,
    pre: bool,
) -> None:
    digest = _row_digest(row) or (_row_digest(lease) if lease is not None else None)
    if digest is None:
        return
    _atomic_write_bytes(evidence_path, _snapshot_bytes(layout, task_id, digest, pre))


def _reconcile_one_queue(layout: ResearchLayout, pre: bool) -> None:
    queue_path = layout.loop_state_path(pre=pre)
    if not queue_path.exists():
        return
    skill = layout.loop_skill(pre=pre)
    with _project_cwd(layout), _LOOP._queue_lock(skill):
        try:
            if layout.legacy:
                queue = json.loads(queue_path.read_text(encoding="utf-8"))
                if isinstance(queue, dict):
                    queue.setdefault("stats", {})
                _LOOP.validate_state(queue)
            else:
                queue = _LOOP._load(skill)
        except (LoopEngineError, OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise LayoutError(f"Research loop queue is invalid or ambiguous: {queue_path}: {exc}") from exc
        store = _read_store(layout)
        lease_writes = False
        queue_writes = False
        for index, row in enumerate(queue.get("tasks", [])):
            task_id = row.get("task_id")
            if not isinstance(task_id, str) or not task_id.strip():
                raise LayoutError(
                    f"Research loop queue is invalid: {queue_path}: "
                    f"task row {index} requires a nonblank string task_id"
                )
            lease = store["leases"].get(task_id)
            if row.get("status") != "completed":
                if lease and lease.get("outcome") in COMPLETION_OUTCOMES:
                    raise LayoutError(
                        f"Task {task_id!r} has a completed lease but queue status {row.get('status')!r}"
                    )
                continue
            digest = _row_digest(row)
            outcome = row.get("outcome", "completed")
            if outcome not in COMPLETION_OUTCOMES:
                raise LayoutError(f"Task {task_id!r} has an invalid committed outcome")
            evidence_path = _canonical_evidence_path(layout, task_id, pre)
            recorded_path = row.get("evidence_path")
            if recorded_path is not None and Path(str(recorded_path)).resolve() != evidence_path.resolve():
                raise LayoutError(f"Task {task_id!r} committed evidence path is not canonical")
            if digest is None:
                if not lease or lease.get("outcome") != "pending":
                    # Genuine pre-digest legacy rows remain readable and unchanged.
                    continue
                # A pre-digest writer's queue completion is its commit record.
                # Bind that legacy canonical payload once; all later retries use
                # the persisted digest instead of comparing the file to itself.
                try:
                    contents = evidence_path.read_bytes()
                    if not isinstance(json.loads(contents), dict):
                        raise ValueError("expected an evidence object")
                except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
                    raise LayoutError(
                        f"Cannot recover pre-digest queue completion for {task_id!r}: {exc}"
                    ) from exc
                digest = _digest(contents)
                _atomic_write_bytes(_snapshot_path(layout, task_id, digest, pre), contents)
                row["outcome"] = outcome
                row["evidence_path"] = str(evidence_path)
                row["evidence_sha256"] = digest
                if lease.get("dispatch_id"):
                    row["dispatch_id"] = lease["dispatch_id"]
                queue_writes = True
            else:
                contents = _snapshot_bytes(layout, task_id, digest, pre)

            if lease is not None and lease.get("outcome") == "pending":
                if row.get("dispatch_id") and lease.get("dispatch_id") != row["dispatch_id"]:
                    raise LayoutError(f"Task {task_id!r} queue and lease dispatch identities disagree")
                lease["outcome"] = outcome
                lease["completed_at"] = _now()
                lease["evidence_path"] = str(evidence_path)
                lease["evidence_sha256"] = digest
                lease.pop("requeue_available", None)
                lease_writes = True
            elif lease is not None and lease.get("outcome") in COMPLETION_OUTCOMES:
                if lease.get("outcome") != outcome or _row_digest(lease) != digest:
                    raise LayoutError(f"Task {task_id!r} queue and lease commits disagree")
            elif lease is not None:
                raise LayoutError(
                    f"Task {task_id!r} is queue-completed but its lease is {lease.get('outcome')!r}"
                )
            if not evidence_path.exists() or _digest(evidence_path.read_bytes()) != digest:
                _atomic_write_bytes(evidence_path, contents)
        if queue_writes:
            queue["updated_at"] = _now()
            _LOOP._save(skill, queue)
        if lease_writes:
            _atomic_write(layout.leases_path, store)


def reconcile_completion_state(layout: ResearchLayout, pre: bool | None = None) -> None:
    """Finalize only queue-committed evidence; never infer success from a file."""
    if pre is not None:
        _reconcile_one_queue(layout, pre)
        return
    _reconcile_one_queue(layout, False)
    _reconcile_one_queue(layout, True)


def require_no_active_leases(layout: ResearchLayout) -> None:
    active = active_leases(layout)
    if active:
        identities = ", ".join(sorted(lease["task_id"] for lease in active))
        raise LayoutError(f"Active dispatch leases remain; reporting is blocked: {identities}")


def _evidence_contents(
    evidence: dict[str, Any] | None,
    evidence_path: Path,
    evidence_bytes: bytes | None,
) -> bytes | None:
    if evidence is None:
        return None
    if evidence_bytes is None:
        if evidence_path.exists():
            evidence_bytes = evidence_path.read_bytes()
        else:
            evidence_bytes = json.dumps(evidence, indent=2, ensure_ascii=False).encode("utf-8")
    if not isinstance(evidence_bytes, bytes):
        raise LayoutError("evidence_bytes must be the exact validated UTF-8 byte stream")
    try:
        parsed = json.loads(evidence_bytes)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise LayoutError(f"Validated evidence bytes are not one JSON object: {exc}") from exc
    if parsed != evidence:
        raise LayoutError("Validated evidence object and evidence_bytes disagree")
    return evidence_bytes


def complete_task(
    layout: ResearchLayout,
    task_id: str,
    *,
    outcome: str,
    result: str,
    evidence_path: Path,
    dispatch_id: str | None,
    require_lease: bool,
    pre: bool = False,
    max_seconds: int | None = None,
    evidence: dict[str, Any] | None = None,
    evidence_bytes: bytes | None = None,
) -> str:
    """Commit exact evidence bytes and queue/lease state as one retryable transaction."""
    if outcome not in COMPLETION_OUTCOMES:
        raise LayoutError(f"Invalid evidence completion outcome: {outcome}")
    reconcile_completion_state(layout, pre=pre)
    skill = layout.loop_skill(pre=pre)
    queue_path = layout.loop_state_path(pre=pre)
    with _project_cwd(layout), _LOOP._queue_lock(skill):
        store = _read_store(layout)
        lease = store["leases"].get(task_id)
        if require_lease and not lease:
            raise LayoutError(f"Task {task_id!r} has no dispatch lease")
        queue = _LOOP._load(skill)
        row = _LOOP._find_task_by_id(queue, task_id)
        if row is None:
            raise LayoutError(f"Task {task_id} not found in research queue")
        contents = _evidence_contents(evidence, evidence_path, evidence_bytes)
        current_digest = _digest(contents) if contents is not None else None

        if (lease and lease.get("outcome") in COMPLETION_OUTCOMES) or row["status"] == "completed":
            committed_outcome = (
                lease.get("outcome") if lease and lease.get("outcome") in COMPLETION_OUTCOMES
                else row.get("outcome")
            )
            if row["status"] != "completed":
                raise LayoutError(f"Task {task_id!r} lease is complete but its queue row is not")
            if lease and dispatch_id and lease.get("dispatch_id") != dispatch_id:
                raise LayoutError(f"Task {task_id!r} was completed by another dispatch")
            committed_digest = _row_digest(row) or (_row_digest(lease) if lease else None)
            mismatch = outcome != committed_outcome
            if committed_digest is not None:
                mismatch = mismatch or current_digest != committed_digest
            elif evidence is not None:
                # Only genuine pre-digest commits use the legacy semantic check.
                mismatch = mismatch or not _same_evidence(evidence_path, evidence)
            if mismatch:
                _restore_last_good(layout, task_id, row, lease, evidence_path, pre)
                raise LayoutError(
                    f"Task {task_id!r} was already committed with different evidence or outcome"
                )
            if committed_digest is not None:
                _restore_last_good(layout, task_id, row, lease, evidence_path, pre)
            return str(committed_outcome)

        if lease:
            if lease.get("outcome") != "pending":
                raise LayoutError(
                    f"Task {task_id!r} requires a new attempt after {lease.get('outcome')!r}"
                )
            if dispatch_id and lease.get("dispatch_id") != dispatch_id:
                raise LayoutError(f"Task {task_id!r} dispatch_id does not match its active lease")
            if not dispatch_id:
                dispatch_id = lease.get("dispatch_id")
            if max_seconds is not None:
                raw_started = lease.get("dispatched_at")
                try:
                    started = datetime.fromisoformat(str(raw_started).replace("Z", "+00:00"))
                    if started.tzinfo is None:
                        started = started.replace(tzinfo=timezone.utc)
                    elapsed = (datetime.now(timezone.utc) - started).total_seconds()
                except (TypeError, ValueError) as exc:
                    raise LayoutError(
                        f"Task {task_id!r} has an invalid dispatched_at lease timestamp"
                    ) from exc
                if elapsed > max_seconds:
                    raise LayoutError(
                        f"Task {task_id!r} dispatch deadline exceeded: "
                        f"{elapsed:.0f}s > {max_seconds}s; reconcile the native outcome before retrying"
                    )
        if row["status"] != "pending":
            raise LayoutError(f"Task {task_id} is {row['status']}; cannot complete")

        original_evidence = evidence_path.read_bytes() if evidence_path.exists() else None
        original_queue = queue_path.read_bytes()
        original_leases = layout.leases_path.read_bytes() if layout.leases_path.exists() else None
        try:
            if contents is not None and current_digest is not None:
                _atomic_write_bytes(
                    _snapshot_path(layout, task_id, current_digest, pre), contents
                )
                _atomic_write_bytes(evidence_path, contents)
            row["status"] = "completed"
            row["result"] = result
            row["completed_at"] = _now()
            row["outcome"] = outcome
            row["evidence_path"] = str(evidence_path)
            if current_digest is not None:
                row["evidence_sha256"] = current_digest
            if dispatch_id:
                row["dispatch_id"] = dispatch_id
            queue["updated_at"] = _now()
            _LOOP._save(skill, queue)

            if lease:
                lease["outcome"] = outcome
                lease["completed_at"] = _now()
                lease["evidence_path"] = str(evidence_path)
                if current_digest is not None:
                    lease["evidence_sha256"] = current_digest
                lease.pop("requeue_available", None)
                _atomic_write(layout.leases_path, store)
        except Exception as exc:
            try:
                _restore_file(evidence_path, original_evidence)
                _restore_file(queue_path, original_queue)
                _restore_file(layout.leases_path, original_leases)
            except Exception as rollback_error:
                raise LayoutError(
                    f"{exc}; rollback also failed: {rollback_error}"
                ) from exc
            raise
        return outcome
