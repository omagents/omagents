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
        if not isinstance(row_id, str) or not row_id:
            _fail(result, f"Plan {key}[{index}].id must be a non-empty string")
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
        isinstance(field_id, str) and bool(field_id) for field_id in raw_field_ids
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
                    not isinstance(field_id, str) or not field_id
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

    allowed_field_data = selected_fields if selected_fields is not None else field_ids
    for index, finding in enumerate(findings_list):
        if not isinstance(finding, dict):
            _fail(result, f"findings[{index}] must be an object")
            continue

        if not finding.get("source") and not finding.get("url") and not finding.get("file"):
            result["warnings"].append(
                f"findings[{index}] missing source/url/file reference"
            )

        field_data = finding.get("field_data", {})
        if not isinstance(field_data, dict):
            _fail(result, f"findings[{index}].field_data must be an object")
        elif task_id is not None:
            for field_id in field_data:
                if field_id not in allowed_field_data:
                    _fail(
                        result,
                        f"findings[{index}].field_data key {field_id!r} is not requested by selected task {task_id!r}",
                    )

        relevance = finding.get("relevance")
        if relevance is not None and not isinstance(relevance, str):
            _fail(result, f"findings[{index}].relevance must be a string")
        elif relevance and relevance not in {"high", "medium", "low"}:
            result["warnings"].append(
                f"findings[{index}] has invalid relevance {relevance!r}. Use high/medium/low."
            )

    covered_fields: set[str] = set()
    for finding in findings_list:
        if not isinstance(finding, dict):
            continue
        field_data = finding.get("field_data", {})
        if isinstance(field_data, dict):
            for field_id, value in field_data.items():
                if value and not (isinstance(value, str) and "[uncertain]" in value):
                    covered_fields.add(field_id)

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
