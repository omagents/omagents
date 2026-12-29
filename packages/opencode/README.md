# @omagents/omagents

**Background subagents you can actually see — a live Job Board for OpenCode.**

[![npm version](https://img.shields.io/npm/v/@omagents/omagents.svg)](https://www.npmjs.com/package/@omagents/omagents)
[![OpenCode plugin](https://img.shields.io/badge/opencode-1.x%20%2B%202.x-8B5CF6)](https://opencode.ai)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

OmAgents for [OpenCode](https://opencode.ai) wraps OpenCode's own background execution in a
process-local Job Board, `/ps`, and `parallel_status`, so you can see what is still running, what
finished, and what actually happened. It never replaces native subagent execution: OpenCode V1
keeps `task(background: true)`, and OpenCode V2 keeps native `subagent(...)`. One install also adds
31 skills, the shared MCP catalog, and the automatic Search Proxy.

![OmAgents for OpenCode — a live Job Board for background subagents](https://raw.githubusercontent.com/omagents/omagents/main/docs/assets/opencode/opencode-package-cover.png)

## Install

```bash
npx @omagents/omagents
```

The installer adds `@omagents/omagents` to the `plugin` array of your `opencode.json` (project
config first, then global). Restart OpenCode afterwards. `@omagents/core` and the pinned
Superpowers dependency install automatically; do not install them separately.

By default the installer also writes `"websearch": false` into the resolved `opencode.json` when
that key is absent, so OpenCode 2.x's built-in `websearch` tool does not compete with the Proxy's
`websearch_search`/`websearch_fetch`. An explicit value is never overwritten; `--keep-websearch`
skips this default, and deleting the key restores the built-in tool. The setting is inert on
OpenCode 1.x, which has no built-in websearch tool.

Only `--help`, `--version`, and `--keep-websearch` are accepted. There is no positional host
argument.

**Still on OpenCode 1.x?** V1 support is a frozen compatibility bridge that is removed in the
first release published on or after **2027-05-01**. Follow the
[V1 → V2 migration guide](../../docs/migration/opencode-v1-to-v2.md) to upgrade before the
bridge disappears.

## 40-second demo

[![Watch the OmAgents for OpenCode demo](https://raw.githubusercontent.com/omagents/omagents/main/docs/assets/opencode/opencode-demo-poster.png)](https://github.com/omagents/omagents/raw/refs/heads/main/docs/assets/opencode/opencode-demo.mp4)

Recorded from the real OpenCode 2.5.1 TUI with the working-tree plugin, two background
subagents, and a real model route. Every frame is a `tmux` screen capture of the running
terminal, including its real colors — this is not a mock-up or a hand-authored animation.
([MP4](https://github.com/omagents/omagents/raw/refs/heads/main/docs/assets/opencode/opencode-demo.mp4) · [GIF](https://github.com/omagents/omagents/raw/refs/heads/main/docs/assets/opencode/opencode-demo.gif))

```text
> Start two background subagents. For each one, run `sleep 20; echo lane finished`…
  Both background subagents are running:
  - Audit MCP config — running
  - Review release notes — running
$ /ps
  | Alias | Agent   | Status  | Elapsed | Description          |
  | gen-1 | general | running | 9s      | Audit MCP config     |
  | gen-2 | general | running | 9s      | Review release notes |

  ↳ General finished · Audit MCP config
  ↳ General finished · Review release notes
$ /ps
  | Alias | Agent   | Status    | Elapsed | Description          |
  | gen-1 | general | completed | 24s     | Audit MCP config     |
  | gen-2 | general | completed | 24s     | Review release notes |
```

`/ps` is a human view. `parallel_status` is the authoritative, complete read of every retained
record, including full result and error detail.

## Why it exists

OpenCode already runs work in the background, but a busy session still needs an answer to
"which lanes are alive, which finished, and did they actually produce anything?" OmAgents adds
the durable layer without changing how OpenCode executes:

- **Native execution, observed.** V1 keeps `task(background: true)`; V2 keeps native
  `subagent(...)` and reads the real child session ID from the tool result. Jobs are never
  inferred from prompt text or inactivity.
- **A Board that tells the truth in this process.** OpenCode V2 keeps native lifecycle records
  in an in-memory Core `JobBoard`; a restart starts a fresh Board rather than pretending that an
  old record is still running. Legacy files are read-only history, and storage failures never
  block native `subagent`/`subagent_fork` admission.
- **Cancellation with a real lifecycle.** `cancel_task` asks the host to interrupt; only the
  host's settlement produces `cancelled`, `completed`, `failed`, or `interrupted`. Repeated
  cancellation returns current state instead of sending a second interrupt.

## What it adds

- **31 skills**: 16 OmAgents and 15 pinned Superpowers skills. V2 renders and registers from
  Core for the explicit OpenCode host. Both generations use Core's compact guided routing rather
  than the legacy full-body resident bootstrap, with coherent delegable work defaulting to subagents and trivial bounded actions staying on native tools;
  V1 also receives the documentation-path preference through its system prompt.
- **Parallel Job Board**: process-local records, live status injection, completion notices,
  native lifecycle reconciliation, `/ps`, `parallel_status`, idempotent `cancel_task`, and
  `read_artifact`. Each runtime owns its own in-memory Board; there is no Board Service, RPC
  mirror, profile tenure, or shared artifact root, and a second process is independent.
  `read_artifact` reads one authorized opaque artifact ID at a time (byte offsets, at most
  64 KiB per call, and the same not-found for missing and out-of-scope IDs). `research_dispatch`
  is registered only to return an explicit `unsupported` result: this host cannot prove the
  durable pre-start research barrier.
- **MCP catalog**: Context7, codegraph, agentmemory, GitHub (or grep.app without a token), and
  the automatic local Search Proxy. User configuration takes precedence and is never
  overwritten.
- **Automatic Search Proxy**: in `auto`, a local Proxy follows Exa → Keenable → You.com with at
  most one 30-second attempt per provider per call. Explicit `exa`, `keenable`, or `youcom`
  keep their direct endpoints and native tools. Eligible fallback can disclose the same query or
  URL to all three providers; explicit providers are single-provider opt-outs.
- **Python tooling**: a persistent base at `~/.venvs/omagents` with only `jinja2` installed
  automatically; project overlays are created on demand. See the `agents-python-tools` skill.

- **Native LSP tool (`lsp`)**: the shared Core engine, registered only when the workspace
  resolves a server from `~/.omagents/lsp.json` or a trusted-project `.omagents/lsp.json`;
  verified TypeScript 6.0.x and 7.1.x layouts are detected automatically, and language servers
  are user-installed. Reads are authorized inside the workspace and re-hashed at settlement;
  write actions return previews, and apply/rollback/recovery report `unsupported` unless the
  host proves a secure mutation capability and supplies a matching out-of-band grant.
  Secure document reads and secure mutation are Linux-only (`/proc/self/fd` descriptor-relative
  opens). Registration, status, and capabilities can still work wherever a server resolves, but
  navigation, hover, symbols, diagnostics verification, reload synchronization, and every edit
  preview or apply return `unsupported` on macOS and Windows instead of a pathname fallback.

Terminal state is not proof of process-tree reclamation, and a retried launch reuses its
recorded attempt instead of claiming exactly-once execution.

## Honest notifications

On released OpenCode 2.5.1, acknowledgment is heuristic and best-effort through the idle hook.
An outcome marked `injected` or acknowledged does not prove that the final request included it,
that the provider accepted it, that the model understood it, or that a human read it. The
adapter never claims more than the host can prove, and viewing the Board never acknowledges a
model notification.

## Update and remove

```bash
opencode plugin check                      # report available updates
opencode plugin update @omagents/omagents  # install the latest published version
```

To follow auto-updates, pin `@omagents/omagents@latest` in `opencode.json`; OpenCode checks at
startup and every 24 hours, reloads in place, and keeps the previous version running if a new one
fails to load. Remove the plugin entry from `opencode.json` and restart to uninstall.

## Troubleshooting

| Symptom                                    | Checks and action                                                                                                                                                                                                                  |
| :----------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plugin does not load                       | Confirm the entry exists in the resolved `opencode.json` (`opencode plugin check`), and restart OpenCode. In the OmAgents source checkout the project-local plugin wins over an installed copy by design; only one copy activates. |
| `/ps` reports "No background tasks"        | Ask for the Board in the current session, or call `parallel_status`. `/ps` is scoped to the current session's retained records.                                                                                                    |
| A job stays `running` after restart        | Reconciliation reads authoritative execution state; a job with no provable outcome remains active rather than claiming success. Inspect `parallel_status` details.                                                                 |
| Cancellation stays `cancelling`            | Wait for host settlement. Local descendants continue unless cancelled separately.                                                                                                                                                  |
| Wrong websearch tool is chosen             | Keep the installer's `"websearch": false` default, or set it yourself, and restart. `--keep-websearch` intentionally keeps OpenCode's built-in tool.                                                                               |
| Installation or MCP diagnostics are needed | Run `omagents-doctor` (add `--json` for structured health output). The standalone doctor/health CLI is read-only and offline by default; no model-invocable diagnostic skill is required.                                          |
| Python-backed skill cannot run             | Verify Python 3.11+ on PATH and follow the `agents-python-tools` skill. Only `jinja2` is automatic; optional tools are installed on demand.                                                                                        |

## Development and Verification

```bash
node --check packages/opencode/src/index.js
npm test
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
