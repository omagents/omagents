---
name: doctor
description: "Diagnose the OmAgents Pi extension, its lazy skill catalog, MCP registration, background Job Board, resident Superpowers routing contract, and Python base/project environments."
---

# Doctor: OmAgents Pi Diagnostics

Verify the installed `@omagents/omagents-pi` extension against Pi 1.10.0. Run checks in order and report PASS, WARN, or FAIL with evidence and a targeted fix. Do not use another host's configuration or lifecycle assumptions.

## 1. Host and Package Registration

```bash
pi --version
pi list
```

- **PASS:** `pi --version` reports a 1.10.x or newer 1.x release.
- **PASS:** `pi list` shows `@omagents/omagents-pi`, and `~/.pi/agent/settings.json` contains its `packages` entry (or the project `.pi/settings.json` entry after a local install).
- **FAIL:** run `npx @omagents/omagents-pi`. Do not hand-edit a repository-relative path or paste this package's source directory into settings.
- **PASS:** the installed package manifest declares `pi.extensions: ["./src/extension.js"]` and the extension loads without a module-resolution error.
- **FAIL:** a missing extension entry, a broken `@omagents/core` dependency, or a duplicate package row. Remove stale duplicates, then reinstall.

## 2. Lazy Skill Catalog

Ask the session which skills it offers, or read the catalog surface Pi exposes after `resources_discover`.

- **PASS:** all 34 packaged entries are present: 19 OmAgents and 15 Superpowers, including `deep-research`, `parallel-execution`, `brainstorming`, and `using-superpowers`. Additional user/project skills may appear.
- **PASS:** Pi advertises `name`, `description`, and path only; the full `SKILL.md` body loads on demand. The extension materializes rendered bodies under `<config-dir>/omagents/skills/<core-version>/`.
- **FAIL:** an empty catalog means `resources_discover` did not return `skillPaths`, the cache directory is unwritable, or every skill failed rendering. Inspect stderr for per-skill failures; a single failed skill must not remove the others.
- **PASS:** a new top-level session contains the small resident routing contract before the first task action. The full `using-superpowers` body stays loadable rather than resident.

## 3. Background Subagents and Job Board

Start a small `subagent` with a self-contained `description` and `prompt`.

- **PASS:** the call returns a Job Board ID immediately and a real background `pi` child starts.
- **PASS:** `parallel_status` returns the canonical read-only record set, and `/ps` prints the calling session's Board without creating a model prompt.
- **PASS:** `cancel_task` enters `cancelling` once; only the child's exit confirms `cancelled`. Repeated cancellation does not send a second signal.
- **PASS:** an outcome notice is injected once and marked `injected`. Pi has no acknowledgement boundary, so never expect or claim `acknowledged`.
- **FAIL:** inspect the child invocation (`--mode json -p --no-session`), JSONL `message_end` parsing, and the exit classification. Do not invent a `background` argument or another host's `Task` tool.
- **FAIL:** jobs still `running` after a parent restart should have been reconciled to `interrupted`; the extension never reattaches to an old process or infers success.

## 4. MCP Registration and Connectivity

```bash
pi mcp list
```

OmAgents registers Core's catalog through `pi.registerMcpServer()`. A server already declared in `mcp.json` keeps its own configuration and precedence. Local definitions use stdio; remote definitions use HTTP. `OMAGENTS_SEARCH_PROVIDER` selects `auto` (the default when `OMAGENTS_SEARCH_PROVIDER` is unset or empty), `exa`, `keenable`, or `youcom`. In `auto`, the only built-in search registration is a local stdio `websearch` Search MCP Proxy; explicit `exa` and `keenable` retain their direct registrations, while explicit `youcom` uses direct `youdotcom`.

| Server | Expected check |
|--------|----------------|
| `agentmemory` | Registered as a deferred large catalog; load it before use. |
| `codegraph` | Local handshake succeeds through `npx -y @colbymchenry/codegraph serve --mcp`. |
| `context7` | The configured local or remote Context7 endpoint answers initialization. |
| `websearch` in auto | Verify the local Proxy handshake and generic `mcp__websearch__search` / `mcp__websearch__fetch` tools, then inspect an actual response for provider evidence. |
| `websearch` with explicit Exa | Hosted `https://mcp.exa.ai/mcp` is reachable; `EXA_API_KEY`, when set, is sent as `x-api-key`. |
| `keenable` with explicit Keenable | `KEENABLE_API_KEY` selects `https://api.keenable.ai/mcp` with `X-API-Key`; without a key, `https://api.keenable.ai/mcp-public` is used without that header. |
| `youdotcom` with explicit You.com | `YDC_API_KEY` selects keyed `https://api.you.com/mcp` with `Authorization: Bearer <YDC_API_KEY>`; without a key, keyless `https://api.you.com/mcp/free` is used without an Authorization header. |
| `github` / `grep_app` | `GITHUB_TOKEN` selects GitHub; otherwise the grep.app fallback is expected. |

In auto, the Proxy follows Exa → Keenable → You.com and programmatically makes at most one attempt per eligible position, advancing only after a fallback-eligible failure at that position: transport/session failures, timeouts, MCP protocol or malformed responses, HTTP 408/429/5xx, explicit temporary/rate-limit/retryable failures, or an otherwise unclassified backend `isError`. A valid success, including zero search hits, never falls back. Local validation, backend tool/page HTTP 400/401/403/404/422, known authentication, authorization, invalid-parameter, and permission failures, `Retryable: no`, caller cancellation, stdin closure, and shutdown stop the chain without another provider attempt. After a fallback-eligible Exa failure, every later call in the same Proxy process uses Keenable → You.com → Exa until the Proxy is recreated; this memory-only state has no cooldown or persistence.

Distinguish the configured route (`auto` or an explicit provider) from runtime provider evidence. Use the actual response's prepended `Provider: exa|keenable|youcom` and optional `Fallback: <from> failed (<code>)` lines, or `_meta.omagents.provider`, `_meta.omagents.fallback`, and `_meta.omagents.fallbacks`, rather than configuration inference. A You.com success after two eligible failures exposes ordered two-fallback history through `fallbacks`; `fallback` continues to identify the first eligible failure. When all three providers fail, the error identifies the attempts actually made in route order with bounded, redacted categories. Only calls through the OmAgents-registered Proxy guarantee failover. Host-native web tools and a user-overridden `websearch` entry are not wrapped and are outside automatic failover.

Model-facing MCP tools use `mcp__<server>__<raw_tool>`, for example `mcp__codegraph__codegraph_explore`. Check for that actual Pi name rather than flattened names from other hosts. Deferred servers require loading their tools before referencing them.

Do not probe a stdio MCP server with `--help`; it can block waiting for protocol input. Use a real MCP handshake fixture or close stdin cleanly. A cold `npx` download can make the first startup slow without being a hang. Report each server's registration/readiness health separately and credential presence only. Never print API key values or authorization headers, and do not replace redacted Proxy errors with raw backend payloads.

## 5. PATH and Persistent Python Base

The extension prepends the base `bin` directory and the packaged skill script directories to `PATH` once per process.

- **PASS:** the base interpreter exists and Jinja2 imports (`Scripts/python.exe` in the base on Windows):

  ```bash
  ~/.venvs/omagents/bin/python -c "import jinja2; print(jinja2.__version__)"
  ```

- **PASS:** a Python-dependent skill (for example `deep-research`) provisions the base on first use; a non-Python skill such as `brainstorming` loads immediately.
- **WARN:** first-use provisioning failed. Python health is degraded, the skill body still loads, and a later skill load retries.
- Only `jinja2` is automatic. MarkItDown, Playwright, and other optional packages are installed on demand by their skills; never repair diagnostics by preinstalling all of them.

## 6. Project Python Overlay

For a project using `.omagents/venv`:

1. Run `node <omagents-core>/hooks/project-venv.js ensure --root <project-root>`. A broken interpreter or base/project `majorMinor` mismatch is a **FAIL** and must not trigger automatic deletion.
2. Read both interpreters' versions and `sysconfig` `purelib`/`platlib`; use `Scripts/python.exe` on Windows.
3. Inspect project `pyvenv.cfg`: `include-system-site-packages` must be `false`.
4. Confirm project `purelib/omagents-base.pth` points to the normalized base `purelib` and `platlib` paths (both when different).
5. **Normal mode** must import base-only Jinja2 through the project interpreter:

   ```bash
   node <omagents-core>/hooks/project-venv.js run --root <project-root> -- -c "import jinja2; print(jinja2.__file__)"
   ```

   A base-only package resolves beneath base site paths; a declared project copy resolves beneath project site paths and wins.
6. **Project-only mode** must remove base paths. On Unix, substitute the reported paths:

   ```bash
   OMAGENTS_PROJECT_ONLY=1 BASE_PURELIB='<base-purelib>' BASE_PLATLIB='<base-platlib>' <project-root>/.omagents/venv/bin/python -c "import os,sys; paths={os.path.normcase(os.path.realpath(p)) for p in sys.path}; assert all(os.path.normcase(os.path.realpath(p)) not in paths for p in [os.environ['BASE_PURELIB'], os.environ['BASE_PLATLIB']])"
   ```

   On Windows, set the variables for the command session and use `Scripts/python.exe`. Also run `node <omagents-core>/hooks/project-venv.js pip --root <project-root> -- show jinja2`: base-only Jinja2 must be absent; a project copy's `Location` must be in project `purelib`.
7. Compare base and project `majorMinor`. Recreate a mismatched overlay only after explicit user confirmation.

## 7. Script and Resource Paths

Rendered Pi skills carry absolute packaged paths; the materialized cache never assumes a cwd-relative `scripts/` directory.

- **PASS:** deep research resolves `<omagents-core>/skills/deep-research/scripts/deep_research.py` and `<omagents-core>/skills/_shared/scripts/loop_engine.py`, and loop-based skills use those absolute resources.
- **PASS:** research runs from the project root and resumes the same run-scoped queue.
- **FAIL:** do not assume bare `deep_research.py`, `loop_engine.py`, or venv executables are on `PATH`.

## 8. Model and Session

Check the active session's provider/model.

- **PASS:** Pi has a configured provider and model route.
- **WARN:** no model route is configured; configure it through Pi rather than another host's JSON file.
- **FAIL:** background children fail immediately on a missing model. Child runs inherit the parent's model and thinking level; a child should not need separate credentials.

## Output Format

```text
| Check | Status | Evidence and next action |
|-------|--------|--------------------------|
| Pi host | PASS | pi 1.10.x; @omagents/omagents-pi listed |
| Lazy skills | PASS | 34 entries (19 OmAgents + 15 Superpowers); bodies on demand |
| Routing contract | PASS | Small resident contract; full body lazy; brainstorming route verified |
| Background subagents | PASS | Job ID returned; completion and cancellation verified |
| MCP | WARN | GitHub token absent; grep.app fallback active |
| PATH and Python base | PASS | Jinja2 imports; first-use provisioning verified |
| Project overlay | PASS | Base inheritance and project-only isolation verified |
| Resource paths | PASS | Absolute skill scripts used |
```

Give the exact Pi-specific repair for every failure. Never recommend deleting either Python environment without explicit confirmation.