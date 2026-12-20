import { test } from "node:test"
import assert from "node:assert/strict"

import { htmlToMarkdown, titleOf } from "../mcp-servers/search-proxy/router.mjs"

test("html_to_markdown_keeps_main_content_and_drops_chrome", () => {
  const html = `<html><head><title>Doc</title><style>p{}</style></head><body>
    <nav>Menu</nav><main><h1>Title</h1><p>Hello <a href="https://x.test">link</a></p>
    <ul><li>one</li></ul><pre><code>const a=1</code></pre>
    <table><tr><th>k</th><td>v</td></tr></table></main><footer>Foot</footer></body></html>`
  const md = htmlToMarkdown(html, "https://x.test/doc")
  assert.match(md, /# Title/)
  assert.match(md, /Hello \[link\]\(https:\/\/x\.test\/?\)/)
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
  const md = htmlToMarkdown(
    `<p>Fish &amp; Chips &lt;b&gt; &copy; <a href="/a">A</a></p>`,
    "https://x.test/b"
  )
  assert.match(md, /Fish & Chips <b> © \[A\]\(https:\/\/x\.test\/a\)/)
})

test("html_to_markdown_flags_js_only_page", () => {
  const html = `<div><script>${"var x=1;".repeat(200)}</script>${"<span></span>".repeat(500)}</div>`
  const md = htmlToMarkdown(html)
  assert.match(md, /almost no readable text|renders with JavaScript/i)
})

test("titleOf_returns_document_title", () => {
  assert.equal(titleOf(`<html><head><title>My Doc</title></head><body></body></html>`), "My Doc")
  assert.equal(titleOf(`<p>no title</p>`), undefined)
})
