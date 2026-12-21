---
name: markitdown-converter
description: "Use when extracting a local PDF, DOCX, PPTX, EPUB, or Outlook MSG document into Markdown for reading. Not for plain-text reads, live web pages, Office structure or formatting edits (officecli), or typed data/formula processing (agents-python-tools)."
---

# MarkItDown Document Extraction

Use Microsoft MarkItDown only to extract local document content as Markdown. It is not a general file reader, web fetcher, Office editor, or dataframe engine.

## Boundary

| Task | Tool |
|---|---|
| Extract readable Markdown from a local `.pdf`, `.docx`, `.pptx`, `.epub`, or `.msg` | MarkItDown |
| Read `.txt`, `.md`, source code, logs, JSON/JSONL, or other text | Native file read tool |
| Read a live URL, HTML page, feed, wiki, video page, or search result | Host web/search tools; browser only when interaction/rendering is required |
| Inspect/edit Office layout, formatting, structure, or OpenXML | `officecli` |
| Preserve spreadsheet cell types, inspect/write formulas, evaluate data, or manipulate CSV/XLSX/XLS programmatically | Direct Python with the appropriate typed-data library |
| Fill forms, create documents, transcribe media, or perform tasks MarkItDown does not support | A purpose-built tool, not MarkItDown by default |

A local HTML file may be converted only when document extraction is specifically needed; otherwise read it natively. Do not pass live URLs to MarkItDown or the bundled helper.

## Deterministic local helper

The helper accepts local files only, preserves conversion errors, writes complete output to a file, and refuses to emit an oversized result to stdout instead of silently truncating it.

```bash
# Small result: bounded stdout (default limit 20,000 characters)
<python> <skill-dir>/scripts/convert_to_markdown.py input.pdf

# Preferred for large or reusable output: write the complete artifact
<python> <skill-dir>/scripts/convert_to_markdown.py input.docx --output artifacts/input.md

# Supply an extension only when the local filename lacks a usable one
<python> <skill-dir>/scripts/convert_to_markdown.py input.bin --extension .pdf --output artifacts/input.md
```

Choose the output artifact path deliberately and do not overwrite the source document. Read the resulting artifact in bounded chunks. If stdout exceeds the limit, rerun with `--output` (or set an explicit, still-bounded `--max-stdout-chars`) rather than piping an unbounded conversion into the conversation.

For programmatic extraction, use `MarkItDown().convert_local(...)` through `<python>` and apply the same local-only and artifact-output boundaries. Keep the original exception and nonzero exit when conversion fails; do not replace a failed conversion with fabricated or empty Markdown.

## External processing approval

Do not configure external processing by default. An external OCR, transcription, or LLM client can upload the document, embedded images, audio, or derived text to a third party. **Obtain explicit user approval before enabling any external OCR/LLM/transcription upload**, identifying the service and data involved. Do not infer consent from available API keys. Never send a document externally merely to improve extraction.

## Environment

Probe first and install only on demand through the base CLI (see `agents-python-tools`):

```bash
node <omagents-core>/hooks/base-venv.js run -- -c "from markitdown import MarkItDown; print('OK')"
node <omagents-core>/hooks/base-venv.js pip -- install markitdown
```

Run the pip command only if the import probe fails. No document-conversion packages other than the core `jinja2` dependency are eagerly installed.
