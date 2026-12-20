# Local Web Fetch Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make OmAgents' `mcp__websearch__fetch` return high-quality, locally-produced Markdown (HTML→Markdown body text, PDFs, images, smart truncation, GitHub raw URLs, browser-UA + Cloudflare handling) without calling any search backend, while keeping `mcp__websearch__search` on its multi-provider Exa → Keenable → You.com fallback (that fallback is an advantage, not a weakness).

**Architecture:** Add a small, dependency-free web layer to Core (`packages/core/src/web/`): an HTML→Markdown converter plus an HTTP fetch tool implementation. The Search Proxy's fetch branch routes to that local implementation instead of forwarding the URL to Exa/Keenable/You.com. Search remains on the multi-provider fallback; fetch no longer touches any backend (no API quota, deterministic output, consistent format across providers).

**Tech Stack:** Plain ESM JavaScript (Core is plain JS, no product build step). No new npm dependencies (the HTML→Markdown converter is hand-written, matching the project's minimal-dependency philosophy; algorithm informed by omarchy's zero-dependency converter, independently implemented, no code copied).

**Spec:** The approach approved by the human partner on 2026-12-19: "fetch 改本地实现(读 URL 不需要搜索后端) + search 仍走后端(搜索必须后端)"; omarchy's `web_fetch` (`Sources/omarchy/default/agents/pi/extensions/web-fetch.ts` + `lib/html-to-markdown.ts`, MIT) is the quality bar to match, not to copy.

## Global Constraints

- **No new npm dependencies.** The HTML→Markdown converter and fetch logic are hand-written ESM JS. Core's only production deps stay `vscode-jsonrpc` and `vscode-languageserver-protocol`.
- **Do not duplicate a host's existing native tool.** Pi has no native fetch (OmAgents provides it); OpenCode has native `webfetch`, DSH has native `web_fetch` (turndown), Codex has `web.run open` — OmAgents' `mcp__websearch__fetch` is the Search Proxy's companion tool with a distinct tool id, not a replacement for the host's native fetch. On OpenCode/DSH/Codex the local fetch implementation must be *equivalent in quality*, not an added second fetch surface for the same model purpose.
- **Keep `mcp__websearch__search` on Exa → Keenable → You.com fallback** (multi-provider failover is an OmAgents advantage; never claim it is weaker than a single provider).
- **`mcp__websearch__fetch` must not call any search backend** after this change (no Exa `web_fetch_exa`, no Keenable `fetch_page_content`, no You.com `you-extract`). It fetches the URL itself.
- **OmAgents' other tools (subagent/parallel_status/cancel_task/read_artifact/lsp/research_dispatch) are unchanged** — they complement the host; do not touch them.
- **Cross-platform:** fetch logic must work on Linux, macOS, Windows (use `path.join` for temp files; `pdftotext` invoked only when present, with a graceful fallback when absent).
- **No `web_fetch` as an extra native tool** — `mcp__websearch__fetch` is already the local-implementation fetch; adding a second `web_fetch` native tool would duplicate it.
- **Tests must be deterministic and offline** (local HTTP fixtures only; no real network).

## Review Focus

Five input classes/failure modes most likely to bite a person using this software, each pinned by a named test in the owning task:

1. **HTML→Markdown quality**: navigation/scripts/styles dropped, headings/links/lists/tables/code preserved, main/article preferred over whole-body chrome. Test: `packages/core/test/html-to-markdown.test.js` — `test_html_to_markdown_keeps_main_content_and_drops_chrome`, `test_html_to_markdown_prefers_main_or_article_over_full_body`.
2. **PDF/image handling**: PDF is text-extracted via `pdftotext` when installed, else saved to a temp file with a clear note; images returned as image attachments, not dumped as base64 text. Test: `packages/core/test/web-fetch.test.js` — `test_fetch_returns_image_as_attachment`, `test_fetch_pdf_falls_back_to_tempfile_without_pdftotext`.
3. **GitHub blob→raw**: `https://github.com/<owner>/<repo>/blob/<path>` is rewritten to `https://raw.githubusercontent.com/<owner>/<repo>/<path>` before fetching. Test: `packages/core/test/web-fetch.test.js` — `test_fetch_rewrites_github_blob_to_raw`.
4. **Browser UA + Cloudflare challenge**: browser UA by default; on `403 + cf-mitigated: challenge` retry with an honest agent UA and note the block in the output header. Test: `packages/core/test/web-fetch.test.js` — `test_fetch_retries_honest_ua_on_cloudflare_challenge`.
5. **Smart truncation**: outputs above the byte/line budget are truncated with a saved full-text temp file and an explicit `[Output truncated … saved to: <path>]` footer. Test: `packages/core/test/web-fetch.test.js` — `test_fetch_truncates_large_output_and_saves_full_text`.

Also pin (task 3): fetch never calls a backend after the change (assert no Exa/Keenable/You.com HTTP call is made for a fetch request), and search still falls back Exa → Keenable → You.com on eligible failures (existing search-proxy tests stay green).

---

### Task 1: Core HTML→Markdown converter

**Files:**
- Create: `packages/core/src/web/html-to-markdown.js`
- Test: `packages/core/test/html-to-markdown.test.js`

**Interfaces:**
- Produces: `htmlToMarkdown(html: string, baseUrl?: string): string` — converts an HTML document into Markdown body text (main/article preferred, chrome dropped, headings/links/lists/tables/code preserved, entities decoded, JS-only page detection note appended when the converted text is almost empty but the HTML is large).
- Also produces: `titleOf(html: string): string | undefined` — returns the document `<title>` text if present (used by the fetch tool for its header line).

- [ ] **Step 1: Write the failing tests** in `packages/core/test/html-to-markdown.test.js`

```js
import { test } from "node:test"
import assert from "node:assert/strict"
import { htmlToMarkdown, titleOf } from "../src/web/html-to-markdown.js"

test("html_to_markdown_keeps_main_content_and_drops_chrome", () => {
  const html = `<html><head><title>Doc</title><style>p{}</style></head><body>
    <nav>Menu</nav><main><h1>Title</h1><p>Hello <a href="https://x.test">link</a></p>
    <ul><li>one</li></ul><pre><code>const a=1</code></pre>
    <table><tr><th>k</th><td>v</td></tr></table></main><footer>Foot</footer></body></html>`
  const md = htmlToMarkdown(html, "https://x.test/doc")
  assert.match(md, /# Title/)
  assert.match(md, /Hello \[link\]\(https:\/\/x\.test\)/)
  assert.match(md, /- one/)
  assert.match(md, /```\n?const a=1\n?```/)
  assert.match(md, /\| k \| v \|/)
  assert.doesNotMatch(md, /Menu|Foot|style/)
})

test("html_to_markdown_prefers_main_or_article_over_full_body", () => {
  const html = `<body><div>chrome</div><article><h2>Real</h2><p>content</p></article><div>more chrome</div></body>`
  const md = htmlToMarkdown(html)
  assert.match(md, /## Real/)
  assert.match(md, /content/)
  assert.doesNotMatch(md, /chrome/)
})

test("html_to_markdown_decodes_entities_and_resolves_relative_links", () => {
  const md = htmlToMarkdown(`<p>Fish &amp; Chips &lt;b&gt; &copy; <a href="/a">A</a></p>`, "https://x.test/b")
  assert.match(md, /Fish & Chips <b> © \[A\]\(https:\/\/x\.test\/a\)/)
})

test("html_to_markdown_flags_js_only_page", () => {
  const html = `<div>${"x".repeat(6000)}</div>`
  const md = htmlToMarkdown(html)
  assert.match(md, /almost no readable text|renders with JavaScript/i)
})

test("titleOf_returns_document_title", () => {
  assert.equal(titleOf(`<html><head><title>My Doc</title></head><body></body></html>`), "My Doc")
  assert.equal(titleOf(`<p>no title</p>`), undefined)
})
```

- [ ] **Step 2: Run the tests to confirm they fail**

Run: `node --test packages/core/test/html-to-markdown.test.js`
Expected: FAIL (module `../src/web/html-to-markdown.js` does not exist yet).

- [ ] **Step 3: Implement `packages/core/src/web/html-to-markdown.js`**

Hand-written, dependency-free HTML→Markdown:
- `titleOf(html)` — extract `<title>` text (entity-decoded), `undefined` when absent.
- `htmlToMarkdown(html, baseUrl?)`:
  - Strip comments, `<script>`, `<style>`, `<noscript>`, `<template>`, `<title>`, CDATA blocks.
  - Prefer `<main>` then `<article>` content over the whole body.
  - Keep headings `h1-h6` → `#…######`, paragraphs, links `[text](absolute-url)` (resolve relative via `baseUrl`), lists `- `, code blocks (fenced ```), tables (GFM `| col |`), blockquotes `> `, `details/summary`.
  - Drop `nav`, `footer`, `aside`, `form`, `button`, `select`, `dialog`, `head`, `svg`, `canvas`, `iframe`, `object`, and hidden subtrees (`hidden`, `aria-hidden="true"`, `display:none`).
  - Decode HTML entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&nbsp;`, `&copy;`, numeric refs).
  - When the HTML is large (>5000 chars) but converted text is <200 chars, append a note that the page likely renders with JavaScript and to look for a raw file/API/repository instead.
- Keep it a single file (~350 lines), no imports beyond `node:*` if needed (aim for zero imports).

- [ ] **Step 4: Run the tests to confirm they pass**

Run: `node --test packages/core/test/html-to-markdown.test.js`
Expected: all PASS (main content, entity decoding, JS-page note, title).

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/web/html-to-markdown.js packages/core/test/html-to-markdown.test.js
git commit -m "feat(core): add dependency-free HTML to Markdown body converter"
```

---

### Task 2: Core HTTP fetch tool implementation

**Files:**
- Create: `packages/core/src/web/fetch.js`
- Test: `packages/core/test/web-fetch.test.js`

**Interfaces:**
- Consumes: `htmlToMarkdown`, `titleOf` from `./html-to-markdown.js` (Task 1).
- Produces: `fetchWebPage(url: string, options?: { timeoutMs?: number, maxCharacters?: number, fetchImpl?: typeof fetch }): Promise<FetchResult>`
  - `FetchResult = { content: Array<ContentBlock>, details: { url, status?, contentType?, bytes?, title?, savedTo?, truncated?, error? }, isError: boolean }`
  - `ContentBlock = { type: "text", text: string } | { type: "image", data: string, mimeType: string }`
  - Behaviors: only `http:`/`https:` URLs; GitHub `blob→raw` rewrite; browser UA default with one honest-UA retry on `403 + cf-mitigated: challenge`; HTML→Markdown via Task 1 (title included in header); `application/pdf` → `pdftotext` if installed, else save temp file with note; `image/*` → image attachment when complete and small enough; other binary → save to a temp file with a note; truncation above the byte/line budget saves the full text to a temp file with a clear `[Output truncated … saved to: <path>]` footer; non-2xx responses are returned as content with `isError: true`.
  - No `AbortSignal` requirement (uses `AbortSignal.timeout` or an internal timer, `timeoutMs` default 30000, max 120000).
  - No backend calls of any kind.

- [ ] **Step 1: Write the failing tests** in `packages/core/test/web-fetch.test.js`

Use a local `node:http` fixture server (no real network). Cases:

```js
// 1. HTML → Markdown with header (status/title/url) and body
// 2. GitHub blob URL is rewritten to raw.githubusercontent.com before the request
// 3. Cloudflare 403 + cf-mitigated: challenge → second request with honest UA; output header notes the block
// 4. application/pdf without pdftotext installed → saved-to-tempfile note (assert no crash)
// 5. image/png small enough → content[0].type === "image"
// 6. Large HTML (>budget) → output ends with "[Output truncated" and "saved to:"
```

- [ ] **Step 2: Run tests to confirm they fail**

Run: `node --test packages/core/test/web-fetch.test.js`
Expected: FAIL (module `../src/web/fetch.js` missing).

- [ ] **Step 3: Implement `packages/core/src/web/fetch.js`**

- `fetchWebPage(url, { timeoutMs, maxCharacters, fetchImpl = globalThis.fetch })`:
  - Validate URL is http/https (reject others with an error result).
  - `rawGitHubUrl(url)` rewrites `github.com/<o>/<r>/blob/<p>` to `raw.githubusercontent.com/<o>/<r>/<p>`.
  - Request with browser UA; on `403` with `cf-mitigated: challenge` retry once with honest agent UA and record the challenge in the header.
  - Read the body with a byte cap (10 MiB), record whether it was complete.
  - Route by content type: `image/*` (complete, ≤5 MiB) → image attachment; `application/pdf` → `pdftotext` if present, else save temp + note; non-text binary → save temp + note; `text/*`/JSON/XML → as-is; HTML → `htmlToMarkdown` + `titleOf` (Task 1).
  - Truncate output above the byte/line budget; on truncation save the full text to a temp file and append `[Output truncated … saved to: <path>]`.
  - Temp files under `os.tmpdir()` with a deterministic name (`web-fetch-<hash>`).
  - Non-2xx responses: return the body with `isError: true` and the status in the header.

- [ ] **Step 4: Run tests to confirm they pass**

Run: `node --test packages/core/test/web-fetch.test.js`
Expected: all PASS (markdown output, GitHub raw rewrite, Cloudflare retry, PDF fallback, image attachment, truncation).

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/web/fetch.js packages/core/test/web-fetch.test.js
git commit -m "feat(core): add local HTTP fetch with Markdown, PDF, image, truncation and UA handling"
```

---

### Task 3: Route Search Proxy fetch to the local implementation (no backend)

**Files:**
- Modify: `packages/core/mcp-servers/search-proxy/router.mjs` (fetch branch of `runAttempt`/`callTool`)
- Test: `packages/core/test/search-proxy-router.test.js` (add a case proving fetch no longer calls a backend)

**Interfaces:**
- Consumes: `fetchWebPage` from `../../src/web/fetch.js` (Task 2).
- Produces: `mcp__websearch__fetch` returns `{ ...fetchWebPage(url), content, _meta: { omagents: { provider: "local" } } }` — no backend invocation.

- [ ] **Step 1: Write the failing test**

Add to `packages/core/test/search-proxy-router.test.js`: with Exa/Keenable/You.com fixtures all set to fail-if-called, `router.callTool("fetch", { url: <fixture-html-url> })` must return Markdown content and **zero backend HTTP calls**; the result's `_meta.omagents.provider === "local"`.

- [ ] **Step 2: Run it to confirm it fails**

Run: `node --test --test-name-pattern "fetch.*local|never calls a backend" packages/core/test/search-proxy-router.test.js`
Expected: FAIL (current code still calls the backend).

- [ ] **Step 3: Implement the fetch-branch change in `router.mjs`**

In the fetch path of `callTool`/`runAttempt`, replace the backend invocation (`client.callTool(web_fetch_exa/fetch_page_content/you-extract)`) with `fetchWebPage(url, { timeoutMs, maxCharacters })` from `../../src/web/fetch.js`. Set `_meta.omagents.provider = "local"`. Keep the existing content-block shape and `_meta` fallback metadata semantics intact for `search`. Do not change the `search` path.

- [ ] **Step 4: Run the router suite to confirm no regression**

Run: `node --test packages/core/test/search-proxy-router.test.js`
Expected: all PASS, including the new no-backend-fetch case; existing search fallback cases unchanged.

- [ ] **Step 5: Commit**

```bash
git add packages/core/mcp-servers/search-proxy/router.mjs packages/core/test/search-proxy-router.test.js
git commit -m "feat(search-proxy): fetch URLs locally with Markdown instead of forwarding to search backends"
```

---

### Task 4: Tool descriptions and routing-contract priority

**Files:**
- Modify: `packages/pi/src/mcp.js` (websearch description text)
- Modify: `packages/pi/src/contract.js` (parallel-execution routing text)
- Modify: `packages/opencode/src/parallel.js` (V1/V2 parallel-execution system-prompt text)
- Modify: `packages/dsh/src/host/register-context.ts` (DSH system section text)
- Test: `packages/pi/test/extension.test.js`, `packages/dsh/test/context.test.ts` (assert the new priority text is present)

**Interfaces:**
- Produces: websearch tool description and routing-contract text that (a) tells the model to prefer OmAgents' `mcp__websearch__search`/`fetch` for web search/URL reads, and (b) explicitly names the multi-provider fallback as an advantage (single-provider failure never loses the request), without claiming any other provider is worse.

- [ ] **Step 1: Write the failing tests**

For each host, assert the description/contract contains "prefer" (or "use ... for web search and URL reads") and "automatic fallback" / "no single-provider failure".

- [ ] **Step 2: Run tests to confirm they fail**

Run: `node --test packages/pi/test/extension.test.js packages/dsh/test/context.test.ts` (via tsx for DSH).
Expected: FAIL (current text lacks the priority/fallback-advantage wording).

- [ ] **Step 3: Update the description/contract text in all four hosts**

- Pi `mcp.js` websearch description: "OmAgents Search Proxy: generic search and single-URL fetch with automatic Exa, Keenable, and You.com fallback — prefer this for web search and URL reads; a single provider failure never loses the request."
- Pi `contract.js` parallel-execution text: add a line routing web search/URL reads to `mcp__websearch__search`/`mcp__websearch__fetch` and naming the fallback advantage.
- OpenCode `parallel.js` V1 `PARALLEL_SYSTEM_PROMPT` and V2 system block: same routing line and advantage.
- DSH `register-context.ts` system section: same routing line and advantage.
- Keep the text host-neutral in Core-owned files; host-specific wording lives only in the host adapters.

- [ ] **Step 4: Run tests to confirm they pass**

Run: `node --test packages/pi/test/extension.test.js` and `npx tsx --test packages/dsh/test/context.test.ts`.
Expected: PASS (priority/fallback-advantage text present).

- [ ] **Step 5: Commit**

```bash
git add packages/pi/src/mcp.js packages/pi/src/contract.js packages/opencode/src/parallel.js packages/dsh/src/host/register-context.ts packages/pi/test/extension.test.js packages/dsh/test/context.test.ts
git commit -m "feat: route web search and URL reads to OmAgents search proxy with fallback-advantage guidance"
```

---

### Task 5: Full verification gate and documentation

**Files:**
- Modify: `AGENTS.md` (document that `mcp__websearch__fetch` is a local implementation with no backend call, that search keeps the multi-provider fallback, and that OmAgents never duplicates a host's native fetch surface)
- Modify: `CHANGELOG.md` (new entry under the current Unreleased version)

- [ ] **Step 1: Update AGENTS.md**

In the MCP Servers section, replace the `websearch` row description with: the fetch branch is a local HTML→Markdown implementation (no backend call), search keeps Exa → Keenable → You.com fallback. Note that OmAgents does not duplicate a host's native fetch tool (Pi: provided; OpenCode/DSH/Codex: native fetch exists and OmAgents' fetch is the Search Proxy companion of equal quality, not a second surface).

- [ ] **Step 2: Update CHANGELOG.md**

Add an Unreleased entry describing: `mcp__websearch__fetch` now fetches URLs locally and converts HTML to Markdown body text (PDF, images, smart truncation, GitHub raw, Cloudflare retry) with no search-backend call; `mcp__websearch__search` keeps the multi-provider fallback.

- [ ] **Step 3: Run the full release gate**

```bash
export PATH=/home/duanhongyi/.cache/node-dist/node-v24.22.3-linux-x64/bin:$PATH
export npm_execpath=/home/duanhongyi/.cache/node-dist/node-v24.22.3-linux-x64/lib/node_modules/npm/bin/npm-cli.js
npm run cache:seal:offline
npm run release:check
```

Expected: `Release gate passed` (format, build, full tests, eval all, pack, packed, browser all green). If any step fails, fix it and re-run before committing.

- [ ] **Step 4: Commit**

```bash
git add AGENTS.md CHANGELOG.md
git commit -m "docs: local web fetch implementation and search fallback advantages"
```

---

## Self-Review

- **Spec coverage:** local fetch implementation (Tasks 1–3), search fallback preserved (Tasks 3, 5), no host-native duplication (Tasks 3, 5), priority guidance (Task 4), verification + docs (Task 5). All covered.
- **Step scan:** each step has a checkable result; no "TBD" lines; signatures given for `htmlToMarkdown`, `titleOf`, `fetchWebPage`.
- **Type consistency:** `htmlToMarkdown(html, baseUrl?)` and `titleOf(html)` are consumed by `fetchWebPage` in Task 2 and by the router change in Task 3; `FetchResult` shape matches Search Proxy's content-block + `_meta.omagents` conventions used in Task 3.
- **Review Focus:** items 1–5 map to Task 1 (HTML quality, main/article), Task 2 (PDF/image, GitHub raw, Cloudflare, truncation), Task 3 (no backend calls, search fallback intact).
- **Proportion:** the plan is a set of decisions (files, signatures, test names, constraints), not a transcript of the code; the converter and fetch logic bodies are left to the implementer within those decisions.
