# OpenCode Package Guide

`packages/opencode` is `@omagents/omagents`, the OpenCode V1/V2 host package. It depends only on the exact aligned `@omagents/core` version. Read the root `AGENTS.md` first.

## Installation Surface

```bash
npx @omagents/omagents
```

The installer takes no positional argument. Only conventional `--help`, `--version`, and `--keep-websearch` options are supported; unknown arguments fail. By default the installer writes `"websearch": false` into the resolved `opencode.json` when that key is absent, removing OpenCode 2.x's built-in `websearch` tool so the Proxy's `websearch_search`/`websearch_fetch` are the only websearch (the key is inert on OpenCode 1.x, which has no built-in websearch tool). An explicit `websearch` value is never overwritten, `--keep-websearch` skips the default, and the default is also applied when the plugin is already installed so reruns upgrade existing configs. Do not add a Codex or other host dispatcher to this package. Core is an automatic dependency, not a separate user install.

## Plugin Contract

- `src/index.js` exports the plain dual descriptor `{ id, server, setup }` plus the named V1 plugin export. Do not import either OpenCode SDK package.
- V1 preserves `task(background: true)`; V2 uses native `subagent(...)` without a `background` argument, preserves structured child-session metadata, and keeps `sessionID` follow-up rounds native-only so historical notices never reactivate terminal Board records.
- `src/parallel.js` is the OpenCode lifecycle adapter over Core, not a host-neutral storage implementation.
- Skills and MCP entries come from Core. V2 never calls upstream Superpowers `setup()`; Core renders and registers all 31 skills exactly once and owns the compact guided bootstrap across context, compaction, and generate requests. V1 composes the same guided-routing policy with native parallel hooks and injects Core's equivalent Superpowers documentation-path preference through its system prompt. Direct native tool use remains the default. User MCP configuration takes precedence, and local V2 servers retain their cold-cache startup timeout.
- Search configuration accepts exactly `auto`, `exa`, `keenable`, and `youcom`; unset or empty defaults to `auto`. Automatic mode registers Core's absolute local `search-proxy/index.mjs` as built-in `websearch`, while explicit providers preserve direct remote registration and explicit `youcom` uses `youdotcom`. V1 exposes the automatic generic tools as `websearch_search` and single-URL `websearch_fetch`; V2 hosts default MCP tools to Code Mode and surface them as `tools.websearch.search`/`tools.websearch.fetch` (V2 skill rendering maps the flat spellings, including the provider-specific and GitHub/codegraph tool names). The Proxy negotiates the initialize protocol revision itself (echoing any supported requested revision, otherwise answering with the legacy 2025-06-18 baseline), so no V2 registration — the local `websearch` entry included — declares a `protocol` field; hosts probing the newest revision settle on it in one round. The Proxy owns the one-attempt-per-call routing policy, not model prompts or host adapters. It initially follows Exa → Keenable → You.com; after a fallback-eligible Exa failure, every later call in the same Proxy process uses Keenable → You.com → Exa until the Proxy is recreated. This memory-only state is shared across sessions using the process and has no cooldown or persistence. Each 30-second backend attempt includes lazy initialization and the tool call, yielding an approximate 90-second upper bound after three attempts; success at any position leaves later clients untouched. Empty success, non-fallback failures, and cancellation stop the chain. Existing Exa/Keenable metadata remains unchanged, and a You.com success after two failures adds ordered `fallbacks` while retaining the first `fallback`. A user-owned `websearch` or `youdotcom` entry still wins and is never wrapped; host-native tools outside OmAgents registration are outside the failover guarantee. Backend initialization is lazy, so startup and `tools/list` stay offline. Eligible fallback can disclose the same query to Exa, Keenable, and You.com; explicit `exa`, `keenable`, or `youcom` are direct single-provider opt-outs.
- Direct You.com uses optional `YDC_API_KEY`: keyed `https://api.you.com/mcp` sends `Authorization: Bearer <YDC_API_KEY>`, while keyless `https://api.you.com/mcp/free` sends no Authorization header and requires no OAuth flow. The [official You.com MCP documentation](https://you.com/docs/agents/mcp-server#choose-your-setup) advertises 100 queries/day for keyless use, which does not imply anonymous traffic or no logging. Automatic You.com attempts map `maxResults` to `count`, forward `query` to `you-search`, pass only `url` to `you-extract`, and omit unsupported `objective` and `maxCharacters` without rewriting queries or truncating responses locally. OpenCode's direct native names are `youdotcom_you-search` and `youdotcom_you-extract`.
- Preserve parent-context completion delivery, compaction state, `/ps`, `parallel_status`, `cancel_task`, authorized `read_artifact`, TUI state, PATH injection, the shared native `lsp` tool, codegraph access, and the established OpenCode storage location. `src/lsp.js` registers `lsp` only when the workspace resolves a server and never starts one at registration; the stock host previews edits and returns `unsupported` for apply without a proven secure mutation capability and matching grant. Secure document reads and mutation are Linux-only (`/proc/self/fd` descriptor-relative opens); registration, status, and capabilities can still work wherever a server resolves, but navigation, hover, symbols, diagnostics verification, reload synchronization, and all edit previews/applies return `unsupported` on macOS and Windows rather than a pathname fallback. `research_dispatch` is an explicit `unsupported` capability because the model-invoked subagent surface cannot prove the durable pre-start barrier.
- OpenCode reaches the profile Board through Core's Board Service, which is the only durable writer; a second OpenCode process shares the same durable Board through the revisioned RPC mirror. When the service cannot start or own the profile, the adapter fails closed with unavailable-Board diagnostics and never creates a durable-looking instance-local Board. Terminal state is not proof of process-tree reclamation, and a retried launch reuses its recorded attempt instead of claiming exactly-once execution. These native capabilities do not require dedicated routing skills. Deterministic diagnostics use the standalone `omagents-doctor` doctor/health CLI rather than a model-invocable skill; it is read-only and offline by default and `--json` emits structured health. Guided routing leaves direct native tool use as the default.
- `bin/install.js` is the CLI only. `main` must remain the plugin entry so importing the package never executes CLI dispatch.
- The published tarball ships `bin/`, `src/`, `README.md`, and `package.json` only. Never publish tests or this guide.
- Plugin-index discovery metadata includes `author`, a `homepage` pointing to this package's README, and `repository.directory = "packages/opencode"`; keep these links package-specific rather than letting generated cards point only to the monorepo root.
- The README hero, demo, poster, and GIF live under `docs/assets/opencode/` and are referenced by absolute raw-GitHub URLs; the TUI capture sources (`capture.mjs`, `render.mjs`, `demo.html`, `cover.html`) stay in that directory and never enter the npm tarball.

### Reduced V2 Current-Record Delivery

For the normal OpenCode V2 path, current terminal outcomes in both `pending` and `injected` notification states are V2-deliverable alongside active jobs. Each capture is immutable and parent-scoped. The complete captured identifying outcome line and detail block, a live current-outcome fingerprint, and a parent-scoped process-local presented set guard presentation and acknowledgement transitions. File-backed state is flushed before a new capture is presented.

Released OpenCode 2.5.1 uses `ctx.session.hook("experimental.idle")` for heuristic, best-effort acknowledgement; deprecated `session.idle` is only an idempotent compatibility fallback. This does not prove final-request inclusion, provider success, model comprehension, or human reading, and `session.execution.succeeded` never acknowledges an outcome. Parent `session.execution.failed` and `session.execution.interrupted` clear presented evidence without changing independent child execution. Compaction and revert use `session.compaction.ended`, `session.compaction.failed`, `session.revert.staged`, `session.revert.cleared`, and `session.revert.committed`; fork handling uses `session.forked` plus `ctx.session.hook("fork")`, with no inherited acknowledgement or presented set. A successfully read V2 session with valid session data but no execution state, status, or outcome remains nonterminal/active for later authoritative reconciliation, not a claim that its child is still executing; null/missing data, thrown queries, and unknown nonempty outcomes retain conservative handling.

Genuine equivalent-terminal result/error backfill fills only previously missing fields and reopens notification as `pending`, including after injection or acknowledgement, without terminal execution-state regression. Store-initialization failure uses a diagnosed, non-durable in-memory fallback; a file-backed flush failure prevents new presentation and acknowledgement while retaining in-memory records and persistence diagnostics. `parallel_status` remains the authoritative complete read of all retained records; Board previews, `/ps`, and TUI views do not replace it or acknowledge outcomes.

The repository `.opencode/plugins/index.js` is only a development re-export. Never move product implementation back into `.opencode/plugins/`, and never remove the self-repository dedup guard; otherwise npm and local copies activate together.

## Inactive Durable V2 Candidate

The `src/durable-v2/` modules are **internal/offline** adapter code and not package-root exports:

- `src/durable-v2/host-port.js` validates an explicitly injected internal port and its two required capabilities; it is not released-host feature detection.
- `src/durable-v2/request-proof.js` owns final-request hashing, exact candidate matching, successful-primary proof parsing, and typed capacity classification without provider parsing.
- `src/durable-v2/controller.js` owns per-parent candidate admission, acknowledgement, recovery, and capacity barriers over Core state.
- `src/durable-v2/checkpoint-adapter.js` adapts Core checkpoints to an injected instruction-entry port; it does not define a released OpenCode API.
- `src/durable-v2/instructions.js` owns the constant candidate-only model instructions.
- `src/parallel.js` owns native lifecycle integration and the shared Board runtime. It loads the candidate controller only for an explicit internal port; production supplies none.

No released-host compatibility or production activation is claimed. A future exact released host must supply both final successful-primary message IDs and hashes after all context hooks and typed, attempt-correlated capacity errors. Offline fake ports prove neither contract. Production `setupV2(ctx)` continues to call `setupParallelV2(ctx)` without a candidate port, so new production parents remain legacy. After any future per-parent activation, a candidate parent never falls back to legacy injection or acknowledgement if host support disappears; dispatch pauses with a bounded capability diagnostic instead.

## Verification

```bash
node --check packages/opencode/src/index.js
node --test tests/plugin.test.js tests/plugin-v2.test.js tests/opencode-cli.test.js tests/opencode-recovery.test.js
node --test tests/documentation.test.js
npm test
npm run pack:all
npm run test:packed
```

Run the complete suite before finishing shared-Core changes. Preserve cross-platform paths and no-argument installer behavior in packed installs.

## Release

All five packages use one aligned version and are built, tested, packed, and published together. Publish Core first, then OpenCode, Codex, DSH, and Pi in that order:

`@omagents/core → @omagents/omagents → @omagents/omagents-codex → @omagents/omagents-dsh → @omagents/omagents-pi`

No host-to-host dependency is allowed. Versioning, publication, and Git mutations require explicit user authorization.
