# @omagents/omagents-pi

OmAgents for [Pi](https://pi.dev): 34 bundled skills, the shared MCP catalog, a persistent
Python base, a compact Superpowers routing contract, and a real background Job Board.

## Install

```bash
npx @omagents/omagents-pi
```

The installer delegates to `pi install npm:@omagents/omagents-pi@<exact-version>`. Pi
writes the package entry into `~/.pi/agent/settings.json`; this package never edits
that file itself. Start a new Pi session afterwards.

Only `--help` and `--version` are accepted. There is no positional host argument.

## What it adds

- **Skills:** 19 OmAgents and 15 pinned Superpowers skills through Pi's native lazy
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
  automatic.
- **Routing contract:** a compact Superpowers + OmAgents contract on each provider
  request. The full `using-superpowers` body stays loadable through the catalog.
  When another installed Superpowers Pi extension already injects its bootstrap
  marker, OmAgents skips its own contract.
- **Background subagents:** `subagent`, `parallel_status`, `cancel_task`, and `/ps`.
  Each `subagent` call starts a real background `pi` child session and returns a Job
  Board ID immediately.

## Background Job Board

Records persist at `<config-dir>/omagents/job-board.json`, where the config directory
is `PI_CODING_AGENT_DIR` or `~/.pi/agent`.

- Completion, failure, and cancellation are decided by the child process outcome,
  never by inactivity. A child that produces no outcome within
  `OMAGENTS_PI_TASK_TIMEOUT_MS` (default one hour; non-positive disables) is
  `failed` with `CHILD_TIMEOUT`: the deadline sends `SIGTERM` and records the
  failure, then `SIGKILL` follows five seconds later.
- Cancellation sends `SIGTERM`, escalates to `SIGKILL` after five seconds, and stays
  `cancelling` until the child exits.
- The profile has one durable writer: opening the Board claims
  `omagents/job-board.lock`. The lock is published atomically, and an unwritable
  config directory falls back to the same in-memory Board. Every save re-reads the
  lock and refuses to write when it names another process, so a lost lock degrades
  that Board instead of overwriting the owner's file. A second live Pi process keeps
  an in-memory Board for its own jobs instead of reconciling or overwriting the
  profile file. A lock whose owner is gone is taken over; if a crash on another host
  leaves a lock that cannot be probed, delete `omagents/job-board.lock` manually once
  no Pi process is running.
- A parent restart reconciles unfinished jobs to `interrupted`; OmAgents never
  reattaches to an old process or infers success.
- Terminal outcomes are injected once and marked `injected`. Pi has no
  acknowledgement boundary, so OmAgents never claims an outcome was `acknowledged`.

## Configuration

| Variable                   | Effect                                            |
| -------------------------- | ------------------------------------------------- |
| `OMAGENTS_SEARCH_PROVIDER` | `auto` (default), `exa`, `keenable`, or `youcom`  |
| `EXA_API_KEY`              | Authenticates the explicit Exa route              |
| `KEENABLE_API_KEY`         | Selects the keyed Keenable endpoint               |
| `YDC_API_KEY`              | Selects the keyed You.com endpoint                |
| `GITHUB_TOKEN`             | Selects the GitHub MCP server; otherwise grep.app |
| `PI_CODING_AGENT_DIR`      | Overrides the Pi config directory                 |
| `OMAGENTS_PI_TASK_TIMEOUT_MS` | Per-child deadline; default one hour, non-positive disables |

Automatic search routing can disclose the same query or URL to Exa, Keenable, and
You.com as eligible attempts occur. Choose an explicit provider to opt out.

## Verification

```bash
npm run build --workspace @omagents/omagents-dsh
npm test --workspace @omagents/omagents-pi
```

The Pi suite never needs model credentials or network access.

## License

MIT
