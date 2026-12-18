#!/usr/bin/env python3
"""Synthesize a deep-research plan and findings into a Markdown report.

Uses Jinja2 templates stored in templates/<template>.md.tmpl.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import uuid
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from evidence import (
    evidence_fingerprint,
    load_findings,
    require_fresh_evidence_audit,
)
from layout import ResearchLayout
from leases import (
    _atomic_write as atomic_write_json,
    _atomic_write_bytes,
    _restore_file,
    reconcile_completion_state,
    require_no_active_leases,
)
from plan import validate_plan_identities
from validate import _source_reference, _usable_value

try:
    from jinja2 import Environment, FileSystemLoader, select_autoescape
except ImportError as exc:
    print(f"Error: jinja2 is required. Install it first: {exc}", file=sys.stderr)
    sys.exit(1)

try:
    from svg_charts import (
        coverage_heatmap,
        source_donut,
        research_timeline,
        comparison_radar,
        confidence_bars,
    )
except ImportError:
    coverage_heatmap = None
    source_donut = None
    research_timeline = None
    comparison_radar = None
    confidence_bars = None

try:
    from provenance import load_events, log_event
except ImportError:
    load_events = None
    log_event = None


SKILL_DIR = Path(__file__).resolve().parent.parent
TEMPLATES_DIR = SKILL_DIR / "templates"


def load_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def load_gap_report(workspace: Path) -> dict[str, Any] | None:
    layout = ResearchLayout.resolve(workspace)
    candidates = [layout.gap_path]
    if layout.legacy:
        candidates.append(layout.storage_dir / "gap_report.json")
    for gap_path in candidates:
        if gap_path.exists():
            try:
                return load_json(gap_path)
            except json.JSONDecodeError:
                pass
    return None


def build_citation_index(
    findings: list[dict[str, Any]],
    plan: dict[str, Any] | None = None,
) -> tuple[list[dict[str, str]], dict[tuple[str, int], str]]:
    """Assign stable IDs only to evidence that can actually be rendered."""
    entries: list[dict[str, str]] = []
    by_source: dict[str, str] = {}
    by_entry: dict[tuple[str, int], str] = {}
    field_ids = {
        field.get("id") for field in (plan or {}).get("fields", [])
        if isinstance(field, dict)
    }
    item_ids = {
        item.get("id") for item in (plan or {}).get("items", [])
        if isinstance(item, dict)
    }
    for finding in findings:
        task_id = str(finding.get("task_id", "unknown"))
        source_type = str(finding.get("type", "web"))
        for index, entry in enumerate(finding.get("findings", [])):
            if not isinstance(entry, dict) or entry.get("uncertain") is True:
                continue
            if plan is not None:
                if finding.get("item_id") not in item_ids:
                    continue
                field_data = entry.get("field_data", {})
                if not isinstance(field_data, dict) or not any(
                    field_id in field_ids and _usable_value(value)
                    for field_id, value in field_data.items()
                ):
                    continue
            source = _source_reference(entry, source_type)
            if not source:
                continue
            citation_id = by_source.get(source)
            if citation_id is None:
                citation_id = f"S{len(entries) + 1}"
                by_source[source] = citation_id
                entries.append({"id": citation_id, "source": source, "type": source_type})
            by_entry[(task_id, index)] = citation_id
    return entries, by_entry


def collect_sources(findings: list[dict[str, Any]]) -> dict[str, list[str]]:
    """Retain the legacy source-list helper for standalone consumers."""
    citations, _ = build_citation_index(findings)
    return {
        source_type: [entry["source"] for entry in citations if entry["type"] == source_type]
        for source_type in ("web", "github", "codebase")
    }


def build_item_field_data(
    plan: dict[str, Any],
    findings: list[dict[str, Any]],
    citation_entries: dict[tuple[str, int], str] | None = None,
) -> dict[str, dict[str, Any]]:
    """Build data[item_id][field_id] from raw findings."""
    field_ids = {f["id"] for f in plan.get("fields", [])}
    data: dict[str, dict[str, Any]] = {}

    for finding in findings:
        item_id = finding.get("item_id")
        if not item_id:
            continue
        if item_id not in data:
            data[item_id] = {}

        for entry_index, entry in enumerate(finding.get("findings", [])):
            if entry.get("uncertain") is True:
                continue
            field_data = entry.get("field_data", {})
            if not isinstance(field_data, dict):
                continue

            relevance = entry.get("relevance", "medium")
            source = _source_reference(entry, finding.get("type")) or "unknown"

            for fid, value in field_data.items():
                if fid not in field_ids or not _usable_value(value):
                    continue

                cell = data[item_id].setdefault(
                    fid,
                    {
                        "values": [],
                        "statements": [],
                        "sources": [],
                        "relevance_scores": [],
                        "conflicts": [],
                    },
                )
                cell["values"].append(value)
                citation_id = (citation_entries or {}).get(
                    (str(finding.get("task_id", "unknown")), entry_index)
                )
                cell["statements"].append({
                    "value": value,
                    "source": source,
                    "citation_id": citation_id,
                })
                if source not in cell["sources"]:
                    cell["sources"].append(source)
                cell["relevance_scores"].append(relevance)

    return data


def assess_confidence(
    sources: list[str],
    relevance_scores: list[str],
    config: dict[str, Any] | None = None,
) -> str:
    """Compute a mechanical evidence-strength label, not semantic independence.

    Source counts use distinct references only. Relevance labels come from the
    evidence writer. No conflict, agreement, or source independence is inferred;
    the legacy ``cross_source_bonus`` weight is only a multi-source count bonus.
    """
    cfg = config or {}
    weights = cfg.get("confidence_weights", {})

    order = {"high": 3, "medium": 2, "low": 1}
    score_sum = sum(order.get(s, 2) for s in relevance_scores)
    avg = score_sum / len(relevance_scores) if relevance_scores else 2
    source_count = len(sources)

    # Base score from source count and relevance
    base_score = 0
    if source_count >= weights.get("source_count_high", 2):
        base_score += weights.get("source_count_high", 2)
    elif source_count >= 1:
        base_score += weights.get("source_count_medium", 1)

    # Relevance contribution
    if avg >= order["high"]:
        base_score += weights.get("relevance_high", 3)
    elif avg >= order["medium"]:
        base_score += weights.get("relevance_medium", 2)
    else:
        base_score += weights.get("relevance_low", 1)

    # Cross-source agreement bonus: multiple sources with high relevance
    cross_source_bonus = 0
    if source_count >= 2 and avg >= order["high"]:
        cross_source_bonus = weights.get("cross_source_bonus", 1)
        base_score += cross_source_bonus

    # Determine confidence level
    high_threshold = weights.get("source_count_high", 2) + weights.get("relevance_high", 3) + cross_source_bonus
    medium_threshold = weights.get("source_count_medium", 1) + weights.get("relevance_medium", 2)

    if source_count >= 2 and base_score >= high_threshold:
        return "high"
    if source_count >= 1 and base_score >= medium_threshold:
        return "medium"
    return "low"


def build_enriched_items(
    plan: dict[str, Any],
    findings: list[dict[str, Any]],
    citation_entries: dict[tuple[str, int], str] | None = None,
) -> list[dict[str, Any]]:
    """Build items while preserving every statement's source identity."""
    raw = build_item_field_data(plan, findings, citation_entries)
    fields = {f["id"]: f for f in plan.get("fields", [])}
    config = plan.get("config", {})

    enriched: list[dict[str, Any]] = []
    for item in plan.get("items", []):
        item_id = item["id"]
        item_data = raw.get(item_id, {})

        enriched_fields: dict[str, Any] = {}
        for fid, field in fields.items():
            cell = item_data.get(fid, {"values": [], "statements": [], "sources": [], "relevance_scores": [], "conflicts": []})
            values = cell.get("values", [])
            sources = cell.get("sources", [])
            relevance_scores = cell.get("relevance_scores", [])

            statements: list[str] = []
            statement_records: list[dict[str, Any]] = []
            citation_ids: list[str] = []
            seen: set[tuple[str, str]] = set()
            for statement in cell.get("statements", []):
                text = str(statement["value"]).strip()
                citation_id = statement.get("citation_id")
                key = (text, citation_id or statement.get("source", ""))
                if not text or key in seen:
                    continue
                seen.add(key)
                rendered = f"{text} [{citation_id}]" if citation_id else text
                statements.append(rendered)
                statement_records.append({
                    "text": text,
                    "rendered": rendered,
                    "citation_ids": [citation_id] if citation_id else [],
                })
                if citation_id and citation_id not in citation_ids:
                    citation_ids.append(citation_id)
            value = "\n\n".join(statements) if statements else "_No source-backed data; see gaps/outcomes._"

            # Short value for comparison table (word-aware truncation, single line)
            short_value = str(value).replace("\n", " ").replace("\r", "")
            max_len = config.get("comparison_table_cell_limit", 150)
            if len(short_value) > max_len:
                # Try to cut at a word boundary
                cut = short_value[:max_len]
                last_space = cut.rfind(" ")
                if last_space > max_len * 0.7:
                    short_value = cut[:last_space] + "..."
                else:
                    short_value = cut + "..."
            short_value = short_value.replace("|", "\\|")

            enriched_fields[fid] = {
                "name": field["name"],
                "value": value,
                "short_value": short_value,
                "confidence": assess_confidence(sources, relevance_scores, config),
                "sources": sources,
                "citation_ids": citation_ids,
                "statement_records": statement_records,
                "conflicts": [],
                "covered": len(values) > 0,
            }

        enriched.append(
            {
                "id": item_id,
                "name": item.get("name", item_id),
                "type": item.get("type", "concept"),
                "description": item.get("description", ""),
                "fields": enriched_fields,
            }
        )

    return enriched


def calculate_coverage(plan: dict[str, Any], enriched_items: list[dict[str, Any]]) -> float:
    total = 0
    covered = 0
    for item in enriched_items:
        for field_data in item["fields"].values():
            total += 1
            if field_data["covered"]:
                covered += 1
    return covered / total if total > 0 else 1.0


def build_sources_context(citations: list[dict[str, str]]) -> dict[str, Any]:
    """Group stable citation records for report source definitions."""
    return {
        source_type: [entry for entry in citations if entry["type"] == source_type]
        for source_type in ("web", "github", "codebase")
    }


def generate_cross_cutting_insights(findings: list[dict[str, Any]]) -> dict[str, Any]:
    """Generate simple cross-cutting insights from findings."""
    relevance_counts: Counter[str] = Counter()
    source_type_counts: Counter[str] = Counter()
    all_summaries: list[str] = []

    for finding in findings:
        ftype = finding.get("type", "web")
        source_type_counts[ftype] += 1
        for item in finding.get("findings", []):
            relevance = item.get("relevance", "medium")
            if relevance:
                relevance_counts[relevance] += 1
            summary = item.get("summary", "")
            if summary:
                all_summaries.append(summary)

    keywords = []
    if all_summaries:
        words: Counter[str] = Counter()
        for summary in all_summaries:
            # Unicode-aware tokenization: matches CJK characters and Latin words
            for word in re.findall(r"[\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]+|[a-zA-Z]{4,}", summary):
                words[word.lower()] += 1
        keywords = [word for word, _ in words.most_common(10)]

    return {
        "source_distribution": dict(source_type_counts),
        "relevance_distribution": dict(relevance_counts),
        "keywords": keywords,
    }


def _render_report(
    plan: dict[str, Any],
    findings: list[dict[str, Any]],
    output_path: Path,
    evidence_audit_fingerprint: dict[str, Any],
    manifest_path: Path,
) -> str:
    """Render report and manifest into caller-selected staging paths."""
    template_name = plan.get("template", "survey")
    template_path = TEMPLATES_DIR / f"{template_name}.md.tmpl"
    if not template_path.exists():
        template_path = TEMPLATES_DIR / "survey.md.tmpl"

    layout = ResearchLayout.resolve(output_path.parent)
    if evidence_audit_fingerprint is None:
        if layout.legacy:
            evidence_audit_fingerprint = evidence_fingerprint(
                layout.plan_path, layout.findings_dir, run_id=layout.run_id
            )
        else:
            evidence_audit_fingerprint = require_fresh_evidence_audit(
                layout.audit_path, layout.plan_path, layout.findings_dir,
                run_id=layout.run_id,
            )
    citations, citation_entries = build_citation_index(findings, plan)
    enriched_items = build_enriched_items(plan, findings, citation_entries)
    coverage = calculate_coverage(plan, enriched_items)
    insights = generate_cross_cutting_insights(findings)
    gaps_report = load_gap_report(output_path.parent)

    # Build coverage matrix for heatmap
    coverage_matrix: dict[str, dict[str, dict[str, Any]]] = {}
    for item in enriched_items:
        coverage_matrix[item["id"]] = {}
        for fid, fdata in item["fields"].items():
            coverage_matrix[item["id"]][fid] = {
                "covered": fdata["covered"],
                "sources": len(fdata.get("sources", [])),
                "confidence": fdata.get("confidence", "none"),
            }

    # Confidence counts for bar chart
    confidence_counts: dict[str, int] = {"high": 0, "medium": 0, "low": 0, "none": 0}
    for item in enriched_items:
        for fdata in item["fields"].values():
            conf = fdata.get("confidence", "none")
            confidence_counts[conf] = confidence_counts.get(conf, 0) + 1

    # Generate SVG charts (if available)
    svg_charts: dict[str, str] = {}
    if coverage_heatmap:
        svg_charts["coverage_heatmap"] = coverage_heatmap(
            plan.get("items", []), plan.get("fields", []), coverage_matrix
        )
    if source_donut:
        svg_charts["source_donut"] = source_donut(
            *(sum(entry["type"] == source_type for entry in citations) for source_type in ("web", "github", "codebase"))
        )
    if confidence_bars:
        svg_charts["confidence_bars"] = confidence_bars(confidence_counts)
    if comparison_radar and template_name == "comparison" and len(enriched_items) >= 2:
        svg_charts["comparison_radar"] = comparison_radar(
            plan.get("items", []), plan.get("fields", []), enriched_items
        )
    if research_timeline and load_events:
        events = load_events(output_path.parent)
        if events:
            svg_charts["timeline"] = research_timeline(events)

    # Load audit report if it exists (try canonical path first, then legacy root)
    audit_report: dict[str, Any] | None = None
    audit_candidates = [layout.audit_path]
    if layout.legacy:
        audit_candidates.append(layout.storage_dir / "audit_report.json")
    for audit_path in audit_candidates:
        if audit_path.exists():
            try:
                audit_report = load_json(audit_path)
            except json.JSONDecodeError:
                pass
            break

    env = Environment(
        loader=FileSystemLoader(str(TEMPLATES_DIR)),
        autoescape=select_autoescape(disabled_extensions=("tmpl", "md")),
    )
    env.filters["percent"] = lambda x: f"{x * 100:.0f}%"
    env.filters["slug"] = lambda x: re.sub(r"[^\w]", "-", str(x)).lower()

    tmpl = env.get_template(template_path.name)

    context = {
        "plan": plan,
        "items": enriched_items,
        "fields": plan.get("fields", []),
        "coverage": coverage,
        "sources": build_sources_context(citations),
        "citations": citations,
        "insights": insights,
        "gaps": gaps_report.get("gaps", []) if gaps_report else [],
        "total_findings": sum(len(f.get("findings", [])) for f in findings),
        "svg": svg_charts,
        "audit": audit_report,
        "semantic_review": (
            audit_report.get("semantic_review", {}).get("content")
            if audit_report else None
        ),
        "report_date": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "report_date_human": datetime.now(timezone.utc).strftime("%B %Y"),
    }

    report = tmpl.render(context)

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(report, encoding="utf-8")
    detailed_heading = (
        "## Architecture and Implementation"
        if template_name == "technical" else "## Detailed Findings"
    )
    rendered_items = []
    field_citations = []
    statement_citations = []
    for item_index, item in enumerate(enriched_items, 1):
        rendered_items.append({
            "item_id": item["id"],
            "item_index": item_index,
            "item_heading": f"### {item_index}. {item['name']}",
        })
        for field_index, field in enumerate(plan.get("fields", []), 1):
            field_data = item["fields"][field["id"]]
            field_citations.append({
                "item_id": item["id"],
                "field_id": field["id"],
                "item_index": item_index,
                "field_index": field_index,
                "item_heading": f"### {item_index}. {item['name']}",
                "field_heading": f"#### {field['name']}",
                "citation_ids": list(field_data["citation_ids"]),
            })
            for statement_index, statement in enumerate(field_data["statement_records"], 1):
                statement_citations.append({
                    "statement_id": f"{item['id']}/{field['id']}/{statement_index}",
                    "statement_index": statement_index,
                    "item_id": item["id"],
                    "field_id": field["id"],
                    "text": statement["text"],
                    "rendered": statement["rendered"],
                    "citation_ids": list(statement["citation_ids"]),
                })
    manifest = {
        "version": 2,
        "run_id": layout.run_id,
        "project_root": str(layout.project_root),
        "evidence_fingerprint": evidence_audit_fingerprint,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "required_sections": [
            "## Executive Summary",
            detailed_heading,
            "## Cross-Cutting Insights",
            "## Open Questions / Gaps",
            "## Sources",
        ],
        "chart_blocks": [block for block in svg_charts.values() if block],
        "citation_ids": [entry["id"] for entry in citations],
        "citations": citations,
        "rendered_items": rendered_items,
        "field_citations": field_citations,
        "statement_citations": statement_citations,
        "evidence_count": len(statement_citations),
    }
    atomic_write_json(manifest_path, manifest)
    return report


def _staging_path(path: Path) -> Path:
    return path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")


def _discard_staging(*paths: Path) -> None:
    for path in paths:
        try:
            path.unlink()
        except FileNotFoundError:
            pass


def _commit_output_pair(
    output_path: Path,
    manifest_path: Path,
    staged_report: Path,
    staged_manifest: Path,
) -> None:
    original_report = output_path.read_bytes() if output_path.exists() else None
    original_manifest = manifest_path.read_bytes() if manifest_path.exists() else None
    try:
        _atomic_write_bytes(output_path, staged_report.read_bytes())
        _atomic_write_bytes(manifest_path, staged_manifest.read_bytes())
    except Exception:
        try:
            _restore_file(output_path, original_report)
            _restore_file(manifest_path, original_manifest)
        except Exception as rollback_error:
            raise ValueError(f"Report commit failed and rollback failed: {rollback_error}") from rollback_error
        raise


def generate_report(
    plan: dict[str, Any],
    findings: list[dict[str, Any]],
    output_path: Path,
    evidence_audit_fingerprint: dict[str, Any] | None = None,
    manifest_path: Path | None = None,
    log_provenance: bool = True,
) -> str:
    """Generate and transactionally promote a report with its exact manifest."""
    layout = ResearchLayout.resolve(output_path.parent)
    if evidence_audit_fingerprint is None:
        if layout.legacy:
            evidence_audit_fingerprint = evidence_fingerprint(
                layout.plan_path, layout.findings_dir, run_id=layout.run_id
            )
        else:
            evidence_audit_fingerprint = require_fresh_evidence_audit(
                layout.audit_path, layout.plan_path, layout.findings_dir,
                run_id=layout.run_id,
            )
    actual_manifest_path = manifest_path or layout.report_manifest_path
    staged_report = _staging_path(output_path)
    staged_manifest = _staging_path(actual_manifest_path)
    try:
        report = _render_report(
            plan, findings, staged_report, evidence_audit_fingerprint, staged_manifest
        )
        if not layout.legacy:
            require_fresh_evidence_audit(
                layout.audit_path, layout.plan_path, layout.findings_dir,
                run_id=layout.run_id,
            )
        _commit_output_pair(
            output_path, actual_manifest_path, staged_report, staged_manifest
        )
    finally:
        _discard_staging(staged_report, staged_manifest)
    if log_event and log_provenance:
        log_event(
            output_path.parent, "report_generated",
            output=str(output_path.name), template=plan.get("template", "survey"),
        )
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description="Synthesize deep-research findings into a Markdown report.")
    parser.add_argument("--plan", "-p", required=True, help="Path to plan.json")
    parser.add_argument("--findings-dir", "-f", required=True, help="Directory containing findings JSON files")
    parser.add_argument("--output", "-o", required=True, help="Output Markdown report path")
    args = parser.parse_args()

    plan_path = Path(args.plan)
    findings_dir = Path(args.findings_dir)
    output_path = Path(args.output)

    if not plan_path.exists():
        print(f"Error: plan not found: {plan_path}", file=sys.stderr)
        sys.exit(1)

    plan = load_json(plan_path)
    if not isinstance(plan, dict) or plan.get("version") != 2:
        print("Error: plan.json must be v2 schema", file=sys.stderr)
        sys.exit(1)
    validate_plan_identities(plan)
    layout = ResearchLayout.resolve(output_path.parent)
    reconcile_completion_state(layout)
    require_no_active_leases(layout)
    fingerprint = require_fresh_evidence_audit(
        layout.audit_path, plan_path, findings_dir, run_id=layout.run_id
    )

    findings = load_findings(findings_dir)

    if not findings:
        print(f"Warning: no findings found in {findings_dir}", file=sys.stderr)

    staged_report = _staging_path(output_path)
    staged_manifest = _staging_path(layout.report_manifest_path)
    try:
        generate_report(
            plan, findings, staged_report, fingerprint,
            manifest_path=staged_manifest, log_provenance=False,
        )
        require_fresh_evidence_audit(
            layout.audit_path, plan_path, findings_dir, run_id=layout.run_id
        )
        _commit_output_pair(
            output_path, layout.report_manifest_path, staged_report, staged_manifest
        )
    finally:
        _discard_staging(staged_report, staged_manifest)
    if log_event:
        log_event(
            output_path.parent, "report_generated",
            output=str(output_path.name), template=plan.get("template", "survey"),
        )
    print(f"Report written to {output_path}")


if __name__ == "__main__":
    main()
