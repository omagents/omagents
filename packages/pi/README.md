# @omagents/omagents-pi

**Run Pi subagents in the background — durable, cancellable, restart-safe. No tmux.**

[![npm version](https://img.shields.io/npm/v/@omagents/omagents-pi.svg)](https://www.npmjs.com/package/@omagents/omagents-pi)
[![Pi package](https://img.shields.io/badge/pi.dev-package-8B5CF6)](https://pi.dev/packages/@omagents/omagents-pi)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

OmAgents for [Pi](https://pi.dev) adds a durable background-job layer to Pi without replacing
Pi's native tools or launching a second harness. Each `subagent` call starts a real `pi` child
session, returns a Job Board ID immediately, and keeps its state on disk. One install also adds
31 skills, the shared MCP catalog, and a persistent Python base.

![OmAgents for Pi — background subagents that survive the session](https://raw.githubusercontent.com/omagents/omagents/main/docs/assets/pi/pi-package-cover.png)

## Install

```bash
npx @omagents/omagents-pi
```

The installer delegates to `pi install npm:@omagents/omagents-pi@<exact-version>`. Pi
writes the package entry into `~/.pi/agent/settings.json`; this package never edits
that file itself. Start a new Pi session afterwards.

Pi `>=1.10.0 <2` is required, with Python 3.11+ on PATH for Python-backed skills.
Only `--help` and `--version` are accepted. There is no positional host argument.

## 30-second demo

[![Watch the OmAgents for Pi demo](https://raw.githubusercontent.com/omagents/omagents/main/docs/assets/pi/pi-demo-poster.png)](https://github.com/omagents/omagents/raw/refs/heads/main/docs/assets/pi/pi-demo.mp4)

Rendered from a real Pi 1.10.0 session (v0.21.1): start a background `pi` child,
check `/ps` while it runs, then read the durable outcome after the child exits. The
commands and outputs come from the live run; the animation is a faithful rendering,
not a screen capture. ([MP4](https://github.com/omagents/omagents/raw/refs/heads/main/docs/assets/pi/pi-demo.mp4) · [GIF](https://github.com/omagents/omagents/raw/refs/heads/main/docs/assets/pi/pi-demo.gif))

```text
> Call subagent once: “Summarize repo” — run sleep 25; echo demo complete
  ● subagent("Summarize repo")
    Started background subagent pi-1 (9c48490d-...)
    It runs in its own pi process. Continue other work.
$ /ps
 | Alias | Agent | Status  | Elapsed | Description    |
 | pi-1  | pi    | running | 5s      | Summarize repo |
$ /ps
 | Alias | Agent | Status    | Elapsed | Description    |
 | pi-1  | pi    | completed | 30s     | Summarize repo |
 Outcomes
 - pi-1 / 9c48490d-... / completed / pending
   Result: demo complete
```

## Why it exists

Pi is deliberately minimal: skills, MCP, and a TUI, with no built-in durable job
layer. OmAgents adds one while keeping Pi's native tools and session semantics.

- **Real `pi` children, not fake tasks.** Every subagent is a separate `pi` child
  session with its own context. The actual child outcome determines completion;
  inactivity alone never marks a task complete. The explicit no-outcome deadline
  described below is the only inactivity-based failure.
- **A Job Board that tells the truth.** Each parent Session persists its own
  `<config-dir>/omagents/sessions/<parentSessionId>/board.jsonl`. Cancellation stays
  `cancelling` until the child exits. Restart Pi and unfinished jobs become
  `interrupted`, never `completed`. Terminal outcomes are injected once and stay
  `injected` because Pi has no acknowledgement boundary.
- **The batteries, loaded lazily.** 31 skills (16 OmAgents + 15 pinned Superpowers),
  the shared MCP catalog, PATH setup, and a nonblocking first-session Python base —
  with skill bodies and large MCP schemas kept out of the resident prompt.

## What it adds

- **Skills:** 16 OmAgents and 15 pinned Superpowers skills through Pi's native lazy
  catalog. Pi advertises `name`, `description`, and path first; the rendered
  `SKILL.md` loads on demand. If a user-level skill directory (`<agent-dir>/skills`,
  `~/.agents/skills`) or, in a trusted project, a project directory (`.pi/skills`,
  `.agents/skills` up to the repository root) already provides a skill with the same
  name, OmAgents omits its copy instead of triggering Pi's collision warning. Removing
  the override restores the OmAgents copy on the next session.
- **MCP servers:** the shared catalog through `pi.registerMcpServer()`: the local
  Search Proxy in `auto`, or direct Exa, Keenable, or You.com; Context7, codegraph,
  agentmemory, GitHub (or grep.app fallback). OmAgents declares server-level
  `exposure` (`deferred` for `agentmemory` and `github`, `direct` otherwise) and Pi
  enforces it. A server already declared in `mcp.json` keeps its own configuration.
  Research-critical servers stay `direct`, so the first prompt can wait for a cold
  `npx` download of Context7 or codegraph.
- **PATH and Python:** the persistent base `bin` directory and packaged skill script
  directories are prepended to `PATH`. The base interpreter is provisioned in the
  background on the first session; it never blocks startup, and only `jinja2` is
  automatic. The base is created from the concrete interpreter, so a nix/Homebrew
  upgrade cannot silently repoint it at another Python; an environment that already
  drifted is repaired in place from `pyvenv.cfg`, and an unrepairable one returns the
  exact recreate command.
- **Quiet startup:** nothing is printed above the TUI. A degraded state — an
  in-memory Board, a failed skill, LSP, or MCP registration, or Python provisioning —
  is recorded once and shown as an `omagents` footer chip only while degraded, with
  detail in `/ps`, `parallel_status`, and `omagents-pi-doctor`.
- **Routing contract:** a compact Superpowers + OmAgents contract on each provider
  request offers guided routing without imposing a mandatory workflow; coherent
  delegable work defaults to subagents while trivial bounded actions use native tools directly. The full `using-superpowers` body stays loadable through
  the catalog. For coexistence with upstream Superpowers, OmAgents carries its stable
  bootstrap marker so upstream yields; if upstream runs first, OmAgents removes the
  legacy full bootstrap before inserting the compact contract. This replaces and
  unifies duplicate guidance rather than merely skipping OmAgents whenever a marker
  is present.
- **Background subagents:** `subagent`, `subagent_fork`, `send_message`, `wait_for_jobs`, `parallel_status`,
  `cancel_task`, `read_artifact`, `subagent_log`, `/ps`, `/agents`, and `/send`. Each `subagent` call starts a real background `pi`
  child session and returns a Job Board ID immediately. Use `wait_for_jobs` for
  an explicit join, or end a TUI turn and let wake-on-idle deliver completion.
  `read_artifact` reads one authorized opaque artifact ID with byte offsets and at most 64 KiB
  per call, re-checking scope every time and returning the same not-found for missing and
  out-of-scope IDs.
- **Trusted research tools:** `research_create_run`, `research_seal_run`, `research_dispatch`,
  and `research_status` register an exact run identity inside the current project root, seal
  canonical plan bytes, start one immutable action on a keyed background child, and read
  registration/attempt state without starting work. A repeated dispatch reuses its original
  attempt; only an authoritative terminal outcome opens a new generation, and crash-unknown
  effects are reconciled instead of retried. Trusted evidence/plan reads that pin every
  ancestor through descriptor-relative opens are Linux-only; the JavaScript reader requires
  `/proc/self/fd`, and Python registered reads fail closed where ancestor pinning is
  unavailable (including Windows). On macOS and Windows registration/status still report
  existing state, but completion ingestion that needs a pinned read returns `unsupported`;
  legacy non-registered deep-research keeps its single-FD fallback.
- **Unattended goals:** `/goal <task>` explicitly starts a Session-local goal with delegated-work instructions; `/goal status` and `/goal cancel` inspect or stop it. An unfinished goal continues at `agent_before_settle` with an audit prompt, capped at 64 continuations and stopped by an identical no-progress response. Only one standalone directive on the final nonempty line of a completed assistant outcome counts; negations, quoted examples, conflicting markers, tool output, and user text are ignored. Aborted goals cancel; failed outcomes, budget exhaustion, and no-progress pause safely; session replacement and shutdown clear the goal, so children and forks never inherit it. With active Board lanes, a TUI goal settles without consuming continuation budget and resumes through the normal wake-on-idle path; non-TUI waiting uses wait_for_jobs. Forked goal entries are removed, and any compaction referencing them becomes self-retaining. Ordinary sessions never auto-continue.
  stderr, and errors are normalized into a bounded transcript. The TUI shows a
  non-modal live activity widget above the editor (editor input stays usable),
  `/ps <job-id>` opens lane detail, and `/ps history <job-id>` opens a
  scrollable overlay; there is no pin mode. The parent model can call `subagent_log` for bounded,
  authorized slices; failed jobs include a short failure trace in the Board note
  and `wait_for_jobs`. The live strip lists what is running right now: parent tool calls that take
  longer than 300 ms (nested calls stay hidden) and background lanes share a strip sized
  from the terminal height (about 40%, at least four rows) with running rows first, in aligned glyph/name/elapsed columns with a spinner and
  stable ellipsis truncation. A running `wait_for_jobs` collapses into one
  `N lanes · N running · N done` row and hides the lane rows it covers; tool rows leave
  the moment the call ends. Completed lanes show a static last tool and final assistant
  message only while there is spare room, then disappear after Board-note delivery and on
  the next main turn; `/agents` and `/ps` retain history. While a parent run is active but no tool or lane row is visible, the same area shows one short English `Tip:` line about Pi/OmAgents commands and capabilities, rotating every 15 seconds in shuffled order without immediate repeats. Live or retained activity replaces tips immediately, tips emit no model context, and `agent_settled` hides the widget and stops its timer so a fully idle session shows nothing; both modes reserve a trailing blank line above the editor. `wait_for_jobs`
  and `parallel_status` tool rows render compact aligned tables with `└` hints and
  hanging-indent expansion instead of raw wrapped text. Transcripts are bounded derived evidence: raw stdout/stderr
  artifacts remain canonical, live activity is process-local, and completed
  trusted-research jobs keep transcripts in memory only.
- **Cache-friendly Board delivery:** the Board note is re-injected per request at the
  tail (inside the final user turn, or appended after a tool result), so a Board update
  changes only the request tail instead of shifting the conversation. Earlier messages
  stay byte-identical, which keeps the provider's cached history prefix intact.

- **Shared LSP tool (`lsp`):** registered from the real `session_start` context, never at
  extension load, so a project configuration only activates after Pi proves the project is
  trusted. Servers come from `~/.omagents/lsp.json` or a trusted-project `.omagents/lsp.json`
  (trust plus an approved command), and verified TypeScript 6.0.x/7.1.x layouts are detected
  automatically; language servers are user-installed. A workspace that resolves no server gets
  no tool and starts no process. Reads stay inside the workspace and are re-hashed at
  settlement; write actions return previews, and apply/rollback/recovery report `unsupported`
  unless the host also proves a secure mutation capability and issues a matching grant.
  Secure document reads and secure mutation are Linux-only (`/proc/self/fd` descriptor-relative
  opens). Registration, status, and capabilities can still work wherever a server resolves, but
  navigation, hover, symbols, diagnostics verification, reload synchronization, and every edit
  preview or apply return `unsupported` on macOS and Windows instead of using a pathname fallback.

## Skill Routing and Shadow Diagnostics

All 31 skills use the shared language-neutral capability boundaries in the
[routing and evidence guide](../../docs/skill-routing.md). Pi advertises effective descriptions and
loads bodies lazily; a valid higher-priority user or trusted-project skill wins without a catalog
collision.

`omagents-pi-doctor` reports those winners as `shadowedSkills: [{ id, source }]`, with `source`
set to `config-skills`, `user-agents`, `project-pi`, or `project-agents`. A warning means the
bundled Core copy is inactive, not missing or stale. Diagnostics contain no physical paths or
secrets, unknown project trust stays `not_checked`, and invalid or untrusted project definitions
do not reserve names. The doctor never mutates user skills and never treats an intentional override
as permission to synchronize or delete it. Compare the active path and raw-byte hash in a
fresh-session observation before concluding which skill body routed the model.


## Lane sessions and continuation

Durable Pi children use private JSONL sessions beneath
`<config-dir>/omagents/sessions/<parentSessionId>/subagents/`, beside the parent Session's
`board.jsonl` and `transcripts/`. These directories are plaintext sensitive local data,
normal sessions are never automatically garbage-collected, and `omagents-pi-doctor` reports
only bounded `{ directoryConfigured, count, bytes, readable }` health without reading session
content. Resume inherits the session header's original `cwd`; it never silently moves a child
to the caller's current directory. A queued follow-up is memory-only until its attempt starts,
so a parent crash interrupts it rather than replaying a prompt. Research jobs and ephemeral or
read-only Boards deliberately remain `pi --mode json -p --no-session` and cannot be continued.
Clean up sessions through Pi's session picker **All** view after reviewing the plaintext sessions
you want to remove.

## Background Job Board

Records persist at `<config-dir>/omagents/sessions/<parentSessionId>/board.jsonl`, where the config directory
is `PI_CODING_AGENT_DIR` or `~/.pi/agent`. Legacy profile files are read-only history and are not migrated.

### Waiting without polling

`wait_for_jobs` waits for the current session's running jobs, or an explicit list of
job IDs from that session. Its default timeout is 120000 ms (clamped to 1000–900000
ms), and its result distinguishes `settled`, `timeout`, `aborted`, and `no-active`.
A timeout is not a child failure. While blocked, Board changes and a 15-second
heartbeat update the tool row through partial results; those updates do not enter
the conversation, and result bodies still arrive through the Board note. Aborting
the wait does not cancel children. Use it for a deterministic join instead of
`sleep` polling; ending the turn is also safe in TUI.

### Wake-on-idle

Native `agent_start` and `agent_settled` events track whether the parent is busy.
Only an idle TUI parent with pending outcomes receives one lightweight
`omagents-board-wakeup` message (`steer` plus `triggerTurn`). It coalesces the
pending set, contains aliases/states rather than result bodies, and retains an
outcome fingerprint until Board-note delivery is confirmed. Asynchronous reads
revalidate lifecycle and parent state, and pre-context aborts cannot create
duplicate wakes. Busy or waiting parents use the ordinary Board note without an
extra custom message. Non-TUI sessions and
startup reconciliation never auto-wake. Wake acceptance is not acknowledgement.

- The actual child outcome determines completion; inactivity alone never marks a
  task complete. A child that produces no output for the explicit
  `OMAGENTS_PI_TASK_TIMEOUT_MS` deadline (default one hour; the deadline re-arms
  on streamed output; non-positive disables) is recorded as `failed` with
  `CHILD_TIMEOUT`: the deadline sends `SIGTERM`, then `SIGKILL` follows five seconds later.
- Child output is bounded: a JSONL parser applies backpressure, rejects malformed or oversized
  records, and keeps stdout artifacts separate from stderr. A per-job supervisor proves
  `not_created` versus a real direct exit and never signals an unproven process group. Terminal
  state is not proof of process-tree reclamation, so the Board records direct-leader evidence
  while descendant status stays `unknown`.
- Cancellation sends `SIGTERM`, escalates to `SIGKILL` after five seconds, and stays
  `cancelling` until the child exits; cancellation admission alone is not `cancelled`.
- Each parent Session has its own live-PID `session.lock`. A second live Pi process opening that
  same Session is a read-only observer: it can refresh and inspect but cannot launch, cancel, or
  queue follow-ups. A dead or unreadable lock is taken over automatically; there is no
  `recovery_required` state or doctor repair flow. An unwritable config directory uses an
  ephemeral in-memory Board, reported through the footer chip and `/ps`, with no durable
  continuation. Native work remains available in either degraded mode.
- On reopen, prepared/running/cancelling jobs without a live PID become `interrupted` with
  `HOST_RESTARTED`; a live orphan is settled conservatively without inventing writer-safe proof.
  A terminal job never becomes running again, and a queued prompt is never replayed after a crash.
- A parent restart reconciles unfinished jobs to `interrupted`; OmAgents never
  reattaches to an old process or infers success.
- Terminal outcomes are injected once and marked `injected`. Pi has no
  acknowledgement boundary, so OmAgents never claims an outcome was `acknowledged`.

## Session and File History

Set `OMAGENTS_PI_FILE_HISTORY=1` to opt in to joint conversation and file
transitions for `/tree`, `/fork`, `/clone`, and `/resume`. `/new` records a fresh
baseline; there is no files-only restore, `/rewind`, or model tool. In a supported
Git worktree OmAgents snapshots tracked files and non-ignored untracked files
(excluding ignored content, untracked files over 5 MiB, Pi session files, and the
OmAgents store) into a private bare repository at
`<config-dir>/omagents/file-history/<workspace-id>/snapshot.git`. The user's Git
HEAD, index, refs, stash, and object database are never modified. Bindings live in
hidden Pi custom entries and follow session lineage; fork children materialize the
inherited bindings they need.

Transitions require TUI confirmation when files differ. Headless restores,
branch summarization combined with a nonempty restore, cross-worktree resume,
submodules, and unbound legacy positions are rejected. The store contains
plaintext file content and is sensitive local data. This is a convenience
feature, not a backup, and it does not reverse external side effects.

Human-only maintenance is dry-run by default:

```bash
omagents-pi-history status --workspace /path/to/worktree
omagents-pi-history gc --workspace /path/to/worktree
omagents-pi-history gc --workspace /path/to/worktree --apply --yes
omagents-pi-history forget <session-id> --workspace /path/to/worktree --yes
omagents-pi-history recovery inspect --workspace /path/to/worktree
omagents-pi-history recovery rollback --workspace /path/to/worktree --yes
```

`--apply` requires `--yes` and confirmation that every Pi process using the
worktree has stopped. Snapshots referenced by retained sessions or forks are never
deleted merely because they are old.

## Configuration

| Variable                      | Effect                                                                                   |
| ----------------------------- | ---------------------------------------------------------------------------------------- |
| `OMAGENTS_SEARCH_PROVIDER`    | `auto` (default), `exa`, `keenable`, or `youcom`                                         |
| `EXA_API_KEY`                 | Authenticates the explicit Exa route                                                     |
| `KEENABLE_API_KEY`            | Selects the keyed Keenable endpoint                                                      |
| `YDC_API_KEY`                 | Selects the keyed You.com endpoint                                                       |
| `GITHUB_TOKEN`                | Selects the GitHub MCP server; otherwise grep.app                                        |
| `PI_CODING_AGENT_DIR`         | Overrides the Pi config directory                                                        |
| `OMAGENTS_PI_TASK_TIMEOUT_MS` | Per-child no-output deadline; default one hour, re-arms on output, non-positive disables |
| `OMAGENTS_PI_FILE_HISTORY`    | Set to `1` to opt in to joint conversation/file transitions in Git worktrees             |

Automatic search routing can disclose the same query or URL to Exa, Keenable, and
You.com as eligible attempts occur. Choose an explicit provider to opt out.

## Diagnostics

Run `omagents-pi-doctor` for installation and MCP diagnostics, and `omagents-pi-history` for file-history status, GC, and recovery, adding `--json` for
structured health output. Its `health` map uses `ready`/`degraded`/`unknown` and bounded
`code`/`reason`/`remediation` diagnostics; unproven capabilities stay `unknown`, and raw
paths, URIs, and credential values are removed. `parallel_status` exposes the same map.
The standalone doctor/health CLI is read-only and offline by default;
no model-invocable diagnostic skill is required. Native background execution, `/ps`,
`parallel_status`, `cancel_task`, and codegraph through MCP remain directly available without a
dedicated routing skill.

## Verification

```bash
node --check packages/pi/src/extension.js
npm test --workspace @omagents/omagents-pi
```

The Pi suite never needs model credentials or network access.

## License

MIT
