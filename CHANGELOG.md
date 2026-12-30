# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **Pi tips now appear only with the live strip.** A tip line shares the height budget alongside visible tool or lane rows, rotates every 15 seconds while they are shown, and disappears with the last row; fully idle sessions and settled runs with no visible rows mount no widget or timer.

## [0.32.0] - 2026-12-29

### Added

- **Pi unattended goals.** `/goal <task>` explicitly arms a Session-local goal with delegated-work instructions and bounded continuation at `agent_before_settle`. Goals stop on completion, cancellation, or a user-decision blocker, cancel on abort, and pause on errors, a 64-continuation budget, or identical no-progress responses, and never leak into child sessions or replacement sessions. Only a standalone directive on the final nonempty line of a completed assistant outcome counts; quoted, negated, or conflicting markers are ignored, and child contracts explicitly disable nested delegation and unattended goals. With active Board lanes, a TUI goal settles without consuming continuation budget and resumes through wake-on-idle; non-TUI waiting uses wait_for_jobs. Forked goal entries are removed, and any compaction referencing them becomes self-retaining. `/goal status` and `/goal cancel` provide direct control.

### Changed

- **Coherent delegable work now defaults to subagents.** Routing covers large-output exploration, research, implementation, and review; multi-phase, multi-repository, long-running, and fresh-context plans prefer subagent-driven-development, while only small cohesive plans stay inline. Sequential tasks are delegated serially with predecessor evidence, and context pressure triggers compaction or a fresh handoff rather than a premature progress summary.

## [0.31.2] - 2026-12-29

### Added

- **Idle Pi sessions now show rotating capability tips.** The above-editor widget displays one short English `Tip:` line covering `/ps`, `/agents`, `/send`, background tools, research, skills, LSP, Python, MCP, and diagnostics; tips rotate every 15 seconds in shuffled order without immediate repeats, emit no model context, and yield immediately to live or retained activity.

### Fixed

- **The Pi widget no longer touches the editor border.** Live activity and idle tips reserve a trailing blank line within the terminal-height budget.

## [0.31.1] - 2026-12-28

### Changed

- **The Pi above-editor live strip sizes itself from terminal height.** The fixed four-row and twelve-row caps are removed; the strip uses about 40% of terminal height (minimum four rows), keeps the overflow `└ +N more` row, and no longer spends a separate line on a `/agents` footer hint.

### Fixed

- **Windows deep-research prompt command test.** The brief/evidence test now parses the generated PowerShell command instead of treating the leading `&` call operator as an executable, restoring the Windows CI lane.

## [0.31.0] - 2026-12-28

### Added

- **Deep Research plan briefs and an evidence helper.** `plan --brief` and `run-all --brief` accept one small JSON object (`query`, `template`, `mode`, `items`, `fields`, optional settings) that fixes plan parameters once instead of rebuilding plan JSON; IDs are assigned when omitted, unknown keys and over-budget items fail closed, and the brief carries through the checkpoint. `deep_research.py evidence <task-id> --input <payload> --complete` composes canonical evidence from a compact payload (`findings`, `gaps`, optional `outcome`), derives task identity from the plan, merges the actual `--search-calls/--fetch-calls/--elapsed-seconds` usage, validates before writing, and completes the lease in one step. Child prompts lead with this path; the canonical object remains the fallback.

### Changed

- **The Pi above-editor widget is now a live tool strip.** Parent tool calls that run longer than 300 ms (nested calls stay hidden) and background lanes share at most four rows with running rows first; a running `wait_for_jobs` collapses into one `N lanes · N running · N done` row and hides the lane rows it covers, and tool rows leave the moment the call ends. Settled lane rows keep a spare slot until Board-note delivery or the next main turn. The `wait_for_jobs` tool row lists only the lanes whose state changed during that wait, with the full table on `ctrl+o`, so the strip and the transcript no longer repeat each other.
- **Dev dependencies:** js-yaml 5.6.1 and tsdown ^0.23.12 (resolving 0.23.13 on rolldown 1.6.0) with a rebuilt DSH client source map.

## [0.30.0] - 2026-12-28

### Changed

- **The DSH host line moves to `0.4.0-rc.1` and drops 0.3.x support.** All 35 `@deepseek-ai/*` dependencies, `engines.dsh` (`>=0.4.0-rc.1 <0.4.1-0`), Cordis `4.3.0`, and the Cordis Plugin Loader `1.3.0` move together so profile copies cannot shadow the host's core plugins. The Client now injects the colon-associated `remote:omagents` service, Core's DSH host manifest supports the `0.4.x` line and its fork semantics, and DSH 0.4 removed the workflow/Ralph tools that the loader fixture used. The governance baseline, host evidence probe record, packed clean-room pins, and all five READMEs are aligned; the DSH 0.3.x line and earlier are no longer supported.

## [0.29.0] - 2026-12-28

### Changed

- **Pi live lanes and tool rows now use aligned Antigravity-style rendering.** The above-editor widget keeps a fixed glyph/name/state/elapsed column layout with a 250 ms braille spinner, stable ellipsis truncation instead of scrolling marquee text, launch-order lanes, the public alias, and a tree-connected `└` hint; `/agents` and `/ps` rosters share the aligned row formatter. The eight background tools register custom `renderCall`/`renderResult` components: `wait_for_jobs` shows a compact waiting/settled/timeout/aborted header, aligned job table, `└` hints, hanging-indent word-wrapped expansion, and failure traces; `parallel_status` renders an aligned table instead of raw JSON; subagent, follow-up, cancel, artifact, and log outputs use the same compact header/hint/indented-block style.

## [0.28.0] - 2026-12-27

### Added

- **Pi lanes now support Antigravity-style continuation and inspection.** Durable `subagent` lanes persist private child sessions across separate attempts under `omagents/sessions/<parentSessionId>/`, `send_message` resumes or queues follow-ups without mid-turn steering, and `subagent_fork` inherits only completed parent turns. `/agents` and `/ps` provide readable roster/transcript details without raw JSON or full job UUIDs, with keyboard/mouse-safe cancellation, dynamic `wait_for_jobs` lane joins, writer-safe Session-local queue reconciliation, and bounded `subagentSessions` doctor health. Research and degraded Boards remain `pi --mode json -p --no-session` and non-continuable; queued prompts stay memory-only and sessions require manual cleanup through Pi's **All** picker.
- **The above-editor widget now yields to the main task.** Active lanes show live activity; completed lanes show a static last tool and final assistant message without marquee or distracting elapsed time. Unread terminal rows remain briefly available, then disappear after Board-note delivery or when a new main turn starts. History remains available through `/agents`, `/ps <job-id>`, and `/ps history <job-id>`; pin mode and `jobRef` usage hints are removed.
- **OpenCode V2 and DSH use process-local in-memory Boards.** Native `subagent`/`subagent_fork` stays available despite legacy storage failures, while DSH Remote and React retain their wire behavior. Research registration, dispatch, and artifacts are run-scoped rather than profile-global.

### Removed

- **The profile-wide Board Service and its recovery protocol are removed.** Pi now uses Session-local `board.jsonl` logs with a live-PID `session.lock`: a second live opener is read-only, dead locks are taken over automatically, and there is no `recovery_required`/`doctor --repair --yes` workflow. The Board Service/profile-ownership/JSON-store exports, OpenCode `durable-v2` candidate modules, and their dedicated recovery tests are removed as a breaking internal-surface cleanup; public `JobDto`, typed results, ArtifactRef, and Research security contracts are unchanged.

- **Pi sessions can opt in to joint conversation and file-history transitions.** With `OMAGENTS_PI_FILE_HISTORY=1`, managed `/tree`, `/fork`, `/clone`, and `/resume` operations restore the conversation position and Git worktree state together, while `/new` records a fresh baseline. Snapshots live in a per-worktree private bare Git store under `<config-dir>/omagents/file-history/<workspace-id>/snapshot.git`, bindings live in hidden Pi custom entries and fork lineage, and the user's Git HEAD, index, refs, stash, and object database are untouched. There is no files-only restore or `/rewind`; transitions require TUI confirmation, fail closed on headless/summary/mismatch cases, and use direct sanitized process execution with raw no-filter Git objects. The human-only `omagents-pi-history` CLI provides dry-run-first reachability GC, explicit `forget`, and recovery inspection/accept/rollback; the store contains plaintext sensitive local data and is not a backup.

## [0.27.0] - 2026-12-25

### Added

- **Pi subagents now expose bounded transcripts to the parent model and the TUI.** Each child's launch input, assistant text, tool calls/results, stderr, errors, and lifecycle are normalized into a 512 KiB derived transcript artifact while raw stdout/stderr artifacts stay canonical. `subagent_log` reads authorized slices (live memory or the terminal artifact) with filters and cursor pagination; `parallel_status` gains a top-level `transcripts` map while `tasks[]` stays the public `JobDto`; failed jobs add a bounded failure trace to Board notes, `wait_for_jobs`, and `/ps`. The TUI shows a non-modal live activity widget above the editor (250 ms tick only while active, retained terminal dots cleared on the next `agent_start`), `/ps <jobRef>` pins an expanded live view, and `/ps history <jobRef>` opens a scrollable overlay. Completed trusted-research jobs keep transcripts in memory only, live activity is process-local, and host-restarted jobs have no transcript. Core adds exact-size `writeArtifact` reservations, terminal `legacyProjection` refresh without a summary, a trusted owner-bound `artifact.abandon` Board-Service RPC for failed settlement cleanup, and a Pi-only `transcript` base tool (`subagent_log`) with explicit unavailable notes on other hosts.

### Fixed

- **A `recovery_required` Board Service profile is no longer a dead end.** A Board Service generation that died without a clean `stopped` record left `lifecycle.json` with `requiresReconciliation: true`, which `classifyBoardServiceRecovery()` keeps sticky by design, and a stale `profile-tenure` directory never self-heals — so one SIGKILL permanently disabled the durable Board while the remediation text pointed at an action that did not exist. Core now implements that action: `recoverBoardServiceProfile({ profileRoot, confirmQuiescent: true, operator })` refuses without an operator-confirmed maintenance window (`ERR_PROFILE_MAINTENANCE_WINDOW_REQUIRED`), refuses while a live service owns the profile kernel lock (`ERR_BOARD_SERVICE_RECOVERY_BUSY`), archives the crash evidence as `lifecycle.recovered-<timestamp>-<id>.json`, and clears the stale tenure through the existing claim-guarded `recoverProfileOwnership()`. Every host doctor registers it as the explicit `--repair --yes` action (`omagents-pi-doctor --repair --yes`, `omagents-dsh-doctor --repair --yes`, `omagents-doctor --repair --yes`), the shared Board probe now reports Board Service recovery evidence and tenures (a live `running` generation is not crash evidence, a dead-owner tenure or unresolved recovery is `fail`), and Pi names the exact command in its persistence diagnostics. The fail-closed invariant is unchanged: nothing clears the state automatically.

## [0.26.0] - 2026-12-25

### Changed

- **Parallel guidance now sizes work before fan-out.** Core tells the agent to launch only useful, ready, genuinely independent problem domains, avoid redundant scouting, batch same-shape edits, write complete owner briefs, and use risk-based verification rather than fixed verifier ratios. Pi explicitly inherits the caller's model and thinking level, uses new one-shot children for follow-up, and checks `parallel_status` after a join timeout. The contributor contract now prefers the simplest reliable and elegant correct architecture over the smallest diff.
- **Durable campaigns have an explicit resume, budget, retry, and evidence protocol.** `init` refuses to overwrite existing queues; `ensure --plan` binds resumable state to exact plan bytes; optional attempt/task budgets require reviewed increases; structured failures classify transient, permanent, interrupted, and cancelled outcomes and stop repeated no-progress keys; `complete --evidence` requires verified same-operation results; and `status --json` distinguishes drained, row-completed, and evidence-verified campaigns. `next` remains a read rather than a parallel lease, while Deep Research's existing queue and lease contracts are unchanged.

## [0.25.5] - 2026-12-25

### Fixed

- **Long-running Pi child sessions no longer fail on legitimate large JSONL records.** Pi's `agent_end` record includes the complete low-level run `messages` array, so the previous 1 MiB single-line cap aborted successful children with `JSONL_LINE_TOO_LONG` and marked completed work as failed. The default single-line and stream allowances are now 128 MiB, matching Pi's aggregate events and the raised artifact blob limit.
- **The Pi child task deadline is a no-output deadline.** `OMAGENTS_PI_TASK_TIMEOUT_MS` (default one hour) now re-arms on every streamed output chunk, so an actively working long child is not killed at exactly one hour while a stuck silent child still fails with `CHILD_TIMEOUT`.
- **Approved multi-step plans keep executing continuously.** The shared resident routing policy now directs the agent to load the matching plan-execution skill before the first task and continue in the same run across task, commit, and phase boundaries instead of ending with progress summaries; `executing-plans` and `subagent-driven-development` descriptions state the same continuous-execution expectation.
- **Long multi-lane campaigns keep their artifacts.** Core artifact quotas rise to 128 MiB per blob, 384 MiB per job, 2 GiB per parent, and 8 GiB per profile root, leaving room for a Pi job's concurrent stdout/stderr reservations and avoiding mid-campaign `This parent has reached its artifact byte limit` failures.

## [0.25.4] - 2026-12-23

### Fixed

- **Concurrent Board Service cold starts can no longer both lose the profile lock.** `acquireBoardServiceKernelLock()` treated any `SQLITE_BUSY` as proof that another live service owned the profile, but two processes opening a fresh lock database at the same instant can both observe transient lock-upgrade contention, both return `not_owner`, and both exit cleanly — leaving clients waiting for a winner that does not exist until the 15-second startup timeout degrades the Board to in-memory. The kernel-lock candidate now retries contention with jittered backoff over a bounded budget (`BOARD_SERVICE_KERNEL_LOCK_RETRY_BUDGET_MS`, 250 ms) and only reports `not_owner` after persistent contention; the client also spawns a bounded replacement candidate when a cleanly exited candidate leaves no endpoint after the settle window. A real two-process race test over fresh profiles pins exactly one owner per round, and transient contention/retry-budget behavior is unit-tested.
- **The offline cache seal no longer goes stale on release version alignment.** Its lock fingerprint now covers the dependency-relevant lockfile only (root/workspace versions and internal `@omagents/*` pins excluded), so a version bump no longer forces a network `cache:seed`; evidence fingerprints still refresh offline through `npm run cache:seal:offline`, and stale-seal errors name the right command.
- **The cache-probe host tie is hermetic.** The `verifyAiRuntime` host/`opencode` tie test in `tests/cache-probe-replay.test.js` is now opt-in through `OMAGENTS_CACHE_PROBE_VERIFY_RUNTIME=1`, so default `npm test` no longer fails on a developer machine whose installed `opencode` is newer than the pinned `@opencode/ai@2.4.5` adapter, and CI no longer passes only because a repo-local directory happens to be absent.

## [0.25.3] - 2026-12-23

### Fixed

- **The profile tenure records the real host name, not the `HOSTNAME` environment value.** `acquireProfileOwnership()` defaulted its owner record's hostname to `process.env.HOSTNAME ?? "localhost"`. Pi and other packaged Bun hosts often run with `HOSTNAME` unset (and interactive shells export their own value), so a tenure written from such a process could name `localhost` or an unrelated host — inconsistent with the recovery claim and writer marker paths in the same module and misleading to any liveness check that compares host names. The default is now `os.hostname()`, pinned by a regression test covering both a set and an unset `HOSTNAME`.

## [0.25.2] - 2026-12-23

### Fixed

- **Platform path semantics are now host-independent and governed.** Core exports `platformPath(platform)` (`path.win32`/`path.posix`), and the Board Service and Pi supervisor runtime resolvers use it so a single test covers both Windows and POSIX semantics on every OS instead of only failing later on Windows CI. AGENTS.md now requires every new or touched authored package path API to come from `platformPath(platform)` and forbids direct `node:path` imports; legacy imports are a shrinking ratchet in `tests/platform-path-baseline.js`. The Pi trusted-research fallback uses `fileURLToPath(import.meta.url)` instead of `new URL(...).pathname`, and `tests/platform-path-hygiene.test.js` bans URL-pathname filesystem paths, pins dual-platform resolver coverage, and rejects new direct `node:path` imports.

## [0.25.1] - 2026-12-22

### Fixed

- **The Board Service no longer fails to start on a packaged Pi:** `createBoardServiceClient()` spawned the service entry with `process.execPath`, which on a compiled Bun host such as Pi is the Pi executable itself, so Pi rejected `--profile-root`/`--start-request-id` and every Pi session fell back to an in-memory Board. `resolveBoardServiceRuntime()` now selects `OMAGENTS_NODE`, a current `node`/`bun` executable, the host's embedded Bun via `BUN_BE_BUN=1` (no separate Node.js or Bun installation needed on packaged Pi), or `node`/`bun` on `PATH`; a missing runtime is the typed `ERR_BOARD_SERVICE_RUNTIME_UNAVAILABLE` failure instead of a decoy spawn. `BUN_BE_BUN` is injected only through the restricted-environment allowlist for that child.

## [0.25.0] - 2026-12-22

### Changed

- **Language-neutral skill routing and effective-catalog verification:** the existing 16 OmAgents + 15 Superpowers catalog keeps exactly 31 language-neutral IDs while clarifying Office/Python, code-maintenance, planning/execution, review, release, and session-diagnosis boundaries. Core now applies one description-only Superpowers overlay consistently to discovery and rendering on all five hosts without editing upstream bodies/resources, adds preservation-safe Office recipes and capability-tool preference guidance, and lints all 31 effective descriptions for trigger grammar, the 320-UTF-16-unit cap, fixed `Not for` relationships, and metadata agreement. `docs/skill-routing.md` and all five README languages document the decision table, observation-versus-corpus boundary, and sanitized Pi shadow diagnostics; valid higher-priority Pi skills warn without becoming missing/stale or permitting user-skill mutation. The original incident was not reproduced, so no measured model-routing improvement is claimed.

- **The release gate now fails when committed build output is stale.** `packages/dsh/dist/` stays tracked so a fresh checkout can run the DSH tests without building, and the pre-flight clean-tree check still ignores it. After its build the gate now requires those paths to be unchanged, so merging a source change without the rebuilt artifacts fails with the drifting files listed instead of leaving the repository testing code that no longer exists. A same-compiler cross-checkout probe produced byte-identical output, so the comparison is a real signal rather than per-checkout noise.

- **The Board Service is portable across Linux, macOS, and Windows.** It now listens on loopback TCP (`127.0.0.1`) with a kernel-assigned port published in `endpoint.json`, replacing the Unix socket path and the Windows named pipe; the protocol, token/profile authentication, and kernel-lock single ownership are unchanged, and a peer whose address is not loopback is rejected. Residue cleanup no longer unlinks the lock journal while this process holds the EXCLUSIVE transaction (Windows refused that unlink with `EBUSY`), and a slow status probe during a cold-start storm is a retryable unavailable result rather than a fatal start failure. Temporary-profile cleanup stops every service found under the tree before deleting it, because a host derives the service profile from its job-store path, not from the directory a test created.

- **The DSH host line is pinned to `0.3.0-rc.4`.** All 35 `@deepseek-ai/*` dependencies and `engines.dsh` moved together, because the host's own plugin versions must match the profile copies. rc.4 is a dependency change, not only a version alignment: `@deepseek-ai/dsh-subagent` now depends on `@deepseek-ai/dsh-agent-preset-registry`, which pulls an `ajv`/`chokidar`/`compression` subtree into the production closure. The governance surface and supply-chain baselines are regenerated from that reviewed tree, and the DSH loader fixture resolves the pinned Ralph tool through Node instead of the retired nested layout. The offline cache seed now falls back to the public registry for a single locked fixture that a mirror cannot serve, so a lagging mirror cannot block a seed.

### Changed

- **Technical-debt prevention rules are now part of the contributor contract.** `AGENTS.md` states 14 rules, each naming the test or script that enforces it: one authoritative contract per surface, every workspace inside the root gates, no floating runtime dependency, explicit lifetime/environment/teardown for long-lived child processes, kernel-lock liveness (never file existence), complexity ratchets on named hotspots, a public-surface budget, transactional release preparation, behavior-proof-or-explicit-semantics-change for refactors, boundary-level and async-aware tests, declared platform support, docs as part of the contract, evidence-backed blockers, and no unrequested scope. `tests/documentation.test.js` pins the rules and their mechanisms so they cannot be quietly dropped.
- **Branch-first integration is the documented workflow.** Feature work lands on a topic branch, is pushed early so every branch push runs the unit/packed matrix (pull requests and `main` also run the browser composition), and is validated with `npm run release:check` before integration. Only clean, coherent commits reach `main`; `main` is never force-pushed without explicit owner authorization.
- **Branch pushes get a single Ubuntu browser lane.** The CI browser matrix shrinks to Ubuntu for topic-branch pushes so integration problems surface early without tripling macOS/Windows runner minutes; pull requests and `main` keep the full three-OS browser composition, and `tests/release-workflow.test.js` pins the layering.

- **Host onboarding is an enforceable decision.** `tests/architecture-governance-baseline.js` now records every host's Board ownership mode (`service`, `direct`, or `none`), its adapter, and the tests that prove the mode. The governance gate fails when a host has no entry, when an adapter imports `createBoardServiceClient` without a declaration, or when a service host is declared direct (and vice versa).

## [0.24.0] - 2026-12-20

### Deprecated

- **OpenCode 1.x support is frozen with a published end date.** Upstream's `v1` branch head is `v1.19.6` (2026-11-17) with no commits since, and that release ships the in-app upgrade prompt to OpenCode 2, which cannot load V1 plugin implementations. The dual `{ id, server, setup }` entry point stays as a compatibility bridge only: no new V1-only behavior or tests, and removal in the first release published on or after **2027-05-01** using the checklist in `packages/opencode/src/host-support.js`. `tests/opencode-v1-window.test.js` keeps the date documented in all five READMEs and fails the gate once the window closes.

### Changed

- **A quiet Pi startup:** a supported-but-degraded state no longer writes to stderr. Pi draws extension stderr above the TUI before the first frame, so the previous `[omagents] … owned by another Pi process` line was a red flash nobody could read. Every degradation is now recorded once by `createDiagnostics()` and surfaced where it can be acted on: an `omagents` footer chip that appears only while degraded, `/ps`, `parallel_status` (`persistence: { mode, owner, reason }`), and `omagents-pi-doctor`. A healthy session leaves both stderr and the footer empty, and a test pins zero `console.error` calls during startup. The `subagent` result also names an in-memory session instead of only describing bounded previews.

- **A second Pi usually no longer degrades at all:** the profile claim is retried over a bounded window (`CLAIM_RETRY_DELAYS`, about one second), so starting Pi while the previous instance is still flushing or shutting down now becomes the durable owner instead of an in-memory session. `recovery_required` is never retried.

- **Python environments repair themselves:** the base venv is created from the concrete interpreter rather than a version-manager wrapper, so a nix/Homebrew profile upgrade can no longer silently point an existing venv at a different Python while its `site-packages` stay behind (which made `pip` and every installed package disappear). When an existing venv still drifts, `<venv>/bin/python3` is repointed at the interpreter recorded in `pyvenv.cfg` in place, a missing `pip` is bootstrapped with `ensurepip` before any install, and an unrepairable environment fails with the exact recreate command instead of a bare "No module named pip". `omagents-pi-doctor` reports the same drift with the same remediation.

### Fixed

- **Two concurrent profile recoveries could both report success on Windows (and CI was red because of it):** `recoverProfileOwnership()` claimed a recovery by renaming the tenure to a UUID-named quarantine directory, then checked that the directory existed. On Windows `MoveFileExW` reports success to both racers, and a cross-directory directory move can be implemented as copy + delete, so both racers could observe their own quarantine copy and both return `recovered: true` — two recoverers clearing one profile, which violates the single-durable-writer invariant. Recovery is now claimed with an atomic `mkdir` of `<tenure>.recovery-claim` (owner record with pid, hostname, and acquisition time), the tenure is re-inspected under the claim, and the claim is removed in a `finally`. A claim from another live process or another host returns `ERR_PROFILE_RECOVERY_RACED` and is never stolen; a claim directory whose owner record is not readable yet is trusted as in-flight for a 5-second grace window (mkdir and the owner-record write are separate syscalls); a claim naming no live owner past that window is cleared under the same operator-confirmed window, at most once per attempt. The quarantine rename is gone entirely, so recovery leaves no renamed copy behind.

- **Background subagents never started on a packaged Pi:** the per-job supervisor is a Node script, but it was spawned with `process.execPath`, which on a packaged Pi is the Pi executable itself. Every job therefore launched `pi …/process-supervisor.js`: Pi treated the supervisor path as the user message, the child answered "your message ends with a bare path", printed prose where the JSONL contract was required, and exited 0 without ever speaking the supervisor IPC. The parent then settled as `SUPERVISOR_EXIT` ("The per-job supervisor exited before the child outcome was known") about seven seconds after start, for every subagent, with no usable diagnostic. `resolveSupervisorRuntime()` now resolves a real JavaScript runtime — `OMAGENTS_NODE` when set, `process.execPath` only when that binary is Node itself, otherwise `node` on `PATH` — and a machine with no Node runtime fails the job with `SUPERVISOR_UNAVAILABLE` naming the remedy instead of spawning a decoy Pi session. `resolvePiInvocation` also requires a `.js`/`.mjs`/`.cjs` entry before it re-invokes a script, so a packaged Pi's first positional argument can never become a child session's prompt.

- **A supervisor exit now names the real failure and keeps its artifacts:** when both child streams had already ended cleanly, the parent still emitted an opaque `SUPERVISOR_EXIT` before settlement ran, so the captured stdout/stderr were recorded in reaping evidence but never attached to the result and could not be read back. Settlement now classifies first in that case, so the terminal error is the actual fault (`JSONL_INVALID` with the parser's own message when a child printed non-JSON output, `STDIO_SETTLEMENT_TIMEOUT` when the streams never ended), the failed job keeps its `stdout`/`stderr` artifact references, and `SUPERVISOR_EXIT` remains only as a bounded fallback for a settlement that cannot finish. A supervisor that exits without a direct-exit report still never settles as completed.

- Test hermeticity: the Pi restart suite no longer reads the developer's real `~/.agents/skills` (a reserved name there changed the exposed catalog count), and the Core Python doctor probe accepts an injected process runner.

- **The clean-room reuse regressions finally run:** `scripts/test-clean-room-freshness.test.js` and `scripts/test-clean-room-node-runtime.test.js` existed but no script or workflow ever executed them, so the documented "source/lockfile invalidation and unchanged-reuse" coverage was not real. They also required a seeded offline cache and three full pack+install rounds each, which is why they were never wired in. The invalidation rules are now a pure `cleanRoomProblem()` decision that `readCleanRoom()` delegates to, and the two suites test that decision directly (10 cases, milliseconds, no cache or tarballs) as part of `npm test`.

## [0.23.0] - 2026-12-20

### Changed

- **Local Markdown web fetch:** `mcp__websearch__fetch` now reads the known URL itself and converts HTML to Markdown body text (dependency-free converter, PDF text via `pdftotext` when installed, image attachments, saved temp files for other binaries, smart truncation with saved full text, GitHub `blob`→`raw` rewriting, and a browser-UA default with one honest-UA retry on a Cloudflare challenge) instead of forwarding the URL to Exa/Keenable/You.com. Fetching consumes no search-backend quota and its output format is consistent across providers. `mcp__websearch__search` keeps its Exa → Keenable → You.com fallback, so a single provider failure never loses the request. The proxy tool descriptions and Pi's routing contract now steer the model to prefer the OmAgents search proxy for web search and URL reads. OmAgents does not add a second native fetch tool on hosts that already have one (OpenCode `webfetch`, DSH `web_fetch`, Codex `web.run open`); the Proxy's fetch is their companion with equal-or-better Markdown body output.

## [0.22.0] - 2026-12-19

### Added

- **Single-writer profile tenure and scoped result artifacts:** every durable profile Board now has exactly one owner, acquired as an atomic tenure directory and held across admission, write, flush, and readback. A runtime that fails to acquire the tenure — typically another process, or a same-process host that does not join the refcounted singleton — keeps only an instance-local, non-durable Board and unkeyed children with bounded inline results; it never writes the shared Board, writes or garbage-collects shared artifacts, or starts a keyed or research dispatch. DSH joins one refcounted runtime per profile path inside a process, so a second loader shares the durable Board. A crash, unreadable owner file, or uncertain ownership enters a read-only `recovery_required` state: this rollout has no automatic stale-lock or stale-tenure recovery and requires an explicit operator-confirmed maintenance window with every possible writer stopped. Pi takes the existing legacy lock before the `profile-tenure` directory; deleting only that legacy lock never restores durability after a tenure failure, and mixed-version concurrent writers are unsupported on every host. Legacy v2 jobs are adopted into the one physical profile (or the canonical OpenCode storage root) without creating an artifact owner.

- **Typed results, launch admission, and authorized artifacts:** a job result can carry a versioned `contentHash` over `{schemaVersion,summary,tasks,artifacts,diagnostics}`, typed artifact references, and a bounded `legacyProjection`; a legacy summary is never merged into a typed result and a mismatch is reported as `RESULT_PROJECTION_CONFLICT`. Launch admission is a durable attempt bound to a generation-qualified key (30-day key lifetime): a repeated request returns its existing attempt, an authoritative requeue opens a new generation, and crash-unknown effects are reconciled rather than retried or claimed exactly-once. `read_artifact` reads one authorized artifact by opaque id with byte offsets and at most 64 KiB per call, re-checking job scope on every call and returning the same not-found for missing and out-of-scope ids. Terminal state is never proof of process-tree reclamation; Pi records direct-leader and failed-safe evidence while descendant status stays `unknown`.

- **Bounded Pi child supervision:** Pi now parses child output with a bounded JSONL parser that applies backpressure, rejects malformed or oversized records, and separates stdout artifacts from stderr. A per-job supervisor tracks the detached group leader, proves `not_created` versus a real direct exit, keeps a five-second drain deadline after the direct exit, and never sends a signal to an unproven process group. Cancellation and timeout are classified monotonically, late output cannot resurrect a terminal record, and reaping evidence is recorded separately from the execution outcome.

- **Trusted Deep Research dispatch and completion:** registered research runs keep a profile-owned exact run identity and sealed plan bytes, so a run never re-derives its id from a workspace slug. Pi exposes native `research_create_run`, `research_seal_run`, `research_dispatch`, and `research_status` tools over immutable action snapshots; completion export revalidates findings and evidence, and trusted ingestion records a typed result with a deterministic artifact identity. OpenCode and DSH expose `research_dispatch` only as an explicit `unsupported` capability because their model-invoked subagent surfaces cannot prove the durable pre-start barrier. Trusted registered reads are Linux-only in the JavaScript path (`/proc/self/fd`); Python registered reads fail closed where ancestor pinning is unavailable, including Windows, so trusted completion ingestion returns `unsupported` on macOS and Windows while legacy non-registered deep-research keeps its single-FD fallback. Legacy deep-research workspaces remain readable and resumable without automatic migration.

- **Shared LSP engine with native host adapters:** one Core LSP engine now backs OpenCode, DSH, and Pi through a native `lsp` tool and Codex through `mcp__lsp__lsp`. It provides navigation, diagnostics, hover and symbols, status/capabilities/reload, and preview-first `format`, `rename`, `rename_file`, and `code_actions` with a durable recovery inspection. Servers come from `~/.omagents/lsp.json` or a trusted-project `<root>/.omagents/lsp.json` (trust plus an approved command); verified TypeScript 6.0.x and 7.1.x layouts are detected automatically, and language servers are always user-installed. A workspace with no resolvable server exposes no tool and starts no process, and registration never enters the default MCP catalog. Reads are authorized inside the workspace and re-hashed at settlement. Every write action returns a preview token; applying additionally requires a host-issued grant bound to that exact preview and a host-proven secure mutation capability, so apply, rollback, and recovery return `unsupported` without touching the workspace when either is missing. Codex ships a self-contained stdio runtime inside its plugin cache and exposes the tool only when the host explicitly attests one-connection/one-session isolation together with a session role and a canonical workspace root; the default installer supplies no such evidence, so Codex stays fail-closed. Registration, `status`, and `capabilities` can be available wherever a server resolves, but actions that read or re-hash workspace documents (navigation, symbols, diagnostics verification, reload synchronization, and every edit preview or apply) need descriptor-relative secure reads, which the JavaScript engine provides only on Linux; macOS and Windows return `unsupported` instead of a pathname fallback, and applying edits additionally needs the Linux-only secure mutation primitive and an out-of-band grant.

- **Pi async waits and wake-on-idle:** `wait_for_jobs` provides explicit joins on the existing Core Job Board with live partial-result TUI status, a 120000 ms default timeout, and `settled`, `timeout`, `aborted`, and `no-active` outcomes. Native `agent_start`/`agent_settled` tracking sends one deduplicated lightweight `omagents-board-wakeup` only for an idle TUI parent with pending outcomes. Busy/waiting parents and result bodies keep the ordinary Board-note path; non-TUI and startup reconciliation never auto-wake, aborting never cancels children, and Pi guidance prohibits `sleep` polling without requiring a blocking turn.

### Verification

- **Offline lifecycle evaluation and cache seal:** `npm run test:eval -- --suite all` runs the deterministic core, LSP navigation, and LSP recovery suites against the real Core/Pi adapters with raw traces, metrics, and validity documents; an unimplemented or unproven sample can never pass. `npm run cache:seal:offline` recomputes schema/eval/source/lockfile fingerprints and verifies the existing offline cache without network access, and `npm run test:packed` fails fast when that seal, a dependency, or a fingerprint is missing. `npm run test:browser` accepts only `OMAGENTS_PLAYWRIGHT_EXECUTABLE` or the pinned pre-provisioned Chromium. Only explicit `npm run cache:seed` and `npm run browser:install` may use the network, and CI/publish run them in a separate preparation phase before verification.

### Changed

- **Pi routes parallel lanes from its resident contract:** the compact Pi contract now carries a Pi-specific `<Parallel_Execution>` section because Pi exposes no system-prompt section and the retired parallel-execution catalog skill no longer supplied that routing. It states when to split lanes, that several `subagent` calls in one message really do run concurrently, one join instead of a per-turn wait, the real one-shot child facts, and every registered background tool (`subagent`, `wait_for_jobs`, `parallel_status`, `cancel_task`, `read_artifact`, the four trusted research tools, `lsp`, and `/ps`), so no capability stays invisible on the default path. `PI_CONTRACT_VERSION` is now 2, and the new test pins the section, the concurrency sentence, and one-by-one tool coverage.
- **Five-package version alignment:** all five packages, the workspace lockfile, documentation version references, and tests align at `0.22.0`.

### Fixed

- **Cross-platform CI failures on fresh checkouts:** the offline cache seal no longer hashes derived build output — `packages/dsh/dist` is excluded from the source fingerprint because tsc emits byte-unstable output across checkouts (jsx-runtime import and union-type member ordering follow filesystem enumeration order), which made every fresh-checkout seal stale after `npm pack` rebuilt dist; the tarball sha256 in the pack manifest covers built artifacts instead. Derived Python bytecode caches (`__pycache__/` and `.pyc`, plus `.DS_Store`) are likewise excluded: `publish.yml` seals the cache before `npm test` runs, and the deep-research suite then writes bytecode in-tree, so the publish-time seal was stale again even with dist excluded. The release clean-tree gate now also ignores a rebuilt `packages/dsh/dist` (git-tracked build output the prepack regenerates), so the publish no longer fails at the final `assertCleanWorkingTree` on the same tsc byte-instability. Profile-tenure and LSP transaction journal directory fsyncs are now best-effort (Windows `FlushFileBuffers` requires write access a read-only directory handle lacks), fixing the `ERR_DURABLE_STORE_REQUIRED` degradation of every durable Board on Windows and the failing `pi-startup`/`pi-restart`/`lsp-recovery` lifecycle samples. The `lsp-recovery-rollback` lifecycle sample now expects the fail-closed `rollback_failed` outcome where secure file reads are unsupported (macOS/Windows) instead of asserting a Linux-only accepted rollback. LSP host-tool tests compare the spawned server cwd by realpath (macOS `process.cwd()` reports the physical `/private/var` path) and accept `unsupported` for outside-root reads on platforms without descriptor-relative reads. The LSP protocol client now destroys the child's stdio streams and unrefs the process after the shutdown/kill chain, so a child that refuses to die (or an orphaned grandchild holding the pipes) can never keep the parent test process alive — this un-hung the Windows `lsp-engine` suite; the shared test harness sweeps deferred temp-directory removals at process exit because node:test runs `after` hooks in registration order and Windows refuses to remove a directory a live child still uses as its cwd. The deep-research Python tests resolve the mkdtemp fixture root (macOS TMPDIR lives behind the `/var` symlink that the secure-read anchor chain refuses), generated group dispatch ids use `-` instead of `:` so the completion manifest cache filename is valid on Windows, and the Windows-unsupported registered-read CLI test is skipped like its siblings. Profile-ownership tests import the module through a `file://` URL in the spawned contender (a bare `D:\` path is not a valid ESM specifier on Windows) and accept the concurrent-recovery loser's post-rename `free` state as well as the raced rejection. The tenure-replacement acknowledgement test now drives one post-replacement context request so the fenced store deterministically observes and reports the loss on every platform instead of racing the pending notification save.

## [0.21.3] - 2026-12-17

### Changed

- **Pi Board note stays at the request tail:** `insertNote()` now attaches the complete Board block to the final user turn (or appends one final user message after a tool result) instead of inserting it before the conversation. A Board update therefore leaves every earlier message byte-identical, so Pi's provider-side cached history prefix survives instead of being invalidated on each change. Notification semantics, the routing-contract-first rule, and one complete block per new terminal outcome are unchanged; no measured cache, cost, or latency claim is made.
- **Root README prompt-cache table:** all five README languages now document which hosts keep OmAgents' per-turn content out of the cached history prefix (OpenCode, DSH, and Pi), and that Codex has no per-turn OmAgents segment. The table states placement only and explicitly does not promise a cache-hit rate, token saving, or cost reduction.
- **Five-package version alignment:** all five packages, the workspace lockfile, documentation version references, and tests align at `0.21.3`.

## [0.21.2] - 2026-12-17

### Added

- **Pi package gallery metadata:** `@omagents/omagents-pi` now declares `pi.image` and `pi.video` pointing at absolute raw-GitHub assets under `docs/assets/pi/` — a 1600×900 cover, a 30-second demo rendered from a real Pi 1.10.0 session transcript, a poster, and a GIF — and adds Pi discovery keywords (`pi-coding-agent`, `pi-extension`, `subagents`, `background-agents`, `job-board`, `superpowers`). The cover and demo are never shipped in the npm tarball.
- **Pi README and launch kit:** the Pi README now leads with the background-subagent value proposition, install command, 30-second demo, and the honest Job Board semantics, and `docs/promotion/pi-launch.md` collects positioning, channel copy, a launch checklist, and guardrails.
- **DSH, OpenCode, and Codex package assets:** each host now ships a 1600×900 cover and a demo recorded from the real host surface — a screen recording of the DSH Web Job Board (restart and Reconnect included), a 40-second `tmux` capture of the OpenCode 2.5.1 TUI running two background subagents through `/ps`, and a 30-second `tmux` capture of Codex 0.178.0 spawning two native subagents. Sources (`capture.mjs`, `record.mjs`, `render.mjs`, `demo.html`, `cover.html`) stay under `docs/assets/<host>/` and never enter an npm tarball.
- **Host package READMEs and launch kits:** `packages/opencode/README.md`, `packages/codex/README.md`, and the DSH README now lead with their host-specific value proposition, install command, demo, capability table, troubleshooting, and honest semantics. `docs/promotion/opencode-launch.md` and `docs/promotion/codex-launch.md` add positioning, channel copy, checklists, and guardrails.

### Changed

- **Pi package description:** the npm/pi.dev description now reads “Background Pi subagents with a durable Job Board — plus 34 skills, MCP servers, and Python tooling.”
- **DSH, OpenCode, and Codex package metadata:** descriptions and discovery keywords now state each host's real capability (DSH durable Job Board; OpenCode background visibility; Codex skills catalog budget), and OpenCode/Codex gain `homepage`, `repository.directory`, and package-specific `files` allowlists.
- **Package-surface coverage:** new tests pin the OpenCode and Codex package entries, exact Core dependency, publish allowlists, metadata, and that every README hero/demo asset exists in the repository.
- **Five-package version alignment:** all five packages, the workspace lockfile, documentation version references, and tests align at `0.21.2`.

## [0.21.1] - 2026-12-17

### Fixed

- **Pi skill collisions with user and project skills:** `resources_discover` now scans Pi's higher-priority skill locations — `<agent-dir>/skills`, `~/.agents/skills`, and in a trusted project `.pi/skills` plus every `.agents/skills` up to the repository root — and skips materializing same-named OmAgents skills while removing stale cached copies. Pi keeps the higher-priority skill without a `[Skill warnings]` collision, and removing the override restores the OmAgents copy on the next session. Skills Pi itself would reject never reserve a name, and custom `settings.skills` paths remain Pi's own precedence domain.

## [0.21.0] - 2026-12-17

### Added

- **Pi host (`@omagents/omagents-pi`):** OmAgents now installs as a real Pi package through `npx @omagents/omagents-pi`, which delegates to `pi install npm:@omagents/omagents-pi@<version>`. Pi receives all 34 Core-rendered skills through its native lazy catalog (`resources_discover`), the shared MCP catalog through `pi.registerMcpServer()`, deduplicated PATH injection, first-session non-blocking Python base provisioning, and a compact resident Superpowers routing contract that defers to an existing Superpowers Pi bootstrap.

- **Pi background Job Board:** `subagent` starts an independent `pi` child process (`OMAGENTS_PI_ROLE=subagent`) and returns a Core Job Board ID immediately; `parallel_status`, `cancel_task`, and `/ps` read the same durable Board at `<config-dir>/omagents/job-board.json`. Completion and failure come from the child outcome, cancellation sends `SIGTERM` and escalates to `SIGKILL` after five seconds, restart reconciliation marks unfinished jobs `interrupted`, and terminal outcomes are injected once and stay `injected` because Pi has no acknowledgement boundary. A child with no outcome within `OMAGENTS_PI_TASK_TIMEOUT_MS` (default one hour; non-positive disables) fails with `CHILD_TIMEOUT`: the deadline sends `SIGTERM` and records the failure, then `SIGKILL` follows five seconds later. One Pi process is the durable writer for a profile via `omagents/job-board.lock`, published atomically from a fully written temporary file; a second live process keeps an in-memory Board for its own jobs instead of reconciling or overwriting the profile file, and an unwritable config directory falls back to that same in-memory Board. Every save re-checks the lock and refuses to write when it names another process.

- **On-demand loading documentation:** all five README languages now describe lazy skill bodies, DSH `on-demand` MCP tools through `mcp__<server>__load_tools`, first-use Python provisioning, the compact routing contract, Pi's native lazy catalog, and Pi's `injected`-only Board semantics.

### Changed

- **Five-package release alignment:** release tooling, the publish workflow, packed clean rooms, and documentation now align and publish `@omagents/core → @omagents/omagents → @omagents/omagents-codex → @omagents/omagents-dsh → @omagents/omagents-pi`.

- **DeepSeek Harness 0.3 host line:** `@omagents/omagents-dsh` now targets DSH `>=0.3.0-rc.3 <0.3.1-0` with every pinned `@deepseek-ai/*` dependency at `0.3.0-rc.3`, Cordis `4.2.1`, and the Cordis Plugin Loader `1.2.1`; React and React DOM move to 19 and the Node floor to `^24.22.3 || >=26.13.1`. The 0.2.x line is no longer supported. The native DSH `subagent` tool no longer accepts `cwd`, so DSH tool mapping and skill overrides direct children to use the caller's workspace directory and absolute paths in the prompt. Test fixtures move to `dsh-session-store`/`dsh-session-data` session construction, the root tool registry, and the `webserver/entry-url` authenticated URL contract. Board storage path, persistence fields, notification semantics, Remote authorization, cancellation behavior, compaction-safe context, and Client UI are unchanged.

- **DSH lazy skill providers:** `registerDshSkills()` now registers native `omagents` and `superpowers` skill providers through `ctx.skills.registerProvider()` instead of eagerly rendering and registering 34 runtime skills. Catalog lists return metadata-only candidates with absolute paths and directory resource bases; only `ctx.skills.get()` renders the selected DSH body. Per-skill discovery and render failures degrade only independent skills health, unchanged names keep runtime-level precedence, and provider disposal invalidates native discovery.

- **DSH on-demand MCP tool loading:** `registerDshMcp()` now forwards DSH 0.3 `toolLoading` on both the native manager and `McpClient.Config` paths. Large catalogs (`agentmemory` with 54 tools, and `github`) register with `on-demand`, exposing only `mcp__<server>__load_tools` and a prompt catalog until an agent loads specific tools for its own scope. Small and Deep Research-critical servers (`websearch`, `context7`, `codegraph`, `grep_app`, and explicit search providers) remain `eager`; user-defined profile rows still take precedence and control their own `toolLoading`.

- **DSH resident routing contract:** top-level DSH prompts now include a compact Superpowers routing contract instead of the complete rendered `using-superpowers` body. The contract preserves skill-before-action rules, brainstorming and systematic-debugging routing, announcement, and user-precedence behavior, while the full body stays available through the lazy skill catalog. Subagent prompts still omit the controller contract.

- **DSH first-use Python base provisioning:** the Host no longer starts Core base provisioning at startup. `provisionDshPython()` returns a memoized, single-flight `ensure()` that `registerDshSkills()` invokes only when a rendered skill body references Core's base Python path, so non-Python skills such as `brainstorming` remain immediate. A provisioning failure marks only Python health degraded without rejecting the skill body, and a later request retries. Project overlays, the base path, and automatic `jinja2`-only installation are unchanged.

### Fixed

- **Codex multi-agent and Codegraph rendering:** Codex skills now describe both schema generations — V1 (`fork_context`, `send_input`, `resume_agent`, `close_agent`) and V2 (`fork_turns`, `followup_task`, `list_agents`) — instead of presenting V2-only arguments as the default, and the rendered Codegraph tool name is `mcp__codegraph__codegraph_explore`. Regression tests pin both contracts.

- **DSH live-agent recovery reads:** recovery reads live Agent session events through the supported async `Session.readEvents()` instead of the deprecated synchronous `snapshotEvents()`.

- **OpenCode V2 restart and multi-step recovery:** pending and previously injected current outcomes remain deliverable across primary contexts and process restarts until heuristic idle acknowledgement. File-backed captures are flushed before presentation, and failed or interrupted parent turns defer acknowledgement until a later healthy primary context.

- **Conditional current-outcome fingerprints:** complete captured outcome blocks, live fingerprints, and parent-scoped process-local presented entries now guard injection and acknowledgement. Released OpenCode 2.5.1 uses the `experimental.idle` session hook for heuristic best-effort acknowledgement; deprecated `session.idle` remains only an idempotent compatibility fallback, while execution success alone acknowledges nothing.

- **Equivalent-terminal backfill:** genuinely missing result/error fields reopen the current notification as pending, including after injection or acknowledgement, without regressing terminal execution state. Repeated observations that add no missing field remain no-ops.

- **Interruption, compaction, revert, and fork handling:** released child interruption reasons distinguish cancellation, interruption, and restart reconciliation; parent failures never rewrite independent child execution. Exact compaction/revert events conservatively clear presentation evidence without execution rollback, and forks inherit neither Board ownership nor acknowledgement or presented evidence. Valid session data without execution state, status, or outcome remains nonterminal for later reconciliation rather than being treated as proof that the child is executing.

- **Diagnosed non-durable fallback:** OpenCode store-initialization failure retains an explicitly diagnosed in-memory best-effort path rather than claiming durability. File-backed flush failure retains records and diagnostics while preventing new presentation or acknowledgement; `parallel_status` remains the authoritative complete read of retained records.

- **Search Proxy non-text content validation:** the local Proxy now validates MCP `text`, `image`, `audio`, `resource_link`, and embedded `resource` block shapes on both the remote-client and router boundaries. Malformed blocks and unknown types become fallback-eligible `protocol` failures instead of being returned as success, while valid non-text content is preserved unchanged.

## [0.19.0] - 2026-12-15

### Added

- **Durable Job Board v2 Core:** versioned snapshots, immutable per-parent semantic events, UTF-8 segmented delivery records, exact attempt correlation, recovery barriers, revert/supersession handling, retention tombstones, and checkpoint encoding now provide a flush-confirmed foundation for recoverable background-task delivery. Existing stores upgrade in memory without an open-time rewrite, and legacy OpenCode V1, Codex, and DSH notification behavior remains unchanged.

- **Inactive OpenCode V2 durable candidate adapter:** an internal host-port composition now covers durable dispatch, exact successful-primary message ID/hash acknowledgement, typed capacity barriers, compaction checkpoints, crash/restart recovery, fork/revert handling, and global semantic/segment ordering. Production `setupV2()` still supplies no candidate port, so this release does not activate candidate delivery, change the default Board path, or claim released-host support; activation remains blocked until a released host provides both final post-hook successful-primary IDs+hashes and typed, attempt-correlated capacity errors.

### Security

- **CI actions pinned to immutable SHAs:** every third-party GitHub Actions reference in `ci.yml` and `publish.yml` now pins the full 40-character commit SHA with the release tag as a trailing comment instead of floating major tags, and a new root `.github/dependabot.yml` schedules weekly `github-actions` and `npm` update pull requests. This satisfies the operational-security rules of the external plugin catalog scanner (awesome-ai-plugins) that scores this repository before accepting its listing.

- **Synthetic test credentials are now scanner-legible:** all fixture secrets across the test suites use the `example-` value prefix (for example `example-exa-secret`) — the convention external secret scanners recognize as non-secrets — so the same values keep passing catalog scans without weakening any assertion. `.env` is now git-ignored so real local credentials can never be committed accidentally.

## [0.18.5] - 2026-12-08

### Fixed

- **DSH recovered notification delivery:** a recovered outcome now becomes `injected` only after its complete block is present in the runtime snapshot committed to the owning parent session. Previously the first assembly marked it injected before the final refreshed snapshot, so a two-pass AgentLoop request could omit the notification entirely.

- **OpenCode Job Board injection:** the Board is now a dedicated text part instead of being concatenated into the Superpowers bootstrap or user text. Replaying a transformed request no longer risks a duplicate bootstrap, legacy blocks are extracted without losing surrounding text, and an empty Board removes only its own part. This is a composition correctness fix, not a cache claim.

- **Legacy Superpowers documentation trees are read-only history:** the path flattening taught models to write new documents under `docs/`, but a project that still carries a pre-flattening tree could lure the model into treating it as the repo's convention and writing fresh design/plan documents into it (observed on a real project). Every rendered Superpowers skill now carries an appended documentation-path note — legacy trees are read-only history, new documents always go under the flattened `docs/` paths, and existing documents are never migrated, moved, or deleted — and the OpenCode V1 system-prompt preference states the same rule. The note deliberately avoids the legacy root literal so the no-residual-root sweep still holds.

- **OpenCode adapter loads without installed dependencies:** the host runtime (Bun) caches failed module resolutions for the whole process lifetime, so a development worktree whose `npm install` had not finished when the project-local `.opencode/plugins/index.js` first loaded stayed broken until the host restart, even after the install completed — silently falling back to the globally-installed plugin. The adapter now imports Core through the bare specifier with a sibling-source fallback (`../../core/src/index.js`, the relative form already shipping in `job-presenters.js`); published installs resolve both to the same package, so import semantics are unchanged.

## [0.18.4] - 2026-12-04

### Fixed

- **Windows transient sharing failures during atomic state replacement:** the shared loop engine and both deep-research state writers now retry `os.replace` and cleanup unlinks when Windows reports a transient sharing violation (`ERROR_ACCESS_DENIED`, `ERROR_SHARING_VIOLATION`, or `ERROR_LOCK_VIOLATION`). Scanners, search indexers, and antivirus software can briefly hold a handle on a freshly written temporary file even though the queue lock serializes every writer, which intermittently failed concurrent queue mutations. Retries are bounded with exponential backoff, so real permission failures still surface and temporary files are still cleaned up after exhaustion.

## [0.18.3] - 2026-12-04

### Fixed

- **Stale packed clean-room accumulation:** isolated verification clean rooms now record an owner PID marker and are pruned only when they match the expected prefix, are not the kept previous root, are real directories, are older than six hours, and have no live owner. Symlinked candidates are rejected before canonicalization, keep matching works across symlinked temp bases, removal failures are warnings rather than fatal errors, and unrelated temporary entries are never touched.

- **Unbounded persistence diagnostics:** job-store and job-board failures now coalesce equivalent `code`/`operation`/`phase`/`message` entries, retain the first cause, and update `occurrences` plus `lastAt` instead of growing the list. Both lists are hard-capped at 100 entries, corrupt-store diagnostics survive write-failure trimming, and OpenCode status serialization exposes the coalesced fields when present.

- **Complete JSONC installer parsing:** the OpenCode installer now handles a leading BOM, line and block comments outside strings, escaped quotes and backslashes, comment markers inside strings, and trailing commas after actual values. Block comments act as token separators, unterminated comments fail closed, and comma-only containers such as `[,]` or `{,}` remain invalid so malformed configs are never silently rewritten.

## [0.18.2] - 2026-12-02

### Fixed

- **Windows symlink/junction parent traversal:** Deep Research now resolves each workspace component before applying a following `..`, preventing Windows' normalization-first `Path.resolve()` from discarding a junction and selecting its lexical parent. This closes the remaining 0.18.1 hole that could overwrite an unrelated legacy `plan.json`, and keeps direct and aliased spellings on the same physical run. Aliases resolving into internal run/loop storage still fail before mutation; ordinary parent traversal, missing path components, legitimate linked workspaces, legacy storage, and repeat-run recovery remain supported.

## [0.18.1] - 2026-12-02

### Fixed

- **Shared loop queue integrity and durable state:** queue mutations now use per-queue interprocess locking, locked reloads, and same-directory atomic replacement with failure cleanup. Authoritative row/state validation rejects malformed tasks and stats, ambiguous aliases, conflicting duplicates, unknown IDs, and terminal-state regressions while preserving valid legacy numeric and generic queue rows.

- **Deep Research exact-run layout and workspace safety:** nested working directories recover the exact run ID instead of a slug-prefix match. Canonical workspace, checkpoint, queue, and storage identity checks plus physical symlink/`..` resolution prevent wrong-run and legacy-workspace overwrites. Existing legacy workspaces, unnamespaced queues, and old checkpoints retain their safe recovery paths without implicit migration.

- **Evidence-backed completion and fail-closed orchestration:** explicit task completion now requires contained findings bound to the selected task and a confirmed queue transition. Helper return codes, checkpoint writes, and gap output identity/schema/freshness are checked so missing, malformed, stale, or failed handoffs cannot advance to gap analysis, reporting, packaging, or a false completion announcement.

- **Recoverable pre-research and gap scheduling:** durable schedule reconciliation covers no/partial/all-add interruptions and the pre-research queue-add/checkpoint-counter gap, including old-writer states without new metadata. The exact consumed queue snapshot is validated through the shared engine contract, scheduled identities remain unique, invalid batch sizes fail closed, and retirement waits for the complete pending set to drain. Recovery therefore dispatches the required `pre-3` instead of skipping it and does not prematurely finalize, retire rounds, or drift iteration counters.

## [0.18.0] - 2026-11-30

### Fixed

- **OpenCode 2.x Code Mode tool names in rendered skills and research prompts:** current OpenCode 2.x hosts expose MCP server tools through Code Mode as `tools.<server>.<tool>`, so the flat spellings taught to models (`websearch_search`, `codegraph_codegraph_explore`, `github_list_issues`, provider-specific names, and the rest) no longer matched real tool paths. `OPENCODE_V2_TOOL_MAPPING` in Core now maps every MCP tool spelling to its Code Mode form for the `opencode-v2` host (`websearch_search` → `tools.websearch.search`, `github_list_issues` → `tools.github.list_issues`, and so on) while OpenCode 1.x keeps the flat names, native tools such as `webfetch` keep their direct names on both, and Codex/DSH mappings are unchanged. Deep-research Python orchestration prompts now name all three host forms (OpenCode 1.x, OpenCode 2.x Code Mode, Codex/DSH), and shared skill tables plus README guidance in all five languages document the split.

- **Privilege escalation timeout semantics:** the skill claimed a stalled `sudo`/`pkexec` is "killed" by the tool timeout, but OpenCode 2.3.1+ moves timed-out foreground commands to the background instead of killing them, leaving a password-blocked escalation attempt lingering as a background task. The guidance now describes the stall-then-linger behavior while keeping the probe-first chain unchanged.

### Added

- **Search Proxy MCP initialize protocol negotiation:** the stdio server now echoes any requested protocol revision it supports (2025-03-26, 2025-06-18, and 2026-07-28) and otherwise answers with the legacy 2025-06-18 baseline, so hosts that probe the newest revision first (OpenCode 2.4+, Codex `McpProtocolMode::Auto`) settle on it in a single round instead of falling back after a mismatch. No MCP registration declares a `protocol` field — the built-in Search Proxy is held to the same automatic negotiation as every other server — and both behaviors are pinned by stdio negotiation tests plus V2 registration guards.

- **Codex skills catalog budget default:** the installer now writes `skills.max_context_tokens = 10000` (the documented cap) into Codex's `config.toml` when the key is unset — the 34 bundled skills exceed Codex's default 2% available-skills catalog budget, which truncates skill descriptions or omits skills entirely on models with unknown context windows. A user-set value is never overwritten; an existing `[skills]` table or top-level dotted `skills.*` keys receive the assignment inserted in place (a second `[skills]` table would be invalid TOML), and only an absent skills configuration gains the table inside the managed marker block. Installer tests pin all four shapes plus idempotence, and the packed-installs gate asserts the budget line from the real tarball CLI.

- **Plugin update guidance:** the README (all five languages) gains an Updating chapter documenting OpenCode's plugin update semantics for OmAgents — a bare package name never self-updates and rerunning the installer only refreshes configuration, `opencode plugin check`/`opencode plugin update` install updates manually, and following `@omagents/omagents@latest` or a version range enables startup + 24-hour automatic updates with a safe fallback to the previous version. Codex and DSH update by rerunning their installers.

### Changed

- **DSH 0.2.2-rc.5 dependency alignment:** DSH's `latest` channel moved from 0.2.2-rc.3 to 0.2.2-rc.5 (the 0.2.2 line never shipped an official release; the 0.2.3 line remains alpha-only), so all 23 pinned `@deepseek-ai/*` dependency versions and the `engines.dsh` floor move from `0.2.2-rc.3` to `0.2.2-rc.5`. The rc.3→rc.5 tarballs differ only in version metadata with zero API changes, the same bump lands in the packed/browser harness (`DSH_VERSION` in `scripts/packed-harness.js`) and the browser `dshEngine` evidence fixture, and the bounded range still excludes the 0.2.3 line — the floor rises so rc.3/rc.4 hosts cannot install a package whose pinned plugins would shadow their older core plugins.

## [0.17.1] - 2026-11-27

### Fixed

- **Privilege escalation doas branch:** the decision tree now runs `doas -n <command>` instead of bare `doas`, which defaults to a TTY password prompt — the exact hang the skill exists to prevent in TTY-ful SSH sessions. The rendering test pins the decision-tree line itself rather than a token that also appears in the prose.

## [0.17.0] - 2026-11-27

### Added

- **Privilege escalation skill:** a 19th OmAgents skill, `privilege-escalation`, stops agents from dying on bare `sudo` in TTY-less shells. Privileged commands route through a probe-first chain — `sudo -n`, `pkexec`, `run0`, `doas` — with correct pkexec mechanics (absolute executable paths, `--disable-internal-agent`, `tee`/`sh -c` for root file writes), never-rules (no bare sudo, no password piping, no double-wrapping self-elevating commands, no sudoers weakening), platform fallbacks, and a manual hand-off when no tool can prompt. Skill counts move to 19 OmAgents / 34 total across all README languages, AGENTS guides, the DSH doctor skill, and pinned tests.

## [0.16.3] - 2026-11-27

### Added

- **Built-in OpenCode websearch defaulting:** the OpenCode installer now writes `"websearch": false` into the resolved `opencode.json` when that key is absent, removing OpenCode 2.x's built-in `websearch` tool so agents reach the automatic Search Proxy's `websearch_search`/`websearch_fetch` instead of a same-named host tool without OmAgents failover. The default is also applied when the plugin is already installed, so rerunning the installer upgrades existing installs without manual config edits. An explicit `websearch` value is never overwritten, `--keep-websearch` skips the default, OpenCode 1.x (which has no built-in websearch tool) treats the key as inert, and all four README languages document the behavior.

## [0.16.2] - 2026-11-27

### Changed

- **Superpowers upgraded from 6.4.2 to 7.0.2** (pinned to `22f0b46`): the 15 process skills, the dual V1/V2 plugin entry shape, and the `docs/superpowers` documentation roots are unchanged, so host integration needs no code changes. The V2 bootstrap now also registers on the `compaction` and `generate` hooks so every request shape shares the cached prompt prefix, brainstorming was rewritten to ask fewer and sharper questions, and the subagent-driven-development and executing-plans helpers are much harder to point at the wrong repository or the wrong task. Test assertions that pinned the old brainstorming gate sentence and the single-listener compaction hook were updated for the new upstream content and hook surface.

## [0.16.1] - 2026-11-25

### Changed

- **Process-scoped Exa deprioritization**: automatic Search Proxy calls still start with Exa → Keenable → You.com, but a fallback-eligible Exa failure moves Exa to the end of the route for every later call in the same Proxy process. Subsequent calls use Keenable → You.com → Exa across sessions sharing that process until the Proxy is recreated; the state is memory-only and has no cooldown or persistence. Generic tool descriptions now use provider-neutral routing language.

## [0.16.0] - 2026-11-25

### Added

- **Automatic search MCP Proxy**: `OMAGENTS_SEARCH_PROVIDER=auto` is now the default when unset or empty. A self-contained Core-owned local `websearch` Proxy exposes generic `search` and single-URL `fetch` and follows Exa → Keenable → You.com, with at most one attempt per provider after fallback-eligible failures. Empty success, authentication/permission/parameter/non-retryable failures, and caller cancellation do not fall back. Each backend attempt has a 30-second budget, giving a three-attempt call an approximate 90-second backend upper bound, and responses identify the provider and fallback. Explicit `exa`, `keenable`, and `youcom` retain direct registration, optional credentials, and native tool behavior. User-owned `websearch`/`youdotcom` entries and host-native web tools remain outside automatic wrapping/failover, and documentation warns that eligible fallback can disclose the same query or URL to Exa, Keenable, and You.com. Codex installs a relocatable copy of all six Proxy modules and replaces stale copies, provider entries, and credentials on reinstall. Deep Research and Doctor render the selected route, including exclusive generic Proxy instructions in automatic research-child prompts; all four README languages document the lifecycle and privacy boundary.
- **You.com search provider**: explicit `youcom` registers direct `youdotcom` MCP with optional `YDC_API_KEY`, using keyed `https://api.you.com/mcp` with Bearer authentication or keyless `https://api.you.com/mcp/free` without an Authorization header or OAuth flow. The [official You.com MCP documentation](https://you.com/docs/agents/mcp-server#choose-your-setup) advertises 100 queries/day for keyless use; keyless does not imply anonymous traffic or no provider logging. Automatic You.com attempts map `maxResults` to `count`, pass only `url` to `you-extract`, and omit unsupported `objective` and `maxCharacters` without local query rewriting or response truncation. Existing Exa/Keenable success metadata is unchanged, while You.com success after two eligible failures adds ordered `fallbacks` history and readable per-failure lines. Codex scopes Bearer environment ownership by server: direct `youdotcom` writes `bearer_token_env_var = "YDC_API_KEY"` rather than the secret, while automatic Proxy stdio environment behavior is unchanged; changing provider or credentials still requires reinstall and a Codex restart.

## [0.15.0] - 2026-11-20

### Changed

- **Superpowers documentation paths**: Core-rendered skills replace every `docs/superpowers` documentation root with `docs`, preserving arbitrary following subdirectories. OpenCode V2 now uses Core as the single registration path for all 33 skills, V1 injects the equivalent path preference, and existing project documents are not migrated automatically.

## [0.14.2] - 2026-11-17

### Changed

- **DSH plugin discovery metadata**: `@omagents/omagents-dsh` now publishes its package-specific homepage, author, and monorepo directory so custom plugin indexes can link users to the correct guide and source directory.

### Fixed

- **OpenCode 2.3 native subagent compatibility**: V2 tracking no longer requires the removed `background` argument, and generated guidance uses the current `subagent` contract. `sessionID` follow-up rounds remain on the native completion path without reactivating sticky Board outcomes or duplicating jobs.
- **Release registry confirmation**: `scripts/publish-all.js` now waits about five minutes for a just-published version to appear in npm instead of 60 seconds, so ordinary registry propagation no longer fails the four-package publish gate and forces manual reruns.

## [0.14.1] - 2026-11-16

### Fixed

- **DeepSeek Harness 0.2.2-rc.3 compatibility**: every `@deepseek-ai/*` dependency is pinned to `0.2.2-rc.3` and `zod` is aligned at `4.6.6`, so a profile copy no longer shadows the host's newer core plugins and the Host keeps its core services. `engines.dsh` is narrowed to `>=0.2.2-rc.3 <0.2.3-0`, the only release line exercised.
- **DSH bundle row insertion**: `cordis.patch.yml` now declares the bare `@omagents/omagents-dsh` row as a root `insert`. rc.3 treats a patch without `insert` as an id-targeted override, so the previous bare row was skipped with `patch: entry "omagents" not found` and neither the Host nor its Web Client loaded.
- **Built-in MCP manager**: when the composed profile contains an enabled `@deepseek-ai/dsh-mcp-manager` row, MCP registration waits for both `tools` and the native `mcpManager` service instead of providing a conflicting fallback; profiles without that row keep the OmAgents-owned adapter.
- **Native subagent tracking on rc.3**: activation results are correlated to the durable child session through `ctx.subagents.resolveName`, lifecycle events use the required `parentSessionId`, and cancellation passes `{ kind: "user" }` authority without a parent id.

## [0.14.0] - 2026-11-15

### Added

- **Shared Core and explicit host packages**: the private npm workspaces root now contains `@omagents/core`, `@omagents/omagents`, `@omagents/omagents-codex`, and `@omagents/omagents-dsh`. Core owns host-neutral Job Board state, durable storage, skills, MCP resolution, Python environments, and research assets, and is installed automatically rather than as a separate user plugin.
- **Standalone Codex product**: `@omagents/omagents-codex` provides the no-argument Codex installer, Core-rendered skills, MCP serialization, native subagent guidance, and shared Python provisioning.
- **Complete DeepSeek Harness product**: `@omagents/omagents-dsh` includes all 33 skills (18 OmAgents + 15 Superpowers), native asynchronous subagent lifecycle tracking, `/ps`, `parallel_status`, `cancel_task`, durable restart recovery, and independent capability health.
- **Native DSH Web Job Board**: an authorized Typert Remote `watchJobs` stream supplies revisioned whole-set frames to a native React Client with filters, details, notification state, confirmed cancellation, reconnect synchronization, permission handling, and degraded-health displays.

### Changed

- **Package architecture**: OpenCode remains `@omagents/omagents` with its V1/V2 descriptor and native background-subagent behavior, while shared implementation moves to Core. Host packages depend only on the exact aligned Core version, never on one another.
- **Aligned release policy**: every release builds, tests, packs, and publishes all four packages at one version. Publication is Core first, then OpenCode, Codex, and DSH sequentially for deterministic failure handling; DSH publishes built Host and browser artifacts so users never compile source.
- **Documentation and verification**: all four README languages, contributor guidance, package-scoped agent guides, packed-install checks, real Loader coverage, and native Web Job Board documentation now describe the multi-host product and its actual cancellation, recovery, authorization, and security behavior.

### Removed

- **Legacy monolithic installation and implementation layout**: the root CLI host dispatcher, old Codex installation path, duplicated host-neutral MCP/skill logic, and the monolithic root parallel implementation have no supported compatibility layer. Codex and DSH are selected only through their explicit packages.

## [0.13.1] - 2026-11-12

### Changed

- **Websearch always uses the hosted Exa MCP**: `https://mcp.exa.ai/mcp` remains the endpoint for every configuration. Anonymous access works without setup; setting `EXA_API_KEY` now adds an `x-api-key` header to the remote MCP for authenticated, higher-limit access instead of launching a local `exa-mcp-server` process.

## [0.13.0] - 2026-11-12

### Changed

- **Deep Research deliverable/state separation**: `--workspace` now contains only public deliverables and a human-readable `README.md` index. New runs store plans, raw findings, curated inputs, derived artifacts, checkpoints, and provenance under `.omagents/deep-research/<run-id>/`; main and pre-research loop queues are isolated by the same run ID. Existing legacy workspaces retain their original paths and loop keys without automatic migration.
- **Deep Research packaging**: machine manifests track internal files separately from the public deliverable index. Custom Markdown deliverables are preserved, and README links resolve relative to the README's actual location.

### Fixed

- **Deep Research path consistency**: new provenance always uses `<run-dir>/logs/provenance.jsonl` instead of depending on whether `artifacts/` exists; legacy root/`artifacts/` timelines are combined on read. Gap analysis and audit readers now use the same canonical internal paths with legacy root fallback. Workspaces named `artifacts` keep their correct anchor.
- **Deep Research input and instruction safety**: new runs whose public workspace would contain internal storage are rejected before writing. Agent output paths include shell-specific quoting and structured resume argv, Markdown deliverable links are URL-encoded, and malformed required plan/checkpoint JSON fails clearly instead of producing empty manifests or tracebacks.

## [0.12.0] - 2026-11-12

### Added

- **Persistent Python base + project overlays**: OmAgents tools reuse `~/.venvs/omagents`, while project dependencies can use an on-demand `<project-root>/.omagents/venv`. The new `hooks/project-venv.js` CLI provides `ensure`, `python`, `pip`, and `run`; a switchable `.pth` overlay shares base imports without `--system-site-packages`, gives project packages precedence, and hides base during project pip operations so declared dependencies always install locally. Python minor-version mismatches and broken interpreters fail without automatic deletion.
- **Python environment diagnostics and tests**: doctor now checks overlay targets, normal/project-only isolation, and version compatibility. Unit and real-Python integration tests cover reuse, idempotence, path safety, project-over-base precedence, and Codex hook packaging.

### Changed

- **Idempotent Python provisioning**: OpenCode and Codex now share `hooks/python-env.js`. Existing base environments are reused, only missing core packages are installed, pip uses `<python> -m pip`, and Codex logs distinguish creation from reuse instead of unconditionally installing `jinja2` on every session start. Internal interpreter commands use `-I` against cwd module shadowing, and project ensure sanitizes inherited project-only mode during normal-mode verification.
- **Python dependency routing skills**: agent-only tools explicitly use the base interpreter; project-declared dependencies use `.omagents/venv` through the project CLI. Existing project `.venv` directories remain untouched, and non-core tools remain on-demand.

## [0.11.1] - 2026-10-28

### Fixed

- **Local MCP startup timeout (V2)**: built-in local MCP servers (`agentmemory`, `codegraph`, `context7`, and `websearch` when `EXA_API_KEY` is set) are registered with `timeout: { startup: 180s }`. On a cold npx cache, `npx -y <pkg>` must download the package before the server can answer the MCP initialize handshake, which can exceed the host's default startup timeout (~30s). Worse, killing the timed-out process mid-download never populates the npx cache, so every subsequent startup failed identically (`mcp connect failed: Request timed out`). Warm-cache startups are unaffected (sub-second). Remote servers and the V1 registration path are unchanged; a user-defined `timeout` in a builtin's config is respected.

- **doctor skill**: the MCP connectivity checks probed stdio servers with `--help`, which those servers ignore — they block on stdin forever, so the check itself hung. The checks now redirect `< /dev/null` (stdio MCP servers exit cleanly on stdin EOF), and the context7/websearch rows reflect the local-first registration from v0.11.0.

## [0.11.0] - 2026-09-30

### Changed

- **Local-first MCP registration**: built-in MCP servers now prefer locally-run processes over remote endpoints where that does not add a credential requirement, mirroring the existing `GITHUB_TOKEN` conditional pattern:
  - **`context7`** now always runs locally via `npx -y @upstash/context7-mcp` (works without a key; setting `CONTEXT7_API_KEY` passes it through to raise rate limits).
  - **`websearch`** (exa) runs the local `npx -y exa-mcp-server` **when `EXA_API_KEY` is set**; without a key it stays on the free hosted `https://mcp.exa.ai/mcp` endpoint, so zero-config users are unaffected.
  - `github` / `grep_app` are unchanged — there is no maintained npx-equivalent local GitHub MCP server (the official one is a Go binary/Docker image), and `grep_app` has no local equivalent at all.
  - User-defined MCP config still takes precedence (both V1 and V2), and `mcp-servers/base.json` is unchanged so the remote websearch endpoint remains the keyless default.

### Added

- **Tests**: V1 env-conditional registration is exercised end-to-end via `getRegisteredMcps` (local context7 with/without `CONTEXT7_API_KEY` pass-through, local/remote websearch by `EXA_API_KEY`); V2 MCP registration test now asserts the same conditional shape.

## [0.10.1] - 2026-09-28

### Fixed

- **Duplicate plugin activation inside the OmAgents source repo**: when OpenCode runs in this repository, the repo's own `.opencode/plugins/*.js` are auto-discovered as project plugins _in addition to_ the globally-installed `@omagents/omagents` from the user's config, so every skill/MCP/tool/hook was registered twice (`opencode plugin list` showed three entries). The published package now detects when it runs inside the OmAgents source repo (project `package.json` name + project-local `.opencode/plugins/index.js`, walking up from `ctx.location.directory` on V2 / `ctx.directory` on V1) and yields — the local working-tree checkout becomes the single active copy, which is also what developers editing the repo want. Other projects are unaffected.

## [0.10.0] - 2026-09-28

### Added

- **OpenCode 2.x support** (dual V1/V2 plugin, one package): the default export of `.opencode/plugins/index.js` is now a `{ id: "omagents", server, setup }` descriptor — V1 hosts call `server()` (or scan the named `OmagentsPlugin` export on older releases), V2 hosts read `id` + `setup()`. Previously the V1-only function default export made V2 reject the plugin entirely (`PluginModule.LoadError: Plugin must export a default definition with an id and an effect or setup function`). No new runtime dependency: the descriptor is a plain object, so neither `@opencode/plugin` (V2 SDK) nor `@opencode-ai/plugin` (V1 SDK) is imported.
  - **V2 skill registration**: every `skills/<name>/SKILL.md` is registered via `ctx.skill.transform` with a built-in lenient frontmatter parser (per-skill error containment so one bad payload can't disable the plugin).
  - **V2 MCP registration**: built-in servers registered via `ctx.mcp.transform` in the V2 config shape (the V1 `enabled` key is stripped); existing user-defined servers are never overridden.
  - **V2 parallel engine**: intercepts native `subagent(background: true)` calls via `ctx.tool.hook`, reads the child session ID from the tool result's structured `metadata.sessionID`, tracks completions from synthetic `<subagent ...>` notices and `session.idle` / `session.execution.*` events, injects the Job Board and the V2 system prompt via `ctx.session.hook("context")`, and registers `parallel_status` / `cancel_task` (via `ctx.tool.transform`) plus `/ps` (via `ctx.command.transform`, skipped when the user defined their own).
  - **V2 PATH injection + compaction note**: via `ctx.shell.hook("create.before")` and `ctx.session.hook("compaction")`.
  - superpowers 6.4.x's V2 half (`default.setup`) is now invoked on V2 hosts, so superpowers skills/bootstrap work there too.
- **New tests** (`tests/plugin-v2.test.js`): V2 setup registration (skills, MCPs incl. user-config precedence, tools, `/ps`), end-to-end background-subagent tracking against a fake V2 context, shell PATH injection idempotency, compaction note idempotency, V1-context guard.
- **`npx @omagents/omagents opencode`**: respects an existing native V2 `plugins` array in `opencode.json` (adds there instead of mixing keys) and detects object-form (`{ "package": ... }`) entries when checking for an existing install.

### Fixed

- **V1 hook idempotency** (V1 hosts may invoke both the named export and `default.server`): system-prompt injection, job-board injection, PATH prepending, and the compaction note are now deduplicated; Python venv provisioning runs at most once per process.
- **Job Board terminal states are sticky**: a job already marked `completed`/`error` no longer regresses when its completion notice is re-scanned on a later turn; only a missing result summary is backfilled.
- **Python provisioning no longer requires the V1 `$` shell**: uses `node:child_process`, so it works in both runtimes.
- `.opencode/plugins/parallel.js` default export is now a valid V2 descriptor (no-op `setup`) so V2 auto-discovery in this repo no longer logs a `PluginModule.LoadError` for it.

## [0.9.2] - 2026-09-28

### Fixed

- **npm package kills the OpenCode process that loads it** (affects 0.7.0 – 0.9.1 when used as an OpenCode plugin): the package `main` pointed at the root `index.js` CLI wrapper, whose module-level code dispatches on `process.argv[2]` and calls `process.exit(1)` for unknown commands. OpenCode imports the plugin via `main`, so every `opencode run <message>` (argv[2] set) died with `[omagents] Unknown command: run` before the session started. `main` now points at the plugin entry (`.opencode/plugins/index.js`, the pre-0.7.0 layout); the `bin` entry still points at the CLI wrapper, so `npx @omagents/omagents <codex|opencode>` is unchanged. Users on a cache pinned to 0.7.0–0.9.1 should update to 0.9.2.

## [0.9.1] - 2026-09-28

### Fixed

- **OpenCode cannot start in this repo** (developer machines only): OpenCode auto-discovers and loads every `.js` file in the project's `.opencode/plugins/` directory as a plugin, calling exported functions as hooks. `setup.js` — a CLI script, not a plugin — exported `setupOpencode()`, which returns `undefined` when the plugin is already installed. The `undefined` return was treated as the plugin's hooks, crashing plugin init (`Cannot read properties of undefined (reading 'config')`) and making `opencode run` / the desktop app fail with `Unexpected server error` in this directory. This had also been silently logging `plugin config hook failed` since v0.8.0 introduced the file.
  - `.opencode/plugins/setup.js` moved to `setup/opencode.js` (out of the auto-discovered directory). The `npx @omagents/omagents opencode` command is unchanged.
  - npm-package consumers were never affected (the cache path is not auto-discovered); this only manifested when developing inside the repository.

### Changed

- **`.opencode/.gitignore` now also excludes `package.json` and `package-lock.json`**: OpenCode auto-installs the `@opencode-ai/plugin` SDK into `.opencode/` when loading project plugins (observed: files created at the exact second of plugin loading). These are host-generated artifacts and must not be committed.

## [0.9.0] - 2026-09-27

### Changed

- **superpowers upgraded from 6.1.1 to 6.4.2** (pinned to `8ca22dba`): brings OpenCode 2.0 support, the new `diagnosing-superpowers` skill, rebuilt `executing-plans` with native inline execution, leaner `writing-plans`, plan-scoped SDD workspaces, and numerous workflow fixes.
- **prettier upgraded** from `^3.3.0` to `^3.9.9`.

### Fixed

- **superpowers 6.4.x default-export compatibility**: `loadSuperpowers()` now resolves the V1 plugin function from both old (`default` is a function) and new (`default` is a `{ id, server, setup }` V2 descriptor) module shapes, falling back to the named `SuperpowersPlugin` export. Without this fix, superpowers hooks silently failed to load with superpowers >= 6.4.
- **package-lock.json version drift**: lock file was pinned at 0.3.1 while package.json was at 0.8.2; regenerated in sync.
- **`.opencode/.gitignore` committed**: the file existed in the documented project structure but was never tracked in git.

### Removed

- **Stale `@opencode-ai/plugin` references**: no code imports the SDK (the plugin is dependency-free ESM JavaScript); removed the outdated mentions from AGENTS.md instead of recreating a `.opencode/package.json`.

## [0.8.2] - 2026-07-20

### Fixed

- **Background subagents env setup no longer warns on read-only shell config**: `ensureBackgroundSubagentsEnv()` now enables the environment variable for the current process immediately and only attempts to persist it to shell config as a silent best-effort. This removes the `EACCES: permission denied, open ~/.bashrc` message seen in OpenCode.

## [0.8.1] - 2026-07-16

### Fixed

- **config.toml duplicate key error**: installer now strips ALL orphaned omagents sections (including from older installs without markers) before writing. Line-by-line scanning replaces fragile regex.

## [0.8.0] - 2026-07-16

### Changed

- **Subcommand-based CLI**: `npx @omagents/omagents codex` / `npx @omagents/omagents opencode` replace the old auto-detect approach. No more `isMain` detection issues on Linux.
- **Unified naming**: both platforms use `setup.js` (`.opencode/plugins/setup.js`, `.codex/plugins/setup.js`).

### Added

- **OpenCode setup command** (`.opencode/plugins/setup.js`): `npx @omagents/omagents opencode` automatically adds `"@omagents/omagents"` to `opencode.json` plugin array.

## [0.7.4] - 2026-07-16

### Changed

- **Cross-platform Windows support**: all venv paths, Python commands, and PATH separators now detect platform at runtime (`Scripts` vs `bin`, `python` vs `python3`, `;` vs `:`).
- **Hook script rewritten as Node.js**: `hooks/setup-venv.sh` replaced with `hooks/setup-venv.js`. Codex hook command changed to `node ${PLUGIN_ROOT}/hooks/setup-venv.js`. No bash dependency.

### Added

- **AGENTS.md cross-platform rule**: Design Principle #7 requires all code changes to work on Linux, macOS, and Windows.

## [0.7.3] - 2026-07-16

### Fixed

- **Codex SessionStart hook JSON output**: `setup-venv.sh` now outputs `{`}` to stdout (Codex requires JSON), with all informational messages redirected to stderr.

## [0.7.2] - 2026-07-16

### Fixed

- **Add shebang to index.js**: `npx @omagents/omagents` was executing the file as a shell script because the `bin` entry lacked a `#!/usr/bin/env node` shebang line.

## [0.7.1] - 2026-07-16

### Fixed

- **Codex installer: add marketplace registration**: installer now writes `marketplace.json` to the cache root and registers `[marketplaces.omagents]` in `config.toml`, matching the expected Codex plugin discovery flow.

## [0.7.0] - 2026-07-16

### Added

- **Unified entry point** (`index.js`): re-exports the OpenCode plugin when imported as a module, and runs the Codex installer when executed as CLI (`npx @omagents/omagents`).
- **Codex CLI auto-install** (`.codex/plugins/install.js`): all-in-one installer that copies the plugin to `~/.codex/plugins/cache/omagents/omagents/local/`, generates `.mcp.json` and `plugin.json` at install time, copies skills with tool name mapping, and enables the plugin in `~/.codex/config.toml`. No marketplace required.

### Changed

- **Codex installation simplified**: replaced `codex plugin marketplace add` + `codex plugin add` with a single `npx @omagents/omagents` command.
- **`.mcp.json` format fixed**: removed `type` field (Codex infers transport from `command` vs `url`).
- **GitHub MCP in Codex**: uses `bearer_token_env_var` in `.mcp.json` instead of top-level config.toml headers.
- **`package.json`**: `main` changed to `index.js`, added `bin` field, removed `sync`/`sync:check`/`prepublishOnly` scripts.
- **CI**: removed `npm run sync` step, added syntax checks for `index.js` and `.codex/plugins/install.js`.
- **Cross-platform installer**: replaced Perl-based `sync-platform.sh` with pure JS installer (works on Windows).
- **README updated** (4 languages): Codex section now uses `npx @omagents/omagents`.

### Removed

- **`scripts/` directory**: `sync-platform.sh`, `templates/`, `tool-mapping.txt` — all replaced by `.codex/plugins/install.js`.
- **`.agents/plugins/marketplace.json`**: no longer needed; installer writes directly to plugin cache.
- **`tests/sync-platform.test.js`**: tests for the deleted sync script.
- **`.codex-plugin/` and `.claude-plugin/` from `.gitignore`**: no longer generated as committed artifacts.

## [0.6.0] - 2026-07-15

### Added

- **Codex CLI plugin support**: OmAgents can now be installed as a Codex plugin via marketplace. Users run `codex plugin marketplace add omagents/omagents` and `codex plugin add omagents@omagents`.
- **Cross-platform sync script** (`scripts/sync-platform.sh`): generates `.codex-plugin/` artifacts from source skills with OpenCode-to-Codex tool name mapping.
- **Shared MCP definitions** (`mcp-servers/base.json`): single source of truth for built-in MCP servers, reused by both OpenCode and Codex plugins.
- **Python venv setup hook** (`hooks/setup-venv.sh`): shared script that creates `~/.venvs/omagents` and installs `jinja2`, invoked by Codex `SessionStart` hooks.
- **Codex marketplace** (`.agents/plugins/marketplace.json`): npm-sourced marketplace entry for Codex plugin discovery.
- **`prepublishOnly` script**: automatically runs `npm run sync` before `npm publish` to include generated `.codex-plugin/` in the tarball.
- **Integration checklist** (`docs/INTEGRATION-CHECKLIST.md`): step-by-step verification for OpenCode and Codex.
- **Design spec and implementation plan** (`docs/specs/` and `docs/plans/`).

### Changed

- **MCP definitions refactored**: `.opencode/plugins/index.js` now imports from `mcp-servers/base.json` instead of hard-coding MCP server definitions.
- **CI workflow**: runs `npm run sync` to verify the sync script works; removed `git diff` check since generated artifacts are no longer committed.
- **Tool name mapping** (`scripts/tool-mapping.txt`): reverse-maps OpenCode-specific tool names (e.g., `websearch_web_search_exa`) to Codex equivalents (e.g., `web_search`) in generated skills.
- **Superpowers skills bundled**: superpowers skills are copied into `.codex-plugin/skills/superpowers/` during sync, without tool mapping applied.
- **README updated** (4 languages): added Codex installation instructions, removed Claude Code section.

### Removed

- **Claude Code support**: dropped in favor of focusing on two open-source platforms (OpenCode + Codex). Claude Code users can still use superpowers directly or configure MCP servers manually.
- **`.claude-plugin/` directory**: deleted and added to `.gitignore`.
- **`.codex-plugin/` from git tracking**: now a generated artifact, gitignored, distributed via npm.
- **`bin-src/` directory**: Claude-specific `bin/` wrappers, no longer needed.
- **Committed generated artifacts**: `.claude-plugin/` and `.codex-plugin/` are no longer committed to git. They are generated by `npm run sync` and included in npm packages via `prepublishOnly`.

## [0.5.0] - 2026-07-10

### Added

- **Deep Research Phase 0: Pre-research Landscape Scan**: new `pre_research.py` script using the shared loop engine to iteratively scan the web for current entities before generating a research plan. Ensures research items are based on real-world, up-to-date data rather than stale model knowledge. New CLI subcommands: `scan`, `scan-next`, `scan-complete`, `scan-evaluate`, `scan-finalize`.
- **Current date injection**: all pre-research task descriptions, dispatch instructions, and subagent prompts now include the current date (e.g., "Current date: July 2026") and instruct the agent to include the current year in search queries and not rely on training data.
- **Report date in templates**: all three report templates (survey, comparison, technical) now display `Research conducted: July 2026 (2026-07-10)` in the report header.
- **Template-aware fields**: `comparison` template now generates 7 fields (Overview, Key Technologies, Evidence, Latest Version, Strengths, Weaknesses, Pricing/License). `technical` template generates 6 fields (adds Architecture, API/Interface, Performance).
- **Configurable plan options**: new CLI flags `--max-loops`, `--batch-size`, `--search-tools`, `--language`, `--pre-research` for `plan` and `run-all` subcommands.
- **Extended DEFAULT_CONFIG**: `max_pre_research_loops`, `min_pre_research_candidates`, `min_pre_research_sources`, `confidence_weights`, `audit_weights`.
- **`--skip-pre-research` flag** for `run-all` to bypass the landscape scan phase.

### Changed

- **`build_tasks()` now covers ALL items x ALL fields**: previously only generated tasks for the first item and first two fields. Now generates one task per item per search source type, covering all required and optional fields.
- **`add_items()` respects `config.search_tools`**: generates web, github, and codebase tasks based on configured tools (was hardcoded web + github only).
- **Batch dispatch**: orchestrator now dispatches up to `batch_size` tasks at once instead of one at a time, enabling true parallel subagent execution.
- **Source-aware gap analysis**: gap-fill tasks now select the appropriate source type based on field category (Legal→github, Technical→codebase, Performance→web) instead of always defaulting to web.
- **Multi-dimensional confidence assessment**: `assess_confidence()` now considers source count, relevance, and cross-source agreement with configurable weights (was: source count + relevance average only).
- **Unicode-aware keyword extraction**: cross-cutting insights now extract CJK (Chinese/Japanese/Korean) keywords in addition to English (was: English-only `\b[a-zA-Z]{5,}\b`).
- **Language-agnostic supplemental marker**: raw report uses "Supplemental" instead of hardcoded Chinese "补充信息".
- **Dynamic SVG dimensions**: coverage heatmap cell/margin sizes now scale based on item/field count.
- **Configurable audit weights**: audit scoring penalties now read from `plan.config.audit_weights`.
- **Dynamic artifact discovery**: package manifest now scans the artifacts directory for additional files.
- **Template preserved across resume**: orchestrator state now saves and restores the report template through pause/resume cycles.

### Fixed

- **Orchestrator template loss on resume**: the `--template` flag value was lost when resuming with `--resume`, causing comparison plans to regress to survey template. Template is now saved in `orchestration_state.json`.
- **`merge.py` silent fallback**: unknown finding types now emit a warning and are bucketed as "other" instead of silently being treated as "web".
- **Word-aware truncation**: comparison table cell truncation now cuts at word boundaries instead of mid-word.

## [0.4.1] - 2026-07-10

### Fixed

- **Deep Research workspace path**: SKILL.md examples no longer create a `research/` subdirectory. The `--workspace` flag now uses a topic slug directly in the current working directory (e.g. `--workspace agent-frameworks`), with a naming guideline added. The `deep_research.py` docstring examples were updated to match.

## [0.4.0] - 2026-07-10

### Added

- **Deep Research LLM report polishing**: new `polish` subcommand and `report --polish` flag. After the Jinja2 template generates a raw `report.md`, it is backed up to `artifacts/report_raw.md` and the agent (LLM) rewrites it into coherent prose — merging multi-source bullet lists into flowing narrative, writing a real executive summary, ensuring language consistency, and preserving SVG charts and source citations.
- **Deep Research polish prompt template**: `prompts/polish_report.md` provides structured instructions for the LLM polishing phase.
- **Deep Research `polishing` orchestration phase**: the `run-all` pipeline now pauses between `reporting` and `auditing` for LLM polishing, with automatic resume via `--resume`.

### Changed

- **Deep Research workspace structure**: intermediate artifacts now live in `artifacts/` instead of the workspace root. Final deliverables (`report.md`, `summary.md`) and inputs (`plan.json`, `findings/`) remain at root.
  - `findings_merged.json` → `artifacts/findings_merged.json`
  - `gap_report.json` → `artifacts/gap_report.json`
  - `audit_report.json` → `artifacts/audit_report.json`
  - `provenance.jsonl` → `artifacts/provenance.jsonl`
  - `package.json` → `artifacts/package.json`
  - `README.md` → `artifacts/README.md`
  - `report_raw.md` → `artifacts/report_raw.md`
- **Deep Research synthesize.py**: multi-source field values are now merged into a single coherent text (longest value as primary, others as "补充信息") instead of being labeled as "Conflicts". Added `short_value` (truncated to 150 chars) for comparison table cells.
- **Deep Research templates** (comparison/survey/technical): fixed Markdown table rendering using Jinja2 `-%}` whitespace control. Table cells now use `short_value`. Removed "Conflicts" section from detailed findings.

### Fixed

- **Deep Research comparison table**: blank lines between table rows caused Markdown renderers to split the table into multiple independent tables. Fixed with Jinja2 `-%}` whitespace control on `{% for %}` / `{% endfor %}` blocks.

## [0.3.2] - 2026-07-10

### Fixed

- **deep-research SKILL.md**: subagent prompt now instructs writing findings via bash (`cat > file << 'EOF'`) instead of the `write` tool. Subagent sessions run in a temporary working directory, so `write` to absolute paths outside it triggered an opencode confirmation dialog. Using bash avoids this since bash has blanket allow permissions.

## [0.3.1] - 2026-07-10

### Fixed

- **loop_engine.py**: `complete` and `fail` commands now accept both integer `id` and string `task_id` identifiers. Previously, deep-research tasks with string IDs (e.g. `task-flyio`) caused a `ValueError` because the engine forced `int(task_id)`.

## [0.3.0] - 2026-07-10

### Added

- **Deep Research provenance tracking**: append-only `provenance.jsonl` logs phase-level events (plan_created, gap_detected, report_generated, audit_completed). Backward-compatible, optional.
- **Deep Research inline SVG charts**: 5 pure-SVG chart generators (no JS, no external deps) embedded directly in Markdown reports:
  - Coverage Heatmap: item × field grid, color-coded by confidence
  - Source Distribution Donut: web/github/codebase proportion
  - Research Timeline: horizontal phase-level timeline from provenance
  - Comparison Radar: multi-dimensional radar chart (comparison template, 2+ items)
  - Confidence Bar Chart: high/medium/low/none distribution
- **Deep Research integrity audit** (`audit.py`): 4 automated checks (missing_sources, conflicting_data, coverage_gaps, source_duplicates) with 0-100 score and recommendations. Results embedded in report.
- **Deep Research artifact package** (`package.py`): generates `package.json` manifest and `README.md` index for complete research workspace.
- **Deep Research meta-orchestration** (`orchestrate.py`): pausable state machine for full pipeline (plan → dispatch → gaps → merge → report → audit → package). Agent calls `--resume` after subagent dispatch.
- **Project SVG icon**: Unified Bot design with violet/gold palette (`assets/omagents-icon.svg` + `.png`)
- **Design spec**: icon design documentation (`docs/specs/`)

### Changed

- `synthesize.py`: generates SVG charts from findings data, embeds in Markdown templates, logs provenance, includes audit results
- `deep_research.py`: 6 new subcommands (audit, package, provenance, status, run-all, + existing run renamed to run-all)
- `plan.py`: logs `plan_created` event to provenance
- `gap_analysis.py`: logs `gap_detected` event to provenance
- All 3 Markdown templates (survey, comparison, technical): SVG chart embedding points + audit results section
- `SKILL.md`: updated command table (10 commands), new sections for SVG Charts, Provenance, Audit, Package, Run-All
- `ROADMAP.md`: restructured with 0.3.x short-term, moved completed 0.2.x items to completed section

## [0.2.1] - 2026-07-10

### Added

- **Loop Engine** (`skills/_shared/scripts/loop_engine.py`): durable task queue with init/next/complete/fail/status/summary/reset/add commands. State persists in `.omagents/loops/<skill>/tasks.json`, survives context clearing, retry logic (3 attempts then blocked)
- **12 new skills** (total 17): init-deep, doctor, remove-ai-slops, remove-deadcode, github-triage, tech-debt-audit, lsp-guide, ast-grep, work-with-pr, pre-publish-review, hyperplan, refactor
- **8 skills use loop engineering**: deep-research, remove-ai-slops, remove-deadcode, github-triage, tech-debt-audit, pre-publish-review, hyperplan, refactor
- **Job Board persistence**: parallel.js saves Job Board to `job-board.json`, auto-restores on restart (running jobs marked completed)
- **Job Board session isolation**: each session only sees its own jobs (fixes cross-session leak)
- **Compaction hook**: `experimental.session.compacting` preserves loop engine and Job Board state across context compaction
- **Python prerequisite check**: warns with install instructions if Python 3 is not found
- **AGENTS.md**: project-level AI agent context file with design principles and common mistakes
- **ROADMAP.md**: short/mid/long-term development roadmap
- **PULL_REQUEST_TEMPLATE.md**: PR checklist with loop engineering reminder
- **CODE_OF_CONDUCT.md**: Contributor Covenant 2.1
- **SECURITY.md**: vulnerability reporting policy and response timeline
- **26 unit tests**: plugin structure, skills frontmatter, loop engine workflow (init/next/complete/fail/retry/add/status/summary/reset)
- **Prettier config**: match existing code style (no semi, double quotes)
- **Multilingual README**: 4 languages (English, Simplified Chinese, Japanese, Korean) with language switcher
- **LSP guide skill**: decision tree for LSP vs codegraph vs grep vs ast-grep
- **AST-grep skill**: structural code search and rewrite with grep fallback
- **Hyperplan skill**: adversarial plan review with 3 parallel critics (security, architecture, edge cases)
- **Refactor skill**: systematic code refactoring with loop engine verification

### Changed

- Pin superpowers to commit `d884ae04` (v6.1.1) in package.json
- CI: add `npm ci`, prettier check, loop_engine py_compile, `node --test`
- agents-python-tools SKILL.md: clarify only jinja2 is pre-installed, others on-demand
- deep-research SKILL.md: integrate with loop_engine.py for task state management

### Fixed

- Remove incorrect `templates/` root-level directory from README and CONTRIBUTING.md (lives in `skills/deep-research/templates/`)
- Fix agents-python-tools SKILL.md claiming tools are "pre-installed" (only jinja2 is auto-installed)
- Update CHANGELOG.md with missing v0.1.1 through v0.1.4 entries

## [0.1.4] - 2026-07-10

### Changed

- Version bump

## [0.1.3] - 2026-07-10

### Changed

- CI: use Node 24 for native OIDC trusted publishing support
- CI: upgrade actions to v5, add repository url for provenance

## [0.1.2] - 2026-07-09

### Fixed

- OIDC trusted publishing configuration

## [0.1.1] - 2026-07-09

### Added

- Scoped package name (`@omagents/omagents`)
- Superpowers bundled as dependency
- OIDC auto-publish via GitHub Actions

### Changed

- Revamped README with badges, For Humans/LLM Agents sections, highlights, uninstallation

### Fixed

- Disable OAuth flow and use GITHUB_TOKEN for github MCP

## [0.1.0] - 2026-07-09

### Added

- **Deep Research skill**: multi-source, iterative research workflow with items × fields matrix, gap detection loop, and Jinja2 report templates (comparison, survey, technical)
- **Parallel Execution engine**: intercepts OpenCode's native `task(background: true)` to track background jobs, inject Job Board into LLM context, and provide `/ps` command + `cancel_task` tool
- **Parallel system prompt injection**: via `experimental.chat.system.transform` hook, gives all agents (build, plan) parallel dispatch capabilities
- **Auto-enable background subagents**: writes `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true` to shell config on first load
- **Superpowers integration**: bundled as npm dependency, hooks merged with graceful degradation
- **5 MCP servers**: agentmemory, codegraph, context7, websearch, github — auto-registered via config hook
- **5 bundled skills**: deep-research, parallel-execution, agents-python-tools, markitdown-converter, playwright-web-scraping
- **Python venv auto-provisioning**: creates `~/.venvs/omagents` and installs `jinja2` on first session
- **shell.env hook**: prepends venv bin and skill script directories to PATH
- **TUI state file**: writes job board snapshot to `~/.local/share/opencode/storage/omagents/tui-state.json` for future TUI sidebar integration
