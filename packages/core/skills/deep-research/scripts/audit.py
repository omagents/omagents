#!/usr/bin/env python3
"""Deterministic evidence and final-narrative audits for deep research.

Code checks schema, source references, source-backed coverage, duplicates,
citations, required sections, chart preservation, and checkpoint identity.
Semantic conflicts, source independence, and additional research gaps remain
explicit parent-model judgments; differently worded values are not conflicts.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from evidence import (
    evidence_fingerprint,
    load_findings,
    require_fresh_evidence_audit,
)
from plan import validate_plan_identities
from validate import _source_reference, _usable_value, validate_findings


def load_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def load_plan(path: Path) -> dict[str, Any]:
    plan = load_json(path)
    if not isinstance(plan, dict):
        raise ValueError("Plan must be a JSON object")
    if plan.get("version") != 2:
        raise ValueError(f"Expected plan version 2, got {plan.get('version')}")
    validate_plan_identities(plan)
    return plan


def _issue_check(name: str, issues: list[dict[str, Any]], severity: str) -> dict[str, Any]:
    return {
        "check": name,
        "count": len(issues),
        "severity": severity if issues else "info",
        "items": issues,
    }


def check_missing_sources(findings: list[dict[str, Any]]) -> dict[str, Any]:
    issues: list[dict[str, Any]] = []
    for finding in findings:
        task_id = finding.get("task_id", "unknown")
        for index, entry in enumerate(finding.get("findings", [])):
            if not isinstance(entry, dict) or not _source_reference(entry, finding.get("type")):
                issues.append({
                    "task_id": task_id,
                    "finding_index": index,
                    "message": "Finding entry has no source/url/file/repo reference",
                })
    return _issue_check("missing_sources", issues, "error")


def check_schema(plan: dict[str, Any], findings: list[dict[str, Any]]) -> dict[str, Any]:
    """Validate every file whose task identity belongs to the canonical plan."""
    planned = {
        task.get("id")
        for task in plan.get("tasks", [])
        if isinstance(task, dict) and isinstance(task.get("id"), str)
    }
    issues: list[dict[str, Any]] = []
    has_task_contract = "tasks" in plan
    for finding in findings:
        task_id = finding.get("task_id")
        if task_id not in planned:
            if has_task_contract:
                issues.append({"task_id": task_id, "message": "Unknown plan task identity"})
                continue
            # Legacy taskless direct audits validate evidence without binding it
            # to a selected assignment; an explicit tasks: [] contract has none.
            result = validate_findings(finding, plan)
        else:
            result = validate_findings(finding, plan, task_id=task_id)
        for error in result["errors"]:
            issues.append({"task_id": task_id, "message": error})
    return _issue_check("schema", issues, "critical")


def check_coverage_gaps(plan: dict[str, Any], findings: list[dict[str, Any]]) -> dict[str, Any]:
    """Report only source-backed coverage; no_evidence remains explicitly uncovered."""
    required_fields = {field["id"] for field in plan.get("fields", []) if field.get("required")}
    items = {item["id"] for item in plan.get("items", [])}
    covered: set[tuple[str, str]] = set()
    no_evidence: set[str] = set()
    for finding in findings:
        item_id = finding.get("item_id")
        if finding.get("outcome", {}).get("status") == "no_evidence":
            no_evidence.add(finding.get("task_id", "unknown"))
        if item_id not in items:
            continue
        for entry in finding.get("findings", []):
            if (
                not isinstance(entry, dict)
                or entry.get("uncertain") is True
                or not _source_reference(entry, finding.get("type"))
            ):
                continue
            field_data = entry.get("field_data", {})
            if not isinstance(field_data, dict):
                continue
            for field_id, value in field_data.items():
                if _usable_value(value):
                    covered.add((item_id, field_id))

    issues: list[dict[str, Any]] = []
    for item_id in sorted(items):
        for field_id in sorted(required_fields):
            if (item_id, field_id) not in covered:
                issues.append({
                    "item_id": item_id,
                    "field_id": field_id,
                    "message": f"Required field {field_id} has no source-backed data for {item_id}",
                })
    check = _issue_check("coverage_gaps", issues, "warning")
    check["explicit_no_evidence_tasks"] = sorted(no_evidence)
    return check


def check_source_duplicates(findings: list[dict[str, Any]]) -> dict[str, Any]:
    """Count reuse only; reuse does not prove dependence or independence."""
    source_map: dict[str, set[str]] = {}
    for finding in findings:
        task_id = str(finding.get("task_id", "unknown"))
        for entry in finding.get("findings", []):
            if not isinstance(entry, dict):
                continue
            source = _source_reference(entry, finding.get("type"))
            if source:
                source_map.setdefault(source, set()).add(task_id)
    issues = [
        {
            "source": source,
            "task_ids": sorted(task_ids),
            "message": f"Source referenced by {len(task_ids)} different tasks",
        }
        for source, task_ids in sorted(source_map.items())
        if len(task_ids) > 1
    ]
    return _issue_check("source_duplicates", issues, "warning")


def calculate_score(checks: list[dict[str, Any]], config: dict[str, Any] | None = None) -> int:
    penalties = (config or {}).get(
        "audit_weights", {"info": 0, "warning": 5, "error": 15, "critical": 30}
    )
    total = sum(
        penalties.get(check.get("severity", "info"), 0) * min(check.get("count", 0), 5)
        for check in checks
    )
    return max(0, 100 - total)


def generate_recommendations(checks: list[dict[str, Any]]) -> list[str]:
    messages = {
        "schema": "Correct schema and task-identity errors before synthesis.",
        "missing_sources": "Add original source references to every usable finding.",
        "coverage_gaps": "Record uncovered required fields as gaps or explicit no_evidence outcomes.",
        "source_duplicates": "Review reused sources; the parent model must judge their independence.",
        "final_citations": "Repair inline citation IDs and their Sources definitions.",
        "required_sections": "Restore every required report section.",
        "chart_blocks": "Restore every generated SVG chart block exactly.",
        "checkpoint": "Restore the matching orchestration checkpoint and run identity.",
    }
    recommendations = [
        messages[check["check"]]
        for check in checks
        if check.get("count", 0) and check["check"] in messages
    ]
    return recommendations or ["No deterministic integrity errors found."]


def _semantic_review(path: Path | None) -> dict[str, Any]:
    review: dict[str, Any] = {
        "required": True,
        "reviewed": False,
        "owner": "parent_model",
        "dimensions": ["conflicts", "source_independence", "additional_gaps"],
        "path": str(path) if path else None,
    }
    if path is None or not path.exists():
        return review
    data = load_json(path)
    if not isinstance(data, dict):
        raise ValueError(f"Semantic review must be an object: {path}")
    for key in ("conflicts", "source_independence", "additional_gaps"):
        if not isinstance(data.get(key, []), list):
            raise ValueError(f"Semantic review {key} must be an array")
    if not isinstance(data.get("summary", ""), str):
        raise ValueError("Semantic review summary must be a string")
    review.update({"reviewed": True, "content": data})
    return review


def run_audit(
    plan_path: Path,
    findings_dir: Path,
    semantic_review_path: Path | None = None,
    run_id: str | None = None,
) -> dict[str, Any]:
    initial_fingerprint = evidence_fingerprint(plan_path, findings_dir, run_id=run_id)
    plan = load_plan(plan_path)
    findings = load_findings(findings_dir)
    checks = [
        check_schema(plan, findings),
        check_missing_sources(findings),
        check_coverage_gaps(plan, findings),
        check_source_duplicates(findings),
    ]
    invalid = any(
        check["count"] and check["severity"] in {"error", "critical"}
        for check in checks
    )
    final_fingerprint = evidence_fingerprint(plan_path, findings_dir, run_id=run_id)
    if final_fingerprint != initial_fingerprint:
        raise ValueError("Plan or findings changed while the evidence audit was running")
    return {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "type": "evidence",
        "run_id": initial_fingerprint["run_id"],
        "fingerprint": initial_fingerprint,
        "valid": not invalid,
        "overall_score": calculate_score(checks, plan.get("config", {})),
        "checks": {check["check"]: check for check in checks},
        "semantic_review": _semantic_review(semantic_review_path),
        "recommendations": generate_recommendations(checks),
    }


def validate_final_report(
    report_path: Path,
    manifest_path: Path,
    checkpoint_path: Path,
    plan_path: Path | None = None,
    findings_dir: Path | None = None,
) -> dict[str, Any]:
    """Validate visible Markdown against exact evidence and checkpoint identities."""
    from layout import ResearchLayout
    from narrative import validate_visible_narrative

    report_sha256 = (
        hashlib.sha256(report_path.read_bytes()).hexdigest()
        if report_path.is_file() else None
    )
    manifest_sha256 = (
        hashlib.sha256(manifest_path.read_bytes()).hexdigest()
        if manifest_path.is_file() else None
    )
    load_error = None
    try:
        report = report_path.read_text(encoding="utf-8")
        manifest = load_json(manifest_path)
        checkpoint = load_json(checkpoint_path)
        if not isinstance(manifest, dict) or not isinstance(checkpoint, dict):
            raise ValueError("Report manifest and orchestration checkpoint must be objects")
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
        load_error = exc
        report = ""
        manifest = {}
        checkpoint = {}

    issues, citation_count = validate_visible_narrative(report, manifest, checkpoint)
    if load_error is not None:
        for rows in issues.values():
            rows.append({"message": str(load_error)})

    initial_fingerprint = None
    try:
        manifest_root = manifest.get("project_root")
        layout = ResearchLayout.resolve(
            report_path.parent,
            manifest_root if isinstance(manifest_root, str) and manifest_root.strip() else None,
        )
        actual_plan_path = plan_path or layout.plan_path
        actual_findings_dir = findings_dir or layout.findings_dir
        initial_fingerprint = require_fresh_evidence_audit(
            layout.audit_path,
            actual_plan_path,
            actual_findings_dir,
            run_id=layout.run_id,
        )
        if manifest.get("run_id") != layout.run_id:
            issues["checkpoint"].append({"message": "Report manifest run_id does not match its layout"})
        if manifest.get("evidence_fingerprint") != initial_fingerprint:
            issues["checkpoint"].append({
                "message": "Report manifest evidence fingerprint is missing or stale"
            })
        final_fingerprint = evidence_fingerprint(
            actual_plan_path, actual_findings_dir, run_id=layout.run_id
        )
        if final_fingerprint != initial_fingerprint:
            issues["checkpoint"].append({
                "message": "Plan or findings changed during final narrative validation"
            })
    except (OSError, ValueError) as exc:
        issues["checkpoint"].append({"message": str(exc)})

    checks = [
        _issue_check(name, rows, "error")
        for name, rows in issues.items()
    ]
    return {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "type": "final_narrative",
        "run_id": manifest.get("run_id"),
        "report_sha256": report_sha256,
        "manifest_sha256": manifest_sha256,
        "evidence_fingerprint": initial_fingerprint,
        "valid": not any(rows for rows in issues.values()),
        "overall_score": calculate_score(checks),
        "checks": {check["check"]: check for check in checks},
        "citation_count": citation_count,
        "recommendations": generate_recommendations(checks),
    }

def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", "-p", required=True, help="Path to plan.json")
    parser.add_argument("--findings-dir", "-f", required=True, help="Findings JSON directory")
    parser.add_argument("--semantic-review", help="Optional parent-model semantic review JSON")
    parser.add_argument("--run-id", help="Exact research run identity for audit binding")
    parser.add_argument("--report", help="Final report.md to validate")
    parser.add_argument("--manifest", help="Synthesis report manifest")
    parser.add_argument("--checkpoint", help="Orchestration checkpoint")
    parser.add_argument("--output", "-o", required=True, help="Output audit report path")
    args = parser.parse_args()

    try:
        if args.report:
            if not args.manifest or not args.checkpoint:
                raise ValueError("Final report audit requires --manifest and --checkpoint")
            report = validate_final_report(
                Path(args.report), Path(args.manifest), Path(args.checkpoint)
            )
        else:
            report = run_audit(
                Path(args.plan), Path(args.findings_dir),
                Path(args.semantic_review) if args.semantic_review else None,
                run_id=args.run_id,
            )
    except (OSError, json.JSONDecodeError, ValueError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    output_path = Path(args.output)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    try:
        from provenance import log_event
        log_event(
            output_path.parent,
            "final_audit_completed" if args.report else "audit_completed",
            valid=report["valid"],
            score=report["overall_score"],
        )
    except ImportError:
        pass
    print(f"Audit complete: valid={report['valid']}, score {report['overall_score']}/100.")
    print(f"Report written to {output_path}")
    return 0 if report["valid"] else 1


if __name__ == "__main__":
    sys.exit(main())
