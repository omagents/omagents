#!/usr/bin/env python3
"""Validate a findings JSON file against a deep-research plan.

Checks that the findings file:
1. Conforms to the expected v2 schema
2. References valid item_id and field_ids from the plan
3. Optionally matches one explicitly selected plan task
4. Reports missing or uncertain field coverage without requiring it
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path
from typing import Any


def load_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def load_plan(path: Path) -> dict[str, Any]:
    plan = load_json(path)
    if not isinstance(plan, dict):
        raise ValueError("Plan must be a JSON object")
    if plan.get("version") != 2:
        raise ValueError(f"Expected plan version 2, got {plan.get('version')}")
    return plan


def _validation_result() -> dict[str, Any]:
    return {
        "valid": True,
        "errors": [],
        "warnings": [],
        "coverage": {},
    }


def _fail(result: dict[str, Any], message: str) -> None:
    result["valid"] = False
    result["errors"].append(message)


def _plan_objects(
    plan: dict[str, Any], key: str, result: dict[str, Any]
) -> dict[str, dict[str, Any]]:
    """Read a plan object array without throwing on malformed containers."""
    rows = plan.get(key, [])
    if not isinstance(rows, list):
        _fail(result, f"Plan '{key}' must be a list")
        return {}
    objects: dict[str, dict[str, Any]] = {}
    for index, row in enumerate(rows):
        if not isinstance(row, dict):
            _fail(result, f"Plan {key}[{index}] must be an object")
            continue
        row_id = row.get("id")
        if not isinstance(row_id, str) or not row_id.strip():
            _fail(result, f"Plan {key}[{index}].id must be a nonblank string")
            continue
        if row_id in objects:
            _fail(result, f"Plan {key}[{index}].id duplicates {row_id!r}")
            continue
        objects[row_id] = row
    return objects


def _selected_task(
    plan: dict[str, Any], task_id: str, result: dict[str, Any]
) -> dict[str, Any] | None:
    tasks = plan.get("tasks", [])
    if not isinstance(tasks, list):
        _fail(result, "Plan 'tasks' must be a list when --task-id is used")
        return None
    matches = []
    for index, task in enumerate(tasks):
        if not isinstance(task, dict):
            _fail(result, f"Plan tasks[{index}] must be an object")
            continue
        if task.get("id") == task_id:
            matches.append(task)
    if not matches:
        _fail(result, f"Unknown selected task_id '{task_id}'")
        return None
    if len(matches) > 1:
        _fail(result, f"Selected task_id '{task_id}' is ambiguous in the plan")
        return None
    return matches[0]


def _usable_value(value: Any) -> bool:
    if value is None:
        return False
    if isinstance(value, str):
        stripped = value.strip()
        return bool(stripped) and "[uncertain]" not in stripped
    if isinstance(value, (list, dict, tuple, set)):
        return bool(value)
    return True


def _source_reference(finding: dict[str, Any], source_type: str | None = None) -> str:
    if source_type == "github":
        keys = ("repo", "source", "url", "file")
    elif source_type == "codebase":
        keys = ("file", "source", "url", "repo")
    else:
        keys = ("source", "url", "file", "repo")
    for key in keys:
        value = finding.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def _validate_usage(
    findings: dict[str, Any], plan: dict[str, Any], result: dict[str, Any]
) -> None:
    budgets = plan.get("config", {}).get("budgets")
    if budgets is None:
        return
    usage = findings.get("usage")
    if not isinstance(usage, dict):
        _fail(result, "'usage' is required by this plan's hard-budget schema")
        return
    limits = {
        "search_calls": budgets.get("max_search_calls"),
        "fetch_calls": budgets.get("max_fetch_calls"),
        "elapsed_seconds": budgets.get("max_seconds"),
    }
    for key, limit in limits.items():
        value = usage.get(key)
        if type(value) not in {int, float}:
            _fail(result, f"usage.{key} must be a finite non-negative number")
            continue
        # Never coerce an integer to float: arbitrary-precision counts must fail
        # against their integer budget instead of overflowing math.isfinite().
        if (type(value) is float and not math.isfinite(value)) or value < 0:
            _fail(result, f"usage.{key} must be a finite non-negative number")
            continue
        if key in {"search_calls", "fetch_calls"} and type(value) is not int:
            _fail(result, f"usage.{key} must be an integer call count")
            continue
        if type(limit) is int and value > limit:
            _fail(result, f"usage.{key}={value} exceeds the {limit} hard budget")


def validate_findings(
    findings: dict[str, Any],
    plan: dict[str, Any],
    task_id: str | None = None,
) -> dict[str, Any]:
    """Validate findings, optionally binding them to one selected plan task."""
    result = _validation_result()

    if not isinstance(plan, dict):
        _fail(result, "Plan must be a JSON object")
        return result
    if not isinstance(findings, dict):
        _fail(result, "Findings must be a JSON object")
        return result

    for field in ["type", "task_id", "item_id", "field_ids", "findings"]:
        if field not in findings:
            _fail(result, f"Missing required field: {field}")
    if not result["valid"]:
        return result

    findings_type = findings.get("type")
    if not isinstance(findings_type, str) or findings_type not in {
        "web",
        "github",
        "codebase",
    }:
        _fail(
            result,
            f"Invalid type {findings_type!r}. Must be web/github/codebase.",
        )

    embedded_task_id = findings.get("task_id")
    if not isinstance(embedded_task_id, str) or not embedded_task_id.strip():
        _fail(result, "Findings task_id must be a non-empty string")

    valid_items = _plan_objects(plan, "items", result)
    item_id = findings.get("item_id")
    if not isinstance(item_id, str) or item_id not in valid_items:
        _fail(result, f"Unknown item_id {item_id!r}")

    valid_fields = _plan_objects(plan, "fields", result)
    raw_field_ids = findings.get("field_ids")
    field_ids: list[str] = []
    field_ids_valid = isinstance(raw_field_ids, list) and all(
        isinstance(field_id, str) and bool(field_id.strip()) for field_id in raw_field_ids
    )
    if not field_ids_valid:
        _fail(result, "'field_ids' must be a list of non-empty strings")
    else:
        field_ids = raw_field_ids
        for field_id in field_ids:
            if field_id not in valid_fields:
                _fail(result, f"Unknown field_id '{field_id}'")

    selected_fields: list[str] | None = None
    if task_id is not None:
        if not isinstance(task_id, str) or not task_id.strip():
            _fail(result, "Selected task_id must be a non-empty string")
        else:
            if embedded_task_id != task_id:
                _fail(
                    result,
                    f"Findings task_id {embedded_task_id!r} does not match selected task {task_id!r}",
                )
            selected = _selected_task(plan, task_id, result)
            if selected is not None:
                expected_item_id = selected.get("item_id", "")
                if item_id != expected_item_id:
                    _fail(
                        result,
                        f"Findings item_id {item_id!r} does not match selected task item_id {expected_item_id!r}",
                    )
                expected_type = selected.get("type", "web")
                if findings_type != expected_type:
                    _fail(
                        result,
                        f"Findings type {findings_type!r} does not match selected task type {expected_type!r}",
                    )
                expected_fields = selected.get("field_ids", [])
                if not isinstance(expected_fields, list) or any(
                    not isinstance(field_id, str) or not field_id.strip()
                    for field_id in expected_fields
                ):
                    _fail(
                        result,
                        f"Selected task {task_id!r} field_ids must be a list of non-empty strings",
                    )
                else:
                    selected_fields = expected_fields
                    if field_ids_valid and field_ids != selected_fields:
                        _fail(
                            result,
                            f"Findings field_ids {field_ids!r} do not match selected task field_ids {selected_fields!r}",
                        )

    findings_list = findings.get("findings")
    if not isinstance(findings_list, list):
        _fail(result, "'findings' must be a list")
        return result

    outcome = findings.get("outcome")
    outcome_status = "completed"
    if outcome is not None:
        if not isinstance(outcome, dict) or outcome.get("status") not in {
            "completed",
            "no_evidence",
        }:
            _fail(result, "'outcome.status' must be completed or no_evidence")
        else:
            outcome_status = outcome["status"]
    result["outcome"] = outcome_status
    if outcome_status == "no_evidence":
        reason = outcome.get("reason") if isinstance(outcome, dict) else None
        queries = outcome.get("attempted_queries") if isinstance(outcome, dict) else None
        if not isinstance(reason, str) or not reason.strip():
            _fail(result, "no_evidence requires a non-empty reason")
        if (
            not isinstance(queries, list)
            or not queries
            or any(not isinstance(query, str) or not query.strip() for query in queries)
        ):
            _fail(result, "no_evidence requires non-empty attempted_queries")
        if findings_list:
            _fail(result, "no_evidence cannot be combined with finding entries")

    allowed_field_data = selected_fields if selected_fields is not None else field_ids
    covered_fields: set[str] = set()
    sources: set[str] = set()
    usable_findings = 0
    for index, finding in enumerate(findings_list):
        if not isinstance(finding, dict):
            _fail(result, f"findings[{index}] must be an object")
            continue

        source = _source_reference(finding, findings_type)
        if not source:
            _fail(result, f"findings[{index}] requires a source/url/file/repo reference")
        else:
            sources.add(source)

        field_data = finding.get("field_data", {})
        if not isinstance(field_data, dict):
            _fail(result, f"findings[{index}].field_data must be an object")
            field_data = {}
        for field_id in field_data:
            if not isinstance(field_id, str) or not field_id.strip():
                _fail(result, f"findings[{index}].field_data keys must be nonblank strings")
            elif task_id is not None and field_id not in allowed_field_data:
                _fail(
                    result,
                    f"findings[{index}].field_data key {field_id!r} is not requested by selected task {task_id!r}",
                )

        uncertain = finding.get("uncertain", False)
        if type(uncertain) is not bool:
            _fail(result, f"findings[{index}].uncertain must be a boolean")
        entry_usable = False
        for field_id, value in field_data.items():
            if uncertain is not True and field_id in allowed_field_data and _usable_value(value):
                covered_fields.add(field_id)
                entry_usable = True
        if source and entry_usable:
            usable_findings += 1

        relevance = finding.get("relevance")
        if relevance is not None and not isinstance(relevance, str):
            _fail(result, f"findings[{index}].relevance must be a string")
        elif relevance and relevance not in {"high", "medium", "low"}:
            result["warnings"].append(
                f"findings[{index}] has invalid relevance {relevance!r}. Use high/medium/low."
            )

    if outcome_status == "completed" and usable_findings < 1:
        _fail(
            result,
            "A completed task requires at least one source-backed usable finding "
            "or an explicit no_evidence outcome",
        )
    result["usable_findings"] = usable_findings
    result["source_count"] = len(sources)
    budgets = plan.get("config", {}).get("budgets", {})
    max_sources = budgets.get("max_sources")
    if type(max_sources) is int and len(sources) > max_sources:
        _fail(result, f"Source count {len(sources)} exceeds the {max_sources} hard budget")
    _validate_usage(findings, plan, result)

    result["coverage"] = {
        field_id: ("covered" if field_id in covered_fields else "missing")
        for field_id in field_ids
    }
    missing = set(field_ids) - covered_fields
    if missing:
        result["warnings"].append(
            f"Fields with no non-uncertain coverage: {sorted(missing)}"
        )
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate findings JSON against a plan.")
    parser.add_argument("--plan", "-p", required=True, help="Path to plan.json")
    parser.add_argument("--findings", "-f", required=True, help="Path to findings JSON file")
    parser.add_argument(
        "--task-id",
        help="Bind the embedded identity and fields to this selected plan task",
    )
    args = parser.parse_args()

    plan_path = Path(args.plan)
    findings_path = Path(args.findings)

    if not plan_path.exists():
        print(f"Error: plan not found: {plan_path}", file=sys.stderr)
        return 1
    if not findings_path.exists():
        print(f"Error: findings not found: {findings_path}", file=sys.stderr)
        return 1

    try:
        plan = load_plan(plan_path)
        findings = load_json(findings_path)
    except (OSError, json.JSONDecodeError, ValueError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    result = validate_findings(findings, plan, task_id=args.task_id)

    print(f"Validation: {'PASS' if result['valid'] else 'FAIL'}")
    if result["warnings"]:
        print(f"Warnings ({len(result['warnings'])}):")
        for warning in result["warnings"]:
            print(f"  - {warning}")
    if result["errors"]:
        print(f"Errors ({len(result['errors'])}):")
        for error in result["errors"]:
            print(f"  - {error}")

    return 0 if result["valid"] else 1


if __name__ == "__main__":
    sys.exit(main())
