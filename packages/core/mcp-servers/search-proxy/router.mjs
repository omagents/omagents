import {
  createBackendConfigs,
  fetchInvocation,
  searchInvocation,
  validateFetchInput,
  validateSearchInput,
} from "./backends.mjs"
import { ProxyFailure, classifyFailure, classifyToolResult, redactText } from "./errors.mjs"
import { hasValidContentBlocks, RemoteMcpClient } from "./remote-client.mjs"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"

export const DEFAULT_ATTEMPT_TIMEOUT_MS = 30_000

function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.freeze(value)
    for (const child of Object.values(value)) {
      deepFreeze(child)
    }
  }
  return value
}

// ─── Local HTML→Markdown body converter (dependency-free) ──────────────────
// Dependency-free HTML to Markdown body-text converter. Hand-written for
// OmAgents (no copied code): prefer <main>/<article> content over the whole
// document, drop navigation/scripts/styles and other chrome, and keep
// headings, links, lists, tables, code blocks and blockquotes as readable
// Markdown for the model. Block-level elements become blank-line separated
// blocks; inline content (text, links, emphasis) stays inside its block.

const ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  copy: "©",
  reg: "®",
  trade: "™",
  middot: "·",
  bull: "•",
  times: "×",
  deg: "°",
  euro: "€",
  pound: "£",
  larr: "←",
  rarr: "→",
  uarr: "↑",
  darr: "↓",
}

const HEADING = new Set(["h1", "h2", "h3", "h4", "h5", "h6"])
const DROP = new Set([
  "svg",
  "canvas",
  "iframe",
  "object",
  "nav",
  "footer",
  "aside",
  "form",
  "button",
  "select",
  "dialog",
  "head",
  "title",
])
const LIST_CONTAINER = new Set(["ul", "ol"])
const CODE_CONTAINER = new Set(["pre", "code"])
const BLOCK = new Set([
  "p",
  "div",
  "section",
  "article",
  "main",
  "header",
  "ul",
  "ol",
  "li",
  "pre",
  "table",
  "blockquote",
  "details",
  "summary",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
])

export function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, name) => {
    if (name[0] === "#") {
      const code =
        name[1] === "x" || name[1] === "X"
          ? parseInt(name.slice(2), 16)
          : parseInt(name.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match
    }
    return ENTITIES[name.toLowerCase()] ?? match
  })
}

export function titleOf(html) {
  const match = /<title[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html)
  if (!match) return undefined
  const text = decodeEntities(match[1]).replace(/\s+/g, " ").trim()
  return text || undefined
}

function inner(html, tag) {
  const open = new RegExp(`<${tag}(\\s[^>]*)?>`, "i").exec(html)
  if (!open) return undefined
  const close = new RegExp(`</${tag}\\s*>`, "i")
  const end = close.exec(html.slice(open.index + open[0].length))
  if (!end) return undefined
  return html.slice(open.index + open[0].length, open.index + open[0].length + end.index)
}

function stripNoise(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "")
    .replace(/<(script|style|textarea|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
}

function resolveUrl(href, base) {
  if (!base) return href
  try {
    return new URL(href, base).href
  } catch {
    return href
  }
}

function parseAttributes(raw) {
  const attrs = {}
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g
  let match
  while ((match = pattern.exec(raw))) {
    attrs[match[1].toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? "")
  }
  return attrs
}

function hiddenByAttributes(attrs) {
  if (attrs.hidden !== undefined) return true
  if ((attrs["aria-hidden"] ?? "").toLowerCase() === "true") return true
  const style = (attrs.style ?? "").toLowerCase()
  return /display\s*:\s*none|visibility\s*:\s*hidden/.test(style)
}

function textContent(html) {
  return decodeEntities(html.replace(/<[^>]+>/g, ""))
    .replace(/\s+/g, " ")
    .trim()
}

export function htmlToMarkdown(html, baseUrl) {
  const source = stripNoise(String(html))
  const body = inner(source, "body") ?? source
  const main = inner(body, "main") ?? inner(body, "article") ?? body

  const blocks = []
  let current = ""
  const flush = () => {
    const text = current.replace(/[ \t]+/g, " ").trim()
    if (text) blocks.push(text)
    current = ""
  }
  const appendInline = (value) => {
    if (!value) return
    current += value
  }

  const stack = []
  const tokens = main.match(/<(?:[^>"']|"[^"]*"|'[^']*')*>|[^<]+|</g) ?? []
  let codeBuffer = null
  let pendingLink = null
  let tableBuffer = null

  const flushTable = () => {
    if (!tableBuffer) return
    const [header, ...body] = tableBuffer.rows
    if (header && header.length > 0) {
      blocks.push(
        [
          `| ${header.join(" | ")} |`,
          `| ${header.map(() => "---").join(" | ")} |`,
          ...body.map((row) => `| ${row.join(" | ")} |`),
        ].join("\n")
      )
    }
    tableBuffer = null
  }

  for (const token of tokens) {
    if (token.startsWith("</")) {
      const name = token.slice(2, -1).trim().toLowerCase()
      if (codeBuffer !== null && CODE_CONTAINER.has(name)) {
        blocks.push("```\n" + codeBuffer.replace(/\n$/, "") + "\n```")
        codeBuffer = null
        continue
      }
      if (tableBuffer) {
        if (name === "th" || name === "td") {
          tableBuffer.row.push((tableBuffer.cell ?? "").trim())
          tableBuffer.cell = null
          continue
        }
        if (name === "tr") {
          if (tableBuffer.row) tableBuffer.rows.push(tableBuffer.row)
          tableBuffer.row = null
          continue
        }
        if (name === "table") {
          flushTable()
          continue
        }
      }
      if (name === "a" && pendingLink) {
        appendInline(
          pendingLink.text
            ? `[${pendingLink.text}](${resolveUrl(pendingLink.href, baseUrl)})`
            : pendingLink.text
        )
        pendingLink = null
        continue
      }
      if (BLOCK.has(name)) flush()
      stack.pop()
      continue
    }

    if (token.startsWith("<")) {
      const match = /^<\s*([a-zA-Z][a-zA-Z0-9-]*)([\s\S]*?)\/?\s*>$/.exec(token)
      if (!match) continue
      const name = match[1].toLowerCase()
      const attrs = parseAttributes(match[2] ?? "")
      if (DROP.has(name) || hiddenByAttributes(attrs)) {
        stack.push({ tag: name, drop: true })
        continue
      }
      if (name === "table") {
        flush()
        tableBuffer = { rows: [], row: null, cell: null }
        stack.push({ tag: name })
        continue
      }
      if (tableBuffer) {
        if (name === "tr") {
          tableBuffer.row = []
          continue
        }
        if (name === "th" || name === "td") {
          tableBuffer.cell = ""
          continue
        }
      }
      if (HEADING.has(name)) {
        flush()
        const level = Number(name.slice(1))
        appendInline(`${"#".repeat(level)} `)
        stack.push({ tag: name })
        continue
      }
      if (name === "a") {
        stack.push({ tag: name })
        pendingLink = { href: attrs.href ?? "", text: "" }
        continue
      }
      if (CODE_CONTAINER.has(name)) {
        if (codeBuffer === null) {
          flush()
          codeBuffer = ""
        }
        stack.push({ tag: name })
        continue
      }
      if (name === "li") {
        flush()
        appendInline("- ")
        stack.push({ tag: name })
        continue
      }
      if (name === "blockquote") {
        flush()
        appendInline("> ")
        stack.push({ tag: name })
        continue
      }
      if (name === "br") {
        appendInline(" ")
        continue
      }
      if (name === "hr") {
        flush()
        continue
      }
      if (BLOCK.has(name)) {
        flush()
        stack.push({ tag: name })
        continue
      }
      if (!match[1] || token.endsWith("/>")) continue
      stack.push({ tag: name })
      continue
    }

    const text = decodeEntities(token).replace(/\s+/g, " ")
    if (tableBuffer && tableBuffer.cell !== null) {
      tableBuffer.cell += text
      continue
    }
    if (!text.trim()) {
      if (text.includes(" ")) {
        if (codeBuffer !== null) codeBuffer += " "
        else if (pendingLink) pendingLink.text += text
        else appendInline(" ")
      }
      continue
    }
    if (codeBuffer !== null) {
      codeBuffer += token
    } else if (pendingLink) {
      pendingLink.text += text.trim()
    } else {
      appendInline(text)
    }
  }
  flush()

  let markdown = blocks
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  if (String(html).length > 5000 && markdown.length < 200) {
    markdown +=
      "\n\nNote: the page has almost no readable text. It probably renders with JavaScript; look for the same content elsewhere, such as a raw file, an API or the project's repository."
  }
  return markdown
}

// ─── Local web fetch (no search backend) ───────────────────────────────────
// Local HTTP fetch tool implementation for the OmAgents Search Proxy's
// `fetch` branch. It reads a known URL directly (no search backend involved),
// converts HTML to Markdown body text, and handles PDFs, images, binary files,
// smart truncation, GitHub raw URLs, and Cloudflare challenges. Dependency-free:
// Node built-ins plus the local HTML converter.

const MAX_RESPONSE_BYTES = 10 * 1024 * 1024
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const DEFAULT_MAX_CHARACTERS = 50000
const MAX_CHARACTERS = 1000000
const DEFAULT_TIMEOUT_MS = 30000
const MAX_TIMEOUT_MS = 120000
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])
const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36"
const HONEST_UA = "omagents-web-fetch"
const execFileAsync = promisify(execFile)

function errorResult(url, message, details = {}) {
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    details: { url, error: message, ...details },
    isError: true,
  }
}

function rawGitHubUrl(parsed) {
  const match = /^\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(parsed.pathname)
  if (parsed.hostname !== "github.com" || !match) return parsed
  return new URL(`https://raw.githubusercontent.com/${match[1]}/${match[2]}/${match[3]}`)
}

function challenged(response) {
  return response.status === 403 && response.headers.get("cf-mitigated") === "challenge"
}

function isText(contentType) {
  return (
    contentType === "" ||
    contentType.startsWith("text/") ||
    /[/+](json|xml|javascript|ecmascript|yaml|toml|x-sh|csv)\b/.test(contentType)
  )
}

function decode(bytes, contentType) {
  const charset = /charset=([^;]+)/i.exec(contentType)?.[1]?.trim().toLowerCase()
  const encoding = charset === "iso-8859-1" || charset === "latin1" ? "latin1" : "utf-8"
  return new TextDecoder(encoding).decode(bytes)
}

function tempFilePath(url, extension) {
  const digest = createHash("sha256").update(url).digest("hex").slice(0, 16)
  const suffix =
    extension && extension.length <= 10 ? extension.replace(/[^a-z0-9.]/gi, "") : ".bin"
  return path.join(
    os.tmpdir(),
    `web-fetch-${digest}${suffix.startsWith(".") ? suffix : `.${suffix}`}`
  )
}

function saveTemp(url, extension, bytes) {
  const target = tempFilePath(url, extension)
  fs.writeFileSync(target, bytes)
  return target
}

async function readCapped(response) {
  const declared = Number(response.headers.get("content-length") ?? "")
  const reader = response.body?.getReader?.()
  if (!reader) {
    const buffer = Buffer.from(await response.arrayBuffer())
    return {
      bytes: buffer.subarray(0, MAX_RESPONSE_BYTES),
      complete: buffer.length <= MAX_RESPONSE_BYTES,
    }
  }
  const chunks = []
  let total = 0
  let complete = true
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    const remaining = MAX_RESPONSE_BYTES - total
    if (value.length >= remaining) {
      chunks.push(Buffer.from(value.subarray(0, remaining)))
      total += remaining
      complete = false
      try {
        await reader.cancel()
      } catch {
        // The response is already cut off at the bound.
      }
      break
    }
    chunks.push(Buffer.from(value))
    total += value.length
  }
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) complete = false
  return { bytes: Buffer.concat(chunks, total), complete }
}

async function pdfText(filePath, signal) {
  try {
    const { stdout } = await execFileAsync("pdftotext", ["-q", filePath, "-"], {
      timeout: 20000,
      maxBuffer: MAX_RESPONSE_BYTES,
      signal,
    })
    const text = stdout.trim()
    return text.length > 0 ? text : undefined
  } catch {
    return undefined
  }
}

function truncate(text, maxCharacters, url, contentType) {
  if (text.length <= maxCharacters) return { text, truncated: false }
  const savedTo = saveTemp(url, ".md", Buffer.from(text, "utf8"))
  const kept = text.slice(0, maxCharacters)
  return {
    text: `${kept}\n\n[Output truncated: ${kept.length} of ${text.length} characters. Full text saved to: ${savedTo}]`,
    truncated: true,
    savedTo,
  }
}

export async function fetchWebPage(
  url,
  { timeoutMs = DEFAULT_TIMEOUT_MS, maxCharacters, fetchImpl = globalThis.fetch } = {}
) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return errorResult(String(url), `not a valid URL: ${url}`)
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return errorResult(
      String(url),
      `only http and https URLs can be fetched, not ${parsed.protocol}`
    )
  }
  const target = rawGitHubUrl(parsed)
  const budget = Math.min(
    Math.max(Number.isFinite(maxCharacters) ? maxCharacters : DEFAULT_MAX_CHARACTERS, 1),
    MAX_CHARACTERS
  )
  const seconds = Math.min(Math.max(timeoutMs, 1000), MAX_TIMEOUT_MS)
  const signal = AbortSignal.timeout(seconds)

  const request = (userAgent) =>
    fetchImpl(target.href, {
      redirect: "follow",
      signal,
      headers: {
        "User-Agent": userAgent,
        Accept: "text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.9, */*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
    })

  let response
  let cloudflareBlocked = false
  try {
    response = await request(BROWSER_UA)
    if (challenged(response)) {
      await response.body?.cancel().catch(() => {})
      response = await request(HONEST_UA)
      cloudflareBlocked = challenged(response)
    }
  } catch (error) {
    const cause = error instanceof Error ? (error.message ?? String(error)) : String(error)
    return errorResult(String(url), `could not fetch ${target.href}: ${cause}`)
  }

  const finalUrl = response.url || target.href
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase()
  const mimeType = contentType.split(";")[0].trim()
  const { bytes, complete } = await readCapped(response)
  const header = [
    `URL: ${finalUrl}`,
    `Status: ${response.status} ${response.statusText || ""}`.trim(),
  ]
  const details = {
    url: finalUrl,
    status: response.status,
    contentType: mimeType,
    bytes: bytes.length,
  }
  const isError = !response.ok
  if (cloudflareBlocked) {
    header.push("Note: blocked by a Cloudflare bot check. Look for the same content elsewhere.")
  }

  if (IMAGE_TYPES.has(mimeType) && complete && bytes.length <= MAX_IMAGE_BYTES && response.ok) {
    return {
      content: [
        { type: "text", text: header.join("\n") },
        { type: "image", data: bytes.toString("base64"), mimeType },
      ],
      details,
      isError: false,
    }
  }

  let text
  if (!isText(mimeType) && !mimeType.includes("html")) {
    const savedTo = saveTemp(finalUrl, mimeType === "application/pdf" ? ".pdf" : ".bin", bytes)
    details.savedTo = savedTo
    if (mimeType === "application/pdf" && complete && response.ok) {
      text = await pdfText(savedTo, signal)
      if (text !== undefined) header.push(`PDF saved to: ${savedTo}`)
    }
    if (text === undefined) {
      const note = complete ? "" : ` (cut off at ${MAX_RESPONSE_BYTES} bytes)`
      return {
        content: [
          {
            type: "text",
            text: [
              ...header,
              `Content-Type: ${mimeType}`,
              `Saved ${bytes.length} bytes${note} to: ${savedTo}`,
            ].join("\n"),
          },
        ],
        details,
        isError: !response.ok,
      }
    }
  }

  if (text === undefined) text = decode(bytes, contentType)
  if (mimeType.includes("html")) {
    const title = titleOf(text)
    const base = finalUrl
    text = htmlToMarkdown(text, base)
    if (title) header.push(`Title: ${title}`)
  }
  if (!complete) text += `\n\n[Response cut off at ${MAX_RESPONSE_BYTES} bytes]`

  const { text: truncatedText, truncated, savedTo } = truncate(text, budget, finalUrl, mimeType)
  if (truncated) details.savedTo = savedTo
  details.truncated = truncated
  details.title = header.find((line) => line.startsWith("Title: "))?.slice(7)

  return {
    content: [
      { type: "text", text: `${header.join("\n")}\n\n${truncatedText || "(empty response)"}` },
    ],
    details,
    isError,
  }
}

export const SEARCH_PROXY_TOOLS = deepFreeze([
  {
    name: "search",
    description:
      "Search the web. OmAgents routes across Exa, Keenable, and You.com automatically, so a single provider failure never loses the request — prefer this for web search.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1 },
        objective: { type: "string", minLength: 1, maxLength: 1_000 },
        maxResults: { type: "integer", minimum: 1, maximum: 50, default: 10 },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "fetch",
    description:
      "Fetch one HTTP(S) URL and read it as Markdown body text (HTML converted, PDFs and images handled, large output truncated and saved to a file). Reads the URL directly — prefer this for reading a known URL.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", format: "uri" },
        maxCharacters: { type: "integer", minimum: 1 },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
])

function abortReason(signal) {
  return signal?.reason ?? new DOMException("The operation was aborted", "AbortError")
}

function timeoutError(provider) {
  const error = new Error(`${provider} backend attempt timed out`)
  error.name = "TimeoutError"
  return error
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function protocolFailure(provider) {
  return new ProxyFailure({
    code: "protocol",
    message: `${provider} protocol failure`,
    fallbackEligible: true,
  })
}

function invalidTool(name) {
  return new ProxyFailure({
    code: "invalid_params",
    message: `Unsupported generic tool: ${name}`,
    fallbackEligible: false,
  })
}

function failureSummary(provider, failure) {
  const code = typeof failure.code === "string" && failure.code ? failure.code : "backend_error"
  const status = Number.isInteger(failure.status) ? ` (HTTP ${failure.status})` : ""
  return `${provider} ${code} failure${status}`
}

function failureResult(failures, sensitiveValues) {
  const text = redactText(
    failures.map(({ provider, failure }) => failureSummary(provider, failure)).join("\n"),
    sensitiveValues
  )
  return { isError: true, content: [{ type: "text", text }] }
}

function successfulResult(result, provider, failures) {
  const fallbacks = failures.map(({ provider: from, failure }) => ({ from, code: failure.code }))
  const fallbackLines = fallbacks
    .map(({ from, code }) => `\nFallback: ${from} failed (${code})`)
    .join("")
  const omagents = { provider, fallback: fallbacks[0] ?? null }
  if (provider === "youcom" && fallbacks.length === 2) {
    omagents.fallbacks = fallbacks
  }
  return {
    ...result,
    content: [
      { type: "text", text: `Provider: ${provider}${fallbackLines}\n\n` },
      ...result.content,
    ],
    _meta: { ...result._meta, omagents },
  }
}

function validateBackendResult(result, provider, sensitiveValues) {
  if (
    result === null ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    !hasValidContentBlocks(result.content) ||
    (result.isError !== undefined && typeof result.isError !== "boolean") ||
    (result._meta !== undefined && !isObject(result._meta)) ||
    (result.structuredContent !== undefined && !isObject(result.structuredContent))
  ) {
    throw protocolFailure(provider)
  }
  if (result.isError === true) {
    throw classifyToolResult(result, { provider, sensitiveValues })
  }
  return result
}

function createAttempt(callerSignal, closeSignal, provider, attemptTimeoutMs) {
  const controller = new AbortController()
  const sources = [callerSignal, closeSignal].filter(Boolean)
  let rejectAborted
  const aborted = new Promise((_, reject) => {
    rejectAborted = reject
  })
  const onAbort = () => rejectAborted(abortReason(controller.signal))
  const onSourceAbort = (event) => controller.abort(abortReason(event.target))
  controller.signal.addEventListener("abort", onAbort, { once: true })
  for (const signal of sources) {
    signal.addEventListener("abort", onSourceAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(timeoutError(provider)), attemptTimeoutMs)
  for (const signal of sources) {
    if (signal.aborted) {
      controller.abort(abortReason(signal))
    }
  }

  return {
    signal: controller.signal,
    aborted,
    cleanup() {
      clearTimeout(timer)
      controller.signal.removeEventListener("abort", onAbort)
      for (const signal of sources) {
        signal.removeEventListener("abort", onSourceAbort)
      }
    },
  }
}

export function createSearchRouter({
  env = {},
  clientFactory = (config) => new RemoteMcpClient(config),
  attemptTimeoutMs = DEFAULT_ATTEMPT_TIMEOUT_MS,
} = {}) {
  const configs = createBackendConfigs(env)
  const clients = {
    exa: clientFactory(configs.exa),
    keenable: clientFactory(configs.keenable),
    youcom: clientFactory(configs.youcom),
  }
  const closeController = new AbortController()
  let closed = false
  let exaDeprioritized = false
  let closePromise

  const throwIfCancelled = (callerSignal) => {
    if (callerSignal?.aborted) {
      throw abortReason(callerSignal)
    }
    if (closed || closeController.signal.aborted) {
      throw abortReason(closeController.signal)
    }
  }

  const runAttempt = async (provider, kind, input, callerSignal, sensitiveValues) => {
    throwIfCancelled(callerSignal)
    const client = clients[provider]
    const attempt = createAttempt(callerSignal, closeController.signal, provider, attemptTimeoutMs)
    const operation = (async () => {
      const tools = await client.ensureReady({ signal: attempt.signal })
      const initialInvocation =
        kind === "search" ? searchInvocation(provider, input) : fetchInvocation(provider, input)
      const tool = tools.find((candidate) => candidate.name === initialInvocation.name)
      if (!tool) {
        throw protocolFailure(provider)
      }
      const invocation =
        kind === "search" ? searchInvocation(provider, input, tool.inputSchema) : initialInvocation
      const result = await client.callTool({ ...invocation, signal: attempt.signal })
      return validateBackendResult(result, provider, sensitiveValues)
    })()

    try {
      const result = await Promise.race([operation, attempt.aborted])
      return { result }
    } catch (error) {
      throwIfCancelled(callerSignal)
      const failure = classifyFailure(error, { provider, sensitiveValues })
      if (failure.code === "transport") {
        client.invalidate(error?.sessionGeneration)
      }
      return { failure }
    } finally {
      attempt.cleanup()
    }
  }

  return {
    listTools() {
      return structuredClone(SEARCH_PROXY_TOOLS)
    },

    async callTool(name, args, { signal } = {}) {
      throwIfCancelled(signal)
      const sensitiveValues = [
        env.EXA_API_KEY,
        env.KEENABLE_API_KEY,
        env.YDC_API_KEY,
        args?.query,
        args?.objective,
        args?.url,
      ]
      let kind
      let validate
      let invocationInput
      try {
        if (name === "search") {
          kind = "search"
          validate = validateSearchInput
        } else if (name === "fetch") {
          kind = "fetch"
          validate = validateFetchInput
        } else {
          throw invalidTool(name)
        }
        invocationInput = validate(args)
      } catch (error) {
        const failure = classifyFailure(error, { provider: "proxy", sensitiveValues })
        return failureResult([{ provider: "proxy", failure }], sensitiveValues)
      }

      // A fetch names a known URL, so it never needs a search backend: the
      // proxy reads the URL itself and returns Markdown body text. Search
      // keeps the Exa → Keenable → You.com fallback below.
      if (kind === "fetch") {
        throwIfCancelled(signal)
        const local = await fetchWebPage(invocationInput.url, {
          maxCharacters: invocationInput.maxCharacters,
        })
        return {
          ...local,
          _meta: { ...(local._meta ?? {}), omagents: { provider: "local" } },
        }
      }

      const failures = []
      const providers = exaDeprioritized
        ? ["keenable", "youcom", "exa"]
        : ["exa", "keenable", "youcom"]
      for (const provider of providers) {
        throwIfCancelled(signal)
        const attempt = await runAttempt(provider, kind, invocationInput, signal, sensitiveValues)
        throwIfCancelled(signal)
        if (attempt.result) {
          return successfulResult(attempt.result, provider, failures)
        }
        failures.push({ provider, failure: attempt.failure })
        if (provider === "exa" && attempt.failure.fallbackEligible) {
          exaDeprioritized = true
        }
        if (!attempt.failure.fallbackEligible) {
          break
        }
      }
      return failureResult(failures, sensitiveValues)
    },

    close() {
      if (closePromise) {
        return closePromise
      }
      closed = true
      closeController.abort(new DOMException("Search proxy is closed", "AbortError"))
      closePromise = Promise.all(
        Object.values(clients).map(async (client) => {
          await client.close()
        })
      ).then(() => {})
      return closePromise
    },
  }
}
