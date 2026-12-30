# OmAgents

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![OpenCode Plugin](https://img.shields.io/badge/OpenCode-Plugin-blue)](https://opencode.ai)
[![npm version](https://img.shields.io/npm/v/@omagents/omagents.svg)](https://www.npmjs.com/package/@omagents/omagents)
[![npm downloads](https://img.shields.io/npm/dm/@omagents/omagents.svg)](https://www.npmjs.com/package/@omagents/omagents)
[![GitHub stars](https://img.shields.io/github/stars/omagents/omagents?style=social)](https://github.com/omagents/omagents/stargazers)

[English](README.md) | [简体中文](README.zh-cn.md) | [日本語](README.ja.md) | [한국어](README.ko.md) | [Türkçe](README.tr.md)

**Less ceremony. More capability.**

OmAgents extends **OpenCode**, **Codex**, **DeepSeek Harness (DSH)**, and **Pi** with **31 skills (16 OmAgents + 15 Superpowers)**, MCP integrations, durable background jobs, adaptive Deep Research, and Python tooling. A shared Core package keeps state and host-neutral behavior consistent.

- **Native by default.** Host tools, subagents, and interfaces stay in charge—no second agent loop, second LLM router, or mandatory methodology.
- **Deterministic where it counts.** Code owns state, budgets, leases, and validation; the model judges semantics and narrative.
- **Capability without prompt sprawl.** Compact guided routing and Board/state context stay small; full skills and large MCP schemas load on demand.

---

## Installation

Choose the package for your host. The installer takes no host positional argument.

```bash
# OpenCode
npx @omagents/omagents

# Codex
npx @omagents/omagents-codex

# DeepSeek Harness
dsh plugin --profile web add @omagents/omagents-dsh

# Pi
npx @omagents/omagents-pi
```

Restart the host after installation. `@omagents/core` is installed automatically as a dependency; **do not install it separately as a plugin**. The current release candidate aligns all five packages at **0.32.0**.

Python 3.11+ must be available on PATH for Python-backed skills. DSH requires Node.js `^24.22.3 || >=26.13.1` and DSH `>=0.4.0-rc.1 <0.4.1-0`. Pi requires Pi `>=1.10.0 <2`. There is no per-profile Board Service or separate Board runtime: OpenCode and DSH use process-local Boards, while Pi stores each parent Session's events in its own host process.

## Support Matrix

| Host or role                          | Package                    | Installation                                          | Skills                                          | Background execution and recovery                                                                                                                        | Management surface                                                                      |
| :------------------------------------ | :------------------------- | :---------------------------------------------------- | :---------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------- |
| **OpenCode 1.x and OpenCode 2.x**     | `@omagents/omagents`       | `npx @omagents/omagents`                              | **31**: 16 OmAgents + 15 Superpowers            | V1 uses `task(background: true)`; V2 uses native `subagent(...)`, which is always background. Process-local Core Job Board, completion delivery, and recovery. | `/ps`, `parallel_status`, `cancel_task`, parent-context results, and OpenCode TUI state |
| **Codex**                             | `@omagents/omagents-codex` | `npx @omagents/omagents-codex`                        | **31**: 16 OmAgents + 15 Superpowers            | Codex-native subagents. The OpenCode parallel engine and DSH Web Job Board are not installed.                                                            | Codex-native interface and skills                                                       |
| **DeepSeek Harness (DSH)**            | `@omagents/omagents-dsh`   | `dsh plugin --profile web add @omagents/omagents-dsh` | **31**: 16 OmAgents + 15 Superpowers            | Native asynchronous `subagent` lifecycle, process-local Board, cancellation, recovery, `/ps`, `parallel_status`, and `cancel_task`                         | Authorized Remote `watchJobs` stream plus a native React Web Job Board                  |
| **Pi**                                | `@omagents/omagents-pi`    | `npx @omagents/omagents-pi`                           | **31**: 16 OmAgents + 15 Superpowers            | Real background `pi` child sessions through a Session-local Core Job Board, persisted at `sessions/<parentSessionId>/board.jsonl`, with cancellation and restart recovery | `/ps`, `parallel_status`, `cancel_task`, and parent-context outcomes                    |
| **Shared library, not a host plugin** | `@omagents/core`           | Automatic dependency; no separate user install        | Shared skill definitions and Superpowers assets | Host-neutral execution state, persistence, MCP resolution, research assets, and Python environments                                                      | No standalone UI                                                                        |

All host packages depend only on the aligned Core version, never on another host package.

**OpenCode 1.x is frozen.** Upstream stopped shipping it (last release `v1.19.6`, 2026-11-17) and its installer now offers the upgrade to OpenCode 2, which cannot load V1 plugin code. OmAgents keeps the dual entry point only so 1.x users keep working, adds no V1-only features, and removes that support in the first release published on or after **2027-05-01**.

## Updating

OmAgents for OpenCode follows OpenCode's plugin update rules.

- The installer records the plugin by its bare package name (`@omagents/omagents`). A bare name stays on the version OpenCode installed; it never updates itself, and rerunning `npx @omagents/omagents` only refreshes configuration (including the `websearch` default), not the installed plugin.
- Check and install updates manually at any time:

  ```bash
  opencode plugin check                      # report available updates
  opencode plugin update @omagents/omagents  # install the latest published version
  ```

- To update automatically — checked at startup and every 24 hours, reloaded in place, with the previous version kept running if a new one fails to load — follow a version in `opencode.json`:

  ```json
  { "plugins": ["@omagents/omagents@latest"] }
  ```

  A version range such as `@omagents/omagents@^0.17` follows matching versions only. Restart OpenCode after editing the entry.

- Codex, DSH, and Pi are updated by rerunning their installers: `npx @omagents/omagents-codex` refreshes the copied Search Proxy and the provider/credential snapshot, `dsh plugin --profile web add @omagents/omagents-dsh` refreshes the DSH bundle row, and `npx @omagents/omagents-pi` refreshes the Pi package entry in `~/.pi/agent/settings.json`.

## Prompt Cache Compatibility

Caching is handled by the host's AI layer and the model route; OmAgents only controls where its own per-turn content sits. This table records that placement, not measured savings.

| Host         | Token cache optimization | Per-turn OmAgents content                     | Placement                                                            |
| :----------- | :----------------------- | :-------------------------------------------- | :------------------------------------------------------------------- |
| **OpenCode** | ✅                       | Job Board text part                           | Front of the last user message; earlier history stays byte-identical |
| **DSH**      | ✅                       | Runtime-context snapshot (fixed note + Board) | Its own final user message, committed only when the content changes  |
| **Pi**       | ✅                       | Job Board note                                | Final user turn, or appended after a tool result                     |
| **Codex**    | —                        | None                                          | Static skills and MCP configuration generated at install time        |

✅ means OmAgents' per-turn content does not invalidate an already cached history prefix. It is not a promise of a cache-hit rate, token saving, or cost reduction on any route.

## On-demand Loading

OpenCode, DSH, and Pi keep large catalogs out of the resident prompt while retaining compact guided routing and current Board/state guidance. Codex instead receives static skills and MCP configuration at install time; it has no per-request OmAgents routing contract or Job Board.

- **Skills:** every host receives the same 31 skills. DSH registers native skill providers and Pi registers its native lazy catalog through `resources_discover`; both advertise each skill's name, description, and absolute path first and load the rendered `SKILL.md` body only when the model selects it. The full `using-superpowers` workflow is never resident. Pi also omits its materialized copy of any skill already provided by a higher-priority user-level skill directory, or by a project directory in a trusted project, so Pi keeps that skill without a collision warning.
- **MCP tools:** built-in servers register through each host's native MCP support. DSH marks large catalogs (`agentmemory`, `github`) as `on-demand`, so their schemas stay out of every agent tool list until `mcp__<server>__load_tools` is called; small research-critical servers stay eager. Pi exposes the same catalog as `mcp__<server>__<tool>` and declares server-level `exposure` (`deferred` for the two large catalogs, `direct` otherwise).
- **Python:** only `jinja2` is automatic, but provisioning follows the host. OpenCode starts the persistent base nonblocking during plugin setup on V2 and provisions it during `session.created` on V1; DSH waits until a selected skill body references the base interpreter; Pi starts it on `session_start` without blocking the first session. Codex uses its generated SessionStart provisioning hook. Project overlays are created only when a project asks for them.
- **Routing contract:** OpenCode, DSH, and Pi inject a compact Superpowers and OmAgents contract per provider request. It offers guided routing without embedding full skill bodies or imposing a mandatory workflow; direct use of native tools remains the default. For Pi coexistence with upstream Superpowers, OmAgents carries the stable upstream marker so upstream yields, and removes a legacy full bootstrap if upstream ran first. The result is one compact contract, not simple marker-based skipping.
- **Parallel delegation:** Core policy sizes useful, ready independent problem domains instead of files, avoids redundant scouting, batches same-shape edits, and requires complete owner briefs and risk-based verification. Pi children inherit the caller's model and thinking level; follow-up uses a new attempt in the same persisted lane, resuming when idle or queueing while active, and joins happen at dependency or synthesis barriers.
- **Pi Job Board:** `subagent` starts a real `pi` child process and returns a Job Board ID immediately. Terminal outcomes are injected once as `injected`; Pi has no acknowledgement boundary, so OmAgents never claims `acknowledged`.

## Language-Neutral Skill Routing

All 31 skills keep the same capability boundaries on every host; no locale-suffixed skill documents or language-specific catalog variants exist. Core applies one effective-description overlay before discovery and rendering while preserving upstream Superpowers bodies and resources; contributors never edit `node_modules/superpowers`. Every effective description must use the declared `Use`/`Trigger` grammar and fit within 320 JavaScript UTF-16 code units.

The [routing and evidence guide](docs/skill-routing.md) separates structural Office edits (`officecli`) from explicit Python workflows or unsupported evaluation (`agents-python-tools`), read-only audits from refactoring/deletion/cleanup, requirements discovery from planning and execution, review requests from received feedback, release gates from completion checks, and code debugging from Superpowers session diagnosis.

Static corpus validation checks declarations, not model behavior. Live observations require fresh sessions, actual skill-load events, and active path/hash evidence. The original incident was not reproduced, so no causal routing improvement is claimed. Pi shadow warnings mean the Core copy is inactive—not that the winning user copy is missing or stale—and never authorize user-skill mutation.

## Highlights

| Feature                     | What it provides                                                                                                                    |
| :-------------------------- | :---------------------------------------------------------------------------------------------------------------------------------- |
| **Loop Engineering**        | Durable task queues, retries, verification, and resumable state for iterative skills                                                |
| **Superpowers**             | Brainstorming, TDD, systematic debugging, plans, code review, worktrees, and verification                                           |
| **Deep Research**           | Bounded `auto`/`quick`/`standard`/`deep` modes, lease-safe resume, source-backed evidence, deterministic audits, and Jinja2 reports |
| **Parallel Execution**      | Host-native background agents with a shared Core execution model on OpenCode, DSH, and Pi                                           |
| **Durable Job Board**       | Session/process-local ownership, scoped `read_artifact` access, typed result identity, and explicit interrupted/unsupported states              |
| **DSH Web Job Board**       | Native React filters, details, notification state, confirmed cancellation, reconnect, and health displays                           |
| **Pi Background Subagents** | Real `pi` child processes, immediate Job Board IDs, cancellation escalation, and restart reconciliation                             |
| **Built-in MCPs**           | agentmemory, codegraph, context7, websearch/keenable/youdotcom, and github/grep_app                                                 |
| **Python Tooling**          | Persistent agent base and on-demand project overlays without modifying an existing project `.venv`                                  |
| **Document and Web Tools**  | MarkItDown conversion, OfficeCLI documents, and Playwright scraping                                                                 |
| **Code Intelligence**       | Shared native `lsp` tool (Codex: `mcp__lsp__lsp`) with preview-first edits, codegraph through MCP, and AST-aware search/rewrite     |
| **Hyperplan and Refactor**  | Risk-adaptive plan review with 0-3 useful independent reviewers and evidence-bound behavior-preserving refactoring                  |

## Python Environments

Only `jinja2` is automatically provisioned in the persistent agent base. Optional Python tools such as MarkItDown and Playwright are installed **on demand** when their skills need them; they are not part of automatic setup. Project dependencies use an on-demand overlay and never require modifying an existing project `.venv`.

Use the `agents-python-tools` skill for environment selection, cross-platform paths, and CLI instructions. Project commands are implemented by `packages/core/hooks/project-venv.js` in this repository. Neither the base nor a project environment is automatically deleted.

A base environment is created from the concrete interpreter, not a version-manager wrapper, so a nix/Homebrew upgrade cannot silently repoint an existing environment at a different Python. When that has already happened, the next Python-using request repairs the interpreter link in place from `pyvenv.cfg`; if it cannot, it returns the exact recreate command instead of a bare `No module named pip`. `omagents-pi-doctor` reports the same drift. Pi also keeps startup quiet: a degraded state (in-memory Job Board, a failed skill or MCP server, Python provisioning) appears as an `omagents` footer chip and in `/ps`, never as a line printed above the TUI.

## Loop Engineering and Deep Research

Small bounded tasks stay direct. Deep Research uses run-scoped queues, while code-maintenance mutation modes create durable batches only when a validated plan sets `plan.campaign.required` for a genuinely large campaign. Queue state persists in `.omagents/loops/<skill>/tasks.json` across context clearing. `init` only creates a new queue and refuses to overwrite one; `ensure --plan` binds resume to exact plan bytes without resetting outcomes. A spent `maxAttempts` budget stops new selection until an explicit user-reviewed increase, while `maxTasks` only bounds later additions; completed evidence remains intact. `next` reads but never claims a row, so trusted mutation batches stay serialized per project root.

Structured failures distinguish `transient` from `permanent`, `interrupted`, and `cancelled`; only transient failures with a new hypothesis or evidence requeue, and a repeated failure key blocks no-progress work early. Legacy string failures still block after three total attempts. `complete --evidence` requires exact plan identity, matching result bytes, and verified same-operation evidence. `status --json` separates `noPending`, `allRowsCompleted`, and `allRowsVerified`: an empty queue, blocked rows, or `next = null` is not success; a successful evidence campaign has `allRowsVerified: true`. Shared code-maintenance tooling validates typed findings and runs declared checks with exact argv, preserved logs and hashes, and fail-closed results; lint-only evidence is not proof of behavior preservation.

Deep Research uses `--workspace <dir>` only for public deliverables. Plans, raw findings, checkpoints, derived artifacts, provenance, and run-scoped queues live under `.omagents/deep-research/<run-id>/`. New runs reject a workspace that would contain that internal state; legacy workspaces remain readable and resumable without automatic migration. Jinja2 templates live in `packages/core/skills/deep-research/templates/`; there is no root-level `templates/` directory.

### Adaptive Research Modes and Evidence

`--mode auto` selects `quick` for explicit `quick`/`brief`/`simple`/`fact[-\s]?check` requests, `deep` for explicit `deep dive`/`exhaustive`/`comprehensive`/`multi[-\s]round`/`full research` requests, and `standard` otherwise; an explicit mode always wins. Every mode has hard, validated budgets:

| Budget                          | `quick` | `standard` |  `deep` |
| :------------------------------ | ------: | ---------: | ------: |
| Items / initial tasks           |   1 / 1 |      6 / 6 | 24 / 24 |
| Sources per task                |       2 |          4 |       8 |
| Concurrent children             |       1 |          3 |       6 |
| Search / fetch calls per task   |   3 / 2 |      8 / 6 | 16 / 12 |
| Seconds per evidence assignment |     300 |      1,800 |   7,200 |
| Default gap rounds              |       0 |          1 |       3 |

Landscape discovery and current-year search guidance run only when the query needs discovery or currency; quick never starts discovery automatically. `--discover` forces discovery and `--skip-pre-research` suppresses it. Stable historical or architectural questions do not gain an automatic year filter.

Dispatch leases retain task, attempt, dispatch, and native-job identity so resume returns the existing lease instead of redispatching duplicate work. Only an observed authoritative `failed`, `interrupted`, or `cancelled` outcome can be explicitly requeued, with a new dispatch ID and incremented attempt; `completed` and `no_evidence` are not failed work.

A task completes only with source-backed usable evidence or an explicit `no_evidence` outcome containing attempted queries, a reason, and validated search/fetch/elapsed `usage` within budget. A deterministic audit checks evidence before synthesis, and final validation checks citations, required sections, chart blocks, and checkpoint/run identity afterward. The parent model—not string comparison—judges semantic conflicts, source independence, and additional gaps.

### Trusted Research Dispatch

Pi also exposes the trusted research path as native tools: `research_create_run` registers an exact run identity inside the current project root, `research_seal_run` seals the canonical plan bytes, `research_dispatch` starts one immutable action on a keyed background child, and `research_status` reads registration and attempt state without starting work. Completion export revalidates findings and evidence before trusted ingestion records a typed result with a deterministic artifact identity; a repeated dispatch reuses its original attempt, and only an authoritative terminal outcome can open a new generation. OpenCode and DSH expose `research_dispatch` only as an explicit `unsupported` capability, because their model-invoked subagent surfaces cannot prove the durable pre-start barrier; the ordinary deep-research workflow above is unchanged.

Trusted registered reads are Linux-only where they pin evidence and sealed plan bytes through descriptor-relative ancestor reads: the JavaScript reader requires Linux `/proc/self/fd`, and Python registered reads fail closed where ancestor pinning is unavailable, including Windows. On macOS and Windows the trusted registered path therefore returns `unsupported`; registration/status can still report existing state, but completion ingestion that needs a pinned read stays unavailable. Legacy non-registered deep-research keeps its single-FD fallback and is unchanged.

### Board Ownership and Scoped Results

Board ownership is deliberately scoped rather than profile-global. OpenCode V2 and DSH each keep a process-local in-memory Core `JobBoard`; native `subagent`/`subagent_fork` admission remains available even when legacy storage is corrupt or unavailable, and DSH Remote/React retain their existing wire behavior. Pi persists one independent event log per parent Session at `<config-dir>/omagents/sessions/<parentSessionId>/board.jsonl`, with child sessions and transcripts beside it. A live `session.lock` makes a second Pi process opening that same parent Session read-only; a dead or unreadable lock is taken over automatically. An unwritable config directory uses an ephemeral in-memory Board without durable continuation. Startup reconciliation is Session-local and fail-open: jobs without a live PID become `interrupted`, terminal jobs never become running again, and queued prompts are never replayed. There is no Board Service, profile tenure, `recovery_required` repair flow, or online migration of legacy files. Research keeps its run-scoped sealed-plan and authorization boundaries.

A result can reference artifacts by opaque ID, read through `read_artifact` on OpenCode, DSH, and Pi: offsets are byte-based, one call returns at most 64 KiB, every call re-checks job scope, and missing and out-of-scope IDs return the same not-found. A typed result is identified by a content hash, so a new payload with the same summary is delivered again, and a legacy summary never overwrites it. Terminal state is not proof that a process tree was reclaimed: Pi records the direct leader's evidence and keeps descendant status `unknown`.

### Code Intelligence (LSP)

One shared Core LSP engine backs every host: the native `lsp` tool on OpenCode, DSH, and Pi, and `mcp__lsp__lsp` on Codex. It provides `diagnostics`, `definition`, `type_definition`, `implementation`, `references`, `hover`, `symbols`, `status`, `capabilities`, and `reload`, plus the preview-first edit actions `format`, `rename`, `rename_file`, `code_actions`, and the durable `recovery` inspection. Requests never carry a principal, root, or grant: authority comes from the host session.

Servers come from `~/.omagents/lsp.json` (user) or `<project>/.omagents/lsp.json` (trusted project only, with an approved command). Verified TypeScript 6.0.x and 7.1.x layouts are detected automatically. The language server itself is always user-installed, never downloaded, and a workspace that resolves no server gets no tool and no process. Reads are authorized inside the workspace and re-hashed at settlement, so a stale answer is reported instead of invented.

Every write action returns a preview with an apply token. Applying additionally requires a host-issued grant bound to that exact preview and a host-proven secure mutation capability; without both, apply, rollback, and recovery return `unsupported` without touching the workspace, and there is no path-based fallback.

Registration, `status`, and `capabilities` can be available wherever a server resolves. Actions that must read or re-hash workspace documents — navigation, hover, symbols, diagnostics verification, reload synchronization, and every edit preview or apply — require descriptor-relative secure reads, which the JavaScript engine provides only on Linux (`/proc/self/fd`); on macOS and Windows those actions return `unsupported` rather than falling back to a pathname check. Applying edits additionally requires the Linux-only secure mutation primitive and an out-of-band grant. Codex reaches the same engine through a stdio MCP server copied into its plugin cache, and exposes the tool only when the host explicitly attests that one stdio connection serves exactly one session with a session role and a canonical workspace root. The default installer supplies no such evidence, so Codex stays fail-closed until the host provides it.

## Skills and MCP Servers

The 16 OmAgents skills are:

`deep-research`, `privilege-escalation`, `agents-python-tools`, `markitdown-converter`, `officecli`, `playwright-web-scraping`, `init-deep`, `remove-ai-slops`, `remove-deadcode`, `github-triage`, `tech-debt-audit`, `ast-grep`, `work-with-pr`, `pre-publish-review`, `hyperplan`, and `refactor`.

Diagnostics use deterministic standalone doctor/health CLIs: `omagents-doctor` for OpenCode, `omagents-codex-doctor` for Codex, `omagents-dsh-doctor` for DSH, and `omagents-pi-doctor` for Pi. They are read-only and offline by default, `--json` emits structured health output, and DSH also accepts `--runtime-health <path>` for exported native health. Every report's `health` map uses `ready`/`degraded`/`unknown` with bounded `code`/`reason`/`remediation` diagnostics; unproven capabilities stay `unknown`, and health/doctor text removes physical paths, URIs, and credential values. Pi exposes the same map through `parallel_status`, while DSH includes it in `parallel_status` and `/ps`; no model-invocable diagnostic skill is required. Native background execution, `/ps`, `parallel_status`, `cancel_task`, the shared `lsp` tool, and codegraph through MCP remain available directly without a dedicated routing skill.

Superpowers contributes 15 additional process skills. Core renders shared skills for `opencode-v1`, `opencode-v2`, `codex`, `dsh`, and `pi`, using complete host-specific overrides where control flow differs. For Superpowers skills, every `docs/superpowers` documentation root is rendered as `docs`, preserving all following directories (for example, `docs/specs/` and `docs/plans/`). Every rendered Superpowers skill also carries a documentation-path note: a legacy pre-flattening tree in a project is read-only history, so new documents always go under the flattened `docs/` paths. Existing documents are never migrated, moved, or deleted automatically. OpenCode V2, DSH, and Pi use native `subagent` semantics without a `background` argument.

<!-- prettier-ignore -->
| MCP                   | Type                                      | Behavior                                                                                                      |
| :-------------------- | :---------------------------------------- | :------------------------------------------------------------------------------------------------------------ |
| `agentmemory`         | Local                                     | Session memory and audit                                                                                      |
| `codegraph`           | Local                                     | Codebase symbol graph and exploration                                                                         |
| `context7`            | Local                                     | Documentation search through `@upstash/context7-mcp`                                                          |
| `websearch`           | Local in `auto`; remote in explicit `exa` | Automatic `Exa → Keenable → You.com` Proxy, or direct hosted Exa anonymously/authenticated with `EXA_API_KEY` |
| `keenable` | Remote                                    | With the `keenable` provider, keyed private MCP or the keyless public endpoint                                |
| `youdotcom`           | Remote                                    | With the `youcom` provider, keyed `https://api.you.com/mcp` or keyless `https://api.you.com/mcp/free`         |
| `github` / `grep_app` | Remote                                    | GitHub Copilot MCP with a token; otherwise public code search through `mcp.grep.app`                          |

User-defined MCP configuration takes precedence over built-in registrations.

## Search Providers and Optional API Keys

```bash
export OMAGENTS_SEARCH_PROVIDER="auto"  # default; use "exa", "keenable", or "youcom" for a direct-only provider
export EXA_API_KEY="your-exa-key"
export KEENABLE_API_KEY="your-keenable-key"  # optional
export YDC_API_KEY="your-youcom-key"  # optional
export CONTEXT7_API_KEY="your-context7-key"
export GITHUB_TOKEN="your-github-token"
```

- **`OMAGENTS_SEARCH_PROVIDER`**: supports `auto`, `exa`, `keenable`, and `youcom`; `auto` is the default when unset or empty. Credentials never switch the provider, and unsupported values fail explicitly.
- **`EXA_API_KEY`**: authenticates hosted Exa through `x-api-key`; without it, the same endpoint works anonymously. This applies to the automatic Proxy and to explicit direct Exa registration.
- **`KEENABLE_API_KEY`**: optional for automatic fallback and explicit `keenable`. With a key, Keenable uses `https://api.keenable.ai/mcp` through `X-API-Key`; without one, it uses the keyless `https://api.keenable.ai/mcp-public`. The public tier allows 1,000 requests/hour and 10 requests/second per IP and logs search queries or fetched URLs and prompts, plus IP, user agent, and `X-Keenable-Title`. For Codex, a configured key is written to `.mcp.json` like Exa's.
- **`YDC_API_KEY`**: optional for automatic fallback and explicit `youcom`, whose direct registration is named `youdotcom`. With a key, You.com uses `https://api.you.com/mcp` through `Authorization: Bearer <YDC_API_KEY>`; without one, it uses keyless `https://api.you.com/mcp/free` with no Authorization header or OAuth flow. The [official You.com MCP documentation](https://you.com/docs/agents/mcp-server#choose-your-setup) advertises **100 queries/day** for the keyless endpoint. Keyless means no account credential, not anonymous network traffic or an absence of provider logging.
- **`CONTEXT7_API_KEY`**: optional rate-limit credentials for the local `@upstash/context7-mcp` server.
- **`GITHUB_TOKEN`**: enables the GitHub Copilot MCP. Without it, OmAgents uses `mcp.grep.app` for public code search.

In `auto`, one local `websearch` Search MCP Proxy initially follows **Exa → Keenable → You.com**: it tries Exa first and makes at most one Keenable attempt after a fallback-eligible Exa failure, then at most one You.com attempt after a fallback-eligible Keenable failure. After a fallback-eligible Exa failure, the same Proxy process uses **Keenable → You.com → Exa** for every later call, including calls from other sessions sharing that process. Recreating the Proxy (normally by restarting the host service) restores the initial order; this state is memory-only and has no cooldown. Successful empty results, authentication or permission failures, invalid parameters, explicit non-retryable failures, and caller cancellation never fall back or change the order. Each provider receives at most one attempt per call, bounded at 30 seconds per backend attempt, including lazy initialization and the tool call. A full three-attempt call therefore has an approximate 90-second backend upper bound, excluding small local processing time.

The Proxy exposes generic `search` and `fetch` tools; `fetch` accepts exactly one `http` or `https` URL. OpenCode 1.x names them `websearch_search` and `websearch_fetch`; OpenCode 2.x exposes MCP tools through Code Mode as `tools.<server>.<tool>`, so they appear as `tools.websearch.search` and `tools.websearch.fetch`; Codex and DSH name them `mcp__websearch__search` and `mcp__websearch__fetch`. Explicit `exa`, `keenable`, and `youcom` retain their direct registrations and native provider tool names; direct You.com uses `youdotcom` with `you-search` and `you-extract`, which become `tools.youdotcom.you-search` and `tools.youdotcom.you-extract` under OpenCode 2.x Code Mode.

On a You.com attempt, generic search maps to `you-search`: it forwards `query` unchanged and maps `maxResults` to `count` (default 10, range 1–50). Generic fetch passes only `url` to `you-extract`, using the common keyed/keyless subset. You.com has no direct equivalent for `objective` or `maxCharacters`; the Proxy omits them only for that attempt, without local query rewriting or response truncation. Exa and Keenable success metadata remains unchanged. A You.com success after two eligible failures reports `provider: "youcom"`, retains `fallback` for the first failure, and adds ordered `fallbacks` metadata plus one readable `Fallback` line per prior eligible failure.

**Built-in OpenCode websearch:** OpenCode 2.x also ships its own `websearch` tool, whose name resembles the Proxy's routed tools (`websearch_search` and `websearch_fetch` on OpenCode 1.x, `tools.websearch.search` and `tools.websearch.fetch` on OpenCode 2.x); agents can pick the wrong one, and the built-in tool has no OmAgents failover. The installer therefore writes `"websearch": false` into the resolved `opencode.json` whenever that key is absent, removing the built-in tool so the Proxy's routed tools are the only websearch. An explicit `websearch` value is never overwritten, `--keep-websearch` skips this default, and deleting the key (or setting it back yourself) restores the built-in tool after a restart. OpenCode 1.x has no built-in websearch tool, so the setting is inert there. OpenCode's `webfetch` is unaffected.

**Privacy and opt-out:** automatic fallback can disclose the same search query or optional objective to Exa, Keenable, and You.com. In particular, a fallback-eligible Exa failure can send the same search query to Keenable, including its public-tier logging when no Keenable key is configured; an eligible Keenable failure can then send the query to You.com. You.com does not receive `objective` as a native argument, but earlier providers may have received it. Select explicit `exa` to retain direct Exa behavior and prevent automatic fallback; explicit `keenable` and `youcom` are also single-provider opt-outs that bypass the Proxy. Only calls through the built-in Proxy have this failover guarantee: native host web tools are outside it (the plugin cannot disable them at runtime; for OpenCode, the installer instead removes the built-in `websearch` tool from the toolset as described above), and a user-defined `websearch` or `youdotcom` MCP remains user-owned, takes precedence, and is not wrapped.

**Codex install timing:** Codex snapshots provider and credential configuration when the installer runs. Set the environment before installation. After changing the provider or keys, including `YDC_API_KEY`, rerun the installer—for example, `OMAGENTS_SEARCH_PROVIDER="keenable" npx @omagents/omagents-codex`—then restart Codex with that environment. Reinstallation refreshes the copied Proxy and replaces stale provider entries and credentials.

For Codex, Bearer environment indirection is scoped by MCP server owner: `github` uses `bearer_token_env_var = "GITHUB_TOKEN"`, while direct `youdotcom` uses `bearer_token_env_var = "YDC_API_KEY"` instead of serializing the Bearer secret. For the automatic local Proxy, configured `YDC_API_KEY` remains a stdio `env` value in `.mcp.json`. The Codex plugin `.mcp.json` contract has no equivalent indirection for Exa's `x-api-key`, Keenable's `X-API-Key`, or Context7's stdio `env`, so configured Exa, Keenable, and Context7 values are written to that file. On platforms that honor POSIX modes, the installer creates private directories with mode `0700` and writes or rewrites `.mcp.json` with mode `0600`.

## OpenCode V2 Job Board Delivery

OpenCode V2 keeps `pending` and previously `injected` outcomes eligible for primary-context delivery until heuristic idle acknowledgement, so an unacknowledged outcome can repeat across primary contexts. Genuine late result/error backfill reopens the notification even after acknowledgement. Delivery is best-effort: duplicates are possible after a crash or other uncertain delivery, and acknowledgement does not prove model comprehension or exactly-once delivery. Use `parallel_status` for the authoritative complete read of all retained records; the prompt preview is not a replacement.

## DSH Job Board Behavior

The DSH package installs a complete Host and Web Client, not a skills-only plugin. The Web Job Board consumes revisioned whole-set Remote frames, starts with a fresh baseline after reconnect, and does not poll running jobs. It provides all/running/attention/finished filters, result and error details, notification state, cancellation confirmation, stale/permission/degraded views, and DSH theme integration.

Cancellation acceptance is not confirmed termination. Local interruption stops the child's **current turn**, and its **descendants continue** unless cancelled separately. **External one-shot** runs stop permanently and **cannot resume**. Viewing details in the UI never acknowledges a model notification.

On restart, DSH starts with an empty process-local Board and tracks only the new runtime; during a runtime it reconciles active jobs against authoritative host state. Missing or unreadable outcomes become `interrupted` only when **no active run is authoritatively observable**, never fabricated successes. An observed **active external** run remains active on a **cold session-not-found** instead of being misclassified as interrupted. Remote access is limited by the active DSH profile and authorized parent-session scope. See the [DSH package guide](packages/dsh/README.md) and [Job Board guide](packages/dsh/docs/job-board.md) for UI, cancellation, recovery, authorization, security, and troubleshooting details.

## Pi Job Board Behavior

The Pi package registers `subagent`, `subagent_fork`, `send_message`, `subagent_log`, `wait_for_jobs`, `parallel_status`, `cancel_task`, `/ps`, `/agents`, `/send`, and `/goal`. Each `subagent` call starts an independent `pi` child process with `OMAGENTS_PI_ROLE=subagent` and returns immediately, so one assistant message can start several lanes. A durable lane is a persistent child session made of separate attempts: `send_message` resumes an idle lane or queues the next attempt, while `subagent_fork` inherits only completed parent turns; there is no mid-turn steering. Records persist at `<config-dir>/omagents/sessions/<parentSessionId>/board.jsonl`, where the config directory is `PI_CODING_AGENT_DIR` or `~/.pi/agent`. It also registers `subagent_log` for bounded authorized transcript slices, adds a short failure trace to failed jobs' Board notes and `wait_for_jobs`, and shows non-modal live activity above the TUI editor; `/ps <job-id>` opens lane detail and `/ps history <job-id>` opens its transcript overlay, with no pin mode. The live strip above the editor lists what is running right now: parent tool calls that take longer than 300 ms and background lanes share a strip sized from the terminal height (about 40%, at least four rows) with running rows first, in aligned glyph/name/elapsed columns with a spinner and stable ellipsis truncation. A running `wait_for_jobs` collapses into one `N lanes · N running · N done` row and hides the lane rows it covers, and tool rows leave the moment the call ends. Completed lanes show a static last tool and final assistant message only while there is spare room, then clear after Board-note delivery or on the next main turn while `/agents` and `/ps` retain history. While a parent run is active but no tool or lane row is visible, the same area shows one short English `Tip:` line about Pi/OmAgents commands and capabilities, rotating every 15 seconds in shuffled order without immediate repeats. Live or retained activity replaces tips immediately, tips emit no model context, and `agent_settled` hides the widget and stops its timer so a fully idle session shows nothing; both modes reserve a trailing blank line above the editor. `wait_for_jobs` and `parallel_status` tool rows render compact aligned tables with `└` hints and hanging-indent expansion instead of raw wrapped text. Transcripts are bounded derived artifacts (raw stdout/stderr artifacts remain canonical), live activity is process-local, and completed trusted-research jobs keep transcripts in memory only. Sessions live under `omagents/sessions/<parentSessionId>/subagents/` as plaintext sensitive data with no automatic GC; resume inherits the original session cwd, research/degraded Boards remain `pi --mode json -p --no-session` and non-continuable, and cleanup uses Pi's session picker **All** view.

`/goal <task>` explicitly starts a Session-local unattended goal with delegated-work instructions; `/goal status` and `/goal cancel` inspect or stop it. Unfinished goals continue at `agent_before_settle` with an audit prompt, capped at 64 continuations and stopped by an identical no-progress response. Only one standalone directive on the final nonempty line of a completed assistant outcome counts; negations, quoted examples, conflicting markers, tool output, and user text are ignored. Aborted goals cancel; failed outcomes, budget exhaustion, and no-progress pause safely; session replacement and shutdown clear the goal, so children and forks never inherit it. With active Board lanes, a TUI goal settles without consuming continuation budget and resumes through the normal wake-on-idle path; non-TUI waiting uses wait_for_jobs. Forked goal entries are removed, and any compaction referencing them becomes self-retaining. Ordinary sessions never auto-continue.

`wait_for_jobs` blocks on the current session's jobs with a default 120000 ms timeout and returns `settled`, `timeout`, `aborted`, or `no-active`; a timeout is not a child failure. Board changes and a 15-second heartbeat update the tool row through partial results, which never enter the conversation; result bodies still arrive through the Board note. Aborting the wait never cancels children. Use it for an explicit join, or end a TUI turn and let wake-on-idle resume the workflow. Native `agent_start`/`agent_settled` tracking sends one deduplicated lightweight `omagents-board-wakeup` only to an idle TUI parent with pending outcomes; it contains aliases/states, never result bodies. Busy or waiting parents use the ordinary Board note, while non-TUI sessions and startup reconciliation never auto-wake. `sleep` polling is always prohibited.

The actual child outcome determines completion; inactivity alone never marks a task complete. A child with no output for the explicit `OMAGENTS_PI_TASK_TIMEOUT_MS` deadline (default one hour; the deadline re-arms on output; non-positive disables) is recorded as `failed` with `CHILD_TIMEOUT`: the deadline sends `SIGTERM`, then `SIGKILL` follows five seconds later. Cancellation sends `SIGTERM`, escalates to `SIGKILL` after five seconds, and remains `cancelling` until the child exits; admission alone is not `cancelled`. Each parent Session owns a live-PID `session.lock`; a second live Pi process opening that Session is read-only and cannot mutate or continue lanes, while a dead or unreadable lock is taken over automatically. If the config directory is unavailable, Pi uses an ephemeral in-memory Board without durable continuation. A parent restart reconciles unfinished jobs to `interrupted`; OmAgents never reattaches to an old process or infers success. Pi has no acknowledgement boundary, so terminal outcomes are injected once and stay `injected`; `parallel_status` is the authoritative complete read.

## Pi Session and File History

Pi supports opt-in joint conversation and file transitions through `OMAGENTS_PI_FILE_HISTORY=1`. Managed `/tree`, `/fork`, `/clone`, and `/resume` restore both the conversation position and the Git worktree state; `/new` records a fresh baseline, and there is no files-only restore, `/rewind`, or model tool. Snapshots are stored in a private per-worktree bare Git repository under `<config-dir>/omagents/file-history/<workspace-id>/snapshot.git`, with bindings in hidden Pi custom entries and fork lineage; the user repository's HEAD, index, refs, stash, and object database are never modified. The store contains plaintext sensitive local data and is not a backup. Transitions require TUI confirmation and fail closed for headless restores, branch summarization with a nonempty file restore, cross-worktree resume, submodules, and unbound legacy positions. The human-only `omagents-pi-history` CLI provides dry-run-first reachability GC (`--apply --yes` requires a stopped-worktree attestation), explicit `forget`, and recovery inspect/accept/rollback; snapshots referenced by retained sessions or forks are never deleted merely because they are old.

## Architecture

```text
┌─────────────────────────────────────────────────┐
│ User choice layer (not bundled)                 │
│ OpenSpec · gstack · custom workflows · none     │
├─────────────────────────────────────────────────┤
│ Process skills layer (bundled Superpowers)      │
├─────────────────────────────────────────────────┤
│ OmAgents infrastructure and shared Core         │
│ Skills · MCP · Job Board · research · Python    │
├─────────────────────────────────────────────────┤
│ OpenCode · Codex · DeepSeek Harness · Pi        │
└─────────────────────────────────────────────────┘
```

OmAgents supplies infrastructure and guided routing, not a mandatory development methodology; coherent delegable work defaults to subagents while trivial bounded actions use native tools directly. Superpowers supplies reusable process skills. Methodologies such as OpenSpec and gstack remain separate user choices.

## Development

The repository is a private npm-workspaces root containing `packages/core`, `packages/opencode`, `packages/codex`, `packages/dsh`, and `packages/pi`. The repository `.opencode/plugins/index.js` is only a development re-export; product code lives in the packages. Deep-research templates remain under `packages/core/skills/deep-research/templates/`.

```bash
# All root and workspace tests
npm test

# Offline lifecycle evaluation (core, LSP navigation/recovery, or all)
npm run test:eval -- --suite all

# Build and test DSH
npm run build --workspace @omagents/omagents-dsh && npm test --workspace @omagents/omagents-dsh

# Verify the offline cache seal, then packed artifacts and the browser flow
npm run cache:seal:offline
npm run pack:all
npm run test:packed
npm run test:browser
```

Only the explicit preparation commands `npm run cache:seed` and `npm run browser:install` may use the network. `npm run test:packed` requires an existing offline seal and fails fast when a dependency or fingerprint is missing, and `npm run test:browser` accepts only `OMAGENTS_PLAYWRIGHT_EXECUTABLE` or the pinned pre-provisioned Chromium.

Every release must use one aligned version and **build, test, pack, and publish all five packages together**, in this deterministic order:

`@omagents/core → @omagents/omagents → @omagents/omagents-codex → @omagents/omagents-dsh → @omagents/omagents-pi`

Core is published first because every host depends on it. The hosts are sequential only for deterministic logs and failure handling; there are no host-to-host dependencies. See [CONTRIBUTING.md](CONTRIBUTING.md) for verification requirements and the current platform/browser confirmation scope.

## Uninstallation

Use the selected host's plugin management to remove or disable its OmAgents package. For DSH, disabling the bare `@omagents/omagents-dsh` Loader row disables both the Host and its Web Client. For Pi, use `pi remove @omagents/omagents-pi` or delete the entry from `~/.pi/agent/settings.json`. Core remains only as a dependency of an installed host. Python environments are not automatically deleted.

## License

MIT — see [LICENSE](LICENSE).
