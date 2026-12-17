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

- `resources_discover` materializes every rendered skill under
  `<config-dir>/omagents/skills/<core-version>/` and returns absolute `skillPaths`.
  The cache is derived state: safe to delete, rebuilt on demand, never committed.
- `pi.registerMcpServer(name, config)` registers Core's catalog. A `mcp.json` entry with
  the same name keeps precedence. Large catalogs (`agentmemory`, `github`) are
  `deferred`; research-critical servers are `direct`.
- PATH injection happens once per process and is deduplicated. Python base
  provisioning starts on `session_start`, is never awaited, and never blocks the
  session; only `jinja2` is automatic.
- `context` injects the compact contract once and one complete block per new terminal
  outcome. If the messages already carry another Superpowers Pi bootstrap marker, the
  OmAgents contract is skipped rather than duplicated.
- `session_shutdown` disposes the Board and running children.

## Job Board Rules

- Reuse Core `JobBoard` + `JsonJobStore`; never invent a second schema or storage path.
- A child runs with `OMAGENTS_PI_ROLE=subagent`. In that role skills, MCP, PATH, and
  Python still activate, but no Board tools and no nested Board.
- Exit classification is strict: zero exit without a final assistant response is
  `failed`. Cancellation alone is not `cancelled`; only the child exit confirms it.
- Restart reconciliation marks unfinished jobs `interrupted` with a `HOST_RESTARTED`
  diagnostic. Never scan PIDs, reattach pipes, or infer success.
- Pi has no acknowledgement boundary. New outcomes become `injected` only; the adapter
  never claims `acknowledged`, provider inclusion, or human reading.
- `parallel_status` is the authoritative complete read. `/ps` is a human view and does
  not acknowledge outcomes.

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
