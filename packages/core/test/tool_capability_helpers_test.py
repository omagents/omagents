import asyncio
import contextlib
import importlib.util
import inspect
import io
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

CORE = Path(__file__).resolve().parents[1]


def load_module(name, relative):
    spec = importlib.util.spec_from_file_location(name, CORE / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


convert = load_module(
    "omagents_convert_for_tests", "skills/markitdown-converter/scripts/convert_to_markdown.py"
)
fetch = load_module(
    "omagents_fetch_for_tests", "skills/playwright-web-scraping/scripts/fetch_page.py"
)


def fake_markitdown(content="# extracted", error=None, calls=None):
    module = types.ModuleType("markitdown")

    class MarkItDown:
        def convert_local(self, filename, **kwargs):
            if calls is not None:
                calls.append((filename, kwargs))
            if error is not None:
                raise error
            return types.SimpleNamespace(text_content=content)

    module.MarkItDown = MarkItDown
    return module


class MarkItDownHelperTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.source = self.root / "input.pdf"
        self.source.write_bytes(b"document")

    def tearDown(self):
        self.temp.cleanup()

    def test_local_conversion_preserves_extension_and_content(self):
        calls = []
        with patch.dict(sys.modules, {"markitdown": fake_markitdown(calls=calls)}):
            result = convert.convert_file(str(self.source), ".pdf")
        self.assertEqual(result, "# extracted")
        self.assertEqual(calls, [(str(self.source), {"file_extension": ".pdf"})])

    def test_conversion_error_is_not_replaced(self):
        original = LookupError("conversion exploded")
        with patch.dict(sys.modules, {"markitdown": fake_markitdown(error=original)}):
            with self.assertRaises(LookupError) as caught:
                convert.convert_file(str(self.source))
        self.assertIs(caught.exception, original)

    def test_live_url_is_rejected_before_markitdown_import(self):
        with patch.dict(sys.modules, {"markitdown": None}):
            with self.assertRaisesRegex(ValueError, "Live URLs"):
                convert.convert_file("https://example.com/report.pdf")

    def test_large_stdout_is_bounded_and_file_output_is_complete(self):
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            with self.assertRaisesRegex(ValueError, "use --output"):
                convert.emit_output("abcdef", max_stdout_chars=5)
        self.assertEqual(stdout.getvalue(), "")

        destination = self.root / "artifacts" / "result.md"
        convert.emit_output("abcdef", str(destination), max_stdout_chars=5)
        self.assertEqual(destination.read_text(encoding="utf-8"), "abcdef")

    def test_main_refuses_to_overwrite_the_source(self):
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as caught:
                convert.main([str(self.source), "--output", str(self.source)])
        self.assertEqual(caught.exception.code, 2)
        self.assertEqual(self.source.read_bytes(), b"document")

    def test_main_refuses_a_hard_link_to_the_source(self):
        destination = self.root / "hard-link.md"
        os.link(self.source, destination)
        with patch.dict(sys.modules, {"markitdown": None}):
            with contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as caught:
                    convert.main([str(self.source), "--output", str(destination)])
        self.assertEqual(caught.exception.code, 2)
        self.assertEqual(self.source.read_bytes(), b"document")
        self.assertEqual(destination.read_bytes(), b"document")

    def test_main_refuses_a_symlink_to_the_source(self):
        destination = self.root / "source-link.md"
        try:
            destination.symlink_to(self.source)
        except (NotImplementedError, OSError) as error:
            self.skipTest(f"symlinks are unavailable: {error}")
        with patch.dict(sys.modules, {"markitdown": None}):
            with contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as caught:
                    convert.main([str(self.source), "--output", str(destination)])
        self.assertEqual(caught.exception.code, 2)
        self.assertEqual(self.source.read_bytes(), b"document")
        self.assertTrue(destination.is_symlink())

    def test_main_allows_a_nonexistent_output_path(self):
        destination = self.root / "new" / "result.md"
        with patch.dict(sys.modules, {"markitdown": fake_markitdown()}):
            with contextlib.redirect_stderr(io.StringIO()):
                result = convert.main([str(self.source), "--output", str(destination)])
        self.assertEqual(result, 0)
        self.assertEqual(destination.read_text(encoding="utf-8"), "# extracted")
        self.assertEqual(self.source.read_bytes(), b"document")


class FakeElement:
    def __init__(self, text="visible", html="<p>visible</p>"):
        self.text = text
        self.html = html

    async def inner_text(self):
        return self.text

    async def inner_html(self):
        return self.html


class FakePage:
    def __init__(self, owner, goto_error=None):
        self.owner = owner
        self.goto_error = goto_error

    async def goto(self, url, **kwargs):
        self.owner["goto"].append((url, kwargs))
        if self.goto_error is not None:
            raise self.goto_error

    async def wait_for_selector(self, selector, **kwargs):
        self.owner["waits"].append((selector, kwargs))
        return FakeElement()

    async def content(self):
        return "<html><body><p>visible</p></body></html>"

    async def screenshot(self, path, **kwargs):
        self.owner["screenshot"] = (path, kwargs)


class FakeBrowser:
    def __init__(self, owner, goto_error=None):
        self.owner = owner
        self.goto_error = goto_error
        self.closed = False

    async def new_page(self):
        self.owner["new_page_calls"] += 1
        return FakePage(self.owner, self.goto_error)

    async def close(self):
        self.closed = True
        self.owner["closed"] = True
        if self.owner.get("close_error") is not None:
            raise self.owner["close_error"]


class FakePlaywrightManager:
    def __init__(self, owner, goto_error=None):
        self.owner = owner
        self.chromium = self
        self.goto_error = goto_error

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        self.owner["manager_closed"] = True
        self.owner["manager_exit_args"] = (exc_type, exc, tb)
        if self.owner.get("manager_close_error") is not None:
            raise self.owner["manager_close_error"]

    async def launch(self, **kwargs):
        self.owner["launch"] = kwargs
        return FakeBrowser(self.owner, self.goto_error)


def playwright_modules(owner, goto_error=None):
    package = types.ModuleType("playwright")
    async_api = types.ModuleType("playwright.async_api")
    async_api.async_playwright = lambda: FakePlaywrightManager(owner, goto_error)
    package.async_api = async_api
    return {"playwright": package, "playwright.async_api": async_api}


def owner_record():
    return {
        "goto": [],
        "waits": [],
        "new_page_calls": 0,
        "closed": False,
        "manager_closed": False,
    }


class PlaywrightHelperTests(unittest.TestCase):
    def test_condition_waits_and_browser_cleanup(self):
        owner = owner_record()
        with patch.dict(sys.modules, playwright_modules(owner)):
            result = asyncio.run(
                fetch.fetch_page(
                    "https://example.com",
                    selector="main",
                    wait_for=".ready",
                    timeout=1234,
                )
            )
        self.assertEqual(result, "visible")
        self.assertEqual(owner["goto"], [("https://example.com", {"wait_until": "domcontentloaded", "timeout": 1234})])
        self.assertEqual([entry[0] for entry in owner["waits"]], [".ready", "main"])
        self.assertTrue(all(entry[1]["state"] == "attached" for entry in owner["waits"]))
        self.assertEqual(owner["launch"], {"headless": True})
        self.assertEqual(owner["new_page_calls"], 1)
        self.assertTrue(owner["closed"])
        self.assertTrue(owner["manager_closed"])

    def test_original_navigation_error_is_not_retried_or_hidden(self):
        owner = owner_record()
        original = RuntimeError("original navigation failure")
        with patch.dict(sys.modules, playwright_modules(owner, original)):
            with self.assertRaises(RuntimeError) as caught:
                asyncio.run(fetch.fetch_page("https://example.com"))
        self.assertIs(caught.exception, original)
        self.assertEqual(len(owner["goto"]), 1)
        self.assertTrue(owner["closed"])

    def test_cleanup_error_does_not_replace_the_original_error(self):
        owner = owner_record()
        original = RuntimeError("original navigation failure")
        cleanup = RuntimeError("cleanup failure")
        owner["close_error"] = cleanup
        with patch.dict(sys.modules, playwright_modules(owner, original)):
            with self.assertRaises(RuntimeError) as caught:
                asyncio.run(fetch.fetch_page("https://example.com"))
        self.assertIs(caught.exception, original)
        self.assertTrue(owner["closed"])
        self.assertTrue(owner["manager_closed"])
        self.assertIs(owner["manager_exit_args"][1], original)
        self.assertTrue(any("cleanup failure" in note for note in caught.exception.__notes__))

    def test_manager_shutdown_error_does_not_replace_navigation_error(self):
        owner = owner_record()
        original = RuntimeError("original navigation failure")
        owner["manager_close_error"] = RuntimeError("manager shutdown failure")
        with patch.dict(sys.modules, playwright_modules(owner, original)):
            with self.assertRaises(RuntimeError) as caught:
                asyncio.run(fetch.fetch_page("https://example.com"))
        self.assertIs(caught.exception, original)
        self.assertTrue(owner["closed"])
        self.assertTrue(owner["manager_closed"])
        self.assertIs(owner["manager_exit_args"][1], original)
        self.assertTrue(
            any("manager shutdown failure" in note for note in caught.exception.__notes__)
        )

    def test_browser_close_is_first_primary_when_manager_shutdown_also_fails(self):
        owner = owner_record()
        close_error = RuntimeError("browser close failure")
        owner["close_error"] = close_error
        owner["manager_close_error"] = RuntimeError("manager shutdown failure")
        with patch.dict(sys.modules, playwright_modules(owner)):
            with self.assertRaises(RuntimeError) as caught:
                asyncio.run(fetch.fetch_page("https://example.com"))
        self.assertIs(caught.exception, close_error)
        self.assertTrue(owner["manager_closed"])
        self.assertIs(owner["manager_exit_args"][1], close_error)
        self.assertTrue(
            any("manager shutdown failure" in note for note in caught.exception.__notes__)
        )

    def test_missing_markdown_converter_is_an_error_and_closes_browser(self):
        owner = owner_record()
        modules = playwright_modules(owner)
        modules["markdownify"] = None
        with patch.dict(sys.modules, modules):
            with self.assertRaises(ModuleNotFoundError):
                asyncio.run(fetch.fetch_page("https://example.com", fmt="markdown"))
        self.assertTrue(owner["closed"])

    def test_large_stdout_is_bounded(self):
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            with self.assertRaisesRegex(ValueError, "use --output"):
                fetch.emit_output("abcdef", max_stdout_chars=5)
        self.assertEqual(stdout.getvalue(), "")

    def test_no_fixed_delays_old_identity_or_error_fallback(self):
        source = inspect.getsource(fetch)
        self.assertNotIn("wait_for_timeout", source)
        self.assertNotIn("networkidle", source)
        self.assertNotIn("user_agent", source)
        self.assertNotIn("except Exception", source)


if __name__ == "__main__":
    unittest.main(verbosity=2)
