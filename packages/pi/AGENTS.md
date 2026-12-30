# Pi Package Guide

`packages/pi` is `@omagents/omagents-pi`, the Pi host adapter. It is a real, installable
Pi package and depends on the exact `@omagents/core` version. Read the root `AGENTS.md`
and `packages/core/AGENTS.md` first.

## Boundaries

- Plain ESM JavaScript. No build step and no TypeScript.
- Path handling follows the root rule: obtain the path API from Core's `platformPath(platform)` instead of importing `node:path`, and use `fileURLToPath`/`pathToFileURL` for file URLs.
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
  terminal outcome. Coherent delegable work defaults to subagents while trivial bounded actions use native tools directly; no methodology or dedicated
  routing skill is mandatory. Deterministic diagnostics use the standalone `omagents-pi-doctor` doctor/health CLI,
  not a model-invocable skill. It is read-only and offline by default and `--json` emits
  structured health. If the messages already carry
  another Superpowers Pi bootstrap marker, the OmAgents contract is skipped rather than duplicated. The Board note is attached as
  the first content part of the final user turn (or appended as its own final message
  when the last turn is a tool result), never before the conversation, so a Board
  update leaves every earlier message byte-identical and the provider's cached history
  prefix survives. `insertNote()` has regression tests for that prefix property.
- `session_shutdown` disposes the Board and running children.
- `/goal <task>` explicitly starts an unattended, Session-local goal with delegated-work instructions. `agent_before_settle` continues an unfinished goal with an audit message, bounded to 64 continuations and stopped by an identical no-progress response. Only one standalone directive on the final nonempty line of a completed assistant outcome counts; negations, quoted examples, conflicting markers, tool output, and user text are ignored. Aborted goals cancel; failed outcomes, budget exhaustion, and no-progress pause safely; session replacement and shutdown clear the goal, so it never leaks into children or forks. With active Board lanes, a TUI goal settles without consuming continuation budget and resumes through the normal wake-on-idle path; non-TUI waiting uses wait_for_jobs. Forked goal entries are removed, and any compaction referencing them becomes self-retaining. Ordinary sessions never auto-continue.
- The native `lsp` tool registers from the real `session_start`/trusted context only when the workspace resolves a server; no server means no tool and no process. Reads stay inside the workspace and are re-hashed at settlement; the stock host previews edits and returns `unsupported` for apply because it supplies no secure-mutation capability or grant. Secure document reads and secure mutation are Linux-only (`/proc/self/fd` descriptor-relative opens); registration, status, and capabilities can still work wherever a server resolves, but navigation, hover, symbols, diagnostics verification, reload synchronization, and every edit preview or apply return `unsupported` on macOS and Windows rather than a pathname fallback.
- Trusted research registers `research_create_run`, `research_seal_run`, `research_dispatch`, and `research_status`. A repeated dispatch reuses its original attempt, only an authoritative terminal outcome opens a new generation, and crash-unknown effects are reconciled rather than retried. Trusted evidence/plan reads are Linux-only in the JavaScript path (`/proc/self/fd`), and Python registered reads fail closed where ancestor pinning is unavailable (including Windows); on macOS and Windows completion ingestion that needs a pinned read returns `unsupported` while registration/status can report existing state, and legacy non-registered deep-research keeps its single-FD fallback.
- `read_artifact` re-authorizes every call, uses byte offsets, returns at most 64 KiB, and maps missing and out-of-scope ids to the same not-found.
- `transcript.js` normalizes each child's JSONL stream and stderr into a bounded transcript (pinned meta/user records, sanitized display projections, 512 KiB document cap, failure digest). `runner.js` feeds it every parsed record and raw stderr chunk and freezes synchronously before `onExit`; `board.js` writes the derived transcript artifact atomically during settlement with a 2000 ms bound and trusted abandonment cleanup, never changing stdout/stderr artifact failure behavior. `subagent_log` reads live memory or the authorized terminal artifact; `parallel_status` places transcript status in a top-level `transcripts` map so `tasks[]` stays the public `JobDto`; failed outcomes add a bounded failure trace to the Board note, `wait_for_jobs`, and `/ps`. `/ps <job-id>` opens a lane detail view and `/ps history <job-id>` opens an overlay; there is no pin mode. The above-editor widget is non-modal and TUI-only: its live strip uses about 40% of terminal height (minimum four lines including a trailing blank spacer), ticks at 250 ms only while active, and never prints to stderr or injects model context. Active lanes show live activity; completed lanes show a static last tool and final assistant message. Retained terminal rows disappear after Board-note delivery and on the next main turn, while `/agents` and `/ps` retain history. While any tool or lane row is visible, the widget appends one short English `Tip:` line from a shuffled catalog, rotating every 15 seconds without immediate repeats within its height budget; the tip appears and disappears with the rows, never survives an empty strip, emits no model context, stops its separate unref'd timer when the last row leaves, and a fully idle session keeps no widget, timer, or blank spacer. Completed `resultBinding` research jobs keep the transcript in memory only; cross-process live activity and restart-interrupted jobs have no transcript.

## Skill Routing and Shadow Diagnostics

The [language-neutral routing guide](../../docs/skill-routing.md) defines the shared effective-description and evidence boundaries. Pi's winning-source diagnostics stay separate from skill availability: a valid higher-priority user/trusted-project skill suppresses only the bundled materialized copy, and the doctor reports `shadowedSkills: [{ id, source }]` with source labels `config-skills`, `user-agents`, `project-pi`, or `project-agents`. The warning means the Core copy is inactive, not missing or stale; it emits no physical paths or secrets and never infers which copy is newer.

Unknown project trust remains `not_checked`; untrusted roots and invalid definitions never reserve names. The doctor never mutates user skills, synchronizes copies, or deletes a shadow. Any user-directory mutation requires separate explicit approval. A green catalog or warning is source evidence only, not behavioral proof; compare the active skill path and raw-byte hash in a fresh-session observation before claiming which body routed the model.

## Job Board Rules

- Reuse Core's public `JobDto`, typed result, and ArtifactRef contracts. `session-board.js` owns Pi's private Session event log; never reintroduce a profile-wide JSON store or a second public Board schema.
- A child runs with `OMAGENTS_PI_ROLE=subagent`. In that role skills, MCP, PATH, and
  Python still activate, but no Board tools and no nested Board. `subagent` accepts
  `description`, `prompt`, and optional `cwd`; the child inherits the caller's model
  and thinking level and has no per-lane model selection. A durable child is a lane of separate attempts: `send_message` resumes an idle lane
  from its persisted session or queues a follow-up behind the active attempt, while
  `subagent_fork` inherits only completed parent turns. There is no mid-turn steering;
  research and degraded Boards keep `pi --mode json -p --no-session` semantics and are
  not continuable. Parallel guidance sizes useful ready problem domains,
  avoids redundant scouting, and requires complete owner briefs rather than per-file
  fan-out or accumulated parent history.
- `jsonl.js` bounds and backpressures child output: the single-line allowance matches the stream allowance because Pi's `agent_end` record aggregates the whole low-level run, while malformed records and output past the stream bound are rejected and stdout artifacts stay separate from stderr. `process-supervisor.js` owns the per-job detached leader, trusted IPC, leader-local TERM/KILL, explicit `not_created` versus real direct-exit evidence, and a five-second drain deadline. The parent never signals an unproven process group, and terminal state is not proof that descendants were reaped (`reaping` keeps descendant status `unknown`).
- Exit classification is strict: zero exit without a final assistant response is
  `failed`. Cancellation alone is not `cancelled`; only the child exit confirms it.
  A child that produces no output for `OMAGENTS_PI_TASK_TIMEOUT_MS` (default one
  hour; non-positive disables; the deadline re-arms on every streamed chunk) is
  `failed` with `CHILD_TIMEOUT`: the deadline records the failure and sends
  `SIGTERM`, then `SIGKILL` five seconds later.
- Each parent Session owns `<config-dir>/omagents/sessions/<parentSessionId>/` with `board.jsonl`, `subagents/`, `transcripts/`, and `session.lock`. Directories are `0700` and files `0600`. The log is append-only; a truncated final JSONL line is ignored with a warning, while malformed complete lines and future event versions fail closed without rewriting the file. There is no profile-wide Board Service, RPC daemon, profile tenure, or online migration of legacy files.
- The Session lock is a live-PID guard, not a recovery workflow. A second live Pi process opening the same parent Session becomes a read-only observer: it may refresh and inspect but cannot launch, cancel, or queue follow-ups. A dead or unreadable lock is taken over automatically. An unwritable config directory falls back to an ephemeral in-memory Board with no durable continuation; native work remains available.
- Restart reconciliation is fail-open and Session-local: prepared/running/cancelling jobs without a live PID become `interrupted` with `HOST_RESTARTED`; live orphans are settled conservatively without inventing writer-safe proof. A terminal job never becomes running again. A queued prompt lives only in process memory and is never replayed after a crash.
- Ordinary durable attempts spawn `pi --mode json -p` with a persistent child session under the parent Session's `subagents/`; research and degraded Boards retain `pi --mode json -p --no-session` and are not continuable. Transcripts and raw artifacts are Session-local, authorized on every read, and capped at 64 KiB per page.
- Pi has no acknowledgement boundary. New outcomes become `injected` only; the adapter
  never claims `acknowledged`, provider inclusion, or human reading.
- `parallel_status` is the authoritative complete read. `/ps` is a human view and does
  not acknowledge outcomes.
- `wait_for_jobs` joins the current parent's dynamic lane/attempt selection with a default
  120000 ms timeout and returns `settled`, `timeout`, `aborted`, or `no-active`.
  Partial `onUpdate` results render live status only; they never enter the
  transcript or replace Board-note result delivery. Follow-ups admitted during a wait
  are included before the final settlement snapshot; observed attempts stay bounded
  with recent failures retained. Abort never cancels children.
  Join at a dependency or synthesis barrier rather than after every dispatch or turn;
  on timeout inspect `parallel_status` before waiting again or cancelling.
- `wake.js` observes `agent_start` and `agent_settled`. Only an idle TUI parent
  with pending outcomes receives one `omagents-board-wakeup` containing
  aliases/states but no result bodies. Async reads revalidate lifecycle and
  parent state; an outcome fingerprint is retained until Board-note delivery,
  so pre-context aborts cannot duplicate wakes. Busy or waiting parents use
  ordinary Board-note delivery; non-TUI and startup reconciliation never wake.
  Pi guidance offers joins or safe TUI turn exit and prohibits `sleep` polling.

## Search Providers

Pi registers Core's resolved MCP catalog, so the shared search contract applies unchanged: `OMAGENTS_SEARCH_PROVIDER` accepts exactly `auto`, `exa`, `keenable`, and `youcom`; unset or empty defaults to `auto`. In `auto`, Pi registers the absolute local Proxy, which initially follows Exa → Keenable → You.com. Each backend attempt has a 30-second budget including lazy initialization and the tool call, so a full three-attempt call has an approximate 90-second backend upper bound. Successful empty results, auth/permission/parameter failures, non-retryable failures, and caller cancellation never fall back.

Explicit `exa`, `keenable`, or `youcom` keep their direct remote entries and native tools. Explicit `youcom` registers `youdotcom`: with `YDC_API_KEY` it uses keyed `https://api.you.com/mcp` with a Bearer header, otherwise keyless `https://api.you.com/mcp/free` sends no Authorization header and needs no OAuth flow. See the [official You.com MCP documentation](https://you.com/docs/agents/mcp-server#choose-your-setup); keyless does not imply anonymous traffic or no provider logging, and the documentation advertises 100 queries/day. `you-search` forwards `query` and maps `maxResults` to `count`, while `you-extract` receives only `url`; unsupported `objective` and `maxCharacters` are omitted only for that attempt without local rewriting or truncation. Existing Exa and Keenable metadata is unchanged, and a twice-fallen-back You.com success retains the first `fallback` and adds ordered `fallbacks`. Eligible fallback can disclose the same query to Exa, Keenable, and You.com, so explicit `exa`, `keenable`, or `youcom` are single-provider opt-outs with no model-driven failover.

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
