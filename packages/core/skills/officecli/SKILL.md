---
name: officecli
description: "Use when creating, inspecting, proofreading, or modifying .docx, .xlsx, and .pptx documents with officecli for document structure, formatting, layout, or OpenXML editing."
---

# officecli Launcher

Use `officecli` for Office document structure and layout. For text-only Markdown extraction, use `markitdown-converter`; for typed spreadsheet data or formula evaluation, use direct Python libraries.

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

After modifications, run:

```bash
officecli validate <file>
```

Also inspect `view … issues` when available and appropriate. A successful edit command alone is not verification; confirm the requested content/layout and resolve validation errors before delivery.
