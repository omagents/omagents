# DSH MCP On-Demand Tool Loading Design

**Date:** 2026-12-17

## Context

DSH 0.3 natively supports `toolLoading: "eager" | "on-demand"` on both `McpClient.Config` and the `@deepseek-ai/dsh-mcp-manager` server registration. With `on-demand`, a server's tools stay out of the model tool list; the system prompt lists their raw names with a one-line summary and each agent loads the tools it needs through `mcp__<server>__load_tools`. Loaded tools belong only to the calling agent and are released with it.

OmAgents' DSH adapter currently drops the field on both registration paths. Two canonical servers have very large tool catalogs:

- `agentmemory` exposes 54 `memory_*` tools.
- `github` exposes the full GitHub MCP toolset.

The remaining canonical servers (`websearch`, `context7`, `codegraph`, `grep_app`, `youdotcom`, `keenable`) expose one or two small tools, and `websearch` is called by every Deep Research child. Forcing a loader round-trip on those small, latency-sensitive servers would cost more than the schemas it saves.

## Goals

1. Forward `toolLoading` on both DSH MCP registration paths: the built-in manager adapter (`toDshMcpEntry`) and the OmAgents-owned `McpClient.Config` fallback (`toDshMcpConfig`).
2. Register `agentmemory` and `github` with `toolLoading: "on-demand"` by default.
3. Keep every other canonical server eager, preserving research subagent behavior and first-call latency.
4. Preserve user precedence and user choice: a profile-defined server row with the same name still wins and can set its own `toolLoading`.
5. Prove the forwarding through unit tests, the native manager path, and a real local DSH handshake showing that only the loader tool appears until tools are loaded.

## Non-Goals

- Do not change Core's host-neutral MCP catalog or skill rendering.
- Do not add an MCP capability broker, lazy connection, or deferred `tools/list`; `toolLoading` only changes schema disclosure.
- Do not change OpenCode, Codex, or the OmAgents-owned DSH profile rows.
- Do not change Board persistence, recovery, notifications, Remote authorization, cancellation, compaction-safe context, or the Web Client.
- Do not change host versions or broaden the DSH compatibility range.

## Design

### Policy

`packages/dsh/src/host/register-mcp.ts` owns a DSH-specific set:

```ts
const ON_DEMAND_MCP_SERVERS = new Set(["agentmemory", "github"])
```

`registerDshMcp()` resolves `toolLoadingFor(name)` (`"on-demand"` for that set, otherwise `"eager"`) and passes it to `toDshMcpConfig(name, definition, toolLoading)`.

### Forwarding

`toDshMcpConfig()` accepts an optional third `toolLoading` argument defaulting to `"eager"` and writes it into both stdio and streamable-http `McpClient.Config` objects.

`toDshMcpEntry()` copies `config.toolLoading` into the native manager registration. The structural `NativeMcpRegistration` type gains the optional `toolLoading` field, matching DSH 0.3's `McpServerRegistration`.

### Verification

- Converter tests assert `on-demand` reaches stdio and remote configs and defaults to `eager`.
- The fake-manager registration test asserts `agentmemory` and `github` carry `on-demand` while `websearch` and `codegraph` carry `eager`.
- The native-manager test asserts the translated entry carries the same policy.
- A real local stdio handshake with `toolLoading: "on-demand"` asserts the loader tool (`mcp__<server>__load_tools`) is registered while the server's direct tool is not, and teardown removes both.

## Risks and Mitigations

- **Model fails to load an on-demand tool before calling it:** DSH injects the per-server catalog plus an explicit instruction to load tools with the loader name. Skills keep their stable tool names.
- **Subagent isolation:** Loaded tools are per agent; Deep Research children only use `websearch`, `context7`, `codegraph`, and provider search tools, all of which remain eager.
- **Profile override:** `manager.has(name)` still skips any user-defined row, so users can override either default server with eager loading or opt other servers into on-demand loading.
