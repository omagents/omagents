#!/usr/bin/env python3
"""Generate or validate a deep-research plan.

This script uses only the Python standard library. The actual intelligence
of the research plan comes from the OpenCode agent; this script produces a
consistent v2 template and validates JSON structure.
"""

from __future__ import annotations

import argparse
import copy
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from leases import _atomic_write as atomic_write_json

PLAN_VERSION = 2

DEFAULT_OBJECTIVES = [
    "Understand the current landscape related to the query.",
    "Identify key technologies, projects, or arguments.",
    "Collect evidence from web, GitHub, and/or local codebase.",
]

DEFAULT_TEMPLATE = "survey"
RESEARCH_MODES = ("quick", "standard", "deep")
MODE_BUDGETS: dict[str, dict[str, int]] = {
    "quick": {
        "max_items": 1,
        "max_sources": 2,
        "max_children": 1,
        "max_tasks": 1,
        "max_search_calls": 3,
        "max_fetch_calls": 2,
        "max_seconds": 300,
    },
    "standard": {
        "max_items": 6,
        "max_sources": 4,
        "max_children": 3,
        "max_tasks": 6,
        "max_search_calls": 8,
        "max_fetch_calls": 6,
        "max_seconds": 1800,
    },
    "deep": {
        "max_items": 24,
        "max_sources": 8,
        "max_children": 6,
        "max_tasks": 24,
        "max_search_calls": 16,
        "max_fetch_calls": 12,
        "max_seconds": 7200,
    },
}
MODE_RESEARCH_LOOPS = {"quick": 0, "standard": 1, "deep": 3}

DEFAULT_CONFIG: dict[str, Any] = {
    "mode": "standard",
    "max_research_loops": MODE_RESEARCH_LOOPS["standard"],
    "batch_size": 3,
    "items_per_agent": 1,
    "budgets": copy.deepcopy(MODE_BUDGETS["standard"]),
    "search_tools": ["websearch"],
    "report_sections": [
        "executive_summary",
        "comparison_table",
        "detailed_findings",
        "cross_cutting_insights",
        "gaps",
        "sources",
    ],
    "language": "auto",
    "max_pre_research_loops": 2,
    "min_pre_research_candidates": 5,
    "min_pre_research_sources": 3,
    "confidence_weights": {
        "source_count_high": 2,
        "source_count_medium": 1,
        "relevance_high": 3,
        "relevance_medium": 2,
        "relevance_low": 1,
        "recency_bonus_days": 90,
        "recency_bonus": 1,
        "cross_source_bonus": 1,
    },
    "audit_weights": {
        "info": 0,
        "warning": 5,
        "error": 15,
        "critical": 30,
    },
}

REPORT_TEMPLATES = ("comparison", "survey", "technical", "custom")


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def make_id(prefix: str, index: int) -> str:
    return f"{prefix}-{index + 1}"


def next_id(prefix: str, existing_ids: list[str]) -> str:
    """Generate the next sequential id for a given prefix, avoiding gaps and duplicates."""
    numbers: list[int] = []
    for id_str in existing_ids:
        if id_str.startswith(f"{prefix}-"):
            try:
                numbers.append(int(id_str.split("-", 1)[1]))
            except ValueError:
                pass
    next_num = max(numbers, default=0) + 1
    return f"{prefix}-{next_num}"


def default_fields(query: str, template: str = DEFAULT_TEMPLATE) -> list[dict[str, Any]]:
    """Generate fields appropriate for the report template."""
    base_fields = [
        {
            "id": "field-1",
            "name": "Overview",
            "category": "General",
            "description": f"General description and background about: {query}",
            "required": True,
            "detail_level": "moderate",
        },
        {
            "id": "field-2",
            "name": "Key Technologies/Projects",
            "category": "General",
            "description": "Important frameworks, tools, projects, or arguments mentioned.",
            "required": True,
            "detail_level": "moderate",
        },
        {
            "id": "field-3",
            "name": "Evidence and Sources",
            "category": "General",
            "description": "Supporting evidence, references, or source URLs.",
            "required": False,
            "detail_level": "brief",
        },
    ]

    if template == "comparison":
        return base_fields + [
            {
                "id": "field-4",
                "name": "Latest Version",
                "category": "Version",
                "description": "Most recent stable version or release.",
                "required": True,
                "detail_level": "brief",
            },
            {
                "id": "field-5",
                "name": "Strengths",
                "category": "Assessment",
                "description": "Key advantages and differentiators.",
                "required": True,
                "detail_level": "moderate",
            },
            {
                "id": "field-6",
                "name": "Weaknesses",
                "category": "Assessment",
                "description": "Known limitations, issues, or trade-offs.",
                "required": False,
                "detail_level": "moderate",
            },
            {
                "id": "field-7",
                "name": "Pricing/License",
                "category": "Legal",
                "description": "Cost, licensing model, or open-source license.",
                "required": False,
                "detail_level": "brief",
            },
        ]

    if template == "technical":
        return base_fields + [
            {
                "id": "field-4",
                "name": "Architecture",
                "category": "Technical",
                "description": "System architecture, design patterns, or internal structure.",
                "required": True,
                "detail_level": "detailed",
            },
            {
                "id": "field-5",
                "name": "API/Interface",
                "category": "Technical",
                "description": "Public API surface, SDK, or integration interface.",
                "required": True,
                "detail_level": "moderate",
            },
            {
                "id": "field-6",
                "name": "Performance",
                "category": "Technical",
                "description": "Benchmarks, throughput, latency, or resource usage.",
                "required": False,
                "detail_level": "moderate",
            },
        ]

    return base_fields


def default_items(query: str) -> list[dict[str, Any]]:
    return [
        {
            "id": "item-1",
            "name": query,
            "type": "concept",
            "description": f"General investigation of {query}",
        }
    ]


def build_tasks(
    items: list[dict[str, Any]],
    fields: list[dict[str, Any]],
    config: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Build a bounded task set without multiplying items by field groups.

    A task collects every field for one item from one source type. Multiple
    items may later share a child through ``items_per_agent`` at dispatch time;
    their evidence files and durable queue identities remain separate.
    """
    if not items or not fields:
        return []

    cfg = config or DEFAULT_CONFIG
    budgets = cfg.get("budgets", MODE_BUDGETS[cfg.get("mode", "standard")])
    max_items = budgets.get("max_items", len(items))
    max_tasks = budgets.get("max_tasks", max_items)
    search_tools = cfg.get("search_tools", ["websearch"])
    source_types = [
        source_type
        for source_type, enabled in (
            ("web", "websearch" in search_tools),
            ("github", "github" in search_tools),
            ("codebase", "codegraph" in search_tools),
        )
        if enabled
    ] or ["web"]
    all_field_ids = [field["id"] for field in fields]

    selected_items = items[: min(max_items, max_tasks)]
    tasks: list[dict[str, Any]] = []
    for source_type in source_types:
        for item in selected_items:
            if len(tasks) >= max_tasks:
                return tasks
            item_id = item.get("id", f"item-{len(tasks) + 1}")
            item_name = item.get("name", item_id)
            focus_prefix = {
                "web": "Web evidence about",
                "github": "Repository evidence about",
                "codebase": "Local implementation evidence about",
            }[source_type]
            tasks.append({
                "id": f"task-{len(tasks) + 1}",
                "type": source_type,
                "item_id": item_id,
                "field_ids": list(all_field_ids),
                "focus": f"{focus_prefix}: {item_name}",
                "status": "pending",
                "iteration": 0,
            })
    return tasks


def _normalize_brief_rows(rows: Any, name: str, prefix: str) -> list[dict[str, Any]]:
    """Normalize author-supplied items or fields, assigning stable missing IDs."""
    if not isinstance(rows, list) or not rows:
        raise ValueError(f"'{name}' must be a non-empty list of objects")
    normalized: list[dict[str, Any]] = []
    seen: list[str] = []
    for index, row in enumerate(rows):
        if not isinstance(row, dict):
            raise ValueError(f"{name}[{index}] must be an object")
        value = copy.deepcopy(row)
        identity = value.get("id")
        if identity is None or (isinstance(identity, str) and not identity.strip()):
            identity = next_id(prefix, seen)
            value["id"] = identity
        if not isinstance(identity, str) or not identity.strip():
            raise ValueError(f"{name}[{index}].id must be a nonblank string")
        if identity in seen:
            raise ValueError(f"Duplicate {name} id '{identity}'")
        if name == "items" and not isinstance(value.get("name"), str):
            description = value.get("description")
            if not isinstance(description, str) or not description.strip():
                raise ValueError(f"items[{index}] needs a name or description")
            value["name"] = description
        if name == "items" and not isinstance(value.get("description"), str):
            value["description"] = value.get("name", "")
        if name == "fields" and not isinstance(value.get("name"), str):
            if isinstance(value.get("description"), str) and value["description"].strip():
                value["name"] = value["description"]
            else:
                raise ValueError(f"fields[{index}] needs a name or description")
        seen.append(identity)
        normalized.append(value)
    return normalized


BRIEF_KEYS = frozenset({
    "query",
    "context",
    "template",
    "mode",
    "max_research_loops",
    "batch_size",
    "items_per_agent",
    "search_tools",
    "language",
    "budgets",
    "items",
    "fields",
    "objectives",
})


def plan_from_brief(
    brief: Any,
    *,
    pre_research_path: str | None = None,
) -> dict[str, Any]:
    """Build one complete plan from a small user-authored brief."""
    if not isinstance(brief, dict):
        raise ValueError("Plan brief must be a JSON object")
    unexpected = sorted(set(brief) - BRIEF_KEYS)
    if unexpected:
        raise ValueError(
            "Plan brief contains unsupported keys: " + ", ".join(unexpected)
        )
    query = brief.get("query")
    if not isinstance(query, str) or not query.strip():
        raise ValueError("Plan brief requires a non-empty 'query' string")
    context = brief.get("context", "")
    if not isinstance(context, str):
        raise ValueError("Plan brief 'context' must be a string")
    template = brief.get("template", DEFAULT_TEMPLATE)
    if template not in REPORT_TEMPLATES:
        raise ValueError(f"Unknown template '{template}'. Choose from {REPORT_TEMPLATES}")

    overrides: dict[str, Any] = {}
    for key in (
        "mode",
        "max_research_loops",
        "batch_size",
        "items_per_agent",
        "search_tools",
        "language",
        "budgets",
    ):
        if key in brief:
            overrides[key] = brief[key]
    if "search_tools" in overrides:
        tools = overrides["search_tools"]
        if isinstance(tools, str):
            overrides["search_tools"] = [part.strip() for part in tools.split(",") if part.strip()]
        elif not isinstance(tools, list) or any(
            not isinstance(part, str) or not part.strip() for part in tools
        ):
            raise ValueError("Plan brief 'search_tools' must be a list of strings or a comma-separated string")
    if overrides.get("mode") is None:
        overrides.pop("mode", None)
    elif overrides["mode"] == "auto":
        import triggers

        overrides["mode"] = triggers.resolve_research_mode(query)

    items = None
    if "items" in brief:
        items = _normalize_brief_rows(brief["items"], "items", "item")
    fields = None
    if "fields" in brief:
        fields = _normalize_brief_rows(brief["fields"], "fields", "field")
    objectives = None
    if "objectives" in brief:
        raw_objectives = brief["objectives"]
        if not isinstance(raw_objectives, list) or any(
            not isinstance(item, str) or not item.strip() for item in raw_objectives
        ):
            raise ValueError("Plan brief 'objectives' must be a list of non-empty strings")
        objectives = list(raw_objectives)

    plan = default_plan(
        query,
        context,
        template,
        config_overrides=overrides,
        pre_research_path=pre_research_path,
        items=items,
        fields=fields,
        objectives=objectives,
    )
    validate_plan(plan)
    return plan


def default_plan(
    query: str,
    context: str = "",
    template: str = DEFAULT_TEMPLATE,
    config_overrides: dict[str, Any] | None = None,
    pre_research_path: str | None = None,
    items: list[dict[str, Any]] | None = None,
    fields: list[dict[str, Any]] | None = None,
    objectives: list[str] | None = None,
) -> dict[str, Any]:
    """Return a v2 plan template for the given query.

    If pre_research_path is provided and the file exists, use its candidates
    to populate items instead of the default single-item plan.
    """
    if template not in REPORT_TEMPLATES:
        raise ValueError(f"Unknown template '{template}'. Choose from {REPORT_TEMPLATES}")

    overrides = dict(config_overrides or {})
    mode = overrides.get("mode", DEFAULT_CONFIG["mode"])
    if mode not in RESEARCH_MODES:
        raise ValueError(f"Unknown research mode {mode!r}; choose from {RESEARCH_MODES}")
    config = copy.deepcopy(DEFAULT_CONFIG)
    config["mode"] = mode
    config["max_research_loops"] = MODE_RESEARCH_LOOPS[mode]
    config["batch_size"] = MODE_BUDGETS[mode]["max_children"]
    config["budgets"] = copy.deepcopy(MODE_BUDGETS[mode])
    budget_overrides = overrides.pop("budgets", None)
    config.update(overrides)
    if budget_overrides is not None:
        if not isinstance(budget_overrides, dict):
            raise ValueError("config.budgets must be an object")
        config["budgets"].update(budget_overrides)
    validate_config(config)
    config["batch_size"] = min(
        config["batch_size"], config["budgets"]["max_children"]
    )

    if fields is not None:
        fields = _normalize_brief_rows(fields, "fields", "field")
    else:
        fields = default_fields(query, template)

    if items is not None:
        items = _normalize_brief_rows(items, "items", "item")
        max_items = min(config["budgets"]["max_items"], config["budgets"]["max_tasks"])
        if len(items) > max_items:
            raise ValueError(
                f"Plan brief items ({len(items)}) exceed config.budgets limits ({max_items}); "
                "reduce items or use a larger mode"
            )
    else:
        items = []
        if pre_research_path:
            items = items_from_pre_research(pre_research_path)
        if not items:
            items = default_items(query)
        items = items[: min(
            config["budgets"]["max_items"], config["budgets"]["max_tasks"]
        )]

    tasks = build_tasks(items, fields, config)

    return {
        "version": PLAN_VERSION,
        "query": query,
        "context": context or "",
        "template": template,
        "objectives": list(objectives) if objectives is not None else DEFAULT_OBJECTIVES.copy(),
        "items": items,
        "fields": fields,
        "tasks": tasks,
        "config": config,
        "metadata": {
            "created_at": now(),
            "updated_at": now(),
            "research_loops_completed": 0,
        },
    }


def items_from_pre_research(pre_research_path: str | Path) -> list[dict[str, Any]]:
    """Generate plan items from pre_research.json candidates.

    Returns an empty list if the file doesn't exist or has no candidates.
    """
    path = Path(pre_research_path)
    if not path.exists():
        return []

    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return []

    candidates = data.get("candidates", [])
    if not candidates:
        return []

    items: list[dict[str, Any]] = []
    for i, candidate in enumerate(candidates):
        name = candidate.get("name", f"Candidate-{i+1}")
        items.append({
            "id": f"item-{i+1}",
            "name": name,
            "type": candidate.get("type", "concept"),
            "description": candidate.get("note", "") or candidate.get("description", ""),
        })

    return items


def _validate_id_list(name: str, obj: Any, required: bool = True) -> None:
    if not isinstance(obj, list):
        raise ValueError(f"'{name}' must be a list.")
    if required and len(obj) == 0:
        raise ValueError(f"'{name}' must not be empty.")
    for i, item in enumerate(obj):
        if not isinstance(item, dict):
            raise ValueError(f"'{name}[{i}]' must be an object.")


def validate_config(config: dict[str, Any]) -> None:
    """Require explicit, positive hard budgets for new-mode plans."""
    if not isinstance(config, dict):
        raise ValueError("'config' must be an object.")
    mode = config.get("mode")
    if mode not in RESEARCH_MODES:
        raise ValueError(f"'config.mode' must be one of {RESEARCH_MODES}")
    budgets = config.get("budgets")
    if not isinstance(budgets, dict):
        raise ValueError("'config.budgets' must be an object")
    for key in (
        "max_items",
        "max_sources",
        "max_children",
        "max_tasks",
        "max_search_calls",
        "max_fetch_calls",
        "max_seconds",
    ):
        value = budgets.get(key)
        if type(value) is not int or value < 1:
            raise ValueError(f"'config.budgets.{key}' must be a positive integer")
    if budgets["max_tasks"] > budgets["max_items"] * 3:
        raise ValueError("'config.budgets.max_tasks' exceeds three source types per item")
    for key in ("batch_size", "items_per_agent", "max_research_loops"):
        value = config.get(key)
        if type(value) is not int or value < (0 if key == "max_research_loops" else 1):
            raise ValueError(f"'config.{key}' has an invalid integer value")
    if config["batch_size"] > budgets["max_children"]:
        raise ValueError("'config.batch_size' exceeds config.budgets.max_children")


def _nonblank_id(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _identity_set(rows: Any, name: str) -> set[str]:
    if not isinstance(rows, list):
        raise ValueError(f"'{name}' must be a list.")
    identities: set[str] = set()
    for index, row in enumerate(rows):
        if not isinstance(row, dict):
            raise ValueError(f"{name}[{index}] must be an object")
        identity = row.get("id")
        if not _nonblank_id(identity):
            raise ValueError(f"{name}[{index}].id must be a nonblank string")
        if identity in identities:
            raise ValueError(f"Duplicate {name[:-1]} id '{identity}'")
        identities.add(identity)
    return identities


def validate_plan_identities(plan: dict[str, Any]) -> None:
    """Validate stable IDs and task references without requiring new-mode config."""
    if not isinstance(plan, dict):
        raise ValueError("Plan must be a JSON object.")
    item_ids = _identity_set(plan.get("items", []), "items")
    field_ids = _identity_set(plan.get("fields", []), "fields")
    task_ids = _identity_set(plan.get("tasks", []), "tasks")
    if not task_ids:
        return
    for index, task in enumerate(plan.get("tasks", [])):
        if task.get("type") not in {"web", "github", "codebase"}:
            raise ValueError(f"tasks[{index}] has invalid type '{task.get('type')}'")
        item_id = task.get("item_id")
        if not _nonblank_id(item_id) or item_id not in item_ids:
            raise ValueError(f"tasks[{index}] references unknown item_id '{item_id}'")
        task_fields = task.get("field_ids", [])
        if not isinstance(task_fields, list):
            raise ValueError(f"tasks[{index}].field_ids must be a list")
        for field_id in task_fields:
            if not _nonblank_id(field_id) or field_id not in field_ids:
                raise ValueError(f"tasks[{index}] references unknown field_id '{field_id}'")


def validate_plan(plan: dict[str, Any]) -> None:
    """Validate the structure of a v2 research plan."""
    if not isinstance(plan, dict):
        raise ValueError("Plan must be a JSON object.")

    version = plan.get("version", 1)
    if version != PLAN_VERSION:
        raise ValueError(f"Expected plan version {PLAN_VERSION}, got {version}")

    required_top = ["query", "template", "objectives", "items", "fields", "tasks", "config"]
    for key in required_top:
        if key not in plan:
            raise ValueError(f"Plan must contain a '{key}' field.")

    if plan["template"] not in REPORT_TEMPLATES:
        raise ValueError(f"Unknown template '{plan['template']}'")

    _validate_id_list("items", plan["items"])
    _validate_id_list("fields", plan["fields"])
    _validate_id_list("tasks", plan["tasks"])

    validate_plan_identities(plan)
    item_ids = {item["id"] for item in plan["items"]}

    # Legacy plans remain readable; every plan carrying the new mode contract
    # must satisfy its complete hard-budget schema and actual item/task caps.
    config = plan.get("config", {})
    if not isinstance(config, dict):
        raise ValueError("'config' must be an object.")
    if "mode" in config or "budgets" in config:
        validate_config(config)
        budgets = config["budgets"]
        if len(plan["items"]) > budgets["max_items"]:
            raise ValueError("Plan items exceed config.budgets.max_items")
        if len(plan["tasks"]) > budgets["max_tasks"]:
            raise ValueError("Plan tasks exceed config.budgets.max_tasks")
        assigned_items = {task.get("item_id") for task in plan["tasks"]}
        missing_items = item_ids - assigned_items
        if missing_items:
            raise ValueError(f"Plan items have no research assignment: {sorted(missing_items)}")
    elif "max_research_loops" in config and not isinstance(config["max_research_loops"], int):
        raise ValueError("'config.max_research_loops' must be an integer")


def add_items(plan: dict[str, Any], items_json: str) -> dict[str, Any]:
    """Stage the complete addition, then commit one primaries-first plan copy."""
    new_items = json.loads(items_json)
    if not isinstance(new_items, list):
        raise ValueError("Items must be a JSON list")

    working = copy.deepcopy(plan)
    validate_plan(working)
    config = working.get("config", DEFAULT_CONFIG)
    budgets = config.get("budgets", MODE_BUDGETS[config.get("mode", "standard")])
    if len(working["items"]) + len(new_items) > budgets["max_items"]:
        raise ValueError("Adding items would exceed config.budgets.max_items")

    existing_ids = {item["id"] for item in working["items"]}
    staged_items: list[dict[str, Any]] = []
    for new_item in new_items:
        if not isinstance(new_item, dict):
            raise ValueError("Every added item must be an object")
        item = copy.deepcopy(new_item)
        if "id" in item and not isinstance(item["id"], str):
            raise ValueError("Added item IDs must be nonblank strings")
        if not _nonblank_id(item.get("id")):
            item["id"] = next_id(
                "item", [candidate["id"] for candidate in [*working["items"], *staged_items]]
            )
        if item["id"] in existing_ids:
            raise ValueError(f"Duplicate item id '{item['id']}'")
        existing_ids.add(item["id"])
        staged_items.append(item)

    generated = build_tasks(staged_items, working["fields"], config)
    if len(working["tasks"]) + len(generated) > budgets["max_tasks"]:
        raise ValueError("Adding items would exceed config.budgets.max_tasks")
    for task in generated:
        task["id"] = next_id("task", [candidate["id"] for candidate in working["tasks"]])
        working["tasks"].append(task)
    working["items"].extend(staged_items)
    working.setdefault("metadata", {})["updated_at"] = now()
    validate_plan(working)

    plan.clear()
    plan.update(working)
    return plan


def add_fields(plan: dict[str, Any], fields_json: str) -> dict[str, Any]:
    """Stage new fields and task references on one validated plan copy."""
    new_fields = json.loads(fields_json)
    if not isinstance(new_fields, list):
        raise ValueError("Fields must be a JSON list")

    working = copy.deepcopy(plan)
    validate_plan(working)
    existing_ids = {field["id"] for field in working["fields"]}
    staged_fields: list[dict[str, Any]] = []
    for new_field in new_fields:
        if not isinstance(new_field, dict):
            raise ValueError("Every added field must be an object")
        field = copy.deepcopy(new_field)
        if "id" in field and not isinstance(field["id"], str):
            raise ValueError("Added field IDs must be nonblank strings")
        if not _nonblank_id(field.get("id")):
            field["id"] = next_id(
                "field", [candidate["id"] for candidate in [*working["fields"], *staged_fields]]
            )
        if field["id"] in existing_ids:
            raise ValueError(f"Duplicate field id '{field['id']}'")
        existing_ids.add(field["id"])
        staged_fields.append(field)

    working["fields"].extend(staged_fields)
    for task in working["tasks"]:
        for field in staged_fields:
            if field["id"] not in task.get("field_ids", []):
                task.setdefault("field_ids", []).append(field["id"])

    working.setdefault("metadata", {})["updated_at"] = now()
    validate_plan(working)
    plan.clear()
    plan.update(working)
    return plan


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate or validate a deep-research plan.")
    parser.add_argument("--query", "-q", help="User's research query")
    parser.add_argument("--brief", help="Path to one JSON plan brief (query, template, mode, items, fields, ...)")
    parser.add_argument("--context", "-c", default="", help="Additional context for the research")
    parser.add_argument("--template", "-t", default=DEFAULT_TEMPLATE, choices=REPORT_TEMPLATES,
                        help=f"Report template (default: {DEFAULT_TEMPLATE})")
    parser.add_argument("--input", "-i", help="Path to an existing plan JSON to validate/normalize")
    parser.add_argument("--output", "-o", help="Output file (default: stdout)")
    parser.add_argument("--add-items", help="JSON list of items to add to an existing plan (requires --input)")
    parser.add_argument("--add-fields", help="JSON list of fields to add to an existing plan (requires --input)")
    parser.add_argument("--pre-research", help="Path to pre_research.json for generating items from landscape scan")
    parser.add_argument("--mode", choices=RESEARCH_MODES, default="standard", help="Bounded operation mode")
    parser.add_argument("--max-loops", type=int, help="Override max_research_loops in config")
    parser.add_argument("--batch-size", type=int, help="Override batch_size in config")
    parser.add_argument("--items-per-agent", type=int, help="Override items_per_agent in config")
    parser.add_argument("--search-tools", help="Comma-separated search tools (websearch,github,codegraph)")
    parser.add_argument("--language", help="Report language (auto, en, zh, ja, ko)")
    args = parser.parse_args()

    if args.brief:
        if args.query or args.input or args.add_items or args.add_fields:
            parser.error("--brief cannot be combined with --query, --input, --add-items, or --add-fields")
        try:
            brief = json.loads(Path(args.brief).read_text(encoding="utf-8"))
            plan = plan_from_brief(brief, pre_research_path=args.pre_research)
        except (OSError, ValueError) as exc:
            print(f"Error: {exc}", file=sys.stderr)
            raise SystemExit(1)
    elif args.input:
        plan = json.loads(Path(args.input).read_text(encoding="utf-8"))
        validate_plan(plan)
        if args.add_items:
            plan = add_items(plan, args.add_items)
        if args.add_fields:
            plan = add_fields(plan, args.add_fields)
    elif args.query:
        config_overrides: dict[str, Any] = {"mode": args.mode}
        if args.max_loops is not None:
            config_overrides["max_research_loops"] = args.max_loops
        if args.batch_size is not None:
            config_overrides["batch_size"] = args.batch_size
        if args.items_per_agent is not None:
            config_overrides["items_per_agent"] = args.items_per_agent
        if args.search_tools:
            config_overrides["search_tools"] = [t.strip() for t in args.search_tools.split(",")]
        if args.language:
            config_overrides["language"] = args.language

        pre_research_path = args.pre_research
        if not pre_research_path:
            default_pre = Path.cwd() / "pre_research.json"
            if default_pre.exists():
                pre_research_path = str(default_pre)

        plan = default_plan(
            args.query, args.context, args.template,
            config_overrides=config_overrides or None,
            pre_research_path=pre_research_path,
        )
        validate_plan(plan)
    else:
        parser.error("Provide --query, --brief, or --input")

    plan_json = json.dumps(plan, indent=2, ensure_ascii=False)

    if args.output:
        output_path = Path(args.output)
        atomic_write_json(output_path, plan)
        print(f"Plan written to {args.output}")

        # Log provenance
        try:
            from provenance import log_event
            log_event(output_path.parent, "plan_created",
                      query=plan.get("query", ""), template=plan.get("template", ""),
                      items=len(plan.get("items", [])), tasks=len(plan.get("tasks", [])))
        except ImportError:
            pass
    else:
        print(plan_json)


if __name__ == "__main__":
    main()
