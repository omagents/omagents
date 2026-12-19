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
ATTEMPT_STATES = ("prepared", "starting", "admitted")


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
    actions = store.setdefault("actions", {})
    if not isinstance(actions, dict) or any(
        not isinstance(key, str) or not isinstance(value, dict)
        for key, value in actions.items()
    ):
        raise LayoutError(f"Dispatch action store is invalid: {path}")
    records = store.setdefault("requeue_records", {})
    if not isinstance(records, dict) or any(
        not isinstance(dispatch_key, str)
        or not isinstance(lane, dict)
        or any(
            not isinstance(key, str) or not isinstance(record, dict)
            for key, record in lane.items()
        )
        for dispatch_key, lane in records.items()
    ):
        raise LayoutError(f"Dispatch requeue journal is invalid: {path}")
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
    layout: ResearchLayout,
    groups: list[list[dict[str, Any]]],
    *,
    dispatch_id: str | None = None,
    lease_generation: int = 1,
) -> list[dict[str, Any]]:
    """Create one child identity per group and one attempt lease per task.

    Reusing a dispatch identity with a higher ``lease_generation`` opens the next
    native generation for the still-unfinished members only; completed members
    keep their own lease rows and are never re-dispatched.
    """
    if not isinstance(lease_generation, int) or lease_generation < 1:
        raise LayoutError("Dispatch attempts require a positive lease generation")
    if not groups or any(not group for group in groups):
        raise LayoutError("Dispatch attempts require non-empty task groups")
    with _project_cwd(layout), _LOOP._queue_lock(layout.loop_skill()):
        store = _read_store(layout)
        dispatched_at = _now()
        children: list[dict[str, Any]] = []
        for group in groups:
            # "-" instead of ":" keeps the generated id usable as a filename on
            # Windows, where the completion manifest cache embeds it in a path.
            group_dispatch_id = dispatch_id or f"{layout.run_id}-{uuid.uuid4().hex}"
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
                    "dispatch_id": group_dispatch_id,
                    "dispatched_at": dispatched_at,
                    "outcome": "pending",
                    "lease_generation": lease_generation,
                    "job_id": None,
                    "history": list((previous or {}).get("history", [])),
                }
                store["leases"][task_id] = lease
                task_ids.append(task_id)
                records.append(dict(lease))
            children.append({
                "dispatch_id": group_dispatch_id,
                "lease_generation": lease_generation,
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
    layout: ResearchLayout,
    task_id: str,
    dispatch_id: str,
    job_id: str,
    host_attempt_id: str | None = None,
) -> dict[str, Any]:
    """Record native admission for every assignment in its dispatch group.

    A prepared/starting attempt must admit with the exact same hostAttemptId; a
    late attempt can never bind a fresh dispatch generation. Legacy callers
    without a prepared attempt keep the historical idempotent binding.
    """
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
        prepared = [
            lease for lease in group
            if lease.get("attempt_state") in ATTEMPT_STATES
        ]
        if prepared:
            expected = {lease.get("host_attempt_id") for lease in prepared}
            if len(expected) != 1 or None in expected:
                raise LayoutError(f"Dispatch {dispatch_id!r} has an ambiguous native attempt")
            bound_attempt = next(iter(expected))
            if host_attempt_id is not None and host_attempt_id != bound_attempt:
                raise LayoutError(
                    f"Dispatch {dispatch_id!r} belongs to a different native attempt"
                )
            host_attempt_id = bound_attempt
            admitted = [
                lease for lease in prepared if lease.get("attempt_state") == "admitted"
            ]
            if admitted:
                if any(lease.get("job_id") != job_id for lease in admitted):
                    raise LayoutError(
                        f"Dispatch {dispatch_id!r} is already admitted to another job"
                    )
        elif host_attempt_id is not None:
            raise LayoutError(
                f"Dispatch {dispatch_id!r} has no prepared attempt to admit"
            )
        bound_at = _now()
        for lease in group:
            lease["job_id"] = job_id
            lease["job_bound_at"] = bound_at
            if host_attempt_id is not None:
                lease["host_attempt_id"] = host_attempt_id
                lease["attempt_state"] = "admitted"
        _atomic_write(layout.leases_path, store)
        return {
            **dict(primary),
            "bound_task_ids": sorted(lease["task_id"] for lease in group),
            **({} if host_attempt_id is None else {"host_attempt_id": host_attempt_id}),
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


def _same_evidence(
    layout: ResearchLayout, path: Path, evidence: dict[str, Any]
) -> bool:
    """Compatibility comparison for commits that predate durable digests."""
    from artifact_result import secure_read_file

    try:
        return json.loads(
            secure_read_file(
                path,
                allowed_root=layout.storage_dir,
                label="Evidence",
                require_pinned_parents=layout.registration_path is not None,
            )
        ) == evidence
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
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
    from artifact_result import secure_read_file

    path = _snapshot_path(layout, task_id, digest, pre)
    try:
        contents = secure_read_file(
            path,
            allowed_root=layout.storage_dir,
            label="Committed evidence snapshot",
            require_pinned_parents=layout.registration_path is not None,
        )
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
                mismatch = mismatch or not _same_evidence(layout, evidence_path, evidence)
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

        if evidence_path.exists():
            from artifact_result import secure_read_file

            original_evidence = secure_read_file(
                evidence_path,
                allowed_root=layout.storage_dir,
                label="Evidence",
                require_pinned_parents=layout.registration_path is not None,
            )
        else:
            original_evidence = None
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


def _require_hex(value: str | None, label: str) -> str:
    if not isinstance(value, str) or re_fullmatch_digest(value) is None:
        raise LayoutError(f"{label} must be a lowercase SHA-256 digest")
    return value


def _group_for(
    store: dict[str, Any], dispatch_id: str, lease_generation: int | None = None
) -> list[dict[str, Any]]:
    group = [
        lease for lease in store["leases"].values()
        if lease.get("dispatch_id") == dispatch_id
    ]
    if lease_generation is not None:
        group = [
            lease for lease in group
            if int(lease.get("lease_generation", 1)) == lease_generation
        ]
    return group


def current_generation(store: dict[str, Any], dispatch_id: str) -> int:
    group = _group_for(store, dispatch_id)
    if not group:
        return 1
    return max(int(lease.get("lease_generation", 1)) for lease in group)


def _attempt_identity(group: list[dict[str, Any]]) -> str | None:
    identities = {lease.get("host_attempt_id") for lease in group}
    if len(identities) != 1:
        raise LayoutError("A dispatch group must share one native attempt identity")
    return next(iter(identities))


def record_action(
    layout: ResearchLayout,
    dispatch_id: str,
    lease_generation: int,
    *,
    template: dict[str, Any],
    action_digest: str,
    plan_sha256: str,
    lease_digest: str,
    lease_attempts: dict[str, int],
    search_provider: str,
    date: str,
) -> dict[str, Any]:
    """Persist one immutable semantic action snapshot per dispatch generation."""
    if not isinstance(dispatch_id, str) or not dispatch_id.strip():
        raise LayoutError("An action record requires a dispatch identity")
    if not isinstance(lease_generation, int) or lease_generation < 1:
        raise LayoutError("An action record requires a positive lease generation")
    if not isinstance(template, dict) or not template:
        raise LayoutError("An action record requires a semantic template")
    _require_hex(action_digest, "action_digest")
    _require_hex(plan_sha256, "plan_sha256")
    _require_hex(lease_digest, "lease_digest")
    if not isinstance(lease_attempts, dict) or any(
        not isinstance(key, str) or not key.strip() or type(value) is not int or value < 1
        for key, value in lease_attempts.items()
    ):
        raise LayoutError("An action record requires per-task lease attempts")
    with _project_cwd(layout), _LOOP._queue_lock(layout.loop_skill()):
        store = _read_store(layout)
        actions = store.setdefault("actions", {})
        lane = actions.setdefault(dispatch_id, {})
        existing = lane.get(str(lease_generation))
        record = {
            "dispatch_id": dispatch_id,
            "lease_generation": lease_generation,
            "template": template,
            "action_digest": action_digest,
            "plan_sha256": plan_sha256,
            "lease_digest": lease_digest,
            "lease_attempts": lease_attempts,
            "search_provider": search_provider,
            "date": date,
            "recorded_at": _now(),
        }
        if existing is not None:
            if (
                existing.get("action_digest") != action_digest
                or existing.get("plan_sha256") != plan_sha256
                or existing.get("lease_digest") != lease_digest
                or existing.get("template") != template
            ):
                raise LayoutError(
                    f"Dispatch {dispatch_id!r} already has a different immutable action"
                )
            return dict(existing)
        lane[str(lease_generation)] = record
        _atomic_write(layout.leases_path, store)
        return dict(record)


def read_action(
    layout: ResearchLayout, dispatch_id: str, lease_generation: int
) -> dict[str, Any] | None:
    store = _read_store(layout)
    lane = store.get("actions", {}).get(dispatch_id)
    if not isinstance(lane, dict):
        return None
    record = lane.get(str(lease_generation))
    return dict(record) if isinstance(record, dict) else None


def prepare_attempt(
    layout: ResearchLayout,
    dispatch_id: str,
    *,
    host_attempt_id: str,
    lease_attempts: dict[str, int],
    plan_sha256: str,
    action_digest: str,
    lease_digest: str,
    lease_generation: int = 1,
) -> dict[str, Any]:
    """Mark the run-scoped lease prepared before any native call."""
    if not isinstance(host_attempt_id, str) or not host_attempt_id.strip():
        raise LayoutError("A prepared attempt requires a host attempt identity")
    if not isinstance(lease_attempts, dict) or not lease_attempts:
        raise LayoutError("A prepared attempt requires per-task lease attempts")
    if not isinstance(lease_generation, int) or lease_generation < 1:
        raise LayoutError("A prepared attempt requires a positive lease generation")
    _require_hex(plan_sha256, "plan_sha256")
    _require_hex(action_digest, "action_digest")
    _require_hex(lease_digest, "lease_digest")
    with _project_cwd(layout), _LOOP._queue_lock(layout.loop_skill()):
        store = _read_store(layout)
        group = _group_for(store, dispatch_id, lease_generation)
        if not group:
            raise LayoutError(f"Dispatch {dispatch_id!r} has no active lease group")
        if any(lease.get("outcome") != "pending" for lease in group):
            raise LayoutError(f"Dispatch {dispatch_id!r} is not pending")
        if set(lease_attempts) != {lease["task_id"] for lease in group}:
            raise LayoutError("A prepared attempt must cover exactly its dispatch group")
        existing = [lease for lease in group if lease.get("host_attempt_id") is not None]
        if existing:
            attempt = _attempt_identity(group)
            if attempt != host_attempt_id:
                raise LayoutError(
                    f"Dispatch {dispatch_id!r} already belongs to another native attempt"
                )
            for lease in group:
                if (
                    lease.get("plan_sha256") != plan_sha256
                    or lease.get("action_digest") != action_digest
                    or lease.get("lease_digest") != lease_digest
                    or lease.get("lease_attempts") != lease_attempts
                ):
                    raise LayoutError(
                        f"Dispatch {dispatch_id!r} attempt identity changed after preparation"
                    )
            return {
                "dispatch_id": dispatch_id,
                "host_attempt_id": host_attempt_id,
                "attempt_state": sorted(
                    {lease.get("attempt_state", "prepared") for lease in group}
                ),
                "lease_generation": group[0].get("lease_generation", lease_generation),
                "reused": True,
            }
        prepared_at = _now()
        for lease in group:
            lease["attempt_state"] = "prepared"
            lease["host_attempt_id"] = host_attempt_id
            lease["lease_generation"] = lease_generation
            lease["launch_key"] = f"{dispatch_id}:{lease_generation}"
            lease["lease_attempts"] = dict(lease_attempts)
            lease["plan_sha256"] = plan_sha256
            lease["action_digest"] = action_digest
            lease["lease_digest"] = lease_digest
            lease["prepared_at"] = prepared_at
        _atomic_write(layout.leases_path, store)
        return {
            "dispatch_id": dispatch_id,
            "host_attempt_id": host_attempt_id,
            "attempt_state": "prepared",
            "lease_generation": lease_generation,
            "reused": False,
        }


def mark_attempt_starting(
    layout: ResearchLayout,
    dispatch_id: str,
    host_attempt_id: str,
    lease_generation: int | None = None,
) -> dict[str, Any]:
    """Conditional prepared -> starting transition at the spawn boundary."""
    with _project_cwd(layout), _LOOP._queue_lock(layout.loop_skill()):
        store = _read_store(layout)
        group = _group_for(
            store, dispatch_id, lease_generation if lease_generation is not None else current_generation(store, dispatch_id)
        )
        if not group:
            raise LayoutError(f"Dispatch {dispatch_id!r} has no active lease group")
        attempt = _attempt_identity(group)
        if attempt != host_attempt_id:
            raise LayoutError(
                f"Dispatch {dispatch_id!r} belongs to a different native attempt"
            )
        states = {lease.get("attempt_state") for lease in group}
        if states == {"starting"} or states == {"admitted"}:
            return {
                "dispatch_id": dispatch_id,
                "host_attempt_id": host_attempt_id,
                "attempt_state": states.pop(),
                "reused": True,
            }
        if states != {"prepared"}:
            raise LayoutError(
                f"Dispatch {dispatch_id!r} attempt state is {sorted(states)} and cannot start"
            )
        started_at = _now()
        for lease in group:
            lease["attempt_state"] = "starting"
            lease["starting_at"] = started_at
        _atomic_write(layout.leases_path, store)
        return {
            "dispatch_id": dispatch_id,
            "host_attempt_id": host_attempt_id,
            "attempt_state": "starting",
            "reused": False,
        }


def dispatch_attempt_state(layout: ResearchLayout, dispatch_id: str) -> dict[str, Any]:
    """Read one dispatch attempt without starting or restarting anything."""
    store = _read_store(layout)
    group = _group_for(store, dispatch_id, current_generation(store, dispatch_id))
    if not group:
        raise LayoutError(f"Dispatch {dispatch_id!r} has no leases")
    states = sorted({lease.get("attempt_state") for lease in group if lease.get("attempt_state")})
    if any(lease.get("outcome") in COMPLETION_OUTCOMES for lease in group):
        state = "completed"
    elif any(lease.get("outcome") in TERMINAL_REQUEUE_OUTCOMES for lease in group):
        state = "terminal"
    else:
        state = states[-1] if states else "pending"
    return {
        "dispatch_id": dispatch_id,
        "state": state,
        "host_attempt_id": _attempt_identity(group) if states else None,
        "job_id": group[0].get("job_id"),
        "lease_generation": group[0].get("lease_generation", 1),
        "task_ids": sorted(lease["task_id"] for lease in group),
        "effects": "unknown" if state in {"prepared", "starting"} else "known",
    }


def completed_group_evidence(
    layout: ResearchLayout,
    dispatch_id: str,
    *,
    lease_generation: int | None = None,
    queue: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Rebuild one dispatch group from its durable queue/lease/evidence state.

    The manifest is derived: every row is re-read from the queue's committed
    digest and the exact evidence snapshot bytes, never from a cached manifest.
    """
    store = _read_store(layout)
    group = _group_for(
        store,
        dispatch_id,
        lease_generation if lease_generation is not None else current_generation(store, dispatch_id),
    )
    if not group:
        raise LayoutError(f"Dispatch {dispatch_id!r} has no leases")
    if queue is None:
        queue = _LOOP._load(layout.loop_skill())
    rows: list[dict[str, Any]] = []
    for lease in group:
        task_id = lease["task_id"]
        row = _LOOP._find_task_by_id(queue, task_id)
        if row is None:
            raise LayoutError(f"Task {task_id!r} is missing from the research queue")
        if row.get("status") != "completed":
            raise LayoutError(
                f"Task {task_id!r} is not completed; a group completion requires every task"
            )
        outcome = row.get("outcome", "completed")
        if outcome not in COMPLETION_OUTCOMES:
            raise LayoutError(f"Task {task_id!r} has an invalid completion outcome")
        if lease.get("outcome") not in COMPLETION_OUTCOMES:
            raise LayoutError(
                f"Task {task_id!r} has no committed lease completion"
            )
        if lease.get("outcome") != outcome:
            raise LayoutError(f"Task {task_id!r} queue and lease outcomes disagree")
        digest = _row_digest(row) or _row_digest(lease)
        if digest is None:
            raise LayoutError(f"Task {task_id!r} has no committed evidence digest")
        if _row_digest(lease) is not None and _row_digest(lease) != digest:
            raise LayoutError(f"Task {task_id!r} lease and queue digests disagree")
        contents = _snapshot_bytes(layout, task_id, digest, False)
        rows.append(
            {
                "task_id": task_id,
                "outcome": outcome,
                "lease_attempt": lease.get("attempt", 1),
                "evidence_sha256": digest,
                "evidence_bytes": contents,
                "evidence_path": _canonical_evidence_path(layout, task_id, False),
            }
        )
    return rows


def _repair_requeue_queue(
    queue: dict[str, Any],
    task_ids: list[str],
    outcome: str,
    requeued_at: str,
) -> None:
    """Idempotently apply the journaled queue half of a requeue transaction."""
    changed = False
    for task_id in task_ids:
        row = _LOOP._find_task_by_id(queue, task_id)
        if row is None:
            raise LayoutError(f"Task {task_id} not found in research queue")
        if row["status"] == "completed":
            raise LayoutError(
                f"Task {task_id} is already completed in the research queue; "
                "requeue cannot overwrite validated coverage"
            )
        if (
            row["status"] != "pending"
            or row.get("attempts") != 0
            or row.get("requeued_at") != requeued_at
            or row.get("requeue_outcome") != outcome
        ):
            row["status"] = "pending"
            row["attempts"] = 0
            row.pop("error", None)
            row.pop("last_error", None)
            row["requeued_at"] = requeued_at
            row["requeue_outcome"] = outcome
            changed = True
    if changed:
        queue["updated_at"] = requeued_at


def _create_generation_locked(
    store: dict[str, Any],
    task_ids: list[str],
    dispatch_id: str,
    lease_generation: int,
) -> list[dict[str, Any]]:
    """Create next-generation leases in memory; the caller persists once."""
    dispatched_at = _now()
    records: list[dict[str, Any]] = []
    for task_id in task_ids:
        previous = store["leases"].get(task_id)
        if not previous:
            raise LayoutError(f"Task {task_id!r} has no dispatch lease to advance")
        if previous.get("outcome") == "pending":
            raise LayoutError(f"Task {task_id!r} is still pending and cannot advance")
        if previous.get("outcome") in COMPLETION_OUTCOMES:
            raise LayoutError(
                f"Task {task_id!r} is completed and cannot be redispatched"
            )
        attempt = previous.get("attempt", 0) + 1
        if type(attempt) is not int or attempt < 1:
            raise LayoutError(f"Task {task_id!r} has an invalid lease attempt")
        lease = {
            "task_id": task_id,
            "attempt": attempt,
            "dispatch_id": dispatch_id,
            "dispatched_at": dispatched_at,
            "outcome": "pending",
            "lease_generation": lease_generation,
            "job_id": None,
            "history": list(previous.get("history", [])),
        }
        store["leases"][task_id] = lease
        records.append(dict(lease))
    return records


def requeue_dispatch(
    layout: ResearchLayout,
    dispatch_id: str,
    outcome: str,
    reason: str,
    host_attempt_id: str | None = None,
) -> dict[str, Any]:
    """Reconcile one authoritative native failure and open the next generation.

    The old-generation reconciliation, next-generation creation, and the retry
    journal are one durable write. A crash before the queue half is repaired
    leaves a journal that names the exact already-created generation, so a retry
    repairs the queue and returns the same generation instead of advancing.
    """
    if outcome not in TERMINAL_REQUEUE_OUTCOMES:
        raise LayoutError(
            f"Requeue outcome must be one of {sorted(TERMINAL_REQUEUE_OUTCOMES)}"
        )
    if not isinstance(reason, str) or not reason.strip():
        raise LayoutError("Requeue requires an explicit native-outcome reason")
    with _project_cwd(layout), _LOOP._queue_lock(layout.loop_skill()):
        store = _read_store(layout)
        group = _group_for(store, dispatch_id)
        if not group:
            raise LayoutError(f"Dispatch {dispatch_id!r} has no leases")
        records = store.setdefault("requeue_records", {}).setdefault(dispatch_id, {})
        journal_key = (
            f"attempt:{host_attempt_id}"
            if host_attempt_id is not None
            else None
        )
        if journal_key is not None:
            record = records.get(journal_key)
            if record is not None:
                if not record.get("queue_repaired"):
                    queue = _LOOP._load(layout.loop_skill())
                    _repair_requeue_queue(
                        queue,
                        list(record["task_ids"]),
                        str(record["outcome"]),
                        str(record["requeued_at"]),
                    )
                    _LOOP._save(layout.loop_skill(), queue)
                    record["queue_repaired"] = True
                    _atomic_write(layout.leases_path, store)
                return {
                    "dispatch_id": dispatch_id,
                    "lease_generation": int(record["to_generation"]),
                    "task_ids": list(record["task_ids"]),
                    "lease_attempts": dict(record["lease_attempts"]),
                    "requeued_task_ids": list(record["requeued_task_ids"]),
                    "reused": True,
                }
        unfinished = [
            lease for lease in group
            if lease.get("outcome") not in COMPLETION_OUTCOMES
        ]
        if not unfinished:
            return {
                "dispatch_id": dispatch_id,
                "lease_generation": current_generation(store, dispatch_id),
                "task_ids": [],
                "lease_attempts": {},
                "requeued_task_ids": [],
            }
        from_generation = current_generation(store, dispatch_id)
        generation = from_generation + 1
        requeued_task_ids: list[str] = []
        for lease in unfinished:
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
            requeued_task_ids.append(lease["task_id"])
        remaining = sorted(lease["task_id"] for lease in unfinished)
        new_leases = _create_generation_locked(
            store, remaining, dispatch_id, generation
        )
        requeued_at = _now()
        effective_key = journal_key or f"generation:{from_generation}"
        lease_attempts = {
            record["task_id"]: record["attempt"] for record in new_leases
        }
        records[effective_key] = {
            "source_attempt": host_attempt_id,
            "from_generation": from_generation,
            "to_generation": generation,
            "task_ids": remaining,
            "lease_attempts": lease_attempts,
            "requeued_task_ids": sorted(requeued_task_ids),
            "outcome": outcome,
            "reason": reason.strip(),
            "requeued_at": requeued_at,
            "queue_repaired": False,
        }
        # Durable write #1: reconciled old generation, created next generation,
        # and the journal naming this exact generation.
        _atomic_write(layout.leases_path, store)
        queue = _LOOP._load(layout.loop_skill())
        _repair_requeue_queue(queue, remaining, outcome, requeued_at)
        # Durable write #2: the queue half. A crash here is repaired from the
        # journal on retry without creating another generation.
        _LOOP._save(layout.loop_skill(), queue)
        records[effective_key]["queue_repaired"] = True
        # Durable write #3: mark the journal complete.
        _atomic_write(layout.leases_path, store)
        return {
            "dispatch_id": dispatch_id,
            "lease_generation": generation,
            "task_ids": remaining,
            "lease_attempts": lease_attempts,
            "requeued_task_ids": sorted(requeued_task_ids),
        }
