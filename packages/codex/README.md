# @omagents/omagents-codex

**31 skills and the MCP catalog, installed in one command—with a safer Codex catalog budget.**

[![npm version](https://img.shields.io/npm/v/@omagents/omagents-codex.svg)](https://www.npmjs.com/package/@omagents/omagents-codex)
[![Codex plugin](https://img.shields.io/badge/codex-0.172%2B-8B5CF6)](https://github.com/openai/codex)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

OmAgents for Codex installs skills, the shared MCP catalog, and the Search Proxy as a real Codex
plugin. It does not replace Codex's own multi-agent tools: `spawn_agent`, `send_input`,
`resume_agent`, `close_agent`, and `wait_agent` stay native. When no budget is configured, the
installer raises Codex's skills catalog budget to mitigate default-budget omissions; it does not
guarantee visibility on every model or configuration.

![OmAgents for Codex — native subagents plus 31 skills and MCP](https://raw.githubusercontent.com/omagents/omagents/main/docs/assets/codex/codex-package-cover.png)

## Install

```bash
npx @omagents/omagents-codex
```

The installer writes the plugin into Codex's plugin cache, generates `.mcp.json`, and enables the
plugin in your Codex configuration. Restart Codex afterwards. `@omagents/core` and the pinned
Superpowers dependency install automatically.

Only `--help` and `--version` are accepted. There is no positional host argument.

**Codex snapshots provider and credential configuration at install time.** Set the environment
before installing. After changing a provider or key — including `YDC_API_KEY` or
`OMAGENTS_SEARCH_PROVIDER` — rerun the installer with that environment, then restart Codex.
Reinstallation refreshes the copied Search Proxy and replaces stale provider and credential
entries.

If `skills.max_context_tokens` is unset, the installer writes the documented cap (`10000`). The 31
bundled skill name/locator rows can exceed Codex's default 2% catalog budget when descriptions are
omitted, which otherwise makes whole skills invisible. Raising an unset budget mitigates that
specific default-budget failure mode; it is not a visibility guarantee for every model or host
configuration. A value you set yourself always wins.

## 30-second demo

[![Watch the OmAgents for Codex demo](https://raw.githubusercontent.com/omagents/omagents/main/docs/assets/codex/codex-demo-poster.png)](https://github.com/omagents/omagents/raw/refs/heads/main/docs/assets/codex/codex-demo.mp4)

Recorded from the real Codex 0.178.0 TUI with the packed plugin and a real model route. One prompt
asks Codex to spawn two background subagents with its native multi-agent tools; both run their own
`sleep 15; echo lane finished` command, the parent waits once, and both real outputs come back in
the same session. Every frame is a `tmux` screen capture with its real colors.
([MP4](https://github.com/omagents/omagents/raw/refs/heads/main/docs/assets/codex/codex-demo.mp4) · [GIF](https://github.com/omagents/omagents/raw/refs/heads/main/docs/assets/codex/codex-demo.gif))

```text
> Spawn two background subagents with the multi-agent tools…
  ▸ 2 tool calls · Spawned Darwin (deepseek-flash medium)
  • Both lanes are running; I'm waiting for them to finish.
  ▸ Waiting for 2 agents

▸ Worked for 26s
• Both background subagents completed:
  • Audit MCP config: lane finished
  • Review release notes: lane finished
```

## Why it exists

Codex's multi-agent execution is already good. The gap is the toolbox around it: a large skill
catalog, a consistent MCP set, and a search path that does not depend on one provider. OmAgents
installs all three without touching Codex's agent loop.

- **A safer default catalog budget.** 31 skills are rendered for Codex's schema, and the installer
  raises the catalog budget only when you have not set one, mitigating omissions caused by the
  default budget without promising universal catalog visibility.
- **Native subagents, untouched.** Skills are rendered against both Codex multi-agent schema
  generations (`fork_context: false` with `send_input`/`resume_agent`/`close_agent`, and
  `fork_turns: "none"` with `followup_task`/`list_agents`). OmAgents adds no second dispatcher,
  no OpenCode background-subagent environment variables, and no parallel engine, and it installs no Job Board.
- **MCP that works from a cold cache.** The local Search Proxy is copied into the plugin cache,
  so the generated `.mcp.json` never points at a source checkout or an npx cache path.

## What it adds

- **31 skills**: 16 OmAgents and 15 pinned Superpowers skills, rendered for the `codex` host.
- **MCP catalog**: Context7, codegraph, agentmemory, GitHub (or grep.app without `GITHUB_TOKEN`),
  and the automatic Search Proxy.
- **Automatic Search Proxy**: a six-module local server using Node.js built-ins only, initially
  following Exa → Keenable → You.com with at most one 30-second attempt per provider per call.
  Explicit `exa`, `keenable`, or `youcom` keep their direct endpoints and native tools. Eligible
  fallback can disclose the same query or URL to Exa, Keenable, and You.com; explicit providers
  are single-provider opt-outs.
- **Credential indirection**: `github` uses `bearer_token_env_var = "GITHUB_TOKEN"` and direct
  You.com uses `bearer_token_env_var = "YDC_API_KEY"` rather than serializing the secret. The
  plugin directory is written with POSIX mode `0700` and `.mcp.json` with `0600`.

- **Shared LSP tool (`mcp__lsp__lsp`)**: the same Core engine as the other hosts, shipped as a
  self-contained stdio runtime inside the plugin cache (entry, shared modules, schemas, and the
  production dependency closure), so it never resolves the source checkout, the npx cache, or a
  workspace `node_modules`. The tool is exposed only when the host explicitly attests that one
  stdio connection serves exactly one session and supplies a session role plus a canonical
  workspace root; the installer itself supplies no evidence, so Codex stays fail-closed by
  default. Configure servers in `~/.omagents/lsp.json` or a trusted project
  `.omagents/lsp.json`; language servers are user-installed. Write actions return previews, and
  apply/rollback/recovery report `unsupported` because this transport has no host grant channel.
  Secure document reads and secure mutation are Linux-only (`/proc/self/fd` descriptor-relative
  opens); registration, status, and capabilities can still work wherever a server resolves, but
  navigation, symbols, diagnostics verification, reload synchronization, and every edit preview
  or apply return `unsupported` on macOS and Windows rather than falling back to a pathname check.

## Update and remove

Rerun `npx @omagents/omagents-codex` with the environment you want snapshotted, then restart Codex.
Remove the `omagents@omagents` plugin entry (or disable it) in your Codex configuration and restart
to uninstall. The installer never deletes unrelated plugins or MCP servers.

## Troubleshooting

| Symptom                                         | Checks and action                                                                                                                                                                                      |
| :---------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Skills are missing from the catalog             | Confirm `skills.max_context_tokens` is at least `10000` (the installer sets it only when unset), then restart Codex.                                                                                   |
| Skill count or tools look stale                 | Rerun the installer and restart. Codex loads the plugin from its cache, not from the current directory.                                                                                                |
| MCP server is unavailable at startup            | A cold `npx` cache can exceed startup time; retry after the package is cached. `github` stays out of the first turn until it is ready, and OmAgents registers grep.app when no token is configured.    |
| Search results come from an unexpected provider | `OMAGENTS_SEARCH_PROVIDER` must be exactly `auto`, `exa`, `keenable`, or `youcom`; unset or empty means `auto`. Rerun the installer after changing it so the plugin's copied Proxy sees the new value. |
| Installation or MCP diagnostics are needed      | Run `omagents-codex-doctor` (add `--json` for structured health output). The standalone doctor/health CLI is read-only and offline by default; no model-invocable diagnostic skill is required.        |
| A provider key stopped working                  | Credentials are an install-time snapshot. Export the key, rerun the installer, restart Codex with the same environment.                                                                                |

## Development and Verification

```bash
node --check packages/codex/src/setup.js
npm test --workspace @omagents/omagents-codex
npm run test:eval -- --suite all
npm run cache:seal:offline
npm run pack:all
npm run test:packed
npm run test:browser
```

Verification history: the released 0.21.3 candidate passed local **Linux x64** formatting, unit,
pack, packed-install, and browser gates, and the tag-triggered publish workflow reruns the complete
release gate including browser verification with the default pinned **`chromium_headless_shell-1259`**
on Ubuntu. The current Unreleased integrated delivery also passed every local gate on **Linux x64
with Node v24.22.3 and the pinned `chromium_headless_shell-1260`**, including the real browser/Web UI
composition (`1 test / 1 pass / 0 fail`, all Host capability health records `ready`). Earlier blocked
attempts on Node v24.14.0/Chromium 1255 are historical only; this result does not claim macOS or
Windows browser verification.

## License

MIT — see [LICENSE](https://github.com/omagents/omagents/blob/main/LICENSE).
