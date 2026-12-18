# Pi Package Guide

`packages/pi` is `@omagents/omagents-pi`, the Pi host adapter. It is a real, installable
Pi package and depends on the exact `@omagents/core` version. Read the root `AGENTS.md`
and `packages/core/AGENTS.md` first.

## Boundaries

- Plain ESM JavaScript. No build step and no TypeScript.
- Host-provided packages (`@earendil-works/pi-coding-agent`, `pi-ai`, `pi-agent-core`,
  `pi-tui`, `typebox`) belong in `peerDependencies` with `*`, never in `dependencies`.
  Do not import them: the extension receives the Pi API object as its argument.
- Pi-specific wiring lives here. Core stays host-neutral; the only Core change Pi needed
  is the explicit `pi` rendering host, its tool mapping, and packaged-resource rendering.
- The published tarball ships `src/`, `bin/`, `README.md`, and `package.json` only.
  Never publish tests, configs, or a materialized skill cache.

## Extension Contract

`src/extension.js` default-exports `function omagentsPiExtension(pi, options)`. The
`pi` package manifest points at it through `pi.extensions`.

- `resources_discover` materializes all 31 rendered skills (16 OmAgents + 15 Superpowers) under
  `<config-dir>/omagents/skills/<core-version>/` and returns absolute `skillPaths`.
  The cache is derived state: safe to delete, rebuilt on demand, never committed.
  `discoverPiSkillNames()` scans higher-priority Pi skill locations (`<config-dir>/skills`,
  `~/.agents/skills`, and in a trusted project `.pi/skills` plus `.agents/skills` through
  the repository root); same-named OmAgents skills are not materialized and stale copies
  are removed, so Pi keeps the higher-priority skill without a collision warning. Skills
  Pi would reject never reserve a name; custom `settings.skills` paths stay Pi's domain.
- `pi.registerMcpServer(name, config)` registers Core's catalog. A `mcp.json` entry with
  the same name keeps precedence. Large catalogs (`agentmemory`, `github`) are
  `deferred`; research-critical servers are `direct`, so a cold `npx` cache is paid
  during the first prompt.
- PATH injection happens once per process and is deduplicated. Python base
  provisioning starts on `session_start`, is never awaited, and never blocks the
  session; only `jinja2` is automatic.
- `context` injects the compact guided-routing contract once and one complete block per new
  terminal outcome. Direct native tool use remains the default; no methodology or dedicated
  routing skill is mandatory. Deterministic diagnostics use the standalone `omagents-pi-doctor` doctor/health CLI,
  not a model-invocable skill. It is read-only and offline by default and `--json` emits
  structured health. If the messages already carry
  another Superpowers Pi bootstrap marker, the OmAgents contract is skipped rather than duplicated. The Board note is attached as
  the first content part of the final user turn (or appended as its own final message
  when the last turn is a tool result), never before the conversation, so a Board
  update leaves every earlier message byte-identical and the provider's cached history
  prefix survives. `insertNote()` has regression tests for that prefix property.
- `session_shutdown` disposes the Board and running children.

## Job Board Rules

- Reuse Core `JobBoard` + `JsonJobStore`; never invent a second schema or storage path.
- A child runs with `OMAGENTS_PI_ROLE=subagent`. In that role skills, MCP, PATH, and
  Python still activate, but no Board tools and no nested Board.
- Exit classification is strict: zero exit without a final assistant response is
  `failed`. Cancellation alone is not `cancelled`; only the child exit confirms it.
  A child that produces no outcome within `OMAGENTS_PI_TASK_TIMEOUT_MS` (default one
  hour; non-positive disables) is `failed` with `CHILD_TIMEOUT`: the deadline records
  the failure and sends `SIGTERM`, then `SIGKILL` five seconds later.
- One durable writer per config directory: opening the Board claims
  `omagents/job-board.lock`, published atomically from a temporary hard link. A second
  live Pi process keeps an in-memory Board for its own children and never reconciles
  or writes the profile file. An unwritable config directory falls back to the same
  in-memory Board instead of removing the Board. An unreadable or empty lock is held
  for a short grace window before takeover. Every save re-reads the lock and refuses
  to write when it names another process, so a lost lock degrades that Board instead
  of clobbering the owner's file. Ownership compares host before PID, because a shared
  network profile can show the same PID on two machines. Never scan PIDs to infer
  success, reattach pipes, or adopt another process's job. If a lock from an
  unprobeable host survives a crash, delete it manually once no Pi process is running.
- Restart reconciliation marks unfinished jobs `interrupted` with a `HOST_RESTARTED`
  diagnostic, and only the lock owner performs it.
- Pi has no acknowledgement boundary. New outcomes become `injected` only; the adapter
  never claims `acknowledged`, provider inclusion, or human reading.
- `parallel_status` is the authoritative complete read. `/ps` is a human view and does
  not acknowledge outcomes.
- `wait_for_jobs` joins a snapshot of the current parent's jobs with a default
  120000 ms timeout and returns `settled`, `timeout`, `aborted`, or `no-active`.
  Partial `onUpdate` results render live status only; they never enter the
  transcript or replace Board-note result delivery. Abort never cancels children.
- `wake.js` observes `agent_start` and `agent_settled`. Only an idle TUI parent
  with pending outcomes receives one `omagents-board-wakeup` containing
  aliases/states but no result bodies. Async reads revalidate lifecycle and
  parent state; an outcome fingerprint is retained until Board-note delivery,
  so pre-context aborts cannot duplicate wakes. Busy or waiting parents use
  ordinary Board-note delivery; non-TUI and startup reconciliation never wake.
  Pi guidance offers joins or safe TUI turn exit and prohibits `sleep` polling.

## Search Providers

Pi registers Core's resolved MCP catalog, so the shared search contract applies unchanged: `OMAGENTS_SEARCH_PROVIDER` accepts exactly `auto`, `exa`, `keenable`, and `youcom`; unset or empty defaults to `auto`. In `auto`, Pi registers the absolute local Proxy, which initially follows Exa → Keenable → You.com. Each backend attempt has a 30-second budget including lazy initialization and the tool call, so a full three-attempt call has an approximate 90-second backend upper bound. Successful empty results, auth/permission/parameter failures, non-retryable failures, and caller cancellation never fall back.

Explicit `exa`, `keenable`, or `youcom` keep their direct remote entries and native tools. Explicit `youcom` registers `youdotcom`: with `YDC_API_KEY` it uses keyed `https://api.you.com/mcp` with a Bearer header, otherwise keyless `https://api.you.com/mcp/free` sends no Authorization header and needs no OAuth flow. See the [official You.com MCP documentation](https://you.com/docs/agents/mcp-server#choose-your-setup); keyless does not imply anonymous traffic or no provider logging, and the documentation advertises 100 queries/day. `you-search` forwards `query` and maps `maxResults` to `count`, while `you-extract` receives only `url`; unsupported `objective` and `maxCharacters` are omitted only for that attempt without local rewriting or truncation. Existing Exa and Keenable metadata is unchanged, and a twice-fallen-back You.com success retains the first `fallback` and adds ordered `fallbacks`. Eligible fallback can disclose the same query or URL to Exa, Keenable, and You.com, so explicit `exa`, `keenable`, or `youcom` are single-provider opt-outs with no model-driven failover.

## Installer

`bin/install.js` accepts only `--help` and `--version`; no positional host argument.
`installPi()` delegates to `pi install npm:@omagents/omagents-pi@<exact-version>`.
`OMAGENTS_PI_BIN` and `OMAGENTS_PI_SOURCE` are internal overrides for tests and
embedded hosts, not user-facing options.

## Verification

```bash
npm test --workspace @omagents/omagents-pi
node --check packages/pi/src/extension.js
npm run pack:all && npm run test:packed
```

The suite uses a fake Pi API and a fake child runner: it needs no model credentials and
no network. Real-host smoke testing is manual and outside the offline gate.

## Release

`@omagents/omagents-pi` is published last, after Core, OpenCode, Codex, and DSH, and
shares their exact version.
