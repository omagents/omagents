#!/usr/bin/env python3
"""Extract browser-rendered web content with deterministic waits and output."""

import argparse
import asyncio
import sys
from pathlib import Path
from urllib.parse import urlparse

DEFAULT_TIMEOUT_MS = 30_000
DEFAULT_MAX_STDOUT_CHARS = 20_000


async def fetch_page(
    url: str,
    fmt: str = "text",
    screenshot: str | None = None,
    selector: str | None = None,
    wait_for: str | None = None,
    timeout: int = DEFAULT_TIMEOUT_MS,
) -> str:
    """Fetch one page without letting either cleanup stage hide the first error."""
    from playwright.async_api import async_playwright

    async def extract(browser) -> str:
        page = await browser.new_page()
        await page.goto(url, wait_until="domcontentloaded", timeout=timeout)

        if wait_for:
            await page.wait_for_selector(wait_for, state="attached", timeout=timeout)

        if screenshot:
            screenshot_path = Path(screenshot)
            screenshot_path.parent.mkdir(parents=True, exist_ok=True)
            await page.screenshot(path=str(screenshot_path), full_page=True)

        if selector:
            element = await page.wait_for_selector(selector, state="attached", timeout=timeout)
            if fmt == "text":
                return await element.inner_text()
            html = await element.inner_html()
        elif fmt == "html":
            html = await page.content()
        elif fmt == "text":
            body = await page.wait_for_selector("body", state="attached", timeout=timeout)
            return await body.inner_text()
        else:
            html = await page.content()

        if fmt == "html":
            return html
        if fmt == "markdown":
            from markdownify import markdownify

            return markdownify(html)
        raise ValueError(f"Unsupported output format: {fmt}")

    manager = async_playwright()
    entered = False
    browser = None
    result = None
    primary_error = None
    primary_traceback = None

    def record_cleanup_failure(label, cleanup_error):
        nonlocal primary_error, primary_traceback
        if primary_error is None:
            primary_error = cleanup_error
            primary_traceback = cleanup_error.__traceback__
        else:
            primary_error.add_note(f"{label} also failed: {cleanup_error}")

    try:
        playwright = await manager.__aenter__()
        entered = True
        browser = await playwright.chromium.launch(headless=True)
        result = await extract(browser)
    except BaseException as error:
        primary_error = error
        primary_traceback = error.__traceback__
    finally:
        if browser is not None:
            try:
                await browser.close()
            except BaseException as cleanup_error:
                record_cleanup_failure("Chromium cleanup", cleanup_error)
        if entered:
            try:
                await manager.__aexit__(
                    type(primary_error) if primary_error is not None else None,
                    primary_error,
                    primary_traceback,
                )
            except BaseException as cleanup_error:
                record_cleanup_failure("Playwright manager cleanup", cleanup_error)

    if primary_error is not None:
        raise primary_error.with_traceback(primary_traceback)
    return result


def emit_output(
    content: str,
    output: str | None = None,
    max_stdout_chars: int = DEFAULT_MAX_STDOUT_CHARS,
) -> None:
    """Write a complete artifact or bounded stdout without silent truncation."""
    if output:
        destination = Path(output)
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(content, encoding="utf-8")
        return
    if len(content) > max_stdout_chars:
        raise ValueError(
            f"Extracted output has {len(content)} characters, above the stdout limit "
            f"of {max_stdout_chars}; use --output to write the complete artifact"
        )
    sys.stdout.write(content)
    if content and not content.endswith("\n"):
        sys.stdout.write("\n")


def positive_int(value: str) -> int:
    parsed = int(value)
    if parsed <= 0:
        raise argparse.ArgumentTypeError("must be greater than zero")
    return parsed


def nonnegative_int(value: str) -> int:
    parsed = int(value)
    if parsed < 0:
        raise argparse.ArgumentTypeError("must be zero or greater")
    return parsed


def web_url(value: str) -> str:
    parsed = urlparse(value)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise argparse.ArgumentTypeError("must be an absolute http:// or https:// URL")
    return value


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Fetch a browser-rendered web page")
    parser.add_argument("url", type=web_url, help="Absolute HTTP(S) URL")
    parser.add_argument("--format", choices=["text", "html", "markdown"], default="text")
    parser.add_argument("--wait-for", help="CSS selector that must become attached")
    parser.add_argument("--selector", help="CSS selector to wait for and extract")
    parser.add_argument("--timeout", type=positive_int, default=DEFAULT_TIMEOUT_MS)
    parser.add_argument("--screenshot", help="Save a full-page screenshot before extraction")
    parser.add_argument("--output", help="Write the complete extracted artifact")
    parser.add_argument(
        "--max-stdout-chars",
        type=nonnegative_int,
        default=DEFAULT_MAX_STDOUT_CHARS,
        help=f"Maximum stdout characters without --output (default: {DEFAULT_MAX_STDOUT_CHARS})",
    )
    args = parser.parse_args(argv)

    result = asyncio.run(
        fetch_page(
            args.url,
            fmt=args.format,
            screenshot=args.screenshot,
            selector=args.selector,
            wait_for=args.wait_for,
            timeout=args.timeout,
        )
    )
    emit_output(result, args.output, args.max_stdout_chars)
    if args.screenshot:
        print(f"Screenshot saved to {args.screenshot}", file=sys.stderr)
    if args.output:
        print(f"Content saved to {args.output}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
