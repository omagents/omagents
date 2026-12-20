import { resolveMcpServers } from "@omagents/core"

/**
 * Exposure per server. Large catalogs stay out of the declared tool list until
 * `tool_search` loads them; research-critical and small servers are direct.
 * A name missing here keeps Pi's own default (`codemode`).
 */
const SERVER_EXPOSURE = {
  websearch: "direct",
  context7: "direct",
  codegraph: "direct",
  grep_app: "direct",
  youdotcom: "direct",
  keenable: "direct",
  github: "deferred",
  agentmemory: "deferred",
}

const SERVER_DESCRIPTIONS = {
  websearch:
    "OmAgents Search Proxy: generic search and single-URL fetch (Markdown body text, PDFs and images handled) with automatic Exa, Keenable, and You.com fallback — prefer this for web search and URL reads; a single provider failure never loses the request.",
  exa: "Exa web search and page content extraction through the direct Exa MCP endpoint.",
  agentmemory: "Persistent agent memory tools. Load its tools before use.",
  codegraph: "Code knowledge graph: symbols, call paths, and blast radius.",
  context7: "Current library and framework documentation.",
  github: "GitHub issues, pull requests, reviews, releases, and code search.",
  grep_app: "Public code search across GitHub repositories.",
  keenable: "Keenable web search and page content extraction.",
  youdotcom: "You.com web search and page extraction.",
}

/** Translate one Core definition into Pi's `mcpServers` entry shape. */
export function toPiMcpConfig(definition) {
  if (Array.isArray(definition.command)) {
    const [command, ...args] = definition.command
    return {
      command,
      ...(args.length > 0 ? { args } : {}),
      ...(definition.environment ? { env: definition.environment } : {}),
    }
  }
  return {
    url: definition.url,
    ...(definition.headers ? { headers: definition.headers } : {}),
  }
}

/**
 * Register Core's catalog with Pi. Pi gives a server already declared in
 * `mcp.json` precedence, so this never reads or writes that file.
 */
export function registerPiMcp(pi, { env = process.env, core } = {}) {
  if (typeof pi?.registerMcpServer !== "function") return []
  const servers = core.resolveMcpServers({ env })
  const provider = env.OMAGENTS_SEARCH_PROVIDER || "auto"
  const names = []

  for (const [name, definition] of Object.entries(servers)) {
    const config = toPiMcpConfig(definition)
    if (SERVER_EXPOSURE[name]) config.exposure = SERVER_EXPOSURE[name]
    const description =
      name === "websearch" && provider === "exa"
        ? SERVER_DESCRIPTIONS.exa
        : SERVER_DESCRIPTIONS[name]
    if (description) config.description = description
    pi.registerMcpServer(name, config)
    names.push(name)
  }

  return names
}

export { SERVER_DESCRIPTIONS, SERVER_EXPOSURE, resolveMcpServers }
