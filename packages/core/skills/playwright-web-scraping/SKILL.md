---
name: playwright-web-scraping
description: "Use when web content requires a real browser for JavaScript rendering, navigation, form interaction, cookies, or screenshots; use native host web tools for static pages."
---

# Playwright for Browser-Required Web Tasks

Use Playwright only when the task needs browser behavior: JavaScript-rendered content, clicking/filling forms, stateful navigation, browser cookies, or screenshots. For static pages and ordinary URL extraction, use the host's native web/search tools instead. Test HTTP APIs with an HTTP client rather than a browser.

Respect site authorization and access controls. Do not use Playwright to bypass CAPTCHAs, anti-bot controls, rate limits, authentication, or paywalls; this skill provides no evasion capability.

## Bundled browser fetcher

The helper uses Playwright's default browser identity, waits for document/selector conditions rather than sleeping, preserves navigation and extraction errors, and closes Chromium on every exit. It supports complete file output and bounded stdout.

```bash
<python> <skill-dir>/scripts/fetch_page.py <URL>
<python> <skill-dir>/scripts/fetch_page.py <URL> --format html --output artifacts/page.html
<python> <skill-dir>/scripts/fetch_page.py <URL> --wait-for 'css=.content' --selector 'css=main'
<python> <skill-dir>/scripts/fetch_page.py <URL> --format markdown --output artifacts/page.md
<python> <skill-dir>/scripts/fetch_page.py <URL> --screenshot artifacts/page.png --output artifacts/page.txt
```

- `--format text|html|markdown` selects visible text, source HTML, or Markdown. Markdown requires `markdownify`; a missing converter is an error, never a silent text fallback.
- `--wait-for <selector>` waits for a required condition. `--selector <selector>` waits for and extracts only that element. A missing element produces the original Playwright timeout error.
- `--timeout <ms>` bounds navigation and selector waits (default: 30,000). There is no fixed-delay `--wait` option and no network-idle retry that hides the first error.
- Without `--output`, stdout is limited to 20,000 characters by default. Oversized content is rejected with guidance rather than truncated; use `--output` for the complete artifact and read it in bounded chunks. `--max-stdout-chars` can set another explicit nonnegative limit.

Pass selectors as Playwright CSS selectors (for example `main` or `.content`, not `css=main` unless using that explicit engine prefix). Quote URL/selector arguments in the shell.

## Custom browser code

Write custom code only when the helper cannot express the required interaction. Wait on observable state and keep extraction bounded. Protect both cleanup stages: a browser-close or Playwright-manager shutdown failure must not replace the original navigation/extraction exception. Attempt both cleanups, attach later cleanup failures as notes, and re-raise the first primary exception:

```python
import asyncio
from playwright.async_api import async_playwright

async def scrape(url):
    manager = async_playwright()
    entered = False
    browser = None
    result = None
    primary = None
    primary_tb = None

    def cleanup_failed(label, error):
        nonlocal primary, primary_tb
        if primary is None:
            primary, primary_tb = error, error.__traceback__
        else:
            primary.add_note(f"{label} also failed: {error}")

    try:
        p = await manager.__aenter__()
        entered = True
        browser = await p.chromium.launch(headless=True)
        page = await browser.new_page()
        await page.goto(url, wait_until="domcontentloaded", timeout=30_000)
        await page.wait_for_selector(".content", timeout=30_000)
        result = {
            "title": await page.title(),
            "text": await page.locator(".content").inner_text(),
        }
    except BaseException as error:
        primary, primary_tb = error, error.__traceback__
    finally:
        if browser is not None:
            try:
                await browser.close()
            except BaseException as error:
                cleanup_failed("Chromium cleanup", error)
        if entered:
            try:
                await manager.__aexit__(
                    type(primary) if primary is not None else None,
                    primary,
                    primary_tb,
                )
            except BaseException as error:
                cleanup_failed("Playwright manager cleanup", error)

    if primary is not None:
        raise primary.with_traceback(primary_tb)
    return result

result = asyncio.run(scrape("https://example.com"))
print(result["text"][:2000])
```

For scrolling or pagination, wait for the next item, updated selector, or another explicit condition after each action. Do not replace conditions with arbitrary `wait_for_timeout` delays.

## Environment

Probe and install only the missing pieces through the base CLI (see `agents-python-tools`):

```bash
node <omagents-core>/hooks/base-venv.js run -- -c "from playwright.async_api import async_playwright"
node <omagents-core>/hooks/base-venv.js pip -- install playwright
node <omagents-core>/hooks/base-venv.js run -- -m playwright install chromium
```

Run pip only if the import probe fails, and install Chromium only if the browser executable is absent. For `--format markdown`, separately probe `import markdownify` and run `node <omagents-core>/hooks/base-venv.js pip -- install markdownify` only when needed.
