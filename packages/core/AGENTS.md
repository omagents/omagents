# Core Package Guide

`packages/core` is `@omagents/core`, the automatic shared dependency of OpenCode, Codex, DSH, and Pi. It is not a standalone user plugin and has no separate installation command. Read the root `AGENTS.md` first.

## Boundaries

Core must remain host-neutral. Do not import OpenCode, Codex, DSH, Pi, Cordis, React, or host SDK packages. Host adapters inject storage paths, lifecycle queries, cancellation, event delivery, and presentation behavior.

- `src/job-board/`: execution state, independent notification state, transitions, presenters, durable launch admission (`launch.js`), and the versioned typed result sub-contract (`result.js`).
- `src/profile-ownership.js`: atomic tenure-directory ownership, the writer window, recovery-required state, and the refcounted same-process profile singleton. The owner alone writes durably, starts keyed/research dispatch, writes or collects artifacts, and reconciles; a non-owner keeps an instance-local Board with unkeyed children and bounded inline results.
- `src/local-artifacts.js`: bounded, run/host-local artifact writers and readers with deterministic attempt/kind identities, atomic metadata, digest validation, and 64 KiB reads. `src/serial-queue.js` provides the small local mutation queue used by in-memory Boards and Research. There is no profile-wide Board Service, RPC daemon, profile tenure, or shared artifact GC; Pi's Session event log lives in the Pi adapter, not Core.
- `src/artifacts.js`: profile-scoped result artifacts with a single mutation queue, reserved/link_pending/referenced/aborted states, and byte-ranged reads capped at 64 KiB with per-call authorization and a shared not-found for missing/out-of-scope ids.
- `src/authorization.js` and `src/job-dto.js`: `InvocationContext`, job scope, the trusted result-writer brand, and the single public Job DTO projection.
- `src/capabilities.js`, `src/env.js`, and `src/request-contract.js`: static host capability metadata merged with runtime evidence (unproven stays `unknown` and is refused), the child-environment allowlist, and versioned request-manifest evidence that never carries request content, paths, or secrets.
- `src/research-{registration,dispatch,result}.js`: exact trusted run identity and sealed plans, immutable generation-qualified dispatch, and deterministic completion export plus trusted ingestion. JavaScript trusted reads require Linux `/proc/self/fd`; Python registered reads fail closed where ancestor pinning is unavailable (including Windows), so trusted ingestion is `unsupported` on macOS/Windows while legacy non-registered deep-research keeps its single-FD fallback.
- `src/lsp/`: the shared LSP engine, strict config resolution, per-root document state, preview-first edits, secure mutation grants, and the durable transaction journal. Secure document reads and mutation are Linux-only (`/proc/self/fd` descriptor-relative opens); on macOS and Windows document-based actions return `unsupported` rather than a pathname fallback.
- `schemas/`: versioned artifact-ref, job-dto, job-result, research-completion, and lsp request/result/transaction/config JSON Schemas.
- `src/storage/`: validated, versioned, serialized, atomic JSON persistence and recovery.
- `src/atomic-fs.js`: bounded retry for transient Windows sharing failures (`EACCES`/`EPERM`/`EBUSY`/`EAGAIN`) around staged-file replacement; shared by local artifacts, research registration, and other durable run-scoped files.
- `src/skills/`: discovery and full-content rendering for exactly `opencode-v1`, `opencode-v2`, `codex`, `dsh`, and `pi`.
- `src/mcp/` and `mcp-servers/base.json`: canonical environment-dependent MCP resolution. `OMAGENTS_SEARCH_PROVIDER` accepts exactly `auto`, `exa`, `keenable`, and `youcom`; unset or empty defaults to `auto`. Explicit providers retain direct registration, with explicit `youcom` named `youdotcom`.
- `mcp-servers/lsp/`: the self-contained Codex stdio transport for the same LSP engine; it owns no LSP semantics and exposes a tool only with an explicit one-connection/one-session attestation, a session role, and a canonical workspace root.
- `mcp-servers/search-proxy/`: self-contained Node.js built-ins-only Proxy with exactly six modules: `index.mjs`, `stdio-server.mjs`, `remote-client.mjs`, `router.mjs`, `backends.mjs`, and `errors.mjs`. It exposes generic `search`/single-URL `fetch` and initially follows Exa → Keenable → You.com with at most one attempt per provider per call after fallback-eligible failures. After a fallback-eligible Exa failure, every later call in the same Router/Proxy process uses Keenable → You.com → Exa until that process is recreated; the memory-only state is shared across sessions using the process, is not session-scoped or persisted, and has no cooldown. Empty success, auth/permission/parameter/non-retryable failures, and cancellation never fall back or change the order. Each backend attempt has a 30-second budget including lazy initialization and the tool call, producing an approximate 90-second backend upper bound after three attempts; there is no fourth attempt or model-driven failover. Initialization is lazy and errors are redacted. Existing Exa/Keenable metadata is unchanged, while a twice-fallen-back You.com success retains the first `fallback` and adds ordered `fallbacks` plus readable per-failure lines. Eligible fallback can disclose the same query to Exa, Keenable, and You.com; explicit `exa`, `keenable`, or `youcom` are single-provider opt-outs, and user-owned or host-native tools remain outside the guarantee. The stdio server negotiates the initialize protocol revision — echoing any supported requested revision (2025-03-26, 2025-06-18, 2026-07-28) and otherwise answering with the legacy 2025-06-18 baseline — so no host registration pins a protocol field.
- You.com resolution and adaptation: optional `YDC_API_KEY` selects keyed `https://api.you.com/mcp` with `Authorization: Bearer <YDC_API_KEY>` or keyless `https://api.you.com/mcp/free` without an Authorization header or OAuth flow, but never selects a provider. The [official You.com MCP documentation](https://you.com/docs/agents/mcp-server#choose-your-setup) advertises 100 queries/day for keyless use; this does not imply anonymous traffic or no provider logging. `you-search` forwards `query` and maps `maxResults` to `count`; `you-extract` receives only `url`. Unsupported `objective` and `maxCharacters` are omitted only for the You.com attempt without query rewriting or local truncation.
- `src/paths.js`: packaged asset resolution through `import.meta.url`, never cwd, including `searchProxyDir` and `searchProxyEntry`. Superpowers resolution explicitly prefers the real workspace/app-hoisted installation, falls back to Core's bundled nested dependency, and remains stable across prepack materialization/postpack cleanup.
- `src/platform-path.js`: `platformPath(platform)` is the single source for path APIs in authored package code. Use `const path = platformPath(process.platform)` for host filesystem paths and `platformPath("win32")`/`platformPath("linux")` for platform-specific expectations; never import `node:path` directly in new or touched code (legacy imports are a shrinking ratchet in `tests/platform-path-baseline.js`). Filesystem file URLs use `fileURLToPath`/`pathToFileURL`, never `URL.pathname`.
- `hooks/`: persistent Python base and on-demand project overlay management.
- `skills/`: 16 OmAgents skills, shared scripts, and research assets; pinned Superpowers supplies 15 process skills, for 31 total.

Execution and notification state are separate. Terminal states never regress, `interrupted` is not success, and cancellation admission alone is not `cancelled`. Consumers share one Board; do not create a second task database.

### Reduced OpenCode V2 Current-Record Consumer

For the normal OpenCode V2 path, current terminal outcomes in both `pending` and `injected` notification states are V2-deliverable alongside active jobs. Each capture is immutable and parent-scoped. The complete captured identifying outcome line and detail block, a live current-outcome fingerprint, and a parent-scoped process-local presented set guard presentation and acknowledgement transitions. In-memory state is updated before a new capture is presented.

Released OpenCode 2.5.1 uses `ctx.session.hook("experimental.idle")` for heuristic, best-effort acknowledgement; deprecated `session.idle` is only an idempotent compatibility fallback. This does not prove final-request inclusion, provider success, model comprehension, or human reading, and `session.execution.succeeded` never acknowledges an outcome. Parent `session.execution.failed` and `session.execution.interrupted` clear presented evidence without changing independent child execution. Compaction and revert use `session.compaction.ended`, `session.compaction.failed`, `session.revert.staged`, `session.revert.cleared`, and `session.revert.committed`; fork handling uses `session.forked` plus `ctx.session.hook("fork")`, with no inherited acknowledgement or presented set. A successfully read V2 session with valid session data but no execution state, status, or outcome remains nonterminal/active for later authoritative reconciliation, not a claim that its child is still executing; null/missing data, thrown queries, and unknown nonempty outcomes retain conservative handling.

Genuine equivalent-terminal result/error backfill fills only previously missing fields and reopens notification as `pending`, including after injection or acknowledgement, without terminal execution-state regression. Store-initialization failure uses a diagnosed, non-durable in-memory fallback; a persistence failure prevents new presentation and acknowledgement while retaining in-memory records and persistence diagnostics. `parallel_status` remains the authoritative complete read of all retained records; Board previews, `/ps`, and TUI views do not replace it or acknowledge outcomes.

## Board Persistence and Host Ownership

Core supplies the in-memory `JobBoard`, public DTO/result contracts, and local primitives; host adapters own persistence scope:

- OpenCode V2 and DSH create independent process-local Boards. No Board Service or profile-wide writer exists, and native admission is not gated by legacy files.
- Pi's `session-board.js` owns a per-parent-Session `board.jsonl` event log, live-PID `session.lock`, child sessions, and transcripts. Core does not import that adapter or start an RPC daemon.
- `src/job-board/event-payload.js` and `checkpoint.js` retain their canonical event/checkpoint helpers; `src/storage/schema.js` remains a read-only legacy snapshot validator for diagnosis, not a production JSON store. `src/storage/json-job-store.js`, Board Service modules, and profile-ownership exports are removed.
- `src/local-artifacts.js` and `src/serial-queue.js` provide bounded local artifacts and mutation serialization without shared profile GC. Research registration, dispatch, and evidence are run-scoped with sealed plans and authorized reads.

## Skills and Assets

The final catalog contains 16 OmAgents + 15 Superpowers = 31 skills. Native background execution, `/ps`, `parallel_status`, `cancel_task`, authorized `read_artifact`, trusted research dispatch, the shared `lsp` tool, and codegraph are not skill-catalog entries. Deterministic diagnostics use the standalone doctor/health CLIs (`omagents-doctor`, `omagents-codex-doctor`, `omagents-dsh-doctor`, and `omagents-pi-doctor`) and native health records, not a model-invocable skill. They are read-only and offline by default, `--json` emits structured health, and DSH accepts exported native health through `--runtime-health <path>`. Guided routing defaults coherent delegable work to subagents while keeping trivial bounded actions on direct native tools, without imposing a methodology.

The language-neutral effective catalog contains exactly 31 IDs on every host. `src/skills/description-overrides.js` owns Superpowers description-only replacements; `catalog.js` and `render.js` apply the same transformation before parsing, so discovery, rendered metadata, and rendered frontmatter agree without moving upstream bodies or resource roots. Never edit `node_modules/superpowers`, add locale-suffixed documents, or create language-specific catalog variants. Every effective description matches `/^Use (?:when|for|only when)\b|\bTrigger\b/`, fits within 320 JavaScript UTF-16 code units, and retains the declared `Not for` references. `packages/core/test/skills.test.js` is the effective post-override lint, including grammar/UTF-16 boundary fixtures. The task boundaries and observation-versus-corpus contract live in `docs/skill-routing.md`; passing corpus or lint checks is not model-routing evidence.

`SKILL.md` is the fallback and `SKILL.<host>.md` is a complete override, not a runtime search-and-replace fragment. Do not add runtime host detection. `skill-overrides/` contains Core-owned full-content replacements selected outside the upstream source tree, currently the compact guided `using-superpowers` override; it is not a 17th OmAgents skill. Preserve native host delegation forms and the pinned Superpowers commit.

For Superpowers sources only, rendering replaces every bounded `docs/superpowers` documentation root with `docs`, preserving arbitrary following directories and leaving similar names such as `docs/superpowers-archive` unchanged. OpenCode V2, Codex, and DSH consume this Core rendering; the OpenCode V1 adapter supplies the equivalent system-prompt preference because it reads the upstream skill files directly. Existing project documents are never migrated automatically. Every rendered Superpowers skill also carries an appended documentation-path note (the `SUPERPOWERS_DOCS_PATH_NOTE` text, which deliberately avoids the legacy root literal): a legacy pre-flattening documentation tree in a user project is read-only history — new documents always go under the flattened `docs/` paths, and existing documents are never migrated, moved, or deleted.

Jinja2 templates live only under `packages/core/skills/deep-research/templates/`. There is no root `templates/` directory. Deep-research internal state and public deliverables must remain separated through `skills/deep-research/scripts/layout.py`.

Code-maintenance skills share typed findings and fail-closed verification through `skills/_shared/scripts/code_maintenance_runner.js` and `verification-runner.js`. Small bounded tasks stay direct. `refactor`, `remove-ai-slops`, and `remove-deadcode` use `loop_engine.py` only for genuinely large campaigns when the validated plan sets `plan.campaign.required`; `tech-debt-audit` stays read-only, and classification, release checks, and plan reviews do not gain default retry queues.

Only `jinja2` is automatically provisioned. Optional Python tools install on demand. Use the `agents-python-tools` skill for environment selection, paths, and CLI details rather than duplicating the full Python guide here. Never auto-delete the base or project environment.

## Verification

```bash
npm test --workspace @omagents/core
node --test tests/documentation.test.js
npm test
npm run test:eval
npm run cache:seal:offline
python -m compileall -q packages/core/skills/deep-research/scripts
python -m compileall -q packages/core/skills/_shared/scripts
# Optional public-network smoke only; never add it to CI:
OMAGENTS_LIVE_SEARCH_TEST=1 node --test packages/core/test/search-proxy-live.test.js
```

Core `prepack` materializes the pinned installed Superpowers dependency into an ignored package-local directory for npm packing; `postpack` removes only that marked materialized copy. Never commit a duplicate Superpowers source tree. Run `npm run pack:all` and `npm run test:packed` for asset and clean-room changes.

## Release

Core and all hosts share one exact version. Every release builds, tests, packs, and publishes all five packages. Core is published first, followed sequentially by OpenCode, Codex, DSH, and Pi:

`@omagents/core → @omagents/omagents → @omagents/omagents-codex → @omagents/omagents-dsh → @omagents/omagents-pi`

Do not add dependencies between host packages. Versioning, publication, and Git mutations require explicit user authorization.
