#!/usr/bin/env python3
"""Extract a local document as Markdown using Microsoft MarkItDown."""

import argparse
import re
import sys
from pathlib import Path

DEFAULT_MAX_STDOUT_CHARS = 20_000


def convert_file(input_path: str, extension_hint: str | None = None) -> str:
    """Convert one existing local file and return its complete Markdown text."""
    if input_path.startswith(("http://", "https://")):
        raise ValueError("Live URLs are not supported; use the host's web tools")

    input_file = Path(input_path)
    if not input_file.is_file():
        raise FileNotFoundError(f"Local input file not found: {input_path}")
    if extension_hint is not None and not re.fullmatch(r"\.[A-Za-z0-9]+", extension_hint):
        raise ValueError("Extension hint must look like .pdf or .docx")

    from markitdown import MarkItDown

    kwargs = {} if extension_hint is None else {"file_extension": extension_hint}
    result = MarkItDown().convert_local(str(input_file), **kwargs)
    content = result.text_content
    if not isinstance(content, str):
        raise TypeError("MarkItDown returned non-text content")
    return content


def emit_output(
    content: str,
    output: str | None = None,
    max_stdout_chars: int = DEFAULT_MAX_STDOUT_CHARS,
) -> None:
    """Write a complete artifact or bounded stdout; never truncate content."""
    if output:
        destination = Path(output)
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(content, encoding="utf-8")
        return
    if len(content) > max_stdout_chars:
        raise ValueError(
            f"Converted output has {len(content)} characters, above the stdout limit "
            f"of {max_stdout_chars}; use --output to write the complete artifact"
        )
    sys.stdout.write(content)
    if content and not content.endswith("\n"):
        sys.stdout.write("\n")


def nonnegative_int(value: str) -> int:
    parsed = int(value)
    if parsed < 0:
        raise argparse.ArgumentTypeError("must be zero or greater")
    return parsed


def output_targets_input(input_path: str, output_path: str) -> bool:
    """Return whether an output aliases the input, including hard links."""
    source = Path(input_path)
    destination = Path(output_path)
    if source.resolve() == destination.resolve():
        return True
    try:
        return source.samefile(destination)
    except FileNotFoundError:
        # A new output (or a missing input, diagnosed by convert_file) is normal.
        return False


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Convert a local document to Markdown")
    parser.add_argument("input", help="Existing local input file (not a URL)")
    parser.add_argument("-o", "--output", help="Write the complete Markdown artifact")
    parser.add_argument("-x", "--extension", help="Extension hint such as .pdf")
    parser.add_argument(
        "--max-stdout-chars",
        type=nonnegative_int,
        default=DEFAULT_MAX_STDOUT_CHARS,
        help=f"Maximum stdout characters without --output (default: {DEFAULT_MAX_STDOUT_CHARS})",
    )
    args = parser.parse_args(argv)

    if args.output and output_targets_input(args.input, args.output):
        parser.error("--output must not overwrite or alias the input document")

    content = convert_file(args.input, args.extension)
    emit_output(content, args.output, args.max_stdout_chars)
    if args.output:
        print(f"Converted to {args.output}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
