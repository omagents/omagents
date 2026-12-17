# Pi Host Support and On-Demand Loading Documentation

- Status: proposed
- Date: 2026-12-17
- Target release: 0.21.0
- Supersedes: the unpublished local 0.20.0 release preparation (never pushed or published)

## Problem

Pi 1.10.0 is a supported coding-agent host with native Agent Skills, a package
manager, an extension API, MCP registration, and subprocess-based subagents.
OmAgents currently supports OpenCode V1/V2, Codex, and DSH. A Pi user cannot
install the 34 bundled skills, the MCP catalog, the Python base environment, or
the parallel Job Board.

Two related gaps also exist in the current documentation:

- The 0.20.0 on-demand loading work (DSH lazy skill providers, on-demand MCP
  tool loading, first-use Python provisioning, and the compact resident routing
  contract) is described in `packages/dsh/AGENTS.md` and the changelog but not
  in the user-facing README files.
- The invariants accumulated by that work belong in the project guidance, not
  only in the release notes.

## Goals

1. Add `@omagents/omagents-pi` as an aligned fifth package.
2. Add `pi` as an explicit Core skill-rendering host.
3. Install with `npx @omagents/omagents-pi` (no positional host argument),
   which delegates to `pi install npm:@omagents/omagents-pi@<exact-version>`.
4. Expose all 34 skills through Pi's native lazy skill catalog.
5. Register the same MCP catalog through `pi.registerMcpServer()` so a user's
   `mcp.json` still wins.
6. Inject the Python base `bin` directory and packaged skill script directories
   into PATH, and provision the shared Python base without blocking startup.
7. Inject a compact Superpowers/OmAgents routing contract on every provider
   request, without duplicating the upstream Superpowers Pi bootstrap.
8. Provide a real background Job Board for Pi: real child Pi sessions, real
   cancellation, real terminal settlement, persistence, `/ps`,
   `parallel_status`, and `cancel_task`.
9. Document on-demand loading in all five README languages and record the
   resulting invariants in the root and per-package AGENTS guides.
10. Keep OpenCode, Codex, and DSH behavior unchanged.

## Non-goals

- No Pi web UI, React panel, or iframe. Pi is a terminal host; the DSH Client
  remains DSH-only.
- No reattachment of a running child across a Pi process restart. A job that was
  running when the parent exited is reconciled as `interrupted`; success is
  never inferred from a missing process.
- No claim of exact provider inclusion or human acknowledgement. Pi has no
  equivalent of OpenCode's successful-primary message ID/hash or DSH's native
  turn boundary. New terminal outcomes are marked `injected` only.
- No dependency on the third-party `pi-subagents` package. OmAgents registers
  its own `subagent` tool; a user-installed tool with the same name keeps its
  own precedence according to Pi's registration rules.
- No change to the Board storage path, persisted fields, notification
  semantics, Remote authorization, cancellation, or compaction-safe context of
  the existing hosts.
- No multi-writer Board. One Pi process is the durable writer for a config
  directory; a second process keeps an in-memory Board for its own jobs instead
  of reconciling, overwriting, or sharing the profile file.
- No MCP capability broker.

## Pi Surface (verified with `pi` 1.10.0)

- Packages are ordinary npm packages. `pi install npm:<name>@<version>` writes a
  `packages` entry to `~/.pi/agent/settings.json` (or `.pi/settings.json` with
  `--local`) and installs runtime `dependencies`.
- `package.json` declares resources under `pi.extensions`, `pi.skills`, etc.
  Host-provided packages (`@earendil-works/pi-coding-agent`, `pi-ai`,
  `pi-agent-core`, `pi-tui`, `typebox`) belong in `peerDependencies` with `*`,
  never in `dependencies`.
- Skills follow the Agent Skills specification. At startup Pi advertises only
  `name`, `description`, and path; the full `SKILL.md` is read on demand.
- `resources_discover` fires after `session_start` and may return absolute
  `skillPaths`.
- `pi.registerMcpServer(name, config)` accepts stdio (`command`, `args`, `env`,
  `cwd`) and HTTP (`url`, `headers`, `oauth`) entries plus `exposure`,
  `toolExposure`, `description`, `enabled`, and `timeout`. Tool names are
  `mcp__<server>__<tool>`. Servers declared in `mcp.json` keep precedence.
- Exposure values are `codemode` (default), `deferred`, `direct`, and `hidden`.
- `@earendil-works/pi-coding-agent` exports an in-process SDK, an RPC client,
  and the CLI. The bundled `subagent` example spawns a separate
  `pi --mode json -p --no-session` process and passes the parent model and
  thinking level. It is synchronous; Pi has no native background subagent
  lifecycle.
- `ctx.sessionManager.getSessionId()` identifies the parent session.
  `ctx.model` and `ctx.thinkingLevel` identify the dispatch defaults.
- `context` handlers can return transformed messages for one provider request
  without writing them to session history.
- Built-in tools are `read`, `bash`, `edit`, `write`, and optional `grep`,
  `find`, `ls`. Pi has no native LSP tool and no standard `Task` or `TodoWrite`
  tool.
- The config directory is `PI_CODING_AGENT_DIR` or `~/.pi/agent`.

## Architecture

```text
@omagents/core
  src/skills/render.js          # five explicit hosts, including "pi"
  skills/*/SKILL.pi.md          # full-content Pi overrides
        ^
        |
@omagents/omagents-pi
  package.json                  # pi.extensions, bin, exact Core dependency
  src/extension.js              # default Pi extension factory
  src/contract.js               # compact routing contract + Pi tool mapping
  src/skills.js                 # lazy Pi-rendered skill cache
  src/mcp.js                    # Core catalog -> registerMcpServer
  src/runtime.js                # PATH, Python base, shared state
  src/board.js                  # Core JobBoard + background child runner
  src/runner.js                 # spawn/track/cancel one `pi` child
  bin/install.js                # no-argument installer
```

Core stays host-neutral. The Pi adapter owns Pi-specific wiring. No Pi behavior
is special-cased inside Core beyond the explicit `pi` host rendering contract.

## Core Changes

### Explicit host

`SKILL_HOSTS` becomes:

```js
["opencode-v1", "opencode-v2", "codex", "dsh", "pi"]
```

`TOOL_MAPPINGS.pi` maps MCP identifiers to Pi's `mcp__<server>__<tool>` form:
`websearch`, `keenable`, `youdotcom`, `codegraph`, and every GitHub tool. Direct
Exa tools map to `mcp__websearch__web_search_exa` and
`mcp__websearch__web_fetch_exa`; `webfetch` maps to `mcp__websearch__web_fetch_exa`
only where the skill means the Exa fetch tool. Native Pi tools keep their
lowercase names (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`).

### Full-content overrides

Add `SKILL.pi.md` for material workflows:

| Skill | Pi override |
|---|---|
| `parallel-execution` | OmAgents background `subagent`, `parallel_status`, `cancel_task`, `/ps`; real child processes; `injected` not `acknowledged`; no `Task`. |
| `deep-research` | Dispatch through the Pi `subagent` tool; no `name` argument; absolute plan/evidence paths; children use the caller's cwd. |
| `hyperplan` | Three critics through `subagent`; cancellation through `cancel_task`; honest completion/cancellation reporting. |
| `doctor` | Check `pi --version`, `pi list`, `pi mcp list`, extension/package resolution, PATH, and Python health. |
| `lsp-guide` | Pi has no native LSP; route to `read`/`grep`/`find`, the codegraph MCP server, and ast-grep when available. |

Shared skills keep host-neutral wording and inherit the Pi tool mapping.

## Skill Delivery

Pi's native catalog is already lazy. The adapter must not eagerly inject 34
skill bodies.

1. On `resources_discover`, discover OmAgents + Superpowers definitions for
   host `pi` through Core.
2. Render each definition with `renderSkillForHost(definition, "pi")`.
3. Materialize the rendered `SKILL.md` files under
   `$PI_CODING_AGENT_DIR/omagents/skills/<core-version>/`.
4. Write files atomically (temporary file + rename) and reuse an existing
   complete directory for the same Core version.
5. Return `{ skillPaths: [directory] }`.

The cache is derived state. It is safe to delete and is rebuilt on the next
session. A render failure is reported to stderr and skips only that skill; the
remaining skills stay available. The adapter never falls back to a raw
`SKILL.md` body that references wrong-host tools.

## MCP Registration

On extension load:

1. `resolveMcpServers({ env: process.env })` through Core.
2. Translate each entry:
   - local: `{ command: command[0], args: command.slice(1), env: environment }`
   - remote: `{ url, headers }`
3. Add `description` and `exposure`:
   - `direct`: `websearch`, `context7`, `codegraph`, `grep_app`, `youdotcom`,
     `keenable`.
   - `deferred`: `agentmemory` (54 tools) and `github` (large catalog).
   - A user entry in `mcp.json` keeps its own configuration and exposure.
4. Call `pi.registerMcpServer(name, config)` for each entry.

The contract tells the model to use `tool_search` before referencing a deferred
server's tools. The automatic Search Proxy keeps its absolute `index.mjs` entry
and its Exa → Keenable → You.com behavior. Explicit provider selection is
unchanged.

No credentials are written to disk. Values resolved from the environment are
passed in memory; `${VAR}`-style interpolation is used where Core already
provides it.

## PATH and Python

- Prepend the persistent base `bin` directory and the packaged skill script
  directories to `process.env.PATH` once per process, deduplicated, preserving
  the existing PATH.
- On `session_start`, call Core's `ensureBaseEnvironment()` once, without
  awaiting it. Failures are reported to stderr and do not block the session.
- The base remains `~/.venvs/omagents`; only `jinja2` is installed
  automatically. Project overlays remain on demand through
  `project-venv.js`.
- No environment is deleted automatically.

## Resident Routing Contract

On `context`, inject a compact contract once per provider request:

- `You have superpowers.`
- Skill-before-action, brainstorming for creative work, systematic-debugging
  for bugs.
- Announce the skill, follow it, and let explicit user instructions win.
- Pi tool mapping: native skills are read from `SKILL.md`; built-ins are
  lowercase; MCP tools are `mcp__<server>__<tool>`; deferred servers use
  `tool_search`; background work uses OmAgents `subagent` plus
  `parallel_status`/`cancel_task`/`/ps`.
- No `Task` and no `TodoWrite`; track plans in files when needed.
- If the injected messages already contain the upstream
  `superpowers:using-superpowers bootstrap for pi` marker, skip the OmAgents
  contract so a user-installed Superpowers Pi package does not double-inject.

The complete `using-superpowers` body stays available through the native skill
catalog. The contract is deliberately shorter than the full body.

## Job Board

### Storage

Open Core's `JsonJobStore` at
`$PI_CODING_AGENT_DIR/omagents/job-board.json` and a Core `JobBoard` with
`host: "pi"`. The path, record fields, and notification semantics reuse the
existing Board contract; no new persistence format is introduced. Only the
lock owner opens this store; a secondary process uses Core's store-less
`JobBoard` in memory (see Restart behavior).

### `subagent` tool

Parameters: `description`, `prompt`, `cwd?`.

1. Resolve the parent session ID through `ctx.sessionManager.getSessionId()` and
   the working directory through `cwd` or `ctx.cwd`.
2. Register a launch with a generated `hostTaskId`.
3. Spawn one child:
   - command: the current Pi invocation (`process.execPath` + `process.argv[1]`
     when it is a real script, otherwise `pi`), mirroring the bundled subagent
     example;
   - arguments: `--mode json -p --no-session`, `--model
     <ctx.model.provider>/<ctx.model.id>` when available, and `--thinking
     <ctx.thinkingLevel>` when available;
   - environment: inherit, plus `OMAGENTS_PI_ROLE=subagent`;
   - the prompt is the final positional argument.
4. Return immediately with the job ID and a short instruction to poll
   `parallel_status` or wait for the injected completion notice.
5. Parse JSONL `message_end` events for the final assistant text and usage.
6. On exit:
   - normal exit with a final assistant response → `completed`;
   - non-zero exit, spawn error, or aborted stop reason → `failed`;
   - no outcome within the task timeout (`OMAGENTS_PI_TASK_TIMEOUT_MS`, default
     one hour; a non-positive value disables it) → `failed` with
     `CHILD_TIMEOUT`: the deadline sends `SIGTERM` and records the failure, then
     `SIGKILL` follows five seconds later;
   - cancellation requested → `cancelled` after the child exits;
   - a parent shutdown or restart with no reattachable child → `interrupted`.

A child runs with `OMAGENTS_PI_ROLE=subagent`. In that role the adapter still
registers skills, MCP, PATH, Python, and the routing contract, but does not
register Board tools or start another board. This prevents recursive boards.

### Cancellation

`cancel_task` and the confirmation-free `/ps` flow:

1. Look up the job by ID or alias.
2. If non-terminal, `board.requestCancellation(id)`.
3. Send `SIGTERM` to the child, then `SIGKILL` after five seconds.
4. Keep the job in `cancelling` until the child exits; only the exit marks
   `cancelled`.
5. Repeated cancellation returns the current record without a second signal.

Unknown or terminal jobs return their current state without inventing a new
terminal event.

### Completion notices

`context` injects one complete block for active lanes and new terminal
outcomes:

```text
### Background Job Board
SENTINEL: omagents-job-board-v1
Do not poll running jobs. Outcomes are delivered here when the child exits.

#### Running
- <alias> / <id> / pi / running
  Objective: <description>
#### Pending outcomes
- <alias> / <id> / pi / <state>
  Objective: <description>
  Result: <summary>
  Error: <error>
```

The block uses Core's exported `JOB_BOARD_HEADING`, `JOB_BOARD_SENTINEL`,
`JOB_BOARD_PENDING_HEADING`, and the stored outcome line and detail fields, so
it matches the Board text of the other hosts instead of inventing a second
notice shape. It is delivered once, and its pending IDs are marked `injected`
right after the block enters the request. Pi has no native acknowledgement
boundary, so the adapter never marks `acknowledged` and never claims that the
model read or the provider included the notice. `parallel_status` remains the
authoritative complete read.

### Restart behavior

The profile Board has one durable writer. Opening the Board claims
`<config-dir>/omagents/job-board.lock` (pid, hostname, acquisition time, mode
`0600`). The lock is published atomically from a fully written temporary file,
so a competing starter can never observe an empty lock and take over a live
writer. If the lock names another process that is still alive on this host, the
session keeps an in-memory Board for its own children: it never reconciles,
never writes the profile file, and reports the isolation once. A lock whose
owner is gone is taken over by an atomic rename and re-check, so a crashed
process never blocks the next session. An unreadable or empty lock is treated
as held for a short grace window before takeover, covering a publish in
progress and filesystems without hard links.

If the lock cannot be created or removed at all — for example a read-only
config directory — the session falls back to the same in-memory Board and
reports the reason once, instead of failing every Board tool. A lock naming a
live process on a different host cannot be probed for liveness and is treated
as live; the documented recovery is to delete `job-board.lock` manually once no
Pi process is running on that host.

Every durable save re-reads the lock and refuses to write when it names another
process, so a Board that loses ownership degrades to its in-memory state rather
than overwriting the owner's profile file. Ownership checks compare the host
before the PID, because two machines sharing a network profile can see the same
PID.

Only the writer reconciles. On `session_start`, any job left in `running` or
`cancelling` in the profile file becomes `interrupted` with an explicit
`HOST_RESTARTED` diagnostic. Liveness is checked solely to decide whether a
lock owner still exists; the adapter does not reattach pipes or infer success
from a missing process. This matches the conservative recovery contract of the
other hosts.

On `session_shutdown`, live children are terminated and their jobs settle as
`cancelled` or `interrupted`; the writer releases its lock. No child is left
orphaned.

## Installer

`npx @omagents/omagents-pi`:

- accepts only `--help` and `--version`;
- resolves the exact package version from its own manifest;
- runs `pi install npm:@omagents/omagents-pi@<version>` with inherited stdio;
- supports `OMAGENTS_PI_BIN` (test/embedded hosts) and
  `OMAGENTS_PI_SOURCE` (packed/offline verification) as internal overrides;
- if `pi` is unavailable, prints the install command and exits non-zero;
- never writes repository-relative resource paths.

The installer does not add a host positional argument. Existing install
contracts for `@omagents/omagents` and `@omagents/omagents-codex` are unchanged.

## Release Alignment

- Add `pi` to `PACKAGE_WORKSPACES` after `dsh`.
- Publish order: Core → OpenCode → Codex → DSH → Pi.
- `set-release-version.js`, `release-utils.js`, `check-release.js`,
  `publish-all.js`, `publish.yml`, and their tests move from four to five
  packages.
- Every release builds, tests, packs, and publishes all five packages together.
- The Pi package ships `src/`, `bin/`, `README.md`, and `package.json`; it ships
  no tests, no source maps, and no generated skill cache.

## Documentation

- Update all five README languages in the same commit with:
  - the Pi install command and package row;
  - on-demand loading behavior: lazy skills, on-demand MCP tool loading,
    first-use/background Python provisioning, compact resident routing contract,
    and Pi's native lazy skill catalog;
  - the honest Pi Board semantics: background child sessions, cancellation,
    restart reconciliation, and `injected` not `acknowledged`.
- Add `packages/pi/README.md` and `packages/pi/AGENTS.md`.
- Add the Pi invariants and the on-demand loading rules to the root
  `AGENTS.md`, `packages/core/AGENTS.md`, and the existing host AGENTS guides.
- Update `CONTRIBUTING.md` verification scope to 0.21.0 and the five-package
  gate.
- Replace the unpublished `0.20.0` changelog heading with `0.21.0` and fold in
  the Pi host and documentation changes.

## Testing

| Area | Coverage |
|---|---|
| Core | five explicit hosts; `pi` tool mapping; every `SKILL.pi.md` override; wrong-host scan. |
| Skills | 34 rendered Pi skills; absolute script paths; lazy materialization; one unreadable skill isolated. |
| MCP | auto proxy, explicit Exa, Keenable, You.com, GitHub/Grep fallback; local/remote shapes; user precedence; exposure mapping. |
| PATH/Python | deduplicated PATH; non-blocking base provisioning; failure does not block the session; no auto-delete. |
| Contract | one injection per request; marker dedupe; upstream Superpowers marker skip; Pi mappings present; no OpenCode-only control flow. |
| Board | launch, completion, failure, cancellation, repeated cancellation, unknown/terminal IDs, persistence, parent scoping, restart `interrupted`, injected-once notices, no `acknowledged` claim. |
| Installer | exact `pi install` invocation; `--help`/`--version`; unknown argument failure; missing `pi` diagnostic; no host positional argument. |
| Packed | install the Pi tarball offline; import the extension with a fake Pi API; render 34 skills; register MCP; no real model or network. |
| Regression | existing OpenCode, Codex, and DSH suites unchanged; full `npm test`, pack, packed, browser gates. |

Child-process tests use an injected fake runner. They do not require model
credentials and do not spawn a real Pi session. A manual real-host smoke test
is documented but not part of the offline gate.

## Rollout and Rollback

- The change is additive: a new package, a new explicit host, and new docs.
- Existing hosts keep their current defaults and storage.
- Rollback removes `@omagents/omagents-pi`, the `pi` host entry, and the
  five-package release wiring. No existing Board file is migrated or deleted.
- Version: 0.21.0. The local 0.20.0 release commit was never pushed or
  published, so it is rewritten in place rather than creating a second
  unpublished release.

## Acceptance Criteria

1. `npx @omagents/omagents-pi` installs the exact package through `pi install`.
2. A fresh Pi session lists 34 skills by name and description without loading
   their bodies.
3. MCP servers appear through Pi and a user `mcp.json` entry wins.
4. Python scripts run from the base environment; `brainstorming` does not wait
   for Python.
5. The first prompt contains the compact contract; the full
   `using-superpowers` body is loadable but not resident.
6. `subagent` returns a job ID immediately; a real child runs; completion,
   failure, cancellation, and restart reconciliation are truthful.
7. `/ps`, `parallel_status`, and `cancel_task` agree with the persisted Board.
8. All five READMEs and the AGENTS guides describe on-demand loading and the Pi
   limits.
9. `npm test`, `npm run pack:all`, `npm run test:packed`, and
   `npm run test:browser` pass before the 0.21.0 tag.
10. The five packages publish together under `v0.21.0`.