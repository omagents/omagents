"""Canonical evidence loading and deterministic audit fingerprints."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

# These are the only merged artifacts ever produced by Deep Research itself.
# Similar names are ordinary evidence inputs and must not disappear silently.
KNOWN_MERGED_FILENAMES = frozenset({"merged.json", "findings_merged.json"})


def _is_merged_artifact(path: Path, findings_dir: Path) -> bool:
    return path.parent == findings_dir and path.name in KNOWN_MERGED_FILENAMES


def load_findings(findings_dir: Path) -> list[dict[str, Any]]:
    """Load ordinary evidence exactly once, rejecting duplicate task objects."""
    if not findings_dir.exists():
        return []
    findings: list[dict[str, Any]] = []
    seen_task_ids: set[str] = set()
    for path in sorted(findings_dir.glob("*.json")):
        if _is_merged_artifact(path, findings_dir):
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValueError(f"Invalid findings JSON {path}: {exc}") from exc
        rows = data if isinstance(data, list) else [data]
        for row in rows:
            if not isinstance(row, dict):
                raise ValueError(f"Findings entries must be objects: {path}")
            task_id = row.get("task_id")
            if not isinstance(task_id, str) or not task_id.strip():
                raise ValueError(f"Findings task_id must be a nonblank string: {path}")
            if task_id in seen_task_ids:
                raise ValueError(f"Duplicate evidence object for task {task_id!r}: {path}")
            seen_task_ids.add(task_id)
            findings.append(row)
    return findings


def infer_run_id(plan_path: Path) -> str:
    """Recover a new-layout run ID, or retain deterministic legacy identity."""
    run_dir = plan_path.parent
    if (
        run_dir.parent.name == "deep-research"
        and run_dir.parent.parent.name == ".omagents"
        and run_dir.name
    ):
        return run_dir.name
    from layout import ResearchLayout

    return ResearchLayout.resolve(run_dir).run_id


def evidence_fingerprint(
    plan_path: Path,
    findings_dir: Path,
    *,
    run_id: str | None = None,
) -> dict[str, Any]:
    """Hash the exact plan and complete ordinary-evidence byte streams."""
    plan_bytes = plan_path.read_bytes()
    finding_hashes: list[dict[str, str]] = []
    if findings_dir.exists():
        for path in sorted(findings_dir.glob("*.json")):
            if _is_merged_artifact(path, findings_dir):
                continue
            finding_hashes.append({
                "path": path.name,
                "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
            })
    findings_digest = hashlib.sha256(
        json.dumps(finding_hashes, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    return {
        "version": 1,
        "algorithm": "sha256",
        "run_id": run_id or infer_run_id(plan_path),
        "plan_sha256": hashlib.sha256(plan_bytes).hexdigest(),
        "findings_sha256": findings_digest,
        "finding_hashes": finding_hashes,
    }


def require_fresh_evidence_audit(
    audit_path: Path,
    plan_path: Path,
    findings_dir: Path,
    *,
    run_id: str | None = None,
) -> dict[str, Any]:
    """Require a passing audit of the exact current run, plan, and evidence."""
    fingerprint = evidence_fingerprint(plan_path, findings_dir, run_id=run_id)
    try:
        audit = json.loads(audit_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"A readable passing evidence audit is required: {audit_path}: {exc}") from exc
    if (
        not isinstance(audit, dict)
        or audit.get("type") != "evidence"
        or audit.get("valid") is not True
        or audit.get("run_id") != fingerprint["run_id"]
        or audit.get("fingerprint") != fingerprint
    ):
        raise ValueError(
            "Evidence audit is stale or does not match the current run ID, "
            "plan bytes, and complete findings hashes"
        )
    return fingerprint
