import { test } from "node:test"
import assert from "node:assert/strict"

import { fetchWebPage } from "../mcp-servers/search-proxy/router.mjs"

function htmlResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", ...headers },
  })
}

test("fetch_html_returns_markdown_header_and_body", async () => {
  const result = await fetchWebPage("https://x.test/doc", {
    fetchImpl: async () =>
      htmlResponse(
        `<html><head><title>Doc</title></head><body><main><h1>Title</h1><p>Hello</p></main></body></html>`
      ),
  })
  assert.equal(result.isError, false)
  assert.match(result.content[0].text, /URL: https:\/\/x\.test\/doc/)
  assert.match(result.content[0].text, /Title: Doc/)
  assert.match(result.content[0].text, /# Title/)
  assert.match(result.content[0].text, /Hello/)
})

test("fetch_rewrites_github_blob_to_raw", async () => {
  const calls = []
  const result = await fetchWebPage("https://github.com/o/r/blob/main/a.ts", {
    fetchImpl: async (url) => {
      calls.push(String(url))
      return new Response("const a = 1\n", { headers: { "content-type": "text/plain" } })
    },
  })
  assert.match(calls[0], /^https:\/\/raw\.githubusercontent\.com\/o\/r\/main\/a\.ts$/)
  assert.match(result.content[0].text, /const a = 1/)
})

test("fetch_retries_honest_ua_on_cloudflare_challenge", async () => {
  const userAgents = []
  const result = await fetchWebPage("https://x.test/challenge", {
    fetchImpl: async (_url, init) => {
      userAgents.push(init.headers["User-Agent"])
      return new Response("challenge", {
        status: 403,
        headers: { "cf-mitigated": "challenge", "content-type": "text/html" },
      })
    },
  })
  assert.equal(userAgents.length, 2)
  assert.match(userAgents[0], /Mozilla/)
  assert.doesNotMatch(userAgents[1], /Mozilla/)
  assert.match(result.content[0].text, /blocked by a Cloudflare/i)
})

test("fetch_pdf_falls_back_to_tempfile_without_pdftotext", async () => {
  const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
  const result = await fetchWebPage("https://x.test/doc.pdf", {
    fetchImpl: async () =>
      new Response(pdfBytes, { headers: { "content-type": "application/pdf" } }),
  })
  assert.equal(result.isError, false)
  assert.match(result.content[0].text, /Saved|pdftotext/i)
})

test("fetch_returns_image_as_attachment", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const result = await fetchWebPage("https://x.test/img.png", {
    fetchImpl: async () => new Response(png, { headers: { "content-type": "image/png" } }),
  })
  assert.equal(result.isError, false)
  assert.equal(result.content[0].type, "text")
  assert.equal(result.content[1].type, "image")
  assert.equal(result.content[1].mimeType, "image/png")
  assert.ok(result.content[1].data.length > 0)
})

test("fetch_truncates_large_output_and_saves_full_text", async () => {
  const big = `<html><body><main>${"word ".repeat(50000)}</main></body></html>`
  const result = await fetchWebPage("https://x.test/big", {
    maxCharacters: 1000,
    fetchImpl: async () => htmlResponse(big),
  })
  assert.match(result.content[0].text, /\[Output truncated/)
  assert.match(result.content[0].text, /saved to:/)
})

test("fetch_returns_non_2xx_as_error_content", async () => {
  const result = await fetchWebPage("https://x.test/missing", {
    fetchImpl: async () => htmlResponse("<main><p>gone</p></main>", { status: 404 }),
  })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /404/)
})

test("fetch_rejects_non_http_urls", async () => {
  const result = await fetchWebPage("file:///etc/passwd")
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /http/i)
})
