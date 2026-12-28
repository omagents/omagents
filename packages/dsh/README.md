# @omagents/omagents-dsh

**A process-local Job Board for real DeepSeek Harness subagents — in the Web UI and the terminal.**

[![npm version](https://img.shields.io/npm/v/@omagents/omagents-dsh.svg)](https://www.npmjs.com/package/@omagents/omagents-dsh)
[![DSH profile](https://img.shields.io/badge/dsh-0.4%20profile-8B5CF6)](https://github.com/omagents/omagents/tree/main/packages/dsh#readme)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

OmAgents for [DeepSeek Harness](https://github.com/deepseek-ai/dsh) tracks native asynchronous
subagent sessions in one process-local Board per Host runtime and renders them in a native React
panel inside the DSH Web UI. Cancellation is reported by the Host, never guessed; a restart begins
with a fresh in-memory Board rather than restoring a profile snapshot. One install also adds 31
skills, the shared MCP catalog, and first-use Python.

![OmAgents for DeepSeek Harness — a Job Board for real subagents](https://raw.githubusercontent.com/omagents/omagents/main/docs/assets/dsh/dsh-package-cover.png)

## Installation

```bash
dsh plugin --profile web add @omagents/omagents-dsh
```

Requirements:

- Node.js `^24.22.3 || >=26.13.1`.
- DSH `>=0.4.0-rc.1 <0.4.1-0`.
- Python 3.11+ on PATH for Python-backed skills.

Restart DSH after installation. The bare package-root Loader row enables the Host and its attached Web Client together. `@omagents/core` is installed automatically as a dependency; do not install it separately. Users receive built Host and browser artifacts and never need to compile TypeScript or React source.

Only `jinja2` is automatically provisioned, and the base environment is prepared on the first Python-dependent skill load rather than at Host startup. Optional Python tools are installed on demand by the skills that need them. See the `agents-python-tools` skill for environment selection and commands.

## 40-second demo

[![Watch the OmAgents for DeepSeek Harness demo](https://raw.githubusercontent.com/omagents/omagents/main/docs/assets/dsh/dsh-demo-poster.png)](https://github.com/omagents/omagents/raw/refs/heads/main/docs/assets/dsh/dsh-demo.mp4)

Recorded from the real DSH 0.3.0 Web UI running the packed 0.21.2 Host and Client against a
real model route. The model starts three background subagents, the Job Board reports their real
state, one lane is cancelled mid-flight, and the Host is restarted before **Reconnect** restores
the Board from disk. This is a screen recording of the running UI, not a mock-up.
([MP4](https://github.com/omagents/omagents/raw/refs/heads/main/docs/assets/dsh/dsh-demo.mp4) · [GIF](https://github.com/omagents/omagents/raw/refs/heads/main/docs/assets/dsh/dsh-demo.gif))

The recording shows the same Board that `/ps` and `parallel_status` read:

```text
Status     Task                  Agent   Elapsed  Notification
Running    Research MCP catalog  spawn   3s       No notification
Running    Audit release notes   spawn   3s       No notification
Running    Review job board UI   spawn   3s       No notification
```

## Why it exists

DSH already runs subagents asynchronously, but a long-running profile needs an answer to
"what is still running, what finished, and what actually happened?" OmAgents adds the durable
layer without replacing native DSH execution.

- **A Board built from native events.** Jobs come from the real `subagent/start`,
  `subagent/end`, and typed tool results — not from prompt parsing or inactivity guesses.
- **Cancellation you can trust.** Admission shows `cancelling`; only authoritative native
  settlement produces `cancelled`, `completed`, `failed`, or `interrupted`.
- **Process-local by design.** The Board is an in-memory Core `JobBoard` owned by the current
  Host runtime. It writes no profile snapshot, starts no service, and never blocks native
  `subagent` or `subagent_fork` because legacy storage is corrupt or unavailable.

## Included Capabilities

- **31 skills**: 16 OmAgents plus 15 Superpowers, listed through native lazy providers and rendered on demand with DSH-native tool and delegation semantics.
- **Native background execution**: asynchronous `subagent` without an OpenCode `background` argument, authoritative lifecycle tracking, committed snapshot injection, native `agent/turn-stopping` acknowledgement, and idempotent handling of repeated events.
- **Shared status and control**: `/ps`, `parallel_status`, idempotent `cancel_task`, and `read_artifact` use the same Core Board as the Web UI. DSH does not create a profile artifact store; `read_artifact` returns the canonical not-found when no authorized source or ID exists. A supplied artifact source retains byte offsets, the 64 KiB read limit, per-call authorization, and the same not-found for missing and out-of-scope IDs. `research_dispatch` is registered only to report an explicit `unsupported` capability, because DSH cannot prove the durable pre-start research barrier.
- **Process-local state**: synchronous in-memory tracking, native-runtime reconciliation for current records, pending-outcome delivery, and visible capability-health diagnostics.
- **Built-in integrations**: Core MCP resolution with native on-demand tool loading for large catalogs (`agentmemory`, `github`), a small resident Superpowers routing contract with full lazy skill bodies, deep research, hyperplan, and on-demand Python project overlays. Small and research-critical servers stay eager; user-defined profile rows keep precedence and can set their own `toolLoading`.

- **Native LSP tool**: the shared Core engine as one `lsp` tool, registered only when the host
  workspace resolves a server. Servers come from `~/.omagents/lsp.json` or an explicitly
  trusted project `.omagents/lsp.json`; verified TypeScript 6.0.x/7.1.x layouts are detected
  automatically, and language servers are user-installed. Each call uses the Agent's canonical
  workspace root — symlink and `..` aliases share one engine — and an unproven root is refused.
  Reads stay inside the workspace; write actions return previews, and
  apply/rollback/recovery report `unsupported` without a proven secure mutation capability.
  Secure document reads and secure mutation are Linux-only (`/proc/self/fd` descriptor-relative
  opens); registration, status, and capabilities can still work wherever a server resolves, but
  navigation, hover, symbols, diagnostics verification, reload synchronization, and every edit
  preview or apply return `unsupported` on macOS and Windows rather than a pathname fallback.

Each `createDshRuntime()` owns an independent in-memory Board. It does not consult or modify
legacy `job-board.json`, writer-marker, tenure, or Board Service files, and two runtimes never share
records implicitly. Disposing a runtime closes only its own Board. There is no Board repair action:
the doctor uses exported runtime health and otherwise reports the process-local Board as not
checked. Terminal state is not proof of process-tree reclamation.

## Native Web Job Board

Open **OmAgents** from the DSH Web sidebar to display the keyed main panel. The native React UI provides:

- All, Running, Attention required, and Finished filters.
- Execution status, task, agent, elapsed time, notification state, start time, parent/child identity, and result/error details.
- Confirmed, non-repeatable cancellation with a visible `cancelling` state.
- Loading, empty, stale/disconnected, permission-denied, and degraded-health presentations.
- DSH slot and theme-token integration without an iframe or second application root.

The Client consumes the authorized Remote `watchJobs` stream. Every stream starts with a whole-set baseline, later frames replace the complete authorized set, and reconnection starts a fresh baseline. There is no periodic running-job poll. Elapsed time ticks locally, and `listJobs` is used only for explicit refresh.

**Viewing details never acknowledges a model notification.** Notification delivery to the parent agent is independent of whether a human has opened the panel.

See the [complete Job Board guide](https://github.com/omagents/omagents/blob/main/packages/dsh/docs/job-board.md) for the UI and recovery model.

## Cancellation

A cancellation request asks the Host to interrupt the run. Admission changes the job to `cancelling`; it does **not** prove that execution stopped. Only authoritative native settlement produces `cancelled`, `completed`, `failed`, or `interrupted`.

- **Local child**: interruption stops the current turn, and its descendants continue unless cancelled separately. Native DSH continuation behavior is not replaced by a new OmAgents resume feature.
- **External one-shot** run: it stops permanently and cannot resume or receive follow-ups.

Repeated cancellation requests return current state without duplicate Host interrupts. Unknown jobs and failed native admission return structured errors rather than fabricated settlement.

## Recovery and restart semantics

Recovery applies to records in the current process-local Board. Recovery triggers are startup after live-Agent and Session-query capabilities activate, manual refresh through `listJobs`, every new `watchJobs` stream (including reconnection), and authoritative lifecycle events. Startup reconciliation waits for those query capabilities; Remote refreshes and initial/reconnect baselines reconcile only authorized active jobs, while lifecycle events apply their native outcomes directly. Cold Remote queries also defer until the query capabilities are available. There is no periodic running-job poll:

- Still-active work remains `running` or `cancelling`.
- Readable completed outcomes become the appropriate terminal state.
- Missing or unreadable outcomes become `interrupted` with an explicit reason only when no active run is authoritatively observable, never successful completion.
- An observed active external run remains active on a cold session-not-found instead of being misclassified as `interrupted`.
- Terminal jobs with pending parent outcomes remain eligible for delivery while their runtime is alive.

A recovered pending outcome becomes `injected` only when its complete ID and detail block are present in the runtime snapshot committed to the owning parent segment. The parent's native `agent/turn-stopping` boundary then acknowledges it, so the next parent turn does not repeat it. Direct native settlement retains its existing `injected` semantics, and one parent's delivery never acknowledges another parent's outcomes.

Repeated events do not duplicate parent notifications. The Board itself is volatile: disposing or restarting the Host discards its records, and a later Remote baseline contains only jobs tracked by the new runtime. Run-scoped research or review queues may requeue their original task and start a fresh native attempt; they do not restore the old Board record. Legacy Board files are read-only ignored data, never migrated or repaired. Persistence, tracking, and other capability failures remain independent health records and never become a native-launch admission denial.

## Authorization and Security

The active DSH profile is the outer data-isolation boundary. Remote calls also enforce DSH session-resource access through the invocation-derived Context and `remoteAccess.allows()`:

- An optional `parentSessionId` selects an explicit session scope.
- Unscoped reads are filtered per job rather than exposing the whole profile indiscriminately.
- Denied scopes or jobs return `remote-access/denied`; unknown jobs return `omagents/job-not-found`; failed cancellation admission returns `omagents/cancel-failed`.
- A permission-denied Client clears its visible jobs. A temporary carrier loss may show only the last authorized set as stale.

The browser keeps an ephemeral view, not an independent job database. Remote results distinguish success from structured failure, and UI reads never change model-notification acknowledgement.

## Troubleshooting

| Symptom                                    | Checks and action                                                                                                                                                                                                                                                                                                                                                                                                   |
| :----------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Host or sidebar panel is missing           | Confirm DSH and Node versions, restart DSH, and verify the bare `@omagents/omagents-dsh` Loader row is enabled. Do not add a separate Client row.                                                                                                                                                                                                                                                                   |
| Jobs do not load or show permission denied | Check access to the parent session and the active profile. Use an authorized DSH Web identity; a legacy `job-board.json` is not loaded or copied into the process-local Board.                                                                                                                                                                                                                                      |
| Panel is stale or disconnected             | Use **Reconnect**. The Client opens a fresh baseline stream; the last authorized set remains visibly stale until synchronization resumes.                                                                                                                                                                                                                                                                           |
| Jobs disappear after Host restart          | This is expected process-local behavior. Reconnect for a fresh baseline and use the native Session or run-scoped queue to start a new attempt; the old Board record is not restored.                                                                                                                                                                                                                                |
| Cancellation stays `cancelling`            | Wait for authoritative native settlement. Remember that local descendants continue and external one-shot runs cannot resume.                                                                                                                                                                                                                                                                                        |
| A capability is degraded                   | Read the independent Host, persistence, tracking, skills, MCP, Python, tools, commands, and context diagnostics in the panel, `/ps`, or `parallel_status`. Each diagnostic names its capability, `code`, `reason`, and `remediation`; unproven capabilities stay `unknown`. One failed capability does not prove the others failed. In-memory operation after a persistence failure is not proof of durable writes. |
| Installation or MCP diagnostics are needed | Run `omagents-dsh-doctor` (add `--json` for structured health output, or `--runtime-health <path>` to read exported native health). The standalone doctor/health CLI is read-only and offline by default; no model-invocable diagnostic skill is required.                                                                                                                                                          |
| Python-backed skill cannot run             | Verify Python 3.11+ on PATH and follow the `agents-python-tools` skill. Only `jinja2` is automatic; install optional tools through their skills on demand.                                                                                                                                                                                                                                                          |

## Development and Verification

```bash
npm run typecheck --workspace @omagents/omagents-dsh
npm run build --workspace @omagents/omagents-dsh && npm test --workspace @omagents/omagents-dsh
npm test
npm run test:eval -- --suite all
npm run cache:seal:offline
npm run pack:all
npm run test:packed
npm run test:browser
```

Verification history: the released 0.21.3 candidate passed local **Linux x64** formatting, unit, pack, packed-install, and browser gates; the tag-triggered publish workflow reruns the complete release gate including browser verification with the default pinned **`chromium_headless_shell-1259`** on Ubuntu. The prior 0.18.2 candidate passed PR CI run **`46791326081`** on Linux, macOS, and Windows with the default pinned Chromium. The current Unreleased integrated delivery also passed every local gate on **Linux x64 with Node v24.22.3 and the pinned `chromium_headless_shell-1260`**, including the real browser/Web UI composition (`1 test / 1 pass / 0 fail`, all Host capability health records `ready`). Earlier blocked attempts on Node v24.14.0/Chromium 1255 are historical only; this result does not claim macOS or Windows browser verification.

## License

MIT — see [LICENSE](https://github.com/omagents/omagents/blob/main/LICENSE).
