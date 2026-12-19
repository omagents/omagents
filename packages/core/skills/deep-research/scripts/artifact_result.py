"""Deterministic Deep Research completion rebuild and owner-reserved staging.

The completion manifest is always a derived, untrusted artifact. This module
rebuilds it from the durable queue, dispatch leases, and exact evidence snapshots
so a crash between the final completion commit and a manifest rename can never
lose a completed group. Every evidence byte is read through a securely opened,
no-follow descriptor whose identity is checked after opening.
"""
from __future__ import annotations

import hashlib
import json
import os
import stat
import tempfile
from pathlib import Path
from typing import Any, Callable

import leases as lease_module
from layout import LayoutError, ResearchLayout

SCHEMA_VERSION = 1
MEDIA_TYPE = "application/json"
MAX_EVIDENCE_BYTES = 64 * 1024 * 1024
COMPLETION_OUTCOMES = {"completed", "no_evidence"}


class SecureReadUnsupported(LayoutError):
    """The platform cannot provide an ancestor-pinned, no-follow read."""


def _sha256(contents: bytes) -> str:
    return hashlib.sha256(contents).hexdigest()


def _canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def completion_content_hash(manifest: dict[str, Any]) -> str:
    """Typed completion identity; the host recomputes its own authoritative hash."""
    cover = {
        "schemaVersion": SCHEMA_VERSION,
        "tasks": manifest.get("tasks", []),
    }
    return _sha256(_canonical_json(cover).encode("utf-8"))


def _is_inside(candidate: Path, root: Path) -> bool:
    try:
        candidate.relative_to(root)
        return True
    except ValueError:
        return False


def _platform_can_pin_parents() -> bool:
    return os.name != "nt" and hasattr(os, "O_DIRECTORY") and hasattr(os, "O_NOFOLLOW")


def _secure_read_fallback(
    path: Path, *, allowed_root: Path, max_bytes: int, label: str
) -> bytes:
    """Single-FD read with component link checks where dir_fd pinning is absent."""
    root = Path(os.path.abspath(allowed_root))
    target = Path(os.path.abspath(path))
    try:
        relative = target.relative_to(root)
    except ValueError as exc:
        raise LayoutError(f"{label} escapes its allowed root: {path}") from exc
    current = root
    for part in relative.parts:
        current = current / part
        try:
            stat_result = os.lstat(current)
        except OSError as exc:
            raise LayoutError(f"{label} is unreadable: {path}: {exc}") from exc
        if stat.S_ISLNK(stat_result.st_mode):
            raise LayoutError(f"{label} path contains a symbolic link: {path}")
    try:
        before = os.lstat(target)
    except OSError as exc:
        raise LayoutError(f"{label} is unreadable: {path}: {exc}") from exc
    if not stat.S_ISREG(before.st_mode):
        raise LayoutError(f"{label} must be a regular file: {path}")
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0)
    descriptor = os.open(target, flags)
    try:
        opened = os.fstat(descriptor)
        if not stat.S_ISREG(opened.st_mode):
            raise LayoutError(f"{label} must be a regular file: {path}")
        if (opened.st_dev, opened.st_ino) != (before.st_dev, before.st_ino):
            raise LayoutError(f"{label} identity changed while opening: {path}")
        if opened.st_size > max_bytes:
            raise LayoutError(f"{label} exceeds the bounded size: {path}")
        contents = b""
        while len(contents) <= max_bytes:
            chunk = os.read(descriptor, min(65536, max_bytes + 1 - len(contents)))
            if not chunk:
                break
            contents += chunk
    finally:
        os.close(descriptor)
    if len(contents) > max_bytes:
        raise LayoutError(f"{label} exceeds the bounded size: {path}")
    return contents


def secure_read_file(
    path: Path,
    *,
    allowed_root: Path,
    max_bytes: int = MAX_EVIDENCE_BYTES,
    label: str = "Evidence",
    require_pinned_parents: bool = False,
) -> bytes:
    """Read one file beneath a pinned root using only securely opened descriptors.

    Every ancestor is opened with ``O_DIRECTORY|O_NOFOLLOW`` relative to the
    previous descriptor, and the final file is opened with ``O_NOFOLLOW`` and
    validated with ``fstat`` before any byte is read. Platforms without
    descriptor-relative opens cannot prove this guarantee; the caller receives an
    explicit ``SecureReadUnsupported`` instead of a best-effort pathname read.
    """
    if not _platform_can_pin_parents():
        if require_pinned_parents:
            raise SecureReadUnsupported(
                f"Secure ancestor-pinned reads are unavailable on this platform: {label}"
            )
        return _secure_read_fallback(
            path, allowed_root=allowed_root, max_bytes=max_bytes, label=label
        )
    root = Path(os.path.abspath(allowed_root))
    target = Path(os.path.abspath(path))
    try:
        relative = target.relative_to(root)
    except ValueError as exc:
        raise LayoutError(f"{label} escapes its allowed root: {path}") from exc
    parts = relative.parts
    if not parts:
        raise LayoutError(f"{label} must name a file: {path}")
    directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    file_flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_BINARY", 0)
    try:
        # Pin the allowed root's own ancestors from the filesystem anchor before
        # descending, so replacing any ancestor of the allowed root is detected.
        descriptor = os.open(root.anchor or os.sep, directory_flags)
        for anchor_part in root.parts[1:]:
            if anchor_part in {"", "."}:
                continue
            try:
                next_anchor = os.open(anchor_part, directory_flags, dir_fd=descriptor)
            except OSError as exc:
                raise LayoutError(
                    f"{label} allowed root is not a secure directory chain: {path}: {exc}"
                ) from exc
            os.close(descriptor)
            descriptor = next_anchor
    except LayoutError:
        raise
    except OSError as exc:
        raise LayoutError(f"{label} root is not a secure directory: {path}: {exc}") from exc
    try:
        for part in parts[:-1]:
            try:
                next_descriptor = os.open(part, directory_flags, dir_fd=descriptor)
            except OSError as exc:
                raise LayoutError(
                    f"{label} path is not a secure directory chain: {path}: {exc}"
                ) from exc
            os.close(descriptor)
            descriptor = next_descriptor
        try:
            file_descriptor = os.open(parts[-1], file_flags, dir_fd=descriptor)
        except OSError as exc:
            raise LayoutError(f"{label} is not a secure regular file: {path}: {exc}") from exc
    finally:
        os.close(descriptor)
    try:
        opened = os.fstat(file_descriptor)
        if not stat.S_ISREG(opened.st_mode):
            raise LayoutError(f"{label} must be a regular file: {path}")
        if opened.st_size > max_bytes:
            raise LayoutError(f"{label} exceeds the bounded size: {path}")
        chunks: list[bytes] = []
        remaining = max_bytes + 1
        while remaining > 0:
            chunk = os.read(file_descriptor, min(65536, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        contents = b"".join(chunks)
    finally:
        os.close(file_descriptor)
    if len(contents) > max_bytes:
        raise LayoutError(f"{label} exceeds the bounded size: {path}")
    return contents


def secure_read_evidence(
    path: Path, *, allowed_root: Path, require_pinned_parents: bool = False
) -> bytes:
    return secure_read_file(
        path,
        allowed_root=allowed_root,
        label="Evidence",
        require_pinned_parents=require_pinned_parents,
    )


def _atomic_write_bytes(path: Path, contents: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as stream:
            temporary = Path(stream.name)
            stream.write(contents)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        temporary = None
    finally:
        if temporary is not None:
            try:
                os.unlink(temporary)
            except FileNotFoundError:
                pass


def load_queue(layout: ResearchLayout) -> dict[str, Any]:
    """Load the exact durable queue by absolute layout path, not by cwd."""
    path = layout.loop_state_path()
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise LayoutError(f"Research loop queue is missing: {path}") from exc
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise LayoutError(f"Research loop queue is unreadable: {path}: {exc}") from exc
    try:
        lease_module._LOOP.validate_state(state)
    except Exception as exc:  # LoopEngineError without a second import cycle
        raise LayoutError(f"Research loop queue is invalid: {path}: {exc}") from exc
    return state


def _dispatch_identity(
    layout: ResearchLayout,
    dispatch_id: str,
    lease_generation: int | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any]]:
    store = lease_module._read_store(layout)
    generation = (
        int(lease_generation)
        if lease_generation is not None
        else lease_module.current_generation(store, dispatch_id)
    )
    group = lease_module._group_for(store, dispatch_id, generation)
    if not group:
        raise LayoutError(
            f"Dispatch {dispatch_id!r} has no leases for generation {generation}"
        )
    action = lease_module.read_action(layout, dispatch_id, generation)
    if action is None:
        raise LayoutError(
            f"Dispatch {dispatch_id!r} has no immutable action snapshot; dispatch it first"
        )
    for lease in group:
        for field in ("plan_sha256", "action_digest", "lease_digest"):
            if lease.get(field) != action.get(field):
                raise LayoutError(
                    f"Dispatch {dispatch_id!r} lease and action digests disagree"
                )
    return action, group, store


def rebuild_completion(
    layout: ResearchLayout,
    dispatch_id: str,
    *,
    plan_bytes: bytes,
    plan_sha256: str | None = None,
    lease_generation: int | None = None,
    validator: Callable[..., dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Rebuild and revalidate one dispatch group from durable run state only."""
    if validator is None:
        from validate import validate_findings as validator_function

        validator = validator_function
    digest = plan_sha256 or _sha256(plan_bytes)
    if digest != _sha256(plan_bytes):
        raise LayoutError("Sealed plan bytes do not match the expected plan hash")
    try:
        plan = json.loads(plan_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise LayoutError(f"Sealed plan bytes are not one JSON object: {exc}") from exc
    if not isinstance(plan, dict) or plan.get("version") != 2:
        raise LayoutError("Sealed plan bytes must be a v2 plan object")

    action, group, _store = _dispatch_identity(
        layout, dispatch_id, int(lease_generation) if lease_generation is not None else None
    )
    if action.get("plan_sha256") != digest:
        raise LayoutError(
            f"Dispatch {dispatch_id!r} was prepared for different sealed plan bytes"
        )
    queue = load_queue(layout)
    rows = lease_module.completed_group_evidence(
        layout,
        dispatch_id,
        lease_generation=int(action.get("lease_generation", 1)),
        queue=queue,
    )

    tasks: list[dict[str, Any]] = []
    for row in rows:
        try:
            evidence = json.loads(row["evidence_bytes"].decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise LayoutError(
                f"Committed evidence for {row['task_id']!r} is not JSON: {exc}"
            ) from exc
        result = validator(evidence, plan, task_id=row["task_id"])
        if not result.get("valid"):
            errors = "; ".join(result.get("errors", [])) or "unknown validation failure"
            raise LayoutError(
                f"Committed evidence for {row['task_id']!r} no longer validates: {errors}"
            )
        outcome = result.get("outcome", "completed")
        if outcome not in COMPLETION_OUTCOMES:
            raise LayoutError(f"Task {row['task_id']!r} has an invalid validated outcome")
        if outcome == "completed" and int(result.get("usable_findings", 0)) < 1:
            raise LayoutError(
                f"Task {row['task_id']!r} cannot be completed without usable findings"
            )
        if outcome == "no_evidence":
            outcome_data = evidence.get("outcome") if isinstance(evidence, dict) else None
            if not isinstance(outcome_data, dict):
                raise LayoutError(f"Task {row['task_id']!r} no_evidence outcome is missing")
            if not str(outcome_data.get("reason", "")).strip():
                raise LayoutError(f"Task {row['task_id']!r} no_evidence lacks a reason")
            queries = outcome_data.get("attempted_queries")
            if not isinstance(queries, list) or not queries:
                raise LayoutError(
                    f"Task {row['task_id']!r} no_evidence lacks attempted queries"
                )
        evidence_path = Path(row["evidence_path"])
        try:
            relative_path = evidence_path.resolve().relative_to(
                layout.storage_dir.resolve()
            ).as_posix()
        except ValueError as exc:
            raise LayoutError(
                f"Task {row['task_id']!r} evidence is outside its run storage"
            ) from exc
        tasks.append(
            {
                "taskId": row["task_id"],
                "outcome": outcome,
                "summary": (
                    f"Validated {outcome} findings for {row['task_id']}"
                    if outcome == "completed"
                    else f"No evidence for {row['task_id']}"
                ),
                "leaseAttempt": row["lease_attempt"],
                "evidencePath": relative_path,
                "evidenceSha256": row["evidence_sha256"],
                "usableFindings": int(result.get("usable_findings", 0)),
                "sourceCount": int(result.get("source_count", 0)),
            }
        )
    tasks.sort(key=lambda task: task["taskId"])
    manifest = {
        "schemaVersion": SCHEMA_VERSION,
        "runId": layout.run_id,
        "dispatchId": dispatch_id,
        "leaseGeneration": action["lease_generation"],
        "planSha256": action["plan_sha256"],
        "actionDigest": action["action_digest"],
        "leaseDigest": action["lease_digest"],
        "leaseAttempts": dict(action["lease_attempts"]),
        "createdBy": "deep-research-export",
        "tasks": tasks,
    }
    manifest["contentHash"] = completion_content_hash(manifest)
    return manifest


def stage_completion(
    layout: ResearchLayout,
    manifest: dict[str, Any],
    *,
    staging_dir: str | Path,
    plan_bytes: bytes,
    require_pinned_parents: bool = False,
) -> dict[str, Any]:
    """Write the verified evidence bytes and manifest into owner-reserved staging."""
    staging = Path(staging_dir)
    staging.mkdir(parents=True, exist_ok=True)
    files: list[dict[str, Any]] = []
    for task in manifest["tasks"]:
        source = (layout.storage_dir / task["evidencePath"]).resolve()
        contents = secure_read_evidence(
            source,
            allowed_root=layout.storage_dir,
            require_pinned_parents=require_pinned_parents,
        )
        digest = _sha256(contents)
        if digest != task["evidenceSha256"]:
            raise LayoutError(
                f"Evidence for {task['taskId']!r} changed while staging"
            )
        destination = staging / task["evidencePath"]
        _atomic_write_bytes(destination, contents)
        files.append(
            {
                "taskId": task["taskId"],
                "relativePath": task["evidencePath"],
                "evidenceSha256": digest,
                "mediaType": MEDIA_TYPE,
            }
        )
    manifest_bytes = _canonical_json(manifest).encode("utf-8")
    _atomic_write_bytes(staging / "manifest.json", manifest_bytes)
    return {
        "stagingDir": str(staging),
        "manifest": manifest,
        "manifestSha256": _sha256(manifest_bytes),
        "files": files,
        "planSha256": _sha256(plan_bytes),
    }


def write_manifest_cache(layout: ResearchLayout, manifest: dict[str, Any]) -> Path:
    """Persist the derived manifest cache; never the only copy of a completion."""
    cache = (
        layout.storage_dir
        / "state"
        / "completion"
        / f"{manifest['dispatchId']}.json"
    )
    _atomic_write_bytes(
        cache, (_canonical_json(manifest) + "\n").encode("utf-8")
    )
    return cache