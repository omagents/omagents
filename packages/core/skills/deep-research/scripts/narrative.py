"""Visible-Markdown citation and narrative integrity checks."""
from __future__ import annotations

import re
from typing import Any

_CITATION_ID = re.compile(r"S[1-9][0-9]*$")
_CITATION_TOKEN = re.compile(r"\[(S[^\]\s]*)\]")
_DEFINITION = re.compile(r"^\s*-\s*\[(S[^\]]*)\](.*)$")
_ITEM_HEADING = re.compile(r"(?m)^### ([1-9][0-9]*)\. .+$")
_FIELD_HEADING = re.compile(r"(?m)^#### .+$")


def visible_markdown(report: str) -> str:
    """Remove HTML comments, including an unterminated comment to EOF."""
    return re.sub(r"<!--[\s\S]*?(?:-->|$)", "", report)


def _issue(issues: dict[str, list[dict[str, Any]]], check: str, **row: Any) -> None:
    issues[check].append(row)


def _sections(report: str, pattern: re.Pattern[str], level: int) -> list[dict[str, Any]]:
    matches = list(pattern.finditer(report))
    sections: list[dict[str, Any]] = []
    for index, match in enumerate(matches):
        end = matches[index + 1].start() if index + 1 < len(matches) else len(report)
        if level > 2:
            higher = re.search(rf"(?m)^#{{2,{level - 1}}}\s", report[match.end():end])
            if higher:
                end = match.end() + higher.start()
        sections.append({
            "heading": match.group(0).rstrip(),
            "start": match.start(),
            "content_start": match.end(),
            "end": end,
            "content": report[match.end():end],
        })
    return sections


def _source_definitions(
    visible: str, sources_start: int, sources_end: int, issues: dict[str, list[dict[str, Any]]]
) -> tuple[dict[str, list[str]], set[int], str]:
    definitions: dict[str, list[str]] = {}
    definition_lines: set[int] = set()
    usage_lines: list[str] = []
    offset = 0
    for line in visible.splitlines(keepends=True):
        line_start = offset
        offset += len(line)
        match = _DEFINITION.match(line.rstrip("\r\n"))
        if match is not None:
            definition_lines.add(line_start)
            citation, remainder = match.groups()
            in_sources = sources_start <= line_start < sources_end
            if not in_sources:
                _issue(
                    issues, "final_citations", citation=citation,
                    message="Source definition is outside the Sources section",
                )
            if (
                _CITATION_ID.fullmatch(citation) is None
                or not remainder[:1].isspace()
                or not remainder.strip()
            ):
                _issue(
                    issues, "final_citations", citation=citation,
                    message="Malformed citation definition",
                )
            elif in_sources:
                source = remainder.strip()
                if source.startswith("`") and source.endswith("`") and len(source) >= 2:
                    source = source[1:-1]
                if not source:
                    _issue(
                        issues, "final_citations", citation=citation,
                        message="Malformed empty citation definition",
                    )
                else:
                    definitions.setdefault(citation, []).append(source)
            continue
        usage_lines.append(line)
    return definitions, definition_lines, "".join(usage_lines)


def _manifest_citations(
    manifest: dict[str, Any], issues: dict[str, list[dict[str, Any]]]
) -> tuple[set[str], dict[str, str]]:
    raw_ids = manifest.get("citation_ids", [])
    if not isinstance(raw_ids, list):
        _issue(issues, "final_citations", message="Manifest citation_ids must be an array")
        raw_ids = []
    expected: set[str] = set()
    for citation in raw_ids:
        if not isinstance(citation, str) or _CITATION_ID.fullmatch(citation) is None:
            _issue(issues, "final_citations", message="Invalid manifest citation ID")
        elif citation in expected:
            _issue(issues, "final_citations", citation=citation, message="Duplicate manifest citation ID")
        else:
            expected.add(citation)

    records = manifest.get("citations", [])
    if not isinstance(records, list):
        _issue(issues, "final_citations", message="Manifest citations must be an array")
        records = []
    sources: dict[str, str] = {}
    for record in records:
        if (
            not isinstance(record, dict)
            or not isinstance(record.get("id"), str)
            or _CITATION_ID.fullmatch(record["id"]) is None
            or not isinstance(record.get("source"), str)
            or not record["source"].strip()
        ):
            _issue(issues, "final_citations", message="Invalid manifest citation record")
            continue
        citation = record["id"]
        if citation in sources:
            _issue(issues, "final_citations", citation=citation, message="Duplicate manifest citation ID")
        sources[citation] = record["source"].strip()
    if expected != set(sources):
        _issue(issues, "final_citations", message="Manifest citation IDs and source mappings disagree")
    return expected, sources


def _validate_rendered_items(
    items: list[dict[str, Any]],
    manifest: dict[str, Any],
    issues: dict[str, list[dict[str, Any]]],
) -> None:
    rendered_items = manifest.get("rendered_items", [])
    if not isinstance(rendered_items, list):
        _issue(issues, "final_citations", message="Manifest rendered_items must be an array")
        return
    if len(rendered_items) != len(items):
        _issue(
            issues, "final_citations",
            message="Rendered item set does not exactly match the manifest",
        )
    seen_ids: set[str] = set()
    for position, (expected, actual) in enumerate(zip(rendered_items, items), 1):
        if not isinstance(expected, dict):
            _issue(issues, "final_citations", message="Invalid rendered item record")
            continue
        item_id = expected.get("item_id")
        if (
            not isinstance(item_id, str) or not item_id.strip()
            or type(expected.get("item_index")) is not int
            or not isinstance(expected.get("item_heading"), str)
        ):
            _issue(issues, "final_citations", message="Incomplete rendered item record")
            continue
        if item_id in seen_ids:
            _issue(
                issues, "final_citations", item_id=item_id,
                message="Duplicate rendered item identity",
            )
        seen_ids.add(item_id)
        if (
            expected["item_index"] != position
            or expected["item_heading"].rstrip() != actual["heading"]
            or actual["heading"].startswith(f"### {position}. ") is False
        ):
            _issue(
                issues, "final_citations", item_id=item_id,
                message="Rendered item identity, order, or heading changed",
            )


def _validate_statement_maps(
    visible: str,
    manifest: dict[str, Any],
    expected: set[str],
    issues: dict[str, list[dict[str, Any]]],
) -> None:
    raw_fields = manifest.get("field_citations", [])
    if not isinstance(raw_fields, list):
        _issue(issues, "final_citations", message="Manifest field_citations must be an array")
        raw_fields = []
    raw_statements = manifest.get("statement_citations", [])
    if not isinstance(raw_statements, list):
        _issue(issues, "final_citations", message="Manifest statement_citations must be an array")
        raw_statements = []
    if expected and (not raw_fields or not raw_statements):
        _issue(
            issues, "final_citations",
            message="Evidence-backed report has no complete per-field/statement citation map",
        )

    items = _sections(visible, _ITEM_HEADING, 3)
    _validate_rendered_items(items, manifest, issues)
    item_by_heading: dict[str, list[dict[str, Any]]] = {}
    for item in items:
        item_by_heading.setdefault(item["heading"], []).append(item)

    statements_by_field: dict[tuple[str, str], list[dict[str, Any]]] = {}
    statement_ids: set[str] = set()
    for statement in raw_statements:
        if not isinstance(statement, dict):
            _issue(issues, "final_citations", message="Invalid statement citation record")
            continue
        statement_id = statement.get("statement_id")
        item_id = statement.get("item_id")
        field_id = statement.get("field_id")
        text = statement.get("text")
        citations = statement.get("citation_ids")
        rendered = statement.get("rendered")
        if (
            not isinstance(statement_id, str) or not statement_id.strip()
            or not isinstance(item_id, str) or not item_id.strip()
            or not isinstance(field_id, str) or not field_id.strip()
            or not isinstance(text, str) or not text.strip()
            or not isinstance(citations, list)
            or any(not isinstance(value, str) or _CITATION_ID.fullmatch(value) is None for value in citations)
            or not isinstance(rendered, str)
            or type(statement.get("statement_index")) is not int
            or statement["statement_index"] < 1
        ):
            _issue(issues, "final_citations", message="Incomplete statement citation record")
            continue
        if statement_id in statement_ids:
            _issue(
                issues, "final_citations", statement_id=statement_id,
                message="Duplicate stable statement identity",
            )
        statement_ids.add(statement_id)
        expected_rendered = text + "".join(f" [{value}]" for value in citations)
        if rendered != expected_rendered:
            _issue(
                issues, "final_citations", statement_id=statement_id,
                message="Statement rendering does not match its exact citation set",
            )
        statements_by_field.setdefault((item_id, field_id), []).append(statement)

    seen_fields: set[tuple[str, str]] = set()
    checked_item_field_sets: set[str] = set()
    for field in raw_fields:
        if not isinstance(field, dict):
            _issue(issues, "final_citations", message="Invalid per-field citation record")
            continue
        item_id = field.get("item_id")
        field_id = field.get("field_id")
        item_heading = field.get("item_heading")
        field_heading = field.get("field_heading")
        citations = field.get("citation_ids")
        item_index = field.get("item_index")
        field_index = field.get("field_index")
        if (
            not isinstance(item_id, str) or not item_id.strip()
            or not isinstance(field_id, str) or not field_id.strip()
            or not isinstance(item_heading, str)
            or not isinstance(field_heading, str)
            or not isinstance(citations, list)
            or any(not isinstance(value, str) or _CITATION_ID.fullmatch(value) is None for value in citations)
            or type(item_index) is not int or item_index < 1
            or type(field_index) is not int or field_index < 1
        ):
            _issue(issues, "final_citations", message="Incomplete per-field citation record")
            continue
        identity = (item_id, field_id)
        if identity in seen_fields:
            _issue(
                issues, "final_citations", item_id=item_id, field_id=field_id,
                message="Duplicate item/field citation identity",
            )
        seen_fields.add(identity)
        if len(set(citations)) != len(citations):
            _issue(
                issues, "final_citations", item_id=item_id, field_id=field_id,
                message="Duplicate per-field citation ID",
            )

        candidates = item_by_heading.get(item_heading.rstrip(), [])
        if len(candidates) != 1:
            _issue(
                issues, "final_citations", item_id=item_id, item_heading=item_heading,
                message="Evidence item heading is missing or ambiguous",
            )
            continue
        item = candidates[0]
        item_number = re.match(r"^### ([1-9][0-9]*)\.", item["heading"])
        if item_number is None or int(item_number.group(1)) != item_index:
            _issue(
                issues, "final_citations", item_id=item_id,
                message="Item position does not match its stable manifest identity",
            )
        fields = _sections(item["content"], _FIELD_HEADING, 4)
        if item_id not in checked_item_field_sets:
            checked_item_field_sets.add(item_id)
            expected_fields = [
                row for row in raw_fields
                if isinstance(row, dict) and row.get("item_id") == item_id
            ]
            expected_fields.sort(key=lambda row: row.get("field_index", 0) if type(row.get("field_index")) is int else 0)
            if len(expected_fields) != len(fields):
                _issue(
                    issues, "final_citations", item_id=item_id,
                    message="Rendered field set does not exactly match the manifest",
                )
            for actual_position, (expected_field, actual_field) in enumerate(zip(expected_fields, fields), 1):
                if (
                    not isinstance(expected_field.get("field_heading"), str)
                    or expected_field["field_heading"].rstrip() != actual_field["heading"]
                    or expected_field.get("field_index") != actual_position
                ):
                    _issue(
                        issues, "final_citations", item_id=item_id,
                        field_id=expected_field.get("field_id"),
                        message="Rendered field identity, order, or heading changed",
                    )
        if field_index > len(fields):
            _issue(
                issues, "final_citations", item_id=item_id, field_id=field_id,
                field_heading=field_heading,
                message="Evidence field position is missing within its item",
            )
            continue
        matching = fields[field_index - 1]
        if matching["heading"] != field_heading.rstrip():
            _issue(
                issues, "final_citations", item_id=item_id, field_id=field_id,
                field_heading=field_heading,
                message="Field heading does not match its stable manifest identity",
            )
            continue
        segment = matching["content"]
        actual_citations = {
            value for value in _CITATION_TOKEN.findall(segment)
            if _CITATION_ID.fullmatch(value) is not None
        }
        if actual_citations != set(citations):
            _issue(
                issues, "final_citations", item_id=item_id, field_id=field_id,
                expected_citation_ids=sorted(set(citations)),
                actual_citation_ids=sorted(actual_citations),
                message="Field citation set does not exactly match its evidence",
            )

        statements = sorted(
            statements_by_field.get(identity, []), key=lambda row: row["statement_index"]
        )
        if citations and not statements:
            _issue(
                issues, "final_citations", item_id=item_id, field_id=field_id,
                message="Evidence field has no statement-level citation map",
            )
        if [row["statement_index"] for row in statements] != list(range(1, len(statements) + 1)):
            _issue(
                issues, "final_citations", item_id=item_id, field_id=field_id,
                message="Statement positions are not contiguous and stable",
            )
        statement_citations: set[str] = set()
        remainder = segment
        positions: list[int] = []
        for statement in statements:
            rendered = statement["rendered"]
            if segment.count(rendered) != 1:
                _issue(
                    issues, "final_citations", statement_id=statement["statement_id"],
                    item_id=item_id, field_id=field_id,
                    message="Statement text/citation pair is missing, changed, or relocated",
                )
            positions.append(segment.find(rendered))
            remainder = remainder.replace(rendered, "", 1)
            statement_citations.update(statement["citation_ids"])
        if any(current >= following for current, following in zip(positions, positions[1:])):
            _issue(
                issues, "final_citations", item_id=item_id, field_id=field_id,
                message="Statement order does not match stable statement identities",
            )
        if statement_citations != set(citations):
            _issue(
                issues, "final_citations", item_id=item_id, field_id=field_id,
                message="Statement and field citation sets disagree",
            )
        leftovers = _CITATION_TOKEN.findall(remainder)
        if leftovers:
            _issue(
                issues, "final_citations", item_id=item_id, field_id=field_id,
                citation_ids=leftovers,
                message="A field citation is not bound to a registered statement",
            )

    mapped_field_citations = {
        citation
        for row in raw_fields if isinstance(row, dict) and isinstance(row.get("citation_ids"), list)
        for citation in row["citation_ids"] if isinstance(citation, str)
    }
    mapped_statement_citations = {
        citation
        for row in raw_statements if isinstance(row, dict) and isinstance(row.get("citation_ids"), list)
        for citation in row["citation_ids"] if isinstance(citation, str)
    }
    if mapped_field_citations != expected or mapped_statement_citations != expected:
        _issue(
            issues, "final_citations",
            message="Per-field and statement citation maps do not cover exactly the registered IDs",
        )

    mapped_fields = {
        (row["item_id"], row["field_id"])
        for row in raw_statements
        if isinstance(row, dict)
        and isinstance(row.get("item_id"), str)
        and isinstance(row.get("field_id"), str)
    }
    for identity in sorted(mapped_fields - seen_fields):
        _issue(
            issues, "final_citations", item_id=identity[0], field_id=identity[1],
            message="Statement citations have no matching field citation record",
        )


def validate_visible_narrative(
    report: str, manifest: dict[str, Any], checkpoint: dict[str, Any]
) -> tuple[dict[str, list[dict[str, Any]]], int]:
    """Return deterministic visible-Markdown issues and used citation count."""
    issues: dict[str, list[dict[str, Any]]] = {
        "final_citations": [],
        "required_sections": [],
        "chart_blocks": [],
        "checkpoint": [],
    }
    visible = visible_markdown(report)
    run_id = manifest.get("run_id")
    if not isinstance(run_id, str) or not run_id.strip():
        _issue(issues, "checkpoint", message="Report manifest requires run_id")
    if not isinstance(checkpoint, dict) or checkpoint.get("run_id") != run_id:
        _issue(issues, "checkpoint", message="Checkpoint run_id does not match report manifest")

    required_sections = manifest.get("required_sections", [])
    if not isinstance(required_sections, list) or not required_sections:
        _issue(issues, "required_sections", message="Manifest has no required sections")
        required_sections = []
    for section in required_sections:
        if not isinstance(section, str) or not section.strip() or section not in visible:
            _issue(issues, "required_sections", section=section, message="Required visible section missing")

    chart_blocks = manifest.get("chart_blocks", [])
    if not isinstance(chart_blocks, list) or not chart_blocks:
        _issue(issues, "chart_blocks", message="Manifest has no generated chart blocks")
        chart_blocks = []
    for index, block in enumerate(chart_blocks):
        if not isinstance(block, str) or not block.strip() or block not in visible:
            _issue(
                issues, "chart_blocks", chart_index=index,
                message="Generated chart block missing or changed",
            )

    expected, expected_sources = _manifest_citations(manifest, issues)
    source_headings = list(re.finditer(r"(?m)^## Sources\s*$", visible))
    if len(source_headings) != 1:
        _issue(issues, "final_citations", message="Exactly one visible Sources section is required")
    if source_headings:
        sources_start = source_headings[0].start()
        next_section = re.search(r"(?m)^##\s", visible[source_headings[0].end():])
        sources_end = (
            source_headings[0].end() + next_section.start()
            if next_section else len(visible)
        )
    else:
        sources_start = sources_end = -1
    definitions, _, usage_markdown = _source_definitions(
        visible, sources_start, sources_end, issues
    )
    defined = set(definitions)
    inline: set[str] = set()
    for citation in _CITATION_TOKEN.findall(usage_markdown):
        if _CITATION_ID.fullmatch(citation) is None or citation not in expected:
            _issue(
                issues, "final_citations", citation=citation,
                message="Citation is malformed or not registered by the evidence manifest",
            )
        else:
            inline.add(citation)
    if expected and not inline:
        _issue(issues, "final_citations", message="Evidence-backed report has no visible inline citations")
    for citation in sorted(inline - defined):
        _issue(issues, "final_citations", citation=citation, message="Inline citation has no Sources definition")
    for citation in sorted(expected - defined):
        _issue(issues, "final_citations", citation=citation, message="Evidence citation missing from Sources")
    for citation in sorted(expected - inline):
        _issue(issues, "final_citations", citation=citation, message="Evidence citation is not used in visible Markdown")
    for citation in sorted(defined - expected):
        _issue(issues, "final_citations", citation=citation, message="Source definition is not registered by the evidence manifest")
    for citation, source in sorted(expected_sources.items()):
        actual_sources = definitions.get(citation, [])
        if source not in actual_sources:
            _issue(
                issues, "final_citations", citation=citation,
                message=f"Source definition does not match manifest source: {source}",
            )
        if len(actual_sources) > 1:
            _issue(issues, "final_citations", citation=citation, message="Source is defined more than once")

    _validate_statement_maps(visible, manifest, expected, issues)
    return issues, len(inline)
