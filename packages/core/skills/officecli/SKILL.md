---
name: officecli
description: "Use when creating, inspecting, or modifying .docx/.xlsx/.pptx structure, formatting, rows, formulas, headings, TOC, highlights, or OpenXML. Prefer officecli for surgical edits. Not for Markdown extraction (markitdown-converter), explicit Python-library requests, or evaluation the installed CLI cannot perform."
---

# officecli Launcher

Use `officecli` for Office document structure and layout. For text-only Markdown extraction, use `markitdown-converter`. Formula authoring and reference preservation belong to officecli. Explicit Python workflows and evaluation outside the installed CLI's capabilities belong to `agents-python-tools`.

## Probe and schema

Check `officecli --version`. If it is missing, report that and ask how the user wants to install it. Remote installation scripts (`curl … | sh`, `irm … | iex`, or equivalent) require explicit user consent for that exact installation before execution; never run one implicitly. Verify `officecli --version` after an approved installation.

Treat the installed binary—not this document—as the command and property schema authority:

```bash
officecli help --json
officecli help <format> <element> --json
officecli help <format> set <element> --json
```

Query help before using a command, element, property, alias, or value format that is not already confirmed. Do not guess from remembered examples. Do not assume an MCP interface or load a specialized subskill unconditionally; use only capabilities advertised by the installed CLI and relevant to the user's task.

## Working contract

1. **L1 — create/read/inspect.** Use the installed `create`, `view`, `get`, and `query` forms discovered through help. Add `--json` when structured output is supported.
2. **L2 — DOM edits.** Prefer supported `add`, `set`, `move`, `swap`, `remove`, or `batch` operations over raw XML. Quote paths and property values as arguments; do not interpolate untrusted text into a shell command.
3. **L3 — raw XML.** Use `raw`, `raw-set`, or document-part operations only when help confirms that L2 cannot express the required change.

Prefer stable ID paths returned by `get`/`query` (for example `@id=`, `@paraId=`, or `@commentId=`) over positional paths. Positional indices can shift after insertion or deletion; re-read addresses after structural edits instead of assuming old paths remain valid.

Keep a sequence of officecli reads and edits in officecli. Its own reads observe its current state; do not flush after every mutation. Use the installed `save` or `close` operation to **flush before a non-officecli boundary**: an external library, Word/PowerPoint/Excel, a renderer, delivery, or upload will read the file.

## Decision recipes

1. **Target inventory and replacement.** Snapshot the narrowest cell, paragraph, or run scope with `get <file> <path> --json`. Use an explicit run for whole-run text or the narrowest help-confirmed find/replace for substrings or cross-run text. Require the expected match count; zero or unexpected multiple matches are failures, not silent success. Re-read and compare target and non-target run fields. Do not rebuild paragraph or cell `text` for surgical edits.
2. **Color and run formatting.** Select by direct color when present, otherwise resolved `effective.color`; preserve theme metadata, highlight, fill, and non-target runs. Scope font and highlight changes to the intended runs and use script-specific `font.latin`/`font.ea`/`font.cs` and `size.cs` when appropriate.
3. **Tables and structure.** Distinguish DOCX `tr`/`tc` paths from XLSX `row`/A1 paths. Re-read positional addresses after insertion or deletion. Verify content, merges, widths, references, and DOCX row-scoped `cantSplit`.
4. **Formula evidence.** Verify rewritten references and unaffected cells; independently compute the expected result. Treat `computedValue` as officecli evaluator agreement only when present, `cachedValue` as potentially stale, and OpenXML `validate` as an additional structural check rather than calculation proof.
5. **Headings and TOC.** Use help-confirmed style IDs such as `Heading1`. Distinguish complex-field construction, `updateFields` deferred update, Windows+Word `refresh`, and manual Word update. Never claim refreshed page numbers without refresh/readback evidence.
6. **Batch and resident boundaries.** Use the default atomic batch for surgical edits; reject any failed, rolled-back, or unexpected-skipped result and perform a final readback. Save before an external reader and close successfully before an external writer. Set `OFFICECLI_NO_AUTO_RESIDENT=1` before the first officecli command when nonresident operation is intended; never set `OFFICECLI_NO_AUTO_RESIDENT=1` after a resident already exists.

After modifications, run:

```bash
officecli validate <file>
```

Also inspect `view … issues` when available and appropriate. A successful edit command alone is not verification; confirm the requested content/layout and resolve validation errors before delivery.
