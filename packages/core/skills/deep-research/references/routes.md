# Provider and host routes

`OMAGENTS_SEARCH_PROVIDER` selects `auto` (the default when `OMAGENTS_SEARCH_PROVIDER` is unset or empty), `exa`, `keenable`, or `youcom`. Auto uses the local stdio `websearch` Search MCP Proxy; explicit providers use only their direct tools. Each dispatch carries all host variants for the parent router, but each child receives only the selected `prompts[<host>]` or `instructions[<host>]`, so no child sees irrelevant host tool names.

| Host | auto search / fetch | explicit Exa search / fetch |
|------|---------------------|-----------------------------|
| `opencode-v1` | `websearch_search` / `websearch_fetch` | `websearch_web_search_exa` / `webfetch` |
| `opencode-v2` | `tools.websearch.search` / `tools.websearch.fetch` | `tools.websearch.web_search_exa` / `webfetch` |
| `codex` | `mcp__websearch__search` / `mcp__websearch__fetch` | `web_search` / `web_fetch` |
| `dsh` | `mcp__websearch__search` / `mcp__websearch__fetch` | `web_search` / `web_fetch` |
| `pi` | `mcp__websearch__search` / `mcp__websearch__fetch` | `mcp__websearch__web_search_exa` / `mcp__websearch__web_fetch_exa` |

For explicit Keenable:

- OpenCode V1: `keenable_search_web_pages`, `keenable_fetch_page_content`
- OpenCode V2: `tools.keenable.search_web_pages`, `tools.keenable.fetch_page_content`
- Codex/DSH/Pi: `mcp__keenable__search_web_pages`, `mcp__keenable__fetch_page_content`

For explicit You.com:

- OpenCode V1: `youdotcom_you-search`, `youdotcom_you-extract`
- OpenCode V2: `tools.youdotcom.you-search`, `tools.youdotcom.you-extract`
- Codex/DSH/Pi: `mcp__youdotcom__you-search`, `mcp__youdotcom__you-extract`

`websearch`, `github`, and `codegraph` in plan configuration are source selections, not tool invocations. Repository work uses the host's GitHub MCP tools; local code uses codegraph where available plus the host's native search/read tools.

## Automatic Proxy

In auto, only the local Search MCP Proxy searches/fetches. It initially follows Exa → Keenable → You.com with at most one attempt per provider per call after fallback-eligible failures. After an eligible Exa failure, later calls in that Proxy process follow Keenable → You.com → Exa until recreation. Empty successful results, auth/permission/parameter/non-retryable failures, and cancellation do not fall back. The model never performs its own fallback.

Eligible fallback can disclose the same query, optional objective, or target URL to all attempted providers. Select explicit `exa`, `keenable`, or `youcom` when that disclosure is unacceptable. A user-owned server or host-native web tool is outside the Proxy guarantee. Never expose credentials or raw authorization headers.

GitHub/codegraph names in host skills describe the parent route. The child prompt remains self-contained with its task type and should use only the corresponding host repository/local-code tools.

## Proxy evidence and failure details

The Proxy follows Exa → Keenable → You.com and programmatically makes at most one attempt per eligible position, advancing only after a fallback-eligible failure at that position: transport/session failures, timeouts, MCP protocol or malformed responses, HTTP 408/429/5xx, explicit temporary/rate-limit/retryable failures, or an otherwise unclassified backend `isError`. A valid success, including zero search hits, never falls back. Local validation, backend tool/page HTTP 400/401/403/404/422, known authentication, authorization, invalid-parameter, and permission failures, `Retryable: no`, caller cancellation, stdin closure, and shutdown stop the chain without another provider attempt. After a fallback-eligible Exa failure, every later call in the same Proxy process uses Keenable → You.com → Exa until the Proxy is recreated; this memory-only state has no cooldown or persistence.

Read the actual response's prepended `Provider: exa|keenable|youcom` and optional `Fallback: <from> failed (<code>)` lines, or `_meta.omagents.provider`, `_meta.omagents.fallback`, and `_meta.omagents.fallbacks`, for provider/fallback evidence; do not infer the backend from configuration. `Provider:` and `Fallback:` metadata describe the actual route. A You.com success after two eligible failures carries ordered two-fallback history in `fallbacks`. When all three providers fail, the error identifies every attempted provider in route order with bounded, redacted failure categories.

Only calls through the OmAgents-registered Proxy have this failover guarantee. Host-native web tools and a user-overridden `websearch` server are not wrapped and are outside automatic failover. Report credential presence only; never print API key values or authorization headers, and do not replace redacted Proxy errors with raw backend payloads. Automatic routing can disclose the same query, optional `objective`, or target URL to Exa, Keenable, and You.com as eligible provider attempts occur; You.com does not natively receive `objective`. Select an explicit provider when that disclosure is unacceptable.
